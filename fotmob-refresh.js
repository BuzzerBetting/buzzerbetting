// FotMob watchdog (2026-12-05, user): FotMob's header values change when they redeploy their site, which
// silently emptied every +EV tab for 9 hours. Every 5 minutes this makes one test request; on a 401 it
// downloads FotMob's script, re-extracts the three values, tests them and saves them to
// data/fotmob_xmas.json. If it can't, or the match list is empty, it warns on the header bell (Jordan)
// and on Jordan's Discord webhook if one is saved. FotMob's script is only read as text, never run.
const fs = require('fs');
const path = require('path');
const { xMas, currentValues, validValues, currentTurnstile, turnstileExpiresAt, VALUES_PATH, UA } = require('./fotmob-xmas');

const CHECK_EVERY_MS = 5 * 60 * 1000;
const REPEAT_ALERT_MS = 6 * 3600 * 1000;
const FAILS_BEFORE_ALERT = 3;
const MATCHES_CSV = path.join(__dirname, 'oc-scraper', 'data', 'todays_matches.csv');

const today = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');

// -> HTTP status; 200 only if the answer really is the match list.
async function testValues(values) {
  // unique each time: FotMob's CDN replays a recent good answer for a few seconds, which would hide a rejection
  const url = `/api/data/matches?date=${today()}&_=${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const r = await fetch('https://www.fotmob.com' + url, {
    headers: { 'User-Agent': UA, 'Accept': 'application/json', 'Referer': 'https://www.fotmob.com/', 'x-mas': xMas(url, Date.now(), values),
      ...(currentTurnstile() ? { Cookie: 'turnstile_verified=' + currentTurnstile().cookie.replace(/^turnstile_verified=/, '') } : {}) },
    signal: AbortSignal.timeout(20000)
  });
  if (r.status !== 200) return r.status;
  const d = await r.json().catch(() => null);
  return d && Array.isArray(d.leagues) ? 200 : 0;
}

function parseValues(js) {
  const m = js.match(/foo:"(production:[0-9a-f]{40})",buildTime:"(\d{13})"\}[,;]\s*[\w$]+=[\w$]+\(`\$\{JSON\.stringify\([\w$]+\)\}([0-9a-f]{32,128})`/);
  return m ? { foo: m[1], buildTime: m[2], secret: m[3] } : null;
}

async function extractFromSite() {
  const get = async u => {
    const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${u}`);
    return r.text();
  };
  const html = await get('https://www.fotmob.com/');
  const m = html.match(/(?:https:\/\/static\.fotmob\.com)?\/_next\/static\/chunks\/pages\/_app-[0-9a-f]+\.js/);
  if (!m) throw new Error('app script not found on the FotMob home page');
  const values = parseValues(await get(m[0].startsWith('http') ? m[0] : 'https://www.fotmob.com' + m[0]));
  if (!validValues(values)) throw new Error('header values not found in the app script (FotMob may have changed how the header works)');
  return values;
}

function saveValues(values) {
  fs.mkdirSync(path.dirname(VALUES_PATH), { recursive: true });
  fs.writeFileSync(VALUES_PATH + '.tmp', JSON.stringify(Object.assign({}, values, { savedAt: new Date().toISOString() })));
  fs.renameSync(VALUES_PATH + '.tmp', VALUES_PATH);
}

async function sendAlert(title, body) {
  console.error(`[fotmob-watch] ${title} - ${body}`);
  try {
    const db = require('./ledger-db');
    db.prepare(`INSERT INTO notifications (type, audience, title, body) VALUES ('system', 'user:Jordan', ?, ?)`).run(title, body);
    const { _post } = require('./discord-alerts-poller');
    for (const h of db.prepare(`SELECT url FROM discord_hooks WHERE username = 'Jordan' AND status = 'ok'`).all()) {
      await _post(h.url, { embeds: [{ title, description: body, color: 0xdc2626, timestamp: new Date().toISOString() }] });
    }
  } catch (e) { console.error('[fotmob-watch] could not send the alert:', e.message); }
}

const state = { fails: 0, emptyFor: 0, alertedAt: {}, refused: null };
async function alertOnce(key, title, body, send) {
  if (Date.now() - (state.alertedAt[key] || 0) < REPEAT_ALERT_MS) return;
  state.alertedAt[key] = Date.now();
  await send(title, body);
}

function matchListEmpty() {
  try { return fs.readFileSync(MATCHES_CSV, 'utf8').trim().split('\n').length <= 1; } catch (_) { return false; }
}

// One check. The deps are injectable so the behaviour can be tested without breaking anything real.
async function checkOnce({ test = testValues, extract = extractFromSite, save = saveValues, send = sendAlert, empty = matchListEmpty } = {}) {
  let status, error = '';
  try { status = await test(currentValues()); } catch (e) { status = 0; error = e.message; }

  if (status === 401) {
    try {
      const fresh = await extract();
      const again = await test(fresh);
      if (again !== 200) throw new Error(`the new values were rejected too (HTTP ${again})`);
      save(fresh);
      state.fails = 0;
      await send('FotMob values updated automatically', 'FotMob changed its site. The new header values were fetched, tested and saved; nothing to do.');
      return 'refreshed';
    } catch (e) {
      await alertOnce('refresh', 'FotMob is rejecting us and the automatic fix failed',
        `${e.message}. +EV tabs will go empty until this is fixed.`, send);
      return 'refresh-failed';
    }
  }
  // 2026-12-15: FotMob's Cloudflare Turnstile check. Only a real browser can earn the cookie (see fotmob-xmas.js).
  if (status === 403) {
    state.refused = (currentTurnstile() || {}).cookie || '';
    await alertOnce('turnstile', 'FotMob needs a fresh Turnstile cookie',
      'FotMob is asking for its Turnstile check and the saved cookie is missing, expired or refused. Get a new turnstile_verified cookie from a browser on fotmob.com and save it to data/fotmob_turnstile.json.', send);
    state.fails++;
    return 'turnstile';
  }
  if (status !== 200) {
    if (++state.fails >= FAILS_BEFORE_ALERT) {
      await alertOnce('down', 'FotMob is not responding properly',
        `${state.fails} checks in a row failed (${status ? 'HTTP ' + status : error || 'unexpected answer'}). +EV tabs may go empty.`, send);
    }
    return 'failed';
  }
  state.fails = 0;
  state.refused = null;
  // warn a day ahead so the cookie can be renewed before the scans go dark
  const ts = currentTurnstile();
  if (ts && turnstileExpiresAt(ts.cookie) - Date.now() < 24 * 3600e3) {
    await alertOnce('turnstile-expiring', 'FotMob Turnstile cookie runs out within a day',
      'Get a fresh turnstile_verified cookie from a browser on fotmob.com and save it to data/fotmob_turnstile.json before it expires.', send);
  }
  state.emptyFor = empty() ? state.emptyFor + 1 : 0;
  if (state.emptyFor >= FAILS_BEFORE_ALERT) {
    await alertOnce('empty', "The scanner's match list is empty",
      'FotMob is answering, but todays_matches.csv has no matches, so the +EV tabs have nothing to price.', send);
    return 'empty';
  }
  return 'ok';
}

// For the home page banner: does a person need to fetch a new Turnstile cookie?
// 'required' goes away as soon as a different cookie is saved, without waiting for the next check.
function cookieStatus() {
  const ts = currentTurnstile();
  if (state.refused !== null && state.refused === ((ts && ts.cookie) || '')) return { state: 'required' };
  const expiresAt = ts ? turnstileExpiresAt(ts.cookie) : null;
  if (expiresAt && expiresAt - Date.now() < 24 * 3600e3) return { state: 'expiring', expiresAt };
  return { state: 'ok', expiresAt };
}

function startFotmobWatch() {
  const run = () => checkOnce().catch(e => console.error('[fotmob-watch]', e.message));
  setTimeout(run, 30000);
  setInterval(run, CHECK_EVERY_MS);
}

module.exports = { startFotmobWatch, cookieStatus, checkOnce, parseValues, extractFromSite, testValues };
