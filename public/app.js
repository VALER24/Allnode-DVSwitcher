'use strict';

// DVSwitch Changer front panel. Plain JS, no build step, no dependencies.

const $ = (id) => document.getElementById(id);

const el = {
  banner: $('banner'), nodeMeta: $('nodeMeta'), lamp: $('lamp'), stateText: $('stateText'),
  readout: $('readout'), readoutSub: $('readoutSub'), typeRow: $('typeRow'),
  targetLegend: $('targetLegend'), target: $('target'),
  btnConnect: $('btnConnect'), btnDisconnect: $('btnDisconnect'), btnAllOff: $('btnAllOff'),
  dcFirst: $('dcFirst'), memRow: $('memRow'), memEmpty: $('memEmpty'), memName: $('memName'),
  btnStore: $('btnStore'), log: $('log'), toast: $('toast'),
  footHost: $('footHost'), footConf: $('footConf'),
};

// AllStar and EchoLink sit alongside the digital modes: from the operator's
// side of the screen they are all just "what am I linking to".
const ANALOG = [
  { id: 'allstar', label: 'AllStar', legend: 'AllStar node', ph: 'node number', numeric: true },
  { id: 'echolink', label: 'EchoLink', legend: 'EchoLink node', ph: 'node number', numeric: true },
];

const MODE_HINT = {
  DMR: { legend: 'DMR talkgroup', ph: 'talkgroup' },
  YSF: { legend: 'YSF reflector', ph: 'reflector' },
  NXDN: { legend: 'NXDN talkgroup', ph: 'talkgroup' },
  P25: { legend: 'P25 talkgroup', ph: 'talkgroup' },
  DSTAR: { legend: 'D-STAR reflector', ph: 'e.g. REF001C', numeric: false },
  M17: { legend: 'M17 reflector', ph: 'e.g. M17USA', numeric: false },
};

let state = { types: [], selected: null, favorites: [], busy: false, logCount: 0 };
let poll = null;

// ------------------------------------------------------------------ transport

async function api(path, opts = {}) {
  const res = await fetch(`/api${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Server returned ${res.status} with no JSON body`);
  }
  if (!res.ok || data.ok === false) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------------------------------------------------------------------- chrome

let toastTimer;
function toast(msg, bad = false) {
  el.toast.textContent = msg;
  el.toast.classList.toggle('bad', bad);
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), bad ? 6000 : 3200);
}

function banner(html, kind) {
  if (!html) { el.banner.hidden = true; return; }
  el.banner.className = `banner ${kind || ''}`;
  el.banner.innerHTML = html;
  el.banner.hidden = false;
}

function setBusy(on) {
  state.busy = on;
  for (const b of [el.btnConnect, el.btnDisconnect, el.btnAllOff, el.btnStore]) b.disabled = on;
  el.lamp.classList.toggle('busy', on);
  if (on) { el.stateText.textContent = 'Working'; el.stateText.classList.remove('on'); }
}

// -------------------------------------------------------------------- readout

function describe(link) {
  if (!link) return null;
  const t = String(link.type).toLowerCase();
  if (t === 'allstar') return { main: `AllStar ${link.target}`, sub: 'connected via *3' };
  if (t === 'echolink') return { main: `EchoLink ${link.target}`, sub: 'connected via *33' };
  return { main: `${link.mode} ${link.target}`, sub: `bridged through node ${link.bridgeNode || ''}` };
}

function paintStatus(s) {
  if (s.initError) {
    banner(
      `<strong>No node found in ${s.rptConf || 'rpt.conf'}.</strong> ${s.initError}<br>` +
      `Set <code>"node"</code> in config.json, then restart the service.`,
      ''
    );
  } else {
    banner(null);
  }

  el.nodeMeta.innerHTML = s.node
    ? `Node ${s.node} &nbsp;&middot;&nbsp; Bridge ${s.bridgeNode}${s.dryRun ? ' &nbsp;&middot;&nbsp; DRY RUN' : ''}`
    : 'Node not detected';

  const d = describe(s.current);
  if (d) {
    el.readout.textContent = d.main;
    el.readout.classList.remove('idle');
    el.readoutSub.textContent = d.sub + (s.current.at ? ` · ${new Date(s.current.at).toLocaleTimeString()}` : '');
    el.lamp.classList.add('on');
    el.stateText.textContent = 'Linked';
    el.stateText.classList.add('on');
  } else {
    el.readout.textContent = 'Not linked';
    el.readout.classList.add('idle');
    el.readoutSub.textContent = s.node ? 'Pick a link type and enter a target' : '';
    el.lamp.classList.remove('on');
    el.stateText.textContent = 'Idle';
    el.stateText.classList.remove('on');
  }

  el.dcFirst.checked = !!s.disconnectFirst;
  el.footHost.textContent = s.host || '';
  el.footConf.textContent = s.rptConf || '';

  if (s.modes && !state.types.length) buildTypes(s.modes);
  if (s.favorites) paintMemory(s.favorites);
}

// ---------------------------------------------------------------- link types

function buildTypes(modes) {
  state.types = [
    ...ANALOG,
    ...modes.map((m) => ({
      id: 'digital', mode: m, label: m === 'DSTAR' ? 'D-STAR' : m,
      ...(MODE_HINT[m] || { legend: `${m} talkgroup`, ph: 'talkgroup' }),
    })),
  ];

  el.typeRow.innerHTML = '';
  state.types.forEach((t, i) => {
    const b = document.createElement('button');
    b.className = 'key';
    b.type = 'button';
    b.textContent = t.label;
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', () => selectType(i));
    el.typeRow.appendChild(b);
  });

  selectType(0);
}

function selectType(i) {
  state.selected = i;
  const t = state.types[i];
  [...el.typeRow.children].forEach((b, j) => b.setAttribute('aria-pressed', String(j === i)));
  el.targetLegend.textContent = t.legend;
  el.target.placeholder = t.ph;
  el.target.inputMode = t.numeric === false ? 'text' : 'numeric';
}

function currentTarget() {
  const t = state.types[state.selected];
  const value = el.target.value.trim();
  return { type: t.id, mode: t.mode, target: value };
}

// ----------------------------------------------------------- memory channels

function paintMemory(list) {
  state.favorites = list;
  el.memRow.innerHTML = '';
  el.memEmpty.hidden = list.length > 0;

  list.forEach((f, i) => {
    const b = document.createElement('button');
    b.className = 'key mem-key';
    b.type = 'button';
    const t = String(f.type).toLowerCase();
    const tag = t === 'digital' || t === 'dv' ? f.mode : t === 'echolink' ? 'EchoLink' : 'AllStar';
    b.innerHTML =
      `<span class="mem-num">M${i + 1}</span>` +
      `<span class="mem-name"></span>` +
      `<span class="mem-tgt">${escapeHtml(tag)} ${escapeHtml(f.target || '')}</span>`;
    b.querySelector('.mem-name').textContent = f.name;
    b.addEventListener('click', () => recall(f));

    const del = document.createElement('button');
    del.className = 'mem-del';
    del.type = 'button';
    del.textContent = '\u00d7';
    del.title = `Delete ${f.name}`;
    del.setAttribute('aria-label', `Delete memory channel ${f.name}`);
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteMemory(i, f.name);
    });
    b.appendChild(del);

    el.memRow.appendChild(b);
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function recall(f) {
  // Reflect the channel in the controls so it's obvious what is about to happen.
  const t = String(f.type).toLowerCase();
  const idx = state.types.findIndex((x) =>
    t === 'digital' || t === 'dv' ? x.id === 'digital' && x.mode === String(f.mode).toUpperCase() : x.id === t
  );
  if (idx >= 0) selectType(idx);
  el.target.value = f.target || '';
  await doConnect();
}

async function deleteMemory(i, name) {
  if (!confirm(`Delete memory channel "${name}"?`)) return;
  try {
    const r = await api('/favorites', { method: 'POST', body: { delete: i } });
    paintMemory(r.favorites);
    toast(`Deleted ${name}`);
  } catch (err) {
    toast(err.message, true);
  }
}

async function storeMemory() {
  const t = currentTarget();
  const name = el.memName.value.trim() || `${t.mode || t.type} ${t.target}`;
  if (!t.target) return toast('Enter a target first', true);
  try {
    const r = await api('/favorites', { method: 'POST', body: { ...t, name } });
    paintMemory(r.favorites);
    el.memName.value = '';
    toast(`Stored ${name}`);
  } catch (err) {
    toast(err.message, true);
  }
}

// -------------------------------------------------------------------- the log

function appendLog(lines) {
  for (const raw of lines) {
    const text = typeof raw === 'string' ? raw : raw.line;
    const stamp = typeof raw === 'string' ? new Date() : new Date(raw.t);
    const div = document.createElement('div');
    div.className =
      'log-line ' +
      (/^ERROR/.test(text) ? 'err' : /^WARN/.test(text) ? 'warn' : /^(EXEC|DRY)/.test(text) ? 'exec' : '');
    const ts = document.createElement('span');
    ts.className = 'ts';
    ts.textContent = stamp.toLocaleTimeString([], { hour12: false });
    div.appendChild(ts);
    div.appendChild(document.createTextNode(text));
    el.log.appendChild(div);
  }
  while (el.log.children.length > 300) el.log.removeChild(el.log.firstChild);
  el.log.scrollTop = el.log.scrollHeight;
}

// -------------------------------------------------------------------- actions

async function act(fn, okMsg) {
  if (state.busy) return;
  setBusy(true);
  try {
    const r = await fn();
    if (r.log) appendLog(r.log);
    if (r.status) paintStatus(r.status);
    toast(okMsg(r));
  } catch (err) {
    appendLog([`ERROR ${err.message}`]);
    toast(err.message, true);
    refresh();
  } finally {
    setBusy(false);
  }
}

function doConnect() {
  const t = currentTarget();
  if (!t.target) {
    toast('Enter a target first', true);
    el.target.focus();
    return Promise.resolve();
  }
  return act(
    () => api('/connect', { method: 'POST', body: { ...t, disconnectFirst: el.dcFirst.checked } }),
    () => `Connected to ${t.mode ? t.mode + ' ' : ''}${t.target}`
  );
}

function doDisconnect() {
  const t = currentTarget();
  const body = t.target ? t : null;
  return act(
    () => api('/disconnect', { method: 'POST', body: body || {} }),
    () => 'Disconnected'
  );
}

function doAllOff() {
  return act(() => api('/disconnect-all', { method: 'POST', body: {} }), () => 'All links dropped');
}

// --------------------------------------------------------------------- poll

async function refresh() {
  try {
    const s = await api('/status');
    paintStatus(s);
    banner(el.banner.hidden ? null : el.banner.innerHTML, el.banner.className.includes('warn') ? 'warn' : '');
  } catch (err) {
    banner(`<strong>Lost contact with the node.</strong> ${escapeHtml(err.message)}`, '');
  }
}

async function loadLog() {
  try {
    const r = await api(`/log?since=${state.logCount}`);
    if (r.log.length) appendLog(r.log);
    state.logCount = r.total;
  } catch {
    /* the status poll already reports connectivity */
  }
}

// --------------------------------------------------------------------- wiring

el.btnConnect.addEventListener('click', doConnect);
el.btnDisconnect.addEventListener('click', doDisconnect);
el.btnAllOff.addEventListener('click', () => {
  if (confirm('Drop every link on this node?')) doAllOff();
});
el.btnStore.addEventListener('click', storeMemory);

el.target.addEventListener('keydown', (e) => { if (e.key === 'Enter') doConnect(); });
el.memName.addEventListener('keydown', (e) => { if (e.key === 'Enter') storeMemory(); });

el.dcFirst.addEventListener('change', async () => {
  try {
    await api('/settings', { method: 'POST', body: { disconnectFirst: el.dcFirst.checked } });
  } catch (err) {
    toast(err.message, true);
  }
});

// Number keys 1-9 recall a memory channel, unless you're typing in a field.
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
  const n = Number(e.key);
  if (n >= 1 && n <= 9 && state.favorites[n - 1]) {
    e.preventDefault();
    recall(state.favorites[n - 1]);
  }
});

(async function start() {
  await refresh();
  await loadLog();
  poll = setInterval(() => {
    if (!state.busy && !document.hidden) { refresh(); loadLog(); }
  }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { refresh(); loadLog(); } });
})();
