// netlify/functions/betfair-golf.js
// Betfair Exchange golf outright ("Winner") runner for one player, for Sky Bet golf price boosts (2026-12-03).
// GET /api/betfair-golf?player=<name>[&tournament=<name>]  ->  { ok, event, market, startTime, runner:{...} }
// The runner carries the same fields bfex_fair.derive_bfex_fair() reads; the fair-odds judgement stays there.
// Strict: exact (normalised) runner name, and exactly one current Winner market may contain it.
// Cert login copied from betfair-f1.js (self-contained so it can't regress the live integrations).
const https = require('https');
const fs = require('fs');

const CORS = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
const BFEX_BASE = 'https://api.betfair.com/exchange/betting/rest/v1.0';
const GOLF_EVENT_TYPE_ID = '3';

function directFetch(targetUrl, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const reqOptions = {
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: options.method || 'GET',
      headers: options.headers || {},
      ...(options.cert ? { cert: options.cert, key: options.key } : {}),
    };
    const req = https.request(reqOptions, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, text: () => Promise.resolve(data) }));
      // See betfair.js's directFetch — without this, a socket error after headers arrive
      // crashes the whole process (unhandled 'error' event, no global handler anywhere here).
      res.on('error', reject);
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

let _cert = null, _key = null;
function readCert() {
  if (_cert && _key) return;
  _cert = fs.readFileSync('/root/client-2048.crt');
  _key = fs.readFileSync('/root/client-2048.key');
}

async function login(appKey) {
  readCert();
  const username = process.env.BFEX_USERNAME;
  const password = process.env.BFEX_PASSWORD;
  if (!username || !password) throw new Error('BFEX_USERNAME or BFEX_PASSWORD not set');
  const body = `username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;
  const res = await directFetch('https://identitysso-cert.betfair.com/api/certlogin', {
    method: 'POST', cert: _cert, key: _key,
    headers: {
      'X-Application': appKey,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body),
    },
    body,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error('Login non-JSON: ' + text.slice(0, 160)); }
  if (data.loginStatus !== 'SUCCESS') throw new Error('Login failed: ' + data.loginStatus);
  return data.sessionToken;
}

async function bfCall(method, params, appKey, session) {
  const res = await directFetch(`${BFEX_BASE}/${method}/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Application': appKey,
      'X-Authentication': session,
      'Accept': 'application/json',
    },
    body: JSON.stringify(params),
  });
  const text = await res.text();
  if (text.trim().startsWith('<')) throw new Error('SESSION_EXPIRED');
  const data = JSON.parse(text);
  if (data.faultcode) throw new Error(data.faultstring || JSON.stringify(data));
  return data;
}

let cachedSession = null; // { token, appKey, at }
const SESSION_TTL_MS = 3 * 60 * 60 * 1000;
async function getSession(appKey) {
  if (cachedSession && cachedSession.appKey === appKey && Date.now() - cachedSession.at < SESSION_TTL_MS) {
    return cachedSession.token;
  }
  const token = await login(appKey);
  cachedSession = { token, appKey, at: Date.now() };
  return token;
}

const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\u00f8/gi, 'o').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

let catCache = null; // { at, markets } — the winner-market list changes rarely
async function winnerMarkets(appKey, session) {
  if (catCache && Date.now() - catCache.at < 10 * 60 * 1000) return catCache.markets;
  const now = Date.now();
  // A tournament's market start time is its first tee-off, so look back far enough to cover one in progress.
  const cat = await bfCall('listMarketCatalogue', {
    filter: {
      eventTypeIds: [GOLF_EVENT_TYPE_ID],
      marketStartTime: { from: new Date(now - 5 * 864e5).toISOString(), to: new Date(now + 8 * 864e5).toISOString() },
    },
    marketProjection: ['EVENT', 'COMPETITION', 'MARKET_START_TIME', 'RUNNER_DESCRIPTION'],
    sort: 'FIRST_TO_START',
    maxResults: 200,
  }, appKey, session);
  // The outright is named "Winner" (sometimes "<Tournament> - Winner"); "Winner without X", "Winning Nationality",
  // group/3-ball winners etc. must not match.
  const markets = (cat || []).filter((m) => /(^|- )(tournament )?winner( 20\d\d)?$/i.test(String(m.marketName).trim()));
  catCache = { at: now, markets };
  return markets;
}

async function lookup(player, tournament, appKey, session) {
  const want = norm(player);
  let hits = [];
  for (const m of await winnerMarkets(appKey, session)) {
    const r = (m.runners || []).find((x) => norm(x.runnerName) === want);
    if (r) hits.push({ m, r });
  }
  if (hits.length > 1 && tournament) {
    const t = norm(tournament).replace(/\b(the|20\d\d)\b/g, '').trim();
    const named = hits.filter(({ m }) => norm(`${(m.event || {}).name} ${(m.competition || {}).name} ${m.marketName}`).includes(t));
    if (named.length) hits = named;
  }
  if (!hits.length) return { ok: false, error: `no Betfair golf Winner market has runner "${player}"` };
  if (hits.length > 1) return { ok: false, error: `"${player}" is in ${hits.length} golf Winner markets — ambiguous` };
  const { m, r } = hits[0];
  const books = await bfCall('listMarketBook', {
    marketIds: [m.marketId], priceProjection: { priceData: ['EX_BEST_OFFERS', 'EX_TRADED'] },
  }, appKey, session);
  const book = (books || [])[0];
  const br = book && (book.runners || []).find((x) => x.selectionId === r.selectionId);
  if (!br || br.status !== 'ACTIVE' || book.status !== 'OPEN') return { ok: false, error: 'market or runner not open' };
  const ex = br.ex || {};
  const ladder = ex.tradedVolume || [];
  return {
    ok: true, event: (m.event || {}).name || null, competition: (m.competition || {}).name || null, market: m.marketName,
    startTime: m.marketStartTime, inplay: !!book.inplay,
    runner: {
      marketId: m.marketId, selectionId: r.selectionId, handicap: 0, name: r.runnerName,
      totalMatched: br.totalMatched || ladder.reduce((s, t) => s + (t.size || 0), 0),
      lastPriceTraded: br.lastPriceTraded || null,
      back: ex.availableToBack || [], lay: ex.availableToLay || [], tradedLadder: ladder,
    },
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const reply = (o) => ({ statusCode: 200, headers: CORS, body: JSON.stringify(o) });
  const q = event.queryStringParameters || {};
  const appKey = process.env.BFEX_APP_KEY;
  if (!appKey) return reply({ ok: false, error: 'BFEX_APP_KEY not set' });
  if (!q.player) return reply({ ok: false, error: 'player required' });
  try {
    try { return reply(await lookup(q.player, q.tournament, appKey, await getSession(appKey))); }
    catch (e) {
      if (!String(e.message).includes('SESSION_EXPIRED')) throw e;
      cachedSession = null;
      return reply(await lookup(q.player, q.tournament, appKey, await getSession(appKey)));
    }
  } catch (err) { return reply({ ok: false, error: err.message }); }
};
