// wop-bb.js (2026-12-10) — BookieBashing's fair for goals / corners / cards combo legs, for wop_scan.py.
// stdin: [{ key, home, away, kickoff, legs: [{ stat, side: home|away|match, n }] }]
// stdout: { key: { fair, legs: [fair per leg] } | { error } }
//
// The maths is BookieBashing's own, from their daily-goals bundle (index-BdYmOyjn.js, 2026-12-10): team goals
// via bb-calc-lib's deriveTeamXg; match corners from Pinnacle's line when BB carries it, else the spreads; team
// corners from spreads or Pinnacle's corner handicap, scaled to the match total; cards from booking points.
// Legs are multiplied, then BB's own "inclusivity" factors are applied exactly as their tool does, so the figure is
// the one the user sees on BB (2026-12-11, user: BB showed 6.7 where the plain product was 6.23).
const fs = require('fs');
const path = require('path');
const { deriveTeamXg } = require('./bb-calc-lib');
const { teamEq } = require('./team-name-match');

const under = (lam, k) => { let sum = 0, term = Math.exp(-lam); for (let i = 0; i < k; i++) { sum += term; term *= lam / (i + 1); } return sum; };
const atLeast = (lam, n) => 1 - under(lam, n);
// mean for which the fair price of "more than t" is `odds`
function meanFromOdds(odds, t) {
  let lo = 0, hi = 1000, mid = 500, x = 1 / atLeast(mid, Math.floor(t) + 1);
  for (; Math.abs(x - odds) > 5e-4 && Math.abs(hi - lo) > 5e-4;) {
    if (x > odds) lo = mid; else hi = mid;
    mid = (lo + hi) / 2; x = 1 / atLeast(mid, Math.floor(t) + 1);
  }
  return mid;
}
// scale a home / away pair so they add to the match total (BB's rounding rules)
function scale(e, t, n) {
  if (!e || !t || !n) return e;
  const r = +e.toFixed(2), i = +t.toFixed(2), x = +n.toFixed(2);
  if ((r + i).toFixed(2) === x.toFixed(2)) return e;
  if ((r + i - x).toFixed(2) === '0.01') return (r - e < i - t || (r - e === i - t && e > t)) ? e : r - 0.01;
  if ((r + i - x).toFixed(2) === '-0.01') return (e - r > t - i || (r - e === i - t && e > t)) ? r + 0.01 : e;
  return scale(e * n / (e + t), t * n / (e + t), n);
}
function spread(m, key) {
  const off = { spreadex: m.spreadexDisabled, 'sporting-index': m.siDisabled, sportsspread: m.sportsspreadDisabled, starspreads: m.starspreadsDisabled };
  const vals = [];
  for (const src of Object.keys(off)) {
    const v = !off[src] && m[src] && m[src][key];
    if (!v || !v.buy || !v.sell || +v.buy < +v.sell) continue;
    const side = m.lineOverrides && m.lineOverrides[key];
    vals.push(side === 'buy' ? +v.buy : side === 'sell' ? +v.sell : (+v.buy + +v.sell) / 2);
  }
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : false;
}
// Pinnacle "Over 9.5 / Under 9.5" rows -> { 9.5: fair over odds } (half lines with both sides)
function pinLines(list) {
  const over = {}, un = {}, out = {};
  for (const x of list || []) {
    const name = x.selection.name;
    if (name.startsWith('Over')) over[parseFloat(name.slice(5))] = x.odds; else un[parseFloat(name.slice(6))] = x.odds;
  }
  for (const l in over) if (!Number.isInteger(+l) && over[l] && un[l]) out[l] = over[l] * (1 / over[l] + 1 / un[l]);
  return out;
}
function pinMean(lines) {
  let best = null;
  for (const l in lines) if (best === null || Math.abs(lines[l] - 2) < Math.abs(lines[best] - 2)) best = l;
  return best === null ? false : meanFromOdds(lines[best], +best - 0.5);
}
const cardsFromPoints = p => p * (-7e-5 * p + 0.098);
const pointsFromCards = c => { const n = -5e-5, r = 0.0987; return Math.min((-r - Math.sqrt(r * r + 4 * n * c)) / (2 * n), (-r + Math.sqrt(r * r + 4 * n * c)) / (2 * n)); };

function teamCornersRaw(m, side, total) {
  const direct = spread(m, `${side}-team-corners`);
  if (direct) return direct;
  const hc = (m.pinnacleCornersHandicap || []).filter(x => x.odds && x.selection.handicap && Math.abs(x.selection.handicap % 1) === 0.5);
  const other = side === 'home' ? 'away' : 'home';
  let lowOdds = 1000, highOdds = 1, above = false, below = false;
  for (const e of hc.filter(x => x.selection.side === side)) {
    const opp = hc.find(x => x.selection.side === other && x.selection.handicap === -e.selection.handicap);
    if (!opp) continue;
    const fair = e.odds * (1 / e.odds + 1 / opp.odds);
    if (fair === 2) return (total - e.selection.handicap) / 2;
    if (fair > 2 && fair < lowOdds) { above = e.selection.handicap; lowOdds = fair; }
    else if (fair < 2 && fair > highOdds) { below = e.selection.handicap; highOdds = fair; }
  }
  if (!above || !below) return false;
  const a = 1 / lowOdds, b = 1 / highOdds;
  return (total - (a / (a + b) * above + b / (a + b) * below)) / 2;
}
// home/away split of a match total: each side scaled, a missing side is the remainder
function split(total, home, away) {
  let h = scale(home, away, total), a = scale(away, home, total);
  if (h && !a) a = total - h;
  if (a && !h) h = total - a;
  return { home: h || false, away: a || false, match: total };
}

function legFair(m, cfg, leg) {
  const { stat, side, n } = leg;
  if (stat === 'goals') {
    const g = deriveTeamXg(m, cfg);
    const mean = side === 'match' ? g.total : side === 'home' ? g.homeXg : g.awayXg;
    return mean ? 1 / atLeast(mean, n) : null;
  }
  if (stat === 'corners') {
    const lines = m.pinnacleCornersDisabled ? {} : pinLines(m.pinnacleCorners);
    if (side === 'match' && lines[n - 0.5]) return lines[n - 0.5];
    const total = pinMean(lines) || spread(m, 'corners');
    if (!total) return null;
    const mean = split(total, teamCornersRaw(m, 'home', total), teamCornersRaw(m, 'away', total))[side];
    if (!mean) return null;
    const table = (cfg.cornerCoefficients || {})[side === 'match' ? 'Combined' : 'Team'] || [];
    return (1 / atLeast(mean, n)) * (n - 1 < 22 && +table[n - 1] || 1);
  }
  if (stat === 'cards') {
    const lines = m.pinnacleCardsDisabled ? {} : pinLines(m.pinnacleCards);
    if (side === 'match' && lines[n - 0.5]) return lines[n - 0.5];
    const pm = pinMean(lines);
    const points = pm ? pointsFromCards(pm) : spread(m, 'bookings');
    if (!points) return null;
    const matchCards = cardsFromPoints(points);
    if (side === 'match') return 1 / atLeast(matchCards, n);
    const share = split(points, spread(m, 'home-team-bookings'), spread(m, 'away-team-bookings'))[side];
    return share ? 1 / atLeast(share / points * matchCards, n) : null;
  }
  return null;
}

// BB's findCoefficients: [index in cfg.inclusivityCoefficients, pairing, stats]
const COMBOS = [[0, 'total', ['goals', 'corners']], [1, 'total', ['goals', 'cards']], [2, 'total', ['cards', 'corners']],
  [3, 'total', ['goals', 'cards', 'corners']], [4, 'opposition', ['goals', 'goals']], [5, 'team', ['goals', 'corners']],
  [6, 'opposition', ['goals', 'corners']], [7, 'team', ['goals', 'cards']], [8, 'opposition', ['goals', 'cards']],
  [9, 'opposition', ['corners', 'corners']], [10, 'opposition', ['cards', 'corners']], [11, 'opposition', ['cards', 'cards']],
  [12, 'team', ['cards', 'corners']]];

function comboRows(legs, used, type, stats) {
  const at = (side, stat) => legs.findIndex((l, i) => !used.has(i) && l.side === side && l.stat === stat);
  if (type === 'total') {
    const hit = stats.map(s => at('match', s));
    return hit.every(i => i >= 0) ? hit : null;
  }
  const pairs = type === 'team' ? [['home', 'home'], ['away', 'away']] : [['home', 'away'], ['away', 'home']];
  for (const [a, b] of pairs) {
    const i = at(a, stats[0]), j = at(b, stats[1]);
    if (i >= 0 && j >= 0) return [i, j];
  }
  return null;
}

// Greedy as BB does it: biggest factor first, those legs drop out, repeat; the total is clamped.
function inclusivity(legs, fairs, cfg) {
  const coefs = cfg.inclusivityCoefficients || [], limit = cfg.totalInclusivityCoefficients || { min: 1, max: 1 };
  const used = new Set();
  let total = 1;
  for (let round = 0; round < 10 && total < limit.max; round++) {
    let best = null;
    for (const [index, type, stats] of COMBOS) {
      const c = coefs[index];
      if (!c || (c.a === 0 && c.b === 1)) continue;
      const rows = comboRows(legs, used, type, stats);
      if (!rows) continue;
      const p = rows.reduce((x, i) => x / fairs[i], 1);
      const k = p <= 1 / c.e ? Math.min(Math.max(p ** +c.a * c.b, c.c), c.d) : 1;
      if (!best || k > best.k) best = { k, rows };
    }
    if (!best) break;
    total *= best.k;
    best.rows.forEach(i => used.add(i));
  }
  return Math.min(limit.max, Math.max(limit.min, total));
}

function priceItem(item, list, cfg) {
  const ko = Date.parse(item.kickoff);
  const m = list.find(x => {
    const [h, a] = String(x.event || '').split(/\s+v\s+/);
    return a && Math.abs(x.startTime - ko) < 3 * 3600e3 && teamEq(h, item.home) && teamEq(a, item.away);
  });
  if (!m) return { error: 'match not found on bookiebashing' };
  const legs = item.legs.map(l => legFair(m, cfg, l));
  const bad = item.legs.find((l, i) => !(legs[i] > 1));
  if (bad) return { error: `bookiebashing has no price for ${bad.side} ${bad.n}+ ${bad.stat}` };
  return { fair: +(legs.reduce((a, b) => a * b, 1) * inclusivity(item.legs, legs, cfg)).toFixed(4), legs: legs.map(x => +x.toFixed(3)) };
}

async function main() {
  const items = JSON.parse(fs.readFileSync(0, 'utf8'));
  const auth = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'bb_auth.json'), 'utf8'));
  const get = async p => {
    const r = await fetch(`https://www.bookiebashing.net/node/rest/${p}?t=${Math.floor(Date.now() / 1000)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', Cookie: auth.cookies, 'X-BB-Hash': auth.hash,
        'X-BB-User': 'user', 'X-BB-Userid': String(auth.userId || 11815), 'X-BB-Userlevel': '1', Referer: 'https://www.bookiebashing.net/tools/daily/' },
    });
    const text = await r.text();
    if (text.trim().startsWith('<')) throw new Error('BB returned HTML (login expired?)');
    return JSON.parse(text);
  };
  const list = await get('goals/list');
  const cfg = await get('goals/config');
  const out = {};
  for (const item of items) {
    try { out[item.key] = priceItem(item, list, cfg); } catch (e) { out[item.key] = { error: e.message }; }
  }
  process.stdout.write(JSON.stringify(out));
}

module.exports = { priceItem, legFair, inclusivity };
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
