#!/usr/bin/env node
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const { LinkManager } = require('./index');

// ---------------------------------------------------------------- config load

const CONFIG_PATHS = [
  process.env.DVSWITCH_CHANGER_CONFIG,
  path.join(__dirname, 'config.json'),
  '/etc/allnode/dvswitch-changer.json',
  '/etc/dvswitch-changer.json',
].filter(Boolean);

function loadConfig() {
  for (const p of CONFIG_PATHS) {
    try {
      const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
      cfg.__source = p;
      return cfg;
    } catch {
      /* next */
    }
  }
  return {};
}

const fileCfg = loadConfig();

const WEB = {
  port: Number(process.env.PORT || fileCfg.web?.port || 8080),
  host: process.env.HOST || fileCfg.web?.host || '0.0.0.0',
  // { "user": "...", "pass": "..." } enables HTTP Basic auth. null = open.
  auth: fileCfg.web?.auth || null,
  favoritesFile:
    fileCfg.web?.favoritesFile || '/var/lib/allnode/dvswitch-favorites.json',
  logLines: Number(fileCfg.web?.logLines || 300),
};

const PUBLIC_DIR = path.join(__dirname, 'public');

// ------------------------------------------------------------- link manager

const ringLog = [];
let capture = null;

function pushLog(line) {
  const entry = { t: new Date().toISOString(), line };
  ringLog.push(entry);
  while (ringLog.length > WEB.logLines) ringLog.shift();
  if (capture) capture.push(line);
  return entry;
}

const lm = new LinkManager({ ...fileCfg, onLog: pushLog });

let initError = null;
try {
  lm.init();
} catch (err) {
  initError = err.message;
  pushLog(`ERROR ${err.message}`);
}

// Favorites live in their own file so we never rewrite the user's config.json.
function readFavorites() {
  try {
    const f = JSON.parse(fs.readFileSync(WEB.favoritesFile, 'utf8'));
    if (Array.isArray(f)) return f;
  } catch {
    /* fall through */
  }
  return Array.isArray(fileCfg.favorites) ? fileCfg.favorites : [];
}

function writeFavorites(list) {
  const f = WEB.favoritesFile;
  const tmp = `${f}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o644 });
  fs.renameSync(tmp, f);
  return list;
}

// -------------------------------------------------------------------- mutex

// One command sequence at a time. Without this, two phones hitting Connect at
// once could interleave an ilink6 into the middle of the other's sequence.
let chain = Promise.resolve();
let busy = false;

function serialize(fn) {
  const run = chain.then(async () => {
    busy = true;
    capture = [];
    try {
      const result = await fn();
      return { result, log: capture };
    } finally {
      capture = null;
      busy = false;
    }
  });
  chain = run.catch(() => {});
  return run;
}

// --------------------------------------------------------------- http helpers

function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(code, {
    'Content-Length': buf.length,
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(buf);
}

function sendJson(res, code, obj) {
  send(res, code, JSON.stringify(obj), {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function timingSafeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function authed(req) {
  if (!WEB.auth || !WEB.auth.user) return true;
  const h = req.headers.authorization || '';
  if (!h.toLowerCase().startsWith('basic ')) return false;
  const [user, pass] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  return timingSafeEqual(user || '', WEB.auth.user) && timingSafeEqual(pass || '', WEB.auth.pass || '');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  // Directory traversal guard.
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    send(res, 200, data, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
  });
}

// -------------------------------------------------------------------- routes

async function statusPayload() {
  const s = await lm.status().catch((err) => ({ error: err.message }));
  return {
    ...s,
    initError,
    busy,
    modes: lm.cfg.modes,
    dryRun: !!lm.cfg.dryRun,
    favorites: readFavorites(),
    host: os.hostname(),
  };
}

async function handleApi(req, res, url) {
  const route = url.pathname.replace(/^\/api/, '') || '/';
  const method = req.method.toUpperCase();

  if (method === 'GET' && route === '/status') {
    return sendJson(res, 200, { ok: true, ...(await statusPayload()) });
  }

  if (method === 'GET' && route === '/log') {
    const since = Number(url.searchParams.get('since') || 0);
    return sendJson(res, 200, { ok: true, log: ringLog.slice(since), total: ringLog.length });
  }

  if (method === 'GET' && route === '/favorites') {
    return sendJson(res, 200, { ok: true, favorites: readFavorites() });
  }

  if (initError && method === 'POST') {
    return sendJson(res, 503, {
      ok: false,
      error: `Node not detected: ${initError}`,
    });
  }

  if (method === 'POST') {
    const body = await readBody(req);

    switch (route) {
      case '/connect': {
        const { result, log } = await serialize(() => lm.connect(body));
        return sendJson(res, 200, { ok: true, result, log, status: await statusPayload() });
      }
      case '/disconnect': {
        const { result, log } = await serialize(() =>
          body && body.type ? lm.disconnect(body) : lm.disconnect()
        );
        return sendJson(res, 200, { ok: true, result, log, status: await statusPayload() });
      }
      case '/disconnect-all': {
        const { result, log } = await serialize(() => lm.disconnectAll());
        return sendJson(res, 200, { ok: true, result, log, status: await statusPayload() });
      }
      case '/settings': {
        if (typeof body.disconnectFirst === 'boolean') lm.setDisconnectFirst(body.disconnectFirst);
        return sendJson(res, 200, { ok: true, status: await statusPayload() });
      }
      case '/favorites': {
        const list = readFavorites();
        if (body.delete !== undefined) {
          const i = Number(body.delete);
          if (!Number.isInteger(i) || i < 0 || i >= list.length) throw new Error('No such memory channel');
          list.splice(i, 1);
        } else {
          if (!body.name || !body.type) throw new Error('Memory channel needs a name and a link type');
          if (list.length >= 24) throw new Error('All 24 memory channels are full');
          list.push({
            name: String(body.name).slice(0, 24),
            type: String(body.type),
            mode: body.mode ? String(body.mode) : undefined,
            target: String(body.target || ''),
          });
        }
        writeFavorites(list);
        return sendJson(res, 200, { ok: true, favorites: list });
      }
    }
  }

  return sendJson(res, 404, { ok: false, error: `No such endpoint: ${method} ${url.pathname}` });
}

// -------------------------------------------------------------------- server

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (!authed(req)) {
    return send(res, 401, 'Authentication required', {
      'WWW-Authenticate': 'Basic realm="DVSwitch Changer", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
    });
  }

  if (url.pathname.startsWith('/api/')) {
    // Reject cross-origin form posts; this endpoint keys a transmitter.
    if (req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin) {
        try {
          if (new URL(origin).host !== req.headers.host) {
            return sendJson(res, 403, { ok: false, error: 'Cross-origin request refused' });
          }
        } catch {
          return sendJson(res, 403, { ok: false, error: 'Cross-origin request refused' });
        }
      }
    }
    return handleApi(req, res, url).catch((err) =>
      sendJson(res, 400, { ok: false, error: err.message, log: capture || [] })
    );
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
  return serveStatic(req, res, url.pathname);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${WEB.port} is already in use. Set "web.port" in config.json or PORT=.`);
  } else if (err.code === 'EACCES') {
    console.error(`Not allowed to bind port ${WEB.port}. Run as root or pick a port above 1024.`);
  } else {
    console.error(err.message);
  }
  process.exit(1);
});

server.listen(WEB.port, WEB.host, () => {
  const where = WEB.host === '0.0.0.0' ? `${os.hostname()}.local` : WEB.host;
  console.log(`DVSwitch Changer  http://${where}:${WEB.port}`);
  console.log(
    initError
      ? `  node       NOT DETECTED — ${initError}`
      : `  node       ${lm.node}   bridge ${lm.bridgeNode}`
  );
  console.log(`  rpt.conf   ${lm.cfg.rptConf}`);
  console.log(`  config     ${fileCfg.__source || '(defaults)'}`);
  console.log(`  auth       ${WEB.auth?.user ? `basic, user "${WEB.auth.user}"` : 'OPEN — anyone on the LAN can key your node'}`);
  if (lm.cfg.dryRun) console.log('  DRY RUN    no commands will actually be executed');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
