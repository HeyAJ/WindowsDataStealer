// Pocket Fax on Node.js: serves the app and runs the switchboard on one port.
//   npm start            → http://localhost:8080
// Env: PORT, DATA_FILE (where numbers are kept), TRUST_PROXY=1 (behind a reverse proxy),
//      NEW_NUMBERS_PER_HOUR (per IP, default 30), CALLS_PER_MINUTE (per phone, default 15),
//      HEARTBEAT_MS (default 30000),
//      TURN_* (see server/ice.js)

import http from 'node:http';
import { readFile, writeFile, rename, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Hub } from './hub.js';
import { iceProvider } from './ice.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../public');
const PORT = Number(process.env.PORT) || 8080;
const DATA_FILE = process.env.DATA_FILE || path.resolve(here, '../data/numbers.json');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const HEARTBEAT = Number(process.env.HEARTBEAT_MS) || 30_000; // drop sockets that stop answering pings

// ---------- number records: a JSON file, written at most once a second ----------

async function fileStore(file) {
  const map = new Map();
  try {
    for (const [k, v] of Object.entries(JSON.parse(await readFile(file, 'utf8')))) map.set(k, v);
  } catch { /* first run */ }
  let timer = null;
  let saving = Promise.resolve();
  const write = async () => {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify(Object.fromEntries(map)));
    await rename(tmp, file);
  };
  const flush = () => {
    timer = null;
    saving = saving.then(write).catch((err) => console.error('could not save numbers:', err.message));
    return saving;
  };
  return {
    async get(num) { return map.get(num) || null; },
    async put(num, rec) {
      map.set(num, rec);
      if (!timer) timer = setTimeout(flush, 1000);
    },
    async close() { if (timer) { clearTimeout(timer); await flush(); } await saving; },
  };
}

// ---------- static files ----------

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
};

// The same headers as public/_headers (used by Cloudflare).
const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' wss:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

async function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }
  let rel;
  try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { rel = ''; }
  if (rel === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(ROOT, rel);
  const notFound = () => { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY }); res.end('Not found'); };
  if (!rel || rel.includes('\0') || !file.startsWith(ROOT + path.sep) || path.basename(file).startsWith('_')) { notFound(); return; }
  let st;
  try { st = await stat(file); } catch { notFound(); return; }
  if (!st.isFile()) { notFound(); return; }
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const longCache = rel.startsWith('/vendor/') || rel.startsWith('/fonts/');
  const headers = {
    'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': longCache ? 'public, max-age=2592000' : 'no-cache',
    ETag: etag,
    ...SECURITY,
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
  const body = await readFile(file);
  res.writeHead(200, { ...headers, 'Content-Length': body.byteLength });
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ---------- start ----------

const store = await fileStore(DATA_FILE);
const hub = new Hub({
  store,
  ice: iceProvider(process.env),
  newPerHour: Number(process.env.NEW_NUMBERS_PER_HOUR) || undefined,
  callsPerMin: Number(process.env.CALLS_PER_MINUTE) || undefined,
});

const server = http.createServer((req, res) => {
  serveStatic(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, perMessageDeflate: false });

// A phone that vanished (battery, no signal) can leave a half-open socket behind. Ping every
// socket; one that hasn't answered the previous ping is cut, so the other phone learns at once.
const answered = new WeakMap();
setInterval(() => {
  for (const ws of wss.clients) {
    if (answered.get(ws) === false) { ws.terminate(); continue; }
    answered.set(ws, false);
    try { ws.ping(); } catch { /* closing */ }
  }
}, HEARTBEAT).unref();

server.on('upgrade', (req, socket, head) => {
  let pathname = '';
  try { pathname = new URL(req.url, 'http://x').pathname; } catch { /* bad URL */ }
  if (pathname !== '/ws') { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const forwarded = TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
    const conn = {
      ip: forwarded || req.socket.remoteAddress || '',
      meta: {},
      send(data) { if (ws.readyState === 1) ws.send(data); },
      close(code, reason) { try { ws.close(code, reason); } catch { /* already closed */ } },
      save() {},
    };
    hub.open(conn);
    answered.set(ws, true);
    ws.on('pong', () => answered.set(ws, true));
    ws.on('message', (data, isBinary) => { answered.set(ws, true); hub.message(conn, isBinary ? data : data.toString()); });
    ws.on('close', () => { hub.close(conn); });
    ws.on('error', () => {});
  });
});

server.listen(PORT, () => console.log(`Pocket Fax on http://localhost:${PORT}`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await store.close();
    process.exit(0);
  });
}
