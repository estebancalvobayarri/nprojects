// Dirección de la API de nprojects (Cloudflare Worker «nprojects-api», carpeta worker/).
// La usan la lista de aviso, la app (estadísticas, comentarios, licencias) y las páginas de compra.
// Vacía = modo demostración: el formulario muestra la confirmación pero no guarda nada.
window.NPROJECTS_CONFIG = {
  apiUrl: 'https://nprojects-api.estebancalvobayarri.workers.dev'
};
