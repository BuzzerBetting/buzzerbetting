// wop-routes.js (2026-12-10) — Paddy Power #WhatOddsPaddy combos: 5% test, staff bet365 check, Normal +EV.
//
//   1. oc-scraper/scripts/wop_scan.py posts every combo with its Pinnacle and BookieBashing fairs to /wop/ingest.
//   2. 5%+ EV against BOTH -> /wop/pending, which the Discord corners bot posts to the staff channel.
//   3. Staff reply with the bet365 bet builder screenshot, typing each selection's own odds in the message.
//      bet365 factor = builder price / (those odds multiplied).
//   4. (user, 2026-12-11) 5%+ against BOTH Pinnacle's multiplied fair x that factor AND BB's own fair (which already
//      carries BB's factor) -> the bet shows in Normal +EV (liveBets).
// Mounted on the ledger router (x-ledger-key). Every bet365 price staff send is kept (wop_checks).
const db = require('./ledger-db');
const dartsCombos = require('./darts-combos');
const darts = dartsCombos.create(db);   // darts combo boosts share the channel and reply flow
const { typedOdds } = dartsCombos;

const MIN_EV = 1.05;            // PP odds >= 1.05 x each fair
const FACTOR_RANGE = [0.5, 1.6]; // outside this a typed price is wrong or missing
const LISTED_MAX_MS = 25 * 60 * 1000; // a combo not seen by the scan for this long is gone from Paddy Power

db.exec(`
CREATE TABLE IF NOT EXISTS wop_bets (
  key TEXT PRIMARY KEY, home TEXT, away TEXT, kickoff TEXT, competition TEXT, url TEXT, selection TEXT,
  legs TEXT, pp_odds REAL, pin_fair REAL, bb_fair REAL, pin_legs TEXT, bb_legs TEXT,
  qualifies INTEGER NOT NULL DEFAULT 0, reason TEXT,
  alert_msg_id TEXT, alerted_at TEXT, b365_odds REAL, verdict TEXT, verdict_note TEXT, verdict_at TEXT,
  listed_at INTEGER, first_seen TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_wop_alert ON wop_bets(alert_msg_id);
CREATE TABLE IF NOT EXISTS wop_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, image_url TEXT, posted_by TEXT, parsed TEXT,
  b365_odds REAL, pp_odds REAL, pin_fair REAL, bb_fair REAL, verdict TEXT, note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);

try { db.exec('ALTER TABLE wop_bets ADD COLUMN dropped INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec('ALTER TABLE wop_bets ADD COLUMN b365_factor REAL'); } catch (_) {}
try { db.exec('ALTER TABLE wop_bets ADD COLUMN repost INTEGER NOT NULL DEFAULT 0'); } catch (_) {} // send it even if its type was already checked

const BACK_ON_EV = 1.06;        // a dropped bet needs a bit more than 5% again, so it doesn't flip every scan
const money = x => Number(x).toFixed(2);

function failReason(pp, pin, bb, bbError) {
  if (!pin) return 'Pinnacle has no line for a leg';
  if (!bb) return bbError || 'bookiebashing has no price';
  if (pp < pin * MIN_EV) return `under 5% vs Pinnacle (${money(pin)})`;
  if (pp < bb * MIN_EV) return `under 5% vs bookiebashing (${money(bb)})`;
  return null;
}

const stillLive = r => Date.parse(r.kickoff) > Date.now() && Date.now() - r.listed_at < LISTED_MAX_MS;

function legText(leg, home, away) {
  const who = leg.side === 'home' ? home : leg.side === 'away' ? away : 'Match';
  return `${who} ${leg.n}+ ${leg.stat}`;
}

// One bet365 check per game for each type of bet (2026-12-10, user): "Ipswich 1+ goals & 5+ corners" and "2+ & 6+"
// are the same type, so only one goes to staff; adding Newcastle cards makes a different type.
const family = r => `${r.home}|${r.away}|${r.kickoff}|` + JSON.parse(r.legs).map(l => `${l.stat} ${l.side}`).sort().join(',');
const size = r => JSON.parse(r.legs).reduce((a, l) => a + l.n, 0);

// The qualifying rows to post: none from a type already posted; otherwise the lowest lines (best value if tied).
function toAlert(qualifying, alreadyPosted) {
  const done = new Set(alreadyPosted.map(family)), pick = new Map();
  const ev = r => r.pp_odds / Math.max(r.pin_fair, r.bb_fair);
  for (const r of qualifying) {
    const f = family(r), cur = pick.get(f);
    if (!done.has(f) && (!cur || size(r) < size(cur) || (size(r) === size(cur) && ev(r) > ev(cur)))) pick.set(f, r);
  }
  return [...pick.values()];
}

// Posted alerts whose value has gone, or come back, since the channel was last told (2026-12-11, user).
function moved(r) {
  if (r.verdict === 'failed' && !r.dropped) return null;                 // already turned down on the bet365 price
  if (!stillLive(r) || !r.pin_fair || !r.bb_fair) return null;           // started, unlisted or unpriced: say nothing
  const factor = r.verdict === 'passed' ? r.b365_factor : 1;           // unchecked: the screen's own test
  if (!factor) return null;
  const prices = `Paddy Power ${money(r.pp_odds)}, Pinnacle ${money(r.pin_fair * factor)}, BB ${money(r.bb_fair)}`;
  const why = failReason(r.pp_odds, r.pin_fair * factor, r.bb_fair);
  if (!r.dropped) {
    if (!why) return null;
    return { dropped: 1, text: `⛔ **No longer value, don't take it** · ${r.selection}\n${prices}: ${why}.` };
  }
  if (r.verdict === 'failed' || why || r.pp_odds < Math.max(r.pin_fair * factor, r.bb_fair) * BACK_ON_EV) return null;
  return { dropped: 0, text: `🔁 **Value again** · ${r.selection}\n${prices}.` };
}

// ---- screenshot ----
const PROMPT = (home, away) => `You are reading a screenshot of a bet365 football bet builder for ${home} (home) v ${away} (away).
Respond with ONLY a JSON object, no prose, no markdown fences:
{"bookmaker": string|null, "match": string|null, "oddsDecimal": number|null, "oddsFractional": string|null,
 "legs": [{"stat": "goals"|"corners"|"cards"|"other", "team": "home"|"away"|"match"|"each", "min": integer|null, "text": string}]}
Rules:
- One entry per selection, "text" being the wording as shown.
- "min" is the smallest count that wins the leg: "Over 0.5" = 1, "Over 4.5" = 5, "5 or more" = 5, "5+" = 5, and "Over 5" in an Over/Exactly/Under market = 6.
- "team" is "match" for a total across both teams, "each" for a leg that needs both teams to reach it.
- "Both Teams To Score: Yes" is stat "goals", team "each", min 1.
- Use stat "other" for anything else, including any 1st or 2nd half leg, "most corners", booking points, handicaps, players and results.
- "oddsDecimal" is the combined bet builder price. null if you cannot see one. Never guess.`;

function legKeys(legs, fromScreenshot) {
  const out = [];
  for (const l of legs || []) {
    const side = fromScreenshot ? l.team : l.side, n = fromScreenshot ? l.min : l.n;
    if (fromScreenshot && l.stat === 'other') { out.push(`other: ${l.text}`); continue; }
    for (const s of side === 'each' ? ['home', 'away'] : [side]) out.push(`${l.stat}|${s}|${n}`);
  }
  return out.sort();
}

function describeKey(k, home, away) {
  if (k.startsWith('other: ')) return k.slice(7);
  const [stat, side, n] = k.split('|');
  return legText({ stat, side, n }, home, away);
}

function parseOdds(p) {
  if (Number(p.oddsDecimal) > 1) return Number(p.oddsDecimal);
  const m = String(p.oddsFractional || '').match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
  return m && +m[2] ? +(m[1] / m[2] + 1).toFixed(3) : null;
}

const ASK_ODDS = "Send the screenshot again with each selection's own odds typed in the same message, e.g. 2.10 1.53 1.38.";

// Pure decision, so it can be tested without a screenshot: { verdict: 'passed'|'failed'|'unreadable', note, odds, factor }
function judge(row, parsed, text) {
  const want = legKeys(JSON.parse(row.legs), false), got = legKeys(parsed.legs, true);
  const missing = want.filter(k => !got.includes(k)), extra = got.filter(k => !want.includes(k));
  if (missing.length || extra.length || want.length !== got.length) {
    const say = ks => ks.map(k => describeKey(k, row.home, row.away)).join(', ');
    return { verdict: 'unreadable', odds: parseOdds(parsed), note: `The selections don't match.${missing.length ? ` Missing: ${say(missing)}.` : ''}${extra.length ? ` On the slip instead: ${say(extra)}.` : ''} Send a new screenshot.` };
  }
  const odds = parseOdds(parsed);
  if (!odds) return { verdict: 'unreadable', odds: null, note: "I can't see the bet builder price. Send a new screenshot." };
  if (Date.parse(row.kickoff) <= Date.now()) return { verdict: 'failed', odds, note: 'The match has kicked off.' };
  if (Date.now() - row.listed_at >= LISTED_MAX_MS) return { verdict: 'failed', odds, note: 'Paddy Power is no longer showing this bet.' };
  const singles = typedOdds(text), n = (parsed.legs || []).length;
  if (singles.length !== n) {
    return { verdict: 'unreadable', odds, note: `${singles.length ? `I got ${singles.length} odds for ${n} selections.` : "I need each selection's odds."} ${ASK_ODDS}` };
  }
  const product = singles.reduce((a, b) => a * b, 1), factor = odds / product;
  const shown = singles.map(money).join(' x ');
  if (factor < FACTOR_RANGE[0] || factor > FACTOR_RANGE[1]) {
    return { verdict: 'unreadable', odds, note: `Builder ${money(odds)} doesn't fit ${shown} = ${money(product)}. Check the odds and send it again.` };
  }
  const pin = row.pin_fair * factor;
  const sums = `bet365 ${shown} = ${money(product)}, builder ${money(odds)}, factor ${factor.toFixed(2)}. Fair: Pinnacle ${money(pin)}, BB ${money(row.bb_fair)}`;
  const why = failReason(row.pp_odds, pin, row.bb_fair);
  if (why) return { verdict: 'failed', odds, factor, note: `${sums}. Paddy Power ${money(row.pp_odds)} is ${why}.` };
  const ev = (row.pp_odds / Math.max(pin, row.bb_fair) - 1) * 100;
  return { verdict: 'passed', odds, factor, note: `${sums}. +${ev.toFixed(1)}% at Paddy Power ${money(row.pp_odds)}, added to Normal +EV.` };
}

async function readScreenshot(client, model, imageUrl, row) {
  const img = await fetch(imageUrl);
  if (!img.ok) throw new Error(`image download failed (HTTP ${img.status})`);
  const data = Buffer.from(await img.arrayBuffer()).toString('base64');
  const type = img.headers.get('content-type') || '';
  const media_type = /jpe?g/i.test(type) ? 'image/jpeg' : /webp/i.test(type) ? 'image/webp' : 'image/png';
  const msg = await client.messages.create({
    model, max_tokens: 1024, output_config: { effort: 'low' },
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type, data } }, { type: 'text', text: PROMPT(row.home, row.away) }] }],
  });
  const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  return JSON.parse((text.match(/\{[\s\S]*\}/) || ['{}'])[0]);
}

// ---- routes ----
function mountWopRoutes(router, { getAnthropic, model }) {
  router.post('/wop/ingest', (req, res) => {
    try {
      const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
      const up = db.prepare(`INSERT INTO wop_bets (key, home, away, kickoff, competition, url, selection, legs, pp_odds, pin_fair, bb_fair, pin_legs, bb_legs, qualifies, reason, listed_at)
        VALUES (@key, @home, @away, @kickoff, @competition, @url, @selection, @legs, @pp, @pin, @bb, @pinLegs, @bbLegs, @qualifies, @reason, @now)
        ON CONFLICT(key) DO UPDATE SET kickoff = excluded.kickoff, pp_odds = excluded.pp_odds, pin_fair = excluded.pin_fair, bb_fair = excluded.bb_fair,
          pin_legs = excluded.pin_legs, bb_legs = excluded.bb_legs, qualifies = excluded.qualifies, reason = excluded.reason, listed_at = excluded.listed_at, legs = excluded.legs`);
      const now = Date.now();
      let qualifying = 0;
      db.transaction(() => {
        for (const r of rows) {
          const reason = failReason(r.ppOdds, r.pinFair, r.bbFair, r.bbError);
          if (!reason) qualifying++;
          up.run({ key: r.key, home: r.home, away: r.away, kickoff: r.kickoff, competition: r.competition, url: r.url, selection: r.selection,
            legs: JSON.stringify(r.legs), pp: r.ppOdds, pin: r.pinFair || null, bb: r.bbFair || null,
            pinLegs: JSON.stringify(r.pinLegs || null), bbLegs: JSON.stringify(r.bbLegs || null), qualifies: reason ? 0 : 1, reason, now });
        }
      })();
      res.json({ ok: true, rows: rows.length, qualifying });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // Alerts the bot hasn't posted yet.
  router.get('/wop/pending', (req, res) => {
    const open = db.prepare(`SELECT * FROM wop_bets WHERE qualifies = 1 AND alert_msg_id IS NULL`).all()
      .filter(r => stillLive(r) && Date.parse(r.kickoff) > Date.now() + 5 * 60 * 1000);
    const rows = [...open.filter(r => r.repost),
      ...toAlert(open.filter(r => !r.repost), db.prepare(`SELECT home, away, kickoff, legs FROM wop_bets WHERE alert_msg_id IS NOT NULL OR repost = 1`).all())]
      .sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
    const changes = db.prepare(`SELECT * FROM wop_bets WHERE alert_msg_id IS NOT NULL`).all()
      .map(r => { const m = moved(r); return m && { key: r.key, message_id: r.alert_msg_id, ...m }; }).filter(Boolean);
    res.json({ ok: true, changes, alerts: [...darts.pending(), ...rows.map(r => ({
      key: r.key, home: r.home, away: r.away, kickoff: r.kickoff, url: r.url, selection: r.selection,
      legs: JSON.parse(r.legs).map(l => legText(l, r.home, r.away)),
      ppOdds: r.pp_odds, pinFair: r.pin_fair, bbFair: r.bb_fair,
    }))] });
  });

  router.post('/wop/posted', (req, res) => {
    const { key, message_id } = req.body || {};
    if (!key || !message_id) return res.status(400).json({ ok: false, error: 'key and message_id required' });
    if (String(key).startsWith('darts|')) darts.posted(key, message_id);
    else db.prepare(`UPDATE wop_bets SET alert_msg_id = ?, alerted_at = datetime('now'), repost = 0 WHERE key = ?`).run(message_id, key);
    res.json({ ok: true });
  });

  router.post('/wop/moved', (req, res) => {
    const { key, dropped } = req.body || {};
    if (!key) return res.status(400).json({ ok: false, error: 'key required' });
    db.prepare(`UPDATE wop_bets SET dropped = ? WHERE key = ?`).run(dropped ? 1 : 0, key);
    res.json({ ok: true });
  });

  router.post('/wop/screenshot', async (req, res) => {
    const { alert_message_id, image_url, posted_by, text } = req.body || {};
    if (!alert_message_id || !image_url) return res.status(400).json({ ok: false, error: 'alert_message_id and image_url required' });
    try {
      const row = db.prepare(`SELECT * FROM wop_bets WHERE alert_msg_id = ?`).get(alert_message_id);
      const dartsRow = !row && darts.byAlert(alert_message_id);
      if (dartsRow) {
        const ai = getAnthropic();
        if (!ai) return res.json({ ok: true, status: 'unreadable', note: 'Screenshot reading is not set up on the server.' });
        const out = await darts.screenshot(dartsRow, { client: ai, model, imageUrl: image_url, postedBy: posted_by, text });
        return res.json({ ok: true, status: out.verdict, note: out.note });
      }
      if (!row) return res.json({ ok: true, status: 'unknown', note: "That isn't one of my bet alerts. Reply to the alert for this bet." });
      const client = getAnthropic();
      if (!client) return res.json({ ok: true, status: 'unreadable', note: 'Screenshot reading is not set up on the server.' });
      if (!typedOdds(text).length) return res.json({ ok: true, status: 'unreadable', note: `I need each selection's odds. ${ASK_ODDS}` });
      const parsed = await readScreenshot(client, model, image_url, row);
      // Re-read: the scan may have moved the prices while the screenshot was being read.
      const fresh = db.prepare(`SELECT * FROM wop_bets WHERE key = ?`).get(row.key);
      const out = judge(fresh, parsed, text);
      db.prepare(`INSERT INTO wop_checks (key, image_url, posted_by, parsed, b365_odds, pp_odds, pin_fair, bb_fair, verdict, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.key, image_url, posted_by || null, JSON.stringify({ ...parsed, typed: typedOdds(text) }), out.odds, fresh.pp_odds, fresh.pin_fair, fresh.bb_fair, out.verdict, out.note);
      if (out.verdict !== 'unreadable') {
        db.prepare(`UPDATE wop_bets SET b365_odds = ?, b365_factor = ?, verdict = ?, verdict_note = ?, verdict_at = datetime('now'), dropped = 0 WHERE key = ?`)
          .run(out.odds, out.factor || null, out.verdict, out.note, row.key);
      }
      res.json({ ok: true, status: out.verdict, note: out.note });
    } catch (e) {
      console.error('[wop] screenshot failed:', e.message);
      res.json({ ok: true, status: 'unreadable', note: "I couldn't read that screenshot. Send it again." });
    }
  });
}

// Normal +EV rows: passed the bet365 check and still 5%+ against both fairs now.
function liveBets() {
  return [...darts.liveBets(), ...db.prepare(`SELECT * FROM wop_bets WHERE verdict = 'passed' AND b365_factor IS NOT NULL`).all()
    .filter(r => stillLive(r) && !failReason(r.pp_odds, r.pin_fair * r.b365_factor, r.bb_fair))
    .map(r => {
      const ko = new Date(r.kickoff);
      const pin = r.pin_fair * r.b365_factor, fair = +Math.max(pin, r.bb_fair).toFixed(4); // the longer fair: the more cautious EV
      return {
        t: ko.toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' }),
        d: ko.toLocaleDateString('en-CA', { timeZone: 'Europe/London' }),
        match: `${r.home} v ${r.away}`, mkt: 'Bet Builder', sel: r.selection, bk: 'PP', odds: r.pp_odds, fair,
        ev: +((r.pp_odds / fair - 1) * 100).toFixed(2), conf: 'green', source: 'wop', url: r.url,
        pinFair: +pin.toFixed(4), bbFair: r.bb_fair, b365Odds: r.b365_odds,
      };
    })];
}

module.exports = { mountWopRoutes, liveBets, judge, failReason, toAlert, moved, typedOdds };
