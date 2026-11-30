// Water Well Scraper — local web UI (no build step). Talks to the /api of `well-scraper ui`.

// The server opens the page as /?t=<token>; keep it for the session and drop it from the URL.
const params = new URLSearchParams(location.search);
if (params.get('t')) {
  sessionStorage.setItem('ws-token', params.get('t'));
  history.replaceState(null, '', location.pathname + location.hash);
}
const TOKEN = sessionStorage.getItem('ws-token') || '';
const view = document.getElementById('view');
let cleanup = () => {};

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', 'x-ws-token': TOKEN, ...(opts.headers || {}) } });
  if (res.status === 204) return null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { body, status: res.status });
  return body;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (n) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('en-US'));
const dur = (ms) => { if (!ms && ms !== 0) return '—'; const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`; };
const badge = (s) => `<span class="badge ${esc(s)}">${esc(String(s).replace(/_/g, ' '))}</span>`;
const fileUrl = (runId, path) => `/api/runs/${encodeURIComponent(runId)}/files/${path.split('/').map(encodeURIComponent).join('/')}?t=${encodeURIComponent(TOKEN)}`;

function noToken() {
  view.innerHTML = `<div class="card"><h1>Open the UI from the command line</h1><p class="sub">This page needs the access token printed by <code>well-scraper ui</code>. Run it again and use the link it prints.</p></div>`;
}

// ───────────────────────────── New run ─────────────────────────────
async function renderNew() {
  const states = await api('/api/states');
  const sorted = [...states.filter((s) => s.supported), ...states.filter((s) => !s.supported)];
  view.innerHTML = `
    <h1>New run</h1>
    <p class="sub">Collect public well data for one county. ${esc(states.filter((s) => s.supported).map((s) => s.abbr).join(', '))} have state sources (each tried by every method it offers: API, file download, browser); every county gets the USGS + Water Quality Portal baseline.</p>
    <form id="f" class="card" autocomplete="off">
      <div class="grid">
        <div><label for="state">State</label>
          <select id="state" required>${sorted.map((s) => `<option value="${s.abbr}">${esc(s.name)}${s.supported ? '' : ' — USGS/WQP only'}</option>`).join('')}</select></div>
        <div><label for="county">County</label>
          <input id="county" type="text" list="county-list" placeholder="Start typing…" required />
          <datalist id="county-list"></datalist></div>
      </div>
      <h2>Data</h2>
      <div class="checks">
        <label><input type="checkbox" name="data" value="wells" checked /> Wells (location &amp; construction)</label>
        <label><input type="checkbox" name="data" value="levels" checked /> Water levels</label>
        <label><input type="checkbox" name="data" value="quality" checked /> Water quality</label>
      </div>
      <h2>Sources</h2>
      <div id="sources" class="sources"></div>
      <h2>Date range <span class="hint">(levels &amp; quality; optional)</span></h2>
      <div class="grid">
        <div><label for="since">From</label><input id="since" type="date" /></div>
        <div><label for="until">To</label><input id="until" type="date" /></div>
      </div>
      <details style="margin-top:16px"><summary>Advanced</summary>
        <div class="grid" style="margin-top:10px">
          <div><label for="max">Max records per type per source <span class="hint">(testing)</span></label><input id="max" type="number" min="1" /></div>
          <div class="checks" style="align-items:end">
            <label><input id="nocache" type="checkbox" /> Bypass cache</label>
            <label><input id="headed" type="checkbox" /> Show browser</label>
          </div>
        </div>
      </details>
      <div id="err"></div>
      <div class="row" style="margin-top:16px"><span class="spacer"></span><button class="primary" type="submit">Start run</button></div>
    </form>`;
  const $ = (id) => document.getElementById(id);
  const stateSel = $('state');
  const saved = localStorageGet('ws-last-state');
  if (saved && states.some((s) => s.abbr === saved)) stateSel.value = saved;
  let counties = [];

  async function loadState() {
    counties = await api(`/api/states/${stateSel.value}/counties`);
    $('county-list').innerHTML = counties.map((c) => `<option value="${esc(c.name)}"></option>`).join('');
    const sources = await api(`/api/sources?state=${stateSel.value}`);
    $('sources').innerHTML = sources.map((s) => {
      const cred = s.credentials.map((c) => `${c.key}: ${c.configured ? `<span class="badge ok">set</span>` : c.required ? `<a href="#/credentials" class="badge err">needs credential</a>` : `<span class="badge">optional, not set</span>`}`).join(' ');
      return `<label class="source"><input type="checkbox" name="src" value="${s.id}" checked data-types="${s.dataTypes.join(',')}" />
        <span><b>${esc(s.name)}</b> <span class="badge">${s.strategy}</span><br/>
        <span class="meta">${s.id} · ${s.dataTypes.join(', ')}${cred ? ' · ' + cred : ''}</span>
        ${s.note ? `<br/><span class="meta">${esc(s.note)}</span>` : ''}</span></label>`;
    }).join('');
  }
  stateSel.addEventListener('change', () => { localStorageSet('ws-last-state', stateSel.value); $('county').value = ''; loadState(); });
  await loadState();

  $('f').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('err').innerHTML = '';
    const data = [...document.querySelectorAll('input[name=data]:checked')].map((i) => i.value);
    const sources = [...document.querySelectorAll('input[name=src]:checked')].map((i) => i.value);
    if (!data.length) return ($('err').innerHTML = `<div class="error-box">Pick at least one data type.</div>`);
    if (!sources.length) return ($('err').innerHTML = `<div class="error-box">Pick at least one source.</div>`);
    const body = { state: stateSel.value, county: $('county').value.trim(), dataTypes: data, sources, since: $('since').value || undefined, until: $('until').value || undefined, maxRecords: $('max').value || undefined, noCache: $('nocache').checked, headed: $('headed').checked };
    try {
      const { runId } = await api('/api/runs', { method: 'POST', body: JSON.stringify(body) });
      location.hash = `#/runs/${runId}`;
    } catch (err) {
      const sug = err.body?.suggestions?.length ? ` Did you mean: ${err.body.suggestions.map(esc).join(', ')}?` : '';
      $('err').innerHTML = `<div class="error-box">${esc(err.message)}.${sug}</div>`;
    }
  });
}

function localStorageGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function localStorageSet(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } }

// ───────────────────────────── Run detail ─────────────────────────────
async function renderRun(runId) {
  let run;
  try { run = await api(`/api/runs/${encodeURIComponent(runId)}`); } catch (e) { view.innerHTML = `<div class="error-box">${esc(e.message)}</div>`; return; }
  const adapters = new Map((run.adapters || []).map((a) => [a.id, a]));
  const logs = [];
  let level = 'info';
  let autoscroll = true;
  let state = { status: run.status, phase: run.phase, summary: run.summary, runId: run.runId, label: run.label };
  const started = Date.now();

  view.innerHTML = `
    <div class="row"><div><h1 id="title"></h1><p class="sub mono" id="rid"></p></div><span class="spacer"></span>
      <span id="status"></span><button id="cancel" class="danger">Cancel</button></div>
    <div class="card"><div class="kpis" id="kpis"></div></div>
    <div class="card table-wrap"><table><thead><tr><th>Source</th><th>Status</th><th class="num">Wells</th><th class="num">Levels</th><th class="num">Quality</th><th class="num">Requests</th><th class="num">Retries</th><th class="num">Time</th></tr></thead><tbody id="adapters"></tbody></table></div>
    <div id="finished"></div>
    <div class="card"><div class="row" style="margin-bottom:8px"><b>Log</b><span class="spacer"></span>
      <select id="lvl" style="width:auto"><option value="info">info+</option><option value="warn">warn+</option><option value="error">errors</option></select>
      <label class="checks"><label><input id="auto" type="checkbox" checked /> auto-scroll</label></label></div>
      <div id="log" class="log"></div></div>`;
  const $ = (id) => document.getElementById(id);
  $('lvl').onchange = (e) => { level = e.target.value; drawLog(); };
  $('auto').onchange = (e) => { autoscroll = e.target.checked; };
  $('cancel').onclick = async () => { $('cancel').disabled = true; await api(`/api/runs/${encodeURIComponent(state.runId)}/cancel`, { method: 'POST' }).catch(() => {}); };

  const rank = { info: 30, warn: 40, error: 50, fatal: 60 };
  function drawLog() {
    const min = rank[level];
    const el = $('log');
    el.innerHTML = logs.filter((l) => (rank[l.level] ?? 30) >= min).map((l) => `<div class="${l.level}"><span class="t">${esc((l.time || '').slice(11, 19))}</span> ${l.adapter ? `[${esc(l.adapter)}] ` : ''}${esc(l.msg)}</div>`).join('');
    if (autoscroll) el.scrollTop = el.scrollHeight;
  }
  function draw() {
    const done = !!state.summary || ['success', 'partial', 'failed', 'cancelled'].includes(state.status);
    $('title').textContent = state.label || 'Run';
    $('rid').textContent = state.runId;
    $('status').innerHTML = `${badge(state.status)} <span class="note">${esc(done ? '' : state.phase || '')}</span>`;
    $('cancel').style.display = done ? 'none' : '';
    const list = [...adapters.values()];
    const tot = { wells: 0, levels: 0, quality: 0 };
    for (const a of list) for (const k of Object.keys(tot)) tot[k] += a.counts?.[k] || 0;
    const t = state.summary?.totals || tot;
    $('kpis').innerHTML = [['Wells', t.wells], ['Water levels', t.levels], ['Quality results', t.quality], ['Elapsed', null]].map(([k, v]) =>
      `<div class="kpi"><b>${k === 'Elapsed' ? dur(state.summary?.durationMs ?? Date.now() - started) : fmt(v)}</b><span>${k}</span></div>`).join('');
    $('adapters').innerHTML = list.map((a) => `<tr><td><b>${esc(a.id)}</b> <span class="badge">${esc(a.strategy || '')}</span>${a.phase && a.status === 'running' ? `<div class="note">${esc(a.phase)}</div>` : ''}${a.error ? `<div class="note" style="color:var(--err)">${esc(a.error.message)}</div>` : ''}</td>
      <td>${badge(a.status)}</td>${['wells', 'levels', 'quality'].map((k) => `<td class="num">${a.dataTypes?.includes(k) ? fmt(a.counts?.[k]) : '—'}</td>`).join('')}
      <td class="num">${fmt(a.requests)}${a.cachedRequests ? ` <span class="note">(+${fmt(a.cachedRequests)} cached)</span>` : ''}</td><td class="num">${fmt(a.retries)}</td><td class="num">${dur(a.durationMs)}</td></tr>`).join('');
    if (done && state.summary) drawFinished();
  }
  let filesDrawn = false;
  async function drawFinished() {
    if (filesDrawn) return;
    filesDrawn = true;
    const s = state.summary;
    const files = await api(`/api/runs/${encodeURIComponent(s.runId)}/files`).catch(() => []);
    const order = ['day/wells.csv', 'day/water_levels.csv', 'day/water_quality.csv', 'day/duplicates.csv', 'day/day-summary.md', 'run-summary.md', 'rejected.jsonl', 'run.log.jsonl'];
    const rank = (p) => { const i = order.indexOf(p); return i < 0 ? 100 : i; };
    files.sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
    $('finished').innerHTML = `
      ${s.warnings?.length ? `<div class="card"><b>Warnings</b><ul>${s.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}
      ${s.notes?.length ? `<div class="card note">${s.notes.map(esc).join('<br/>')}</div>` : ''}
      <div class="card"><div class="row"><b>Data collected on ${esc(s.day || '')}</b><span class="spacer"></span><span class="note mono">${esc(s.outputDir)}</span></div>
      ${s.dayTotals ? `<p class="note">The ${esc(s.day)} dataset for this county now holds ${fmt(s.dayTotals.wells)} wells, ${fmt(s.dayTotals.levels)} levels and ${fmt(s.dayTotals.quality)} quality results (all runs that day, merged). This run collected ${fmt(s.totals.wells)} / ${fmt(s.totals.levels)} / ${fmt(s.totals.quality)}.</p>` : ''}
      <div class="table-wrap"><table><tbody>${files.map((f) => `<tr><td><a href="${fileUrl(s.runId, f.path)}">${esc(f.path.replace(/^day\//, ''))}</a> <span class="badge">${f.scope === 'day' ? 'day' : 'this run'}</span></td><td class="num">${(f.bytes / 1024).toFixed(1)} KB</td></tr>`).join('')}</tbody></table></div></div>`;
  }

  draw();
  drawLog();
  const es = new EventSource(`/api/runs/${encodeURIComponent(run.runId)}/events?t=${encodeURIComponent(TOKEN)}`);
  let pending = false;
  const schedule = () => { if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; draw(); drawLog(); }); } };
  es.addEventListener('run.started', (e) => { const d = JSON.parse(e.data); state.runId = d.runId; history.replaceState(null, '', `#/runs/${d.runId}`); schedule(); });
  es.addEventListener('run.status', (e) => { const d = JSON.parse(e.data); state.status = d.status === 'queued' ? 'queued' : d.status || state.status; state.phase = d.phase; if (state.status === 'queued' && d.phase !== 'queued') state.status = 'running'; schedule(); });
  es.addEventListener('adapter.status', (e) => { const a = JSON.parse(e.data); adapters.set(a.id, a); if (state.status === 'queued') state.status = 'running'; schedule(); });
  es.addEventListener('log', (e) => { logs.push(JSON.parse(e.data)); if (logs.length > 2000) logs.shift(); schedule(); });
  es.addEventListener('run.finished', (e) => {
    const s = JSON.parse(e.data);
    if (s.runId) { state.summary = s; for (const a of s.adapters) adapters.set(a.id, a); }
    state.status = s.status;
    es.close();
    schedule();
  });
  const tick = setInterval(() => { if (!state.summary) draw(); }, 1000);
  cleanup = () => { es.close(); clearInterval(tick); };
}

// ───────────────────────────── History ─────────────────────────────
async function renderHistory() {
  const runs = await api('/api/runs');
  view.innerHTML = `
    <div class="row"><h1>History</h1><span class="spacer"></span><input id="filter" type="text" placeholder="Filter by county or state" style="max-width:280px" /></div>
    <div class="card table-wrap"><table><thead><tr><th>Started</th><th>County</th><th>Status</th><th class="num">Wells</th><th class="num">Levels</th><th class="num">Quality</th><th class="num">Time</th></tr></thead><tbody id="rows"></tbody></table>
    ${runs.length ? '' : '<p class="note">No runs yet.</p>'}</div>`;
  const draw = (q = '') => {
    document.getElementById('rows').innerHTML = runs
      .filter((r) => !q || r.label.toLowerCase().includes(q.toLowerCase()))
      .map((r) => `<tr class="click" data-id="${esc(r.runId)}"><td class="mono">${esc((r.startedAt || '').replace('T', ' ').slice(0, 16))}</td><td>${esc(r.label)}</td><td>${badge(r.status)}</td>
        <td class="num">${fmt(r.totals?.wells)}</td><td class="num">${fmt(r.totals?.levels)}</td><td class="num">${fmt(r.totals?.quality)}</td><td class="num">${dur(r.durationMs)}</td></tr>`).join('');
    document.querySelectorAll('tr.click').forEach((tr) => (tr.onclick = () => (location.hash = `#/runs/${tr.dataset.id}`)));
  };
  draw();
  document.getElementById('filter').oninput = (e) => draw(e.target.value);
}

// ───────────────────────────── Credentials ─────────────────────────────
async function renderCredentials() {
  const creds = await api('/api/credentials');
  const origin = { env: 'environment variable', 'project-env': 'project .env', 'user-env': 'user .env', keyring: 'OS credential store' };
  view.innerHTML = `
    <h1>Credentials</h1>
    <p class="sub">Looked up in order: environment → project <code>.env</code> → user <code>.env</code> → OS credential store. Values are never shown. Keys set here go to the OS credential store.</p>
    <div class="card table-wrap"><table><thead><tr><th>Key</th><th>Used by</th><th>Status</th><th>Set / replace</th></tr></thead><tbody>
    ${creds.map((c) => `<tr><td><b class="mono">${esc(c.key)}</b><div class="note">${esc(c.description)}${c.required ? ' (required)' : ' (optional)'}<br/>${esc(c.howToObtain)}</div></td>
      <td class="note">${c.adapters.map(esc).join('<br/>')}</td>
      <td>${c.configured ? `${badge('ok')} <span class="note">${esc(origin[c.origin] || c.origin)}</span>` : badge(c.required ? 'err' : 'not set')}</td>
      <td>${c.configured && c.origin !== 'keyring' ? `<span class="note">managed in ${esc(origin[c.origin] || c.origin)}</span>` : `
        <form class="row" data-key="${esc(c.key)}"><input type="password" placeholder="value" style="max-width:220px" required /><button class="primary">Save</button>
        ${c.origin === 'keyring' ? `<button type="button" class="danger" data-del="${esc(c.key)}">Delete</button>` : ''}</form>`}</td></tr>`).join('')}
    </tbody></table></div><div id="msg"></div>`;
  document.querySelectorAll('form[data-key]').forEach((f) => f.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api(`/api/credentials/${f.dataset.key}`, { method: 'PUT', body: JSON.stringify({ value: f.querySelector('input').value }) }); renderCredentials(); }
    catch (err) { document.getElementById('msg').innerHTML = `<div class="error-box">${esc(err.message)}</div>`; }
  }));
  document.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => { await api(`/api/credentials/${b.dataset.del}`, { method: 'DELETE' }); renderCredentials(); }));
}

// ───────────────────────────── Router ─────────────────────────────
async function route() {
  cleanup();
  cleanup = () => {};
  if (!TOKEN) return noToken();
  const h = location.hash || '#/new';
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', h.startsWith(`#/${a.dataset.nav}`)));
  try {
    if (h.startsWith('#/runs/')) await renderRun(decodeURIComponent(h.slice(7)));
    else if (h.startsWith('#/history')) await renderHistory();
    else if (h.startsWith('#/credentials')) await renderCredentials();
    else await renderNew();
  } catch (e) {
    view.innerHTML = `<div class="error-box">${esc(e.message)}${e.status === 401 ? ' — reopen the UI with the link printed by <code>well-scraper ui</code>.' : ''}</div>`;
  }
}
window.addEventListener('hashchange', route);
route();
