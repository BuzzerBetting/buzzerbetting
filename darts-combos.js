// darts-combos.js (2026-12-11, user) — darts "N+ 180s & M+ 100+ checkouts" boosts: Bet365 legs, staff builder check.
//
//   1. Boosts come from Sky / Betfair (userscript) and Paddy Power (server scan).
//   2. Screen (user, 2026-12-11): the boost beats the two bet365 singles multiplied together -> bet-checking channel.
//      The fair is each leg de-vigged off bet365's ladders and multiplied.
//   3. Staff reply with the Bet365 bet builder screenshot. Correlation factor = builder price / (the leg prices
//      on that screenshot multiplied); the last scraped leg price stands in only where the screenshot lacks one.
//   4. Fair = de-vigged fair x factor. 5%+ against it -> Normal +EV.
// Same channel, reply flow and ticks as WhatOddsPaddy (wop-routes.js hands over to this).
//
// 2026-12-13 (user): "X to Win the Match and Throw N+ 180s" goes through the same check. The fair before
// correlation is BookieBashing's independent product (from the darts_bb_fair_scan output); staff type the two
// bet365 singles with the builder screenshot; fair = BB fair x (builder / singles multiplied).

const fs = require('fs');
const path = require('path');
const BB_PRICED = path.join(__dirname, 'oc-scraper', 'data', 'darts_bb_all_priced.json');
const BB_MAX_AGE_MIN = 60;
// 2026-12-14 (user): "X to Win the Match and Have N+ Bull Finishes". Fair before correlation = BFEX win fair
// (from darts_bb_fair_scan) x bet365's bull ladder de-vigged; same builder check supplies the correlation.
const WINBULL = path.join(__dirname, 'oc-scraper', 'data', 'darts_winbull_priced.json');
const isWinBull = type => String(type).startsWith('darts|winbull|');
const WIN_RE = /^(.+?) to win the match and (?:throw|hit) (\d+)\+ 180'?s?$/i;

const POST_MIN_EV = 1.05;      // after correlation
const FACTOR_RANGE = [0.6, 1.2];
const B365_MAX_AGE_MIN = 200;  // far-off matches are re-read every 3h
const WH_CACHE = path.join(__dirname, 'oc-scraper', 'data', 'wh_darts_boosts_cache.json');
const SOURCES = [
  { table: 'sky_darts_props', book: 'Sky Bet', maxAgeMin: 200 },
  // 2026-12-15: Betfred and William Hill word the same bet differently ("Perez 2+ 180's, Perez 1+ 100+ Checkout",
  // "Ostlund 4 Or More 180s & Ostlund 1 Or More 100+ Checkouts"); parseBoost reads both. Betfred's kickoff is a
  // UK-time string, so bet365's kickoff is kept rather than parsing it here.
  { table: 'betfred_props', book: 'Betfred', maxAgeMin: 90, where: "sport = 'darts' AND market = 'Price Boosts'", noStart: true },
  { file: WH_CACHE, book: 'William Hill', maxAgeMin: 30, noStart: true },
  { table: 'bfsb_darts_props', book: 'Betfair Sportsbook', maxAgeMin: 200 },
  { table: 'pp_darts_props', book: 'Paddy Power', maxAgeMin: 30 },
];

const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9+. ]+/g, ' ').replace(/\s+/g, ' ').trim();
const surname = s => norm(s).split(' ').pop() || '';
const eventKey = e => String(e || '').split(/\s+vs?\.?\s+/i).map(surname).filter(Boolean).sort().join('-');
const money = x => Number(x).toFixed(2);

const PLAYER_RE = /^(.+?) to (?:throw|hit) (\d+)\+ 180'?s? (?:&|and) (?:have |hit )?(\d+)\+ 100\+ checkouts?(?: in the match)?$/i;
const MATCH_RE = /^(\d+)\+ 180'?s? (?:&|and) (\d+)\+ 100\+ checkouts?(?: in the match)?$/i;
const NN = '(\\d+)(?:\\+| or more)';
const PLAYER_ALT = new RegExp(`^(.+?) ${NN} 180'?s?\\s*(?:,|&|and)\\s*(.+?) ${NN} 100\\+ checkouts?(?: in the match)?$`, 'i');
const MATCH_ALT = new RegExp(`^${NN} 180'?s?\\s*(?:,|&|and)\\s*${NN} 100\\+ checkouts?(?: in the match)?$`, 'i');
function parseBoost(selection) {
  const s = String(selection || '').replace(/\s+/g, ' ').trim();
  let m = PLAYER_RE.exec(s);
  if (m) return { player: m[1].trim(), n: +m[2], m: +m[3] };
  m = MATCH_RE.exec(s) || MATCH_ALT.exec(s);
  if (m) return { player: null, n: +m[1], m: +m[2] };
  m = PLAYER_ALT.exec(s);
  // both legs must be the same player, never one player's 180s with another's checkouts
  return m && surname(m[1]) === surname(m[3]) ? { player: m[1].trim(), n: +m[2], m: +m[4] } : null;
}

// ---- bet365 legs ----
// Over/Under pair -> proportional de-vig.
function leg180(rows, player, n) {
  const line = n - 0.5, sides = {};
  for (const r of rows) {
    if (player) {
      if (!/^(alternative )?player 180s$/i.test(r.market) || surname(r.player) !== surname(player)) continue;
      const x = /^(o|over|u|under)\s*([\d.]+)$/i.exec(String(r.selection).trim());
      if (x && Number(x[2]) === line) sides[x[1][0].toLowerCase()] = r.odds;
    } else {
      if (!/^(alternative )?total 180s$/i.test(r.market) || Number(r.player) !== line) continue;
      sides[String(r.selection).trim()[0].toLowerCase()] = r.odds;
    }
  }
  if (!(sides.o > 1 && sides.u > 1)) return null;
  return { p: (1 / sides.o) / (1 / sides.o + 1 / sides.u), odds: sides.o };
}
// "0" / "1+" / "N+" ladder -> power de-vig fitted on the 0 / 1+ pair (same method as oc/darts_props.py).
function legCheckouts(rows, player, m, playerMarket = /^player total 100\+ checkouts$/i, matchMarket = /^total 100\+ checkouts in match$/i) {
  const ladder = {};
  for (const r of rows) {
    if (player) {
      if (!playerMarket.test(r.market) || surname(r.player) !== surname(player)) continue;
    } else if (!matchMarket.test(r.market)) continue;
    ladder[String(r.selection).replace(/\s+/g, '')] = r.odds;
  }
  const o0 = ladder['0'], o1 = ladder['1+'], on = ladder[`${m}+`];
  if (!(o0 > 1 && o1 > 1 && on > 1)) return null;
  let lo = 0.5, hi = 3;
  for (let i = 0; i < 60; i++) {
    const k = (lo + hi) / 2;
    if ((1 / o0) ** k + (1 / o1) ** k > 1) lo = k; else hi = k;
  }
  return { p: (1 / on) ** lo, odds: on };
}

// "11 Dec 21:00" (UK time, as bet365 shows it) -> ms
function ukTime(text, now) {
  const x = /(\d{1,2}) ([A-Za-z]{3}) (\d{1,2}):(\d{2})/.exec(text || '');
  if (!x) return null;
  const month = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(x[2].toLowerCase());
  let year = new Date(now).getUTCFullYear();
  if (Date.UTC(year, month, +x[1]) < now - 30 * 86400000) year++;
  const guess = Date.UTC(year, month, +x[1], +x[3], +x[4]);
  const ukHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' }).format(guess));
  return guess - ((ukHour - +x[3] + 24) % 24) * 3600000;
}

// The odds staff typed with the screenshot: decimals, fractions or "evs", in any order.
function typedOdds(text) {
  const out = [];
  for (const m of String(text || '').replace(/<[^>]*>/g, ' ').matchAll(/(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+(?:\.\d+)?))?|\bev(?:en)?s\b/gi)) {
    const v = m[1] === undefined ? 2 : m[2] ? +m[1] / +m[2] + 1 : +m[1];
    if (v > 1) out.push(v);
  }
  return out;
}

function create(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS darts_combos (
    key TEXT PRIMARY KEY, type TEXT, event TEXT, player TEXT, n INTEGER, m INTEGER, kickoff INTEGER,
    alert_msg_id TEXT, alerted_at TEXT, factor REAL, b365_builder REAL, verdict TEXT, verdict_note TEXT, verdict_at TEXT,
    image_url TEXT, posted_by TEXT, parsed TEXT
  )`);

  const fresh = (table, minutes, where) => {
    try { return db.prepare(`SELECT * FROM ${table} WHERE julianday(scraped_at) > julianday('now', ?)${where ? ` AND ${where}` : ''}`).all(`-${minutes} minutes`); }
    catch (_) { return []; }
  };
  const freshFile = (file, minutes) => {
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Date.now() / 1000 - d.at < minutes * 60 ? (d.rows || []).map(r => ({ ...r, sport: 'darts' })) : [];
    } catch (_) { return []; }
  };

  // "Win the match + N+ 180s" rows the BB scan has priced; bet365 is read off the staff screenshot.
  function winCandidates(now) {
    let data;
    try { data = JSON.parse(fs.readFileSync(BB_PRICED, 'utf8')); } catch (_) { return []; }
    if (!(now / 1000 - data.updated < BB_MAX_AGE_MIN * 60)) return [];
    const out = new Map();
    for (const r of data.rows || []) {
      const x = WIN_RE.exec(String(r.sel || '').replace(/\s+/g, ' ').trim());
      if (!x || !(r.fair > 1) || !(r.odds > 1)) continue;
      const player = x[1].trim(), n = +x[2];
      const type = `darts|win|${eventKey(r.match)}|${surname(player)}`, key = `${type}|${n}`;
      let c = out.get(key);
      if (!c) {
        const day = new Date(`${r.d}T12:00:00Z`);
        const when = `${day.getUTCDate()} ${day.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' }).slice(0, 3)} ${r.t}`;
        c = { kind: 'win', key, type, player, n, m: null, event: r.match, selection: r.sel, indep: r.fair, books: [], kickoff: ukTime(when, now) };
        out.set(key, c);
      }
      c.books.push({ book: r.bk, odds: r.odds, url: r.url || null });
    }
    for (const c of out.values()) {
      c.books.sort((a, b) => b.odds - a.odds);
      c.best = c.books[0].odds;
    }
    return [...out.values()].filter(c => c.kickoff > now);
  }

  // "Win the match + N+ bull finishes": BFEX win fair from the scan, bull leg off bet365.
  function winBullCandidates(now, b365) {
    let data;
    try { data = JSON.parse(fs.readFileSync(WINBULL, 'utf8')); } catch (_) { return []; }
    if (!(now / 1000 - data.updated < BB_MAX_AGE_MIN * 60)) return [];
    const out = new Map();
    for (const r of data.rows || []) {
      const ek = eventKey(r.event), rows = b365.get(ek);
      if (!rows || !(r.winFair > 1) || !(r.odds > 1)) continue;
      const type = `darts|winbull|${ek}|${surname(r.player)}`, key = `${type}|${r.n}`;
      let c = out.get(key);
      if (!c) {
        const bull = legCheckouts(rows, r.player, r.n, /^player total bull finishes in match$/i, /^total bull finishes in match$/i);
        if (!bull) continue;
        c = { kind: 'winbull', key, type, player: r.player, n: r.n, m: null, event: r.event.replace(/\s+vs\s+/i, ' v '),
          selection: r.sel, winFair: r.winFair, oBull: bull.odds, indep: r.winFair / bull.p, books: [],
          kickoff: Date.parse(r.start) || ukTime(rows[0].kickoff, now) };
        out.set(key, c);
      }
      c.books.push({ book: r.bk, odds: r.odds, url: r.url || null });
    }
    for (const c of out.values()) {
      c.books.sort((a, b) => b.odds - a.odds);
      c.best = c.books[0].odds;
    }
    return [...out.values()].filter(c => c.kickoff > now);
  }

  // King of the Oche (win + most 180s + highest checkout, 2026-12-14, user): fair = BookieBashing's correlated
  // model run on the BFEX win
  // fair; passes when bet365's own price for the same bet is shorter than it.
  function kingCandidates(now) {
    let data;
    try { data = JSON.parse(fs.readFileSync(BB_PRICED, 'utf8')); } catch (_) { return []; }
    if (!(now / 1000 - data.updated < BB_MAX_AGE_MIN * 60)) return [];
    const out = new Map();
    for (const r of data.rows || []) {
      if (r.bbKind !== 'win&most180s&highest' || !r.player || !(r.fair > 1) || !(r.odds > 1)) continue;
      const type = `darts|king|${eventKey(r.match)}|${surname(r.player)}`;
      let c = out.get(type);
      if (!c) {
        const day = new Date(`${r.d}T12:00:00Z`);
        const when = `${day.getUTCDate()} ${day.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' }).slice(0, 3)} ${r.t}`;
        c = { kind: 'king', key: type, type, player: r.player, n: null, m: null, event: r.match, selection: r.sel, indep: r.fair, winFair: r.winFair, fairBb: r.fairBb, books: [], kickoff: ukTime(when, now) };
        out.set(type, c);
      }
      c.books.push({ book: r.bk, odds: r.odds, url: r.url || null });
    }
    for (const c of out.values()) {
      c.books.sort((a, b) => b.odds - a.odds);
      c.best = c.books[0].odds;
    }
    return [...out.values()].filter(c => c.kickoff > now);
  }

  // Every listed combo boost that Bet365 has both legs for.
  function candidates(now = Date.now()) {
    const b365 = new Map();
    for (const r of fresh('bet365_props', B365_MAX_AGE_MIN)) {
      if (r.sport !== 'darts') continue;
      const k = eventKey(r.event);
      if (!b365.has(k)) b365.set(k, []);
      b365.get(k).push(r);
    }
    const out = new Map();
    for (const src of SOURCES) {
      for (const r of (src.file ? freshFile(src.file, src.maxAgeMin) : fresh(src.table, src.maxAgeMin, src.where))) {
        const p = parseBoost(r.selection);
        if (!p) continue;
        const ek = eventKey(r.event), rows = b365.get(ek);
        if (!rows) continue;
        const type = `darts|${ek}|${p.player ? surname(p.player) : 'match'}`, key = `${type}|${p.n}|${p.m}`;
        let c = out.get(key);
        if (!c) {
          const a = leg180(rows, p.player, p.n), b = legCheckouts(rows, p.player, p.m);
          if (!a || !b) continue;
          c = { key, type, ...p, event: r.event.replace(/\s+vs\s+/i, ' v '), selection: r.selection,
            o180: a.odds, oCk: b.odds, indep: 1 / (a.p * b.p), books: [], kickoff: ukTime(rows[0].kickoff, now) };
          out.set(key, c);
        }
        const start = src.noStart ? 0 : Date.parse(r.kickoff);
        if (start) c.kickoff = start;
        c.books.push({ book: src.book, odds: r.odds, url: r.url });
      }
    }
    for (const c of out.values()) {
      c.books.sort((a, b) => b.odds - a.odds);
      c.best = c.books[0].odds;
    }
    return [...out.values()].filter(c => c.kickoff > now).concat(winCandidates(now), winBullCandidates(now, b365), kingCandidates(now));
  }

  const legText = c => c.kind === 'king' ? `${c.player} King of the Oche (win, most 180s and highest checkout)` : c.kind === 'winbull' ? `${c.player} to win the match + ${c.player} ${c.n}+ bull finishes` : c.kind === 'win' ? `${c.player} to win the match + ${c.player} over ${c.n - 0.5} 180s` : c.player
    ? `${c.player} over ${c.n - 0.5} 180s + ${c.player} ${c.m}+ 100+ checkouts`
    : `Match over ${c.n - 0.5} 180s + ${c.m}+ 100+ checkouts in the match`;
  // The longest builder price that still leaves 5% at the best book price.
  const maxBuilder = c => Math.floor((c.best / POST_MIN_EV / c.indep) * c.o180 * c.oCk * 100) / 100;

  function alertText(c) {
    const when = new Date(c.kickoff).toLocaleString('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', minute: '2-digit' });
    if (c.kind === 'king') return [
      `**bet365 check needed (darts)** · ${c.event} · ${when}`,
      `**${legText(c)}**`,
      c.books.map(b => `${b.book} **${money(b.odds)}**`).join(' · '),
      `Fair **${money(c.indep)}** (BookieBashing's model on the BFEX win fair ${money(c.winFair)})${c.fairBb > 1 ? `; their page shows ${money(c.fairBb)}` : ''}. bet365 needs to be shorter than ${money(c.indep)}.`,
      'Reply with the bet365 screenshot showing that price.',
    ].join('\n');
    return [
      `**bet365 check needed (darts)** · ${c.event} · ${when}`,
      `Bet Builder: **${legText(c)}**`,
      c.books.map(b => `${b.book} **${money(b.odds)}**`).join(' · '),
      c.kind === 'winbull' ? `BFEX win fair ${money(c.winFair)} x bet365 ${c.n}+ bulls ${money(c.oBull)} = ${money(c.winFair * c.oBull)}. Fair with no correlation ${money(c.indep)} (bull de-vigged). Correlation factor needs to be ${(c.best / POST_MIN_EV / c.indep).toFixed(2)} or lower.`
        : c.kind === 'win' ? `Fair with no correlation ${money(c.indep)} (BookieBashing).` : `bet365 singles ${money(c.o180)} x ${money(c.oCk)} = ${money(c.o180 * c.oCk)}. Fair with no correlation ${money(c.indep)}. Builder needs to be ${money(maxBuilder(c))} or shorter.`,
      "Reply with the bet365 bet builder screenshot, and type each leg's odds in the same message.",
    ].join('\n');
  }

  // One check per match for each type (a player's combo, or the match-total combo): the lowest qualifying lines.
  function pending() {
    const checked = new Set(db.prepare('SELECT type FROM darts_combos WHERE alert_msg_id IS NOT NULL').all().map(r => r.type));
    const pick = new Map();
    for (const c of candidates()) {
      const floor = c.kind === 'king' ? c.indep * POST_MIN_EV : c.kind === 'winbull' ? c.winFair * c.oBull : c.kind === 'win' ? c.indep : c.o180 * c.oCk;
      if (c.best <= floor || checked.has(c.type) || c.kickoff < Date.now() + 5 * 60000) continue;
      const cur = pick.get(c.type);
      if (!cur || c.n + c.m < cur.n + cur.m) pick.set(c.type, c);
    }
    return [...pick.values()].map(c => {
      db.prepare(`INSERT INTO darts_combos (key, type, event, player, n, m, kickoff) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET kickoff = excluded.kickoff`).run(c.key, c.type, c.event, c.player, c.n, c.m, c.kickoff);
      return { key: c.key, text: alertText(c) };
    });
  }

  const posted = (key, messageId) =>
    db.prepare(`UPDATE darts_combos SET alert_msg_id = ?, alerted_at = datetime('now') WHERE key = ?`).run(messageId, key);
  const byAlert = messageId => db.prepare('SELECT * FROM darts_combos WHERE alert_msg_id = ?').get(messageId);

  const winPrompt = row => `You are reading a screenshot of a bet365 darts bet builder for ${row.event}.
Respond with ONLY a JSON object, no prose, no markdown fences:
{"oddsDecimal": number|null, "oddsFractional": string|null,
 "legs": [{"stat": "win"|"180s"|"other", "player": string|null, "min": integer|null, "text": string, "oddsDecimal": number|null, "oddsFractional": string|null}]}
Rules:
- One entry per selection, "text" being the wording as shown.
- "win" is a player to win the match. "180s" is a count of 180s. Anything else is "other", including set or leg betting and handicaps.
- "min" is the smallest count that wins a 180s leg: "Over 4.5" = 5, "5+" = 5. null for a "win" leg.
- "player" is the player's name, or null for a total across the whole match.
- The top-level odds are the combined bet builder price. Each leg's odds are that selection's own price, only if it is shown for that selection; never work one out from the combined price.
- null for any price you cannot see. Never guess.`;

  const winBullPrompt = row => winPrompt(row)
    .replace('"win"|"180s"|"other"', '"win"|"bulls"|"other"')
    .replace('"180s" is a count of 180s.', '"bulls" is a count of bull finishes (checkouts finished on the bull).')
    .replace('wins a 180s leg: "Over 4.5" = 5, "5+" = 5.', 'wins a bull finishes leg: "Over 0.5" = 1, "1+" = 1.');

  const kingPrompt = row => `You are reading a bet365 screenshot for the darts match ${row.event}.
We want bet365's price for ${row.player} to do all three: win the match, hit the most 180s and hit the highest checkout (also called "King of the Oche"). It may be one market or a three-leg bet builder.
Respond with ONLY a JSON object, no prose, no markdown fences:
{"isThatBet": boolean, "oddsDecimal": number|null, "oddsFractional": string|null}
"isThatBet" is true only if the price shown is for exactly that bet and that player. null for a price you cannot see. Never guess.`;

  const prompt = row => row.type.startsWith('darts|king|') ? kingPrompt(row) : isWinBull(row.type) ? winBullPrompt(row) : row.type.startsWith('darts|win|') ? winPrompt(row) : `You are reading a screenshot of a bet365 darts bet builder for ${row.event}.
Respond with ONLY a JSON object, no prose, no markdown fences:
{"oddsDecimal": number|null, "oddsFractional": string|null,
 "legs": [{"stat": "180s"|"checkouts"|"other", "player": string|null, "min": integer|null, "text": string, "oddsDecimal": number|null, "oddsFractional": string|null}]}
Rules:
- One entry per selection, "text" being the wording as shown.
- "180s" is a count of 180s. "checkouts" is a count of 100+ checkouts. Anything else is "other", including 1st set legs.
- "min" is the smallest count that wins the leg: "Over 5.5" = 6, "2+" = 2.
- "player" is the player's name, or null for a total across the whole match.
- The top-level odds are the combined bet builder price. Each leg's odds are that selection's own price, only if it is shown for that selection; never work one out from the combined price.
- null for any price you cannot see. Never guess.`;

  function parseOdds(p) {
    if (Number(p.oddsDecimal) > 1) return Number(p.oddsDecimal);
    const m = String(p.oddsFractional || '').match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
    return m && +m[2] ? +(m[1] / m[2] + 1).toFixed(3) : null;
  }

  // { verdict: 'passed'|'failed'|'unreadable', note, odds, factor }
  function judge(row, parsed, text) {
    const c = candidates().find(x => x.key === row.key);
    if (!c) return { verdict: 'failed', note: 'No longer available: the boost has gone, the match has started, or bet365 has not been read lately.' };
    if (c.kind === 'king') {
      if (!parsed.isThatBet) return { verdict: 'unreadable', note: `I need bet365's price for ${legText(c)}. Send a new screenshot.` };
      const typedPrice = typedOdds(text);
      const price = typedPrice.length === 1 ? typedPrice[0] : parseOdds(parsed);
      if (!price) return { verdict: 'unreadable', note: "I can't see the price. Send a new screenshot." };
      const sums = `bet365 ${money(price)}, fair ${money(c.indep)}`;
      return price < c.indep && c.best / c.indep >= POST_MIN_EV
        ? { verdict: 'passed', odds: price, factor: 1, note: `${sums}: +${((c.best / c.indep - 1) * 100).toFixed(1)}% at ${money(c.best)}. Added to Normal +EV.` }
        : { verdict: 'failed', odds: price, factor: 1, note: `${sums}: not posted (bet365 must be shorter than the fair, with 5%+ at ${money(c.best)}).` };
    }
    const who = l => (row.player ? l.player && surname(l.player) === surname(row.player) : !l.player);
    const legs = parsed.legs || [];
    const bulls = c.kind === 'winbull';
    const win = bulls || c.kind === 'win';
    const l180 = legs.find(l => l.stat === (bulls ? 'bulls' : '180s') && l.min === row.n && who(l));
    const lCk = win ? legs.find(l => l.stat === 'win' && who(l)) : legs.find(l => l.stat === 'checkouts' && l.min === row.m && who(l));
    if (legs.length !== 2 || !l180 || !lCk) return { verdict: 'unreadable', note: `The selections don't match. I need: ${legText(c)}. Send a new screenshot.` };
    const odds = parseOdds(parsed);
    if (!odds) return { verdict: 'unreadable', note: "I can't see the bet builder price. Send a new screenshot." };
    // typed odds first (only their product matters), then the screenshot's, then the last scrape
    const typed = typedOdds(text);
    const [o180, oCk] = typed.length === 2 ? typed : [parseOdds(l180) || (bulls ? c.oBull : c.o180), parseOdds(lCk) || c.oCk];
    if (!(o180 > 1 && oCk > 1)) return { verdict: 'unreadable', note: "I need both single odds. Send the screenshot again and type each leg's odds in the same message." };
    const factor = odds / (o180 * oCk);
    if (factor < FACTOR_RANGE[0] || factor > FACTOR_RANGE[1]) {
      return { verdict: 'unreadable', odds, note: `bet365 ${money(odds)} doesn't fit singles of ${money(o180)} and ${money(oCk)}. Check the price and send it again.` };
    }
    const fair = c.indep * factor, ev = (c.best / fair - 1) * 100;
    const sums = `bet365 legs ${money(o180)} x ${money(oCk)} = ${money(o180 * oCk)}, builder ${money(odds)}, correlation ${factor.toFixed(2)}, fair ${money(fair)}`;
    return c.best / fair >= POST_MIN_EV
      ? { verdict: 'passed', odds, factor, note: `${sums}: +${ev.toFixed(1)}% at ${money(c.best)}. Added to Normal +EV.` }
      : { verdict: 'failed', odds, factor, note: `${sums}: only ${ev.toFixed(1)}% at ${money(c.best)}.` };
  }

  async function screenshot(row, { client, model, imageUrl, postedBy, text }) {
    const img = await fetch(imageUrl);
    if (!img.ok) throw new Error(`image download failed (HTTP ${img.status})`);
    const data = Buffer.from(await img.arrayBuffer()).toString('base64');
    const type = img.headers.get('content-type') || '';
    const media_type = /jpe?g/i.test(type) ? 'image/jpeg' : /webp/i.test(type) ? 'image/webp' : 'image/png';
    const msg = await client.messages.create({
      model, max_tokens: 1024, output_config: { effort: 'low' },
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type, data } }, { type: 'text', text: prompt(row) }] }],
    });
    const reply = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    const parsed = JSON.parse((reply.match(/\{[\s\S]*\}/) || ['{}'])[0]);
    const out = judge(row, parsed, text);
    if (out.verdict !== 'unreadable') {
      db.prepare(`UPDATE darts_combos SET factor = ?, b365_builder = ?, verdict = ?, verdict_note = ?, verdict_at = datetime('now'),
        image_url = ?, posted_by = ?, parsed = ? WHERE key = ?`)
        .run(out.factor || null, out.odds || null, out.verdict, out.note, imageUrl, postedBy || null, JSON.stringify(parsed), row.key);
    }
    return out;
  }

  // Normal +EV rows: passed checks, re-priced off current bet365 legs and current book prices.
  function liveBets() {
    const done = new Map(db.prepare(`SELECT key, factor, b365_builder FROM darts_combos WHERE verdict = 'passed'`).all().map(r => [r.key, r]));
    if (!done.size) return [];
    const out = [];
    for (const c of candidates()) {
      const chk = done.get(c.key);
      if (!chk) continue;
      const fair = c.indep * chk.factor, ko = new Date(c.kickoff);
      for (const b of c.books) {
        if (b.odds / fair < POST_MIN_EV) continue;
        out.push({
          t: ko.toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' }),
          d: ko.toLocaleDateString('en-CA', { timeZone: 'Europe/London' }),
          match: c.event, mkt: 'Darts Bet Builder', sel: c.selection, bk: b.book, odds: b.odds, fair: +fair.toFixed(2),
          ev: +((b.odds / fair - 1) * 100).toFixed(2), conf: 'green', url: b.url || null,
          ...(c.kind === 'win' || c.kind === 'king' ? { source: 'wop', bbFair: c.indep, b365Odds: chk.b365_builder } : { source: 'b365' }),
        });
      }
    }
    return out;
  }

  return { candidates, pending, posted, byAlert, judge, screenshot, liveBets };
}

module.exports = { create, typedOdds, parseBoost, leg180, legCheckouts, eventKey, ukTime };
