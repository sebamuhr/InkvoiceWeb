// inkvoiceapp.com            → welcome site at /, the PWA at /app/
// www.inkvoiceapp.com        → same as the apex (as on Hostinger)
// app.inkvoiceapp.com        → the PWA at the ROOT (old v<62 installs live on this origin; keep it)
// Server-side PHP (ping/stats/signal) is gone: those URLs now 404, which the app already tolerates.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const appHost = url.hostname.startsWith('app.');
    if (/\.(php|htaccess)$/i.test(url.pathname)) return notFound();
    if (appHost) url.pathname = '/app' + url.pathname;

    let res = await env.ASSETS.fetch(new Request(url, request));

    if (appHost && res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('Location');
      if (loc) {
        const l = new URL(loc, url);
        if (l.pathname.startsWith('/app')) l.pathname = l.pathname.slice(4) || '/';
        res = new Response(null, { status: res.status, headers: { Location: l.pathname + l.search } });
      }
      return res;
    }
    if (res.status === 404) return notFound();

    const p = url.pathname;
    const h = new Headers(res.headers);
    if (/manifest\.(json|webmanifest)$/.test(p)) {
      h.set('Content-Type', 'application/manifest+json');
      h.set('Cache-Control', 'public, max-age=0, must-revalidate');
    } else if (/\.(png|ico)$/.test(p)) {
      h.set('Cache-Control', 'public, max-age=31536000, immutable');
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  },
};

function notFound() {
  return new Response('<!doctype html><meta charset="utf-8"><title>Not found</title><p>Page not found. <a href="https://inkvoiceapp.com/">Inkvoice</a>',
    { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
