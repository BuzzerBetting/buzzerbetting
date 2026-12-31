// Bank statement matching (2026-12-31, user): upload a statement CSV for a bank or credit card,
// match each line against what the ledger already has for that account, and list what's left
// for a manual decision. The CSV is read in the browser; this gets {date, amount, desc, balance}
// rows. amount is signed from the account's point of view: + money in, − money out (on a card,
// spending is − and a payment onto it is +).
//
// Ledger "movements" for a bank: Money page entries, bookie deposits (−) and confirmed bookie
// withdrawals (+). Each movement can be matched to one statement line per account, so a transfer
// between two own banks matches once on each statement.
const db = require('./ledger-db');
const bankLedger = require('./bank-ledger');

db.exec(`
CREATE TABLE IF NOT EXISTS statement_lines (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner       TEXT NOT NULL,
  account     TEXT NOT NULL,            -- 'bank:<name>' | 'card:<name>'
  date        TEXT NOT NULL,            -- YYYY-MM-DD
  amount      REAL NOT NULL,            -- signed
  description TEXT NOT NULL DEFAULT '',
  balance     REAL,
  seq         INTEGER NOT NULL DEFAULT 1, -- nth identical line, so re-uploads don't duplicate
  status      TEXT NOT NULL DEFAULT 'open',  -- 'open' | 'matched' | 'ignored'
  ref         TEXT,                     -- 'entry:<id>' | 'dep:<id>' | 'wd:<id>'
  note        TEXT NOT NULL DEFAULT '',
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (account, date, amount, description, seq)
);
`);

const round2 = n => Math.round(n * 100) / 100;
const same = (a, b) => Math.abs(a - b) < 0.005;
const dayNo = d => Math.floor(Date.parse(String(d).slice(0, 10) + 'T00:00:00Z') / 86400000);
const gap = (a, b) => Math.abs(dayNo(a) - dayNo(b));
const EXACT_DAYS = 4;   // exact amount this close = matched automatically
const NEAR_DAYS = 14;   // exact amount this far apart = suggested only

function parseAccount(owner, account) {
  const kind = String(account || '').slice(0, 4), name = String(account || '').slice(5);
  if (kind === 'bank' && bankLedger.ownsBank(owner, name)) return { kind, name };
  if (kind === 'card' && db.prepare(`SELECT 1 FROM credit_cards WHERE name = ? AND owner = ?`).get(name, owner)) return { kind, name };
  throw new Error('Account not found');
}

// Every ledger movement on this account, signed the same way as statement lines.
function movements({ kind, name }) {
  const out = [];
  if (kind === 'card') {
    for (const e of db.prepare(`SELECT e.*, c.name AS category FROM bank_entries e LEFT JOIN bank_categories c ON c.id = e.category_id
                                WHERE e.card = ? AND e.type IN ('card_out', 'card_in', 'card_payment')`).all(name)) {
      out.push({ ref: 'entry:' + e.id, date: e.date.slice(0, 10), amount: e.type === 'card_out' ? -e.amount : e.amount, type: e.type,
        label: e.type === 'card_payment' ? `Paid off from ${e.bank}` : (e.category || 'Card') + (e.note ? ` · ${e.note}` : '') });
    }
    return out;
  }
  for (const e of db.prepare(`SELECT e.*, c.name AS category FROM bank_entries e LEFT JOIN bank_categories c ON c.id = e.category_id
                              WHERE (e.bank = ? OR e.to_bank = ?) AND e.type NOT IN ('correction', 'card_out', 'card_in', 'card_correction')`).all(name, name)) {
    const amount = bankLedger.effects(e).filter(([b]) => b === name).reduce((s, [, d]) => s + d, 0);
    const label = e.type === 'own_transfer' ? `Transfer ${e.bank} → ${e.to_bank}` : e.type === 'card_payment' ? `Pay off ${e.card}`
      : e.type === 'to_person' ? `To ${e.person}` : (e.category || e.type);
    out.push({ ref: 'entry:' + e.id, date: e.date.slice(0, 10), amount: round2(amount), type: e.type, label: label + (e.note ? ` · ${e.note}` : '') });
  }
  for (const d of db.prepare(`SELECT d.id, d.amount, d.date, a.bookie, a.account_id FROM deposits d JOIN accounts a ON a.id = d.account_id WHERE a.profile = ?`).all(name)) {
    out.push({ ref: 'dep:' + d.id, date: d.date.slice(0, 10), amount: -d.amount, type: 'deposit', label: `Deposit to ${d.bookie} ${d.account_id}` });
  }
  for (const w of db.prepare(`SELECT w.id, w.amount, w.date, w.confirmed_at, a.bookie, a.account_id FROM withdrawals w JOIN accounts a ON a.id = w.account_id
                              WHERE a.profile = ? AND w.status = 'confirmed'`).all(name)) {
    out.push({ ref: 'wd:' + w.id, date: String(w.confirmed_at || w.date).slice(0, 10), requested: w.date.slice(0, 10), amount: w.amount, type: 'withdrawal', label: `Withdrawal from ${w.bookie} ${w.account_id}` });
  }
  return out;
}
// A withdrawal can be confirmed days after the money landed (or requested days before), so
// either date counts.
const dist = (line, m) => m.requested ? Math.min(gap(line.date, m.date), gap(line.date, m.requested)) : gap(line.date, m.date);

// Links open lines to ledger movements with the exact amount and a close date. Also re-opens
// lines whose ledger item has since been deleted or changed.
const autoMatch = db.transaction((owner, account) => {
  const moves = movements(parseAccount(owner, account));
  const byRef = new Map(moves.map(m => [m.ref, m]));
  const lines = db.prepare(`SELECT * FROM statement_lines WHERE owner = ? AND account = ? ORDER BY date, id`).all(owner, account);
  const used = new Set();
  const set = db.prepare(`UPDATE statement_lines SET status = ?, ref = ? WHERE id = ?`);
  for (const l of lines) {
    if (l.status !== 'matched') continue;
    const m = byRef.get(l.ref);
    // A by-hand match may be between different amounts; only a vanished item re-opens it.
    if (!m || used.has(l.ref)) { set.run('open', null, l.id); l.status = 'open'; }
    else used.add(l.ref);
  }
  const pairs = [];
  for (const l of lines) {
    if (l.status !== 'open') continue;
    for (const m of moves) if (!used.has(m.ref) && same(m.amount, l.amount) && dist(l, m) <= EXACT_DAYS) pairs.push({ l, m, d: dist(l, m) });
  }
  pairs.sort((a, b) => a.d - b.d || dayNo(a.l.date) - dayNo(b.l.date) || a.l.id - b.l.id);
  for (const { l, m } of pairs) {
    if (l.status !== 'open' || used.has(m.ref)) continue;
    set.run('matched', m.ref, l.id);
    l.status = 'matched'; used.add(m.ref);
  }
});

const importLines = db.transaction((owner, account, rows) => {
  parseAccount(owner, account);
  if (!Array.isArray(rows) || !rows.length) throw new Error('No transactions found in that file');
  const ins = db.prepare(`INSERT OR IGNORE INTO statement_lines (owner, account, date, amount, description, balance, seq) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const seen = new Map();
  let added = 0, skipped = 0;
  for (const r of rows) {
    const date = String(r.date || ''), amount = round2(Number(r.amount)), desc = String(r.desc || '').trim().slice(0, 200);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isFinite(amount) || !amount) { skipped++; continue; }
    const key = `${date}|${amount}|${desc}`;
    const seq = (seen.get(key) || 0) + 1; seen.set(key, seq);
    added += ins.run(owner, account, date, amount, desc, r.balance === null || r.balance === undefined || r.balance === '' ? null : round2(Number(r.balance)), seq).changes;
  }
  return { added, duplicates: rows.length - added - skipped, skipped };
});

// Everything the review screen needs: unmatched statement lines with their likely causes, and
// ledger movements inside the uploaded date range that no statement line accounts for.
function review(owner, account) {
  const acc = parseAccount(owner, account);
  autoMatch(owner, account);
  const lines = db.prepare(`SELECT * FROM statement_lines WHERE owner = ? AND account = ? ORDER BY date DESC, id DESC`).all(owner, account);
  const moves = movements(acc);
  const used = new Set(lines.filter(l => l.status === 'matched').map(l => l.ref));
  const free = moves.filter(m => !used.has(m.ref));
  const pending = acc.kind === 'bank' ? db.prepare(`SELECT w.id, w.amount, w.date, a.bookie, a.account_id FROM withdrawals w JOIN accounts a ON a.id = w.account_id
                                                    WHERE a.profile = ? AND w.status = 'pending'`).all(acc.name) : [];
  const open = lines.filter(l => l.status === 'open').map(l => {
    const sameSign = free.filter(m => Math.sign(m.amount) === Math.sign(l.amount));
    const suggestions = [];
    for (const w of pending) if (same(w.amount, l.amount) && gap(w.date, l.date) <= NEAR_DAYS) {
      suggestions.push({ kind: 'pending', id: w.id, label: `Pending withdrawal ${w.bookie} ${w.account_id} (${w.date.slice(0, 10)}), not confirmed yet` });
    }
    for (const m of sameSign) if (same(m.amount, l.amount) && dist(l, m) <= NEAR_DAYS) suggestions.push({ kind: 'date', ...m });
    for (const m of sameSign) {
      const diff = Math.abs(m.amount - l.amount);
      if (!same(m.amount, l.amount) && gap(l.date, m.date) <= EXACT_DAYS && diff <= Math.max(2, Math.abs(l.amount) * 0.2)) suggestions.push({ kind: 'amount', ...m });
    }
    for (const m of free) if (same(m.amount, -l.amount) && gap(l.date, m.date) <= EXACT_DAYS) suggestions.push({ kind: 'sign', ...m });
    return { ...l, suggestions: suggestions.slice(0, 4), candidates: sameSign.filter(m => dist(l, m) <= 31).sort((a, b) => dist(l, a) - dist(l, b)).slice(0, 25) };
  });
  const range = lines.length ? { from: lines[lines.length - 1].date, to: lines[0].date } : null;
  const byRef = new Map(moves.map(m => [m.ref, m]));
  const last = lines.find(l => l.balance !== null);
  return {
    range,
    counts: { lines: lines.length, matched: lines.filter(l => l.status === 'matched').length, open: open.length, ignored: lines.filter(l => l.status === 'ignored').length },
    open,
    notOnStatement: range ? free.filter(m => m.date >= range.from && m.date <= range.to && !(m.requested && m.requested < range.from)).sort((a, b) => b.date.localeCompare(a.date)) : [],
    matched: lines.filter(l => l.status === 'matched').slice(0, 300).map(l => ({ ...l, movement: byRef.get(l.ref) || null })),
    ignored: lines.filter(l => l.status === 'ignored'),
    statementBalance: last ? { date: last.date, balance: last.balance } : null,
  };
}

function ownedLine(owner, id) {
  const l = db.prepare(`SELECT * FROM statement_lines WHERE id = ? AND owner = ?`).get(Number(id), owner);
  if (!l) throw new Error('Statement line not found');
  return l;
}

const lineAction = db.transaction((owner, id, b) => {
  const l = ownedLine(owner, id);
  const acc = parseAccount(owner, l.account);
  if (b.action === 'ignore') db.prepare(`UPDATE statement_lines SET status = 'ignored', ref = NULL, note = ? WHERE id = ?`).run(String(b.note || '').slice(0, 200), l.id);
  else if (b.action === 'reopen') db.prepare(`UPDATE statement_lines SET status = 'open', ref = NULL, note = '' WHERE id = ?`).run(l.id);
  else if (b.action === 'delete') db.prepare(`DELETE FROM statement_lines WHERE id = ?`).run(l.id);
  else if (b.action === 'match') {
    if (!movements(acc).some(m => m.ref === b.ref)) throw new Error('That ledger item no longer exists');
    if (db.prepare(`SELECT 1 FROM statement_lines WHERE account = ? AND ref = ? AND id <> ?`).get(l.account, b.ref, l.id)) throw new Error('That ledger item is already matched');
    db.prepare(`UPDATE statement_lines SET status = 'matched', ref = ? WHERE id = ?`).run(b.ref, l.id);
  } else if (b.action === 'add') addFromLine(owner, l, acc, b);
  else throw new Error('Unknown action');
});

// Creates the missing Money page entry from a statement line and matches them.
function addFromLine(owner, l, acc, b) {
  if (l.status === 'matched') throw new Error('Already matched');
  const amount = Math.abs(l.amount), date = l.date + ' 12:00:00', note = b.note !== undefined ? b.note : l.description;
  let body;
  if (acc.kind === 'card') {
    if (b.type === 'card_payment') body = { type: 'card_payment', bank: b.other, card: acc.name };
    else body = { type: l.amount < 0 ? 'card_out' : 'card_in', card: acc.name, category_id: b.category_id };
  } else if (b.type === 'transfer') {
    body = l.amount < 0 ? { type: 'own_transfer', bank: acc.name, to_bank: b.other } : { type: 'own_transfer', bank: b.other, to_bank: acc.name };
  } else if (b.type === 'card_payment') {
    if (l.amount > 0) throw new Error('A card payment is money out');
    body = { type: 'card_payment', bank: acc.name, card: b.other };
  } else body = { type: l.amount < 0 ? 'out' : 'in', bank: acc.name, category_id: b.category_id };
  const entry = bankLedger.addEntry(owner, { ...body, amount, date, note, from_statement: true });
  db.prepare(`UPDATE statement_lines SET status = 'matched', ref = ? WHERE id = ?`).run('entry:' + entry.id, l.id);
}

module.exports = { importLines, review, lineAction };
