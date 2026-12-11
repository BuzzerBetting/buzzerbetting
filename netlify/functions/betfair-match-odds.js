// netlify/functions/betfair-match-odds.js
// Football MATCH_ODDS (1X2) prices from Betfair Exchange, for the PricedUp win-acca +EV scan
// (oc-scraper/scripts/pricedup_acca_ev_scan.py — see that file's docstring: PricedUp's
// "Team A & Team B Both To Win" / "Team A, B & C All To Win" boosts priced by multiplying
// each team's own independent match-win BFEX fair odds together). Reuses the same cert-based
// login as netlify/functions/betfair.js (deliberately duplicated, not shared — see that
// file's own header note on why).
//
// action=team-win&team=<name>:
//   Finds the team's own fixture by searching Betfair events for that team name alone (no
//   opponent needed — PricedUp's acca text only ever gives team names, not who they're
//   playing), fetches that match's MATCH_ODDS market, and returns raw runner data
//   (totalMatched/lastPriceTraded/back/lay) for the team's own "to win" runner — deriving the
//   actual fair odds from that (bfex_fair.derive_bfex_fair) is left to the Python caller,
//   same split as betfair-dogs.js/betfair-horses.js.
//
// action=player-win&team=<name>[&sport=darts][&score=2-0]: 2026-09-24, near-verbatim port of team-win for Tennis
//   win-accas (williamhill_tennis_acca_ev_scan.py) — same single-name search against Betfair's
//   Tennis event type (id 2) instead of Football's (id 1), same MATCH_ODDS market (a 2-runner
//   market for tennis, no draw), doubles pairings excluded. Same {ok, eventName, startTime,
//   marketId, runner} shape as team-win.
//
// Six more actions added 2026-09-15 for oc-scraper's football_boost_scan.py — the "other"
// per-match boosts (Win To Nil, HT/FT, Correct Score, Over 2.5, BTTS, Win & BTTS) that PricedUp/
// StarSports/PlanetSportBet/DragonBet run alongside the plain win-accas, confirmed live to all
// exist as their own genuine BFEX markets on every fixture probed (2026-09-15, tonight's EFL
// Cup card). Unlike team-win, these need BOTH team names (home & away) to find the fixture
// precisely, same as betfair.js's own home/away search — a single-team search is too loose once
// the market itself (not just the runner within it) has to be picked out by name.
//   action=win-to-nil&home=<H>&away=<A>&team=<T>        — "<T> Win to Nil", runner "Yes"
//   action=draw&home=<H>&away=<A>                       — "Match Odds", runner "The Draw"
//   action=over25&home=<H>&away=<A>                     — "Over/Under 2.5 Goals", runner "Over 2.5 Goals"
//   action=btts&home=<H>&away=<A>                       — "Both teams to Score?", runner "Yes"
//   action=correct-score&home=<H>&away=<A>&homeScore=<N>&awayScore=<M>
//                                                         — "Correct Score", runner "<N> - <M>"
//   action=half-time&home=<H>&away=<A>&team=<T>          — "Half Time", runner <T> (T leads at HT; 2026-09-29)
//   action=goals-line&home=<H>&away=<A>&line=3.5&side=over[&half=1] — "Over/Under 3.5 Goals" (or "First Half Goals 3.5"), runner "Over 3.5 Goals" (2026-09-29)
//   action=darts-market&team=<player>&market=<Most 180s|Total 180s>&runner=<player|Tie|Over|Under>[&line=5.5] — darts specials (2026-09-29)
//   action=ht-ft&home=<H>&away=<A>&ht=<team-or-Draw>&ft=<team-or-Draw>
//                                                         — "Half Time/Full Time", runner "<ht>/<ft>"
//   action=win-and-btts&home=<H>&away=<A>&team=<T>       — "Match Odds and Both teams to Score",
//                                                            runner "<T>/Yes"
// All six return the same {ok, eventName, marketName, marketId, runner} shape as team-win — the
// runner's own name in each combo market (e.g. "Draw/Arsenal", "Arsenal/Yes") uses Betfair's own
// short club names, not the caller's, so matching is fuzzy on each "/"-separated side rather
// than an exact string compare.
const https = require('https');
const fs = require('fs');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json'
};
const BFEX_BASE = 'https://api.betfair.com/exchange/betting/rest/v1.0';
const FOOTBALL_EVENT_TYPE_ID = '1';
const TENNIS_EVENT_TYPE_ID = '2';
// action=player-win&sport=darts (2026-09-29) — darts boosts on PricedUp/StarSports/etc. Same
// shape as tennis: "Player v Player" events, a 2-runner MATCH_ODDS, plus a CORRECT_SCORE market
// whose runners are "<Player> 2-0" / "<Player> 2-1" (sets) — see findPlayerWin's `score`.
const PLAYER_SPORT_EVENT_TYPE = { tennis: TENNIS_EVENT_TYPE_ID, darts: '3503', boxing: '6' };

const CERT = fs.readFileSync('/root/client-2048.crt');
const KEY  = fs.readFileSync('/root/client-2048.key');

function directFetch(targetUrl, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const reqOptions = {
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: options.method || 'GET',
      headers: options.headers || {},
      ...(options.cert ? { cert: options.cert, key: options.key } : {})
    };
    const req = https.request(reqOptions, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({
        status: res.statusCode,
        text: () => Promise.resolve(data),
      }));
      res.on('error', reject); // see betfair.js's directFetch for why this matters
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function getSessionToken(appKey) {
  const username = process.env.BFEX_USERNAME;
  const password = process.env.BFEX_PASSWORD;
  if (!username || !password) throw new Error('BFEX_USERNAME or BFEX_PASSWORD not set');
  const body = `username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;
  const res = await directFetch('https://identitysso-cert.betfair.com/api/certlogin', {
    method: 'POST', cert: CERT, key: KEY,
    headers: { 'X-Application': appKey, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    body
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch (e) { throw new Error('Login returned non-JSON: ' + text.substring(0, 200)); }
  if (data.loginStatus !== 'SUCCESS') throw new Error(`Login failed: ${data.loginStatus}`);
  return data.sessionToken;
}

async function bfCall(method, params, appKey, session) {
  const res = await directFetch(`${BFEX_BASE}/${method}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Application': appKey, 'X-Authentication': session, 'Accept': 'application/json' },
    body: JSON.stringify(params)
  });
  const text = await res.text();
  if (text.trim().startsWith('<')) throw new Error('SESSION_EXPIRED');
  const data = JSON.parse(text);
  if (data.faultcode) throw new Error(data.faultstring || JSON.stringify(data));
  return data;
}

// Same fuzzy team-name matching as betfair.js, plus a real edit-distance-<=1 fallback (not
// just betfair.js's own substring/word-overlap check) — confirmed live 2026-09-14 needed for
// a mid-string spelling difference like PricedUp's "Villareal" vs Betfair's "Villarreal"
// (betfair.js's own checks only ever catch a difference right at the end of the name).
function norm(n) {
  return (n || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()
    .replace(/\butd\b/g, 'united').replace(/\bnottm\b/g, 'nottingham'); // 2026-12-02: Betfair writes "Nottm Forest"
}
function editDistanceAtMostOne(a, b) {
  if (a.length < 4 || b.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  if (a === b) return true;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (s.length === l.length) {
    let diff = 0;
    for (let i = 0; i < s.length; i++) if (s[i] !== l[i]) diff++;
    return diff <= 1;
  }
  let i = 0, j = 0, skipped = false;
  while (i < s.length && j < l.length) {
    if (s[i] === l[j]) { i++; j++; continue; }
    if (!skipped) { skipped = true; j++; continue; }
    return false;
  }
  return true;
}
function fuzzyTeamMatch(a, b) {
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb || nb.includes(na) || na.includes(nb)) return true;
  if (editDistanceAtMostOne(na, nb)) return true;
  const wa = na.split(' '), wb = nb.split(' ');
  // 2026-12-02: test BOTH directions. With equal word counts only one was tried, so "Manchester United"
  // never matched Betfair's "Man Utd" ("manchester" is not in "man united", but "man" is in
  // "manchester united") - Man City / Man Utd boosts failed to find their markets.
  const covers = (words, other) => { const w = words.filter(x => x.length > 1); return w.length > 0 && w.every(x => other.includes(x)); };
  return covers(wa, nb) || covers(wb, na);
}
const TEAM_SEARCH_ALIASES = {
  'manchester united': 'Man Utd', 'manchester city': 'Man City',
  'wolverhampton wanderers': 'Wolves', 'sheffield united': 'Sheff Utd',
  'nottingham forest': 'Nottm Forest', 'west bromwich albion': 'West Brom',
  'west ham united': 'West Ham',
  // Confirmed live 2026-09-14 needed for PricedUp's own team-name spelling specifically —
  // Betfair's event name is just "Inter", not the full club name PricedUp displays.
  'internazionale': 'Inter', 'inter milan': 'Inter',
  // SportingBet (2026-09-30) uses Lyon women's rebrand; Betfair still lists them as "Lyon (W)".
  'ol lyonnes': 'Lyon',
};
// Common club-name prefixes Betfair usually drops from its own event names (e.g. "AS Roma"
// -> "Torino v Roma", not "Torino v AS Roma") — confirmed live 2026-09-14 "AS Roma" returned
// zero events at all, the generic two-letter "AS" first-word fallback isn't useful either
// (matches unrelated clubs like "AS FAP"). Stripping the prefix and also trying the last
// word (works for "AS Roma"->"Roma" the same way betfair.js's first-word fallback already
// works for "Tottenham Hotspur"->"Tottenham") covers this without a full alias table.
const CLUB_PREFIX_RE = /^(AS|FC|CD|SC|SS|US|AC|CA|RC|CF)\s+/i;
function searchQueries(name) {
  const alias = TEAM_SEARCH_ALIASES[name.toLowerCase().trim()];
  const words = name.trim().split(/\s+/);
  const firstWord = words[0];
  const lastWord = words[words.length - 1];
  const prefixStripped = name.trim().replace(CLUB_PREFIX_RE, '');
  return [...new Set([alias, name, prefixStripped, firstWord, lastWord].filter(Boolean))];
}

// A candidate event is only usable as a PRE-MATCH win-acca/boost leg if it hasn't kicked off
// yet and isn't implausibly far away (these scans are always for tonight's/tomorrow's card,
// never a fixture days out). Without this, findTeamWin/findEventByHomeAway happily returned
// whichever candidate sorted "soonest" even when that meant an ALREADY-IN-PLAY match — confirmed
// live 2026-09-16: Everton/Man Utd/Aston Villa/Sunderland/Leverkusen all had already kicked off
// (up to 46 min earlier) by the time a later scan cycle re-priced their win-acca/win-to-nil
// legs off BFEX's now-IN-PLAY price (e.g. Man Utd's pre-match ~1.70 had collapsed to 1.16 once
// they were already winning), producing nonsense EV (+139%, +44%, +24%) against a bookmaker
// price that was only ever meant to be compared pre-match. Separately, Celta Vigo's real
// tonight fixture wasn't found by search at all (likely not listed as an in-play event the same
// way), and with no future bound the code fell back to Celta Vigo's NEXT domestic match three
// days later — an unrelated, un-boosted price used as if it were tonight's. Both failure modes
// are the same root cause: no plausibility bound on which candidate counts as "the match". A
// leg that fails this now just goes unresolved, same as any other unresolvable leg — the
// existing "drop the whole acca rather than guess" rule (see every acca scan's own docstring)
// already handles it correctly from there; a missed alert is far better than a false one.
// Youth / reserve / B-team sides share the senior club's name, so a one-name search finds them too.
// 2026-10-18, user-reported: SportingBet "Bayer Leverkusen and Hoffenheim both to win" priced the
// Hoffenheim leg off "Hoffenheim II v Verl" (3. Liga, 1.90) instead of the senior match (2.24) —
// "hoffenheim" is contained in "hoffenheim ii" and the reserve game kicked off first. Roman
// numerals / "B" are matched case-sensitively (Betfair writes "Bayern Munich II", "Real Madrid B").
const RESERVE_WORD_RE = /\bU1[6-9]\b|\bU2[0-3]\b|\byouth\b|\breserves?\b|\bres\b|\bamateure?\b|\bjong\b|\bcastilla\b/i;
const RESERVE_MARK_RE = /\b(?:II|III|B)\b/;
function isReserveName(name) {
  const s = String(name || '');
  return RESERVE_WORD_RE.test(s) || RESERVE_MARK_RE.test(s);
}
// Event usable for `teams`: drops reserve/youth fixtures unless one of the asked-for names is itself
// a reserve side.
function reserveOk(eventName, ...teams) {
  return !isReserveName(eventName) || teams.some(isReserveName);
}
// How closely an event side matches the asked-for team: 0 = exact (after normalising), 1 = fuzzy.
// Candidates are ranked by this before kickoff, so an exact "Hoffenheim" always beats a looser hit.
function sideMatchRank(team, side) {
  return norm(team) === norm(side) ? 0 : 1;
}

const MAX_FUTURE_KICKOFF_MS = 48 * 60 * 60 * 1000; // 48h — comfortably covers same-night/next-day fixtures, excludes a match days out
function isPlausiblePrematchKickoff(openDateIso) {
  const t = new Date(openDateIso).getTime();
  if (!Number.isFinite(t)) return false;
  const delta = t - Date.now();
  return delta > 0 && delta <= MAX_FUTURE_KICKOFF_MS;
}

// Betfair's per-price traded volume for a runner (EX_TRADED), dust under 50p dropped — same
// shape as betfair.js's player-market `traded` ladder.
function tradedLadder(rb) {
  return (rb?.ex?.tradedVolume ?? []).filter(p => p.size >= 0.5).map(p => ({ price: p.price, size: Math.round(p.size * 100) / 100 }));
}

async function findTeamWin(team, appKey, session) {
  // Alias-resolved form (e.g. "Manchester United" -> "Man Utd") — used for every fuzzy-match
  // check below, not just the search query. Betfair's own event/runner names use the
  // abbreviation, and fuzzyTeamMatch can't bridge "Manchester" -> "Man" on its own (not a
  // substring, edit-distance is way over 1, and the word-overlap check needs an exact word
  // match, not a partial one) — confirmed live 2026-09-16: searchQueries(team) tries the alias
  // first and Betfair happily returns "Man Utd v Brighton", but the hits filter and runnerMeta
  // lookup below were still fuzzy-matching against the raw, un-aliased `team` ("Manchester
  // United"), so the correctly-found event got filtered straight back out and every acca/boost
  // referencing "Manchester United" by its full name failed with "event not found" even though
  // the alias table already had the answer.
  // Women's teams (2026-09-30, SportingBet's "Arsenal (W), Bayern Munich (W) and OL Lyonnes (W) all
  // to win"): a "(W)"/"Women"/"WFC" name searches Betfair's women's fixtures ONLY, stripped of the
  // marker for matching; every other name still excludes them (see the hits filter below).
  const WOMEN_RE = /\s*\((?:w|women)\)|\s+women\b|\s+wfc\b/gi;
  const wantWomen = new RegExp(WOMEN_RE.source, 'i').test(team);
  if (wantWomen) team = team.replace(WOMEN_RE, '').trim();
  const teamM = TEAM_SEARCH_ALIASES[team.toLowerCase().trim()] || team;
  // Searching by ONE team name (no opponent — PricedUp's acca text never gives one) means a
  // common club can turn up several of its own fixtures at once (today's match plus a later
  // gameweek, etc.) — confirmed live 2026-09-14 "AS Roma" alone matched both "Torino v Roma"
  // (today) and a later "Roma v Inter". Collect every candidate across all query attempts
  // and take the one with the SOONEST kickoff (event.openDate) rather than just the first
  // hit, so it's always today's/next match, not an arbitrary later one.
  let candidates = [], events = [];
  for (const q of searchQueries(team)) {
    events = await bfCall('listEvents', { filter: { eventTypeIds: [FOOTBALL_EVENT_TYPE_ID], textQuery: q } }, appKey, session);
    const hits = (events || []).filter(e => {
      const name = e.event?.name || '';
      if (/\(w\)/i.test(name) !== wantWomen) return false; // men's leg -> never a women's fixture (same club names, wrong market), and vice versa
      // Exclude youth/reserve fixtures (same club name, wrong market/liquidity entirely) —
      // confirmed live 2026-09-14 "Como" alone matched "Roma U20 v Como U20" ahead of the
      // real "Como v Parma" senior match. Also II/B/Jong sides (see isReserveName).
      if (!reserveOk(name, team)) return false;
      if (!isPlausiblePrematchKickoff(e.event?.openDate)) return false; // already kicked off, or implausibly far out
      const parts = name.replace(/\s*\(w\)/gi, '').split(' v ');
      if (parts.length !== 2) return false;
      return fuzzyTeamMatch(teamM, parts[0]) || fuzzyTeamMatch(teamM, parts[1]);
    });
    if (hits.length) { candidates = hits; break; }
  }
  if (!candidates.length) return { error: `event not found for team: ${team}${wantWomen ? ' (W)' : ''}`, available: (events || []).slice(0, 10).map(e => e.event?.name) };
  // Best name match first (exact side name beats a fuzzy one), then soonest kickoff.
  const rankOf = e => Math.min(...e.event.name.replace(/\s*\(w\)/gi, '').split(' v ').map(s => sideMatchRank(teamM, s)));
  candidates.sort((a, b) => (rankOf(a) - rankOf(b)) || (new Date(a.event.openDate) - new Date(b.event.openDate)));
  const match = candidates[0];

  const eventId = match.event.id;
  const catalogue = await bfCall('listMarketCatalogue', {
    filter: { eventIds: [eventId], marketTypeCodes: ['MATCH_ODDS'] },
    marketProjection: ['RUNNER_DESCRIPTION'],
    maxResults: 5,
  }, appKey, session);
  if (!catalogue?.length) return { error: 'no MATCH_ODDS market found', eventName: match.event.name };

  const marketId = catalogue[0].marketId;
  const runnerMeta = catalogue[0].runners.find(r => fuzzyTeamMatch(teamM, r.runnerName.replace(/\s*\(w\)/gi, '')));
  if (!runnerMeta) return { error: `runner not found for team: ${team}`, eventName: match.event.name, runners: catalogue[0].runners.map(r => r.runnerName) };

  const books = await bfCall('listMarketBook', {
    marketIds: [marketId],
    priceProjection: { priceData: ['EX_BEST_OFFERS', 'EX_TRADED'] },
  }, appKey, session);
  const runnerBook = (books[0]?.runners || []).find(r => r.selectionId === runnerMeta.selectionId);

  return {
    eventName: match.event.name,
    startTime: match.event.openDate,  // UTC ISO — caller converts to local (see bfex_fair.to_local_hhmm)
    marketId,
    runner: {
      // 2026-10-07: identifies the leg so Normal +EV results can settle it off Betfair (normalEvLog.js).
      marketId: marketId, selectionId: runnerMeta.selectionId, handicap: Number(runnerMeta.handicap || 0),
      totalMatched: runnerBook?.totalMatched ?? 0,
      lastPriceTraded: runnerBook?.lastPriceTraded ?? null,
      back: (runnerBook?.ex?.availableToBack ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
      lay: (runnerBook?.ex?.availableToLay ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
      // 2026-11-15: traded ladder, so bfex_fair can require money traded at 5+ different prices.
      tradedLadder: tradedLadder(runnerBook),
    },
  };
}

// action=player-win&team=<name>: near-verbatim port of findTeamWin above for Tennis win-accas
// (2026-09-24, williamhill_tennis_acca_ev_scan.py) — same single-name search + soonest-kickoff
// tie-break, same MATCH_ODDS market (Betfair uses that market type/name for tennis too, just a
// 2-runner market with no draw), same fuzzyTeamMatch/norm (already accent-insensitive and
// tolerant of Betfair's "Surname Initial." naming vs a bookmaker's full "Firstname Surname",
// since single-letter tokens get filtered out of the word-overlap check already). Doubles
// pairings ("Djokovic N./Nadal R. v ...") are excluded — a boosted acca leg only ever names one
// player, and a "/" in either side means it's a pairing, not the singles match intended.
// 2026-09-26, user-reported: a WH doubles leg "Casper Ruud / Alexander Zverev" fuzzy-matched
// Zverev's SINGLES match (Zverev v De Minaur, £516 traded) and priced the double off the wrong
// market — the real doubles market ("Ruud C / Zverev A v Bublik A / Nakashima B") had £0
// traded. A "/" query is now a doubles pair: it only matches a doubles event/runner where BOTH
// surnames sit on the same side (Betfair names pairs "Surname I / Surname I").
// Real (2+ letter) lowercase words — drops Betfair's single-letter initials ("Ruud C" -> ruud).
const pairWords = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(w => w.length > 1);
// "Casper Ruud / Alexander Zverev" -> ['ruud', 'zverev'] (last real word of each partner)
function doublesSurnames(s) {
  return String(s || '').split('/').map(p => pairWords(p).pop()).filter(Boolean);
}
function doublesSideMatch(query, side) {
  const want = doublesSurnames(query);
  const have = pairWords(side);
  return side.includes('/') && want.length === 2 && want.every(w => have.includes(w));
}

// opts.eventTypeId: Betfair event type (default tennis). opts.score (e.g. "2-0"): price that
// player's CORRECT_SCORE runner ("James Wade 2-0") instead of their MATCH_ODDS runner.
async function findPlayerWin(player, appKey, session, opts = {}) {
  const eventTypeId = opts.eventTypeId || TENNIS_EVENT_TYPE_ID;
  const score = opts.score ? String(opts.score).replace(/\s+/g, '') : null;
  const isDoubles = String(player || '').includes('/');
  const sideMatches = (side) => isDoubles ? doublesSideMatch(player, side) : fuzzyTeamMatch(player, side);
  const queries = isDoubles ? doublesSurnames(player) : searchQueries(player);
  let candidates = [], events = [];
  for (const q of queries) {
    events = await bfCall('listEvents', { filter: { eventTypeIds: [eventTypeId], textQuery: q } }, appKey, session);
    const hits = (events || []).filter(e => {
      const name = e.event?.name || '';
      if (name.includes('/') !== isDoubles) return false; // singles query <-> singles event only, doubles <-> doubles
      if (!isPlausiblePrematchKickoff(e.event?.openDate)) return false;
      const parts = name.split(' v ');
      if (parts.length !== 2) return false;
      return sideMatches(parts[0]) || sideMatches(parts[1]);
    });
    if (hits.length) { candidates = hits; break; }
  }
  if (!candidates.length) return { error: `event not found for player: ${player}`, available: (events || []).slice(0, 10).map(e => e.event?.name) };
  candidates.sort((a, b) => new Date(a.event.openDate) - new Date(b.event.openDate));
  const match = candidates[0];

  const eventId = match.event.id;
  const marketType = score ? 'CORRECT_SCORE' : 'MATCH_ODDS';
  const catalogue = await bfCall('listMarketCatalogue', {
    filter: { eventIds: [eventId], marketTypeCodes: [marketType] },
    marketProjection: ['RUNNER_DESCRIPTION'],
    maxResults: 5,
  }, appKey, session);
  if (!catalogue?.length) return { error: `no ${marketType} market found`, eventName: match.event.name };

  const marketId = catalogue[0].marketId;
  // Correct-score runners are "<Player> <score>" — split the score off before name-matching.
  const runnerMeta = score
    ? catalogue[0].runners.find(r => {
        const m = /^(.*\S)\s+(\d+\s*-\s*\d+)$/.exec(r.runnerName || '');
        return m && m[2].replace(/\s+/g, '') === score && sideMatches(m[1]);
      })
    : catalogue[0].runners.find(r => sideMatches(r.runnerName));
  if (!runnerMeta) return { error: `runner not found for player: ${player}${score ? ' ' + score : ''}`, eventName: match.event.name, runners: catalogue[0].runners.map(r => r.runnerName) };

  const books = await bfCall('listMarketBook', {
    marketIds: [marketId],
    priceProjection: { priceData: ['EX_BEST_OFFERS', 'EX_TRADED'] },
  }, appKey, session);
  const runnerBook = (books[0]?.runners || []).find(r => r.selectionId === runnerMeta.selectionId);

  return {
    eventName: match.event.name,
    startTime: match.event.openDate,
    marketId,
    runner: {
      // 2026-10-07: identifies the leg so Normal +EV results can settle it off Betfair (normalEvLog.js).
      marketId: marketId, selectionId: runnerMeta.selectionId, handicap: Number(runnerMeta.handicap || 0),
      totalMatched: runnerBook?.totalMatched ?? 0,
      lastPriceTraded: runnerBook?.lastPriceTraded ?? null,
      back: (runnerBook?.ex?.availableToBack ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
      lay: (runnerBook?.ex?.availableToLay ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
      // 2026-11-15: traded ladder, so bfex_fair can require money traded at 5+ different prices.
      tradedLadder: tradedLadder(runnerBook),
    },
  };
}

// Finds the ONE fixture matching both team names — precise, unlike findTeamWin's single-name
// search, because the six actions below need to pick a specific MARKET out by name (e.g. "Win
// to Nil", "Correct Score") on top of the runner, so a loosely-matched wrong fixture would fail
// far less obviously than it does for a plain MATCH_ODDS lookup. Same soonest-kickoff tie-break
// as findTeamWin, searched off the home team's name (matches betfair.js's own approach).
async function findEventByHomeAway(home, away, appKey, session) {
  // Same alias-resolved-form fix as findTeamWin above — matching must use the abbreviation
  // Betfair actually names its events with, not just search for it.
  const homeM = TEAM_SEARCH_ALIASES[home.toLowerCase().trim()] || home;
  const awayM = TEAM_SEARCH_ALIASES[away.toLowerCase().trim()] || away;
  let candidates = [];
  for (const q of searchQueries(home)) {
    const events = await bfCall('listEvents', { filter: { eventTypeIds: [FOOTBALL_EVENT_TYPE_ID], textQuery: q } }, appKey, session);
    candidates = (events || []).filter(e => {
      const name = e.event?.name || '';
      // Women's fixtures are only matched when the caller itself names a "(W)" side (Sky/Betfair write
      // "Chelsea (W) v Paris St-G (W)"); an unmarked request still never lands on a women's event, and a (W)
      // request never lands on a men's one. 2026-11-18.
      if (/\(w\)/i.test(name) !== (/\(w\)/i.test(home) || /\(w\)/i.test(away))) return false;
      if (!reserveOk(name, home, away)) return false;
      if (!isPlausiblePrematchKickoff(e.event?.openDate)) return false; // already kicked off, or implausibly far out
      const parts = name.split(' v ');
      if (parts.length !== 2) return false;
      return (fuzzyTeamMatch(homeM, parts[0]) && fuzzyTeamMatch(awayM, parts[1])) ||
             (fuzzyTeamMatch(awayM, parts[0]) && fuzzyTeamMatch(homeM, parts[1]));
    });
    if (candidates.length) break;
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => new Date(a.event.openDate) - new Date(b.event.openDate));
  return candidates[0].event;
}

// Single-team event lookup (no opponent) — soonest plausible pre-match fixture, same filters as findTeamWin.
// Used by double-chance (2026-11-26), where FotMob's fixture list often lacks the match (Hearts v Monaco).
async function findEventByTeam(team, appKey, session) {
  const teamM = TEAM_SEARCH_ALIASES[team.toLowerCase().trim()] || team;
  for (const q of searchQueries(team)) {
    const events = await bfCall('listEvents', { filter: { eventTypeIds: [FOOTBALL_EVENT_TYPE_ID], textQuery: q } }, appKey, session);
    const hits = (events || []).filter(e => {
      const name = e.event?.name || '';
      if (/(w)/i.test(name)) return false;
      if (!reserveOk(name, team)) return false;
      if (!isPlausiblePrematchKickoff(e.event?.openDate)) return false;
      const parts = name.split(' v ');
      return parts.length === 2 && (fuzzyTeamMatch(teamM, parts[0]) || fuzzyTeamMatch(teamM, parts[1]));
    });
    if (hits.length) {
      hits.sort((a, b) => new Date(a.event.openDate) - new Date(b.event.openDate));
      return hits[0].event;
    }
  }
  return null;
}

// Generic "find one market by name, one runner within it by name" fetch — every one of the six
// new boost actions is this same shape, just with a different marketNameTest/runnerTest pair.
// Lists ALL of the event's markets (no marketTypeCodes filter — these boost markets don't all
// have stable/memorable codes the way MATCH_ODDS does, and matching on Betfair's own displayed
// marketName is simpler and just as reliable) rather than guessing a market type code.
async function findEventMarketRunner(eventId, eventName, marketNameTest, runnerTest, appKey, session) {
  const catalogue = await bfCall('listMarketCatalogue', {
    filter: { eventIds: [eventId] },
    marketProjection: ['RUNNER_DESCRIPTION'],
    maxResults: 300,
  }, appKey, session);
  const market = (catalogue || []).find(m => marketNameTest(m.marketName || ''));
  if (!market) return { error: 'market not found', eventName, available: (catalogue || []).map(m => m.marketName) };
  const runnerMeta = (market.runners || []).find(r => runnerTest(r.runnerName || ''));
  if (!runnerMeta) return { error: 'runner not found', eventName, marketName: market.marketName, runners: (market.runners || []).map(r => r.runnerName) };

  const books = await bfCall('listMarketBook', {
    marketIds: [market.marketId],
    priceProjection: { priceData: ['EX_BEST_OFFERS', 'EX_TRADED'] },
  }, appKey, session);
  const runnerBook = (books[0]?.runners || []).find(r => r.selectionId === runnerMeta.selectionId);

  return {
    eventName,
    marketName: market.marketName,
    marketId: market.marketId,
    runner: {
      // 2026-10-07: identifies the leg so Normal +EV results can settle it off Betfair (normalEvLog.js).
      marketId: market.marketId, selectionId: runnerMeta.selectionId, handicap: Number(runnerMeta.handicap || 0),
      totalMatched: runnerBook?.totalMatched ?? 0,
      lastPriceTraded: runnerBook?.lastPriceTraded ?? null,
      back: (runnerBook?.ex?.availableToBack ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
      lay: (runnerBook?.ex?.availableToLay ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
      // 2026-11-15: traded ladder, so bfex_fair can require money traded at 5+ different prices.
      tradedLadder: tradedLadder(runnerBook),
    },
  };
}

// A "/"-separated combo runner (Half Time/Full Time, Match Odds and BTTS) uses Betfair's own
// short club name on each side, not the caller's — split and fuzzy-match each side rather than
// comparing the whole runner name as one string.
function splitSlashRunner(runnerName) {
  const parts = (runnerName || '').split('/');
  return parts.length === 2 ? [parts[0].trim(), parts[1].trim()] : null;
}
function matchesTeamOrDraw(expected, actual) {
  return expected.toLowerCase().trim() === 'draw' ? /^draw$/i.test(actual) : fuzzyTeamMatch(expected, actual);
}

// Darts specials (Fairplay boosts, 2026-09-29): find the player's match on the Darts event type
// (same search as findPlayerWin), then a market by exact name — "Most 180s" (runners: each player
// + "Tie") or "Total 180s" (runners "Over"/"Under", one pair per line, told apart by handicap).
async function findDartsMarketRunner(player, marketName, runnerName, line, appKey, session) {
  let candidates = [];
  for (const q of searchQueries(player)) {
    const events = await bfCall('listEvents', { filter: { eventTypeIds: [PLAYER_SPORT_EVENT_TYPE.darts], textQuery: q } }, appKey, session);
    candidates = (events || []).filter(e => {
      const parts = (e.event?.name || '').split(' v ');
      return parts.length === 2 && isPlausiblePrematchKickoff(e.event?.openDate) && (fuzzyTeamMatch(player, parts[0]) || fuzzyTeamMatch(player, parts[1]));
    });
    if (candidates.length) break;
  }
  if (!candidates.length) return { error: `darts event not found for player: ${player}` };
  candidates.sort((a, b) => new Date(a.event.openDate) - new Date(b.event.openDate));
  const ev = candidates[0].event;

  const catalogue = await bfCall('listMarketCatalogue', {
    filter: { eventIds: [ev.id] }, marketProjection: ['RUNNER_DESCRIPTION'], maxResults: 100,
  }, appKey, session);
  const market = (catalogue || []).find(m => (m.marketName || '').trim().toLowerCase() === String(marketName).trim().toLowerCase());
  if (!market) return { error: `market not found: ${marketName}`, eventName: ev.name, available: (catalogue || []).map(m => m.marketName) };
  const wantLine = line != null && line !== '' ? Number(line) : null;
  const isSide = /^(over|under)$/i.test(String(runnerName));
  const runnerMeta = (market.runners || []).find(r => {
    const nameOk = isSide ? r.runnerName.trim().toLowerCase() === String(runnerName).toLowerCase()
      : (/^tie$/i.test(runnerName) ? /^tie$/i.test(r.runnerName.trim()) : fuzzyTeamMatch(runnerName, r.runnerName));
    return nameOk && (wantLine == null || Number(r.handicap) === wantLine);
  });
  if (!runnerMeta) return { error: `runner not found: ${runnerName}${wantLine != null ? ' ' + wantLine : ''}`, eventName: ev.name, marketName: market.marketName };

  const books = await bfCall('listMarketBook', { marketIds: [market.marketId], priceProjection: { priceData: ['EX_BEST_OFFERS', 'EX_TRADED'] } }, appKey, session);
  const rb = (books[0]?.runners || []).find(r => r.selectionId === runnerMeta.selectionId && Number(r.handicap || 0) === Number(runnerMeta.handicap || 0));
  return {
    eventName: ev.name, startTime: ev.openDate, marketName: market.marketName, marketId: market.marketId,
    runner: {
      // 2026-10-07: identifies the leg so Normal +EV results can settle it off Betfair (normalEvLog.js).
      marketId: market.marketId, selectionId: runnerMeta.selectionId, handicap: Number(runnerMeta.handicap || 0),
      totalMatched: rb?.totalMatched ?? 0,
      lastPriceTraded: rb?.lastPriceTraded ?? null,
      back: (rb?.ex?.availableToBack ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
      lay: (rb?.ex?.availableToLay ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
      // 2026-11-15: traded ladder, so bfex_fair can require money traded at 5+ different prices.
      tradedLadder: tradedLadder(rb),
    },
  };
}

// action=card[&hours=36] (2026-10-25) — every football fixture kicking off in the next `hours`, with
// its MATCH_ODDS and OVER_UNDER_25 best back/lay, in bulk (catalogue in 12h windows per market
// type to stay under the 1000-result cap, books 40 markets per call to stay under the data-weight
// limit). For oc-scraper's early_prices_scan.py, which turns each into team expected goals —
// one call per pipeline run instead of one search per fixture.
async function fetchCard(hours, appKey, session, extra = false) {
  const now = Date.now(), end = now + hours * 3600e3, WINDOW = 12 * 3600e3;
  const markets = [];
  // extra=1 (2026-12-02, SharpBetting multis): also BTTS and the 1.5 / 3.5 goal lines.
  const CODES = extra ? ['MATCH_ODDS', 'OVER_UNDER_25', 'OVER_UNDER_15', 'OVER_UNDER_35', 'BOTH_TEAMS_TO_SCORE'] : ['MATCH_ODDS', 'OVER_UNDER_25'];
  const FIELD = { MATCH_ODDS: 'matchOdds', OVER_UNDER_25: 'ou25', OVER_UNDER_15: 'ou15', OVER_UNDER_35: 'ou35', BOTH_TEAMS_TO_SCORE: 'btts' };
  for (const code of CODES) {
    for (let from = now; from < end; from += WINDOW) {
      const cat = await bfCall('listMarketCatalogue', {
        filter: { eventTypeIds: [FOOTBALL_EVENT_TYPE_ID], marketTypeCodes: [code],
                  marketStartTime: { from: new Date(from).toISOString(), to: new Date(Math.min(end, from + WINDOW)).toISOString() } },
        marketProjection: ['EVENT', 'RUNNER_DESCRIPTION', 'MARKET_START_TIME'], maxResults: 1000,
      }, appKey, session);
      for (const m of cat || []) markets.push({ code, m });
    }
  }
  const books = {};
  for (let i = 0; i < markets.length; i += 40) {
    const ids = markets.slice(i, i + 40).map(x => x.m.marketId);
    const bk = await bfCall('listMarketBook', { marketIds: ids, priceProjection: { priceData: ['EX_BEST_OFFERS'] } }, appKey, session);
    for (const b of bk || []) books[b.marketId] = b;
  }
  const events = {};
  for (const { code, m } of markets) {
    const b = books[m.marketId];
    if (!b || b.status !== 'OPEN' || b.inplay) continue;
    const ev = events[m.event.id] || (events[m.event.id] = { eventId: m.event.id, name: m.event.name, start: m.marketStartTime });
    const runners = (m.runners || []).map(r => {
      const rb = (b.runners || []).find(x => x.selectionId === r.selectionId) || {};
      return { name: r.runnerName, sortPriority: r.sortPriority,
               back: rb.ex?.availableToBack?.[0]?.price ?? null, lay: rb.ex?.availableToLay?.[0]?.price ?? null,
               ltp: rb.lastPriceTraded ?? null, backSize: rb.ex?.availableToBack?.[0]?.size ?? null };
    }).sort((a, b) => a.sortPriority - b.sortPriority);
    ev[FIELD[code]] = { totalMatched: b.totalMatched, runners };
  }
  return Object.values(events).filter(e => e.matchOdds);
}

// action=darts-card[&hours=24] (2026-11-17) — every darts match starting in the next `hours` with
// ALL its markets (Match Odds, Correct Score, Handicap, Total 180s, Most 180s, player averages)
// and each runner in the same shape findDartsMarketRunner returns, so oc-scraper's
// darts_bfex_value_scan.py can price any bookmaker darts price off BFEX in one call.
async function fetchDartsCard(hours, appKey, session) {
  const now = Date.now();
  const cat = await bfCall('listMarketCatalogue', {
    filter: { eventTypeIds: [PLAYER_SPORT_EVENT_TYPE.darts],
              marketStartTime: { from: new Date(now).toISOString(), to: new Date(now + hours * 3600e3).toISOString() } },
    marketProjection: ['EVENT', 'RUNNER_DESCRIPTION', 'MARKET_START_TIME', 'MARKET_DESCRIPTION'], maxResults: 100,   // weight 2/market, cap 200
  }, appKey, session);
  const books = {};
  for (let i = 0; i < (cat || []).length; i += 8) {   // EX_BEST_OFFERS(5)+EX_TRADED(17)=22/market, cap 200
    const ids = cat.slice(i, i + 8).map(m => m.marketId);
    const bk = await bfCall('listMarketBook', { marketIds: ids, priceProjection: { priceData: ['EX_BEST_OFFERS', 'EX_TRADED'] } }, appKey, session);
    for (const b of bk || []) books[b.marketId] = b;
  }
  const events = {};
  for (const m of cat || []) {
    const b = books[m.marketId];
    if (!b || b.status !== 'OPEN' || b.inplay || !m.event) continue;
    const ev = events[m.event.id] || (events[m.event.id] = { eventId: m.event.id, name: m.event.name, start: m.marketStartTime, markets: [] });
    ev.markets.push({
      marketId: m.marketId, marketName: m.marketName, marketType: m.description && m.description.marketType,
      totalMatched: b.totalMatched || 0,
      runners: (m.runners || []).map(r => {
        const rb = (b.runners || []).find(x => x.selectionId === r.selectionId && Number(x.handicap || 0) === Number(r.handicap || 0)) || {};
        return {
          name: r.runnerName, marketId: m.marketId, selectionId: r.selectionId, handicap: Number(r.handicap || 0),
          status: rb.status, totalMatched: rb.totalMatched ?? 0, lastPriceTraded: rb.lastPriceTraded ?? null,
          back: (rb.ex?.availableToBack ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
          lay: (rb.ex?.availableToLay ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
          tradedLadder: tradedLadder(rb),
        };
      }),
    });
  }
  return Object.values(events);
}

// action=tv-card&q=Celebrity (2026-11-17) — a Special Bets TV event (I'm A Celebrity ...) with
// every market (Winner, Top 3, Top Male, Top Female) and each runner in the darts-card shape, for
// oc-scraper's celeb_bfex_value_scan.py. Event is matched by name, not start time (outright
// markets open weeks before the final).
async function fetchTvCard(q, appKey, session) {
  const evs = await bfCall('listEvents', { filter: { textQuery: q } }, appKey, session);
  const out = [];
  for (const e of evs || []) {
    const cat = await bfCall('listMarketCatalogue', {
      filter: { eventIds: [e.event.id] }, maxResults: 100,
      marketProjection: ['RUNNER_DESCRIPTION', 'MARKET_START_TIME', 'MARKET_DESCRIPTION'],
    }, appKey, session);
    const books = {};
    for (let i = 0; i < (cat || []).length; i += 8) {
      const bk = await bfCall('listMarketBook', { marketIds: cat.slice(i, i + 8).map(m => m.marketId), priceProjection: { priceData: ['EX_BEST_OFFERS', 'EX_TRADED'] } }, appKey, session);
      for (const b of bk || []) books[b.marketId] = b;
    }
    const markets = [];
    for (const m of cat || []) {
      const b = books[m.marketId];
      if (!b || b.status !== 'OPEN') continue;
      markets.push({
        marketId: m.marketId, marketName: m.marketName, marketType: m.description && m.description.marketType, totalMatched: b.totalMatched || 0,
        runners: (m.runners || []).map(r => {
          const rb = (b.runners || []).find(x => x.selectionId === r.selectionId) || {};
          return {
            name: r.runnerName, marketId: m.marketId, selectionId: r.selectionId, handicap: Number(r.handicap || 0),
            status: rb.status, totalMatched: rb.totalMatched ?? 0, lastPriceTraded: rb.lastPriceTraded ?? null,
            back: (rb.ex?.availableToBack ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
            lay: (rb.ex?.availableToLay ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
            tradedLadder: tradedLadder(rb),
          };
        }),
      });
    }
    out.push({ eventId: e.event.id, name: e.event.name, start: e.event.openDate, markets });
  }
  return out;
}

// action=market-card&types=SENDING_OFF&name=Cards Sending Off?[&hours=48] (types = Betfair marketTypeCodes; q = textQuery only matches event names, not market names) (2026-12-06) — every football fixture
// in the next `hours` that has a market called exactly `name`, with the market's runners in the same shape as
// tv-card/darts-card (back/lay ladders, matched, traded ladder). One bulk call for oc-scraper's
// sending_off_bfex_scan.py ("Cards Sending Off?" Yes/No) instead of a search per fixture; any other
// per-match Betfair market (e.g. "Penalty Taken?") can reuse it.
async function fetchMarketCard(q, name, hours, appKey, session, dbg, types) {
  const now = Date.now(), end = now + hours * 3600e3, WINDOW = 12 * 3600e3;
  const want = String(name || '').trim().toLowerCase();
  const cats = [];
  for (let from = now; from < end; from += WINDOW) {
    const cat = await bfCall('listMarketCatalogue', {
      filter: { eventTypeIds: [FOOTBALL_EVENT_TYPE_ID], ...(types ? { marketTypeCodes: types } : { textQuery: q }),
                marketStartTime: { from: new Date(from).toISOString(), to: new Date(Math.min(end, from + WINDOW)).toISOString() } },
      marketProjection: dbg ? ['EVENT', 'RUNNER_DESCRIPTION', 'MARKET_START_TIME', 'MARKET_DESCRIPTION'] : ['EVENT', 'RUNNER_DESCRIPTION', 'MARKET_START_TIME'], maxResults: dbg ? 100 : 1000,
    }, appKey, session);
    if (dbg) dbg.push({ from, returned: (cat || []).length, sample: (cat || []).slice(0, 5).map(m => m.marketName + ' | ' + (m.description && m.description.marketType)) });
    for (const m of cat || []) if (String(m.marketName || '').trim().toLowerCase() === want && m.event) { cats.push(m); if (dbg) dbg.push({ found: m.marketName, type: m.description && m.description.marketType }); }
  }
  const books = {};
  for (let i = 0; i < cats.length; i += 8) {   // EX_BEST_OFFERS+EX_TRADED = 22/market, data-weight cap 200
    const bk = await bfCall('listMarketBook', { marketIds: cats.slice(i, i + 8).map(m => m.marketId), priceProjection: { priceData: ['EX_BEST_OFFERS', 'EX_TRADED'] } }, appKey, session);
    for (const b of bk || []) books[b.marketId] = b;
  }
  const events = {};
  for (const m of cats) {
    const b = books[m.marketId];
    if (!b || b.status !== 'OPEN' || b.inplay) continue;
    const ev = events[m.event.id] || (events[m.event.id] = { eventId: m.event.id, name: m.event.name, start: m.marketStartTime, markets: [] });
    ev.markets.push({
      marketId: m.marketId, marketName: m.marketName, totalMatched: b.totalMatched || 0,
      runners: (m.runners || []).map(r => {
        const rb = (b.runners || []).find(x => x.selectionId === r.selectionId) || {};
        return {
          name: r.runnerName, marketId: m.marketId, selectionId: r.selectionId, handicap: Number(r.handicap || 0),
          status: rb.status, totalMatched: rb.totalMatched ?? 0, lastPriceTraded: rb.lastPriceTraded ?? null,
          back: (rb.ex?.availableToBack ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
          lay: (rb.ex?.availableToLay ?? []).slice(0, 3).map(p => ({ price: p.price, size: p.size })),
          tradedLadder: tradedLadder(rb),
        };
      }),
    });
  }
  return Object.values(events);
}

// ---- match-state (2026-12-01): the user's "Match State / Scoreline Model" Google Sheet, ported to match-state-model.js.
// Prices Win Both Halves / Win Either Half / Win & Over X.5 for a team off Betfair's Correct Score + Half Time Score
// grids and the team / 1st-half Over 1.5 lines (user: sheet-exact maths; quality gate = back/lay tightness, not
// matched). A grid cell only counts when quoted both sides within MS_CELL_SPREAD_MAX; the rest are Poisson-filled
// (sheet behaviour). Team lines use the BACK price only, as the sheet's circular T121 effectively does.
const MS_MODEL = require('../../match-state-model.js');
const MS_LINE_SPREAD_MAX = 0.06;   // lay/back - 1, team + 1st-half Over 1.5 lines
const MS_CELL_SPREAD_MAX = 0.10;   // correct-score / half-time-score cells
const MS_KEY_FULL = ['0-0', '1-0', '0-1', '1-1', '2-0', '0-2', '2-1', '1-2'];  // must all be tight
const MS_KEY_HALF = ['0-0', '1-0', '0-1', '1-1'];
async function matchStateAction(params, appKey, session) {
  const { home, away, team, mkt, line } = params;
  // Optional bet365-via-Oddschecker team lines (devigged OVER fair odds at a line), keyed by team name:
  // hName/hLine/hOdds and aName/aLine/aOdds. Used when Betfair has no (tight) team Over 1.5 market.
  const ovr = [];
  for (const p of ['h', 'a']) if (params[p + 'Name'] && parseFloat(params[p + 'Odds']) > 1 && parseFloat(params[p + 'Line']) >= 0.5)
    ovr.push({ name: params[p + 'Name'], line: parseFloat(params[p + 'Line']), odds: parseFloat(params[p + 'Odds']) });
  const fail = (error, extra) => ({ statusCode: 200, headers: CORS, body: JSON.stringify({ ok: false, error, ...(extra || {}) }) });
  if (!home || !away || !team || !mkt) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'home, away, team and mkt required' }) };
  const event = await findEventByHomeAway(home, away, appKey, session);
  if (!event) return fail(`event not found: ${home} v ${away}`);
  const parts = (event.name || '').split(' v ');
  if (parts.length !== 2) return fail('unexpected event name ' + event.name);
  const teamIsHome = fuzzyTeamMatch(team, parts[0]);
  if (!teamIsHome && !fuzzyTeamMatch(team, parts[1])) return fail(`team ${team} not in ${event.name}`);
  const cat = await bfCall('listMarketCatalogue', { filter: { eventIds: [event.id] }, marketProjection: ['RUNNER_DESCRIPTION'], maxResults: 300 }, appKey, session);
  const byName = re => (cat || []).find(m => re.test((m.marketName || '').trim()));
  const teamLine = i => (cat || []).find(m => { const g = /^(.+) Over\/Under 1\.5 Goals$/.exec((m.marketName || '').trim()); return g && fuzzyTeamMatch(parts[i], g[1]); });
  // 2026-12-02: markets read off the FULL-TIME grid only (win to nil, win & over, win & BTTS) don't depend on the
  // 1st-half line or the half-time score grid, so those aren't required (or gated) for them.
  const ftOnly = ['win-to-nil', 'win-over', 'win-btts', 'win-scores', 'win-by', 'team-over'].includes(mkt);
  // 2026-12-02 (user): the team goals line need not be 1.5 - a big underdog's 1.5 is long/wide so use 0.5, a very short
  // favourite's can use 2.5. Collect every team O/U 0.5/1.5/2.5 market; the one actually used is picked after pricing.
  const teamLinesFor = i => { const o = {}; for (const m of cat || []) { const g = /^(.+) Over\/Under ([0-2]\.5) Goals$/.exec((m.marketName || '').trim()); if (g && fuzzyTeamMatch(parts[i], g[1])) o[g[2]] = m; } return o; };
  const tl = { home: teamLinesFor(0), away: teamLinesFor(1) };
  const mk = { cs: byName(/^Correct Score$/i) };
  if (!ftOnly) { mk.fh = byName(/^First Half Goals 1\.5$/i); mk.hts = byName(/^Half Time Score$/i); }
  const ovrFor = i => ovr.find(o => fuzzyTeamMatch(o.name, parts[i]));
  const ovrSide = { home: ovrFor(0), away: ovrFor(1) };
  const missing = Object.entries(mk).filter(([k, v]) => !v && !(ovrSide[k])).map(([k]) => k);
  for (const k of ['home', 'away']) if (!ovrSide[k] && !Object.keys(tl[k]).length) missing.push(k);
  if (missing.length) return fail('market(s) missing: ' + missing.join(','), { startTime: event.openDate, missing });
  const ids = [...Object.values(mk).filter(Boolean), ...Object.values(tl.home), ...Object.values(tl.away)].map(m => m.marketId);
  const books = await bfCall('listMarketBook', { marketIds: ids, priceProjection: { priceData: ['EX_BEST_OFFERS'] } }, appKey, session);
  const quote = (m, test) => {
    const b = (books || []).find(x => x.marketId === m.marketId); if (!b) return null;
    const out = {};
    for (const r of b.runners || []) {
      const meta = (m.runners || []).find(x => x.selectionId === r.selectionId); const name = (meta && meta.runnerName) || '';
      const back = r.ex?.availableToBack?.[0]?.price, lay = r.ex?.availableToLay?.[0]?.price;
      const k = test(name); if (k) out[k] = { back, lay, spread: (back && lay) ? lay / back - 1 : null };
    }
    return out;
  };
  const overQ = m => { const q = quote(m, n => /^over/i.test(n.trim()) ? 'over' : null); return q && q.over; };
  const lines = {}, lineUsed = {};
  for (const k of ['home', 'away']) {
    if (ovrSide[k]) { lines[k] = null; continue; }
    const q15 = tl[k]['1.5'] ? overQ(tl[k]['1.5']) : null;
    const alt = (q15 && q15.back && q15.back <= 2.2) ? ['2.5', '0.5'] : ['0.5', '2.5'];   // short fav -> 2.5 first, underdog -> 0.5 first
    let pick = null;
    for (const ln of ['1.5', ...alt]) {
      const q = ln === '1.5' ? q15 : (tl[k][ln] ? overQ(tl[k][ln]) : null);
      // user 2026-12-02: 1.5 is always preferred (BB agrees with it) - used whenever quoted both sides, however wide;
      // 0.5 / 2.5 only if 1.5 isn't quoted both sides, and then only when tight.
      if (q && q.back && q.lay && (ln === '1.5' || q.spread <= MS_LINE_SPREAD_MAX)) { pick = { q, ln: parseFloat(ln) }; break; }
    }
    lines[k] = pick ? pick.q : q15;   // none tight -> fall through to the 1.5 error below
    lineUsed[k] = pick ? pick.ln : 1.5;
  }
  if (!ftOnly) lines.fh = overQ(mk.fh);
  for (const [k, q] of Object.entries(lines)) {
    if (ovrSide[k]) continue;  // team line supplied by the caller (bet365 devig) — Betfair's own is not used
    if (!q || !q.back || !q.lay) return fail(`${k} Over 1.5 not quoted both sides`, { startTime: event.openDate });
    if (k === "fh" && q.spread > MS_LINE_SPREAD_MAX) return fail(`${k} Over 1.5 spread too wide (${(q.spread * 100).toFixed(1)}%)`, { startTime: event.openDate });
  }
  // A cell counts when quoted both sides and lay/back-1 <= 10% (<= 20% for long prices, 15+, where a few ticks are a big
  // ratio but little probability). A KEY scoreline that carries real mass (price <= 15) must be tight, else the grid is
  // rejected; a wide long-priced key cell (e.g. 0-0 in a lopsided game) is simply Poisson-filled.
  const gridObs = (m, keyCells, label) => {
    const q = quote(m, n => { const g = /^(\d) - (\d)$/.exec(n.trim()); return g ? g[1] + '-' + g[2] : null; });
    const obs = {}; let worst = 0;
    for (const [k, c] of Object.entries(q || {})) {
      if (!(c.back && c.lay)) continue;
      const mid = (c.back + c.lay) / 2;
      if (c.spread <= (mid <= 15 ? MS_CELL_SPREAD_MAX : 0.20)) obs[k] = mid;
    }
    for (const k of keyCells) {
      if (obs[k]) { if ((q[k].back + q[k].lay) / 2 <= 15) worst = Math.max(worst, q[k].spread); continue; }
      const c = q && q[k]; const px = c ? (c.back || c.lay) : null;
      // 2026-12-02 (user): a key cell quoted both sides but wide is used at its back/lay mid instead of rejecting the grid
      if (c && c.back && c.lay && px <= 15) { obs[k] = (c.back + c.lay) / 2; worst = Math.max(worst, c.spread); continue; }
      if (px && px <= 15) return { error: `${label} ${k} not quoted tightly` };
      if (!px) return { error: `${label} ${k} not quoted` };
    }
    return { obs, worst };
  };
  const full = gridObs(mk.cs, MS_KEY_FULL, 'Correct Score'); if (full.error) return fail(full.error, { startTime: event.openDate });
  const half = ftOnly ? { obs: {}, worst: 0 } : gridObs(mk.hts, MS_KEY_HALF, 'Half Time Score'); if (half.error) return fail(half.error, { startTime: event.openDate });
  const teamIn = k => ovrSide[k] ? { line: ovrSide[k].line, odds: ovrSide[k].odds } : { line: lineUsed[k], odds: lines[k].back };
  const r = MS_MODEL.run({ home: teamIn('home'), away: teamIn('away'), firstHalf: ftOnly ? { line: 1.5, odds: 2.5 } : { line: 1.5, odds: (lines.fh.back + lines.fh.lay) / 2 }, fullScore: full.obs, halfScore: half.obs }, { sheetFaithful: true });
  const side = teamIsHome ? 'home' : 'away';
  let fair = null;
  if (mkt === 'both-halves') fair = r.winBothHalves[side];
  else if (mkt === 'either-half') fair = r.winEitherHalf[side];
  else if (mkt === 'win-over') fair = MS_MODEL.resultAndOver(r.grid, side, parseFloat(line));
  else if (mkt === 'win-btts') fair = MS_MODEL.resultAndBtts(r.grid, side);
  else if (mkt === 'win-to-nil') fair = r.winToNil[side];  // 2026-12-02: team wins and opponent doesn't score, off the model grid
  else {
    // 2026-12-02: more markets read off the same model grids (full-time grid G 0..10, 1st-half grid H 0..5, 2nd half = independent Poissons).
    const opp = side === 'home' ? 'away' : 'home';
    const G = r.grid, H = r.halfGrid;
    const tg = (h, a) => side === 'home' ? h : a, og = (h, a) => side === 'home' ? a : h;
    const sumG = fn => { let p = 0; for (let h = 0; h <= 10; h++) for (let a = 0; a <= 10; a++) if (fn(h, a)) p += G[h][a]; return p; };
    const sumH = fn => { let p = 0; for (let h = 0; h <= 5; h++) for (let a = 0; a <= 5; a++) if (fn(h, a)) p += H[h][a]; return p; };
    const lineN = parseFloat(line);
    const whoOpp = String(params.who || 'team') === 'opp';
    const tgW = whoOpp ? og : tg;
    let p = null;
    if (mkt === 'win-scores') { const set = new Set(String(params.scores || '').split(',').map(x => x.trim())); p = sumG((h, a) => set.has(tg(h, a) + '-' + og(h, a))); }
    else if (mkt === 'win-by') { const n = parseInt(params.n, 10); p = sumG((h, a) => tg(h, a) - og(h, a) === n); }
    else if (mkt === 'team-over') p = sumG((h, a) => tgW(h, a) > lineN);
    else if (mkt === 'team-1h-over') p = sumH((h, a) => tgW(h, a) > lineN);
    else if (mkt === 'btts-1h') p = sumH((h, a) => h > 0 && a > 0);
    else if (mkt === 'fh-over') { if (lineN !== 1.5) return fail('fh-over only supports 1.5'); p = 2 / (lines.fh.back + lines.fh.lay); }   // match 1st-half goals Over 1.5 = Betfair's own market mid
    else if (mkt === 'fh-result') { const f = String(params.res) === 'draw' ? r.firstHalfResult.draw : r.firstHalfResult[side]; p = f ? 1 / f : null; }
    else if (mkt === 'ht-handicap') p = sumH((h, a) => tg(h, a) - og(h, a) >= 2);   // -1 handicap at HT: must lead by 2+
    else if (mkt === 'score-both-halves') {
      const p1 = sumH((h, a) => tg(h, a) > 0);
      const lam2 = side === 'home' ? r.xg.home2H : r.xg.away2H;
      p = p1 * (1 - Math.exp(-lam2));
    } else if (mkt === 'htft') {
      const kind = (x, d) => d > 0 ? (x === 'win') : d < 0 ? (x === 'lose') : (x === 'draw');
      const l2t = side === 'home' ? r.xg.home2H : r.xg.away2H, l2o = side === 'home' ? r.xg.away2H : r.xg.home2H;
      const pz = (k, l) => Math.exp(-l) * Math.pow(l, k) / [1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800][k];
      p = 0;
      for (let h1 = 0; h1 <= 5; h1++) for (let a1 = 0; a1 <= 5; a1++) {
        const d1 = tg(h1, a1) - og(h1, a1); if (!kind(String(params.ht), d1)) continue;
        for (let t2 = 0; t2 <= 10; t2++) for (let o2 = 0; o2 <= 10; o2++) {
          const dF = d1 + t2 - o2; if (!kind(String(params.ft), dF)) continue;
          p += H[h1][a1] * pz(Math.min(t2, 10), l2t) * pz(Math.min(o2, 10), l2o);
        }
      }
    } else return fail('unknown mkt ' + mkt);
    fair = p > 0 ? 1 / p : null;
  }
  if (!fair || !isFinite(fair)) return fail('model returned no fair');
  const worstSpread = Math.max(ovrSide.home ? 0 : lines.home.spread, ovrSide.away ? 0 : lines.away.spread, ftOnly ? 0 : lines.fh.spread, full.worst, half.worst);
  const usedB365 = !!(ovrSide.home || ovrSide.away);
  return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, startTime: event.openDate, eventName: event.name, fair, confidence: (!usedB365 && worstSpread <= 0.04) ? 'green' : 'yellow', teamLineUsed: { home: ovrSide.home ? null : lineUsed.home, away: ovrSide.away ? null : lineUsed.away }, teamLineSource: { home: ovrSide.home ? 'b365' : 'bfex', away: ovrSide.away ? 'b365' : 'bfex' },
    worstSpread, xg: r.xg, lineSpreads: { home: lines.home && lines.home.spread, away: lines.away && lines.away.spread, firstHalf: lines.fh && lines.fh.spread }, cellsUsed: { full: Object.keys(full.obs).length, half: Object.keys(half.obs).length } }) };
}

async function runAction(action, params, appKey, session) {
  if (action === 'match-state') return matchStateAction(params, appKey, session);
  if (action === 'tv-card') {
    const events = await fetchTvCard(String(params.q || 'Celebrity'), appKey, session);
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, count: events.length, events }) };
  }
  if (action === 'market-card') {
    if (!params.name || !(params.q || params.types)) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'name and (types or q) required' }) };
    const hours = Math.max(1, Math.min(72, parseFloat(params.hours) || 48));
    const dbg = params.debug ? [] : null;
    const events = await fetchMarketCard(String(params.q || ''), String(params.name), hours, appKey, session, dbg, params.types ? String(params.types).split(',') : null);
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, count: events.length, events, ...(dbg ? { debug: dbg } : {}) }) };
  }
  if (action === 'darts-card') {
    const hours = Math.max(1, Math.min(72, parseFloat(params.hours) || 24));
    const events = await fetchDartsCard(hours, appKey, session);
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, count: events.length, events }) };
  }
  if (action === 'card') {
    const hours = Math.max(1, Math.min(72, parseFloat(params.hours) || 36));
    const events = await fetchCard(hours, appKey, session, params.extra === "1");
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, count: events.length, events }) };
  }

  if (action === 'team-win') {
    if (!params.team) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'team required' }) };
    const result = await findTeamWin(params.team, appKey, session);
    if (result.error) return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: false, ...result }) };
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, ...result }) };
  }

  if (action === 'player-win') {
    if (!params.team) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'team required' }) };
    const eventTypeId = PLAYER_SPORT_EVENT_TYPE[String(params.sport || 'tennis').toLowerCase()];
    if (!eventTypeId) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'unknown sport' }) };
    const result = await findPlayerWin(params.team, appKey, session, { eventTypeId, score: params.score });
    if (result.error) return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: false, ...result }) };
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, ...result }) };
  }

  if (action === 'darts-market') {
    const { team, market, runner, line } = params;
    if (!team || !market || !runner) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'team, market and runner required' }) };
    const result = await findDartsMarketRunner(team, market, runner, line, appKey, session);
    if (result.error) return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: false, ...result }) };
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, ...result }) };
  }

  const BOOST_ACTIONS = ['win-to-nil', 'draw', 'over25', 'btts', 'correct-score', 'ht-ft', 'win-and-btts', 'half-time', 'goals-line', 'team-goals-line', 'win-and-goals', 'double-chance'];
  if (BOOST_ACTIONS.includes(action)) {
    const { home, away, team, homeScore, awayScore, ht, ft, line, side } = params;
    if (action !== 'double-chance' && (!home || !away)) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'home and away required' }) };

    const event = (action === 'double-chance' && (!home || !away) && team)
      ? await findEventByTeam(team, appKey, session)
      : await findEventByHomeAway(home, away, appKey, session);
    if (!event) return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: false, error: `event not found: ${home || team} v ${away || ''}` }) };

    let marketNameTest, runnerTest;
    if (action === 'win-to-nil') {
      if (!team) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'team required' }) };
      marketNameTest = n => /win to nil/i.test(n) && fuzzyTeamMatch(team, n.replace(/win to nil/i, '').trim());
      runnerTest = n => /^yes$/i.test(n.trim());
    } else if (action === 'draw') {
      marketNameTest = n => n.trim().toLowerCase() === 'match odds';
      runnerTest = n => /draw/i.test(n);
    } else if (action === 'over25') {
      marketNameTest = n => n.trim().toLowerCase() === 'over/under 2.5 goals';
      runnerTest = n => /^over/i.test(n.trim());
    } else if (action === 'btts') {
      marketNameTest = n => /^both teams to score\??$/i.test(n.trim());
      runnerTest = n => /^yes$/i.test(n.trim());
    } else if (action === 'correct-score') {
      if (homeScore == null || awayScore == null) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'homeScore and awayScore required' }) };
      marketNameTest = n => n.trim().toLowerCase() === 'correct score';
      const target = `${homeScore} - ${awayScore}`;
      runnerTest = n => n.trim() === target;
    } else if (action === 'ht-ft') {
      if (!ht || !ft) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'ht and ft required' }) };
      marketNameTest = n => n.trim().toLowerCase() === 'half time/full time';
      runnerTest = n => {
        const sides = splitSlashRunner(n);
        return !!sides && matchesTeamOrDraw(ht, sides[0]) && matchesTeamOrDraw(ft, sides[1]);
      };
    } else if (action === 'goals-line') {
      // "Over 3.5 Goals" / "Under 1.5 Goals" single-match boosts (2026-09-29) — any N.5 line.
      if (!/^\d+\.5$/.test(String(line || '')) || !/^(over|under)$/i.test(String(side || ''))) {
        return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'line (e.g. 3.5) and side (over|under) required' }) };
      }
      // half=1 -> Betfair's "First Half Goals <line>" market instead of the full-match one.
      marketNameTest = String(params.half) === '1'
        ? n => n.trim().toLowerCase() === `first half goals ${line}`
        : n => n.trim().toLowerCase() === `over/under ${line} goals`;
      runnerTest = n => n.trim().toLowerCase().startsWith(String(side).toLowerCase());
    } else if (action === 'team-goals-line') {
      // "<Team> Over/Under 0.5 Goals" — a team-to-score price (2026-09-29, for "All To Score"
      // boosts naming a team without its opponent). Betfair only lists these on some fixtures.
      if (!team) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'team required' }) };
      const tl = /^\d+\.5$/.test(String(line || '')) ? String(line) : '0.5';
      const sd = /^under$/i.test(String(side || '')) ? 'under' : 'over';
      const suffix = `over/under ${tl} goals`;
      marketNameTest = n => {
        const low = n.trim().toLowerCase();
        if (!low.endsWith(suffix)) return false;
        const prefix = n.trim().slice(0, n.trim().length - suffix.length).trim();
        return !!prefix && fuzzyTeamMatch(team, prefix);
      };
      runnerTest = n => n.trim().toLowerCase().startsWith(sd);
    } else if (action === 'half-time') {
      if (!team) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'team required' }) };
      marketNameTest = n => n.trim().toLowerCase() === 'half time';
      runnerTest = n => !/draw/i.test(n) && fuzzyTeamMatch(team, n);
    } else if (action === 'win-and-goals') {
      // "<Team> To Win and 4+ Goals" (Ladbrokes boosts, 2026-11-16): Betfair's "Match Odds and
      // Over/Under <line> Goals" market, runner "<Team>/Over <line> Goals". Betfair lists 2.5 and 3.5.
      if (!team || !/^\d+\.5$/.test(String(line || ''))) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'team and line (e.g. 3.5) required' }) };
      const sd = /^under$/i.test(String(side || '')) ? 'under' : 'over';
      marketNameTest = n => n.trim().toLowerCase() === `match odds and over/under ${line} goals`;
      runnerTest = n => {
        const sides = splitSlashRunner(n);
        return !!sides && fuzzyTeamMatch(team, sides[0]) && sides[1].trim().toLowerCase().startsWith(sd);
      };
    } else if (action === 'double-chance') {
      // "<Team> To Win Or Draw" (2026-11-26): Betfair's "Double Chance" market, runner "<Team> or Draw".
      if (!team) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'team required' }) };
      marketNameTest = n => /^double chance$/i.test(n.trim());
      // Betfair names the runners "Home or Draw" / "Draw or Away" / "Home or Away" (home = first team in the event name).
      const evHome = String(event.name || '').split(' v ')[0];
      const isHome = fuzzyTeamMatch(team, evHome);
      runnerTest = n => isHome ? /^home or draw$/i.test(n.trim()) : /^draw or away$/i.test(n.trim());
    } else if (action === 'win-and-btts') {
      if (!team) return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: 'team required' }) };
      marketNameTest = n => n.trim().toLowerCase() === 'match odds and both teams to score';
      runnerTest = n => {
        const sides = splitSlashRunner(n);
        return !!sides && fuzzyTeamMatch(team, sides[0]) && /^yes$/i.test(sides[1]);
      };
    }

    const result = await findEventMarketRunner(event.id, event.name, marketNameTest, runnerTest, appKey, session);
    if (result.error) return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: false, startTime: event.openDate, ...result }) };
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, startTime: event.openDate, ...result }) };
  }

  return { statusCode: 400, headers: CORS, body: JSON.stringify({ ok: false, error: `unknown action: ${action}` }) };
}

let cachedSession = null;
const SESSION_TTL_MS = 3 * 60 * 60 * 1000;

async function getCachedSessionToken(appKey) {
  if (cachedSession && cachedSession.appKey === appKey && (Date.now() - cachedSession.obtainedAt) < SESSION_TTL_MS) {
    return cachedSession.token;
  }
  const token = await getSessionToken(appKey);
  cachedSession = { token, appKey, obtainedAt: Date.now() };
  return token;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };

  const appKey = process.env.BFEX_APP_KEY;
  if (!appKey) return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: false, error: 'BFEX_APP_KEY not set' }) };

  const params = event.queryStringParameters || {};
  const { action } = params;

  try {
    const session = await getCachedSessionToken(appKey);
    try {
      return await runAction(action, params, appKey, session);
    } catch (err) {
      if (err.message === 'SESSION_EXPIRED') {
        cachedSession = null;
        const freshSession = await getCachedSessionToken(appKey);
        return await runAction(action, params, appKey, freshSession);
      }
      throw err;
    }
  } catch (err) {
    const expired = err.message === 'SESSION_EXPIRED';
    return {
      statusCode: expired ? 200 : 500, headers: CORS,
      body: JSON.stringify({ ok: false, error: err.message, sessionExpired: expired })
    };
  }
};
