// DownFast server — zero dependencies, Node >= 18
// POST /api/codes {url} -> {code, shortUrl, url}
// GET  /api/codes/:code -> {code, url}
// GET  /:code           -> 302 redirect to the stored URL
//
// Persistent storage (required on Render's free plan, whose local
// filesystem is wiped on every redeploy, restart or spin-down):
// set GITHUB_TOKEN (fine-grained, Contents read/write on this repo only)
// and the codes are stored as data/codes.json in GITHUB_REPO via the
// GitHub Contents API. A code is only issued after it has been saved.
// Without a token it falls back to a local file (development only).
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'codes.json');
const INDEX_FILE = path.join(__dirname, 'public', 'index.html');
const MAX_URL_LENGTH = 2048;

const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_REPO = process.env.GITHUB_REPO || 'Redouaneblkht/downfast';
const GH_BRANCH = process.env.GITHUB_BRANCH || 'main';
const GH_PATH = process.env.GITHUB_DATA_PATH || 'data/codes.json';
const GH_API = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
const USE_GITHUB = Boolean(GH_TOKEN);

// ---------- storage ----------
let store = { codes: {}, byUrl: {}, nextCode: 1 };
let ghSha = null;          // sha of data/codes.json in the repo, if it exists
let storageReady = !USE_GITHUB;
let storageError = null;

function normalize(raw) {
  if (raw && raw.codes && raw.byUrl) {
    store = raw;
    initNextCode();
    return true;
  }
  return false;
}

function loadLocal() {
  try {
    normalize(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
  } catch (_) { /* first run */ }
  initNextCode();
}

async function ghRequest(method, body) {
  const res = await fetch(
    `${GH_API}/repos/${GH_REPO}/contents/${GH_PATH}` +
      (method === 'GET' ? `?ref=${encodeURIComponent(GH_BRANCH)}` : ''),
    {
      method,
      headers: {
        Authorization: `Bearer ${GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'DownFast',
      },
      body: body ? JSON.stringify(body) : undefined,
    }
  );
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) {}
  return { status: res.status, data };
}

async function loadFromGitHub() {
  const { status, data } = await ghRequest('GET');
  if (status === 404) { ghSha = null; initNextCode(); return; } // no codes yet
  if (status !== 200 || !data || !data.content) {
    throw new Error(`GitHub load failed: HTTP ${status}`);
  }
  ghSha = data.sha;
  const raw = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
  if (!normalize(raw)) throw new Error('GitHub codes file is malformed');
}

// Saves are queued so two creations can never race on the file sha.
let saveQueue = Promise.resolve();
function save() {
  const run = async () => {
    if (!USE_GITHUB) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
      fs.renameSync(tmp, DATA_FILE);
      return;
    }
    const body = {
      message: `DownFast: save codes (next ${store.nextCode})`,
      content: Buffer.from(JSON.stringify(store, null, 2)).toString('base64'),
      branch: GH_BRANCH,
    };
    if (ghSha) body.sha = ghSha;
    let { status, data } = await ghRequest('PUT', body);
    if (status === 409 || status === 422) {
      // Someone else updated the file: reload, merge, retry once.
      const before = JSON.parse(JSON.stringify(store));
      await loadFromGitHub();
      for (const [code, entry] of Object.entries(before.codes)) {
        if (!store.codes[code]) store.codes[code] = entry;
        if (!store.byUrl[entry.url]) store.byUrl[entry.url] = code;
      }
      initNextCode();
      body.content = Buffer.from(JSON.stringify(store, null, 2)).toString('base64');
      if (ghSha) body.sha = ghSha; else delete body.sha;
      ({ status, data } = await ghRequest('PUT', body));
    }
    if (status !== 200 && status !== 201) {
      throw new Error(`GitHub save failed: HTTP ${status}`);
    }
    ghSha = data && data.content ? data.content.sha : ghSha;
  };
  saveQueue = saveQueue.then(run, run);
  return saveQueue;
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

  if (pathname === '/health') {
    return sendJson(res, 200, {
      ok: storageReady,
      codes: Object.keys(store.codes).length,
      nextCode: store.nextCode,
      storage: USE_GITHUB ? 'github' : 'local-file',
      persistent: USE_GITHUB && storageReady,
      ...(storageError ? { storageError } : {}),
    });
  }

  if (pathname === '/api/codes' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 8192) req.destroy(); });
    req.on('end', async () => {
      let parsed;
      try { parsed = JSON.parse(body || '{}'); } catch (_) {
        return sendJson(res, 400, { error: 'invalid_json' });
      }
      const target = validUrl(parsed.url);
      if (!target) return sendJson(res, 400, { error: 'invalid_url', message: 'Enter a valid http(s) download link.' });
      const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
      if (rateLimited(ip)) return sendJson(res, 429, { error: 'rate_limited', message: 'Too many codes created. Try again later.' });
      if (!storageReady) {
        // Never issue a code we cannot persist: it would vanish on the
        // next restart and its number could be handed to another link.
        return sendJson(res, 503, { error: 'storage_unavailable', message: 'Storage is unavailable, try again shortly.' });
      }

      let code = store.byUrl[target];
      const isNew = !code;
      if (isNew) {
        code = newCode();
        store.codes[code] = { url: target, createdAt: new Date().toISOString(), hits: 0 };
        store.byUrl[target] = code;
        try {
          await save();
        } catch (err) {
          delete store.codes[code];
          delete store.byUrl[target];
          initNextCode();
          console.error('DownFast save failed:', err.message);
          return sendJson(res, 503, { error: 'storage_unavailable', message: 'Could not save the code, try again shortly.' });
        }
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
    entry.hits = (entry.hits || 0) + 1; // in memory only: no commit per download
    res.writeHead(302, { Location: entry.url });
    return res.end();
  }

  return sendJson(res, 404, { error: 'not_found' });
});

async function start() {
  if (USE_GITHUB) {
    for (let attempt = 1; attempt <= 3 && !storageReady; attempt++) {
      try {
        await loadFromGitHub();
        storageReady = true;
        storageError = null;
      } catch (err) {
        storageError = err.message;
        console.error(`DownFast storage load attempt ${attempt} failed:`, err.message);
        if (attempt < 3) await new Promise(r => setTimeout(r, 2000 * attempt));
      }
    }
  } else {
    loadLocal();
  }
  server.listen(PORT, () =>
    console.log(`DownFast listening on http://localhost:${PORT} (storage: ${USE_GITHUB ? 'github' : 'local-file'}, codes: ${Object.keys(store.codes).length})`)
  );
}

start();
