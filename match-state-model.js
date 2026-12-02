// match-state-model.js (2026-12-01) — port of the "Match State / Scoreline Model" Google Sheet (Calcs O43:V110,
// engine on 'calc hidden'). Pure maths, no I/O. Inputs: team match-goals lines, 1st-half total line, BFEX correct-score
// and half-time-score midpoints. Output: scoreline grids + any market as a probability / fair price.
//
// opts.sheetFaithful (default false) reproduces two quirks of the sheet so numbers can be checked against it:
//   - the 1st-half result probabilities are the RAW sum of 1/odds over the grid (not divided by the grid's over-round)
//   - (the sheet's circular T121 makes team xG use the BACK price only, and R122 reads the 0.5 line for team 2 —
//     pass those in via teamLines to mimic them; see tests)
const fact = n => { let f = 1; for (let i = 2; i <= n; i++) f *= i; return f; };
const pois = (k, l) => Math.exp(-l) * Math.pow(l, k) / fact(k);
const poisCdf = (k, l) => { let s = 0; for (let i = 0; i <= k; i++) s += pois(i, l); return s; };

// Poisson mean whose P(goals > floor(line)) = 1 / odds   (sheet: V121/W121 grid search, here bisection)
function solveLambda(line, odds) {
  const target = 1 / odds, k = Math.floor(line);
  let lo = 0, hi = 30;
  for (let i = 0; i < 200; i++) { const mid = (lo + hi) / 2; ((1 - poisCdf(k, mid)) < target) ? (lo = mid) : (hi = mid); }
  return (lo + hi) / 2;
}

// obs: { 'h-a': midpointOdds }  size: grid is 0..size on each axis. lamH/lamA fill the unquoted cells.
function buildGrid(obs, size, lamH, lamA) {
  const raw = [], norm = [];
  let total = 0;
  for (let h = 0; h <= size; h++) { raw[h] = []; for (let a = 0; a <= size; a++) {
    const key = h + '-' + a;
    const p = (obs[key] != null) ? 1 / obs[key] : pois(h, lamH) * pois(a, lamA);
    raw[h][a] = p; total += p; } }
  for (let h = 0; h <= size; h++) { norm[h] = []; for (let a = 0; a <= size; a++) norm[h][a] = raw[h][a] / total; }
  return { raw, norm, total };
}

function run(inp, opts = {}) {
  const lamH = solveLambda(inp.home.line, inp.home.odds);
  const lamA = solveLambda(inp.away.line, inp.away.odds);
  const lamHalf = solveLambda(inp.firstHalf.line, inp.firstHalf.odds);
  const share = lamH / (lamH + lamA);
  const h1H = lamHalf * share, a1H = lamHalf * (1 - share);          // 1st-half team xG
  const h2H = lamH - h1H, a2H = lamA - a1H;                          // 2nd-half team xG
  const full = buildGrid(inp.fullScore, 10, lamH, lamA);
  const half = buildGrid(inp.halfScore, 5, h1H, a1H);
  const P = opts.sheetFaithful ? half.raw : half.norm;               // 1st-half grid used for 1H-result maths
  let p1Hw = 0, p1Hd = 0, p1Ha = 0;
  for (let h = 0; h <= 5; h++) for (let a = 0; a <= 5; a++) { if (h > a) p1Hw += P[h][a]; else if (h === a) p1Hd += P[h][a]; else p1Ha += P[h][a]; }
  // 2nd half: independent Poissons, truncated at 5 goals as in the sheet
  let p2Hw = 0, p2Hd = 0, p2Ha = 0;
  for (let h = 0; h <= 5; h++) for (let a = 0; a <= 5; a++) { const p = pois(h, h2H) * pois(a, a2H); if (h > a) p2Hw += p; else if (h === a) p2Hd += p; else p2Ha += p; }
  const F = full.norm;
  let pHome = 0, pDraw = 0, pAway = 0, wtnH = 0, wtnA = 0;
  for (let h = 0; h <= 10; h++) for (let a = 0; a <= 10; a++) { const p = F[h][a]; if (h > a) pHome += p; else if (h === a) pDraw += p; else pAway += p; if (h > 0 && a === 0) wtnH += p; if (a > 0 && h === 0) wtnA += p; }
  const fair = p => p > 0 ? 1 / p : null;
  return {
    grid: F,
    halfGrid: half.norm,   // 2026-12-02: normalised 1st-half score grid (0..5 each), for 1H markets
    xg: { home: lamH, away: lamA, home1H: h1H, away1H: a1H, home2H: h2H, away2H: a2H, firstHalfTotal: lamHalf },
    gridOverround: { full: full.total, firstHalf: half.total },
    firstHalfResult: { home: fair(p1Hw), draw: fair(p1Hd), away: fair(p1Ha) },
    secondHalfResult: { home: fair(p2Hw), draw: fair(p2Hd), away: fair(p2Ha) },
    matchResult: { home: fair(pHome), draw: fair(pDraw), away: fair(pAway) },
    winToNil: { home: fair(wtnH), away: fair(wtnA) },
    winEitherHalf: { home: fair(p1Hw + p2Hw - p1Hw * p2Hw), away: fair(p1Ha + p2Ha - p1Ha * p2Ha) },
    winBothHalves: { home: fair(p1Hw * p2Hw), away: fair(p1Ha * p2Ha) },
  };
}
// Team result AND total goals over a line (sheet: 'calc hidden' Y168:AA168) — probability off the normalised full-match
// grid, "over X.5" meaning total goals >= INT(line + 0.5). side: 'home' | 'draw' | 'away'.
function resultAndOver(grid, side, line) {
  const need = Math.floor(line + 0.5);
  let p = 0;
  for (let h = 0; h < grid.length; h++) for (let a = 0; a < grid[h].length; a++) {
    const ok = side === 'home' ? h > a : side === 'away' ? a > h : h === a;
    if (ok && h + a >= need) p += grid[h][a];
  }
  return p > 0 ? 1 / p : null;
}
// Team wins AND both teams score (grid-based; used as the model cross-check against Betfair's Win & BTTS market).
function resultAndBtts(grid, side) {
  let p = 0;
  for (let h = 1; h < grid.length; h++) for (let a = 1; a < grid[h].length; a++) {
    if (side === 'home' ? h > a : a > h) p += grid[h][a];
  }
  return p > 0 ? 1 / p : null;
}
module.exports = { run, solveLambda, buildGrid, resultAndOver, resultAndBtts };
