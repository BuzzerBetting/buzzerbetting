// Racing Bot sheet (2026-12-05, user): imports the 247 Auto Bettor CSV export (greyhounds + horses).
// The same CSV rows turn up again in later exports, so every placed row has a key (when, account,
// race, runner, stake) remembered in racing_bot_rows: a known row is never booked twice, it only
// settles (or corrects) the bet it already made. Only "placed" rows are bets - refused / price too
// low / handed over / error rows are counted and ignored. Balances move exactly as for any other
// ledger bet (open: stake off; settled: stake back plus P/L).
const BET_TYPE = 'Racing Bot';
const MAIN_ACCOUNT = 'C026'; // accounts the bot calls "Main" (user: not renamed there yet)
const REQUIRED = ['Date', 'Time', 'Race', 'Runner', 'Account', 'Odds', 'Stake £', 'Bet', 'Result', 'P/L £'];

function ensureTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS racing_bot_rows (
    row_key    TEXT PRIMARY KEY,
    bet_id     INTEGER NOT NULL,
    csv_result TEXT NOT NULL DEFAULT '',
    csv_pl     REAL,
    imported_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
}

// Comma separated file, or tab separated if it was copied out of a spreadsheet.
function parseTable(text) {
  const s = String(text || '').replace(/^﻿/, '');
  const firstLine = s.split('\n', 1)[0];
  const sep = firstLine.includes('\t') ? '\t' : ',';
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (s[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
  const header = (rows.shift() || []).map(h => h.trim());
  const missing = REQUIRED.filter(h => !header.includes(h));
  if (missing.length) throw new Error(`This doesn't look like the bot export: no "${missing.join('", "')}" column. Include the header line.`);
  return rows.filter(r => r.some(c => c.trim())).map(r => Object.fromEntries(header.map((h, i) => [h, (r[i] || '').trim()])));
}

const num = v => {
  const s = String(v == null ? '' : v).replace(/[£,\s]/g, '');
  return s !== '' && Number.isFinite(Number(s)) ? Number(s) : null;
};
const round2 = v => Math.round((v + Number.EPSILON) * 100) / 100;

function isoDay(v) {
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m) return v;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
}

// The export's times are UK clock time; the ledger stores UTC.
function ukToIso(day, time) {
  const guess = new Date(`${day}T${time}Z`);
  const shown = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' }).format(guess);
  const offset = (Number(shown) - guess.getUTCHours() + 24) % 24;
  return new Date(guess.getTime() - offset * 3600000).toISOString();
}

function splitAccount(label) {
  const parts = String(label).split(/\s*(?:Â?·|\|)\s*/);
  if (parts.length < 2) return null;
  const code = parts[parts.length - 1].trim();
  let bookie = parts[0].trim();
  let acc = /^main$/i.test(code) ? MAIN_ACCOUNT : code.toUpperCase();
  // 2026-12-09: the bot calls Betfair's bookmaker "Betfair Sportsbook"; the ledger's accounts are "BetFair".
  if (/^betfair\s*sportsbook$/i.test(bookie)) bookie = 'BetFair';
  // The bot still logs the old SkyBet account D071; it is D271 in the ledger (D071 here is a closed BetFred).
  if (acc === 'D071' && /^sky\s*bet$/i.test(bookie)) acc = 'D271';
  return { bookie, code: acc };
}

// -> { result: 'open'|'won'|'lost'|'placed'|'void', pl }. The P/L column is the money that moved,
// so cash outs and dead heats are read from it rather than worked out.
function outcome(text, pl) {
  if (!text || pl === null) return { result: 'open', pl: 0 };
  if (/\bplaced\b/i.test(text)) return { result: 'placed', pl };
  if (/^void/i.test(text)) return { result: 'void', pl };
  return { result: pl > 0 ? 'won' : pl < 0 ? 'lost' : 'void', pl };
}

// Reads the export into placed rows (each with its dedupe key) plus a count of everything ignored.
function readRows(text) {
  const all = parseTable(text);
  const placed = [], ignored = {}, problems = [], seen = {};
  for (const [i, r] of all.entries()) {
    const line = i + 2;
    const status = r['Bet'].toLowerCase();
    if (status !== 'placed') { ignored[status || 'blank'] = (ignored[status || 'blank'] || 0) + 1; continue; }
    const day = isoDay(r['Date']);
    const acc = splitAccount(r['Account']);
    const stake = num(r['Stake £']);
    const odds = num(r['Odds']);
    if (!day || !/^\d{2}:\d{2}:\d{2}$/.test(r['Time'])) { problems.push(`Line ${line}: date or time not readable (a spreadsheet may have reformatted it - use the file itself)`); continue; }
    if (!acc) { problems.push(`Line ${line}: account "${r['Account']}" not readable`); continue; }
    if (!(stake > 0)) { problems.push(`Line ${line}: placed bet with no stake (${r['Runner']})`); continue; }
    const base = [day, r['Time'], acc.bookie.replace(/\s+/g, '').toLowerCase(), acc.code, r['Race'], r['Runner'], stake.toFixed(2)].join('|').toLowerCase();
    seen[base] = (seen[base] || 0) + 1; // two identical placed rows in one export are two bets
    const csvResult = r['Result'];
    const csvPl = num(r['P/L £']);
    if (csvResult && csvPl === null) problems.push(`Line ${line}: result "${csvResult}" has no P/L, left open (${r['Runner']})`);
    placed.push({
      key: `${base}|${seen[base]}`, date: ukToIso(day, r['Time']), bookieText: acc.bookie, code: acc.code,
      race: r['Race'], runner: r['Runner'], stake, odds, bsp: num(r['BSP']), csvResult, csvPl,
      ...outcome(csvResult, csvPl),
    });
  }
  return { total: all.length, placed, ignored, problems };
}

function fieldsFor(row, bookie) {
  return {
    Bookie: bookie,
    Race: row.race,
    Runner: row.runner,
    Odds: row.odds,
    Stake: row.stake,
    'BFEX SP': row.bsp,
    EV: row.bsp > 0 && row.odds > 0 ? round2(row.stake * (row.odds / row.bsp - 1)) : null,
    'Bot Result': row.csvResult || null,
  };
}

// commit=false runs the whole import inside a transaction and rolls it back, so the preview shows
// exactly what the real import will do.
function importCsv(db, text, commit) {
  ensureTable(db);
  const { total, placed, ignored, problems } = readRows(text);
  const summary = {
    rows: total, placed: placed.length, ignored, problems, added: 0, addedOpen: 0, settled: 0, corrected: 0,
    unchanged: 0, deleted: 0, stakeAdded: 0, plChange: 0, missingAccounts: {}, accounts: [],
  };

  const accounts = db.prepare(`SELECT id, account_id, bookie, status, balance FROM accounts`).all();
  const findAccount = (bookieText, code) => {
    const b = bookieText.replace(/\s+/g, '').toLowerCase();
    const hits = accounts.filter(a => String(a.account_id || '').toUpperCase() === code && a.bookie.replace(/\s+/g, '').toLowerCase() === b);
    return hits.find(a => a.status !== 'closed') || hits[0] || null;
  };
  const touched = new Map();
  const touch = a => {
    if (!touched.has(a.id)) touched.set(a.id, { id: a.id, code: a.account_id, bookie: a.bookie, before: a.balance, added: 0, settled: 0 });
    return touched.get(a.id);
  };
  const move = (accountId, delta) => db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`).run(delta, accountId);

  // Settle (or re-settle) a bet, moving balances by the difference only.
  function applyOutcome(bet, row) {
    const legs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(bet.id);
    for (const leg of legs) {
      const legPl = bet.total_stake > 0 ? row.pl * (leg.stake / bet.total_stake) : 0;
      move(leg.account_id, bet.result === 'open' ? leg.stake + legPl : legPl - (leg.leg_pl || 0));
      db.prepare(`UPDATE bet_legs SET settled = 1, leg_pl = ? WHERE id = ?`).run(legPl, leg.id);
      const a = accounts.find(x => x.id === leg.account_id);
      if (a) touch(a).settled++;
    }
    const fields = JSON.parse(bet.fields);
    fields['Bot Result'] = row.csvResult || null;
    if (row.bsp > 0) {
      fields['BFEX SP'] = row.bsp;
      if (fields.Odds > 0) fields.EV = round2(bet.total_stake * (fields.Odds / row.bsp - 1));
    }
    summary.plChange += row.pl - (bet.result === 'open' ? 0 : bet.pl);
    db.prepare(`UPDATE bets SET result = ?, pl = ?, fields = ?, settled_at = datetime('now') WHERE id = ?`)
      .run(row.result, row.pl, JSON.stringify(fields), bet.id);
  }

  const run = db.transaction(() => {
    for (const row of placed) {
      const known = db.prepare(`SELECT * FROM racing_bot_rows WHERE row_key = ?`).get(row.key);
      if (known) {
        const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(known.bet_id);
        if (!bet) { summary.deleted++; continue; } // deleted on the sheet: stays deleted
        // Only act on news from the bot, so a correction made by hand on the sheet is left alone.
        const botChanged = known.csv_result !== row.csvResult || known.csv_pl !== row.csvPl;
        const agrees = bet.result === row.result && Math.abs(bet.pl - row.pl) < 0.005;
        if (row.result !== 'open' && !agrees && (bet.result === 'open' || botChanged)) {
          if (bet.result === 'open') summary.settled++; else summary.corrected++;
          applyOutcome(bet, row);
        } else summary.unchanged++;
        if (botChanged && row.result !== 'open') {
          db.prepare(`UPDATE racing_bot_rows SET csv_result = ?, csv_pl = ?, updated_at = datetime('now') WHERE row_key = ?`)
            .run(row.csvResult, row.csvPl, row.key);
        }
        continue;
      }

      const account = findAccount(row.bookieText, row.code);
      if (!account) {
        const name = `${row.code} ${row.bookieText}`;
        summary.missingAccounts[name] = (summary.missingAccounts[name] || 0) + 1;
        continue;
      }
      const betId = db.prepare(`INSERT INTO bets (bet_type, date, fields, total_stake) VALUES (?, ?, ?, ?)`)
        .run(BET_TYPE, row.date, JSON.stringify(fieldsFor(row, account.bookie)), row.stake).lastInsertRowid;
      db.prepare(`INSERT INTO bet_legs (bet_id, account_id, stake) VALUES (?, ?, ?)`).run(betId, account.id, row.stake);
      const t = touch(account);
      t.added++;
      move(account.id, -row.stake);
      db.prepare(`INSERT INTO racing_bot_rows (row_key, bet_id, csv_result, csv_pl) VALUES (?, ?, ?, ?)`)
        .run(row.key, betId, row.csvResult, row.csvPl);
      summary.added++;
      summary.stakeAdded += row.stake;
      if (row.result === 'open') summary.addedOpen++;
      else {
        applyOutcome(db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId), row);
        t.settled--; // counted as an added bet, not as a settlement of an earlier one
      }
    }
    for (const t of touched.values()) {
      t.after = round2(db.prepare(`SELECT balance FROM accounts WHERE id = ?`).get(t.id).balance);
      t.before = round2(t.before);
    }
    summary.accounts = [...touched.values()];
    summary.stakeAdded = round2(summary.stakeAdded);
    summary.plChange = round2(summary.plChange);
    summary.openOnSheet = db.prepare(`SELECT COUNT(*) n FROM bets WHERE bet_type = ? AND result = 'open'`).get(BET_TYPE).n;
    if (!commit) throw PREVIEW;
  });

  try { run(); } catch (e) { if (e !== PREVIEW) throw e; }
  return summary;
}
const PREVIEW = new Error('preview only');

module.exports = { importCsv, readRows, ensureTable, BET_TYPE };
