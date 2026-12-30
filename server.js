// DownFast server — zero dependencies, Node >= 18
// POST /api/codes {url} -> {code, shortUrl, url}
// GET  /api/codes/:code -> {code, url}
// GET  /:code           -> 302 redirect to the stored URL
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'codes.json');
const INDEX_FILE = path.join(__dirname, 'public', 'index.html');
const MAX_URL_LENGTH = 2048;

// ---------- storage ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
let store = { codes: {}, byUrl: {} };
try {
  const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (raw && raw.codes && raw.byUrl) store = raw;
} catch (_) { /* first run */ }

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  }, 100);
}

// Sequential codes starting from 1 (1, 2, 3, ...). Legacy random
// 7-digit codes (>= 1000000) already in storage keep working untouched;
// counting resumes after the highest sequential code found.
function initNextCode() {
  let next = Number.isInteger(store.nextCode) && store.nextCode >= 1 ? store.nextCode : 1;
  for (const code of Object.keys(store.codes)) {
    const n = Number(code);
    if (Number.isInteger(n) && n >= 1 && n < 1000000 && n >= next) next = n + 1;
  }
  store.nextCode = next;
}
initNextCode();

function newCode() {
  let n = store.nextCode;
  while (store.codes[String(n)]) n++;
  store.nextCode = n + 1;
  return String(n);
}

// ---------- helpers ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  });
  res.end(body);
}

function validUrl(u) {
  if (typeof u !== 'string' || u.length === 0 || u.length > MAX_URL_LENGTH) return null;
  try {
    const parsed = new URL(u.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname.includes('.')) return null;
    return parsed.toString();
  } catch (_) { return null; }
}

// simple per-IP rate limit for code creation: 30/hour
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < 3600_000);
  list.push(now);
  hits.set(ip, list);
  return list.length > 30;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') return sendJson(res, 204, {});

  if (pathname === '/' && req.method === 'GET') {
    fs.readFile(INDEX_FILE, (err, data) => {
      if (err) { res.writeHead(500); return res.end('index missing'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }

  if (pathname === '/health') return sendJson(res, 200, { ok: true, codes: Object.keys(store.codes).length });

  if (pathname === '/api/codes' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 8192) req.destroy(); });
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(body || '{}'); } catch (_) {
        return sendJson(res, 400, { error: 'invalid_json' });
      }
      const target = validUrl(parsed.url);
      if (!target) return sendJson(res, 400, { error: 'invalid_url', message: 'Enter a valid http(s) download link.' });
      const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
      if (rateLimited(ip)) return sendJson(res, 429, { error: 'rate_limited', message: 'Too many codes created. Try again later.' });

      let code = store.byUrl[target];
      if (!code) {
        code = newCode();
        store.codes[code] = { url: target, createdAt: new Date().toISOString(), hits: 0 };
        store.byUrl[target] = code;
        save();
      }
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const host = req.headers.host || `localhost:${PORT}`;
      return sendJson(res, 201, { code, url: target, shortUrl: `${proto}://${host}/${code}` });
    });
    return;
  }

  const apiMatch = pathname.match(/^\/api\/codes\/(\d{1,10})$/);
  if (apiMatch && req.method === 'GET') {
    const entry = store.codes[apiMatch[1]];
    if (!entry) return sendJson(res, 404, { error: 'not_found', message: 'Code not found.' });
    return sendJson(res, 200, { code: apiMatch[1], url: entry.url });
  }

  const redirectMatch = pathname.match(/^\/(\d{1,10})$/);
  if (redirectMatch && req.method === 'GET') {
    const entry = store.codes[redirectMatch[1]];
    if (!entry) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Code not found / الكود غير موجود'); }
    entry.hits = (entry.hits || 0) + 1;
    save();
    res.writeHead(302, { Location: entry.url });
    return res.end();
  }

  return sendJson(res, 404, { error: 'not_found' });
});

server.listen(PORT, () => console.log(`DownFast listening on http://localhost:${PORT}`));
