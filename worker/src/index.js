// API de nprojects en Cloudflare Workers + D1.
// Sustituye a las funciones y tablas que había en Supabase:
//   POST /waitlist        lista de aviso de la app de Windows (+ correo de bienvenida)
//   POST /usage           estadísticas anónimas de uso (una fila por instalación y día)
//   POST /feedback        comentarios desde la app
//   GET|POST /checkout    crea la sesión de pago de Stripe y redirige
//   GET|POST /license     entrega la clave tras el pago (página /gracias/)
//   POST /stripe-webhook  crea la licencia aunque el comprador cierre la página
//   POST /activate        activa, comprueba o libera una licencia en un equipo
//   GET  /health          comprobación rápida
//
// Secretos (Cloudflare → Worker → Settings → Variables and Secrets):
//   STRIPE_SECRET_KEY, STRIPE_SECRET_KEY_LIVE, STRIPE_WEBHOOK_SECRET, STRIPE_WEBHOOK_SECRET_LIVE, RESEND_API_KEY
// Variables (wrangler.jsonc): STRIPE_MODE ("live" para cobrar de verdad), SITE_URL, LICENSE_MAX_DEVICES

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, authorization, apikey, x-client-info',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });
}

// ---------- Base de datos ----------
// Las tablas se crean solas la primera vez (y no hace nada si ya existen).
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS waitlist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    source TEXT, lang TEXT, referrer TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    welcome_sent_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS usage_daily (
    anon_id TEXT NOT NULL, day TEXT NOT NULL,
    switches INTEGER NOT NULL DEFAULT 0, projects INTEGER NOT NULL DEFAULT 0,
    features TEXT, app_version TEXT, invite TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (anon_id, day))`,
  `CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    anon_id TEXT, message TEXT NOT NULL, email TEXT, app_version TEXT, invite TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
  `CREATE TABLE IF NOT EXISTS licenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    license_key TEXT NOT NULL UNIQUE,
    email TEXT,
    stripe_session_id TEXT UNIQUE,
    amount_total INTEGER, currency TEXT,
    livemode INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0,
    activations INTEGER NOT NULL DEFAULT 0,
    last_activated_at TEXT, email_sent_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
  `CREATE TABLE IF NOT EXISTS license_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    license_id INTEGER NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    label TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (license_id, device_id))`,
];
let schemaReady = null;
function ensureSchema(db) {
  if (!schemaReady) schemaReady = db.batch(SCHEMA.map((s) => db.prepare(s))).catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}
const nowIso = () => new Date().toISOString();

// ---------- Utilidades ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const site = (env) => (env.SITE_URL || 'https://nprojects.app').replace(/\/$/, '');
const isLive = (env) => env.STRIPE_MODE === 'live';
async function body(req) { try { return await req.json(); } catch { return {}; } }

// Claves del tipo NPRJ-ABCD-EFGH-JKLM, sin caracteres que se confunden (0/O, 1/I)
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function newLicenseKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const c = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
  return `NPRJ-${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8, 12)}`;
}
export function normalizeKey(raw) {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^NPRJ/, '').replace(/(.{4})(?=.)/g, '$1-').replace(/^/, 'NPRJ-');
}
function maskEmail(email) {
  if (!email) return '';
  const [user, domain] = email.split('@');
  return domain ? `${user.slice(0, 1)}***@${domain}` : '';
}

// ---------- Stripe ----------
async function stripe(env, path, init = {}, live = false) {
  const name = live ? 'STRIPE_SECRET_KEY_LIVE' : 'STRIPE_SECRET_KEY';
  const key = env[name];
  if (!key) throw new Error(`Falta el secreto ${name}`);
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      // Versión de la API que pide Managed Payments (2025-03-31.basil o posterior)
      'Stripe-Version': '2025-03-31.basil',
    },
    body: init.body,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message ?? `Error de Stripe (${res.status})`);
  return data;
}

export async function verifyStripeSignature(payload, header, secret, toleranceSec = 300) {
  if (!header) return false;
  const t = Number(header.split(',').find((p) => p.startsWith('t='))?.slice(2));
  const sigs = header.split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${payload}`)));
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
  return sigs.some((s) => {
    if (s.length !== expected.length) return false;
    let r = 0;
    for (let i = 0; i < s.length; i++) r |= s.charCodeAt(i) ^ expected.charCodeAt(i);
    return r === 0;
  });
}

// ---------- Correo (Resend) ----------
const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function emailLayout(env, inner) {
  const S = site(env);
  return `<!doctype html><html lang="es"><body style="margin:0;background:#F7F6F3;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#17171A">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F7F6F3;padding:32px 16px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #E6E3DC;border-radius:16px">
<tr><td style="padding:28px 28px 8px;font-size:20px;font-weight:700"><span style="color:#2F6BFF">&#9679;</span><span style="color:#1F9D55">&#9679;</span><span style="color:#C2410C">&#9679;</span>&nbsp; nprojects</td></tr>
<tr><td style="padding:8px 28px 28px;font-size:16px;line-height:1.6">${inner}</td></tr>
</table>
<p style="max-width:520px;font-size:12px;line-height:1.5;color:#8A867D;margin:16px auto 0">Enviado por nprojects · <a href="${S}/aviso-legal/" style="color:#8A867D">Aviso legal</a> · <a href="${S}/privacidad/" style="color:#8A867D">Privacidad</a></p>
</td></tr></table></body></html>`;
}

async function sendEmail(env, msg) {
  if (!env.RESEND_API_KEY) { console.warn('RESEND_API_KEY no configurada: no se envía el correo'); return false; }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'nprojects <nprojects@nprojects.app>', reply_to: 'nprojects@nprojects.app', ...msg }),
  });
  if (!res.ok) { console.error('Resend', res.status, await res.text()); return false; }
  return true;
}

function licenseEmail(env, key, test) {
  const S = site(env);
  const subject = `${test ? '[Prueba] ' : ''}Tu clave de nprojects Pro`;
  const html = emailLayout(env, `
<h1 style="font-size:22px;margin:0 0 12px">¡Gracias por comprar nprojects Pro!</h1>
<p style="margin:0 0 16px">Esta es tu clave de licencia:</p>
<p style="margin:0 0 20px;padding:14px 16px;background:#F7F6F3;border:1px solid #E6E3DC;border-radius:12px;font-family:Menlo,Consolas,monospace;font-size:20px;font-weight:700;letter-spacing:.04em">${escapeHtml(key)}</p>
<p style="margin:0 0 8px"><strong>Cómo activarla</strong></p>
<ol style="margin:0 0 16px;padding-left:20px"><li>Abre <a href="${S}/app/" style="color:#C2410C">nprojects</a>.</li><li>Ve a <em>Ajustes → nprojects Pro</em>.</li><li>Pega la clave y pulsa <em>Activar</em>.</li></ol>
<p style="margin:0 0 16px">Es una licencia personal: puedes activarla en hasta 2 equipos o navegadores tuyos, con Windows o Mac. Guarda este correo por si la necesitas más adelante.</p>
<p style="margin:0">Si tienes cualquier duda, responde a este correo.</p>`);
  const text = `¡Gracias por comprar nprojects Pro!

Tu clave de licencia: ${key}

Cómo activarla:
1. Abre nprojects: ${S}/app/
2. Ve a Ajustes → nprojects Pro.
3. Pega la clave y pulsa Activar.

Es una licencia personal: puedes activarla en hasta 2 equipos o navegadores tuyos.

Guarda este correo por si la necesitas más adelante. Si tienes cualquier duda, responde a este correo.

Enviado por nprojects · Aviso legal: ${S}/aviso-legal/`;
  return { subject, html, text };
}

function welcomeEmail(env) {
  const S = site(env);
  const subject = 'Ya estás en la lista de nprojects (y tu precio de fundador)';
  const html = emailLayout(env, `
<h1 style="font-size:22px;margin:0 0 12px">¡Gracias por apuntarte!</h1>
<p style="margin:0 0 16px">Ya estás en la lista de nprojects para Windows: te escribiremos cuando salga.</p>
<p style="margin:0 0 16px">Mientras tanto, ya puedes instalar la app web desde <strong>Chrome o Edge</strong> y usarla gratis y sin cuenta: <a href="${S}/app/" style="color:#C2410C">abrir nprojects</a>.</p>
<p style="margin:0 0 16px;font-size:14px;color:#5C5850">Si abres nprojects desde el ordenador del trabajo y te sale un aviso de seguridad de tu empresa, es normal: algunos filtros corporativos avisan al entrar en cualquier web creada hace poco. Pulsa «Continue» o «Continuar» y entrarás sin problema.</p>
<p style="margin:0 0 12px">Además, <strong>tu precio de fundador ya está disponible</strong>. Usa este código al comprar nprojects Pro y pagarás <strong>19 € en lugar de 29 €</strong>, pago único:</p>
<p style="margin:0 0 16px;padding:12px 16px;background:#F7F6F3;border:1px dashed #C9C5BC;border-radius:12px;text-align:center;font-family:Menlo,Consolas,monospace;font-size:22px;font-weight:700;letter-spacing:.08em">FUNDADOR</p>
<p style="margin:0 0 20px">Tu licencia valdrá también para la app de Windows cuando salga.</p>
<p style="margin:0 0 24px"><a href="${S}/comprar/" style="display:inline-block;background:#17171A;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px">Comprar Pro a 19 €</a></p>
<p style="margin:0 0 16px">Si tienes ideas o dudas, responde a este correo: lo leemos todo.</p>
<p style="margin:0;font-size:13px;color:#8A867D">Solo te escribiremos sobre nprojects. Si no quieres recibir más correos, responde con la palabra BAJA.</p>`);
  const text = `¡Gracias por apuntarte!

Ya estás en la lista de nprojects para Windows: te escribiremos cuando salga.

Mientras tanto, ya puedes instalar la app web desde Chrome o Edge y usarla gratis y sin cuenta: ${S}/app/

Si abres nprojects desde el ordenador del trabajo y te sale un aviso de seguridad de tu empresa, es normal: algunos filtros corporativos avisan al entrar en cualquier web creada hace poco. Pulsa «Continue» o «Continuar» y entrarás sin problema.

Además, tu precio de fundador ya está disponible. Usa el código FUNDADOR al comprar nprojects Pro y pagarás 19 € en lugar de 29 €, pago único. Tu licencia valdrá también para la app de Windows cuando salga.

Comprar Pro: ${S}/comprar/

Si tienes ideas o dudas, responde a este correo: lo leemos todo.

Solo te escribiremos sobre nprojects. Si no quieres recibir más correos, responde con la palabra BAJA.

Enviado por nprojects · Aviso legal: ${S}/aviso-legal/ · Privacidad: ${S}/privacidad/`;
  return { subject, html, text };
}

// ---------- Licencias ----------
const LIC_COLS = 'id, license_key, email, livemode, email_sent_at';

// Crea (si no existe) la licencia de una sesión de pago completada y envía la clave por email una sola vez.
// La usan la página de «gracias» y el webhook de Stripe: la que llegue primero la crea.
export async function ensureLicense(env, s) {
  const db = env.DB;
  const sid = s.id;
  await db.prepare(`INSERT OR IGNORE INTO licenses (license_key, email, stripe_session_id, amount_total, currency, livemode)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(newLicenseKey(), s.customer_details?.email ?? null, sid, s.amount_total ?? null, s.currency ?? null, s.livemode ? 1 : 0).run();
  const lic = await db.prepare(`SELECT ${LIC_COLS} FROM licenses WHERE stripe_session_id = ?`).bind(sid).first();
  if (!lic) throw new Error('No se pudo crear la licencia');
  // Enviar el email una sola vez: se «reserva» marcando la fecha antes de enviar
  if (lic.email && !lic.email_sent_at) {
    const claim = await db.prepare('UPDATE licenses SET email_sent_at = ? WHERE id = ? AND email_sent_at IS NULL').bind(nowIso(), lic.id).run();
    if (claim.meta.changes) {
      const sent = await sendEmail(env, { to: lic.email, ...licenseEmail(env, lic.license_key, !lic.livemode) }).catch(() => false);
      if (!sent) await db.prepare('UPDATE licenses SET email_sent_at = NULL WHERE id = ?').bind(lic.id).run();
    }
  }
  return { key: lic.license_key, email: lic.email };
}

// ---------- Rutas ----------
async function waitlist(req, env, ctx) {
  const b = await body(req);
  const email = String(b.email ?? '').trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) return json({ error: 'Email no válido' }, 400);
  const r = await env.DB.prepare('INSERT OR IGNORE INTO waitlist (email, source, lang, referrer) VALUES (?, ?, ?, ?)')
    .bind(email, str(b.source, 40), str(b.lang, 35), str(b.referrer, 500)).run();
  if (r.meta.changes) {
    const id = r.meta.last_row_id;
    ctx.waitUntil((async () => {
      const claim = await env.DB.prepare('UPDATE waitlist SET welcome_sent_at = ? WHERE id = ? AND welcome_sent_at IS NULL').bind(nowIso(), id).run();
      if (!claim.meta.changes) return;
      const sent = await sendEmail(env, { to: email, ...welcomeEmail(env) }).catch(() => false);
      if (!sent) await env.DB.prepare('UPDATE waitlist SET welcome_sent_at = NULL WHERE id = ?').bind(id).run();
    })());
  }
  return json({ ok: true }, 201);
}

async function usage(req, env) {
  const b = await body(req);
  if (!UUID_RE.test(String(b.anon_id ?? '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.day ?? ''))) return json({ error: 'Datos no válidos' }, 400);
  const int = (v) => Math.max(0, Math.min(1e6, Math.floor(Number(v) || 0)));
  const features = Array.isArray(b.features) ? b.features.filter((f) => typeof f === 'string').slice(0, 30).map((f) => f.slice(0, 40)) : [];
  await env.DB.prepare(`INSERT INTO usage_daily (anon_id, day, switches, projects, features, app_version, invite, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (anon_id, day) DO UPDATE SET switches = excluded.switches, projects = excluded.projects,
      features = excluded.features, app_version = excluded.app_version, invite = excluded.invite, updated_at = excluded.updated_at`)
    .bind(b.anon_id.toLowerCase(), b.day, int(b.switches), int(b.projects), JSON.stringify(features), str(b.app_version, 20), str(b.invite, 30), nowIso()).run();
  return json({ ok: true }, 201);
}

async function feedback(req, env) {
  const b = await body(req);
  const message = str(b.message, 4000);
  if (!message) return json({ error: 'Falta el mensaje' }, 400);
  const email = str(b.email, 254);
  if (email && !EMAIL_RE.test(email)) return json({ error: 'Email no válido' }, 400);
  await env.DB.prepare('INSERT INTO feedback (anon_id, message, email, app_version, invite) VALUES (?, ?, ?, ?, ?)')
    .bind(str(b.anon_id, 36), message, email, str(b.app_version, 20), str(b.invite, 30)).run();
  return json({ ok: true }, 201);
}

async function checkout(req, env) {
  const S = site(env);
  try {
    // En modo real se puede seguir probando con /checkout?prueba=1
    const live = isLive(env) && new URL(req.url).searchParams.get('prueba') !== '1';
    const p = new URLSearchParams();
    p.set('mode', 'payment');
    p.set('managed_payments[enabled]', 'true');
    p.set('line_items[0][quantity]', '1');
    p.set('line_items[0][price_data][currency]', 'eur');
    p.set('line_items[0][price_data][unit_amount]', '2900');
    p.set('line_items[0][price_data][tax_behavior]', 'inclusive');
    p.set('line_items[0][price_data][product_data][name]', 'nprojects Pro');
    p.set('line_items[0][price_data][product_data][description]', 'Licencia de pago único: hasta 10 proyectos a la vez, historial completo, estadísticas y exportación por periodos.');
    p.set('line_items[0][price_data][product_data][tax_code]', 'txcd_10103000');
    p.set('allow_promotion_codes', 'true'); // código de fundador, creado en el panel de Stripe
    p.set('locale', 'es');
    p.set('success_url', `${S}/gracias/?session_id={CHECKOUT_SESSION_ID}`);
    p.set('cancel_url', `${S}/comprar/?cancelado=1`);
    const session = await stripe(env, 'checkout/sessions', { method: 'POST', body: p }, live);
    if (req.method === 'POST') return json({ url: session.url });
    return new Response(null, { status: 303, headers: { ...CORS, Location: session.url } });
  } catch (e) {
    console.error('checkout', e);
    if (req.method === 'POST') return json({ error: String(e.message) }, 500);
    return new Response(null, { status: 303, headers: { Location: `${S}/comprar/?error=1` } });
  }
}

async function license(req, env) {
  try {
    const url = new URL(req.url);
    let sid = url.searchParams.get('session_id') ?? '';
    if (!sid && req.method === 'POST') sid = (await body(req)).session_id ?? '';
    if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sid)) return json({ error: 'Sesión de pago no válida' }, 400);
    const existing = await env.DB.prepare('SELECT license_key, email FROM licenses WHERE stripe_session_id = ?').bind(sid).first();
    if (existing) return json({ key: existing.license_key, email: existing.email });
    const s = await stripe(env, `checkout/sessions/${sid}`, {}, sid.startsWith('cs_live_'));
    if (s.status !== 'complete' || !['paid', 'no_payment_required'].includes(s.payment_status)) {
      return json({ error: 'El pago todavía no está completado' }, 402);
    }
    return json(await ensureLicense(env, s));
  } catch (e) {
    console.error('license', e);
    return json({ error: 'No hemos podido generar tu clave. Escríbenos a nprojects@nprojects.app.' }, 500);
  }
}

async function stripeWebhook(req, env) {
  const secrets = [env.STRIPE_WEBHOOK_SECRET, env.STRIPE_WEBHOOK_SECRET_LIVE].filter(Boolean);
  if (!secrets.length) { console.error('Falta STRIPE_WEBHOOK_SECRET'); return json({ error: 'Sin configurar' }, 500); }
  const payload = await req.text();
  const sig = req.headers.get('stripe-signature');
  let valid = false;
  for (const secret of secrets) if (await verifyStripeSignature(payload, sig, secret)) { valid = true; break; }
  if (!valid) return json({ error: 'Firma no válida' }, 400);
  try {
    const event = JSON.parse(payload);
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const s = event.data.object;
      if (['paid', 'no_payment_required'].includes(s.payment_status)) {
        const lic = await ensureLicense(env, s);
        console.log('licencia lista', s.id, lic.key.slice(0, 9) + '…');
      }
    }
    return json({ received: true });
  } catch (e) {
    console.error('stripe-webhook', e);
    return json({ error: 'Error procesando el evento' }, 500); // Stripe lo reintentará
  }
}

const STALE_DAYS = 45;
async function activate(req, env) {
  const db = env.DB;
  const MAX_DEVICES = Math.max(1, Number(env.LICENSE_MAX_DEVICES ?? 2) || 2);
  try {
    const b = await body(req);
    const k = normalizeKey(b.key);
    const action = ['check', 'release'].includes(b.action) ? b.action : 'activate';
    const device = typeof b.device === 'string' && UUID_RE.test(b.device) ? b.device.toLowerCase() : null;
    const label = typeof b.label === 'string' ? b.label.slice(0, 60) : null;

    if (!/^NPRJ-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(k)) return json({ ok: false, invalid: true, error: 'La clave no tiene el formato correcto' }, 400);
    const lic = await db.prepare('SELECT id, email, revoked, activations, livemode FROM licenses WHERE license_key = ?').bind(k).first();
    if (!lic || lic.revoked) return json({ ok: false, invalid: true, error: 'No encontramos esa clave' }, 404);
    // Con cobros reales, las claves compradas en modo de prueba no valen
    if (isLive(env) && !lic.livemode) return json({ ok: false, invalid: true, error: 'Esa clave es de prueba y ya no es válida' }, 403);
    const ok = () => json({ ok: true, key: k, email: maskEmail(lic.email), test: !lic.livemode, maxDevices: MAX_DEVICES });
    const now = nowIso();

    // Versiones antiguas de la app, que no envían identificador de equipo
    if (!device) {
      if (action === 'release') return json({ ok: true });
      await db.prepare('UPDATE licenses SET activations = activations + 1, last_activated_at = ? WHERE id = ?').bind(now, lic.id).run();
      return ok();
    }
    if (action === 'release') {
      await db.prepare('DELETE FROM license_devices WHERE license_id = ? AND device_id = ?').bind(lic.id, device).run();
      return json({ ok: true });
    }
    const known = await db.prepare('SELECT id FROM license_devices WHERE license_id = ? AND device_id = ?').bind(lic.id, device).first();
    if (known) {
      await db.prepare('UPDATE license_devices SET last_seen_at = ?, label = COALESCE(?, label) WHERE id = ?').bind(now, label, known.id).run();
      return ok();
    }
    // Equipos sin comprobar en STALE_DAYS días liberan su hueco
    await db.prepare('DELETE FROM license_devices WHERE license_id = ? AND last_seen_at < ?')
      .bind(lic.id, new Date(Date.now() - STALE_DAYS * 86400e3).toISOString()).run();
    const { n } = await db.prepare('SELECT COUNT(*) AS n FROM license_devices WHERE license_id = ?').bind(lic.id).first();
    if (n >= MAX_DEVICES) {
      return json({
        ok: false, invalid: true, limit: true, maxDevices: MAX_DEVICES,
        error: `Esta clave ya está activada en ${MAX_DEVICES} equipos, el máximo de una licencia. Quítala de alguno (Ajustes → nprojects Pro) o escríbenos a nprojects@nprojects.app.`,
      }, 409);
    }
    await db.prepare('INSERT OR IGNORE INTO license_devices (license_id, device_id, label) VALUES (?, ?, ?)').bind(lic.id, device, label).run();
    await db.prepare('UPDATE licenses SET activations = activations + 1, last_activated_at = ? WHERE id = ?').bind(now, lic.id).run();
    return ok();
  } catch (e) {
    console.error('activate', e);
    return json({ ok: false, error: 'No hemos podido comprobar la clave. Inténtalo de nuevo.' }, 500);
  }
}

const ROUTES = {
  '/waitlist': { POST: waitlist },
  '/usage': { POST: usage },
  '/feedback': { POST: feedback },
  '/checkout': { GET: checkout, POST: checkout },
  '/license': { GET: license, POST: license },
  '/stripe-webhook': { POST: stripeWebhook },
  '/activate': { POST: activate },
};

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const path = new URL(req.url).pathname.replace(/\/+$/, '') || '/';
    if (path === '/health') return json({ ok: true, live: isLive(env) });
    const route = ROUTES[path];
    if (!route) return json({ error: 'No encontrado' }, 404);
    const handler = route[req.method];
    if (!handler) return json({ error: 'Método no permitido' }, 405);
    try {
      await ensureSchema(env.DB);
      return await handler(req, env, ctx);
    } catch (e) {
      console.error(path, e);
      return json({ error: 'Error del servidor' }, 500);
    }
  },
};
