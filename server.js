// DownFast server — zero dependencies, Node >= 18
// POST /api/codes {url} -> {code, shortUrl, url}
// GET  /api/codes/:code -> {code, url}
// GET  /:code           -> 302 redirect to the stored URL
//
// Persistent storage: Firebase Firestore (project ibo-plus-f8fb6,
// collection downfast_codes) via the Firestore REST API. No secret or
// token is needed in code or environment: the project id is public
// configuration, and access is governed by Firestore security rules
// (see firestore.rules — the downfast_codes block must be merged into
// the project's rules and published before codes can be saved).
//
// Each code is one Firestore document whose id IS the code ("1", "2",
// ...), with fields {code, url, createdAt}. Creating a document with a
// taken id fails with 409, so a number can never be handed to two
// links; a code is only issued after Firestore has saved it. This
// survives Render free-plan restarts/redeploys, whose local disk is
// wiped. Set DOWNFAST_STORAGE=local only for offline development.
//
// MediaFire page links (mediafire.com/file/<qkey>/...) are HTML pages,
// not APKs: downloading one saves HTML and Android fails to parse it.
// So a MediaFire page is resolved to its direct download*.mediafire.com
// link before storing/returning, and resolved again on retrieval —
// direct links carry an expiring token, and older codes may still hold
// the page URL. Other links are stored and returned untouched.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'codes.json');
const INDEX_FILE = path.join(__dirname, 'public', 'index.html');
const PRIVACY_FILE = path.join(__dirname, 'public', 'privacy.html');
const MAX_URL_LENGTH = 2048;

const FB_PROJECT = process.env.FIREBASE_PROJECT_ID || 'ibo-plus-f8fb6';
const FB_COLLECTION = process.env.FIRESTORE_COLLECTION || 'downfast_codes';
const FB_API = (process.env.FIRESTORE_API_BASE || 'https://firestore.googleapis.com/v1').replace(/\/$/, '');
const USE_FIRESTORE = (process.env.DOWNFAST_STORAGE || 'firestore') !== 'local';
const FB_DOCS = `${FB_API}/projects/${encodeURIComponent(FB_PROJECT)}` +
  `/databases/(default)/documents/${encodeURIComponent(FB_COLLECTION)}`;

// ---------- storage ----------
let store = { codes: {}, byUrl: {}, qkeys: {}, nextCode: 1 };
let storageReady = !USE_FIRESTORE;
let storageError = null;
let lastSaveError = null;   // last Firestore save failure (status + message, no secrets exist)
let writePermission = null; // null until a save succeeds (true) or is refused (false)

function normalize(raw) {
  if (raw && raw.codes && raw.byUrl) {
    store = raw;
    if (!store.qkeys) store.qkeys = {};
    for (const [code, entry] of Object.entries(store.codes)) indexQkey(code, entry.url);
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

function saveLocal() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, DATA_FILE);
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

function remember(code, url, createdAt) {
  store.codes[code] = { url, createdAt: createdAt || null, hits: 0 };
  if (!store.byUrl[url]) store.byUrl[url] = code;
  indexQkey(code, url);
}

// MediaFire file identity, from either a page URL
// (mediafire.com/file/<qkey>/<name>/file) or a direct URL
// (download1234.mediafire.com/<token>/<qkey>/<name>). Lets the same
// file keep one code even though direct-link tokens rotate.
function mediaFireQkey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const parts = u.pathname.split('/').filter(Boolean);
    if (/^(www\.)?mediafire\.com$/i.test(u.hostname) && parts[0] === 'file' && parts[1]) {
      return parts[1];
    }
    if (/^download\d*\.mediafire\.com$/i.test(u.hostname) && parts[1]) return parts[1];
  } catch (_) {}
  return null;
}

function indexQkey(code, url) {
  const qkey = mediaFireQkey(url);
  if (qkey && !store.qkeys[qkey]) store.qkeys[qkey] = code;
}

function isMediaFirePage(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return /^(www\.)?mediafire\.com$/i.test(u.hostname) &&
      u.pathname.split('/').filter(Boolean)[0] === 'file';
  } catch (_) { return false; }
}

// Fetch the MediaFire file page and extract the direct download link
// (the downloadButton href, a download*.mediafire.com URL). A desktop
// user agent is required: mobile pages only expose an intermediate
// ?dkey= link that still serves HTML. MEDIAFIRE_PAGE_BASE exists so
// tests can point at a local mock page.
const MF_PAGE_BASE = (process.env.MEDIAFIRE_PAGE_BASE || 'https://www.mediafire.com').replace(/\/$/, '');
async function resolveMediaFire(rawUrl) {
  const qkey = mediaFireQkey(rawUrl);
  if (!qkey) return null;
  const pageUrl = `${MF_PAGE_BASE}/file/${encodeURIComponent(qkey)}/file`;
  const res = await fetch(pageUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`MediaFire page HTTP ${res.status}`);
  const html = await res.text();
  const candidates = [];
  const button = html.match(/<a\b[^>]*\bid="downloadButton"[^>]*>/i);
  if (button) {
    const href = button[0].match(/\bhref="([^"]+)"/i);
    if (href) candidates.push(href[1]);
  }
  for (const m of html.matchAll(/href="((?:https?:)?\/\/download\d*\.mediafire\.com\/[^"]+)"/gi)) {
    candidates.push(m[1]);
  }
  for (let candidate of candidates) {
    candidate = candidate.replace(/&amp;/g, '&');
    if (candidate.startsWith('//')) candidate = 'https:' + candidate;
    try {
      const u = new URL(candidate);
      if (/^download\d*\.mediafire\.com$/i.test(u.hostname)) return u.toString();
    } catch (_) {}
  }
  throw new Error('MediaFire direct link not found on page');
}

// Direct links expire, so retrieval re-resolves MediaFire entries
// (page or direct) and caches the fresh link briefly per code. If
// resolution fails, the stored URL is returned as a last resort.
const resolvedCache = new Map(); // code -> {url, expires}
async function resolveEntryUrl(code, entry) {
  if (!mediaFireQkey(entry.url)) return entry.url;
  const cached = resolvedCache.get(code);
  if (cached && cached.expires > Date.now()) return cached.url;
  try {
    const direct = await resolveMediaFire(entry.url);
    if (direct) {
      resolvedCache.set(code, { url: direct, expires: Date.now() + 10 * 60_000 });
      return direct;
    }
  } catch (err) {
    console.error('DownFast MediaFire resolve failed:', err.message);
  }
  return entry.url;
}

// ---------- Firestore REST ----------
async function fsRequest(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) {}
  return { status: res.status, data };
}

function fsError(action, status, data) {
  const msg = data && data.error && data.error.message ? data.error.message : '';
  const hint = status === 403
    ? ' — publish the downfast_codes block from firestore.rules in the Firebase console'
    : status === 404 ? ' — check the Firebase project id and that Firestore is enabled'
    : '';
  return new Error(`Firestore ${action} failed: HTTP ${status}${msg ? ` (${msg})` : ''}${hint}`);
}

function parseDoc(doc) {
  if (!doc || !doc.name || !doc.fields) return null;
  const code = doc.name.split('/').pop();
  const url = doc.fields.url && doc.fields.url.stringValue;
  if (!/^\d{1,10}$/.test(code) || typeof url !== 'string' || !url) return null;
  const createdAt = doc.fields.createdAt && doc.fields.createdAt.timestampValue;
  return { code, url, createdAt: createdAt || null };
}

async function loadFromFirestore() {
  const fresh = { codes: {}, byUrl: {}, qkeys: {}, nextCode: 1 };
  let pageToken = '';
  do {
    const q = `?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const { status, data } = await fsRequest('GET', FB_DOCS + q);
    if (status !== 200) throw fsError('load', status, data);
    for (const doc of (data && data.documents) || []) {
      const entry = parseDoc(doc);
      if (!entry) continue;
      fresh.codes[entry.code] = { url: entry.url, createdAt: entry.createdAt, hits: 0 };
      if (!fresh.byUrl[entry.url]) fresh.byUrl[entry.url] = entry.code;
      const qkey = mediaFireQkey(entry.url);
      if (qkey && !fresh.qkeys[qkey]) fresh.qkeys[qkey] = entry.code;
    }
    pageToken = (data && data.nextPageToken) || '';
  } while (pageToken);
  store = fresh;
  initNextCode();
}

// Load once at startup; if that failed (e.g. rules not published yet),
// retry on the next creation so publishing the rules heals the server
// without a restart.
let loadInFlight = null;
function ensureStorage() {
  if (!USE_FIRESTORE || storageReady) return Promise.resolve(storageReady);
  if (!loadInFlight) {
    loadInFlight = loadFromFirestore()
      .then(() => { storageReady = true; storageError = null; return true; })
      .catch(err => { storageError = err.message; console.error('DownFast storage load failed:', err.message); return false; })
      .finally(() => { loadInFlight = null; });
  }
  return loadInFlight;
}

// Create document downfast_codes/<code>. Returns 'created', or the
// existing entry if that number is already taken (409).
async function createInFirestore(code, url) {
  const body = {
    fields: {
      code: { integerValue: String(code) },
      url: { stringValue: url },
      createdAt: { timestampValue: new Date().toISOString() },
    },
  };
  let { status, data } = await fsRequest(
    'POST', `${FB_DOCS}?documentId=${encodeURIComponent(code)}`, body);
  if (status >= 500) { // transient: one retry; permission errors are not retried
    await new Promise(r => setTimeout(r, 1500));
    ({ status, data } = await fsRequest(
      'POST', `${FB_DOCS}?documentId=${encodeURIComponent(code)}`, body));
  }
  if (status === 200) { writePermission = true; lastSaveError = null; return 'created'; }
  if (status === 409) {
    const existing = await fetchFromFirestore(code);
    if (existing) return existing;
    throw fsError('create', status, data);
  }
  if (status === 403) writePermission = false;
  const err = fsError('create', status, data);
  lastSaveError = err.message;
  throw err;
}

async function fetchFromFirestore(code) {
  const { status, data } = await fsRequest('GET', `${FB_DOCS}/${encodeURIComponent(code)}`);
  if (status === 404) return null;
  if (status !== 200) throw fsError('get', status, data);
  return parseDoc(data);
}

// Creations are serialized in-process so the same URL submitted twice
// at once still gets one code, and numbers are allocated in order.
let createQueue = Promise.resolve();
function createCode(target, aliasUrl) {
  const run = async () => {
    const qkey = mediaFireQkey(aliasUrl || target);
    const known = store.byUrl[target] || (aliasUrl && store.byUrl[aliasUrl]) ||
      (qkey && store.qkeys[qkey]);
    if (known) {
      if (aliasUrl && !store.byUrl[aliasUrl]) store.byUrl[aliasUrl] = known;
      return known;
    }
    if (!USE_FIRESTORE) {
      let n = store.nextCode;
      while (store.codes[String(n)]) n++;
      const code = String(n);
      remember(code, target, new Date().toISOString());
      if (aliasUrl && !store.byUrl[aliasUrl]) store.byUrl[aliasUrl] = code;
      store.nextCode = n + 1;
      saveLocal();
      return code;
    }
    let candidate = store.nextCode;
    for (let attempt = 0; attempt < 1000; attempt++) {
      while (store.codes[String(candidate)]) candidate++;
      const code = String(candidate);
      const result = await createInFirestore(code, target);
      if (result === 'created') {
        remember(code, target, new Date().toISOString());
        if (aliasUrl && !store.byUrl[aliasUrl]) store.byUrl[aliasUrl] = code;
        store.nextCode = candidate + 1;
        return code;
      }
      // Number already taken in Firestore (e.g. created by another
      // instance): cache it, adopt it if it is this same URL, else
      // move on to the next number. A failed save above throws before
      // nextCode moves, so no number is burned.
      remember(result.code, result.url, result.createdAt);
      if (result.url === target || (qkey && mediaFireQkey(result.url) === qkey)) {
        if (aliasUrl && !store.byUrl[aliasUrl]) store.byUrl[aliasUrl] = result.code;
        initNextCode();
        return result.code;
      }
      candidate++;
      store.nextCode = candidate;
    }
    throw new Error('Firestore create failed: too many code conflicts');
  };
  const result = createQueue.then(run, run);
  createQueue = result.catch(() => {});
  return result;
}

async function lookup(code) {
  const cached = store.codes[code];
  if (cached) return cached;
  if (!USE_FIRESTORE) return null;
  try {
    const entry = await fetchFromFirestore(code);
    if (!entry) return null;
    remember(entry.code, entry.url, entry.createdAt);
    initNextCode();
    return store.codes[code];
  } catch (err) {
    console.error('DownFast lookup failed:', err.message);
    return null;
  }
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

  if ((pathname === '/privacy' || pathname === '/privacy.html') && req.method === 'GET') {
    fs.readFile(PRIVACY_FILE, (err, data) => {
      if (err) { res.writeHead(500); return res.end('privacy missing'); }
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
      storage: USE_FIRESTORE ? 'firestore' : 'local-file',
      persistent: USE_FIRESTORE && storageReady,
      ...(USE_FIRESTORE ? {
        firebaseProject: FB_PROJECT,
        collection: FB_COLLECTION,
        writePermission,
      } : {}),
      ...(storageError ? { storageError } : {}),
      ...(lastSaveError ? { lastSaveError } : {}),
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
      if (!(await ensureStorage())) {
        // Never issue a code we cannot persist: it would vanish on the
        // next restart and its number could be handed to another link.
        return sendJson(res, 503, { error: 'storage_unavailable', message: 'Storage is unavailable, try again shortly.' });
      }
      // A MediaFire page link must become its direct download link,
      // otherwise the app downloads HTML and cannot parse it as an APK.
      let stored = target;
      if (isMediaFirePage(target)) {
        try {
          stored = await resolveMediaFire(target);
        } catch (err) {
          console.error('DownFast MediaFire resolve failed:', err.message);
          return sendJson(res, 502, { error: 'mediafire_resolve_failed', message: 'Could not get the direct MediaFire download link, try again shortly.' });
        }
      }
      let code;
      try {
        code = await createCode(stored, target);
      } catch (err) {
        console.error('DownFast save failed:', err.message);
        return sendJson(res, 503, { error: 'storage_unavailable', message: 'Could not save the code, try again shortly.' });
      }
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const host = req.headers.host || `localhost:${PORT}`;
      return sendJson(res, 201, { code, url: stored, shortUrl: `${proto}://${host}/${code}` });
    });
    return;
  }

  const apiMatch = pathname.match(/^\/api\/codes\/(\d{1,10})$/);
  if (apiMatch && req.method === 'GET') {
    lookup(apiMatch[1]).then(async entry => {
      if (!entry) return sendJson(res, 404, { error: 'not_found', message: 'Code not found.' });
      const url = await resolveEntryUrl(apiMatch[1], entry);
      return sendJson(res, 200, { code: apiMatch[1], url });
    });
    return;
  }

  const redirectMatch = pathname.match(/^\/(\d{1,10})$/);
  if (redirectMatch && req.method === 'GET') {
    lookup(redirectMatch[1]).then(async entry => {
      if (!entry) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Code not found / الكود غير موجود'); }
      entry.hits = (entry.hits || 0) + 1; // in memory only: no write per download
      const url = await resolveEntryUrl(redirectMatch[1], entry);
      res.writeHead(302, { Location: url });
      return res.end();
    });
    return;
  }

  return sendJson(res, 404, { error: 'not_found' });
});

async function start() {
  if (USE_FIRESTORE) {
    for (let attempt = 1; attempt <= 3 && !storageReady; attempt++) {
      if (await ensureStorage()) break;
      if (attempt < 3) await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  } else {
    loadLocal();
  }
  server.listen(PORT, () =>
    console.log(`DownFast listening on http://localhost:${PORT} (storage: ${USE_FIRESTORE ? `firestore ${FB_PROJECT}/${FB_COLLECTION}` : 'local-file'}, codes: ${Object.keys(store.codes).length})`)
  );
}

start();
