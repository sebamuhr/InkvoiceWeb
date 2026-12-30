import { statsRoute, collect } from './stats.js';
// inkvoiceapp.com            → welcome site at /, the PWA at /app/
// www.inkvoiceapp.com        → same as the apex (as on Hostinger)
// app.inkvoiceapp.com        → the PWA at the ROOT (old v<62 installs live on this origin; keep it)
// /app/ping.php (anonymous usage counter) is answered here and stored in D1; other PHP URLs 404.
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const appHost = url.hostname.startsWith('app.');
    if (!appHost && (url.pathname === '/stats' || url.pathname.startsWith('/stats/'))) return statsRoute(request, env, ctx, url);
    if (!appHost && (url.pathname === '/privacy' || url.pathname === '/privacy/'))
      return Response.redirect('https://sites.google.com/view/inkvoice-privacy/home', 302);
    if (appHost) url.pathname = '/app' + url.pathname;
    if (url.pathname === '/app/ping.php') return ping(request, env);
    if (/\.(php|htaccess)$/i.test(url.pathname)) return notFound();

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
  async scheduled(event, env, ctx) {
    ctx.waitUntil(collect(env, 14));
  },
};

function notFound() {
  return new Response('<!doctype html><meta charset="utf-8"><title>Not found</title><p>Page not found. <a href="https://inkvoiceapp.com/">Inkvoice</a>',
    { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// Same validation as the old ping.php: strict whitelist, nothing unexpected is stored.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
async function ping(request, env) {
  const json = (status, ok) => new Response(JSON.stringify({ ok }), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  if (request.method !== 'POST') return json(405, false);
  let inp;
  try { inp = JSON.parse((await request.text()).slice(0, 2048)); } catch { return json(400, false); }
  if (!inp || typeof inp !== 'object') return json(400, false);
  const ev = inp.ev, id = inp.id, os = inp.os ?? 'other', v = inp.v ?? '';
  let lang = typeof inp.lang === 'string' ? inp.lang : '';
  if (!['install', 'open'].includes(ev) || typeof id !== 'string' || !UUID.test(id)
      || !['ios', 'android', 'other'].includes(os) || typeof v !== 'string' || !/^v\d{1,4}$/.test(v)) {
    return json(400, false);
  }
  if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(lang)) lang = '';
  const now = new Date();
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin' }).format(now);
  await env.DB.prepare('INSERT INTO events (ts, day, ev, id, os, lang, v, prev) VALUES (?,?,?,?,?,?,?,?)')
    .bind(now.toISOString(), day, ev, id, os, lang, v, inp.prev ? 1 : 0).run();
  return json(200, true);
}
