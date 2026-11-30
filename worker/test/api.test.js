// Pruebas de la API con una base SQLite en memoria que imita a D1 (node --test test/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker, { verifyStripeSignature } from '../src/index.js';

function fakeD1() {
  const db = new DatabaseSync(':memory:');
  const prep = (sql) => {
    let args = [];
    const st = {
      bind: (...a) => { args = a; return st; },
      run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
    };
    return st;
  };
  return { raw: db, prepare: prep, batch: async (sts) => Promise.all(sts.map((s) => s.run())) };
}

const sent = [];
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('https://api.resend.com')) { sent.push(JSON.parse(init.body)); return new Response('{}', { status: 200 }); }
  if (String(url).includes('/checkout/sessions/cs_test_paid')) return Response.json({ id: 'cs_test_paid', status: 'complete', payment_status: 'paid', livemode: false, customer_details: { email: 'a@b.com' }, amount_total: 2900, currency: 'eur' });
  if (String(url).endsWith('/checkout/sessions')) return Response.json({ url: 'https://checkout.stripe.com/x' });
  throw new Error('fetch inesperado ' + url);
};

const env = { DB: fakeD1(), STRIPE_SECRET_KEY: 'sk_test_x', RESEND_API_KEY: 're_x', STRIPE_WEBHOOK_SECRET: 'whsec_t', STRIPE_MODE: 'test' };
const waits = [];
const ctx = { waitUntil: (p) => waits.push(p) };
const call = (path, method = 'GET', body, headers = {}, e = env) =>
  worker.fetch(new Request('https://api.test' + path, { method, body: body == null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)), headers: { 'content-type': 'application/json', ...headers } }), e, ctx);

test('lista de aviso: guarda, no duplica y envía bienvenida una vez', async () => {
  assert.equal((await call('/waitlist', 'POST', { email: 'X@Y.com', source: 'footer' })).status, 201);
  assert.equal((await call('/waitlist', 'POST', { email: 'x@y.com' })).status, 201);
  await Promise.all(waits);
  assert.equal(env.DB.raw.prepare('select count(*) n from waitlist').get().n, 1);
  assert.equal(sent.filter((m) => m.to === 'x@y.com').length, 1);
  assert.equal((await call('/waitlist', 'POST', { email: 'malo' })).status, 400);
});

test('uso diario: una fila por instalación y día', async () => {
  const row = { anon_id: '0b6f1c2e-1111-4222-8333-444455556666', day: '2026-11-30', switches: 3, projects: 2, features: ['pip'], app_version: 'web-1.0' };
  assert.equal((await call('/usage', 'POST', row)).status, 201);
  assert.equal((await call('/usage', 'POST', { ...row, switches: 9 })).status, 201);
  const r = env.DB.raw.prepare('select * from usage_daily').all();
  assert.equal(r.length, 1); assert.equal(r[0].switches, 9);
});

test('comentarios', async () => {
  assert.equal((await call('/feedback', 'POST', { message: 'hola', email: 'q@w.es' })).status, 201);
  assert.equal((await call('/feedback', 'POST', { message: '' })).status, 400);
});

test('checkout redirige a Stripe', async () => {
  const r = await call('/checkout');
  assert.equal(r.status, 303); assert.equal(r.headers.get('location'), 'https://checkout.stripe.com/x');
});

let KEY;
test('licencia: idempotente y un solo correo', async () => {
  const a = await (await call('/license?session_id=cs_test_paid')).json();
  const b = await (await call('/license?session_id=cs_test_paid')).json();
  assert.match(a.key, /^NPRJ-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/); assert.equal(a.key, b.key);
  assert.equal(sent.filter((m) => m.subject.includes('clave')).length, 1);
  KEY = a.key;
});

test('activación: máximo 2 equipos, liberar y claves de prueba en modo real', async () => {
  const d = (n) => `0b6f1c2e-1111-4222-8333-00000000000${n}`;
  const act = (n, action, e) => call('/activate', 'POST', { key: KEY.toLowerCase(), device: d(n), action, label: 'Chrome · Windows' }, {}, e);
  assert.equal((await act(1)).status, 200);
  assert.equal((await act(2)).status, 200);
  assert.equal((await act(1, 'check')).status, 200);
  assert.equal((await act(3)).status, 409);
  assert.equal((await act(2, 'release')).status, 200);
  assert.equal((await act(3)).status, 200);
  assert.equal((await act(3, 'check', { ...env, STRIPE_MODE: 'live' })).status, 403);
  assert.equal((await call('/activate', 'POST', { key: 'NPRJ-AAAA-BBBB-CCCC' })).status, 404);
});

test('webhook: comprueba la firma', async () => {
  const payload = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: 'cs_test_hook', payment_status: 'paid', livemode: false, customer_details: { email: 'h@k.com' } } } });
  const t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('whsec_t'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${payload}`))).toString('hex');
  assert.ok(await verifyStripeSignature(payload, `t=${t},v1=${sig}`, 'whsec_t'));
  assert.equal((await call('/stripe-webhook', 'POST', payload, { 'stripe-signature': `t=${t},v1=${sig}` })).status, 200);
  assert.equal((await call('/stripe-webhook', 'POST', payload, { 'stripe-signature': `t=${t},v1=00` })).status, 400);
  assert.ok(env.DB.raw.prepare("select 1 from licenses where stripe_session_id='cs_test_hook'").get());
});

test('rutas desconocidas y CORS', async () => {
  assert.equal((await call('/nada')).status, 404);
  assert.equal((await call('/activate', 'OPTIONS')).status, 204);
  assert.equal((await (await call('/health')).json()).ok, true);
});
