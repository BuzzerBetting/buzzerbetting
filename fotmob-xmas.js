// Generates FotMob's `x-mas` request header, ported from fotmob.com's _app bundle.
// header = base64( JSON{ body:{url, code, foo, buildTime}, signature } )
// signature = MD5( JSON(body) + SECRET ).toUpperCase()
// `url` is the site-relative path+query ("/api/data/matches?date=..."), as the browser sends it.
//
// FOO / BUILD_TIME / SECRET are baked into FotMob's JS and change when they redeploy. Since
// 2026-12-05 the DO server re-extracts them itself (fotmob-refresh.js) into data/fotmob_xmas.json,
// which this file and oc-scraper/oc/fotmob_xmas.py both read. The constants below are only the
// fallback. Netlify has no data file, so its functions call loadFotmobValues() to ask the DO server.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BUILT_IN = {
  foo: 'production:edf0a35fc44505537e6c0141bc19582a03ffb240',
  buildTime: '1796391363542',
  secret: 'b0373f4d0743707732472d658ccc12ff7577eca80b90710e21b9b814883c99ea'
};
const VALUES_PATH = path.join(__dirname, 'data', 'fotmob_xmas.json');
// 2026-12-15: FotMob put Cloudflare Turnstile in front of /api/data/*. A real browser passes it silently and
// gets a "turnstile_verified" cookie (3.<issued s>.<g|s>.<hex>.<hex>, good 1 day for g, 7 days for s) that
// the API accepts from any IP. Saved here as {cookie}; sent with every request while it is still valid.
const TURNSTILE_PATH = path.join(__dirname, 'data', 'fotmob_turnstile.json');
const DO_HOST = process.env.LEDGER_DO_HOST || '178.128.40.248';
const DO_PORT = process.env.LEDGER_DO_PORT ? Number(process.env.LEDGER_DO_PORT) : 3000;

function validValues(v) {
  return !!v && /^production:[0-9a-f]{40}$/.test(v.foo) && /^\d{13}$/.test(v.buildTime) && /^[0-9a-f]{32,128}$/.test(v.secret);
}
// The later FotMob build wins, so a hand-updated BUILT_IN beats a stale file and vice versa.
const newer = (a, b) => (validValues(b) && Number(b.buildTime) > Number(a.buildTime) ? b : a);

let fileCache = { mtime: 0, v: null }, remote = null, remoteAt = 0;
let tsCache = { mtime: 0, v: null }, tsRemote = null;

function validTurnstile(t) { return !!t && typeof t.cookie === 'string' && /^3\.\d{10}\.[gs]\.[0-9a-f]+\.[0-9a-f]+$/.test(t.cookie); }
function turnstileExpiresAt(cookie) { const p = String(cookie).split('.'); return (Number(p[1]) + (p[2] === 'g' ? 86400 : 604800)) * 1000; }
// The saved Turnstile cookie if it is still inside its life, else null.
function currentTurnstile() {
  let t = null;
  try {
    const mtime = fs.statSync(TURNSTILE_PATH).mtimeMs;
    if (mtime !== tsCache.mtime) tsCache = { mtime, v: JSON.parse(fs.readFileSync(TURNSTILE_PATH, 'utf8')) };
    t = tsCache.v;
  } catch (_) { /* no file (or on Netlify) */ }
  if (!validTurnstile(t)) t = tsRemote;
  return validTurnstile(t) && turnstileExpiresAt(t.cookie) - 60000 > Date.now() ? t : null;
}

function currentValues() {
  try {
    const mtime = fs.statSync(VALUES_PATH).mtimeMs;
    if (mtime !== fileCache.mtime) fileCache = { mtime, v: JSON.parse(fs.readFileSync(VALUES_PATH, 'utf8')) };
  } catch (_) { /* no file yet (or on Netlify) */ }
  return newer(newer(BUILT_IN, fileCache.v), remote);
}

// For code running away from the DO server: pick up its values (at most every 5 minutes, never throws).
async function loadFotmobValues() {
  if (fs.existsSync(VALUES_PATH) || Date.now() - remoteAt < 5 * 60 * 1000) return;
  remoteAt = Date.now();
  try {
    const r = await fetch(`http://${DO_HOST}:${DO_PORT}/api/fotmob-values`, { signal: AbortSignal.timeout(2500) });
    const d = await r.json();
    if (validValues(d && d.values)) remote = d.values;
    if (validTurnstile(d && d.turnstile)) tsRemote = d.turnstile;
  } catch (_) { /* keep what we have */ }
}

function xMas(url, nowMs = Date.now(), values = currentValues()) {
  const u = url.replace(/^https?:\/\/(www\.)?fotmob\.com/i, '');
  const body = { url: u, code: nowMs, foo: values.foo, buildTime: values.buildTime };
  const signature = crypto.createHash('md5').update(JSON.stringify(body) + values.secret).digest('hex').toUpperCase();
  return Buffer.from(JSON.stringify({ body, signature }), 'utf8').toString('base64');
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// Headers for a FotMob API call (absolute or relative URL).
function fotmobHeaders(url, extra = {}) {
  const ts = currentTurnstile();
  return { 'User-Agent': UA, 'Accept': 'application/json', 'Referer': 'https://www.fotmob.com/', 'x-mas': xMas(url), ...(ts ? { Cookie: ts.cookie.startsWith('turnstile_verified=') ? ts.cookie : 'turnstile_verified=' + ts.cookie } : {}), ...extra };
}

module.exports = { xMas, fotmobHeaders, currentValues, loadFotmobValues, validValues, currentTurnstile, validTurnstile, turnstileExpiresAt, TURNSTILE_PATH, VALUES_PATH, UA };
