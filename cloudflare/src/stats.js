// Private stats page (inkvoiceapp.com/stats) + the daily collector that fills the `metrics` table.
// Sources: PWA usage events (D1 `events`, from /app/ping.php), Adsterra API (all sites of the account),
// later AdMob + Google Play. Password: Worker secret STATS_PASSWORD (copy in ~/Backups/inkvoice-stats.txt).

const COOKIE = 'ivstats';
const berlinDay = (d = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin' }).format(d);
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
const token = env => sha256('inkvoice-stats:' + env.STATS_PASSWORD);

async function authed(request, env) {
  if (!env.STATS_PASSWORD) return false;
  const c = request.headers.get('Cookie') || '';
  const m = c.match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([0-9a-f]{64})'));
  return !!m && m[1] === await token(env);
}

const html = (body, status = 200, extra = {}) => new Response(body, {
  status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer', ...extra } });

export async function statsRoute(request, env, ctx, url) {
  if (request.method === 'POST' && url.pathname === '/stats') {
    const f = await request.formData();
    if ((f.get('password') || '') === env.STATS_PASSWORD && env.STATS_PASSWORD) {
      return new Response(null, { status: 303, headers: { Location: '/stats',
        'Set-Cookie': `${COOKIE}=${await token(env)}; Path=/stats; Max-Age=7776000; HttpOnly; Secure; SameSite=Strict` } });
    }
    return html(loginPage('Contraseña incorrecta.'), 401);
  }
  if (!(await authed(request, env))) return html(loginPage(''), 401);
  if (url.pathname === '/stats/refresh' && request.method === 'POST') {
    await collect(env, Math.min(365, Math.max(1, +url.searchParams.get('days') || 14)));
    return new Response(null, { status: 303, headers: { Location: '/stats' } });
  }
  if (url.pathname !== '/stats') return html('Not found', 404);
  return html(await dashboard(env));
}

// ---------------------------------------------------------------- collector
const INKVOICE_SITES = ['inkvoiceapp.com', 'app.elorate.net'];
export async function collect(env, days = 14) {
  const out = [];
  if (env.ADSTERRA_API_TOKEN) {
    try { out.push(await collectAdsterra(env, days)); } catch (e) { out.push('adsterra: ' + e.message); await logRun(env, 'adsterra', 'error: ' + e.message); }
  }
  if (env.ADMOB_REFRESH_TOKEN) {
    try { out.push(await collectAdmob(env, days)); } catch (e) { out.push('admob: ' + e.message); await logRun(env, 'admob', 'error: ' + e.message); }
  }
  return out;
}

// AdMob Network Report, per day, in USD (same currency as Adsterra). Only this account's apps (Inkvoice).
async function collectAdmob(env, days) {
  const t = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    body: new URLSearchParams({ client_id: env.ADMOB_CLIENT_ID, client_secret: env.ADMOB_CLIENT_SECRET,
      refresh_token: env.ADMOB_REFRESH_TOKEN, grant_type: 'refresh_token' }) }).then(r => r.json());
  if (!t.access_token) throw new Error('token ' + (t.error || '?'));
  const today = berlinDay(), start = addDays(today, -days);
  const d = s => ({ year: +s.slice(0, 4), month: +s.slice(5, 7), day: +s.slice(8, 10) });
  const r = await fetch(`https://admob.googleapis.com/v1/accounts/${env.ADMOB_PUBLISHER_ID}/networkReport:generate`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + t.access_token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reportSpec: { dateRange: { startDate: d(start), endDate: d(today) }, dimensions: ['DATE'],
      metrics: ['ESTIMATED_EARNINGS', 'IMPRESSIONS', 'AD_REQUESTS'], localizationSettings: { currencyCode: 'USD' } } }) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const stmts = [];
  for (const part of await r.json()) {
    const row = part.row; if (!row) continue;
    const v = row.dimensionValues.DATE.value, day = `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`, m = row.metricValues;
    for (const [k, val] of [['revenue_usd', (+(m.ESTIMATED_EARNINGS?.microsValue || 0)) / 1e6],
        ['impressions', +(m.IMPRESSIONS?.integerValue || 0)], ['ad_requests', +(m.AD_REQUESTS?.integerValue || 0)]]) {
      stmts.push(env.DB.prepare('INSERT OR REPLACE INTO metrics (day, source, key, value) VALUES (?,?,?,?)').bind(day, 'admob', k, val));
    }
  }
  for (let i = 0; i < stmts.length; i += 90) await env.DB.batch(stmts.slice(i, i + 90));
  await logRun(env, 'admob', 'ok');
  return `admob: ${stmts.length / 3} days`;
}

async function logRun(env, source, status) {
  await env.DB.prepare("DELETE FROM metrics WHERE day='_last' AND source=?").bind(source).run();
  await env.DB.prepare('INSERT OR REPLACE INTO metrics (day, source, key, value) VALUES (?,?,?,?)')
    .bind('_last', source, status.slice(0, 200), Date.now()).run();
}

async function collectAdsterra(env, days) {
  const api = async path => {
    const r = await fetch('https://api3.adsterratools.com/publisher/' + path,
      { headers: { 'X-API-Key': env.ADSTERRA_API_TOKEN, Accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  };
  const today = berlinDay();
  const start = addDays(today, -days);
  // Only Inkvoice's sites. The Adsterra account also has other sites (kihper.com): never collected here.
  const { items: all = [] } = await api('domains.json');
  const domains = all.filter(d => INKVOICE_SITES.includes(d.title));
  const stmts = [];
  for (const d of domains) {
    const { items = [] } = await api(`stats.json?start_date=${start}&finish_date=${today}&group_by=date&domain=${d.id}`);
    const src = 'adsterra:' + d.title;
    for (const it of items) {
      for (const [k, v] of [['impressions', it.impression], ['clicks', it.clicks], ['revenue_usd', it.revenue]]) {
        stmts.push(env.DB.prepare('INSERT OR REPLACE INTO metrics (day, source, key, value) VALUES (?,?,?,?)')
          .bind(it.date, src, k, Number(v) || 0));
      }
    }
  }
  for (let i = 0; i < stmts.length; i += 90) await env.DB.batch(stmts.slice(i, i + 90));
  await logRun(env, 'adsterra', 'ok');
  return `adsterra: ${domains.length} sites, ${stmts.length} values`;
}

// ---------------------------------------------------------------- page
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const usd = n => '$' + (n >= 100 ? n.toFixed(0) : n.toFixed(2));
const int = n => Math.round(n).toLocaleString('es-ES');
const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const monthLabel = m => MONTHS[+m.slice(5, 7) - 1] + ' ' + m.slice(0, 4);
const siteLabel = src => src.replace(/^adsterra:/, '');

async function dashboard(env) {
  const today = berlinDay();
  const d30 = addDays(today, -29), d7 = addDays(today, -6);
  const q = (sql, ...b) => env.DB.prepare(sql).bind(...b).all().then(r => r.results);

  const [metricRows, lastRuns, devices, active, byMonthPwa, platforms, versions, dailyPwa] = await Promise.all([
    q("SELECT day, source, key, value FROM metrics WHERE day <> '_last' ORDER BY day"),
    q("SELECT source, key, value FROM metrics WHERE day = '_last'"),
    q(`SELECT COUNT(*) n, SUM(first_prev) prev FROM (SELECT id, MAX(prev) first_prev FROM events GROUP BY id)`),
    q(`SELECT COUNT(DISTINCT CASE WHEN day = ? THEN id END) d1, COUNT(DISTINCT CASE WHEN day >= ? THEN id END) d7,
              COUNT(DISTINCT CASE WHEN day >= ? THEN id END) d30 FROM events`, today, d7, d30),
    q(`SELECT substr(day,1,7) m, COUNT(DISTINCT CASE WHEN ev='install' AND prev=0 THEN id END) new,
              COUNT(DISTINCT id) active FROM events GROUP BY m ORDER BY m DESC LIMIT 12`),
    q(`SELECT os, COUNT(DISTINCT id) n FROM events GROUP BY os ORDER BY n DESC`),
    q(`SELECT v, COUNT(DISTINCT id) n FROM events WHERE day >= ? GROUP BY v ORDER BY n DESC`, d30),
    q(`SELECT day, COUNT(DISTINCT id) n FROM events WHERE day >= ? GROUP BY day`, d30),
  ]);

  // revenue per source per month / per day
  const revSources = new Set(), monthRev = {}, dayRev = {}, imp = {};
  for (const r of metricRows) {
    const isRev = r.key === 'revenue_usd' || r.key === 'earnings_usd';
    if (r.key === 'impressions') { const m = r.day.slice(0, 7); imp[m] ??= {}; imp[m][r.source] = (imp[m][r.source] || 0) + r.value; }
    if (!isRev) continue;
    revSources.add(r.source);
    const m = r.day.slice(0, 7);
    monthRev[m] ??= {}; monthRev[m][r.source] = (monthRev[m][r.source] || 0) + r.value;
    if (r.day >= d30) { dayRev[r.day] ??= {}; dayRev[r.day][r.source] = (dayRev[r.day][r.source] || 0) + r.value; }
  }
  // Inkvoice only: AdMob (Android) + Adsterra on the PWA domains (anything else is ignored).
  const isInk = s => s === 'admob' || s === 'adsterra:inkvoiceapp.com' || s === 'adsterra:app.elorate.net';
  revSources.add('admob'); revSources.add('adsterra:inkvoiceapp.com');
  const allSources = [...revSources].sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  const sources = allSources.filter(isInk);
  const sum = o => Object.entries(o || {}).reduce((a, [k, v]) => a + (isInk(k) ? v : 0), 0);
  const thisMonth = today.slice(0, 7), lastMonth = addDays(thisMonth + '-01', -1).slice(0, 7);
  const yearTotal = Object.entries(monthRev).filter(([m]) => m.startsWith(today.slice(0, 4))).reduce((a, [, o]) => a + sum(o), 0);
  const allTotal = Object.values(monthRev).reduce((a, o) => a + sum(o), 0);
  const last30 = Object.values(dayRev).reduce((a, o) => a + sum(o), 0);
  const months = Object.keys(monthRev).sort().reverse().slice(0, 12);

  const color = src => ({ admob: '#2f6fdf', 'adsterra:inkvoiceapp.com': '#13a07a' }[src] || '#8a8fa3');
  const name = src => src === 'admob' ? 'AdMob · Android' : src === 'adsterra:inkvoiceapp.com' ? 'Adsterra · Inkvoice iPhone/web'
    : src.startsWith('adsterra:') ? 'Adsterra · ' + siteLabel(src) : src;

  // 30-day stacked bars
  const days30 = Array.from({ length: 30 }, (_, i) => addDays(d30, i));
  const maxDay = Math.max(0.01, ...days30.map(d => sum(dayRev[d])));
  const bars = days30.map((d, i) => {
    let y = 120; const x = i * 20 + 2;
    const segs = sources.map(s => { const v = (dayRev[d] || {})[s] || 0; const h = v / maxDay * 110; y -= h;
      return h > 0 ? `<rect x="${x}" y="${y.toFixed(1)}" width="16" height="${h.toFixed(1)}" fill="${color(s)}"><title>${d} · ${esc(name(s))}: ${usd(v)}</title></rect>` : ''; }).join('');
    return segs + (i % 5 === 0 ? `<text x="${x + 8}" y="136" text-anchor="middle">${d.slice(8)}/${d.slice(5, 7)}</text>` : '');
  }).join('');
  const pwaMax = Math.max(1, ...dailyPwa.map(r => r.n));
  const pwaMap = Object.fromEntries(dailyPwa.map(r => [r.day, r.n]));
  const pwaBars = days30.map((d, i) => { const v = pwaMap[d] || 0, h = v / pwaMax * 70;
    return `<rect x="${i * 20 + 2}" y="${(80 - h).toFixed(1)}" width="16" height="${h.toFixed(1)}" fill="#13a07a"><title>${d}: ${v}</title></rect>`
      + (i % 5 === 0 ? `<text x="${i * 20 + 10}" y="96" text-anchor="middle">${d.slice(8)}/${d.slice(5, 7)}</text>` : ''); }).join('');

  const status = lastRuns.map(r => `${esc(r.source)}: ${r.key === 'ok' ? 'actualizado ' + new Date(r.value).toLocaleString('es-ES', { timeZone: 'Europe/Berlin' }) : esc(r.key)}`).join(' · ') || 'sin datos aún';
  const dev = devices[0] || { n: 0, prev: 0 }, act = active[0] || {};

  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Inkvoice · estadísticas</title><style>${CSS}</style></head><body><main>
<header><div><h1>Inkvoice · estadísticas</h1><p class="sub">${today} · hora de Berlín · ${status}</p></div>
<form method="post" action="/stats/refresh"><button>Actualizar ahora</button></form></header>

<section class="tiles">
  ${tile(usd(sum(monthRev[thisMonth])), 'Inkvoice este mes', `${monthLabel(lastMonth)}: ${usd(sum(monthRev[lastMonth]))}`)}
  ${tile(usd(last30), 'últimos 30 días', 'Inkvoice · Android + iPhone')}
  ${tile(usd(yearTotal), 'en ' + today.slice(0, 4), 'total histórico ' + usd(allTotal))}
  ${tile('—', 'descargas Android', 'Google Play: por conectar', true)}
  ${tile(int(dev.n), 'apps web instaladas', `${int(act.d30 || 0)} activas en 30 días`)}
</section>

<section class="card"><h2>Ganancias de Inkvoice por día · últimos 30 días</h2>
  <div class="legend">${sources.map(s => `<span><i style="background:${color(s)}"></i>${esc(name(s))}</span>`).join('')}</div>
  <svg viewBox="0 0 600 142" class="chart">${bars}<line x1="0" x2="600" y1="120.5" y2="120.5" class="axis"/></svg>
  <p class="note">Máximo diario: ${usd(maxDay)}. Pasa el ratón sobre una barra para ver el detalle.</p>
</section>

<section class="card"><h2>Ganancias de Inkvoice por mes</h2><div class="scroll"><table>
  <thead><tr><th>Mes</th>${sources.map(s => `<th class="n">${esc(name(s))}</th>`).join('')}<th class="n">Total</th></tr></thead>
  <tbody>${months.map(m => `<tr><td>${monthLabel(m)}</td>${sources.map(s => `<td class="n">${usd((monthRev[m] || {})[s] || 0)}<small>${imp[m]?.[s] ? int(imp[m][s]) + ' impr.' : ''}</small></td>`).join('')}<td class="n b">${usd(sum(monthRev[m]))}</td></tr>`).join('') || `<tr><td colspan="9">Sin datos todavía.</td></tr>`}</tbody>
</table></div></section>

<section class="grid2">
  <div class="card"><h2>Android · Google Play</h2>
    <p class="pending">Por conectar: descargas, desinstalaciones y dispositivos activos (informes de Play Console) y las ganancias de AdMob.</p></div>
  <div class="card"><h2>App web (iPhone) · uso</h2>
    <div class="mini">${mini(act.d1 || 0, 'hoy')}${mini(act.d7 || 0, '7 días')}${mini(act.d30 || 0, '30 días')}${mini(dev.prev || 0, 'de antes del contador')}</div>
    <svg viewBox="0 0 600 100" class="chart">${pwaBars}<line x1="0" x2="600" y1="80.5" y2="80.5" class="axis"/></svg>
    <p class="note">Dispositivos activos por día. Solo cuenta la app web <b>instalada</b> en la pantalla de inicio (no la de Google Play).</p>
  </div>
</section>

<section class="grid3">
  <div class="card"><h2>App web por mes</h2><table><thead><tr><th>Mes</th><th class="n">Nuevas</th><th class="n">Activas</th></tr></thead>
    <tbody>${byMonthPwa.map(r => `<tr><td>${monthLabel(r.m)}</td><td class="n">${r.new}</td><td class="n">${r.active}</td></tr>`).join('') || '<tr><td colspan="3">Sin datos.</td></tr>'}</tbody></table></div>
  <div class="card"><h2>Plataforma</h2><table><tbody>${platforms.map(r => `<tr><td>${{ ios: 'iPhone / iPad', android: 'Android (web)', other: 'Otro' }[r.os] || esc(r.os)}</td><td class="n">${r.n}</td></tr>`).join('') || '<tr><td>Sin datos.</td></tr>'}</tbody></table></div>
  <div class="card"><h2>Versión (30 días)</h2><table><tbody>${versions.map(r => `<tr><td>${esc(r.v)}</td><td class="n">${r.n}</td></tr>`).join('') || '<tr><td>Sin datos.</td></tr>'}</tbody></table></div>
</section>
<p class="foot">Los datos de anuncios se recogen cada 6 horas; Adsterra puede corregir las cifras de los últimos días. El contador de la app web se reinició el 29-12-2026 (los datos de Hostinger no se trasladaron).</p>
</main></body></html>`;
}
const order = s => s === 'admob' ? 0 : s === 'adsterra:inkvoiceapp.com' ? 1 : 2;
const tile = (v, label, sub, muted) => `<div class="tile${muted ? ' muted' : ''}"><b>${v}</b><span>${label}</span><small>${sub}</small></div>`;
const mini = (v, l) => `<div><b>${v}</b><span>${l}</span></div>`;

function loginPage(msg) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Inkvoice · estadísticas</title><style>${CSS}</style></head><body>
<form method="post" action="/stats" class="login card"><h1>Inkvoice · estadísticas</h1>
<input type="password" name="password" placeholder="Contraseña" autofocus required autocomplete="current-password">
<button>Entrar</button>${msg ? `<p class="err">${msg}</p>` : ''}</form></body></html>`;
}

const CSS = `
:root{--bg:#f5f6f9;--card:#fff;--ink:#1c2233;--mute:#6b7287;--line:#e4e7ee;--accent:#2e3d6b}
@media(prefers-color-scheme:dark){:root{--bg:#12151d;--card:#1b2030;--ink:#e8ebf3;--mute:#9aa1b5;--line:#2b3144;--accent:#9db0ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:1080px;margin:0 auto;padding:28px 18px 40px}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:18px}
h1{font-size:24px;margin:0}h2{font-size:15px;margin:0 0 12px}.sub,.note,.foot{color:var(--mute);font-size:13px;margin:4px 0 0}
.foot{margin-top:18px}button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:9px 14px;font:inherit;cursor:pointer}
@media(prefers-color-scheme:dark){button{color:#10131c}}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:14px}
.tile,.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}
.tile b{display:block;font-size:28px;font-variant-numeric:tabular-nums}.tile span{display:block}.tile small{color:var(--mute)}
.tile.muted b{color:var(--mute)}.card{margin-bottom:14px}
.grid2,.grid3{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}.grid3{grid-template-columns:repeat(auto-fit,minmax(220px,1fr))}
.grid2 .card,.grid3 .card{margin:0}.grid2,.grid3{margin-bottom:14px}
.chart{width:100%;height:auto;display:block}.chart text{font-size:10px;fill:var(--mute)}.axis{stroke:var(--line)}
.legend{display:flex;flex-wrap:wrap;gap:14px;font-size:13px;color:var(--mute);margin-bottom:6px}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{padding:8px 6px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{font-size:12px;color:var(--mute);font-weight:600}.n{text-align:right}.b{font-weight:700}td small{display:block;color:var(--mute);font-size:11px}
.scroll{overflow-x:auto}.mini{display:flex;gap:18px;margin-bottom:10px}.mini b{display:block;font-size:22px}.mini span{color:var(--mute);font-size:12px}
.pending{color:var(--mute)}.login{max-width:340px;margin:18vh auto;display:flex;flex-direction:column;gap:12px}
.login input{padding:10px;border:1px solid var(--line);border-radius:8px;font:inherit;background:var(--bg);color:var(--ink)}.err{color:#d14343;margin:0}
`;
