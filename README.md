# nprojects

Contador de tiempo multiproyecto. App web instalable desde Chrome y Edge, abierta a todo el mundo (plan Gratis y Pro); después llegará la app para Windows. Este repositorio aloja la web, la web app y la lista de aviso de Windows.

## La web

Web estática, sin dependencias ni compilación, servida con GitHub Pages desde `main`:

- `index.html` · contenido de la página
- `styles.css` · estilos
- `app.js` · envío del formulario de la lista de aviso de Windows
- `config.js` · dirección de la API (`apiUrl`; vacía = modo demostración)

Para probarla en local basta con abrir `index.html` en el navegador.

## La web app

En `app/`: la herramienta en sí, servida en `/app/`. Sin compilación.

- Los datos de cada usuario se guardan solo en su navegador (`localStorage`); se pueden exportar e importar en JSON.
- Se puede instalar como app desde Chrome o Edge (`manifest.webmanifest`).
- Envía a la API, si el usuario no lo desactiva, una fila anónima por día de uso (`usage_daily`) y los comentarios que escriba (`feedback`). Nunca nombres de proyectos ni tiempos.

## API (Cloudflare)

En `worker/`: un Cloudflare Worker (`nprojects-api`) con una base de datos D1 (`nprojects`). Se despliega solo desde GitHub con Workers Builds (carpeta raíz `worker`). La base de datos se crea en el primer despliegue y las tablas en la primera petición.

Rutas: `/waitlist`, `/usage`, `/feedback`, `/checkout`, `/license`, `/stripe-webhook`, `/activate`, `/health`.

Secretos del Worker: `STRIPE_SECRET_KEY`, `STRIPE_SECRET_KEY_LIVE`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_WEBHOOK_SECRET_LIVE`, `RESEND_API_KEY`. Para cobrar de verdad, `STRIPE_MODE` a `live` en `worker/wrangler.jsonc`.

Pruebas: `cd worker && npm test`.

La carpeta `supabase/` es la versión anterior, ya sin uso; se conserva como referencia.
