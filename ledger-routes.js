// ledger-routes.js
// Express router for the Ledger system. Mount in your main server file:
//
//   const ledgerRouter = require('./ledger-routes');
//   app.use('/api/ledger', ledgerRouter);
//
// Requires an environment variable LEDGER_API_KEY set on the DO server
// (e.g. in your PM2 ecosystem file or a .env loaded via dotenv).
// Every request must include header:  x-ledger-key: <LEDGER_API_KEY>

const express = require('express');
const { fotmobHeaders } = require('./fotmob-xmas');
const router = express.Router();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('./ledger-db');

// A Free Bet is SNR (Stake Not Returned) — no real money was ever staked, so it should
// never deduct from an account's balance at creation, and only its winnings (never the
// notional stake) should land in the balance at settlement. Checked from the bet's own
// stored fields, so it applies consistently everywhere a 'Bet Type' field exists (Offers,
// Other Bets, or any future tab that adds the same option).
function isFreeBetFields(fieldsJsonOrObj) {
  try {
    const f = typeof fieldsJsonOrObj === 'string' ? JSON.parse(fieldsJsonOrObj) : fieldsJsonOrObj;
    return f && f['Bet Type'] === 'Free Bet';
  } catch { return false; }
}

// Casino's leg 'stake' is a purely nominal value (£0.01) used only to link the bet to an
// account — never real money. Combined with the free-bet check below, this determines
// whether a stake component should ever touch account balance at all.
function isCasinoType(bet_type) {
  return bet_type === 'Casino' || bet_type === 'Casino (Personal)';
}
function hasNoRealStake(bet_type, fieldsJsonOrObj) {
  return isCasinoType(bet_type) || isFreeBetFields(fieldsJsonOrObj);
}

// How much of a Back & Lay leg's balance effect is actually "committed" at placement/
// settlement time — a back leg commits its stake (same as every other bet type), but a lay
// leg commits its *liability* (stake × (odds-1)), since that's the amount the exchange
// account actually has locked up, not the lay stake itself. NULL role (every other bet
// type) always falls through to the plain stake, so this is a no-op everywhere else. A back
// leg flagged free_bet commits nothing — it's SNR, no real money was ever staked to get it
// back — the lay side is never free regardless, since it's always real money hedging it.
function legCommitted(leg) {
  if (leg.role === 'lay') return leg.stake * (leg.odds - 1);
  if (leg.role === 'back' && leg.free_bet) return 0;
  return leg.stake;
}

// Mirrors the frontend's BET_TYPE_GROUPS, for server-side enforcement of the
// Staff-can-only-use-Assistant restriction. Custom sheets aren't hardcoded here — their
// group is looked up from custom_sheets.user_group instead.
const HARDCODED_BUZZER_TYPES = [
  'Value', 'Keithbot', 'Dogs + Horses', 'BB Horse', 'BB Golf', 'American Props', 'Freeze',
  'Ninja Golf BFEX', 'Corners', 'Offers (Personal)', 'Other Bets', 'Casino (Personal)', 'Back & Lay',
  'Viper Horse', 'Goal SOT Methods', 'Grosvenor', 'Outliers', 'Racing Bot'
];
const HARDCODED_ASSISTANT_TYPES = ['Discord', 'BB - RTP', 'BB - BT', 'Casino', 'Offers (VA)', 'Dogs + Horses (VA)', 'Viper Horse (VA)',
  'Goal SOT Methods (VA)'];
function getBetTypeGroup(bet_type) {
  if (HARDCODED_BUZZER_TYPES.includes(bet_type)) return 'buzzer';
  if (HARDCODED_ASSISTANT_TYPES.includes(bet_type)) return 'assistant';
  const custom = db.prepare(`SELECT user_group FROM custom_sheets WHERE key = ?`).get(bet_type);
  return custom ? custom.user_group : null; // null = unknown type, let it through rather than guess wrong
}

// ---- passcode hashing (Node's built-in crypto, no extra dependency) ----
function hashPasscode(passcode, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(passcode, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPasscode(passcode, stored) {
  const [salt, hash] = stored.split(':');
  const check = crypto.scryptSync(passcode, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(check, 'hex'));
}

// ---- auth (server-level gate — unchanged) ----
router.use((req, res, next) => {
  const key = req.headers['x-ledger-key'];
  if (!process.env.LEDGER_API_KEY) {
    return res.status(500).json({ ok: false, error: 'LEDGER_API_KEY not configured on server' });
  }
  if (key !== process.env.LEDGER_API_KEY) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  next();
});

// 8mb ceiling so POST /parse-betslip can carry a base64 screenshot; every other route's
// payload is tiny, so this is a no-op for them.
router.use(express.json({ limit: '8mb' }));

// ---- session resolution (per-user identity, layered on top of the server-level gate
// above) — attaches req.userRole/req.username if a valid session token is present, but
// does NOT reject the request if absent. Only specific routes (via requireAdmin below)
// actually require a resolved session; most read-only routes work regardless, matching
// how the app worked before logins existed.
router.use((req, res, next) => {
  const token = req.headers['x-session-token'];
  if (token) {
    const session = db.prepare(`SELECT * FROM sessions WHERE token = ?`).get(token);
    if (session) { req.username = session.username; req.userRole = session.role; }
  }
  next();
});

// The Calculator and Freeze roles only ever use Calculations tools, which don't touch any
// live betting/financial data — so they have no legitimate reason to call this API at all.
// Blocked entirely here, not just hidden in the frontend, so there's no endpoint such a
// session could reach even by calling the API directly.
//   - /fotmob-leagues: part of Calculations (Today's Matches / Edit Leagues), not Ledger data.
//   - /notifications: the header bell is available to every role.
//   - /match-predictions: Calculations feature.
//   - /pen-taker: manual penalty-taker override (GET/POST/DELETE /pen-taker-override) plus
//     the box-facing /pen-taker resolver — same Calculations feature as match-predictions.
//   - /calc-ev-bets: Calculated +EV bet log/settlement/stats — same Calculations feature as
//     match-predictions, no financial/ledger data.
//   - /grosvenor-bets: the Grosvenor tab's bet log/stats (Bet Alerts) — no ledger data.
//   - /normal-ev-bets: the Normal +EV tab's paper bet log/stats (Bet Alerts) — no ledger data.
//   - /strategy-prefs: per-user Freeze-builder UI settings, no financial data — every role.
//   - /freeze-eligible-list: the VA-pasted Acca Freeze coupon (Freeze Builder), no financial data.
//   - /bet-alert-books, /bet-alert-seen, /bet-alert-stats, /bet-alert-placed, /ones-to-watch: the Bet Alerts
//     page (2026-09-14 — Calculator role given access to Bet Alerts alongside Calculations;
//     none of these touch live betting/financial ledger data either, same reasoning as
//     everything else already allowed here).
//   - /bet365-sot, /parse-bet365-sot: Bet365 Headed-SOT/OTB-SOT screenshot paste on Today's
//     Matches (2026-09-16 — Calculator role given access to this alongside the rest of
//     Calculations; feeds Ones to Watch's SoT-method fair odds, not live betting/financial
//     ledger data). index.html's b365SotCanEdit() was opened up to 'calculator' the same
//     day but this middleware still 403'd every request underneath it until now — confirmed
//     live, a calculator-role user got "This account has no access to the Ledger" pasting a
//     screenshot despite the button now being visible to them.
//   - /oc-learn-alias: OC Coverage tab's "paste the real Oddschecker URL + Learn" (2026-10-17 —
//     every role can use OC Coverage; only saves an OC team-name alias, no ledger data).
router.use((req, res, next) => {
  if ((req.userRole === 'calculator' || req.userRole === 'freeze')
      && !req.path.startsWith('/fotmob-leagues')
      && !req.path.startsWith('/notifications')
      && !req.path.startsWith('/match-predictions')
      && !req.path.startsWith('/pen-taker')
      && !req.path.startsWith('/calc-ev-bets')
      && !req.path.startsWith('/grosvenor-bets')
      && !req.path.startsWith('/normal-ev-bets')
      && !req.path.startsWith('/strategy-prefs')
      && !req.path.startsWith('/freeze-eligible-list')
      && !req.path.startsWith('/bet-alert-books')
      && !req.path.startsWith('/bet-alert-seen')
      && !req.path.startsWith('/bet-alert-stats')
      && !req.path.startsWith('/bet-alert-placed')
      && !req.path.startsWith('/bet-alert-removed')
      && !req.path.startsWith('/bet-alert-sound')
      && !req.path.startsWith('/bet-alert-discord')
      && !req.path.startsWith('/discord-webhook')
      && !req.path.startsWith('/oc-coverage-ignored')
      && !req.path.startsWith('/oc-learn-alias')
      && !req.path.startsWith('/feed-health')
      && !req.path.startsWith('/ones-to-watch')
      && !req.path.startsWith('/bet365-sot')
      && !req.path.startsWith('/parse-bet365-sot')) {
    return res.status(403).json({ ok: false, error: 'This account has no access to the Ledger.' });
  }
  next();
});

// Blocks the request unless the session resolved to an admin. Used on every action that
// should be Admin-only regardless of what the frontend UI shows or hides.
// Jordan-only pages (2026-10-08): the Account Balance Error Log and the balance override log.
function requireJordan(req, res, next) {
  if (req.username !== 'Jordan') return res.status(403).json({ ok: false, error: 'Not available.' });
  next();
}

function requireAdmin(req, res, next) {
  if (req.userRole !== 'admin') return res.status(403).json({ ok: false, error: 'Admin access required for this action.' });
  next();
}

// POST /api/ledger/login — body: { username, passcode }
router.post('/login', (req, res) => {
  try {
    const { username, passcode } = req.body;
    if (!username || !passcode) return res.status(400).json({ ok: false, error: 'username and passcode are required' });
    const user = db.prepare(`SELECT * FROM users WHERE username = ?`).get(username);
    if (!user || !verifyPasscode(passcode, user.passcode_hash)) {
      return res.status(401).json({ ok: false, error: 'Incorrect username or passcode' });
    }
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare(`INSERT INTO sessions (token, username, role) VALUES (?, ?, ?)`).run(token, user.username, user.role);
    res.json({ ok: true, token, role: user.role, username: user.username });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// Home page banner (2026-12-29): is a new FotMob Turnstile cookie needed?
router.get('/fotmob-cookie-status', requireJordan, (req, res) => {
  res.json({ ok: true, ...require('./fotmob-refresh').cookieStatus() });
});

// ================== PER-USER STRATEGY PREFS ==================
// One JSON blob per user for the Freeze acca builder controls. Needs a resolved session
// (the router.use middleware sets req.username); calculator role is already blocked from
// this whole router.

// GET /api/ledger/strategy-prefs → { ok, prefs }
router.get('/strategy-prefs', (req, res) => {
  if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
  const row = db.prepare(`SELECT prefs FROM user_strategy_prefs WHERE username = ?`).get(req.username);
  let prefs = {};
  if (row) { try { prefs = JSON.parse(row.prefs) || {}; } catch (e) { prefs = {}; } }
  // 2027-01-01 (user): Jordan's full-Kelly bankroll is always 10% of the liquid bankroll.
  if (req.username === 'Jordan') {
    const liquid = computeLiquidBankroll();
    prefs.liquidBr = Math.round(liquid * 100) / 100;
    prefs.kellyBank = (liquid * 0.10).toFixed(2);
  }
  res.json({ ok: true, prefs });
});

// POST /api/ledger/strategy-prefs  body: { prefs: {...} }  (upsert for the current user)
// Shallow-MERGES into the stored blob (2026-10-01) so independent widgets can each save
// their own keys — Freeze builder fields, and the header Kelly calculator's kellyBank/kellyFrac.
router.post('/strategy-prefs', (req, res) => {
  if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
  const incoming = (req.body && typeof req.body.prefs === 'object' && req.body.prefs) || {};
  const row = db.prepare(`SELECT prefs FROM user_strategy_prefs WHERE username = ?`).get(req.username);
  let existing = {};
  if (row) { try { existing = JSON.parse(row.prefs) || {}; } catch (e) { existing = {}; } }
  const prefs = Object.assign({}, existing, incoming);
  db.prepare(
    `INSERT INTO user_strategy_prefs (username, prefs, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(username) DO UPDATE SET prefs = excluded.prefs, updated_at = excluded.updated_at`
  ).run(req.username, JSON.stringify(prefs), new Date().toISOString());
  res.json({ ok: true });
});

// ================== OC LEARNED TEAM ALIASES (Bet Alerts "OC Coverage" tab) ==================
// 2026-09-17, user-requested: "What if the user has an input box that they can paste the URL
// for oddschecker for that game. You can then follow the URL, learn the team names and the
// matching, and record it for future for those teams. After a few weeks in theory we
// shouldnt have any matching problems." Oddschecker's own match-slug URL
// (.../man-city-v-norwich) already carries its exact team-name spelling for that fixture, so
// there's no need to fetch/render the page at all — just parse the slug straight out of the
// URL and diff it against our own home/away names for that row (same normalization
// oc_scraper_service._normalize_team_name applies: lowercase, hyphens -> spaces, diacritics
// stripped). Any side that differs gets written into oc-scraper/data/oc_learned_aliases.json
// (plain oc_name -> canonical_name JSON), which oc_scraper_service.py loads fresh at the top
// of every pipeline cycle (a brand-new `python` process each time, see run_pipeline.sh) and
// merges into its existing hardcoded _TEAM_ALIASES table — so once learned, EVERY future
// fixture involving that team resolves, not just the one match the URL was pasted for.
const OC_DATA_DIR = path.join(__dirname, 'oc-scraper', 'data');
const OC_LEARNED_ALIASES_PATH = path.join(OC_DATA_DIR, 'oc_learned_aliases.json');

function stripDiacritics(s) {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '');
}
function normalizeAliasTeamName(s) {
  return stripDiacritics(s).toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
}
// Scans every path segment for one that looks like "team-a-v-team-b" (Oddschecker's own
// match-slug convention) rather than assuming it's the last segment — a pasted URL can carry
// a trailing market slug too (.../man-city-v-norwich/first-goalscorer).
function extractOcSlugTeams(urlStr) {
  let u;
  try { u = new URL(String(urlStr || '').trim()); } catch (e) { return null; }
  if (!/(^|\.)oddschecker\.com$/i.test(u.hostname)) return null;
  const segments = u.pathname.split('/').filter(Boolean);
  for (const seg of segments) {
    const m = seg.match(/^([a-z0-9-]+)-v-([a-z0-9-]+)$/i);
    if (m) return { ocHome: normalizeAliasTeamName(m[1]), ocAway: normalizeAliasTeamName(m[2]) };
  }
  return null;
}

// POST /api/ledger/oc-learn-alias  body: { match: "Manchester City v Norwich City", url: "https://www.oddschecker.com/football/.../man-city-v-norwich" }
router.post('/oc-learn-alias', (req, res) => {
  const match = String((req.body && req.body.match) || '');
  const url = (req.body && req.body.url) || '';
  const parts = match.split(' v ');
  if (parts.length !== 2) return res.status(400).json({ ok: false, error: 'Malformed match name.' });
  const [ourHomeRaw, ourAwayRaw] = parts;

  const slugTeams = extractOcSlugTeams(url);
  if (!slugTeams) {
    return res.status(400).json({ ok: false, error: "That doesn't look like a valid Oddschecker match URL (expected something like oddschecker.com/.../team-a-v-team-b)." });
  }

  const ourHome = normalizeAliasTeamName(ourHomeRaw);
  const ourAway = normalizeAliasTeamName(ourAwayRaw);
  const learned = {};
  if (slugTeams.ocHome && slugTeams.ocHome !== ourHome) learned[slugTeams.ocHome] = ourHome;
  if (slugTeams.ocAway && slugTeams.ocAway !== ourAway) learned[slugTeams.ocAway] = ourAway;

  if (!Object.keys(learned).length) {
    return res.json({ ok: true, learned: {}, note: 'Those names already matched exactly — nothing new to learn.' });
  }

  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(OC_LEARNED_ALIASES_PATH, 'utf8')) || {}; } catch (e) { existing = {}; }
  Object.assign(existing, learned);
  fs.mkdirSync(OC_DATA_DIR, { recursive: true });
  const tmpPath = OC_LEARNED_ALIASES_PATH + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(existing, null, 2));
  fs.renameSync(tmpPath, OC_LEARNED_ALIASES_PATH);

  res.json({ ok: true, learned });
});

// ================== FREEZE-ELIGIBLE LIST (VA-pasted Acca Freeze coupon) ==================
// Single shared row (id=1), not per-user — see freeze_eligible_list in ledger-db.js and
// freeze-eligible-parser.js. Whoever's logged in (freeze role included) can paste an update;
// last write wins, same as every other single-row config table in this app.

// GET /api/ledger/freeze-eligible-list → { ok, updatedAt, updatedBy, teamCount, rawText, teams }
router.get('/freeze-eligible-list', (req, res) => {
  const row = db.prepare(`SELECT raw_text, parsed, team_count, updated_at, updated_by FROM freeze_eligible_list WHERE id = 1`).get();
  if (!row) return res.json({ ok: true, updatedAt: null, updatedBy: null, teamCount: 0, rawText: '', teams: [] });
  let parsed = {};
  try { parsed = JSON.parse(row.parsed) || {}; } catch (e) { parsed = {}; }
  res.json({
    ok: true, updatedAt: row.updated_at, updatedBy: row.updated_by,
    teamCount: row.team_count, rawText: row.raw_text || '', teams: parsed.teams || [],
  });
});

// POST /api/ledger/freeze-eligible-list  body: { text: '<raw paste>' }
router.post('/freeze-eligible-list', (req, res) => {
  if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
  const text = (req.body && req.body.text) || '';
  if (!text.trim()) return res.status(400).json({ ok: false, error: 'Paste is empty.' });
  const { parseFreezeEligibleText } = require('./freeze-eligible-parser');
  const { teams, warnings } = parseFreezeEligibleText(text);
  if (!teams.length) return res.status(400).json({ ok: false, error: "Couldn't parse any matches out of that paste.", warnings });
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO freeze_eligible_list (id, raw_text, parsed, team_count, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET raw_text = excluded.raw_text, parsed = excluded.parsed,
       team_count = excluded.team_count, updated_at = excluded.updated_at, updated_by = excluded.updated_by`
  ).run(text, JSON.stringify({ teams, warnings }), teams.length, now, req.username);
  res.json({ ok: true, teamCount: teams.length, warnings, updatedAt: now });
});



function openStakeFor(accountId) {
  const rows = db.prepare(
    `SELECT bl.stake, b.bet_type, b.fields FROM bet_legs bl JOIN bets b ON b.id = bl.bet_id WHERE bl.account_id = ? AND bl.settled = 0`
  ).all(accountId);
  return rows.reduce((sum, r) => hasNoRealStake(r.bet_type, r.fields) ? sum : sum + r.stake, 0);
}

// ================== ACCOUNTS ==================

// GET /api/ledger/accounts — full grid with live + open-stake balances
// GET /api/ledger/accounts?excludeClosed=1 — full list with live + open-stake balances.
// Live Accounts uses excludeClosed=1; Account Summary and other reporting wants everything.
// GET /api/ledger/accounts/next-id?prefix=D  (or C)
// Returns the next unused number for that prefix, based on the highest one ever assigned
// (regardless of bookie or status) — so it never suggests an ID that's already in use.
router.get('/accounts/next-id', (req, res) => {
  try {
    const prefix = (req.query.prefix || '').toUpperCase();
    if (!['C', 'D'].includes(prefix)) return res.status(400).json({ ok: false, error: 'prefix must be C or D' });
    const rows = db.prepare(`SELECT account_id FROM accounts WHERE account_id LIKE ?`).all(prefix + '%');
    let max = 0;
    rows.forEach(r => {
      const m = String(r.account_id).match(new RegExp(`^${prefix}(\\d+)$`, 'i'));
      if (m) max = Math.max(max, parseInt(m[1], 10));
    });
    const next = String(max + 1).padStart(3, '0');
    res.json({ ok: true, next_id: prefix + next });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// Computes each account's last-activity date across deposits, withdrawals, and bets in
// three single aggregate queries (not one query per account, which wouldn't scale) — used
// to flag accounts sitting dormant with real money still in them.
function computeLastActivityMap() {
  const map = {};
  const bump = (accountId, date) => { if (!map[accountId] || date > map[accountId]) map[accountId] = date; };
  db.prepare(`SELECT account_id, MAX(date) AS last FROM deposits GROUP BY account_id`).all().forEach(r => bump(r.account_id, r.last));
  db.prepare(`SELECT account_id, MAX(date) AS last FROM withdrawals GROUP BY account_id`).all().forEach(r => bump(r.account_id, r.last));
  db.prepare(`SELECT bl.account_id, MAX(b.date) AS last FROM bet_legs bl JOIN bets b ON b.id = bl.bet_id GROUP BY bl.account_id`).all().forEach(r => bump(r.account_id, r.last));
  return map;
}

router.get('/accounts', (req, res) => {
  try {
    const query = req.query.excludeClosed
      ? `SELECT * FROM accounts WHERE status NOT IN ('closed','locked') ORDER BY bookie, profile`
      : `SELECT * FROM accounts ORDER BY bookie, profile`;
    const accounts = db.prepare(query).all();
    // Most recent note per account — the notes UI treats this as effectively one note per
    // account (edit/delete, not a growing history), so this is what "the" note means here.
    const latestNoteStmt = db.prepare(`SELECT text FROM account_notes WHERE account_id = ? ORDER BY created_at DESC LIMIT 1`);
    const lastActivity = computeLastActivityMap();
    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    const withExtras = accounts.map(a => {
      const last = lastActivity[a.id] || a.created_at; // never used at all — dormant clock starts from when it was created
      const isDormant = a.status === 'good' && a.balance > 0 && last < sixtyDaysAgo;
      const latestNote = latestNoteStmt.get(a.id);
      return { ...a, open_stake: openStakeFor(a.id), has_notes: !!latestNote, note_text: latestNote ? latestNote.text : null, is_dormant: isDormant, last_activity: last };
    });
    res.json({ ok: true, accounts: withExtras });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/accounts — create a new profile x bookie account
// body: { profile, bookie, account_name?, label?, status?, note? }
// `label` disambiguates two+ accounts on the same profile+bookie (e.g. '#1'/'#2', a nickname) —
// duplicates on profile+bookie are allowed by design (multiple live accounts can exist at once).
// Validates account_id uniqueness rules before creating an account:
//   D-series (D001, D014, ...) — globally unique forever, regardless of bookie.
//   C-series (C001, ...)       — unique per bookie only; the same C-ID can be used
//                                 across different bookies, just not twice for one bookie.
//   Anything else              — treated like C-series (unique per bookie) as a safe default.
// Closed accounts are included in this check (their rows are kept, not deleted).
function validateAccountId(accountId, bookie) {
  if (!accountId) return null; // account_id is optional for now, so skip if not given
  const isD = /^D\d+$/i.test(accountId);
  if (isD) {
    const existing = db.prepare(`SELECT bookie FROM accounts WHERE account_id = ?`).get(accountId);
    if (existing) return `${accountId} has already been used (for ${existing.bookie}) — D-series IDs can only ever be used once.`;
  } else {
    const existing = db.prepare(`SELECT bookie FROM accounts WHERE account_id = ? AND bookie = ?`).get(accountId, bookie);
    if (existing) return `${accountId} has already been used for ${bookie}.`;
  }
  return null; // no error
}

// ================== CARDS (physical/virtual deposit cards, C-series) ==================
// GET /api/ledger/cards — optional ?availableForBookie=X excludes cards already used for
// that specific bookie (the same card can back accounts at other bookies, just not twice
// at the same one).
router.get('/cards', (req, res) => {
  try {
    const cards = db.prepare(`SELECT * FROM cards ORDER BY card_number`).all();
    const { availableForBookie } = req.query;
    if (!availableForBookie) return res.json({ ok: true, cards });
    const usedNumbers = new Set(
      db.prepare(`SELECT account_id FROM accounts WHERE bookie = ?`).all(availableForBookie).map(r => r.account_id)
    );
    res.json({ ok: true, cards: cards.filter(c => !usedNumbers.has(c.card_number)) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/cards — body: { bank }. Auto-assigns the next available C-number.
router.post('/cards', (req, res) => {
  try {
    const { bank } = req.body;
    if (!bank || !bank.trim()) return res.status(400).json({ ok: false, error: 'bank is required' });
    const existing = db.prepare(`SELECT card_number FROM cards`).all().map(r => r.card_number);
    let n = 1;
    while (existing.includes('C' + String(n).padStart(3, '0'))) n++;
    const cardNumber = 'C' + String(n).padStart(3, '0');
    db.prepare(`INSERT INTO cards (card_number, bank) VALUES (?, ?)`).run(cardNumber, bank.trim());
    res.json({ ok: true, card_number: cardNumber });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/accounts/:id/rename-id — temporary correction tool for migrating the
// existing account pool onto the new shared-card model. Bypasses nothing important: still
// runs through the same validateAccountId rule (same bookie can't have the same ID twice),
// just allows changing account_id directly, which the normal account PATCH doesn't.
router.patch('/accounts/:id/rename-id', (req, res) => {
  try {
    const { account_id } = req.body;
    if (!account_id || !account_id.trim()) return res.status(400).json({ ok: false, error: 'account_id is required' });
    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(req.params.id);
    if (!account) return res.status(404).json({ ok: false, error: 'Account not found' });
    const newId = account_id.trim();
    if (newId !== account.account_id) {
      const isD = /^D\d+$/i.test(newId);
      const clash = isD
        ? db.prepare(`SELECT bookie FROM accounts WHERE account_id = ? AND id != ?`).get(newId, req.params.id)
        : db.prepare(`SELECT bookie FROM accounts WHERE account_id = ? AND bookie = ? AND id != ?`).get(newId, account.bookie, req.params.id);
      if (clash) return res.status(409).json({ ok: false, error: `${newId} is already used for ${clash.bookie}.` });
    }
    db.prepare(`UPDATE accounts SET account_id = ?, updated_at = datetime('now') WHERE id = ?`).run(newId, req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

router.post('/accounts', (req, res) => {
  try {
    const { profile, bookie, account_name = '', label = '', status = 'good', note = '', account_id = null, balance = 0 } = req.body;
    if (!profile || !bookie) return res.status(400).json({ ok: false, error: 'profile and bookie required' });
    const idError = validateAccountId(account_id, bookie);
    if (idError) return res.status(409).json({ ok: false, error: idError });
    const stmt = db.prepare(
      `INSERT INTO accounts (account_id, profile, bookie, account_name, label, status, note, balance, starting_balance, balance_checked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
    );
    const info = stmt.run(account_id, profile, bookie, account_name, label, status, note, balance, parseFloat(balance) || 0);
    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(info.lastInsertRowid);
    res.json({ ok: true, account });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/ledger/accounts/publish — the new Account Entry flow. No Sheet writes at all —
// this is a pure database operation, since the old Accounts-sheet grid concept is retired.
// body (single):  { account_id, bookie, bank, balance?, deposit? }
// deposit: true = the starting balance is money just sent from the bank, so it is logged as the
// account's first deposit; otherwise it was already in the account and the bank is untouched.
// body (bulk):    { accounts: [ { account_id, bookie, bank, balance? }, ... ] }
// `bank` maps to the `profile` column (repurposed). Every entry is validated independently;
// bulk requests return a per-row result so one bad ID doesn't block the rest of the batch.
router.post('/accounts/publish', (req, res) => {
  try {
    const list = Array.isArray(req.body.accounts) ? req.body.accounts : [req.body];
    const results = [];
    for (const entry of list) {
      const { account_id, bookie, bank, balance = 0 } = entry;
      if (!account_id || !bookie || !bank) {
        results.push({ ok: false, account_id, bookie, error: 'account_id, bookie and bank are all required' });
        continue;
      }
      const idError = validateAccountId(account_id, bookie);
      if (idError) { results.push({ ok: false, account_id, bookie, error: idError }); continue; }
      try {
        const startBal = parseFloat(balance) || 0;
        const isDeposit = entry.deposit === true && startBal > 0;
        const id = db.transaction(() => {
          const newId = db.prepare(
            `INSERT INTO accounts (account_id, profile, bookie, status, balance, starting_balance, balance_checked) VALUES (?, ?, ?, 'good', ?, ?, 1)`
          ).run(account_id, bank, bookie, startBal, isDeposit ? 0 : startBal).lastInsertRowid;
          if (isDeposit) {
            db.prepare(`INSERT INTO deposits (account_id, amount, balance_after) VALUES (?, ?, ?)`).run(newId, startBal, startBal);
            db.prepare(`UPDATE banks SET starting_balance = starting_balance - ? WHERE name = ?`).run(startBal, bank);
          }
          return newId;
        })();
        results.push({ ok: true, account_id, bookie, id, deposited: isDeposit ? startBal : 0 });
      } catch (err) {
        results.push({ ok: false, account_id, bookie, error: err.message });
      }
    }
    res.json({ ok: true, results });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== BANKS ==================
// A bank's balance is a genuinely independent, directly-stored figure — NOT derived from
// account balances. It only changes via: setting/overriding it directly, a deposit (money
// leaving the bank pool into an account), a withdrawal (money returning to the pool), or a
// manual bank transaction. Bet P/L, account creation with a pre-existing float, and locking
// an account never touch it — those only ever affect the account itself.

// GET /api/ledger/banks
router.get('/banks', (req, res) => {
  try {
    const banks = db.prepare(`SELECT * FROM banks WHERE owner IS NULL OR owner = 'Jordan' ORDER BY name`).all();
    const result = banks.map(b => {
      const lockedTotal = db.prepare(`SELECT COALESCE(SUM(amount),0) t FROM locked_funds WHERE bank = ? AND COALESCE(status,'fresh') <> 'unlocked'`).get(b.name).t;
      return { name: b.name, starting_balance: b.starting_balance, remaining: b.starting_balance, locked_total: lockedTotal };
    });
    res.json({ ok: true, banks: result });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/banks — create or update a bank's starting balance
// body: { name, starting_balance }
router.post('/banks', requireAdmin, (req, res) => {
  try {
    const { name, starting_balance = 0 } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ ok: false, error: 'name required' });
    // Once a bank has its real opening balance (Money page), setting it here goes through the
    // same correction path, so the change is on record and in the error log.
    const existing = db.prepare(`SELECT * FROM banks WHERE name = ?`).get(name.trim());
    if (existing && existing.opening_at && bankLedger) {
      bankLedger.setRealBalance(existing.owner || 'Jordan', existing.name, parseFloat(starting_balance) || 0);
      return res.json({ ok: true });
    }
    db.prepare(
      `INSERT INTO banks (name, starting_balance, owner) VALUES (?, ?, 'Jordan')
       ON CONFLICT(name) DO UPDATE SET starting_balance = excluded.starting_balance`
    ).run(name.trim(), parseFloat(starting_balance) || 0);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/banks/:name — blocked if any live (non-closed, non-locked) account
// is still linked to this bank.
router.delete('/banks/:name', (req, res) => {
  try {
    const name = req.params.name;
    const liveCount = db.prepare(
      `SELECT COUNT(*) c FROM accounts WHERE profile = ? AND status NOT IN ('closed','locked')`
    ).get(name).c;
    if (liveCount > 0) {
      return res.status(409).json({ ok: false, error: `Can't delete — ${liveCount} live account(s) are still linked to this bank.` });
    }
    const entries = db.prepare(`SELECT COUNT(*) c FROM bank_entries WHERE bank = ? OR to_bank = ?`).get(name, name).c;
    if (entries > 0) return res.status(409).json({ ok: false, error: `Can't delete — this bank has ${entries} Money entr${entries === 1 ? 'y' : 'ies'}.` });
    db.prepare(`DELETE FROM banks WHERE name = ?`).run(name);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/banks/:name/rename — body: { newName }
// A bank's name is a natural key referenced across several other tables — this updates all
// of them atomically so nothing ends up pointing at the old name.
router.patch('/banks/:name/rename', (req, res) => {
  const oldName = req.params.name;
  const newName = (req.body.newName || '').trim();
  const doRename = db.transaction(() => {
    const existing = db.prepare(`SELECT 1 FROM banks WHERE name = ?`).get(oldName);
    if (!existing) throw new Error('Bank not found');
    if (newName !== oldName) {
      const clash = db.prepare(`SELECT 1 FROM banks WHERE name = ?`).get(newName);
      if (clash) throw new Error(`A bank named "${newName}" already exists`);
    }
    db.prepare(`UPDATE banks SET name = ? WHERE name = ?`).run(newName, oldName);
    db.prepare(`UPDATE accounts SET profile = ? WHERE profile = ?`).run(newName, oldName);
    db.prepare(`UPDATE bank_transactions SET bank = ? WHERE bank = ?`).run(newName, oldName);
    db.prepare(`UPDATE bank_transfers SET from_bank = ? WHERE from_bank = ?`).run(newName, oldName);
    db.prepare(`UPDATE bank_transfers SET to_bank = ? WHERE to_bank = ?`).run(newName, oldName);
    db.prepare(`UPDATE locked_funds SET bank = ? WHERE bank = ?`).run(newName, oldName);
    if (bankLedger) bankLedger.renameBank(oldName, newName);
  });
  try {
    if (!newName) return res.status(400).json({ ok: false, error: 'newName required' });
    doRename();
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// ================== BANK TRANSACTIONS ==================
// Direct money movement in/out of a bank's own pool — not via any betting account.
// Adjusts the bank's starting_balance directly, which is what "remaining" is derived from.

// GET /api/ledger/bank-transactions
router.get('/bank-transactions', requireAdmin, (req, res) => {
  try {
    const rows = db.prepare(`SELECT * FROM bank_transactions ORDER BY created_at DESC LIMIT 500`).all();
    res.json({ ok: true, transactions: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bank-transactions — body: { bank, amount, direction: 'in'|'out', reason? }
router.post('/bank-transactions', requireAdmin, (req, res) => {
  const doTransaction = db.transaction((bank, amount, direction, reason) => {
    const b = db.prepare(`SELECT * FROM banks WHERE name = ?`).get(bank);
    if (!b) throw new Error('Bank not found');
    const delta = direction === 'in' ? amount : -amount;
    db.prepare(`UPDATE banks SET starting_balance = starting_balance + ? WHERE name = ?`).run(delta, bank);
    const info = db.prepare(`INSERT INTO bank_transactions (bank, amount, direction, reason) VALUES (?, ?, ?, ?)`).run(bank, amount, direction, reason || '');
    return info.lastInsertRowid;
  });
  try {
    const { bank, amount, direction, reason } = req.body;
    const amt = parseFloat(amount);
    if (!bank) return res.status(400).json({ ok: false, error: 'bank required' });
    if (!(amt > 0)) return res.status(400).json({ ok: false, error: 'amount must be a positive number' });
    if (!['in', 'out'].includes(direction)) return res.status(400).json({ ok: false, error: 'direction must be in or out' });
    const id = doTransaction(bank, amt, direction, reason);
    res.json({ ok: true, id });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/bank-transactions/:id — undoes it: reverses the balance adjustment
// (opposite direction of the original) and removes the record.
router.delete('/bank-transactions/:id', requireAdmin, (req, res) => {
  const doUndo = db.transaction((id) => {
    const txn = db.prepare(`SELECT * FROM bank_transactions WHERE id = ?`).get(id);
    if (!txn) throw new Error('Transaction not found');
    const delta = txn.direction === 'in' ? -txn.amount : txn.amount;
    db.prepare(`UPDATE banks SET starting_balance = starting_balance + ? WHERE name = ?`).run(delta, txn.bank);
    db.prepare(`DELETE FROM bank_transactions WHERE id = ?`).run(id);
  });
  try {
    doUndo(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/bank-transactions/:id — corrects the amount. Reverses the old delta and
// applies the new one, rather than assuming a wholesale re-derivation.
router.patch('/bank-transactions/:id', requireAdmin, (req, res) => {
  const doEdit = db.transaction((id, newAmount) => {
    const txn = db.prepare(`SELECT * FROM bank_transactions WHERE id = ?`).get(id);
    if (!txn) throw new Error('Transaction not found');
    const oldDelta = txn.direction === 'in' ? txn.amount : -txn.amount;
    const newDelta = txn.direction === 'in' ? newAmount : -newAmount;
    db.prepare(`UPDATE banks SET starting_balance = starting_balance - ? + ? WHERE name = ?`).run(oldDelta, newDelta, txn.bank);
    db.prepare(`UPDATE bank_transactions SET amount = ? WHERE id = ?`).run(newAmount, id);
  });
  try {
    const newAmount = parseFloat(req.body.amount);
    if (!(newAmount > 0)) return res.status(400).json({ ok: false, error: 'amount must be a positive number' });
    doEdit(req.params.id, newAmount);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// ================== BANK TRANSFERS (money between two banks on the site) ==================
router.get('/bank-transfers', requireAdmin, (req, res) => {
  try {
    const rows = db.prepare(`SELECT * FROM bank_transfers ORDER BY created_at DESC LIMIT 500`).all();
    res.json({ ok: true, transfers: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bank-transfers — body: { from_bank, to_bank, amount }
router.post('/bank-transfers', requireAdmin, (req, res) => {
  const doTransfer = db.transaction((fromBank, toBank, amount) => {
    const from = db.prepare(`SELECT * FROM banks WHERE name = ?`).get(fromBank);
    if (!from) throw new Error('Sending bank not found');
    const to = db.prepare(`SELECT * FROM banks WHERE name = ?`).get(toBank);
    if (!to) throw new Error('Receiving bank not found');
    db.prepare(`UPDATE banks SET starting_balance = starting_balance - ? WHERE name = ?`).run(amount, fromBank);
    db.prepare(`UPDATE banks SET starting_balance = starting_balance + ? WHERE name = ?`).run(amount, toBank);
    const info = db.prepare(`INSERT INTO bank_transfers (from_bank, to_bank, amount) VALUES (?, ?, ?)`).run(fromBank, toBank, amount);
    return info.lastInsertRowid;
  });
  try {
    const { from_bank, to_bank, amount } = req.body;
    const amt = parseFloat(amount);
    if (!from_bank || !to_bank) return res.status(400).json({ ok: false, error: 'both banks are required' });
    if (from_bank === to_bank) return res.status(400).json({ ok: false, error: 'sending and receiving bank must be different' });
    if (!(amt > 0)) return res.status(400).json({ ok: false, error: 'amount must be a positive number' });
    const id = doTransfer(from_bank, to_bank, amt);
    res.json({ ok: true, id });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/bank-transfers/:id — reverses both sides of the transfer atomically
// and removes the record.
router.delete('/bank-transfers/:id', requireAdmin, (req, res) => {
  const doUndo = db.transaction((id) => {
    const t = db.prepare(`SELECT * FROM bank_transfers WHERE id = ?`).get(id);
    if (!t) throw new Error('Transfer not found');
    db.prepare(`UPDATE banks SET starting_balance = starting_balance + ? WHERE name = ?`).run(t.amount, t.from_bank);
    db.prepare(`UPDATE banks SET starting_balance = starting_balance - ? WHERE name = ?`).run(t.amount, t.to_bank);
    db.prepare(`DELETE FROM bank_transfers WHERE id = ?`).run(id);
  });
  try {
    doUndo(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/bank-transfers/:id — corrects the amount, adjusting both banks by the
// difference in the correct opposite directions.
router.patch('/bank-transfers/:id', requireAdmin, (req, res) => {
  const doEdit = db.transaction((id, newAmount) => {
    const t = db.prepare(`SELECT * FROM bank_transfers WHERE id = ?`).get(id);
    if (!t) throw new Error('Transfer not found');
    const diff = newAmount - t.amount;
    db.prepare(`UPDATE banks SET starting_balance = starting_balance - ? WHERE name = ?`).run(diff, t.from_bank);
    db.prepare(`UPDATE banks SET starting_balance = starting_balance + ? WHERE name = ?`).run(diff, t.to_bank);
    db.prepare(`UPDATE bank_transfers SET amount = ? WHERE id = ?`).run(newAmount, id);
  });
  try {
    const newAmount = parseFloat(req.body.amount);
    if (!(newAmount > 0)) return res.status(400).json({ ok: false, error: 'amount must be a positive number' });
    doEdit(req.params.id, newAmount);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/accounts/:id — update status, note, label, account_name, and/or balance
// body: { status?, note?, label?, account_name?, balance? }
// `balance` is a direct manual override (e.g. setting a real starting balance on an account
// that already had funds when it was first added) — it does not create a deposit/withdrawal
// record, it just sets the number directly.
// `closed_at` is managed automatically here, not passed in: stamped when status becomes
// 'closed', cleared when it becomes anything else (e.g. restored from the archive).
router.patch('/accounts/:id', (req, res) => {
  const doUpdate = db.transaction((id, status, note, label, account_name, balance, username) => {
    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(id);
    if (!account) throw new Error('Account not found');
    let closedAt = undefined; // undefined = don't touch
    if (status === 'closed') closedAt = new Date().toISOString();
    else if (status) closedAt = null; // any other explicit status clears it
    db.prepare(
      `UPDATE accounts SET status = COALESCE(?, status), note = COALESCE(?, note), label = COALESCE(?, label), account_name = COALESCE(?, account_name), balance = COALESCE(?, balance), closed_at = CASE WHEN ? THEN ? ELSE closed_at END, updated_at = datetime('now') WHERE id = ?`
    ).run(status ?? null, note ?? null, label ?? null, account_name ?? null, (typeof balance === 'number' ? balance : null), closedAt !== undefined ? 1 : 0, closedAt ?? null, id);
    if (typeof balance === 'number' && balance !== account.balance) {
      db.prepare(`INSERT INTO manual_adjustments (account_id, old_balance, new_balance, delta, created_by) VALUES (?, ?, ?, ?, ?)`)
        .run(id, account.balance, balance, balance - account.balance, username || null);
    }
    return db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(id);
  });
  try {
    const { status, note, label, account_name, balance } = req.body;
    if (typeof balance === 'number' && balance < 0) return res.status(400).json({ ok: false, error: 'Balance cannot be set below £0' });
    const updated = doUpdate(req.params.id, status, note, label, account_name, balance, req.username);
    if (typeof req.body.freeze_gubbed === 'boolean') {
      db.prepare(`UPDATE accounts SET freeze_gubbed = ?, updated_at = datetime('now') WHERE id = ?`).run(req.body.freeze_gubbed ? 1 : 0, req.params.id);
      updated.freeze_gubbed = req.body.freeze_gubbed ? 1 : 0;
    }
    if (typeof req.body.balance_checked === 'boolean') {
      db.prepare(`UPDATE accounts SET balance_checked = ? WHERE id = ?`).run(req.body.balance_checked ? 1 : 0, req.params.id);
      updated.balance_checked = req.body.balance_checked ? 1 : 0;
    }
    res.json({ ok: true, account: updated });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/accounts/recently-closed — accounts marked Finished within the last 7 days,
// for the undo window. Uses closed_at specifically, not updated_at (which unrelated edits
// like deposits also touch).
router.get('/accounts/recently-closed', (req, res) => {
  try {
    const rows = db.prepare(
      `SELECT * FROM accounts WHERE status = 'closed' AND closed_at >= datetime('now','-7 days') ORDER BY closed_at DESC`
    ).all();
    res.json({ ok: true, accounts: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/accounts/:id/lock — moves the account's current live balance into
// Locked Funds and zeroes the account's balance. Does not close/finish the account.
router.post('/accounts/:id/lock', (req, res) => {
  const doLock = db.transaction((accountId) => {
    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(accountId);
    if (!account) throw new Error('Account not found');
    if (!(account.balance > 0)) throw new Error('No live balance to lock');
    db.prepare(`INSERT INTO locked_funds (account_code, bookie, bank, amount, source, linked_account_id) VALUES (?, ?, ?, ?, 'account_locked', ?)`)
      .run(account.account_id, account.bookie, account.profile, account.balance, accountId);
    db.prepare(`UPDATE accounts SET balance = 0, status = 'locked', updated_at = datetime('now') WHERE id = ?`).run(accountId);
    return account.balance;
  });
  try {
    const lockedAmount = doLock(req.params.id);
    res.json({ ok: true, lockedAmount });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// Locked Funds review process (2026-10-16): fresh -> in_progress (notes) -> unlocked | irrecoverable.
// Unlocked rows are KEPT (status 'unlocked') so the page can show a running total; every money
// total that treats locked_funds as "gone" (balance-integrity, banks.locked_total) excludes them.
const LF_STATUSES = ['fresh', 'in_progress', 'unlocked', 'irrecoverable'];

function lfLoad(id) {
  const lf = db.prepare(`SELECT * FROM locked_funds WHERE id = ?`).get(id);
  if (!lf) throw new Error('Locked funds record not found');
  if (lf.status === 'unlocked') throw new Error('Already unlocked');
  return lf;
}
function lfMarkUnlocked(id, user) {
  db.prepare(`UPDATE locked_funds SET status = 'unlocked', status_at = datetime('now'), status_by = ? WHERE id = ?`).run(user || null, id);
}

// 'account_locked': restores the exact original account — adds the amount back to its balance
// and sets its status back to 'good' (reappearing on Live Accounts).
function lfUnlockAccount(lf, user) {
  if (lf.source !== 'account_locked' || !lf.linked_account_id) throw new Error('This entry has no linked account to restore');
  const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(lf.linked_account_id);
  if (!account) throw new Error('Original account no longer exists');
  db.prepare(`UPDATE accounts SET balance = balance + ?, status = 'good', updated_at = datetime('now') WHERE id = ?`).run(lf.amount, lf.linked_account_id);
  lfMarkUnlocked(lf.id, user);
}

// 'confiscated_withdrawal': the bookie decided to pay out after all — recreates a pending
// withdrawal for the same amount. No account balance change here — it's already reflecting the
// deduction from when this withdrawal was originally requested. The bank is deliberately NOT
// touched — if the recreated withdrawal later gets confirmed, that step credits the bank then.
function lfRecoverWithdrawal(lf, user) {
  if (lf.source !== 'confiscated_withdrawal' || !lf.linked_account_id) throw new Error('This entry has no linked account to recover to');
  const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(lf.linked_account_id);
  if (!account) throw new Error('Original account no longer exists');
  if (account.status === 'closed') throw new Error('Original account is Finished — cannot recreate a pending withdrawal against it');
  const info = db.prepare(`INSERT INTO withdrawals (account_id, amount, balance_after, status) VALUES (?, ?, ?, 'pending')`)
    .run(lf.linked_account_id, lf.amount, account.balance);
  lfMarkUnlocked(lf.id, user);
  return info.lastInsertRowid;
}

// POST /api/ledger/locked-funds/:id/unlock — the "Unlocked" button, for either source.
router.post('/locked-funds/:id/unlock', (req, res) => {
  const doUnlock = db.transaction((id) => {
    const lf = lfLoad(id);
    if (lf.source === 'confiscated_withdrawal') return { withdrawalId: lfRecoverWithdrawal(lf, req.username) };
    lfUnlockAccount(lf, req.username);
    return {};
  });
  try {
    res.json({ ok: true, ...doUnlock(req.params.id) });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/locked-funds/:id/recover — confiscated withdrawals only (older clients).
router.post('/locked-funds/:id/recover', (req, res) => {
  const doRecover = db.transaction((id) => lfRecoverWithdrawal(lfLoad(id), req.username));
  try {
    const withdrawalId = doRecover(req.params.id);
    res.json({ ok: true, withdrawalId });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/locked-funds/:id/status { status: 'in_progress'|'irrecoverable', note? }
// No money moves — irrecoverable money was already out of live tracking while locked.
router.post('/locked-funds/:id/status', (req, res) => {
  const status = (req.body || {}).status;
  const note = String((req.body || {}).note || '').trim();
  if (!['in_progress', 'irrecoverable'].includes(status)) return res.status(400).json({ ok: false, error: 'Invalid status' });
  const doStatus = db.transaction((id) => {
    lfLoad(id);
    db.prepare(`UPDATE locked_funds SET status = ?, status_at = datetime('now'), status_by = ? WHERE id = ?`).run(status, req.username || null, id);
    if (note) db.prepare(`INSERT INTO locked_fund_notes (locked_fund_id, note, author) VALUES (?, ?, ?)`).run(id, note, req.username || null);
  });
  try {
    doStatus(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/locked-funds/:id/notes { note }
router.post('/locked-funds/:id/notes', (req, res) => {
  const note = String((req.body || {}).note || '').trim();
  if (!note) return res.status(400).json({ ok: false, error: 'Note is empty' });
  try {
    if (!db.prepare(`SELECT id FROM locked_funds WHERE id = ?`).get(req.params.id)) throw new Error('Locked funds record not found');
    db.prepare(`INSERT INTO locked_fund_notes (locked_fund_id, note, author) VALUES (?, ?, ?)`).run(req.params.id, note, req.username || null);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/locked-funds/:id — simple removal, no side effects on any account.
router.delete('/locked-funds/:id', (req, res) => {
  try {
    db.prepare(`DELETE FROM locked_fund_notes WHERE locked_fund_id = ?`).run(req.params.id);
    db.prepare(`DELETE FROM locked_funds WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/locked-funds — every entry (all statuses) with its notes, oldest first.
router.get('/locked-funds', (req, res) => {
  try {
    const rows = db.prepare(`SELECT * FROM locked_funds ORDER BY created_at DESC`).all();
    const notes = db.prepare(`SELECT * FROM locked_fund_notes ORDER BY created_at, id`).all();
    const byLf = new Map();
    notes.forEach(n => { if (!byLf.has(n.locked_fund_id)) byLf.set(n.locked_fund_id, []); byLf.get(n.locked_fund_id).push(n); });
    rows.forEach(r => { if (!LF_STATUSES.includes(r.status)) r.status = 'fresh'; r.notes = byLf.get(r.id) || []; });
    res.json({ ok: true, locked: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/accounts/:id — single account detail (for the click-to-expand cell)
router.get('/accounts/:id', (req, res) => {
  try {
    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(req.params.id);
    if (!account) return res.status(404).json({ ok: false, error: 'Account not found' });
    account.open_stake = openStakeFor(account.id);
    res.json({ ok: true, account });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/accounts/:id/notes
// GET /api/ledger/accounts/:id/full-transactions?month=YYYY-MM or ?date=YYYY-MM-DD
//   &type=deposits|withdrawals|bets — optional, combinable with month/date
// Every event that's ever moved this account's balance by a penny, in one unified list:
// deposits, withdrawals (deducted at request time under the current model, so shown
// regardless of pending/confirmed status), bet placement (stake leaving), bet settlement
// (credit back), and a withdrawal being reversed (the refund back to the account). Free-bet
// /Casino nominal-stake legs are correctly excluded from the placement event, matching how
// they never touch real balance anywhere else in the app.
//
// Running balance is computed working backwards from the account's current, trusted live
// balance — anchored to a known-correct number rather than summed forward from an
// arbitrary starting point, which could drift if any historical data is incomplete.
router.get('/accounts/:id/full-transactions', (req, res) => {
  try {
    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(req.params.id);
    if (!account) return res.status(404).json({ ok: false, error: 'Account not found' });

    const events = [];

    db.prepare(`SELECT * FROM deposits WHERE account_id = ?`).all(req.params.id).forEach(d => {
      events.push({ date: d.date, type: 'Deposit', amount: d.amount, odds: null, stake: null, betType: null, sourceType: 'deposit', sourceId: d.id });
    });

    db.prepare(`SELECT * FROM withdrawals WHERE account_id = ?`).all(req.params.id).forEach(w => {
      events.push({ date: w.date, type: 'Withdrawal', amount: -w.amount, odds: null, stake: null, betType: null, sourceType: 'withdrawal', sourceId: w.id, alreadyReversed: w.status === 'reversed' });
      if (w.status === 'reversed' && w.reversed_at) {
        events.push({ date: w.reversed_at, type: 'Withdrawal reversed', amount: w.amount, odds: null, stake: null, betType: null, sourceType: null, sourceId: null });
      }
    });

    db.prepare(`SELECT * FROM manual_adjustments WHERE account_id = ?`).all(req.params.id).forEach(a => {
      events.push({ date: a.date, type: 'Manual adjustment', amount: a.delta, odds: null, stake: null, betType: null, sourceType: 'manual_adjustment', sourceId: a.id });
    });

    const legs = db.prepare(
      `SELECT bl.*, b.date AS bet_date, b.settled_at, b.bet_type, b.fields
       FROM bet_legs bl JOIN bets b ON b.id = bl.bet_id WHERE bl.account_id = ?`
    ).all(req.params.id);
    legs.forEach(leg => {
      const fields = JSON.parse(leg.fields);
      const freeBet = hasNoRealStake(leg.bet_type, fields);
      const odds = typeof fields.Odds === 'number' ? fields.Odds : null;
      if (!freeBet) {
        events.push({ date: leg.bet_date, type: 'Bet placed', amount: -leg.stake, odds, stake: leg.stake, betType: leg.bet_type, sourceType: 'bet', sourceId: leg.bet_id });
      }
      if (leg.settled && leg.settled_at) {
        const stakeComponent = freeBet ? 0 : leg.stake;
        const creditBack = stakeComponent + (leg.leg_pl || 0);
        events.push({ date: leg.settled_at, type: 'Bet settled', amount: creditBack, odds, stake: leg.stake, betType: leg.bet_type, sourceType: 'bet_settlement', sourceId: leg.bet_id });
      }
    });

    events.sort((a, b) => new Date(b.date) - new Date(a.date));

    let running = account.balance;
    events.forEach(e => {
      e.balanceAfter = +running.toFixed(2);
      running = +(running - e.amount).toFixed(2);
    });

    const { month, date, type } = req.query;
    let filtered = events;
    if (date) filtered = events.filter(e => e.date.slice(0, 10) === date);
    else if (month) filtered = events.filter(e => e.date.slice(0, 7) === month);

    // Optional transaction-type filter, combinable with the month/date filter above.
    const TYPE_GROUPS = {
      deposits: ['Deposit'],
      withdrawals: ['Withdrawal', 'Withdrawal reversed'],
      bets: ['Bet placed', 'Bet settled'],
    };
    if (type && TYPE_GROUPS[type]) filtered = filtered.filter(e => TYPE_GROUPS[type].includes(e.type));

    res.json({ ok: true, transactions: filtered.slice(0, 50), totalMatching: filtered.length });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/manual-adjustments/:id — reverses the account balance change and
// removes the log row entirely, same "undo and delete the record" pattern as reversing a
// deposit or withdrawal.
// GET /api/ledger/manual-adjustments — every manual balance override across every account,
// most recent first. Powers the dedicated Manual Adjustment Log page.
router.get('/manual-adjustments', requireJordan, (req, res) => {
  try {
    const rows = db.prepare(
      `SELECT ma.*, a.account_id AS card_id, a.bookie
       FROM manual_adjustments ma JOIN accounts a ON a.id = ma.account_id
       ORDER BY ma.date DESC LIMIT 500`
    ).all();
    res.json({ ok: true, adjustments: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== MONEY (own banks — Jordan and Kieran, separately) ==================
// bank-ledger.js: transfers between own banks, to someone else, money in / out by category,
// "set real balance". Everything is scoped to the logged-in user's own banks.
const bankLedger = (() => {
  try { return require('./bank-ledger'); }
  catch (e) { console.error('[money] bank-ledger not loaded:', e.message); return null; }
})();
function requireBankUser(req, res, next) {
  if (!bankLedger || !bankLedger.BANK_USERS.includes(req.username)) return res.status(403).json({ ok: false, error: 'Not available.' });
  next();
}
const moneyTry = fn => (req, res) => {
  try { res.json({ ok: true, ...(fn(req) || {}) }); }
  catch (err) { res.status(400).json({ ok: false, error: err.message }); }
};
router.get('/money', requireBankUser, moneyTry(req => ({
  banks: bankLedger.listBanks(req.username),
  cards: bankLedger.listCards(req.username),
  quickAdds: bankLedger.listQuickAdds(req.username),
  categories: bankLedger.listCategories(req.username, req.query.inactive === '1'),
  people: bankLedger.people(req.username),
  errors: balanceIntegrity ? balanceIntegrity.summary(req.username, 'banks') : null,
})));
// Net assets tab: Jordan only (the manual lines and debts aren't split by owner).
router.get('/money/net-assets', requireBankUser, (req, res) => {
  if (req.username !== 'Jordan') return res.status(403).json({ ok: false, error: 'Not available.' });
  try { res.json({ ok: true, ...computeBankrollFigures() }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});
router.get('/money/entries', requireBankUser, moneyTry(req => ({ entries: bankLedger.listEntries(req.username, req.query) })));
router.post('/money/entries', requireBankUser, moneyTry(req => ({ entry: bankLedger.addEntry(req.username, req.body || {}) })));
router.patch('/money/entries/:id', requireBankUser, moneyTry(req => { bankLedger.editEntry(req.username, Number(req.params.id), req.body || {}); }));
router.delete('/money/entries/:id', requireBankUser, moneyTry(req => { bankLedger.deleteEntry(req.username, Number(req.params.id)); }));
router.post('/money/banks', requireBankUser, moneyTry(req => { bankLedger.addBank(req.username, req.body && req.body.name); }));
router.post('/money/banks/:name/real-balance', requireBankUser, moneyTry(req => {
  const actual = parseFloat(req.body && req.body.actual);
  if (isNaN(actual)) throw new Error('Enter the balance the bank shows');
  return { result: bankLedger.setRealBalance(req.username, req.params.name, actual) };
}));
router.post('/money/cards', requireBankUser, moneyTry(req => { bankLedger.addCard(req.username, req.body && req.body.name, req.body && req.body.owed); }));
router.post('/money/cards/:name/owed', requireBankUser, moneyTry(req => ({ result: bankLedger.setCardOwed(req.username, req.params.name, req.body && req.body.owed) })));
router.delete('/money/cards/:name', requireBankUser, moneyTry(req => { bankLedger.removeCard(req.username, req.params.name); }));
router.post('/money/quick-adds', requireBankUser, moneyTry(req => ({ id: bankLedger.addQuickAdd(req.username, req.body || {}) })));
router.delete('/money/quick-adds/:id', requireBankUser, moneyTry(req => { bankLedger.deleteQuickAdd(req.username, Number(req.params.id)); }));
router.get('/money/report', requireBankUser, moneyTry(req => ({ report: bankLedger.report(req.username, req.query.months) })));
router.post('/money/categories', requireBankUser, moneyTry(req => ({ id: bankLedger.addCategory(req.username, req.body || {}) })));
router.patch('/money/categories/:id', requireBankUser, moneyTry(req => { bankLedger.editCategory(req.username, Number(req.params.id), req.body || {}); }));
// Bank statement matching (statements.js), scoped to the logged-in user's own banks and cards.
const statements = (() => {
  try { return require('./statements'); }
  catch (e) { console.error('[money] statements not loaded:', e.message); return null; }
})();
router.get('/money/statements', requireBankUser, moneyTry(req => ({ review: statements.review(req.username, req.query.account) })));
router.post('/money/statements', requireBankUser, moneyTry(req => ({ result: statements.importLines(req.username, req.body && req.body.account, req.body && req.body.rows) })));
router.post('/money/statements/lines/:id', requireBankUser, moneyTry(req => { statements.lineAction(req.username, req.params.id, req.body || {}); }));
router.get('/money/errors', requireBankUser, moneyTry(req => ({
  summary: balanceIntegrity.summary(req.username, 'banks'),
  rows: balanceIntegrity.listErrors(req.query.status, 500, req.username, 'banks'),
})));
router.patch('/money/errors/:id', requireBankUser, moneyTry(req => {
  if (!balanceIntegrity.setReason(Number(req.params.id), req.body && req.body.reason, req.username)) throw new Error('Row not found');
}));

// ================== ACCOUNT BALANCE ERROR LOG (2026-10-08, Jordan only) ==================
// Background check in balance-integrity.js: logs a row whenever an account's live balance stops
// matching its own history, or a settled bet's P/L doesn't fit its stake and odds. Each row can
// be given a reason.
const balanceIntegrity = (() => {
  try { const m = require('./balance-integrity'); m.start(); return m; }
  catch (e) { console.error('[balance-errors] balance-integrity not loaded:', e.message); return null; }
})();

// GET /api/ledger/balance-errors?status=open|explained|all
router.get('/balance-errors', requireJordan, (req, res) => {
  if (!balanceIntegrity) return res.json({ ok: false, error: 'Balance check not loaded' });
  try { res.json({ ok: true, summary: balanceIntegrity.summary('Jordan', 'accounts'), rows: balanceIntegrity.listErrors(req.query.status, 500, 'Jordan', 'accounts') }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/balance-errors/:id — body: { reason } (empty clears it, back to unexplained)
router.patch('/balance-errors/:id', requireJordan, (req, res) => {
  if (!balanceIntegrity) return res.json({ ok: false, error: 'Balance check not loaded' });
  try {
    const changed = balanceIntegrity.setReason(Number(req.params.id), req.body && req.body.reason, req.username);
    res.json({ ok: !!changed });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/balance-errors/run — run the check now rather than waiting for the timer.
router.post('/balance-errors/run', requireJordan, (req, res) => {
  if (!balanceIntegrity) return res.json({ ok: false, error: 'Balance check not loaded' });
  try { res.json({ ok: true, result: balanceIntegrity.runCheck() }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.delete('/manual-adjustments/:id', (req, res) => {
  const doReverse = db.transaction((id) => {
    const adj = db.prepare(`SELECT * FROM manual_adjustments WHERE id = ?`).get(id);
    if (!adj) throw new Error('Adjustment not found');
    db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(adj.delta, adj.account_id);
    db.prepare(`DELETE FROM manual_adjustments WHERE id = ?`).run(id);
  });
  try {
    doReverse(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/accounts/:id/open-bets — powers the Settlement tab on the account modal.
// Non-Casino open bets get full detail (date, type, fields, odds, stake) for settling
// directly from here. Casino is handled separately — since it settles automatically once
// its balance fields are filled in rather than through a normal Settle action, there's
// nothing meaningful to show per-bet here — just a count of how many are still unfinished.
router.get('/accounts/:id/open-bets', (req, res) => {
  try {
    const rows = db.prepare(
      `SELECT b.id, b.bet_type, b.date, b.fields, b.total_stake, bl.stake
       FROM bet_legs bl JOIN bets b ON b.id = bl.bet_id
       WHERE bl.account_id = ? AND bl.settled = 0 AND b.bet_type NOT IN ('Casino', 'Casino (Personal)')
       ORDER BY b.date DESC`
    ).all(req.params.id);
    const openBets = rows.map(r => ({ id: r.id, bet_type: r.bet_type, date: r.date, stake: r.stake, total_stake: r.total_stake, fields: JSON.parse(r.fields) }));

    const casinoUnfinishedCount = db.prepare(
      `SELECT COUNT(*) AS n FROM bets WHERE id IN (SELECT bet_id FROM bet_legs WHERE account_id = ?) AND bet_type IN ('Casino', 'Casino (Personal)') AND result = 'open'`
    ).get(req.params.id).n;

    res.json({ ok: true, openBets, casinoUnfinishedCount });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.get('/accounts/:id/notes', (req, res) => {
  try {
    const notes = db.prepare(`SELECT * FROM account_notes WHERE account_id = ? ORDER BY created_at DESC`).all(req.params.id);
    res.json({ ok: true, notes });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/accounts/:id/notes — body: { text }
router.post('/accounts/:id/notes', (req, res) => {
  try {
    const text = (req.body.text || '').trim();
    if (!text) return res.status(400).json({ ok: false, error: 'Note text is required' });
    const info = db.prepare(`INSERT INTO account_notes (account_id, text) VALUES (?, ?)`).run(req.params.id, text);
    res.json({ ok: true, id: info.lastInsertRowid });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/account-notes/:id
router.delete('/account-notes/:id', (req, res) => {
  try {
    db.prepare(`DELETE FROM account_notes WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/account-notes/:id — body: { text }
router.patch('/account-notes/:id', (req, res) => {
  try {
    const text = (req.body.text || '').trim();
    if (!text) return res.status(400).json({ ok: false, error: 'Note text is required' });
    db.prepare(`UPDATE account_notes SET text = ? WHERE id = ?`).run(text, req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/accounts/:id — removes the account and clears its cell on the Sheet.
// Does not delete any related bets/deposits/withdrawals history — those stay in place,
// just no longer linked to a visible account row.
// DELETE /api/ledger/accounts/:id — a true hard delete, for correcting a mistaken entry
// (wrong ID/bookie/bank typed in). No Sheet involvement — Account Entry never wrote to a
// Sheet in the first place. This is deliberately different from marking an account
// Finished (which keeps the row for ID-uniqueness/counting) — a deleted row is gone, and
// its ID becomes reusable again since it was never really "used".
router.delete('/accounts/:id', async (req, res) => {
  try {
    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(req.params.id);
    if (!account) return res.status(404).json({ ok: false, error: 'Account not found' });

    const depositCount = db.prepare(`SELECT COUNT(*) c FROM deposits WHERE account_id = ?`).get(req.params.id).c;
    const withdrawalCount = db.prepare(`SELECT COUNT(*) c FROM withdrawals WHERE account_id = ?`).get(req.params.id).c;
    const betLegCount = db.prepare(`SELECT COUNT(*) c FROM bet_legs WHERE account_id = ?`).get(req.params.id).c;

    if (depositCount || withdrawalCount || betLegCount) {
      const parts = [];
      if (depositCount) parts.push(`${depositCount} deposit${depositCount>1?'s':''}`);
      if (withdrawalCount) parts.push(`${withdrawalCount} withdrawal${withdrawalCount>1?'s':''}`);
      if (betLegCount) parts.push(`${betLegCount} bet${betLegCount>1?'s':''}`);
      return res.status(409).json({
        ok: false,
        error: `Can't delete — this account has ${parts.join(', ')} attached, so it wasn't really "entered in error". Reverse the deposit/withdrawal(s) first if you genuinely want it gone, or use "Mark as Finished" instead if the activity is real.`
      });
    }

    db.prepare(`DELETE FROM account_notes WHERE account_id = ?`).run(req.params.id);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== DEPOSITS / WITHDRAWALS ==================

// POST /api/ledger/accounts/:id/deposit — body: { amount }
router.post('/accounts/:id/deposit', (req, res) => {
  const applyDeposit = db.transaction((accountId, amount) => {
    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(accountId);
    if (!account) throw new Error('Account not found');
    const newBalance = account.balance + amount;
    db.prepare(`UPDATE accounts SET balance = ?, updated_at = datetime('now') WHERE id = ?`).run(newBalance, accountId);
    if (account.profile) db.prepare(`UPDATE banks SET starting_balance = starting_balance - ? WHERE name = ?`).run(amount, account.profile);
    const info = db.prepare(`INSERT INTO deposits (account_id, amount, balance_after) VALUES (?, ?, ?)`).run(accountId, amount, newBalance);
    return { newBalance, id: info.lastInsertRowid };
  });
  try {
    const amount = parseFloat(req.body.amount);
    if (!(amount > 0)) return res.status(400).json({ ok: false, error: 'amount must be a positive number' });
    const { newBalance, id } = applyDeposit(req.params.id, amount);
    res.json({ ok: true, balance: newBalance, id });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/accounts/:id/withdraw — creates a pending withdrawal. The account's live
// balance is deducted immediately (the money is no longer available to bet with), but the
// bank isn't credited until the withdrawal is confirmed as actually landed.
router.post('/accounts/:id/withdraw', (req, res) => {
  const createPending = db.transaction((accountId, amount) => {
    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(accountId);
    if (!account) throw new Error('Account not found');
    // No floor at £0 — the site's shown balance can legitimately be stale (e.g. an unsettled
    // winning bet the account's real balance already reflects but the site doesn't yet), so a
    // withdrawal larger than the shown balance is allowed to go negative here rather than being
    // silently capped at 0. It self-corrects once the bet is settled and the balance updates.
    const newBalance = account.balance - amount;
    db.prepare(`UPDATE accounts SET balance = ?, updated_at = datetime('now') WHERE id = ?`).run(newBalance, accountId);
    const info = db.prepare(`INSERT INTO withdrawals (account_id, amount, balance_after, status) VALUES (?, ?, ?, 'pending')`).run(accountId, amount, newBalance);
    return { newBalance, id: info.lastInsertRowid };
  });
  try {
    const amount = parseFloat(req.body.amount);
    if (!(amount > 0)) return res.status(400).json({ ok: false, error: 'amount must be a positive number' });
    const { newBalance, id } = createPending(req.params.id, amount);
    res.json({ ok: true, balance: newBalance, id });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/withdrawals/:id/notes { note } — an empty note clears it.
router.post('/withdrawals/:id/notes', (req, res) => {
  const note = String((req.body || {}).note || '').trim().slice(0, 2000);
  try {
    const r = db.prepare(`UPDATE withdrawals SET notes = ? WHERE id = ?`).run(note || null, req.params.id);
    if (!r.changes) return res.status(404).json({ ok: false, error: 'Withdrawal not found' });
    res.json({ ok: true, note });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/withdrawals/:id/confirm — marks a withdrawal as verified in the bank.
// The account side already happened at request time — this only credits the bank.
router.patch('/withdrawals/:id/confirm', requireAdmin, (req, res) => {
  const doConfirm = db.transaction((id) => {
    const w = db.prepare(`SELECT wd.*, a.profile FROM withdrawals wd JOIN accounts a ON a.id = wd.account_id WHERE wd.id = ?`).get(id);
    if (!w) throw new Error('Withdrawal not found');
    if (w.status === 'confirmed') return; // already confirmed — don't double-apply
    if (w.profile) db.prepare(`UPDATE banks SET starting_balance = starting_balance + ? WHERE name = ?`).run(w.amount, w.profile);
    db.prepare(`UPDATE withdrawals SET status = 'confirmed', confirmed_at = datetime('now') WHERE id = ?`).run(id);
  });
  try {
    doConfirm(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/withdrawals/:id/unconfirm — undoes a Confirm (2026-12-13): back to pending, and
// the bank credit comes off again. The account side is untouched, as it was by Confirm.
router.post('/withdrawals/:id/unconfirm', requireAdmin, (req, res) => {
  const doUnconfirm = db.transaction((id) => {
    const w = db.prepare(`SELECT wd.*, a.profile FROM withdrawals wd JOIN accounts a ON a.id = wd.account_id WHERE wd.id = ?`).get(id);
    if (!w) throw new Error('Withdrawal not found');
    if (w.status !== 'confirmed') throw new Error('That withdrawal is not confirmed');
    if (w.profile) db.prepare(`UPDATE banks SET starting_balance = starting_balance - ? WHERE name = ?`).run(w.amount, w.profile);
    db.prepare(`UPDATE withdrawals SET status = 'pending', confirmed_at = NULL WHERE id = ?`).run(id);
  });
  try {
    doUnconfirm(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/withdrawals/:id — removes the record.
router.delete('/withdrawals/:id', async (req, res) => {
  try {
    const w = db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(req.params.id);
    if (!w) return res.status(404).json({ ok: false, error: 'Withdrawal not found' });
    db.prepare(`DELETE FROM withdrawals WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/withdrawals/:id/reverse — for one added in error. The account was
// deducted at request time regardless of status, so that's always undone here. The bank
// side is only undone if it was confirmed, since that's the only point it was ever credited.
// Soft-deletes (status -> 'reversed') rather than removing the row entirely, so there's a
// genuine record of it for the account's transaction history.
router.post('/withdrawals/:id/reverse', async (req, res) => {
  const doReverse = db.transaction((id) => {
    const w = db.prepare(`SELECT w.*, a.profile FROM withdrawals w JOIN accounts a ON a.id = w.account_id WHERE w.id = ?`).get(id);
    if (!w) throw new Error('Withdrawal not found');
    if (w.status === 'reversed') throw new Error('Already reversed');
    db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`).run(w.amount, w.account_id);
    if (w.status === 'confirmed' && w.profile) {
      db.prepare(`UPDATE banks SET starting_balance = starting_balance - ? WHERE name = ?`).run(w.amount, w.profile);
    }
    db.prepare(`UPDATE withdrawals SET status = 'reversed', reversed_at = datetime('now') WHERE id = ?`).run(id);
    return w;
  });
  try {
    doReverse(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/withdrawals/:id/confiscate — the bookie refused to pay out a pending
// withdrawal. Moves the amount into Locked Funds (for record-keeping) and removes the
// withdrawal from Pending. The account was already deducted at request time, so for a
// pending withdrawal nothing further happens to it — it stays deducted, matching the money
// genuinely being gone. The bank is untouched, since the money never reached it.
router.post('/withdrawals/:id/confiscate', async (req, res) => {
  const doConfiscate = db.transaction((id) => {
    const w = db.prepare(`SELECT w.*, a.account_id AS account_code, a.bookie AS acct_bookie, a.profile AS bank FROM withdrawals w JOIN accounts a ON a.id = w.account_id WHERE w.id = ?`).get(id);
    if (!w) throw new Error('Withdrawal not found');
    // If it had somehow already been confirmed, the account was already deducted and the
    // bank already credited at that point — confiscating from there means the bookie
    // clawed back a completed transfer, which needs the bank credit undone.
    if (w.status === 'confirmed' && w.bank) {
      db.prepare(`UPDATE banks SET starting_balance = starting_balance - ? WHERE name = ?`).run(w.amount, w.bank);
    }
    const locked = db.prepare(`INSERT INTO locked_funds (account_code, bookie, bank, amount, source, linked_account_id) VALUES (?, ?, ?, ?, 'confiscated_withdrawal', ?)`)
      .run(w.account_code, w.acct_bookie, w.bank, w.amount, w.account_id);
    if (w.notes) db.prepare(`INSERT INTO locked_fund_notes (locked_fund_id, note, author) VALUES (?, ?, ?)`).run(locked.lastInsertRowid, w.notes, req.username || null);
    db.prepare(`DELETE FROM withdrawals WHERE id = ?`).run(id);
    return w;
  });
  try {
    doConfiscate(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

router.get('/deposits', (req, res) => {
  try {
    const { account_id } = req.query;
    let query = `SELECT d.*, a.profile, a.bookie, a.account_id AS account_code FROM deposits d JOIN accounts a ON a.id = d.account_id`;
    const params = [];
    if (account_id) { query += ` WHERE d.account_id = ?`; params.push(account_id); }
    query += ` ORDER BY d.created_at DESC LIMIT 500`;
    const rows = db.prepare(query).all(...params);
    res.json({ ok: true, deposits: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/deposits/:id — corrects the amount. Adjusts both the account balance
// and its linked bank balance by the difference (a deposit decreases the bank pool, so the
// bank-side adjustment moves opposite to the account-side one).
router.patch('/deposits/:id', (req, res) => {
  const doEdit = db.transaction((id, newAmount) => {
    const dep = db.prepare(`SELECT dep.*, a.profile FROM deposits dep JOIN accounts a ON a.id = dep.account_id WHERE dep.id = ?`).get(id);
    if (!dep) throw new Error('Deposit not found');
    const diff = newAmount - dep.amount;
    db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`).run(diff, dep.account_id);
    if (dep.profile) db.prepare(`UPDATE banks SET starting_balance = starting_balance - ? WHERE name = ?`).run(diff, dep.profile);
    db.prepare(`UPDATE deposits SET amount = ?, balance_after = balance_after + ? WHERE id = ?`).run(newAmount, diff, id);
  });
  try {
    const newAmount = parseFloat(req.body.amount);
    if (!(newAmount > 0)) return res.status(400).json({ ok: false, error: 'amount must be a positive number' });
    doEdit(req.params.id, newAmount);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/deposits/:id — removes the record.
router.delete('/deposits/:id', async (req, res) => {
  try {
    const d = db.prepare(`SELECT * FROM deposits WHERE id = ?`).get(req.params.id);
    if (!d) return res.status(404).json({ ok: false, error: 'Deposit not found' });
    db.prepare(`DELETE FROM deposits WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/deposits/:id/reverse — for one added in error. Subtracts the amount back
// out of the account's balance, then removes the record.
router.post('/deposits/:id/reverse', async (req, res) => {
  const doReverse = db.transaction((id) => {
    const d = db.prepare(`SELECT dep.*, a.profile FROM deposits dep JOIN accounts a ON a.id = dep.account_id WHERE dep.id = ?`).get(id);
    if (!d) throw new Error('Deposit not found');
    db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(d.amount, d.account_id);
    if (d.profile) db.prepare(`UPDATE banks SET starting_balance = starting_balance + ? WHERE name = ?`).run(d.amount, d.profile);
    db.prepare(`DELETE FROM deposits WHERE id = ?`).run(id);
    return d;
  });
  try {
    doReverse(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/withdrawals?status=pending|confirmed
router.get('/withdrawals', (req, res) => {
  try {
    const { status, account_id } = req.query;
    let query = `SELECT w.*, a.profile, a.bookie, a.account_id AS account_code FROM withdrawals w JOIN accounts a ON a.id = w.account_id`;
    const clauses = [];
    const params = [];
    if (status) { clauses.push(`w.status = ?`); params.push(status); }
    if (account_id) { clauses.push(`w.account_id = ?`); params.push(account_id); }
    if (clauses.length) query += ` WHERE ` + clauses.join(' AND ');
    // ?recent=N: the N most recently confirmed, newest first (the pending list's undo panel)
    const recent = Math.min(parseInt(req.query.recent, 10) || 0, 100);
    query += recent ? ` ORDER BY w.confirmed_at DESC, w.id DESC LIMIT ${recent}` : ` ORDER BY w.created_at DESC LIMIT 500`;
    const rows = db.prepare(query).all(...params);
    res.json({ ok: true, withdrawals: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/withdrawals/:id — corrects the amount. If still pending, no balance has
// moved yet so this just updates the stored amount. If confirmed, adjusts both the account
// and its linked bank balance by the difference.
router.patch('/withdrawals/:id', (req, res) => {
  const doEdit = db.transaction((id, newAmount) => {
    const w = db.prepare(`SELECT wd.*, a.profile FROM withdrawals wd JOIN accounts a ON a.id = wd.account_id WHERE wd.id = ?`).get(id);
    if (!w) throw new Error('Withdrawal not found');
    if (w.status === 'confirmed') {
      const diff = newAmount - w.amount;
      db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(diff, w.account_id);
      if (w.profile) db.prepare(`UPDATE banks SET starting_balance = starting_balance + ? WHERE name = ?`).run(diff, w.profile);
      db.prepare(`UPDATE withdrawals SET amount = ?, balance_after = balance_after - ? WHERE id = ?`).run(newAmount, diff, id);
    } else {
      db.prepare(`UPDATE withdrawals SET amount = ? WHERE id = ?`).run(newAmount, id);
    }
  });
  try {
    const newAmount = parseFloat(req.body.amount);
    if (!(newAmount > 0)) return res.status(400).json({ ok: false, error: 'amount must be a positive number' });
    doEdit(req.params.id, newAmount);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// ================== BETS ==================

// POST /api/ledger/bets
// body: { bet_type, date?, fields: {...}, legs: [{ account_id, stake }, ...] }
router.post('/bets', (req, res) => {
  const placeBet = db.transaction((bet_type, date, fields, legs, autoSettlePl) => {
    const total_stake = legs.reduce((s, l) => s + l.stake, 0);
    const isAutoSettle = typeof autoSettlePl === 'number';
    const result = isAutoSettle ? (autoSettlePl > 0 ? 'won' : autoSettlePl < 0 ? 'lost' : 'void') : 'open';
    const info = db.prepare(
      `INSERT INTO bets (bet_type, date, fields, total_stake, result, pl, settled_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(bet_type, date, JSON.stringify(fields), total_stake, result, isAutoSettle ? autoSettlePl : 0, isAutoSettle ? new Date().toISOString() : null);
    const betId = info.lastInsertRowid;
    const freeBet = hasNoRealStake(bet_type, fields);

    for (const leg of legs) {
      const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(leg.account_id);
      if (!account) throw new Error(`Account ${leg.account_id} not found`);
      if (isAutoSettle) {
        const share = total_stake > 0 ? leg.stake / total_stake : (legs.length ? 1 / legs.length : 0);
        const legPl = +(autoSettlePl * share).toFixed(2);
        db.prepare(`INSERT INTO bet_legs (bet_id, account_id, stake, settled, leg_pl) VALUES (?, ?, ?, 1, ?)`).run(betId, leg.account_id, leg.stake, legPl);
        db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`).run(legPl, leg.account_id);
      } else {
        db.prepare(`INSERT INTO bet_legs (bet_id, account_id, stake) VALUES (?, ?, ?)`).run(betId, leg.account_id, leg.stake);
        if (!freeBet) {
          db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(leg.stake, leg.account_id);
        }
      }
    }
    return betId;
  });

  try {
    const { bet_type, date, fields, legs, autoSettlePl } = req.body;
    if (!bet_type) return res.status(400).json({ ok: false, error: 'bet_type required' });
    if (req.userRole === 'staff' && getBetTypeGroup(bet_type) === 'buzzer') {
      return res.status(403).json({ ok: false, error: 'Staff can only log bets under Assistant sheets.' });
    }
    if (!Array.isArray(legs) || legs.length === 0) return res.status(400).json({ ok: false, error: 'at least one leg (account + stake) required' });
    for (const l of legs) {
      if (!l.account_id || !(parseFloat(l.stake) > 0)) return res.status(400).json({ ok: false, error: 'each leg needs a valid account_id and positive stake' });
    }
    const betId = placeBet(bet_type, date || new Date().toISOString(), fields || {}, legs.map(l => ({ account_id: l.account_id, stake: parseFloat(l.stake) })), typeof autoSettlePl === 'number' ? autoSettlePl : undefined);
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    const betLegs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(betId);
    try {
      const rf = fields || {};
      if (isCasinoType(bet_type) && validYmd(rf['Reward Date'])) setRewardTodo(betId, rf, rf['Reward Date'], parseInt(rf['Reward Days'], 10) || 0, req.username);
    } catch (e) { console.error('reward reminder not created:', e.message); }
    res.json({ ok: true, bet: { ...bet, fields: JSON.parse(bet.fields), legs: betLegs } });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/racing-bot/import — body: { csv, commit }. The 247 Auto Bettor export; without
// commit it only reports what would happen. See racing-bot-import.js.
router.post('/racing-bot/import', requireAdmin, (req, res) => {
  try {
    const { csv, commit } = req.body || {};
    if (!csv || typeof csv !== 'string') return res.status(400).json({ ok: false, error: 'csv required' });
    res.json({ ok: true, committed: commit === true, ...require('./racing-bot-import').importCsv(db, csv, commit === true) });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/racing-bot/next-export — which day the next bot export must start from: the day the
// oldest still-open bet was placed (the bot files rows by placing day), else the newest bet's day.
router.get('/racing-bot/next-export', requireAdmin, (req, res) => {
  try {
    const open = db.prepare(`SELECT date, fields FROM bets WHERE bet_type = 'Racing Bot' AND result = 'open' ORDER BY date, id`).all();
    const last = db.prepare(`SELECT MAX(date) d FROM bets WHERE bet_type = 'Racing Bot'`).get().d;
    const f = open.length ? JSON.parse(open[0].fields) : null;
    res.json({ ok: true, open: open.length, from: open.length ? open[0].date : last, oldest: f ? { race: f.Race, runner: f.Runner } : null });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bets/backlay — dedicated creation route for the "Back & Lay" bet type.
// Unlike every other bet type, this has two independent groups of legs (backing accounts at
// the bookie, laying accounts at the exchange), each with its OWN odds — and lay legs also
// carry their own commission rate. total_stake is the sum of back stakes only (the real
// money staked at the bookie); a back leg deducts its stake as normal, but a lay leg deducts
// its *liability* (stake × (odds-1)) — the amount actually locked up at the exchange.
router.post('/bets/backlay', (req, res) => {
  const placeBackLay = db.transaction((date, fields, backLegs, layLegs) => {
    const totalBackStake = +backLegs.reduce((s, l) => s + l.stake, 0).toFixed(2);
    const info = db.prepare(
      `INSERT INTO bets (bet_type, date, fields, total_stake, result, pl, settled_at) VALUES ('Back & Lay', ?, ?, ?, 'open', 0, NULL)`
    ).run(date, JSON.stringify(fields), totalBackStake);
    const betId = info.lastInsertRowid;

    for (const leg of backLegs) {
      const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(leg.account_id);
      if (!account) throw new Error(`Account ${leg.account_id} not found`);
      db.prepare(`INSERT INTO bet_legs (bet_id, account_id, stake, role, odds, free_bet) VALUES (?, ?, ?, 'back', ?, ?)`)
        .run(betId, leg.account_id, leg.stake, leg.odds, leg.free_bet ? 1 : 0);
      // Free bet (SNR) — no real money was ever staked, so nothing is deducted at placement.
      if (!leg.free_bet) {
        db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(leg.stake, leg.account_id);
      }
    }
    for (const leg of layLegs) {
      const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(leg.account_id);
      if (!account) throw new Error(`Account ${leg.account_id} not found`);
      const liability = +(leg.stake * (leg.odds - 1)).toFixed(2);
      db.prepare(`INSERT INTO bet_legs (bet_id, account_id, stake, role, odds, commission) VALUES (?, ?, ?, 'lay', ?, ?)`)
        .run(betId, leg.account_id, leg.stake, leg.odds, leg.commission);
      db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(liability, leg.account_id);
    }
    return betId;
  });

  try {
    const { date, fields, backLegs, layLegs } = req.body;
    if (req.userRole === 'staff') return res.status(403).json({ ok: false, error: 'Staff can only log bets under Assistant sheets.' });
    if (!Array.isArray(backLegs) || backLegs.length === 0) return res.status(400).json({ ok: false, error: 'at least one back (bookie) leg required' });
    if (!Array.isArray(layLegs) || layLegs.length === 0) return res.status(400).json({ ok: false, error: 'at least one lay (exchange) leg required' });
    for (const l of backLegs) {
      if (!l.account_id || !(parseFloat(l.stake) > 0) || !(parseFloat(l.odds) > 1)) return res.status(400).json({ ok: false, error: 'each back leg needs an account, a positive stake, and odds greater than 1' });
    }
    for (const l of layLegs) {
      if (!l.account_id || !(parseFloat(l.stake) > 0) || !(parseFloat(l.odds) > 1)) return res.status(400).json({ ok: false, error: 'each lay leg needs an account, a positive stake, and odds greater than 1' });
      const c = parseFloat(l.commission);
      if (isNaN(c) || c < 0 || c >= 1) return res.status(400).json({ ok: false, error: 'each lay leg needs a commission rate between 0 and 100%' });
    }
    const betId = placeBackLay(
      date || new Date().toISOString(),
      fields || {},
      backLegs.map(l => ({ account_id: l.account_id, stake: +parseFloat(l.stake).toFixed(2), odds: parseFloat(l.odds), free_bet: !!l.free_bet })),
      layLegs.map(l => ({ account_id: l.account_id, stake: +parseFloat(l.stake).toFixed(2), odds: parseFloat(l.odds), commission: parseFloat(l.commission) }))
    );
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    const betLegs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(betId);
    res.json({ ok: true, bet: { ...bet, fields: JSON.parse(bet.fields), legs: betLegs } });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/bets/:id/settle-backlay — body: { result, doublePayout, customWinAmount, fundsType }
// result is one of: 'back_won' (the backed selection won — back legs profit, lay legs pay
// out their liability), 'lay_won' (the selection lost — back legs lose their stake, lay legs
// win their stake minus commission), 'void' (both sides void — treated as one shared result
// for now, see back-lay-bet-input-spec), or 'open' (revert to unsettled).
//
// Each leg's P/L is computed directly from its own stored stake/odds/commission — no
// proportional blending needed, unlike the generic settle route, because (unlike every other
// bet type) each leg here really does have its own odds.
//
// doublePayout overrides the BOOKIE side only: the exchange side always settles on the real
// result regardless. When true, customWinAmount replaces the normal back-side P/L (split
// proportionally across back legs by stake share) — fundsType 'free' means no stake is
// deducted from that figure (nothing real was ever staked to get it back), 'normal' means
// customWinAmount is the real total return so the stake comes off it as usual.
router.patch('/bets/:id/settle-backlay', (req, res) => {
  const settle = db.transaction((betId, result, doublePayout, customWinAmount, fundsType) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    if (bet.bet_type !== 'Back & Lay') throw new Error('Not a Back & Lay bet');
    const legs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(betId);
    const backLegs = legs.filter(l => l.role === 'back');
    const layLegs = legs.filter(l => l.role === 'lay');
    const totalBackStake = backLegs.reduce((s, l) => s + l.stake, 0);
    // Real money actually staked at the bookie — excludes any back leg flagged free_bet (SNR,
    // nothing real was ever staked). Used wherever "the stake" needs to come back off a gross
    // figure; totalBackStake above stays the nominal total for the proportional-share calc.
    const totalBackStakeReal = backLegs.reduce((s, l) => s + (l.free_bet ? 0 : l.stake), 0);

    // Reverse whatever this bet is currently applying to account balances, so re-settling
    // (or an override) never double-counts — same reasoning as the generic /settle route.
    if (bet.result !== 'open') {
      for (const leg of legs) {
        db.prepare(`UPDATE accounts SET balance = balance - ? - ?, updated_at = datetime('now') WHERE id = ?`)
          .run(legCommitted(leg), leg.leg_pl || 0, leg.account_id);
      }
    }

    const fields = JSON.parse(bet.fields);

    if (result === 'open') {
      for (const leg of legs) {
        db.prepare(`UPDATE bet_legs SET settled = 0, leg_pl = 0 WHERE id = ?`).run(leg.id);
        db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`)
          .run(legCommitted(leg), leg.account_id);
      }
      delete fields['Outcome']; delete fields['Double Payout']; delete fields['Double Payout Amount']; delete fields['Double Payout Funds'];
      db.prepare(`UPDATE bets SET result = 'open', pl = 0, fields = ?, settled_at = NULL WHERE id = ?`).run(JSON.stringify(fields), betId);
      return { pl: 0, breakdown: null };
    }

    const legPlMap = {};
    if (result === 'void') {
      legs.forEach(l => { legPlMap[l.id] = 0; });
    } else {
      layLegs.forEach(l => {
        legPlMap[l.id] = result === 'back_won'
          ? -(l.stake * (l.odds - 1))            // lay loses — liability forfeited
          : (l.stake * (1 - (l.commission || 0))); // lay wins — stake minus commission
      });
      if (doublePayout) {
        const totalBackPl = customWinAmount - (fundsType === 'free' ? 0 : totalBackStakeReal);
        backLegs.forEach(l => {
          const share = totalBackStake > 0 ? l.stake / totalBackStake : (backLegs.length ? 1 / backLegs.length : 0);
          legPlMap[l.id] = totalBackPl * share;
        });
      } else {
        backLegs.forEach(l => {
          // A free-bet back leg risks nothing real, so a loss is £0, not -stake — win P/L
          // (winnings only, stake excluded) is the same formula either way.
          legPlMap[l.id] = result === 'back_won' ? (l.stake * (l.odds - 1)) : (l.free_bet ? 0 : -l.stake);
        });
      }
    }

    let bookiePl = 0, exchangePl = 0;
    for (const leg of legs) {
      const legPl = +(legPlMap[leg.id] || 0).toFixed(2);
      db.prepare(`UPDATE bet_legs SET settled = 1, leg_pl = ? WHERE id = ?`).run(legPl, leg.id);
      db.prepare(`UPDATE accounts SET balance = balance + ? + ?, updated_at = datetime('now') WHERE id = ?`)
        .run(legCommitted(leg), legPl, leg.account_id);
      if (leg.role === 'back') bookiePl += legPl; else exchangePl += legPl;
    }
    const totalPl = +(bookiePl + exchangePl).toFixed(2);

    fields['Outcome'] = result === 'back_won' ? 'Back Bet Won' : result === 'lay_won' ? 'Lay Bet Won' : 'Void';
    if (result !== 'void' && doublePayout) {
      fields['Double Payout'] = 'Yes';
      fields['Double Payout Amount'] = customWinAmount;
      fields['Double Payout Funds'] = fundsType === 'free' ? 'Free Bet' : 'Normal Funds';
    } else {
      fields['Double Payout'] = 'No';
      delete fields['Double Payout Amount']; delete fields['Double Payout Funds'];
    }

    const storedResult = result === 'back_won' ? 'won' : result === 'lay_won' ? 'lost' : 'void';
    db.prepare(`UPDATE bets SET result = ?, pl = ?, fields = ?, settled_at = datetime('now') WHERE id = ?`)
      .run(storedResult, totalPl, JSON.stringify(fields), betId);

    return { pl: totalPl, breakdown: { bookie: +bookiePl.toFixed(2), exchange: +exchangePl.toFixed(2) } };
  });

  try {
    const { result, doublePayout, customWinAmount, fundsType } = req.body;
    if (!['back_won', 'lay_won', 'void', 'open'].includes(result)) return res.status(400).json({ ok: false, error: 'result must be back_won, lay_won, void, or open' });
    if (doublePayout && !(typeof customWinAmount === 'number')) return res.status(400).json({ ok: false, error: 'customWinAmount required when doublePayout is true' });
    const out = settle(req.params.id, result, !!doublePayout, doublePayout ? customWinAmount : 0, fundsType === 'free' ? 'free' : 'normal');
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(req.params.id);
    res.json({ ok: true, pl: out.pl, breakdown: out.breakdown, bet: { ...bet, fields: JSON.parse(bet.fields) } });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/monthly-pl?from=2026-08 — total bet P/L per calendar month (by bet date),
// all sheets. Feeds the main-menu Profit breakdown, which hardcodes months before `from`.
router.get('/monthly-pl', requireAdmin, (req, res) => {
  try {
    const from = /^\d{4}-\d{2}$/.test(req.query.from || '') ? req.query.from : '0000-00';
    const months = db.prepare(
      `SELECT strftime('%Y-%m', date) month, COUNT(*) bets,
              COALESCE(SUM(CASE WHEN result='open' THEN 1 ELSE 0 END),0) open,
              COALESCE(SUM(pl),0) pl
       FROM bets WHERE strftime('%Y-%m', date) >= ? GROUP BY month ORDER BY month`
    ).all(from);
    res.json({ ok: true, months });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/bets?status=open&type=Value
router.get('/bets', (req, res) => {
  try {
    const { status, type, limit, offset, dateRange, date } = req.query;
    if (req.userRole === 'staff' && type && getBetTypeGroup(type) === 'buzzer') {
      return res.status(403).json({ ok: false, error: 'Staff can only view Assistant sheets.' });
    }
    const filters = [];
    const params = [];
    if (status) { filters.push('result = ?'); params.push(status); }
    if (type) { filters.push('bet_type = ?'); params.push(type); }
    if (dateRange === 'today') { filters.push(`date(date) = date('now')`); }
    else if (dateRange === 'month') { filters.push(`strftime('%Y-%m', date) = strftime('%Y-%m', 'now')`); }
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) { filters.push(`date(date) = ?`); params.push(date); }
    // Dashboard-only exception: Staff can see (and settle) Admin's open Buzzer bets from
    // there specifically, via an explicit flag — deliberately narrow, only ever applies to
    // open bets on this one call. Everywhere else (settled/historical Buzzer data, any
    // other view) Staff's access is unchanged.
    const dashboardOpenException = status === 'open' && req.query.dashboardOpen === '1';
    if (req.userRole === 'staff' && !type && !dashboardOpenException) {
      const buzzerTypes = [...HARDCODED_BUZZER_TYPES, ...db.prepare(`SELECT key FROM custom_sheets WHERE user_group = 'buzzer'`).all().map(r => r.key)];
      if (buzzerTypes.length) { filters.push(`bet_type NOT IN (${buzzerTypes.map(()=>'?').join(',')})`); params.push(...buzzerTypes); }
    }
    const whereClause = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

    // Fast aggregate summary (count, wins/losses/open, total stake/P/L) computed entirely
    // in SQL — never requires loading the full dataset into memory or over the network.
    const summary = db.prepare(
      `SELECT COUNT(*) count,
              COALESCE(SUM(CASE WHEN result='open' THEN 1 ELSE 0 END),0) open,
              COALESCE(SUM(CASE WHEN result='won' THEN 1 ELSE 0 END),0) wins,
              COALESCE(SUM(CASE WHEN result='lost' THEN 1 ELSE 0 END),0) losses,
              COALESCE(SUM(total_stake),0) totalStake,
              COALESCE(SUM(pl),0) totalPl,
              COALESCE(SUM(CAST(json_extract(fields, '$.EV') AS REAL)),0) totalEV
       FROM bets ${whereClause}`
    ).get(...params);
    // Outliers sheet holds both Outliers and Early Price bets — same aggregates split per Source.
    if (type === 'Outliers') {
      summary.bySource = db.prepare(
        `SELECT COALESCE(json_extract(fields, '$.Source'), '') source, COUNT(*) count,
                COALESCE(SUM(CASE WHEN result='open' THEN 1 ELSE 0 END),0) open,
                COALESCE(SUM(CASE WHEN result='won' THEN 1 ELSE 0 END),0) wins,
                COALESCE(SUM(CASE WHEN result='lost' THEN 1 ELSE 0 END),0) losses,
                COALESCE(SUM(total_stake),0) totalStake,
                COALESCE(SUM(pl),0) totalPl,
                COALESCE(SUM(CAST(json_extract(fields, '$.EV') AS REAL)),0) totalEV
         FROM bets ${whereClause} GROUP BY source ORDER BY source`
      ).all(...params);
    }

    const lim = Math.min(parseInt(limit) || 200, 5000);
    const off = Math.max(parseInt(offset) || 0, 0);
    const rawBets = db.prepare(
      `SELECT * FROM bets ${whereClause} ORDER BY date DESC, id DESC LIMIT ? OFFSET ?`
    ).all(...params, lim, off);

    // One batched query for leg counts across just this page, instead of a separate
    // query per row — that N+1 pattern was slow/failing outright on large tabs.
    const legCounts = {};
    if (rawBets.length) {
      const ids = rawBets.map(b => b.id);
      const placeholders = ids.map(() => '?').join(',');
      db.prepare(`SELECT bet_id, COUNT(*) c FROM bet_legs WHERE bet_id IN (${placeholders}) GROUP BY bet_id`)
        .all(...ids).forEach(r => { legCounts[r.bet_id] = r.c; });
    }

    // Linked account's ID code (D001/C001-style), for the Account ID display column — only
    // meaningful once a bet's been settled or linked to a real account via Link Account.
    const accountCodes = {};
    if (rawBets.length) {
      const ids = rawBets.map(b => b.id);
      const placeholders = ids.map(() => '?').join(',');
      db.prepare(
        `SELECT bl.bet_id, a.account_id FROM bet_legs bl JOIN accounts a ON a.id = bl.account_id WHERE bl.bet_id IN (${placeholders})`
      ).all(...ids).forEach(r => { accountCodes[r.bet_id] = r.account_id; });
    }

    // Back & Lay has two independent groups of accounts (bookie legs, exchange legs), so the
    // single account_code/leg_count above can't represent it — build per-role code+count
    // groups instead, keyed the same "first code + N" way, for its own Bookie ID/Exchange ID
    // columns. Unused (and harmless) for every other bet type, since role is always NULL there.
    const backCodes = {}, backCounts = {}, layCodes = {}, layCounts = {};
    if (rawBets.length && type === 'Back & Lay') {
      const ids = rawBets.map(b => b.id);
      const placeholders = ids.map(() => '?').join(',');
      db.prepare(
        `SELECT bl.bet_id, bl.role, a.account_id FROM bet_legs bl JOIN accounts a ON a.id = bl.account_id WHERE bl.bet_id IN (${placeholders}) ORDER BY bl.id`
      ).all(...ids).forEach(r => {
        const codes = r.role === 'lay' ? layCodes : backCodes;
        const counts = r.role === 'lay' ? layCounts : backCounts;
        if (!(r.bet_id in codes)) codes[r.bet_id] = r.account_id;
        counts[r.bet_id] = (counts[r.bet_id] || 0) + 1;
      });
    }

    const bets = rawBets.map(b => ({
      ...b, fields: JSON.parse(b.fields), leg_count: legCounts[b.id] || 0, account_code: accountCodes[b.id] || null,
      back_account_code: backCodes[b.id] || null, back_leg_count: backCounts[b.id] || 0,
      exchange_account_code: layCodes[b.id] || null, exchange_leg_count: layCounts[b.id] || 0,
    }));

    const noteRows = rawBets.length ? db.prepare(`SELECT bet_id FROM bet_notes WHERE bet_id IN (${rawBets.map(()=>'?').join(',')})`).all(...rawBets.map(b=>b.id)) : [];
    const notedIds = new Set(noteRows.map(r => r.bet_id));
    bets.forEach(b => { b.has_note = notedIds.has(b.id); });

    res.json({ ok: true, bets, summary, limit: lim, offset: off });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/bets/:id/legs — every account actually used on this bet, with each leg's
// own stake/settlement status, for the "C054 + 4"-style expandable display. NOTE: odds are
// NOT stored per leg — a bet has exactly one Odds value (bets.fields.Odds), shared across
// every account on it — so this returns that single bet-level odds value once, alongside
// each leg, rather than a nonexistent per-account figure.
router.get('/bets/:id/legs', (req, res) => {
  try {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(req.params.id);
    if (!bet) return res.status(404).json({ ok: false, error: 'Bet not found' });
    const legs = db.prepare(
      `SELECT bl.id, bl.account_id, bl.stake, bl.leg_pl, bl.settled, bl.role, bl.odds AS leg_odds, bl.commission, bl.free_bet,
              a.account_id AS account_code, a.profile, a.bookie
       FROM bet_legs bl JOIN accounts a ON a.id = bl.account_id
       WHERE bl.bet_id = ? ORDER BY bl.id`
    ).all(req.params.id);
    const fields = JSON.parse(bet.fields);
    res.json({ ok: true, legs, odds: typeof fields.Odds === 'number' ? fields.Odds : null, bet_type: bet.bet_type, result: bet.result, freezeUsed: fields['Freeze used?'] ?? null });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bets/:id/legs — attaches an account+stake to an already-existing bet
// (used for historical open bets migrated without one, linked in case-by-case afterward).
// Deducts the stake from the account's balance, same as placing a bet normally does.
router.post('/bets/:id/legs', (req, res) => {
  const doLink = db.transaction((betId, accountId, stake) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(accountId);
    if (!account) throw new Error('Account not found');
    db.prepare(`INSERT INTO bet_legs (bet_id, account_id, stake) VALUES (?, ?, ?)`).run(betId, accountId, stake);
    db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(stake, accountId);
  });
  try {
    const { account_id, stake } = req.body;
    const stakeAmt = parseFloat(stake);
    if (!account_id) return res.status(400).json({ ok: false, error: 'account_id required' });
    if (!(stakeAmt > 0)) return res.status(400).json({ ok: false, error: 'stake must be a positive number' });
    doLink(req.params.id, account_id, stakeAmt);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// Bet types this "Add Account" merge feature supports — a stake-weighted blended Odds/Place
// Odds figure only makes sense for types with that single-Odds shape. Casino (balance-based,
// no odds), each-way BB Horse/Golf/RTP (two odds columns with their own blending question),
// Ninja Golf BFEX, and Freeze (singleLegOnly) are deliberately excluded. Back & Lay has its
// own separate endpoint below, since it never blends odds at all.
const ADD_ACCOUNT_TYPES = [
  'Value', 'Keithbot', 'American Props', 'Corners', 'Discord', 'Offers (Personal)',
  'Offers (VA)', 'Other Bets', 'Dogs + Horses', 'Dogs + Horses (VA)', 'BB - BT',
  'Goal SOT Methods', 'Goal SOT Methods (VA)', 'Grosvenor', 'Outliers',
];

// POST /api/ledger/bets/:id/add-account — folds a second (third, ...) bookmaker/account leg
// into an already-placed bet: combined stake, a stake-weighted "neutral" odds. This blend is
// exact, not approximate — the app's settle route only ever needs one overall Odds figure and
// a stake-share split (never each leg's individual odds — confirmed against PATCH
// /bets/:id/settle), so combinedStake × neutralOdds on a win reproduces the true sum
// stake1×odds1 + stake2×odds2. Bookie identity is read from the ACCOUNT, not from `fields` —
// bookieFieldKey (and whether a bookie field exists at all — BB - BT has none) varies by bet
// type, but every account always has a real `bookie`.
router.post('/bets/:id/add-account', (req, res) => {
  const addAccount = db.transaction((betId, accountId, stake, odds, placeOdds, bookieFieldKey) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    if (!ADD_ACCOUNT_TYPES.includes(bet.bet_type)) throw new Error(`Add Account isn't supported for ${bet.bet_type}.`);
    if (bet.result !== 'open') throw new Error('Only open bets can have an account added — settle/override happens once, on the combined row.');

    const newAccount = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(accountId);
    if (!newAccount) throw new Error('Account not found');

    const legs = db.prepare(
      `SELECT bl.*, a.bookie AS account_bookie FROM bet_legs bl JOIN accounts a ON a.id = bl.account_id
       WHERE bl.bet_id = ? ORDER BY bl.id`
    ).all(betId);

    const parsed = JSON.parse(bet.fields);
    const freeBet = hasNoRealStake(bet.bet_type, parsed);
    if (!freeBet) {
      db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(stake, accountId);
    }

    // Which fields key holds the odds number — 'Odds' for almost everything, 'Back Odds' for
    // Other Bets (the one type without a plain 'Odds' field).
    const oddsKey = typeof parsed.Odds === 'number' ? 'Odds' : (typeof parsed['Back Odds'] === 'number' ? 'Back Odds' : 'Odds');
    const currentOdds = typeof parsed[oddsKey] === 'number' ? parsed[oddsKey] : odds;
    const existingStake = bet.total_stake || 0;

    // First time this bet gets a second account: lock each existing leg's real odds in
    // before the bet-level figure changes to a blend — pure record-keeping (settlement never
    // reads leg.odds for this bet shape), so the legs modal can still show what each account
    // actually got.
    if (legs.length && !legs.some(l => typeof l.odds === 'number')) {
      for (const leg of legs) {
        db.prepare(`UPDATE bet_legs SET odds = ? WHERE id = ?`).run(currentOdds, leg.id);
      }
    }

    db.prepare(`INSERT INTO bet_legs (bet_id, account_id, stake, odds) VALUES (?, ?, ?, ?)`).run(betId, accountId, stake, odds);

    const newTotalStake = +(existingStake + stake).toFixed(2);
    const blendedOdds = existingStake > 0
      ? +(((existingStake * currentOdds) + (stake * odds)) / newTotalStake).toFixed(2)
      : odds;
    parsed[oddsKey] = blendedOdds;

    if (parsed['Each-Way'] === true && typeof placeOdds === 'number' && typeof parsed['Place Odds'] === 'number') {
      parsed['Place Odds'] = +(((existingStake * parsed['Place Odds']) + (stake * placeOdds)) / newTotalStake).toFixed(2);
    }

    // Also update whichever field holds the displayed stake, matching the same dynamic
    // lookup the leg-delete endpoint uses (varies: 'Stake' vs 'Total Stake' by bet type).
    const stakeKey = Object.keys(parsed).find(k => k.toLowerCase().replace(/[^a-z]/g, '') === 'stake' || k.toLowerCase().replace(/[^a-z]/g, '') === 'totalstake');
    if (stakeKey) parsed[stakeKey] = newTotalStake;

    // EV grows with the new leg. With a fair figure, add the new leg's own EV at its own odds
    // (same formulas as PATCH /field); otherwise (each-way, EV %-based types) scale by stake,
    // which is exact whenever the new leg is at the bet's existing odds.
    const evKey = ('EV £' in parsed) ? 'EV £' : ('EV' in parsed ? 'EV' : null);
    if (evKey && typeof parsed[evKey] === 'number') {
      const fairVal = typeof parsed.Fairs === 'number' ? parsed.Fairs : (typeof parsed['Fair Odds'] === 'number' ? parsed['Fair Odds'] : null);
      if (fairVal > 0 && parsed['Each-Way'] !== true) {
        const legEv = parsed['Bet Type'] === 'Free Bet' ? stake * (odds - 1) / fairVal : stake * (odds / fairVal - 1);
        parsed[evKey] = +(parsed[evKey] + legEv).toFixed(2);
      } else if (existingStake > 0) {
        parsed[evKey] = +(parsed[evKey] * newTotalStake / existingStake).toFixed(2);
      }
    }

    const firstLegBookie = legs.length ? legs[0].account_bookie : newAccount.bookie;
    if (newAccount.bookie !== firstLegBookie) {
      const newLegCount = legs.length + 1;
      parsed[bookieFieldKey] = `${firstLegBookie} + ${newLegCount - 1}`;
    }

    db.prepare(`UPDATE bets SET total_stake = ?, fields = ? WHERE id = ?`).run(newTotalStake, JSON.stringify(parsed), betId);
  });

  try {
    const { account_id, stake, odds, placeOdds, bookieFieldKey } = req.body;
    const stakeAmt = parseFloat(stake);
    const oddsAmt = parseFloat(odds);
    const placeOddsAmt = placeOdds != null && placeOdds !== '' ? parseFloat(placeOdds) : null;
    if (!account_id) return res.status(400).json({ ok: false, error: 'account_id required' });
    if (!(stakeAmt > 0)) return res.status(400).json({ ok: false, error: 'stake must be a positive number' });
    if (!(oddsAmt > 1)) return res.status(400).json({ ok: false, error: 'odds must be greater than 1' });
    addAccount(req.params.id, account_id, stakeAmt, oddsAmt, placeOddsAmt, bookieFieldKey || 'Bookie');
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(req.params.id);
    res.json({ ok: true, bet: { ...bet, fields: JSON.parse(bet.fields) } });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bets/:id/add-account/backlay — Back & Lay's own leg-add endpoint. Unlike
// the generic one above, no blending happens at all — each leg already carries its own real
// odds (and lay legs their own commission), exactly mirroring how POST /bets/backlay creates
// the first set of legs. total_stake only grows for back legs (lay legs represent the
// hedge/liability, not additional staked money — matches creation-time behaviour). The row's
// "+N" account-code labels are already fully driven by bet_legs counts, not `fields`, so
// nothing there needs updating either.
router.post('/bets/:id/add-account/backlay', (req, res) => {
  const addLeg = db.transaction((betId, role, accountId, stake, odds, commission) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    if (bet.bet_type !== 'Back & Lay') throw new Error('This endpoint is only for Back & Lay bets.');
    if (bet.result !== 'open') throw new Error('Only open bets can have an account added — settle/override happens once, on the combined row.');

    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(accountId);
    if (!account) throw new Error('Account not found');

    if (role === 'back') {
      db.prepare(`INSERT INTO bet_legs (bet_id, account_id, stake, role, odds) VALUES (?, ?, ?, 'back', ?)`).run(betId, accountId, stake, odds);
      db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(stake, accountId);
      db.prepare(`UPDATE bets SET total_stake = total_stake + ? WHERE id = ?`).run(stake, betId);
    } else {
      const liability = +(stake * (odds - 1)).toFixed(2);
      db.prepare(`INSERT INTO bet_legs (bet_id, account_id, stake, role, odds, commission) VALUES (?, ?, ?, 'lay', ?, ?)`).run(betId, accountId, stake, odds, commission);
      db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(liability, accountId);
    }
  });

  try {
    const { role, account_id, stake, odds, commission } = req.body;
    if (!['back', 'lay'].includes(role)) return res.status(400).json({ ok: false, error: 'role must be back or lay' });
    if (!account_id) return res.status(400).json({ ok: false, error: 'account_id required' });
    const stakeAmt = parseFloat(stake);
    const oddsAmt = parseFloat(odds);
    if (!(stakeAmt > 0) || !(oddsAmt > 1)) return res.status(400).json({ ok: false, error: 'each leg needs a positive stake and odds greater than 1' });
    let commissionAmt = 0;
    if (role === 'lay') {
      commissionAmt = parseFloat(commission);
      if (isNaN(commissionAmt) || commissionAmt < 0 || commissionAmt >= 1) return res.status(400).json({ ok: false, error: 'lay leg needs a commission rate between 0 and 100%' });
    }
    addLeg(req.params.id, role, account_id, stakeAmt, oddsAmt, commissionAmt);
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(req.params.id);
    res.json({ ok: true, bet: { ...bet, fields: JSON.parse(bet.fields) } });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/bets/:id/legs/:legId/lay-stake — body: { stake }
// Corrects a lay leg's actual matched stake (e.g. £4.18 was logged when placing, but the
// exchange only matched £3) — Lay Liability is derived, never entered directly, so it's
// recalculated here from the corrected stake at this leg's own odds, and the exchange
// account's locked-up balance is adjusted by the difference. Restricted to open bets — once
// settled, the real P/L is already fixed, so use Override to correct that directly instead.
router.patch('/bets/:id/legs/:legId/lay-stake', (req, res) => {
  const updateLayStake = db.transaction((betId, legId, newStake) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    if (bet.bet_type !== 'Back & Lay') throw new Error('This endpoint is only for Back & Lay bets.');
    if (bet.result !== 'open') throw new Error('Only open bets can have their lay stake corrected — use Override to fix P/L on a settled bet.');
    const leg = db.prepare(`SELECT * FROM bet_legs WHERE id = ? AND bet_id = ?`).get(legId, betId);
    if (!leg) throw new Error('Leg not found on this bet');
    if (leg.role !== 'lay') throw new Error('That leg is not a lay leg.');

    const oldLiability = +(leg.stake * (leg.odds - 1)).toFixed(2);
    const newLiability = +(newStake * (leg.odds - 1)).toFixed(2);
    db.prepare(`UPDATE accounts SET balance = balance + ? - ?, updated_at = datetime('now') WHERE id = ?`)
      .run(oldLiability, newLiability, leg.account_id);
    db.prepare(`UPDATE bet_legs SET stake = ? WHERE id = ?`).run(newStake, leg.id);

    // Recompute the bet-level aggregate fields from every lay leg's own stake/odds — summing
    // each leg's own liability is exact even with several lay legs at different odds, unlike
    // re-deriving it from a single blended odds figure.
    const layLegs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ? AND role = 'lay'`).all(betId);
    const totalLayStake = +layLegs.reduce((s, l) => s + (l.id == leg.id ? newStake : l.stake), 0).toFixed(2);
    const totalLayLiability = +layLegs.reduce((s, l) => s + (l.id == leg.id ? newLiability : +(l.stake * (l.odds - 1)).toFixed(2)), 0).toFixed(2);
    const fields = JSON.parse(bet.fields);
    fields['Lay Stake'] = totalLayStake;
    fields['Lay Liability'] = totalLayLiability;
    db.prepare(`UPDATE bets SET fields = ? WHERE id = ?`).run(JSON.stringify(fields), betId);
    return fields;
  });

  try {
    const newStake = +parseFloat(req.body.stake).toFixed(2);
    if (!(newStake > 0)) return res.status(400).json({ ok: false, error: 'stake must be a positive number' });
    const fields = updateLayStake(req.params.id, req.params.legId, newStake);
    res.json({ ok: true, fields });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/bets/:id/legs/:legId — removes one account from a multi-account bet
// (e.g. the wrong account was accidentally included when placing). Reverses exactly that
// leg's effect on its account's balance — the same open-vs-settled reversal math used by
// DELETE /bets/:id — then rescales the bet's total_stake/pl/EV down to match the remaining
// legs. Refuses to remove a bet's only leg — that's what "Delete bet" is for.
router.delete('/bets/:id/legs/:legId', (req, res) => {
  const removeLeg = db.transaction((betId, legId) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    const legs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(betId);
    const leg = legs.find(l => l.id == legId);
    if (!leg) throw new Error('Leg not found on this bet');
    if (legs.length <= 1) throw new Error('This is the only account on this bet — delete the whole bet instead.');

    const freeBet = hasNoRealStake(bet.bet_type, bet.fields);
    if (bet.result === 'open') {
      if (!freeBet) {
        db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`)
          .run(legCommitted(leg), leg.account_id);
      }
    } else {
      // Net effect of creation-deduction + settlement-payout was just the P/L (same reasoning
      // as DELETE /bets/:id) — reversing this one leg only needs to undo its own leg_pl.
      db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`)
        .run(leg.leg_pl || 0, leg.account_id);
    }

    db.prepare(`DELETE FROM bet_legs WHERE id = ?`).run(leg.id);

    const remainingLegs = legs.filter(l => l.id != legId);
    const oldStake = bet.total_stake;
    const newStake = +remainingLegs.reduce((s, l) => s + l.stake, 0).toFixed(2);
    const newPl = bet.result === 'open' ? 0 : +remainingLegs.reduce((s, l) => s + (l.leg_pl || 0), 0).toFixed(2);
    const ratio = oldStake > 0 ? newStake / oldStake : 1;

    const fields = JSON.parse(bet.fields);
    const stakeKey = Object.keys(fields).find(k => k.toLowerCase().replace(/[^a-z]/g,'') === 'stake' || k.toLowerCase().replace(/[^a-z]/g,'') === 'totalstake');
    if (stakeKey) fields[stakeKey] = newStake;
    const evKey = ('EV £' in fields) ? 'EV £' : ('EV' in fields ? 'EV' : null);
    if (evKey && typeof fields[evKey] === 'number') fields[evKey] = +(fields[evKey] * ratio).toFixed(2);

    db.prepare(`UPDATE bets SET total_stake = ?, pl = ?, fields = ? WHERE id = ?`).run(newStake, newPl, JSON.stringify(fields), betId);
  });

  try {
    removeLeg(req.params.id, req.params.legId);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/bets/:id/legs/:legId/reassign — body: { account_id }
// Corrects a leg logged against the wrong account (e.g. D086 was typed but D087 was actually
// used) — moves the leg to the new account, reversing whatever balance effect it currently
// has on the old account and applying the equivalent effect to the new one. Stake/P&L/EV on
// the bet itself are untouched — only which account they're attributed to changes. The new
// account must be on the same bookie (the actual bet was placed with that bookie) and not
// already have its own leg on this bet.
router.patch('/bets/:id/legs/:legId/reassign', (req, res) => {
  const reassign = db.transaction((betId, legId, newAccountId) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    const legs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(betId);
    const leg = legs.find(l => l.id == legId);
    if (!leg) throw new Error('Leg not found on this bet');

    const oldAccount = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(leg.account_id);
    const newAccount = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(newAccountId);
    if (!newAccount) throw new Error('New account not found');
    if (newAccount.id === oldAccount.id) throw new Error('That is already the account on this leg.');
    if (newAccount.bookie !== oldAccount.bookie) throw new Error(`New account must be on ${oldAccount.bookie} — same as the original.`);
    if (legs.some(l => l.id != legId && l.account_id === newAccount.id)) throw new Error('That account already has a leg on this bet.');

    const freeBet = hasNoRealStake(bet.bet_type, bet.fields);
    if (bet.result === 'open') {
      if (!freeBet) {
        db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`).run(legCommitted(leg), oldAccount.id);
        db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(legCommitted(leg), newAccount.id);
      }
    } else {
      // Same net-effect-is-just-the-P/L reasoning as the delete path — reverse it off the old
      // account, apply the same figure to the new one.
      db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(leg.leg_pl || 0, oldAccount.id);
      db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`).run(leg.leg_pl || 0, newAccount.id);
    }

    db.prepare(`UPDATE bet_legs SET account_id = ? WHERE id = ?`).run(newAccount.id, leg.id);
  });

  try {
    const newAccountId = req.body.account_id;
    if (!newAccountId) return res.status(400).json({ ok: false, error: 'account_id required' });
    reassign(req.params.id, req.params.legId, newAccountId);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/bets/:id/settle — body: { result: 'won'|'lost'|'void', pl: number }
// pl is the total net profit/loss for the whole bet (negative for a loss, matching your
// existing sheet convention where P/L already nets out the stake).
// PATCH /api/ledger/bets/:id/bettype — corrects Normal <-> Free Bet independently of
// settlement. Never touches result, pl, or account balance — safe to use on a still-open
// bet. Recalculates EV with the right formula if Odds/Fairs are present.
router.patch('/bets/:id/bettype', (req, res) => {
  try {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(req.params.id);
    if (!bet) return res.status(404).json({ ok: false, error: 'Bet not found' });
    const { betType } = req.body;
    if (!['Normal', 'Free Bet'].includes(betType)) return res.status(400).json({ ok: false, error: 'betType must be Normal or Free Bet' });
    const fields = JSON.parse(bet.fields);
    fields['Bet Type'] = betType;
    const fairVal = fields.Fairs ?? fields['Fair Odds'];
    if (typeof fields.Odds === 'number' && typeof fairVal === 'number' && fairVal > 0 && bet.total_stake > 0) {
      fields['EV'] = +(betType === 'Free Bet'
        ? bet.total_stake * (fields.Odds - 1) / fairVal
        : bet.total_stake * (fields.Odds / fairVal - 1)
      ).toFixed(2);
    }
    db.prepare(`UPDATE bets SET fields = ? WHERE id = ?`).run(JSON.stringify(fields), req.params.id);
    res.json({ ok: true, ev: fields['EV'] });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/bets/:id/freeze-meta — merges Freeze-acca tracking metadata into `fields`
// without touching result/pl/balance. Used by the Freeze tracker ("token used" toggle) and by
// freeze-acca-poller.js (per-leg won/lost results). Whitelisted keys only.
router.patch('/bets/:id/freeze-meta', (req, res) => {
  try {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(req.params.id);
    if (!bet) return res.status(404).json({ ok: false, error: 'Bet not found' });
    const fields = JSON.parse(bet.fields);
    const { freezeTokenUsed, legResults, legResultsCheckedAt } = req.body || {};
    if (freezeTokenUsed !== undefined) fields['Freeze used?'] = freezeTokenUsed ? 'Y' : 'N';
    if (Array.isArray(legResults)) fields.legResults = legResults.map(r => (r === 'won' || r === 'lost') ? r : null);
    if (legResultsCheckedAt) fields.legResultsCheckedAt = String(legResultsCheckedAt);
    db.prepare(`UPDATE bets SET fields = ? WHERE id = ?`).run(JSON.stringify(fields), req.params.id);
    res.json({ ok: true, fields });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/freeze-tokens — Freeze tokens used per account in the current Mon–Sun (UK) week.
// A token counts when the bet's 'Freeze used?' starts with Y, won or lost. The bet's week is the
// freeze kick-off where the builder stored it, otherwise the day it was logged.
router.get('/freeze-tokens', (req, res) => {
  try {
    if (req.userRole === 'staff') return res.status(403).json({ ok: false, error: 'Staff can only view Assistant sheets.' });
    const ukDay = d => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
    const addDays = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
    const today = ukDay(Date.now());
    const weekStart = addDays(today, -((new Date(today + 'T12:00:00Z').getUTCDay() + 6) % 7));
    const weekEnd = addDays(weekStart, 6);
    const rows = db.prepare(
      `SELECT b.date, b.fields, a.id, a.account_id AS code, a.profile
       FROM bets b JOIN bet_legs l ON l.bet_id = b.id JOIN accounts a ON a.id = l.account_id
       WHERE b.bet_type = 'Freeze' AND b.date >= ?`
    ).all(addDays(weekStart, -14));
    const byAcc = new Map();
    for (const r of rows) {
      const f = JSON.parse(r.fields);
      if (!/^y/i.test(String(f['Freeze used?'] || ''))) continue;
      const day = ukDay(f.freezeKickoff || r.date);
      if (day < weekStart || day > weekEnd) continue;
      const acc = byAcc.get(r.id) || { id: r.id, code: r.code || r.profile, profile: r.profile, used: 0 };
      acc.used++;
      byAcc.set(r.id, acc);
    }
    const accounts = [...byAcc.values()].sort((a, b) => b.used - a.used || String(a.code).localeCompare(String(b.code)));
    res.json({ ok: true, weekStart, weekEnd, max: 3, accounts });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/bets/:id/note
router.get('/bets/:id/note', (req, res) => {
  try {
    const row = db.prepare(`SELECT * FROM bet_notes WHERE bet_id = ?`).get(req.params.id);
    res.json({ ok: true, note: row || null });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// PUT /api/ledger/bets/:id/note — body: { text } — creates or updates the one note for this bet
router.put('/bets/:id/note', (req, res) => {
  try {
    const text = (req.body.text || '').trim();
    if (!text) return res.status(400).json({ ok: false, error: 'Note text is required' });
    db.prepare(
      `INSERT INTO bet_notes (bet_id, text, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(bet_id) DO UPDATE SET text = excluded.text, updated_at = datetime('now')`
    ).run(req.params.id, text);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/bets/:id/note
router.delete('/bets/:id/note', (req, res) => {
  try {
    db.prepare(`DELETE FROM bet_notes WHERE bet_id = ?`).run(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/bets/:id/winnings — for sheets with no win/loss result concept (e.g.
// SharpBetting multis), where P/L is simply Winnings - Stake, entered directly once the
// bet's outcome is known. Sets result to won/lost purely so it leaves the "open" bucket on
// the Dashboard — there's no actual Win/Loss/Placed choice being made here. Properly
// reverses whatever was previously applied before reapplying the new figures, same as every
// other settlement path.
router.patch('/bets/:id/winnings', (req, res) => {
  const doSettle = db.transaction((betId, winnings) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    const legs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(betId);
    const fields = JSON.parse(bet.fields);
    const freeBet = hasNoRealStake(bet.bet_type, fields);
    const newPl = +(winnings - bet.total_stake).toFixed(2);
    const newResult = newPl >= 0 ? 'won' : 'lost';

    if (bet.result !== 'open') {
      for (const leg of legs) {
        const stakeComponent = freeBet ? 0 : leg.stake;
        db.prepare(`UPDATE accounts SET balance = balance - ? - ?, updated_at = datetime('now') WHERE id = ?`)
          .run(stakeComponent, leg.leg_pl || 0, leg.account_id);
      }
    }
    for (const leg of legs) {
      const share = bet.total_stake > 0 ? leg.stake / bet.total_stake : 0;
      const legPl = +(newPl * share).toFixed(2);
      db.prepare(`UPDATE bet_legs SET settled = 1, leg_pl = ? WHERE id = ?`).run(legPl, leg.id);
      const stakeComponent = freeBet ? 0 : leg.stake;
      db.prepare(`UPDATE accounts SET balance = balance + ? + ?, updated_at = datetime('now') WHERE id = ?`)
        .run(stakeComponent, legPl, leg.account_id);
    }

    fields['Winnings'] = winnings;
    db.prepare(`UPDATE bets SET result = ?, pl = ?, fields = ?, settled_at = datetime('now') WHERE id = ?`).run(newResult, newPl, JSON.stringify(fields), betId);
    return newPl;
  });

  try {
    const winnings = parseFloat(req.body.winnings);
    if (isNaN(winnings) || winnings < 0) return res.status(400).json({ ok: false, error: 'winnings must be a number of 0 or more' });
    const pl = doSettle(req.params.id, winnings);
    res.json({ ok: true, pl });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

router.patch('/bets/:id/settle', (req, res) => {
  const settleBet = db.transaction((betId, result, pl, extraFields) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    if (bet.bet_type === 'Back & Lay') throw new Error('Back & Lay bets settle through PATCH /bets/:id/settle-backlay, not this endpoint.');

    const legs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(betId);

    // Merge any corrections (BFEX SP, a corrected Bet Type, etc) in first, so free-bet
    // status reflects the bet as it now stands, not as it was before this save.
    const parsed = JSON.parse(bet.fields);
    if (extraFields && Object.keys(extraFields).length) Object.assign(parsed, extraFields);
    const freeBet = hasNoRealStake(bet.bet_type, parsed);
    // Free Bet is SNR — no real stake was ever removed at creation, so settlement should
    // only ever move the P/L itself, never a stake component.

    // Overriding an already-settled bet (including returning it to open): reverse each
    // leg's previous effect on its account balance first, so nothing double-counts.
    if (bet.result !== 'open') {
      for (const leg of legs) {
        const stakeComponent = freeBet ? 0 : leg.stake;
        db.prepare(`UPDATE accounts SET balance = balance - ? - ?, updated_at = datetime('now') WHERE id = ?`)
          .run(stakeComponent, leg.leg_pl || 0, leg.account_id);
      }
    }

    if (result === 'open') {
      // Returning to open — nothing gets re-applied, legs go back to unsettled.
      for (const leg of legs) {
        db.prepare(`UPDATE bet_legs SET settled = 0, leg_pl = 0 WHERE id = ?`).run(leg.id);
        if (!freeBet) {
          db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`)
            .run(leg.stake, leg.account_id);
        }
      }
      // If this bet was staked by someone, reverse whatever was previously applied to
      // their debt too — it's genuinely unsettled now, nothing should still be owed from it.
      const stakeLinkOpen = db.prepare(`SELECT * FROM bet_external_stakes WHERE bet_id = ?`).get(betId);
      if (stakeLinkOpen && bet.result !== 'open') {
        db.prepare(`UPDATE debts SET balance = balance - ?, updated_at = datetime('now') WHERE name = ?`).run(bet.pl, stakeLinkOpen.person);
        db.prepare(`INSERT INTO debt_transactions (person, type, amount, reason, linked_bet_id) VALUES (?, 'stake_for_me', ?, ?, ?)`)
          .run(stakeLinkOpen.person, -bet.pl, 'Bet returned to open', betId);
      }
      db.prepare(`UPDATE bets SET result = 'open', pl = 0, fields = ?, settled_at = NULL WHERE id = ?`).run(JSON.stringify(parsed), betId);
      return;
    }

    for (const leg of legs) {
      const share = bet.total_stake > 0 ? leg.stake / bet.total_stake : 0;
      const legPl = pl * share;
      db.prepare(`UPDATE bet_legs SET settled = 1, leg_pl = ? WHERE id = ?`).run(legPl, leg.id);
      const stakeComponent = freeBet ? 0 : leg.stake;
      db.prepare(`UPDATE accounts SET balance = balance + ? + ?, updated_at = datetime('now') WHERE id = ?`)
        .run(stakeComponent, legPl, leg.account_id);
    }

    // If someone staked this bet, adjust their debt by the change in P/L — reversing
    // whatever was previously applied (if this is an override of an already-settled bet)
    // and applying the new figure. debt += pl matches the agreed rule exactly for both a
    // win (pl is the positive net profit) and a loss (pl is the negative stake amount).
    const stakeLink = db.prepare(`SELECT * FROM bet_external_stakes WHERE bet_id = ?`).get(betId);
    if (stakeLink) {
      const previousPl = bet.result !== 'open' ? bet.pl : 0;
      const delta = pl - previousPl;
      if (delta !== 0) {
        db.prepare(`UPDATE debts SET balance = balance + ?, updated_at = datetime('now') WHERE name = ?`).run(delta, stakeLink.person);
        db.prepare(`INSERT INTO debt_transactions (person, type, amount, reason, linked_bet_id) VALUES (?, 'stake_for_me', ?, ?, ?)`)
          .run(stakeLink.person, delta, `Bet settled: ${result}`, betId);
      }
    }

    // BFEX SP acts as fair odds once filled in — standard value-betting EV: Stake × (Odds/FairOdds - 1).
    if (typeof extraFields['BFEX SP'] === 'number' && extraFields['BFEX SP'] > 0 && typeof parsed.Odds === 'number' && bet.total_stake > 0) {
      parsed['EV'] = +(bet.total_stake * (parsed.Odds / extraFields['BFEX SP'] - 1)).toFixed(2);
    }

    // Bet Type corrected (Offers Normal <-> Free Bet) — recompute EV with the right formula.
    const fairVal = parsed.Fairs ?? parsed['Fair Odds'];
    if (extraFields['Bet Type'] && typeof parsed.Odds === 'number' && typeof fairVal === 'number' && fairVal > 0 && bet.total_stake > 0) {
      parsed['EV'] = +(freeBet
        ? bet.total_stake * (parsed.Odds - 1) / fairVal
        : bet.total_stake * (parsed.Odds / fairVal - 1)
      ).toFixed(2);
    }

    db.prepare(`UPDATE bets SET result = ?, pl = ?, fields = ?, settled_at = datetime('now') WHERE id = ?`).run(result, pl, JSON.stringify(parsed), betId);
  });

  try {
    const { result, pl, extraFields } = req.body;
    if (!['won', 'lost', 'void', 'placed', 'open'].includes(result)) return res.status(400).json({ ok: false, error: 'result must be won, lost, placed, void, or open' });
    if (result !== 'open' && typeof pl !== 'number') return res.status(400).json({ ok: false, error: 'pl must be a number' });
    settleBet(req.params.id, result, pl || 0, extraFields || {});
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(req.params.id);
    res.json({ ok: true, bet: { ...bet, fields: JSON.parse(bet.fields) } });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/bets/:id — removes the bet entirely, correctly reversing whatever
// balance effect it currently has on any linked account. A still-open bet only had its
// stake deducted at creation, so that gets given back. An already-settled bet had both the
// creation deduction AND the settlement payout applied — net effect was just the P/L, so
// only that gets reversed (undoing both halves at once).
router.delete('/bets/:id', (req, res) => {
  const deleteBet = db.transaction((betId) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    const legs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(betId);
    // Casino offers never deduct a stake but do apply their running P/L while still open, so deleting one
    // (open or finished) takes leg_pl back off the account.
    const casino = isCasinoType(bet.bet_type);
    if (casino && req.userRole === 'staff' && getBetTypeGroup(bet.bet_type) === 'buzzer') throw new Error('Only Buzzer can delete a Buzzer offer.');
    const freeBet = hasNoRealStake(bet.bet_type, bet.fields);
    for (const leg of legs) {
      if (bet.result === 'open' && !casino) {
        if (!freeBet) {
          db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`)
            .run(legCommitted(leg), leg.account_id);
        }
      } else {
        db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`)
          .run(leg.leg_pl || 0, leg.account_id);
      }
    }
    db.prepare(`DELETE FROM bet_legs WHERE bet_id = ?`).run(betId);
    db.prepare(`DELETE FROM bets WHERE id = ?`).run(betId);
    if (casino) db.prepare(`DELETE FROM todos WHERE kind = 'reward' AND bet_id = ? AND status = 'open'`).run(betId);
  });

  try {
    deleteBet(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/bets/:id/stake — corrects a bet's stake after the fact (e.g. the actual
// matched amount on BFEX didn't match what was logged). P/L is rescaled by the same ratio —
// mathematically correct since P/L is linear in stake for a fixed odds/result — and any
// linked account balance is properly reversed and reapplied to match the new figures.
// PATCH /api/ledger/bets/:id/field — body: { key, value }. Generic single-field correction
// for anything that isn't the stake column (which has its own dedicated endpoint above,
// since editing stake needs to proportionally rescale P/L and correct account balance).
// Recalculates EV automatically when Odds, Fair Odds/Fairs, or Bet Type change and a full
// Odds+FairOdds+Stake pairing is present — that's a safe, well-defined formula that never
// touches money.
//
// Also recalculates P/L (and adjusts account balance to match), but ONLY for the one case
// where the correct formula is completely unambiguous: a currently-Won, non-each-way bet,
// where Win P/L is always Stake × (Odds - 1) regardless of bet type or free-bet status
// (a free bet's win payout is identical to a normal one — only its loss differs). For any
// other result (Lost/Void/Placed) or an each-way type, P/L is deliberately left alone —
// those formulas depend on result type and bet type in ways that would risk moving real
// money incorrectly if guessed generically. Use the Settle/Override modal for those.
const FIELD_EDIT_EACH_WAY_TYPES = ['Dogs + Horses', 'Dogs + Horses (VA)', 'BB Horse', 'BB Golf', 'BB - RTP', 'Viper Horse', 'Viper Horse (VA)'];
router.patch('/bets/:id/field', (req, res) => {
  const doEdit = db.transaction((betId, key, value) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    const fields = JSON.parse(bet.fields);

    // Preserve the existing value's type (number stays a number) where sensible.
    const prevVal = fields[key];
    const numVal = parseFloat(value);
    fields[key] = (typeof prevVal === 'number' && !isNaN(numVal)) ? numVal : value;

    const recalcKeys = ['Odds', 'Fair Odds', 'Fairs', 'Bet Type'];
    if (recalcKeys.includes(key)) {
      const fairVal = typeof fields.Fairs === 'number' ? fields.Fairs : (typeof fields['Fair Odds'] === 'number' ? fields['Fair Odds'] : null);
      const evKey = ('EV £' in fields) ? 'EV £' : ('EV' in fields ? 'EV' : null);
      if (evKey && typeof fields.Odds === 'number' && fairVal && bet.total_stake > 0) {
        const isFreeBet = fields['Bet Type'] === 'Free Bet';
        fields[evKey] = +(isFreeBet
          ? bet.total_stake * (fields.Odds - 1) / fairVal
          : bet.total_stake * (fields.Odds / fairVal - 1)
        ).toFixed(2);
      }
    }

    let newPl = null;
    if (key === 'Odds' && bet.result === 'won' && !FIELD_EDIT_EACH_WAY_TYPES.includes(bet.bet_type) && typeof fields.Odds === 'number' && bet.total_stake > 0) {
      newPl = +(bet.total_stake * (fields.Odds - 1)).toFixed(2);
      const plDelta = newPl - bet.pl;
      const legs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(betId);
      for (const leg of legs) {
        const share = bet.total_stake > 0 ? leg.stake / bet.total_stake : 0;
        const legPlDelta = +(plDelta * share).toFixed(2);
        db.prepare(`UPDATE bet_legs SET leg_pl = leg_pl + ? WHERE id = ?`).run(legPlDelta, leg.id);
        db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`).run(legPlDelta, leg.account_id);
      }
    }

    db.prepare(`UPDATE bets SET fields = ?, pl = ? WHERE id = ?`).run(JSON.stringify(fields), newPl !== null ? newPl : bet.pl, betId);
    return { fields, pl: newPl !== null ? newPl : bet.pl };
  });

  try {
    const { key, value } = req.body;
    if (!key) return res.status(400).json({ ok: false, error: 'key is required' });
    const result = doEdit(req.params.id, key, value);
    res.json({ ok: true, fields: result.fields, pl: result.pl });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

router.patch('/bets/:id/stake', (req, res) => {
  const updateStake = db.transaction((betId, newStake) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    const oldStake = bet.total_stake;
    const ratio = oldStake > 0 ? newStake / oldStake : 1;
    const newPl = bet.result === 'open' ? 0 : +(bet.pl * ratio).toFixed(2);

    const legs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(betId);
    const freeBet = hasNoRealStake(bet.bet_type, bet.fields);
    for (const leg of legs) {
      const newLegStake = +(leg.stake * ratio).toFixed(2);
      const newLegPl = leg.settled ? +((leg.leg_pl || 0) * ratio).toFixed(2) : 0;
      const oldStakeComponent = freeBet ? 0 : leg.stake;
      const newStakeComponent = freeBet ? 0 : newLegStake;
      if (bet.result !== 'open') {
        // Reverse the old net effect (stake + P/L already applied), apply the new one.
        db.prepare(`UPDATE accounts SET balance = balance - ? - ? + ? + ?, updated_at = datetime('now') WHERE id = ?`)
          .run(oldStakeComponent, leg.leg_pl || 0, newStakeComponent, newLegPl, leg.account_id);
      } else {
        // Still open — only the initial stake deduction has happened, adjust just that.
        db.prepare(`UPDATE accounts SET balance = balance - ? + ?, updated_at = datetime('now') WHERE id = ?`)
          .run(oldStakeComponent, newStakeComponent, leg.account_id);
      }
      db.prepare(`UPDATE bet_legs SET stake = ?, leg_pl = ? WHERE id = ?`).run(newLegStake, newLegPl, leg.id);
    }

    // Also update whichever stake-like key sits in the stored fields, so the displayed
    // table cell matches too, not just the underlying total_stake column.
    const fields = JSON.parse(bet.fields);
    const stakeKey = Object.keys(fields).find(k => k.toLowerCase().replace(/[^a-z]/g,'') === 'stake' || k.toLowerCase().replace(/[^a-z]/g,'') === 'totalstake');
    if (stakeKey) fields[stakeKey] = newStake;

    // EV is linear in stake for every formula used across every bet type (standard,
    // each-way, SNR free bet, blended) — so rescaling by the same ratio as P/L is always
    // correct here, without needing to know which specific formula produced it originally.
    const evKey = ('EV £' in fields) ? 'EV £' : ('EV' in fields ? 'EV' : null);
    if (evKey && typeof fields[evKey] === 'number') fields[evKey] = +(fields[evKey] * ratio).toFixed(2);

    db.prepare(`UPDATE bets SET total_stake = ?, pl = ?, fields = ? WHERE id = ?`).run(newStake, newPl, JSON.stringify(fields), betId);
    return newPl;
  });

  try {
    const newStake = parseFloat(req.body.stake);
    if (!(newStake > 0)) return res.status(400).json({ ok: false, error: 'stake must be a positive number' });
    const newPl = updateStake(req.params.id, newStake);
    res.json({ ok: true, pl: newPl });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/bets/:id/casino-balance — corrects any of the four Casino balance
// fields (Wager/Bonus Starting/Finish Balance). Total P/L is recomputed from the four
// values, and any linked account balance is properly adjusted to match the new figure.
const CASINO_BALANCE_KEYS = ['Wager Starting Balance', 'Wager Finish Balance', 'Bonus Starting Balance', 'Bonus Finish Balance'];
// Multi-row offers (2026-12-21, user: "50 free spins credited 4 days in a row"): fields.Rows = how many balance
// rows the offer has; row 0 is the usual four fields, rows 1+ live in fields['Extra Rows'] (objects with the same
// four keys). Offer P/L = sum over every row; the offer only settles once EVERY row has a complete wager or bonus pair.
function casinoRowList(fields) {
  const extra = Array.isArray(fields['Extra Rows']) ? fields['Extra Rows'] : [];
  return [fields, ...extra.map(r => r || {})];
}
function casinoRowComplete(r) {
  const n = k => typeof r[k] === 'number';
  // 2026-12-21 (user): a row is only complete when ALL four columns are filled in; otherwise the offer stays Open until
  // the Finished box is ticked by hand.
  return n('Wager Starting Balance') && n('Wager Finish Balance') && n('Bonus Starting Balance') && n('Bonus Finish Balance');
}
function casinoOfferPl(fields) {
  return +casinoRowList(fields).reduce((t, r) => t + ((r['Wager Finish Balance'] || 0) - (r['Wager Starting Balance'] || 0)) + ((r['Bonus Finish Balance'] || 0) - (r['Bonus Starting Balance'] || 0)), 0).toFixed(2);
}
// Saves `fields` on the bet and brings its settlement in line: settle when complete, correct a settled one,
// or reopen a settled one that has just gained an unfinished row. Runs inside a transaction.
function applyCasinoFields(betId, bet, fields) {
  // 2026-12-21 (user): the account balance follows the offer's running P/L, even while it is still in progress.
  // bet_legs.leg_pl is the amount already applied to the account (open or finished); every edit applies only the difference.
  const newPl = casinoOfferPl(fields);
  const finished = casinoRowList(fields).every(casinoRowComplete) || !!fields['Finished'];
  const legs = db.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?`).all(betId);
  const totalLegStake = legs.reduce((s, l) => s + l.stake, 0);
  const share = leg => totalLegStake > 0 ? leg.stake / totalLegStake : (legs.length ? 1 / legs.length : 0);
  for (const leg of legs) {
    const newLegPl = +(newPl * share(leg)).toFixed(2);
    const delta = +(newLegPl - (leg.leg_pl || 0)).toFixed(2);
    if (delta) db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`).run(delta, leg.account_id);
    db.prepare(`UPDATE bet_legs SET settled = ?, leg_pl = ? WHERE id = ?`).run(finished ? 1 : 0, newLegPl, leg.id);
  }
  // A row counts as filled in once either pair is (bonus-only / wager-only offers); every row must be, or Finished ticked.
  const newResult = !finished ? 'open' : newPl > 0 ? 'won' : newPl < 0 ? 'lost' : 'void';
  const settledAt = !finished ? null : (bet.result !== 'open' && bet.settled_at) ? bet.settled_at : new Date().toISOString().slice(0, 19).replace('T', ' ');
  db.prepare(`UPDATE bets SET pl = ?, fields = ?, result = ?, settled_at = ? WHERE id = ?`).run(newPl, JSON.stringify(fields), newResult, settledAt, betId);
  return { pl: newPl, result: newResult };
}

// PATCH /api/ledger/bets/:id/casino-balance — corrects any of the four Casino balance fields (Wager/Bonus
// Starting/Finish Balance) on row `row` (0 = the offer's own row, the default; 1+ = extra rows).
// Total P/L is recomputed across every row and the linked account balance adjusted to match.
// Hand over to Assistant (2026-12-21, user): a Buzzer-sheet Casino offer flagged fields['Handed Over'] stays on the Buzzer
// sheet (P/L, account balance) but Assistant staff can see it on their Casino sheet and fill in rows / reward date.
function casinoStaffBlocked(req, bet) {
  if (req.userRole !== 'staff' || !bet) return false;
  if (getBetTypeGroup(bet.bet_type) !== 'buzzer') return false;
  let f = {}; try { f = JSON.parse(bet.fields); } catch (e) {}
  return !(isCasinoType(bet.bet_type) && f['Handed Over']);
}
// POST /api/ledger/bets/:id/handover — body { on: true|false }. Admin only.
router.post('/bets/:id/handover', requireAdmin, (req, res) => {
  try {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(req.params.id);
    if (!bet) return res.status(404).json({ ok: false, error: 'Bet not found' });
    if (bet.bet_type !== 'Casino (Personal)') return res.status(400).json({ ok: false, error: 'Only Buzzer Casino offers can be handed over' });
    const fields = JSON.parse(bet.fields);
    if ((req.body || {}).on === false) delete fields['Handed Over']; else fields['Handed Over'] = 1;
    db.prepare(`UPDATE bets SET fields = ? WHERE id = ?`).run(JSON.stringify(fields), bet.id);
    res.json({ ok: true, handedOver: !!fields['Handed Over'] });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});
// GET /api/ledger/bets/handed-over — open handed-over offers, for the Assistant Casino sheet (staff + admin). Only the
// offer-level fields staff need are returned, never the rest of the Buzzer sheet.
router.get('/bets/handed-over', (req, res) => {
  try {
    const rows = db.prepare(`SELECT * FROM bets WHERE bet_type = 'Casino (Personal)' AND json_extract(fields, '$."Handed Over"') = 1 AND result = 'open' ORDER BY date DESC, id DESC`).all();
    const legStmt = db.prepare(`SELECT a.account_id AS code, a.bookie FROM bet_legs l JOIN accounts a ON a.id = l.account_id WHERE l.bet_id = ? LIMIT 1`);
    res.json({ ok: true, bets: rows.map(b => {
      const f = JSON.parse(b.fields); const leg = legStmt.get(b.id) || {};
      return { id: b.id, date: b.date, result: b.result, bookie: leg.bookie || f.Bookie || '', account: leg.code || '', fields: Object.fromEntries(Object.entries(f).filter(([k]) => k !== 'EV')) };
    }) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.patch('/bets/:id/casino-balance', (req, res) => {
  const updateBalance = db.transaction((betId, newVals) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    if (casinoStaffBlocked(req, bet)) throw new Error('Staff can only edit Assistant sheets or offers handed over to them.');
    const fields = JSON.parse(bet.fields);
    const row = parseInt(newVals.row, 10) || 0;
    let target = fields;
    if (row > 0) {
      const extra = Array.isArray(fields['Extra Rows']) ? fields['Extra Rows'] : [];
      if (row > extra.length) throw new Error('That row does not exist');
      target = extra[row - 1] = extra[row - 1] || {};
      fields['Extra Rows'] = extra;
    }
    CASINO_BALANCE_KEYS.forEach(k => { if (newVals[k] !== undefined) target[k] = newVals[k]; });
    return applyCasinoFields(betId, bet, fields);
  });
  try {
    const result = updateBalance(req.params.id, req.body || {});
    res.json({ ok: true, pl: result.pl, result: result.result });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bets/:id/reward — body { date: 'YYYY-MM-DD' | '', days }. Sets (or clears) a Casino offer's reward date and its To Do reminder.
router.post('/bets/:id/reward', (req, res) => {
  try {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(req.params.id);
    if (!bet) return res.status(404).json({ ok: false, error: 'Bet not found' });
    if (!isCasinoType(bet.bet_type)) return res.status(400).json({ ok: false, error: 'Only Casino offers have a reward date' });
    if (casinoStaffBlocked(req, bet)) return res.status(403).json({ ok: false, error: 'Staff can only edit Assistant sheets or offers handed over to them.' });
    const date = String((req.body || {}).date || '').trim();
    const days = parseInt((req.body || {}).days, 10) || 0;
    if (date && !validYmd(date)) return res.status(400).json({ ok: false, error: 'date must be YYYY-MM-DD' });
    const fields = JSON.parse(bet.fields);
    const row = parseInt((req.body || {}).row, 10) || 0;
    let target = fields;
    if (row > 0) {
      const extra = Array.isArray(fields['Extra Rows']) ? fields['Extra Rows'] : [];
      if (row > extra.length) return res.status(400).json({ ok: false, error: 'That row does not exist' });
      target = extra[row - 1] = extra[row - 1] || {};
    }
    if (date) { target['Reward Date'] = date; if (days > 0) target['Reward Days'] = days; else delete target['Reward Days']; }
    else { delete target['Reward Date']; delete target['Reward Days']; }
    db.prepare(`UPDATE bets SET fields = ? WHERE id = ?`).run(JSON.stringify(fields), bet.id);
    setRewardTodo(bet.id, fields, date, days, req.username, row);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bets/:id/casino-finished — body { on }. Ticks/unticks the Finished box. Ticked = the offer is finished even with
// unfilled columns (they count as £0); unticked = back to Open unless every column is filled in.
router.post('/bets/:id/casino-finished', (req, res) => {
  const run = db.transaction(betId => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    if (!isCasinoType(bet.bet_type)) throw new Error('Only Casino offers have a Finished box');
    if (casinoStaffBlocked(req, bet)) throw new Error('Staff can only edit Assistant sheets or offers handed over to them.');
    const fields = JSON.parse(bet.fields);
    if ((req.body || {}).on === false) delete fields['Finished']; else fields['Finished'] = 1;
    return applyCasinoFields(betId, bet, fields);
  });
  try { res.json(Object.assign({ ok: true }, run(req.params.id))); }
  catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bets/:id/casino-note — body { note }. Free-text extra details on a Casino offer (blank clears it).
router.post('/bets/:id/casino-note', (req, res) => {
  try {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(req.params.id);
    if (!bet) return res.status(404).json({ ok: false, error: 'Bet not found' });
    if (!isCasinoType(bet.bet_type)) return res.status(400).json({ ok: false, error: 'Only Casino offers have a note' });
    if (casinoStaffBlocked(req, bet)) return res.status(403).json({ ok: false, error: 'Staff can only edit Assistant sheets or offers handed over to them.' });
    const note = String((req.body || {}).note || '').trim().slice(0, 1000);
    const fields = JSON.parse(bet.fields);
    if (note) fields['Offer Note'] = note; else delete fields['Offer Note'];
    db.prepare(`UPDATE bets SET fields = ? WHERE id = ?`).run(JSON.stringify(fields), bet.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bets/:id/casino-add-row — one more balance row on a Casino offer (e.g. the next day's free spins).
// A settled offer is reopened until the new row is filled in.
router.post('/bets/:id/casino-add-row', (req, res) => {
  const add = db.transaction(betId => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    if (!isCasinoType(bet.bet_type)) throw new Error('Only Casino offers have balance rows');
    if (casinoStaffBlocked(req, bet)) throw new Error('Staff can only edit Assistant sheets or offers handed over to them.');
    const fields = JSON.parse(bet.fields);
    const extra = Array.isArray(fields['Extra Rows']) ? fields['Extra Rows'] : [];
    extra.push({ 'Wager Starting Balance': null, 'Wager Finish Balance': null, 'Bonus Starting Balance': null, 'Bonus Finish Balance': null });
    fields['Extra Rows'] = extra;
    fields['Rows'] = extra.length + 1;
    delete fields['Finished']; // a new row means the offer is in progress again
    return Object.assign(applyCasinoFields(betId, bet, fields), { rows: fields['Rows'] });
  });
  try { res.json(Object.assign({ ok: true }, add(req.params.id))); }
  catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bets/:id/casino-delete-row — body { row } (1+ = Extra Rows[row-1]; the offer's own row can't be removed).
// Drops that row and its reward reminder, renumbers the reminders below it, and re-settles on the remaining rows.
router.post('/bets/:id/casino-delete-row', (req, res) => {
  const remove = db.transaction((betId, row) => {
    const bet = db.prepare(`SELECT * FROM bets WHERE id = ?`).get(betId);
    if (!bet) throw new Error('Bet not found');
    if (!isCasinoType(bet.bet_type)) throw new Error('Only Casino offers have balance rows');
    if (casinoStaffBlocked(req, bet)) throw new Error('Staff can only edit Assistant sheets or offers handed over to them.');
    const fields = JSON.parse(bet.fields);
    const extra = Array.isArray(fields['Extra Rows']) ? fields['Extra Rows'] : [];
    if (!(row >= 1 && row <= extra.length)) throw new Error('That row does not exist');
    extra.splice(row - 1, 1);
    if (extra.length) { fields['Extra Rows'] = extra; fields['Rows'] = extra.length + 1; }
    else { delete fields['Extra Rows']; delete fields['Rows']; }
    db.prepare(`DELETE FROM todos WHERE kind = 'reward' AND bet_id = ? AND status = 'open' AND COALESCE(reward_row, 0) = ?`).run(bet.id, row);
    const later = db.prepare(`SELECT id, note, reward_row FROM todos WHERE kind = 'reward' AND bet_id = ? AND reward_row > ?`).all(bet.id, row);
    for (const t of later) {
      db.prepare(`UPDATE todos SET reward_row = ?, note = ? WHERE id = ?`)
        .run(t.reward_row - 1, String(t.note || '').replace('ROW ' + (t.reward_row + 1), 'ROW ' + t.reward_row), t.id);
    }
    return Object.assign(applyCasinoFields(bet.id, bet, fields), { rows: extra.length + 1 });
  });
  try { res.json(Object.assign({ ok: true }, remove(req.params.id, parseInt((req.body || {}).row, 10) || 0))); }
  catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/bets/open-summary — per bet_type counts of open bets, for building the
// Open Bets page's tab bar (only showing types that actually have something open).
// ================== CUSTOM SHEETS (user-defined bet trackers) ==================
const CUSTOM_SHEET_COLUMN_TYPES = [
  'Date', 'Result', 'Account ID', 'Bookie', 'Bet Type', 'Bet Description',
  'Bet 1', 'Bet 2', 'Bet 3', 'Bet 4', 'Bet 5', 'Bet 6', 'Bet 7',
  'Back Odds', 'Fair Odds', 'Stake', 'Winnings', 'EV', 'P/L', 'Custom'
];

router.get('/custom-sheets', (req, res) => {
  try {
    const rows = db.prepare(`SELECT * FROM custom_sheets ORDER BY created_at`).all();
    res.json({ ok: true, sheets: rows.map(r => ({ ...r, columns: JSON.parse(r.columns) })) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/sharp-placed (2026-12-02) — every leg already logged on EITHER SharpBetting sheet (Assistant's
// "SharpBetting" and Buzzer's "SharpBetting Buzzer") in the last 4 days, so the multiples builder can skip selections
// that are already in a placed slip. Deliberately legs only (no stakes/accounts): Staff may call it even though they
// can't read the Buzzer sheet itself. Leg text is "<Match>: <Selection> @ <odds>"; the odds are stripped here.
router.get('/sharp-placed', (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, bet_type, date, fields FROM bets
                             WHERE bet_type IN ('SharpBetting', 'SharpBetting Buzzer') AND date(date) >= date('now', '-4 days')`).all();
    const legs = [];
    for (const r of rows) {
      let f = {}; try { f = JSON.parse(r.fields || '{}'); } catch (_) {}
      for (let i = 1; i <= 7; i++) {
        let t = String(f['Bet ' + i] || '').trim();
        // some legs were pasted straight off the SharpBetting site: "<Match>\t<Selection>\t<Book>\t<odds>" -> "<Match>: <Selection>"
        if (t.includes('\t')) { const p = t.split('\t').map(x => x.trim()); t = p[0] + ': ' + (p[1] || ''); }
        t = t.replace(/\s*@\s*[\d.]+\s*$/, '').trim();
        if (t) legs.push({ leg: t, sheet: r.bet_type, betId: r.id });
      }
    }
    res.json({ ok: true, legs });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/custom-sheets — body: { key, user_group, columns: [{type, label?}, ...] }
router.post('/custom-sheets', (req, res) => {
  try {
    const { key, user_group, columns } = req.body;
    if (!key || !key.trim()) return res.status(400).json({ ok: false, error: 'Sheet name is required' });
    if (!['buzzer', 'assistant'].includes(user_group)) return res.status(400).json({ ok: false, error: 'user_group must be buzzer or assistant' });
    if (req.userRole === 'staff' && user_group === 'buzzer') return res.status(403).json({ ok: false, error: 'Staff can only create Assistant sheets.' });
    if (!Array.isArray(columns) || !columns.length) return res.status(400).json({ ok: false, error: 'At least one column is required' });
    for (const c of columns) {
      if (!CUSTOM_SHEET_COLUMN_TYPES.includes(c.type)) return res.status(400).json({ ok: false, error: `Unrecognised column type: ${c.type}` });
      if (c.type === 'Custom' && (!c.label || !c.label.trim())) return res.status(400).json({ ok: false, error: 'Custom columns need a name' });
      if (c.type === 'Custom' && c.isDropdown && (!Array.isArray(c.options) || !c.options.length)) return res.status(400).json({ ok: false, error: `"${c.label}" is set as a dropdown but has no options` });
    }
    const existing = db.prepare(`SELECT 1 FROM custom_sheets WHERE key = ?`).get(key.trim());
    if (existing) return res.status(409).json({ ok: false, error: `A sheet named "${key.trim()}" already exists` });
    db.prepare(`INSERT INTO custom_sheets (key, user_group, columns) VALUES (?, ?, ?)`).run(key.trim(), user_group, JSON.stringify(columns));
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PUT /api/ledger/custom-sheets/:key — corrects an existing sheet's column definitions.
// Doesn't touch any bets already logged under it; only affects the form/tracker going
// forward.
router.put('/custom-sheets/:key', (req, res) => {
  try {
    const { columns } = req.body;
    const existing = db.prepare(`SELECT * FROM custom_sheets WHERE key = ?`).get(req.params.key);
    if (!existing) return res.status(404).json({ ok: false, error: 'Sheet not found' });
    if (!Array.isArray(columns) || !columns.length) return res.status(400).json({ ok: false, error: 'At least one column is required' });
    for (const c of columns) {
      if (!CUSTOM_SHEET_COLUMN_TYPES.includes(c.type)) return res.status(400).json({ ok: false, error: `Unrecognised column type: ${c.type}` });
      if (c.type === 'Custom' && (!c.label || !c.label.trim())) return res.status(400).json({ ok: false, error: 'Custom columns need a name' });
      if (c.type === 'Custom' && c.isDropdown && (!Array.isArray(c.options) || !c.options.length)) return res.status(400).json({ ok: false, error: `"${c.label}" is set as a dropdown but has no options` });
    }
    db.prepare(`UPDATE custom_sheets SET columns = ? WHERE key = ?`).run(JSON.stringify(columns), req.params.key);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// ================== BANKROLL BREAKDOWN ==================

function computeLiquidBankroll() {
  const bankTotal = db.prepare(`SELECT COALESCE(SUM(starting_balance),0) t FROM banks WHERE owner IS NULL OR owner = 'Jordan'`).get().t;
  const accountTotal = db.prepare(`SELECT COALESCE(SUM(balance),0) t FROM accounts WHERE status NOT IN ('closed')`).get().t;
  // Withdrawals not yet landed in a bank are still ours (2027-01-01, user).
  const pendingTotal = db.prepare(`SELECT COALESCE(SUM(amount),0) t FROM withdrawals WHERE status = 'pending'`).get().t;
  return bankTotal + accountTotal + pendingTotal;
}

function computeBankrollFigures() {
  const liquid = computeLiquidBankroll();
  const manual = db.prepare(`SELECT * FROM bankroll_manual ORDER BY category, label`).all();
  const totals = { savings: 0, pension: 0, misc: 0, business: 0 };
  manual.forEach(m => { if (totals[m.category] !== undefined) totals[m.category] += m.amount; });
  const debts = db.prepare(`SELECT * FROM debts ORDER BY name`).all();
  const debtTotal = debts.reduce((s, d) => s + d.balance, 0);
  // Jordan's credit cards come off net assets (the card_payment already leaves the banks).
  const cardOwed = bankLedger ? bankLedger.listCards('Jordan').reduce((s, c) => s + c.owed, 0) : 0;
  const netAsset = liquid + totals.savings + totals.pension + totals.misc + totals.business + debtTotal - cardOwed;
  return { liquid, manual, totals, debts, debtTotal, cardOwed, netAsset };
}

// Takes a monthly snapshot if today is the last day of the month (or later) and this month
// hasn't been captured yet, and backfills the previous month too if nobody visited on its
// last day. Uses current live figures — for the current month that's exactly what's wanted
// if it genuinely is the last day; the backfill for a missed previous month is a best-effort
// approximation rather than a true point-in-time capture, since there's no scheduler on this
// server to guarantee an exact-midnight snapshot.
function maybeSnapshotBankroll() {
  const now = new Date();
  const thisMonth = now.toISOString().slice(0, 7); // 'YYYY-MM'
  const isLastDayOrLater = (() => {
    const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    return now.getDate() >= lastDay;
  })();
  const figures = computeBankrollFigures();
  const snapshotRow = (month) => {
    const exists = db.prepare(`SELECT 1 FROM bankroll_snapshots WHERE month = ?`).get(month);
    if (exists) return;
    db.prepare(
      `INSERT INTO bankroll_snapshots (month, liquid_bankroll, net_asset, savings_total, pension_total, misc_total, debt_total)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(month, figures.liquid, figures.netAsset, figures.totals.savings, figures.totals.pension, figures.totals.misc, figures.debtTotal);
  };
  if (isLastDayOrLater) snapshotRow(thisMonth);
  // Backfill last month if it was never captured (nobody visited on its last day).
  const prevMonthDate = new Date(now.getFullYear(), now.getMonth(), 0);
  const prevMonth = prevMonthDate.toISOString().slice(0, 7);
  const prevExists = db.prepare(`SELECT 1 FROM bankroll_snapshots WHERE month = ?`).get(prevMonth);
  if (!prevExists && now.getDate() <= 5) snapshotRow(prevMonth); // only backfill in the first few days of a new month
}

// GET /api/ledger/bankroll — live figures + manual entries + debts + snapshot history
router.get('/bankroll', (req, res) => {
  try {
    maybeSnapshotBankroll();
    const figures = computeBankrollFigures();
    const kellyStake = figures.liquid * 0.10;
    const snapshots = db.prepare(`SELECT * FROM bankroll_snapshots ORDER BY month DESC LIMIT 24`).all();
    res.json({ ok: true, ...figures, kellyStake, snapshots });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bankroll/manual — body: { category, label, amount }. Upserts by
// category+label so re-saving the same line item updates it rather than duplicating.
router.post('/bankroll/manual', (req, res) => {
  try {
    const { category, label, amount } = req.body;
    if (!['savings', 'pension', 'misc', 'business'].includes(category)) return res.status(400).json({ ok: false, error: 'category must be savings, pension, misc, or business' });
    if (!label || !label.trim()) return res.status(400).json({ ok: false, error: 'label is required' });
    const amt = parseFloat(amount) || 0;
    const existing = db.prepare(`SELECT id FROM bankroll_manual WHERE category = ? AND label = ?`).get(category, label.trim());
    if (existing) {
      db.prepare(`UPDATE bankroll_manual SET amount = ?, updated_at = datetime('now') WHERE id = ?`).run(amt, existing.id);
    } else {
      db.prepare(`INSERT INTO bankroll_manual (category, label, amount) VALUES (?, ?, ?)`).run(category, label.trim(), amt);
    }
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

router.delete('/bankroll/manual/:id', (req, res) => {
  try {
    db.prepare(`DELETE FROM bankroll_manual WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/debts — body: { name }. Adds a new person, starting at £0.
router.post('/debts', (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ ok: false, error: 'name is required' });
    db.prepare(`INSERT INTO debts (name, balance) VALUES (?, 0) ON CONFLICT(name) DO NOTHING`).run(name.trim());
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/debts/:name — body: { amount, reason }. Directly adjusts a person's
// balance by a signed amount (positive = they now owe more), recording it in history same
// as every other debt-affecting event.
router.patch('/debts/:name', (req, res) => {
  const doAdjust = db.transaction((name, amount, reason) => {
    const existing = db.prepare(`SELECT * FROM debts WHERE name = ?`).get(name);
    if (!existing) throw new Error('Person not found');
    db.prepare(`UPDATE debts SET balance = balance + ?, updated_at = datetime('now') WHERE name = ?`).run(amount, name);
    db.prepare(`INSERT INTO debt_transactions (person, type, amount, reason) VALUES (?, 'transaction', ?, ?)`).run(name, amount, reason || '');
  });
  try {
    const amount = parseFloat(req.body.amount);
    if (isNaN(amount) || amount === 0) return res.status(400).json({ ok: false, error: 'amount must be a non-zero number' });
    doAdjust(req.params.name, amount, req.body.reason);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/debt-transactions?person=X (optional — omit for everyone)
router.get('/debt-transactions', (req, res) => {
  try {
    const { person } = req.query;
    const rows = person
      ? db.prepare(`SELECT * FROM debt_transactions WHERE person = ? ORDER BY date DESC LIMIT 500`).all(person)
      : db.prepare(`SELECT * FROM debt_transactions ORDER BY date DESC LIMIT 500`).all();
    res.json({ ok: true, transactions: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== SPENDINGS (Bankroll Breakdown page) ==================

// GET /api/ledger/spendings
router.get('/spendings', (req, res) => {
  try {
    const rows = db.prepare(`SELECT * FROM spendings ORDER BY date DESC LIMIT 500`).all();
    res.json({ ok: true, spendings: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/spendings — body: { bank, direction, amount, details }. Moves money
// in/out of the given bank's live balance, same as a bank transaction, and records it
// permanently in this separate personal-spending history.
router.post('/spendings', (req, res) => {
  const doAdd = db.transaction((bank, direction, amount, details) => {
    const delta = direction === 'in' ? amount : -amount;
    db.prepare(`UPDATE banks SET starting_balance = starting_balance + ? WHERE name = ?`).run(delta, bank);
    const info = db.prepare(`INSERT INTO spendings (bank, direction, amount, details) VALUES (?, ?, ?, ?)`).run(bank, direction, amount, details || '');
    return info.lastInsertRowid;
  });
  try {
    const { bank, direction, amount, details } = req.body;
    if (!bank || !bank.trim()) return res.status(400).json({ ok: false, error: 'bank is required' });
    if (!['in', 'out'].includes(direction)) return res.status(400).json({ ok: false, error: 'direction must be in or out' });
    const amt = parseFloat(amount);
    if (!(amt > 0)) return res.status(400).json({ ok: false, error: 'amount must be a positive number' });
    const bankExists = db.prepare(`SELECT 1 FROM banks WHERE name = ?`).get(bank.trim());
    if (!bankExists) return res.status(400).json({ ok: false, error: `Bank "${bank.trim()}" not found` });
    const id = doAdd(bank.trim(), direction, amt, details);
    res.json({ ok: true, id });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/spendings/:id — corrects the amount, adjusting the bank balance by the
// difference in the correct direction.
router.patch('/spendings/:id', (req, res) => {
  const doEdit = db.transaction((id, newAmount) => {
    const row = db.prepare(`SELECT * FROM spendings WHERE id = ?`).get(id);
    if (!row) throw new Error('Spending entry not found');
    const diff = newAmount - row.amount;
    const delta = row.direction === 'in' ? diff : -diff;
    db.prepare(`UPDATE banks SET starting_balance = starting_balance + ? WHERE name = ?`).run(delta, row.bank);
    db.prepare(`UPDATE spendings SET amount = ? WHERE id = ?`).run(newAmount, id);
  });
  try {
    const newAmount = parseFloat(req.body.amount);
    if (!(newAmount > 0)) return res.status(400).json({ ok: false, error: 'amount must be a positive number' });
    doEdit(req.params.id, newAmount);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/spendings/:id — reverses its effect on the bank balance and removes it.
router.delete('/spendings/:id', (req, res) => {
  const doDelete = db.transaction((id) => {
    const row = db.prepare(`SELECT * FROM spendings WHERE id = ?`).get(id);
    if (!row) throw new Error('Spending entry not found');
    const delta = row.direction === 'in' ? -row.amount : row.amount;
    db.prepare(`UPDATE banks SET starting_balance = starting_balance + ? WHERE name = ?`).run(delta, row.bank);
    db.prepare(`DELETE FROM spendings WHERE id = ?`).run(id);
  });
  try {
    doDelete(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// ================== EXTERNAL STAKING ==================

// POST /api/ledger/bet-external-stakes — body: { bet_id, person }. Links an already-created
// real bet to the person who staked it, so settling it through the normal Settle modal
// later also adjusts their debt automatically.
router.post('/bet-external-stakes', (req, res) => {
  try {
    const { bet_id, person } = req.body;
    if (!bet_id || !person || !person.trim()) return res.status(400).json({ ok: false, error: 'bet_id and person are required' });
    db.prepare(`INSERT INTO bet_external_stakes (bet_id, person) VALUES (?, ?)`).run(bet_id, person.trim());
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/external-stakes?status=open|settled (optional)
router.get('/external-stakes', (req, res) => {
  try {
    const { status } = req.query;
    const rows = status
      ? db.prepare(`SELECT es.*, a.account_id AS account_code, a.bookie FROM external_stakes es JOIN accounts a ON a.id = es.account_id WHERE es.result = ? ORDER BY es.date DESC`).all(status === 'open' ? 'open' : status)
      : db.prepare(`SELECT es.*, a.account_id AS account_code, a.bookie FROM external_stakes es JOIN accounts a ON a.id = es.account_id ORDER BY es.date DESC LIMIT 500`).all();
    res.json({ ok: true, stakes: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/external-stakes — "staked by me": places real money from one of our
// accounts on someone else's behalf. Deducts the account balance for the stake (it's
// genuinely leaving the account), but does NOT create a bet — this never counts toward
// monthly P&L, it's tracked entirely here.
router.post('/external-stakes', (req, res) => {
  const doCreate = db.transaction((person, accountId, betDescription, odds, stake) => {
    const account = db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(accountId);
    if (!account) throw new Error('Account not found');
    db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(stake, accountId);
    const info = db.prepare(
      `INSERT INTO external_stakes (person, account_id, bet_description, odds, stake) VALUES (?, ?, ?, ?, ?)`
    ).run(person, accountId, betDescription, odds, stake);
    return info.lastInsertRowid;
  });
  try {
    const { person, account_id, bet_description, odds, stake } = req.body;
    if (!person || !person.trim()) return res.status(400).json({ ok: false, error: 'person is required' });
    if (!account_id) return res.status(400).json({ ok: false, error: 'account_id is required' });
    const oddsNum = parseFloat(odds), stakeNum = parseFloat(stake);
    if (!(oddsNum > 1)) return res.status(400).json({ ok: false, error: 'odds must be greater than 1' });
    if (!(stakeNum > 0)) return res.status(400).json({ ok: false, error: 'stake must be a positive number' });
    const id = doCreate(person.trim(), account_id, bet_description || '', oddsNum, stakeNum);
    res.json({ ok: true, id });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/external-stakes/:id/settle — body: { result: 'won'|'lost'|'open' }.
// Standard win/loss formula (this is a simple tracked stake, not a full bet with all the
// each-way/free-bet complexity). debt -= pl matches the agreed "staked by me" rule exactly
// — win decreases their debt by the profit, loss increases it by the stake. Properly
// reverses whatever was previously applied if this is a re-settle.
router.patch('/external-stakes/:id/settle', (req, res) => {
  const doSettle = db.transaction((id, result) => {
    const stake = db.prepare(`SELECT * FROM external_stakes WHERE id = ?`).get(id);
    if (!stake) throw new Error('External stake not found');
    const newPl = result === 'won' ? +(stake.stake * (stake.odds - 1)).toFixed(2) : result === 'lost' ? -stake.stake : 0;

    if (stake.result !== 'open') {
      // Reverse whatever was previously applied to their debt.
      db.prepare(`UPDATE debts SET balance = balance + ?, updated_at = datetime('now') WHERE name = ?`).run(stake.pl, stake.person);
    }
    if (result !== 'open') {
      db.prepare(`UPDATE debts SET balance = balance - ?, updated_at = datetime('now') WHERE name = ?`).run(newPl, stake.person);
      db.prepare(`INSERT INTO debt_transactions (person, type, amount, reason, linked_external_stake_id) VALUES (?, 'stake_by_me', ?, ?, ?)`)
        .run(stake.person, -newPl, `External stake settled: ${result}`, id);
    }
    db.prepare(`UPDATE external_stakes SET result = ?, pl = ?, settled_at = ? WHERE id = ?`)
      .run(result, newPl, result === 'open' ? null : new Date().toISOString(), id);
  });
  try {
    const { result } = req.body;
    if (!['won', 'lost', 'open'].includes(result)) return res.status(400).json({ ok: false, error: 'result must be won, lost, or open' });
    doSettle(req.params.id, result);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/external-stakes/:id — for one added in error. Reverses the account
// deduction (if still open) or the settled effect (if already settled) before deleting.
router.delete('/external-stakes/:id', (req, res) => {
  const doDelete = db.transaction((id) => {
    const stake = db.prepare(`SELECT * FROM external_stakes WHERE id = ?`).get(id);
    if (!stake) throw new Error('External stake not found');
    if (stake.result === 'open') {
      db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = datetime('now') WHERE id = ?`).run(stake.stake, stake.account_id);
    } else {
      db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(stake.pl, stake.account_id);
      db.prepare(`UPDATE debts SET balance = balance + ?, updated_at = datetime('now') WHERE name = ?`).run(stake.pl, stake.person);
    }
    db.prepare(`DELETE FROM external_stakes WHERE id = ?`).run(id);
  });
  try {
    doDelete(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/debt-transactions — plain "Add Transaction": body { person, direction,
// amount, reason }. direction 'from' = money from them (their debt increases), 'to' =
// money to them (their debt decreases) — matching the agreed sign convention exactly.
router.post('/debt-transactions', (req, res) => {
  const doAdd = db.transaction((person, signedAmount, reason) => {
    const existing = db.prepare(`SELECT 1 FROM debts WHERE name = ?`).get(person);
    if (!existing) throw new Error('Person not found — add them first');
    db.prepare(`UPDATE debts SET balance = balance + ?, updated_at = datetime('now') WHERE name = ?`).run(signedAmount, person);
    db.prepare(`INSERT INTO debt_transactions (person, type, amount, reason) VALUES (?, 'transaction', ?, ?)`).run(person, signedAmount, reason || '');
  });
  try {
    const { person, direction, amount, reason } = req.body;
    if (!person || !person.trim()) return res.status(400).json({ ok: false, error: 'person is required' });
    if (!['to', 'from'].includes(direction)) return res.status(400).json({ ok: false, error: 'direction must be to or from' });
    const amt = parseFloat(amount);
    if (!(amt > 0)) return res.status(400).json({ ok: false, error: 'amount must be a positive number' });
    const signedAmount = direction === 'from' ? amt : -amt;
    doAdd(person.trim(), signedAmount, reason || '');
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// ================== ASSISTANT TO-DO ==================

// ---- Casino offer reward reminders (2026-12-21, user) ----
// A Casino offer can carry a Reward Date (+ days it stays available). That makes a dated To Do: it sits in
// "Upcoming" until its day, then shows in Open and pings the bell once (audience 'staff' = Assistant AND Buzzer).
const ukToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
const addDaysYmd = (ymd, n) => { const t = new Date(ymd + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const fmtYmd = ymd => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
// 'ok' = on an Assistant sheet or handed over; 'buzzer' = still Buzzer-only (Assistant can see the reminder but not act on it yet).
function rewardHandState(betId) {
  const b = db.prepare(`SELECT bet_type, fields FROM bets WHERE id = ?`).get(betId);
  if (!b) return 'ok';
  if (getBetTypeGroup(b.bet_type) !== 'buzzer') return 'ok';
  let f = {}; try { f = JSON.parse(b.fields); } catch (e) {}
  return f['Handed Over'] ? 'ok' : 'buzzer';
}
function releaseDueTodos() {
  try {
    const due = db.prepare(`SELECT * FROM todos WHERE kind = 'reward' AND notified = 0 AND status = 'open' AND due_date <= ?`).all(ukToday());
    for (const t of due) {
      pushNotification('todo', 'staff', 'Casino reward available', t.note + (rewardHandState(t.bet_id) === 'buzzer' ? ' — Buzzer\'s offer, not handed over yet: ask Buzzer if you want it' : ''));
      db.prepare(`UPDATE todos SET notified = 1 WHERE id = ?`).run(t.id);
    }
  } catch (e) { /* non-fatal */ }
}
setInterval(releaseDueTodos, 5 * 60 * 1000).unref();
// (Re)creates the reminder for one Casino bet; an empty date just removes it.
function setRewardTodo(betId, fields, date, days, createdBy, row) {
  row = row || 0; // 0 = the offer's first row, 1+ = Extra Rows[row-1]; each row has its own reminder
  db.prepare(`DELETE FROM todos WHERE kind = 'reward' AND bet_id = ? AND status = 'open' AND COALESCE(reward_row, 0) = ?`).run(betId, row);
  if (!date) return null;
  const leg = db.prepare(`SELECT a.account_id AS code, a.bookie FROM bet_legs l JOIN accounts a ON a.id = l.account_id WHERE l.bet_id = ? LIMIT 1`).get(betId) || {};
  const last = days > 0 ? addDaysYmd(date, days - 1) : null;
  const nRows = (Array.isArray(fields['Extra Rows']) ? fields['Extra Rows'].length : 0) + 1;
  const note = `${leg.bookie || fields.Bookie || 'Casino'} ${leg.code || ''} — ${fields.Offer || 'casino offer'}${nRows > 1 ? ' ROW ' + (row + 1) : ''}: reward credited ${fmtYmd(date)}` +
    (days > 0 ? `, available ${days} day${days === 1 ? '' : 's'} (last day ${fmtYmd(last)})` : '');
  const info = db.prepare(`INSERT INTO todos (note, urgency, created_by, due_date, available_days, bet_id, kind, reward_row) VALUES (?, 'today', ?, ?, ?, ?, 'reward', ?)`)
    .run(note.replace(/\s+—/, ' —'), createdBy || null, date, days > 0 ? days : null, betId, row);
  releaseDueTodos();
  return info.lastInsertRowid;
}
const validYmd = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(new Date(s + 'T12:00:00Z'));

// GET /api/ledger/todos?status=open|completed|problem|upcoming (optional — omit for everything)
// open = not dated, or dated and due; upcoming = open but dated in the future (soonest first).
router.get('/todos', (req, res) => {
  try {
    releaseDueTodos();
    const { status } = req.query;
    const today = ukToday();
    let rows;
    if (status === 'upcoming') rows = db.prepare(`SELECT * FROM todos WHERE status = 'open' AND due_date > ? ORDER BY due_date ASC, id ASC`).all(today);
    else if (status === 'open') rows = db.prepare(`SELECT * FROM todos WHERE status = 'open' AND (due_date IS NULL OR due_date <= ?) ORDER BY created_at DESC`).all(today);
    else if (status) rows = db.prepare(`SELECT * FROM todos WHERE status = ? ORDER BY created_at DESC`).all(status);
    else rows = db.prepare(`SELECT * FROM todos ORDER BY created_at DESC LIMIT 500`).all();
    rows.forEach(t => {
      if (t.kind !== 'reward') return;
      t.hand = rewardHandState(t.bet_id);
      try { const b = db.prepare(`SELECT fields FROM bets WHERE id = ?`).get(t.bet_id); t.offer_note = b ? (JSON.parse(b.fields)['Offer Note'] || '') : ''; } catch (e) { t.offer_note = ''; }
    });
    res.json({ ok: true, todos: rows, today });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/todos — body: { note, urgency }. Admin only.
router.post('/todos', requireAdmin, (req, res) => {
  try {
    const { note, urgency } = req.body;
    if (!note || !note.trim()) return res.status(400).json({ ok: false, error: 'note is required' });
    if (!['asap', 'today', 'week', 'whenever'].includes(urgency)) return res.status(400).json({ ok: false, error: 'urgency must be asap, today, week, or whenever' });
    const info = db.prepare(`INSERT INTO todos (note, urgency, created_by) VALUES (?, ?, ?)`).run(note.trim(), urgency, req.username || null);
    pushNotification('todo', 'staff', 'To Do request received', note.trim());
    res.json({ ok: true, id: info.lastInsertRowid });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/todos/:id/complete
router.patch('/todos/:id/complete', (req, res) => {
  try {
    db.prepare(`UPDATE todos SET status = 'completed', completed_at = datetime('now') WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/todos/:id/problem — body: { problem_note } (optional)
router.patch('/todos/:id/problem', (req, res) => {
  try {
    const { problem_note } = req.body;
    db.prepare(`UPDATE todos SET status = 'problem', problem_note = ? WHERE id = ?`).run(problem_note || null, req.params.id);
    pushNotification('todo', 'admin', 'Problem flagged on a To Do request', problem_note || null);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/todos/:id/reopen — puts a completed/problem item back to open, in case
// either side needs to undo a mistaken action.
router.patch('/todos/:id/reopen', (req, res) => {
  try {
    db.prepare(`UPDATE todos SET status = 'open', completed_at = NULL, problem_note = NULL WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/todos/:id — Admin only, for clearing out resolved items.
router.delete('/todos/:id', requireAdmin, (req, res) => {
  try {
    db.prepare(`DELETE FROM todos WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== NOTIFICATION FEED (header bell) ==================

// Insert one row into the notification feed. Best-effort — a feed write must never break the
// action that triggered it, so failures are swallowed. Shared by the To-Do hooks above; the
// lineup poller (notifications-poller.js) writes its own rows directly against the same table.
function pushNotification(type, audience, title, body) {
  try {
    db.prepare(`INSERT INTO notifications (type, audience, title, body) VALUES (?, ?, ?, ?)`)
      .run(type, audience || 'all', title, body || null);
  } catch (e) { /* non-fatal */ }
}

// GET /api/ledger/notifications — the header bell's feed. Open to every role (Calculator
// included, via the gate exception above). Rows older than 24h are pruned on read, giving
// the "clears every day" behaviour without a scheduler. audience gates visibility:
//   admin  -> all + admin + staff (nothing Staff sees is hidden from Admin)
//   staff  -> all + staff
//   others -> all only
router.get('/notifications', (req, res) => {
  try {
    releaseDueTodos();
    db.prepare(`DELETE FROM notifications WHERE created_at < datetime('now', '-24 hours')`).run();
    db.prepare(`DELETE FROM lineup_notify_state WHERE notified_at < datetime('now', '-24 hours')`).run();
    const audiences = req.userRole === 'admin' ? ['all', 'admin', 'staff']
      : req.userRole === 'staff' ? ['all', 'staff']
      : ['all'];
    if (req.username) audiences.push(`user:${req.username}`); // personal rows, e.g. balance errors for Jordan
    const placeholders = audiences.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT id, type, title, body, created_at FROM notifications
       WHERE audience IN (${placeholders}) ORDER BY id DESC LIMIT 200`
    ).all(...audiences);
    res.json({ ok: true, notifications: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== MATCH PREDICTIONS (Today's Matches corner/pen takers) ==================
//
// GET /api/ledger/match-predictions?date=YYYYMMDD
// For every fixture that day: lineup-confirmed status for each side (drives the green team
// names) plus, once a side's XI is confirmed, predicted corner taker(s) and penalty taker
// from the corner-model. corner-model/ is deployed separately to the DO box (like oc-scraper)
// so its absence is non-fatal — the route still returns lineup status.
// Corner taker / corner threat (target) predictions switched off 2026-10-10, back on 2026-10-30 (user) — the edge had gone
// and predictForTeam + its prediction log/settlement were dead weight on every match-predictions
// poll. Everything is left in place: flip this back to true to bring the Today's Matches corner
// columns, the Corner bet stats panel and the Bet Alerts Corners tab back (index.html has the
// matching CORNER_PREDICTIONS_ENABLED). Pen-taker prediction is unaffected — it still uses
// cornerModel.predictPenTaker below.
const CORNER_PREDICTIONS_ENABLED = true;
const cornerModel = (() => {
  try { return require('./corner-model/predict'); }
  catch (e) { console.error('[match-predictions] corner-model not loaded:', e.message); return null; }
})();
// Temporary "assist -> header" corner-bet prediction log — see corner-model/predictionLog.js.
// Same optional-require pattern as cornerModel above; its absence just means no logging, not a
// broken match-predictions route.
const predictionLog = (() => {
  try { return require('./corner-model/predictionLog'); }
  catch (e) { return null; }
})();
// Grades logged combos against what actually happened post-match — see corner-model/settle.js.
const cornerBetSettle = (() => {
  try { return require('./corner-model/settle'); }
  catch (e) { return null; }
})();
// Stats over the REAL Corners bets you've placed (as opposed to predictionLog's model
// predictions) — see corner-model/realBetXg.js.
const realCornerBetStats = (() => {
  try { return require('./corner-model/realBetXg'); }
  catch (e) { return null; }
})();
// Calculated +EV bet log/settlement/stats — see corner-model/calcEvLog.js. Same optional-
// require pattern as the others above; its absence just means the "Bet stats" panel has nothing
// to show, not a broken Calculated +EV page.
const calcEvLog = (() => {
  try { return require('./corner-model/calcEvLog'); }
  catch (e) { console.error('[calc-ev-bets] calcEvLog not loaded:', e.message); return null; }
})();

// matchDetails fetch with a short in-memory TTL cache — pre-match lineups flip
// predicted -> confirmed, so this is deliberately NOT the immutable disk cache.
const _mpFotmobHdrs = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'application/json', 'Referer': 'https://www.fotmob.com/',
};
const _mpLineupCache = new Map(); // matchId -> { at, lineup }
async function mpGetLineup(matchId) {
  const hit = _mpLineupCache.get(String(matchId));
  if (hit && Date.now() - hit.at < 150000) return hit.lineup;
  let lineup = null;
  try {
    const r = await fetch(`https://www.fotmob.com/api/data/matchDetails?matchId=${matchId}`, { headers: fotmobHeaders(`/api/data/matchDetails?matchId=${matchId}`) });
    if (r.ok) { const d = await r.json(); lineup = d && d.content && d.content.lineup || null; }
  } catch (e) { /* leave null */ }
  _mpLineupCache.set(String(matchId), { at: Date.now(), lineup });
  return lineup;
}

const _mpPredCache = new Map(); // `${matchId}|${lineupType}|${started}` -> { home, away }
const _fixturesHandler = require('./netlify/functions/fixtures').handler;

// FotMob lineupType values that are NOT a real confirmed XI: 'predicted' (predicted XI),
// 'lastStarting11' (last match's XI shown as a placeholder before the predicted one),
// 'unavailable' / 'none' / null (nothing yet). Anything else ('standard', 'confirmed', …)
// only appears once the actual XI is out.
const MP_UNCONFIRMED_LINEUP = new Set(['predicted', 'lastStarting11', 'unavailable', 'none', '']);
function mpLineupConfirmed(lineupType) {
  return !MP_UNCONFIRMED_LINEUP.has(lineupType || '');
}

// xiKnown vs confirmed are deliberately different: xiKnown is true from the moment the XI is
// announced right through kickoff, the match, and after full-time — the starting XI doesn't
// change once announced, so it's valid to predict/log against for as long as the match exists.
// confirmed is the narrower "announced AND not yet kicked off" window that drives the frontend's
// green-name highlight — predicting is still USEFUL once a match has started (you already know
// who started), but showing it as a still-actionable "prediction" stops being meaningful, so the
// display fields (cornerTakers/penTaker/cornerThreat returned below) stay gated on `confirmed`,
// unchanged from before. Only the LOGGING (for corner-bet-stats settlement) needed widening to
// xiKnown — otherwise a match that kicked off without match-predictions ever being polled in
// that narrow pre-kickoff window would silently never get logged at all, even though the XI
// was fully known and the match has since finished. Confirmed missing in exactly this way for a
// live Levante vs Betis game (2026-08-29) — this is the fix for that.
// Manual penalty-taker override — see pen_taker_overrides in ledger-db.js. Always wins over
// corner-model's prediction, everywhere a pen taker feeds the goal/SOT fair-odds calc.
function getPenTakerOverride(matchId, teamId) {
  return db.prepare(`SELECT * FROM pen_taker_overrides WHERE match_id = ? AND team_id = ?`)
    .get(String(matchId), String(teamId));
}
// Resolves a team's penalty taker for the goal/SOT fair-odds calc: manual override first, else
// corner-model's own predictPenTaker. Deliberately independent of `confirmed`/xiKnown — called
// with whatever XI is currently known (predicted, last-match placeholder, or confirmed), because
// Ones to Watch (the pre-lineup scan) and the goal/SOT calc both need this ahead of confirmation,
// not just once the real XI is out. Returns null if there's no XI to predict from at all.
function resolvePenTaker(matchId, teamId, teamName, xi, asOfDate) {
  const override = teamId ? getPenTakerOverride(matchId, teamId) : null;
  if (override) return { id: override.player_id, name: override.player_name, pct: 100, note: null, source: 'override' };
  if (!cornerModel || !teamId || !xi || !xi.length) return null;
  try { return { ...cornerModel.predictPenTaker(teamId, xi, asOfDate), source: 'model' }; }
  catch (e) { return { id: null, name: 'error', pct: 0, note: e.message, source: 'model' }; }
}

function mpSide(lineupSide, confirmed, xiKnown, isHome, homeTeamName, awayTeamName, matchId, date) {
  const teamId = lineupSide ? String(lineupSide.id) : null;
  const teamName = lineupSide ? lineupSide.name : null;
  const xi = lineupSide && Array.isArray(lineupSide.starters)
    ? lineupSide.starters.map(p => ({ id: p.id, name: p.name, positionId: p.positionId })) : null;
  let cornerTakers = null, cornerThreat = null, cornerThreatTargets = null;
  // Penalty taker: resolved as soon as ANY lineup is out (predicted, last-XI placeholder, or
  // confirmed) — not gated on `confirmed` like cornerTakers below. See resolvePenTaker.
  const penTaker = xi ? resolvePenTaker(matchId, teamId, teamName, xi, new Date().toISOString()) : null;
  if (CORNER_PREDICTIONS_ENABLED && xiKnown && teamId && cornerModel && xi) {
    try {
      // homeTeamName/awayTeamName (the fixture's own names, not the lineup object's) are what
      // cornerThreat needs to find this fixture's cached Anytime Goalscorer odds — see
      // corner-model/oc-ags.js. Passed for both sides regardless of which one this call is for.
      const p = cornerModel.predictForTeam({ teamId, xi, asOfDate: new Date().toISOString(), homeTeamName, awayTeamName, matchId });
      // Log every (assist candidate x header candidate) combo — the actual staking strategy
      // cross-bets all of them (2x2 = 4 bets). This only runs when a FRESH prediction was just
      // computed (the caller only reaches mpSide on a cache miss), so it naturally logs once per
      // prediction, not once per 2-min UI poll. See corner-model/predictionLog.js.
      if (predictionLog) {
        predictionLog.recordPredictions({
          matchId, teamId, date, teamName,
          opponentName: isHome ? awayTeamName : homeTeamName, // by side, not by name match — team
          // names come from two different sources (full lineup name vs fixtures.js's often-
          // abbreviated name) and comparing them directly silently produced "Team vs Team" rows.
          cornerTakers: p.cornerTakers, headerTargets: p.cornerThreatTargets,
        });
      }
      if (confirmed) { cornerTakers = p.cornerTakers; cornerThreat = p.cornerThreat; cornerThreatTargets = p.cornerThreatTargets; }
    } catch (e) { if (confirmed) cornerTakers = [{ name: 'error', pct: 0, side: null, note: e.message }]; }
  }
  return { teamId, teamName, lineupConfirmed: !!confirmed, cornerTakers, penTaker, cornerThreat, cornerThreatTargets };
}

router.get('/match-predictions', async (req, res) => {
  try {
    const date = String(req.query.date || '').replace(/[^0-9]/g, '')
      || new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const fxRaw = await _fixturesHandler({ httpMethod: 'GET', queryStringParameters: { date } });
    let fx = null; try { fx = JSON.parse(fxRaw.body); } catch (e) {}
    if (!fx || !fx.ok || !Array.isArray(fx.leagues)) return res.json({ ok: true, date, matches: [] });

    const fixtures = [];
    for (const lg of fx.leagues) for (const m of (lg.matches || [])) fixtures.push(m);

    const matches = [];
    // small concurrency pool over the lineup fetches
    for (let i = 0; i < fixtures.length; i += 8) {
      const slice = fixtures.slice(i, i + 8);
      await Promise.all(slice.map(async m => {
        const lu = await mpGetLineup(m.id);
        const lineupType = lu && lu.lineupType || 'none';
        // xiKnown: the XI is announced (true from announcement onward, incl. mid-match/finished
        // — used for predicting/logging). confirmed: additionally not yet kicked off (the
        // narrower window driving the green-name highlight and what's shown in the UI). See the
        // comment on mpSide for why these are no longer the same thing.
        // Postponed / cancelled / abandoned / suspended / delayed — FotMob still carries the
        // announced XI, but the match isn't really happening, so don't treat it as confirmed
        // (drops it out of the green highlight, corner/pen predictions and the +EV scans).
        // Also catch delays FotMob hasn't labelled yet: 25+ min past kickoff, still not started.
        const staleKo = !m.started && !m.finished && m.utcTime && (Date.now() - new Date(m.utcTime).getTime() > 25 * 60 * 1000);
        const abnormal = !!m.cancelled || staleKo
          || /postpon|cancel|abandon|suspend|delay|awarded|walkover|interrupt/i.test(String(m.statusReason || ''));
        const xiKnown = !!lu && mpLineupConfirmed(lineupType);
        const confirmed = xiKnown && !m.started && !abnormal;
        const cacheKey = `${m.id}|${lineupType}|${m.started ? 1 : 0}|${abnormal ? 1 : 0}`;
        let pred = _mpPredCache.get(cacheKey);
        if (pred && Date.now() - pred._at > 6 * 3600 * 1000) pred = null; // re-derive against fresher harvest data
        if (!pred) {
          pred = { _at: Date.now(),
            home: mpSide(lu && lu.homeTeam, confirmed, xiKnown, true, m.home, m.away, m.id, date),
            away: mpSide(lu && lu.awayTeam, confirmed, xiKnown, false, m.home, m.away, m.id, date) };
          // fill team names from the fixture when there's no lineup object yet
          if (!pred.home.teamName) pred.home.teamName = m.home;
          if (!pred.away.teamName) pred.away.teamName = m.away;
          _mpPredCache.set(cacheKey, pred);
        }
        matches.push({ matchId: String(m.id), home: pred.home, away: pred.away });
      }));
    }
    // keep the pred cache from growing unbounded across days
    if (_mpPredCache.size > 400) _mpPredCache.clear();
    res.json({ ok: true, date, matches });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/pen-taker?matchId=123 — lean per-match pen-taker resolution (override, else
// corner-model), independent of the per-date bulk loop above. This is what oc-scraper's Python
// pipelines (ev_engine.py, ones_to_watch_scan.py) call to get the `pen=` flag for gsm_fair.py's
// header/OTB-goal and headed/OTB-SOT fair-odds formulas — the box already knows the matchId
// it's scanning, so a single-fixture lookup avoids re-walking every fixture for the day.
router.get('/pen-taker', async (req, res) => {
  try {
    const matchId = String(req.query.matchId || '').trim();
    if (!matchId) return res.status(400).json({ ok: false, error: 'matchId is required' });
    const lu = await mpGetLineup(matchId);
    const side = (lineupSide) => {
      const teamId = lineupSide ? String(lineupSide.id) : null;
      const teamName = lineupSide ? lineupSide.name : null;
      const xi = lineupSide && Array.isArray(lineupSide.starters)
        ? lineupSide.starters.map(p => ({ id: p.id, name: p.name, positionId: p.positionId })) : null;
      return { teamId, teamName, penTaker: xi ? resolvePenTaker(matchId, teamId, teamName, xi, new Date().toISOString()) : null };
    };
    res.json({ ok: true, matchId, home: side(lu && lu.homeTeam), away: side(lu && lu.awayTeam) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/pen-taker-override?matchId=123 — current manual overrides for a fixture.
router.get('/pen-taker-override', (req, res) => {
  try {
    const matchId = String(req.query.matchId || '').trim();
    if (!matchId) return res.status(400).json({ ok: false, error: 'matchId is required' });
    const overrides = db.prepare(`SELECT * FROM pen_taker_overrides WHERE match_id = ?`).all(matchId);
    res.json({ ok: true, overrides });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/pen-taker-override — body: { matchId, teamId, teamName, playerId, playerName }
// Sets/replaces the manual penalty-taker override for a team in a fixture. Wins over corner-
// model's prediction everywhere pen taker feeds the fair-odds calc — see resolvePenTaker above.
router.post('/pen-taker-override', (req, res) => {
  try {
    const { matchId, teamId, teamName, playerId, playerName } = req.body || {};
    if (!matchId || !teamId || !playerId || !playerName) {
      return res.status(400).json({ ok: false, error: 'matchId, teamId, playerId and playerName are required' });
    }
    db.prepare(`
      INSERT INTO pen_taker_overrides (match_id, team_id, team_name, player_id, player_name, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, datetime('now'), ?)
      ON CONFLICT(match_id, team_id) DO UPDATE SET
        team_name = excluded.team_name, player_id = excluded.player_id,
        player_name = excluded.player_name, updated_at = excluded.updated_at, updated_by = excluded.updated_by
    `).run(String(matchId), String(teamId), teamName || null, String(playerId), playerName, req.username || null);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/pen-taker-override?matchId=123&teamId=456 — clears a manual override,
// reverting that team back to corner-model's own prediction.
router.delete('/pen-taker-override', (req, res) => {
  try {
    const matchId = String(req.query.matchId || (req.body && req.body.matchId) || '').trim();
    const teamId = String(req.query.teamId || (req.body && req.body.teamId) || '').trim();
    if (!matchId || !teamId) return res.status(400).json({ ok: false, error: 'matchId and teamId are required' });
    db.prepare(`DELETE FROM pen_taker_overrides WHERE match_id = ? AND team_id = ?`).run(matchId, teamId);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/corner-bet-stats?date=YYYYMMDD — which "assist -> header" corner bet-builder
// combos actually WON, and in which fixture, out of everything predicted today (or the given
// date). Backs the "Corner bet stats" toggle in Today's Matches. Settles any not-yet-graded
// combos against real post-match results first (see corner-model/settle.js — cheap/no-op for
// matches still in progress, and for combos already settled), then reads corner-model's
// temporary prediction log (see corner-model/predictionLog.js).
router.get('/corner-bet-stats', async (req, res) => {
  const date = String(req.query.date || '').replace(/[^0-9]/g, '')
    || new Date().toISOString().slice(0, 10).replace(/-/g, '');
  if (!CORNER_PREDICTIONS_ENABLED) return res.json({ ok: true, disabled: true, date, predictedCount: 0, settledCount: 0, winCount: 0, wins: [] });
  // Real placed-bet figures are independent of predictionLog (a different data source
  // entirely — the ledger's own bets table) so compute them regardless of whether the
  // prediction model loaded, with safe zeroed defaults if realCornerBetStats itself failed.
  let realBets = { count: 0, avgOdds: null, firstHalfScorerXg: 0, firstHalfScorerShots: 0, matchedCount: 0 };
  if (realCornerBetStats) { try { realBets = realCornerBetStats.getStats(); } catch (e) { /* keep zeroed defaults */ } }
  const realBetFields = {
    realBetsCount: realBets.count, realBetsAvgOdds: realBets.avgOdds,
    realBetsFirstHalfXg: realBets.firstHalfScorerXg, realBetsFirstHalfShots: realBets.firstHalfScorerShots,
    realBetsMatchedCount: realBets.matchedCount,
  };
  if (!predictionLog) return res.json({ ok: true, date, predictedCount: 0, settledCount: 0, winCount: 0, firstHalfHeadedXg: 0, firstHalfHeadedShots: 0, firstHalfHeadedGoals: 0, targetCount: 0, allTimePredictedCount: 0, allTimeFirstHalfHeadedXg: 0, allTimeWinCount: 0, allTimeFirstHalfHeadedGoals: 0, wins: [], ...realBetFields });
  try {
    if (cornerBetSettle) { try { await cornerBetSettle.settleDate(date); } catch (e) { /* leave unsettled, try again next read */ } }
    res.json({ ok: true, ...predictionLog.getStats(date), ...realBetFields });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/calc-ev-bets/ingest — body: { bets: [{matchId, match, kickoff, market,
// selection, selId, fair, bookie, odds, ev, xg}, ...] }. Called by the client after every
// Calculated +EV scan with whatever it's currently showing (see index.html recordCalcEvBets) —
// calcEvLog.recordBets dedups on (matchId, market, selId) and keeps only the first-seen price,
// so this is safe to call on every scan without inflating the log. Best-effort: no calcEvLog
// (module missing) or a bad payload just means nothing gets logged, not a failed scan.
router.post('/calc-ev-bets/ingest', (req, res) => {
  if (!calcEvLog) return res.json({ ok: true, inserted: 0 });
  try {
    const bets = Array.isArray(req.body && req.body.bets) ? req.body.bets : [];
    const result = calcEvLog.recordBets(bets);
    res.json({ ok: true, ...result });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/calc-ev-bets/stats?range=overall|today|yesterday — backs the "Bet stats" panel
// under Calculated +EV. Settles anything gradeable first (cheap no-op once nothing's pending —
// see calcEvLog.settleAll), then returns running totals + a £50-flat-stake P/L, a per-market
// breakdown, and accumulated Header/OTB-goal xG, all scoped to `range` (default overall/all-time
// — see calcEvLog.getStats).
router.get('/calc-ev-bets/stats', async (req, res) => {
  if (!calcEvLog) return res.json({ ok: true, overall: { total: 0, settled: 0, wins: 0, winPct: null, pl: 0 }, byMarket: [], headerXg: 0, otbXg: 0 });
  try {
    try { await calcEvLog.settleAll(); } catch (e) { /* leave unsettled, try again next read */ }
    const range = ['today', 'yesterday'].includes(req.query.range) ? req.query.range : 'overall';
    res.json({ ok: true, ...calcEvLog.getStats(range) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/calc-ev-bets/winners?market=Header&hours=24 — click-through from a "Bet
// stats" market row: every WIN for that market whose result was confirmed within the window
// (default/max clamped 1-720h so a stray huge value can't scan the whole table pointlessly).
router.get('/calc-ev-bets/winners', (req, res) => {
  if (!calcEvLog) return res.json({ ok: true, rows: [] });
  const market = req.query.market;
  if (!market) return res.status(400).json({ ok: false, error: 'market required' });
  const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 24, 1), 720);
  try {
    res.json({ ok: true, rows: calcEvLog.getWinners(market, hours, req.query.range) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== NORMAL +EV BET LOG (2026-10-07) ==================
// Every bet the Bet Alerts "Normal +EV" tab posts, logged server-side at first sight and settled
// at a flat £50 (paper P/L — the placed ledgers stay staff-settled). See corner-model/normalEvLog.js;
// its own 60s timer does the logging + auto-settling, these routes only read and hand-settle.
const normalEvLog = (() => {
  try { const m = require('./corner-model/normalEvLog'); m.start(); return m; }
  catch (e) { console.error('[normal-ev-bets] normalEvLog not loaded:', e.message); return null; }
})();
const nevRange = q => (['today', 'yesterday'].includes(q) ? q : 'overall');

// GET /api/ledger/normal-ev-bets/stats?range=overall|today|yesterday&staking=flat|kelly|towin&basis=place|sp|lock&comm=0.02
router.get('/normal-ev-bets/stats', (req, res) => {
  if (!normalEvLog) return res.json({ ok: true, overall: {}, byMarket: [], byBookie: [] });
  try { res.json({ ok: true, ...normalEvLog.getStats(nevRange(req.query.range), req.query.staking, req.query.basis, parseFloat(req.query.comm) || 0) }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/normal-ev-bets/list?status=manual|open|settled|all&range=...
router.get('/normal-ev-bets/list', (req, res) => {
  if (!normalEvLog) return res.json({ ok: true, rows: [] });
  try { res.json({ ok: true, rows: normalEvLog.listBets(req.query.status, nevRange(req.query.range), req.query.limit) }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/normal-ev-bets/settled?field=market|bookie&value=AGS&hours=24&all=1 — click-through
// from a Normal +EV bet-results stats row: that row's bets settled in the window (winners unless all=1).
router.get('/normal-ev-bets/settled', (req, res) => {
  if (!normalEvLog) return res.json({ ok: true, rows: [] });
  const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 24, 1), 720);
  try { res.json({ ok: true, rows: normalEvLog.getSettled(req.query.field, req.query.value, hours, req.query.all === '1', req.query.range) }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/normal-ev-bets/settle — body: { key, result: 'won'|'lost'|'void'|null }
// Manual result for a bet the log can't grade itself (or a correction). null clears it.
router.post('/normal-ev-bets/settle', (req, res) => {
  if (!normalEvLog) return res.json({ ok: false, error: 'Normal +EV bet log not loaded' });
  if (req.userRole === 'freeze') return res.status(403).json({ ok: false, error: 'No access.' });
  try {
    const { key, result } = req.body || {};
    if (!key) return res.status(400).json({ ok: false, error: 'key required' });
    const changed = normalEvLog.settleManual(String(key), result == null ? null : String(result), req.username);
    res.json({ ok: true, changed });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// ================== GROSVENOR BET LOG (2026-10-01) ==================
// Every Lineups Confirmed row on the Bet Alerts "Grosvenor" tab, logged once at its first-seen
// price and graded both strictly and with Grosvenor's super sub promotion — see
// corner-model/grosvenorBetLog.js. Same optional-require pattern as calcEvLog above.
const grosvenorBetLog = (() => {
  try { return require('./corner-model/grosvenorBetLog'); }
  catch (e) { console.error('[grosvenor-bets] grosvenorBetLog not loaded:', e.message); return null; }
})();

// POST /api/ledger/grosvenor-bets/ingest — body: { bets: [{matchId, match, kickoff, market,
// selection, selId, odds, nextBest, nextBook, pct}, ...] }. Posted by oc_scraper_service.py
// every cycle; dedups on (matchId, market, selId), first-seen price kept.
router.post('/grosvenor-bets/ingest', (req, res) => {
  if (!grosvenorBetLog) return res.json({ ok: true, inserted: 0 });
  try {
    const bets = Array.isArray(req.body && req.body.bets) ? req.body.bets : [];
    res.json({ ok: true, ...grosvenorBetLog.recordBets(bets) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/grosvenor-bets/stats?range=overall|today|yesterday — settles anything
// finished, then returns strict + super-sub totals, per-market breakdown and substitution counts.
router.get('/grosvenor-bets/stats', async (req, res) => {
  if (!grosvenorBetLog) return res.json({ ok: true, overall: {}, byMarket: [] });
  try {
    try { await grosvenorBetLog.settleAll(); } catch (e) { /* leave unsettled, try again next read */ }
    const range = ['today', 'yesterday'].includes(req.query.range) ? req.query.range : 'overall';
    res.json({ ok: true, ...grosvenorBetLog.getStats(range) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/grosvenor-bets/winners?market=SOT 1+&hours=24&mode=ss|strict — click-through
// from a Grosvenor bet-stats market row, same as /calc-ev-bets/winners.
router.get('/grosvenor-bets/winners', (req, res) => {
  if (!grosvenorBetLog) return res.json({ ok: true, rows: [] });
  const market = req.query.market;
  if (!market) return res.status(400).json({ ok: false, error: 'market required' });
  const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 24, 1), 720);
  try {
    res.json({ ok: true, rows: grosvenorBetLog.getWinners(market, hours, req.query.mode === 'ss' ? 'ss' : 'strict', req.query.range) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/grosvenor-bets/ss-leagues — every league a logged bet came from, with whether
// Grosvenor runs super sub there (user-ticked). Super-sub P/L only uses won_ss in ticked leagues.
router.get('/grosvenor-bets/ss-leagues', async (req, res) => {
  if (!grosvenorBetLog) return res.json({ ok: true, leagues: [] });
  try {
    try { await grosvenorBetLog.backfillLeagues(); } catch (e) { /* partial list is fine */ }
    res.json({ ok: true, leagues: grosvenorBetLog.getSsLeagues(), ssMatchIds: grosvenorBetLog.getSsMatchIds ? grosvenorBetLog.getSsMatchIds() : [] });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/grosvenor-bets/ss-leagues — body: { leagueId, enabled }
router.post('/grosvenor-bets/ss-leagues', requireAdmin, (req, res) => {
  if (!grosvenorBetLog) return res.json({ ok: false, error: 'Grosvenor bet log not loaded' });
  try {
    const { leagueId, enabled } = req.body || {};
    if (leagueId == null || leagueId === '') return res.status(400).json({ ok: false, error: 'leagueId required' });
    grosvenorBetLog.setSsLeague(leagueId, !!enabled);
    res.json({ ok: true, leagues: grosvenorBetLog.getSsLeagues() });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== OUTLIERS BET LOG (2026-11-23) ==================
// Every row the Bet Alerts Outliers tab posts, logged once at first sight and graded from FotMob
// (strict + super sub where the bookmaker/league runs it) — see corner-model/outlierBetLog.js.
const outlierBetLog = (() => {
  try { return require('./corner-model/outlierBetLog'); }
  catch (e) { console.error('[outlier-bets] outlierBetLog not loaded:', e.message); return null; }
})();

// POST /api/ledger/outlier-bets/ingest — body: { rows: [<oc_outliers.json rows + selId>] }
router.post('/outlier-bets/ingest', (req, res) => {
  if (!outlierBetLog) return res.json({ ok: true, inserted: 0 });
  try {
    const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
    res.json({ ok: true, ...outlierBetLog.recordBets(rows) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});
router.get('/outlier-bets/stats', async (req, res) => {
  if (!outlierBetLog) return res.json({ ok: true, overall: {}, byMarket: [] });
  try {
    try { await outlierBetLog.settleAll(); } catch (e) { /* try again next read */ }
    const range = ['today', 'yesterday'].includes(req.query.range) ? req.query.range : 'overall';
    res.json({ ok: true, ...outlierBetLog.getStats(range) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});
router.get('/outlier-bets/winners', (req, res) => {
  if (!outlierBetLog) return res.json({ ok: true, rows: [] });
  const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 24, 1), 720);
  try { res.json({ ok: true, rows: outlierBetLog.getWinners(req.query.market || '', hours, req.query.range) }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});
router.get('/outlier-bets/ss-leagues', async (req, res) => {
  if (!outlierBetLog) return res.json({ ok: true, leagues: [] });
  try {
    try { await outlierBetLog.backfillLeagues(); } catch (e) { /* partial list is fine */ }
    res.json({ ok: true, leagues: outlierBetLog.getSsLeagues() });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});
router.post('/outlier-bets/ss-leagues', requireAdmin, (req, res) => {
  if (!outlierBetLog) return res.json({ ok: false, error: 'Outlier bet log not loaded' });
  try {
    const { leagueId, enabled } = req.body || {};
    if (leagueId == null || leagueId === '') return res.status(400).json({ ok: false, error: 'leagueId required' });
    outlierBetLog.setSsLeague(leagueId, !!enabled);
    res.json({ ok: true, leagues: outlierBetLog.getSsLeagues() });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== QUICK BET — parse a placed-bet screenshot ==================
//
// POST /api/ledger/parse-betslip  { image: "<base64>", mediaType: "image/png" }
// Sends the screenshot to Claude vision and returns the assist player, header scorer, first-half
// flag, stake and odds for a corner bet-builder — plus a best-guess Team from corner_model.db.
// The frontend Quick Bet form then saves it via the normal POST /bets as a 'Corners' bet.
// Admin-only (Corners is a Buzzer sheet). Needs ANTHROPIC_API_KEY in the server env; without it
// the route returns a clean "not configured" message rather than erroring.
let _anthropicClient = null;
function getAnthropic() {
  if (_anthropicClient) return _anthropicClient;
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    _anthropicClient = new Anthropic();
    return _anthropicClient;
  } catch (e) { console.error('[parse-betslip] @anthropic-ai/sdk not available:', e.message); return null; }
}
let _playerLookup = null;
try { _playerLookup = require('./corner-model/players'); } catch (e) { /* team autofill just disabled */ }

const BETSLIP_MODEL = process.env.BETSLIP_MODEL || 'claude-opus-5-5';
const BETSLIP_PROMPT = `You are reading a screenshot of a football bet that has just been placed (usually a Betfred bet builder / same-game multi).
Respond with ONLY a JSON object, no prose, no markdown fences, with exactly these keys:
- "bookmaker": sportsbook name if visible (e.g. "Betfred"), else null.
- "betType": e.g. "Bet Builder", "Single", "Acca", else null.
- "legs": array of every selection line as {"player": <player the leg is about, or null>, "market": <market wording e.g. "To Assist", "To Score a Header", "Anytime Goalscorer", "To Score in 1st Half">}.
- "assistPlayer": the player whose leg is an ASSIST market; null if there is no assist leg.
- "scorerPlayer": the player whose leg is a GOAL/HEADER market (to score a header, anytime goalscorer, to score); null if none.
- "scorerFirstHalf": true ONLY if there is a leg for scorerPlayer about scoring in the FIRST HALF ("to score in 1st half", "first half goalscorer"); otherwise false.
- "stake": total stake in pounds, number only; null if not shown.
- "oddsFractional": combined/total odds if shown fractional (e.g. "45/1"); else null.
- "oddsDecimal": combined/total odds in decimal. If only fractional shown, convert (a/b -> a/b + 1). If only decimal shown, put it here. null if neither shown.
- "potentialReturn": total potential returns in pounds if shown; else null.
- "confidenceNotes": brief note of anything unreadable/ambiguous; null if all clean.
Give every player name in natural "Firstname Surname" order even if the slip shows "Surname, Firstname" or "Surname F." — expand it to the full name as best you can read it.
Read only what is visible. Never guess player names or numbers.`;

function fractionalToDecimal(str) {
  const m = String(str || '').match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
  if (!m || +m[2] === 0) return null;
  return +(Number(m[1]) / Number(m[2]) + 1).toFixed(3);
}

// Core screenshot -> parsed-slip step, shared by POST /parse-betslip (Quick Bet paste) and
// POST /discord-corners-book (the Discord bot). Takes raw base64 (no data: prefix) + a
// mediaType hint; returns the model's JSON object with oddsDecimal filled in from fractional.
async function runBetslipModel(base64Data, mediaType) {
  const client = getAnthropic();
  if (!client) throw new Error('Screenshot parsing is not configured on the server (no ANTHROPIC_API_KEY).');
  const media = /jpe?g/i.test(mediaType || '') ? 'image/jpeg'
    : /webp/i.test(mediaType || '') ? 'image/webp' : 'image/png';
  const msg = await client.messages.create({
    model: BETSLIP_MODEL,
    max_tokens: 1024,
    output_config: { effort: 'low' },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: media, data: base64Data } },
        { type: 'text', text: BETSLIP_PROMPT },
      ],
    }],
  });
  const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (e) {
    const m = text.match(/\{[\s\S]*\}/);
    parsed = JSON.parse(m ? m[0] : '{}');
  }
  if (parsed.oddsDecimal == null && parsed.oddsFractional) parsed.oddsDecimal = fractionalToDecimal(parsed.oddsFractional);
  return parsed;
}

require('./wop-routes').mountWopRoutes(router, { getAnthropic, model: BETSLIP_MODEL });

router.post('/parse-betslip', requireAdmin, async (req, res) => {
  const t0 = Date.now();
  try {
    console.log('[parse-betslip] request received, body image chars =', (req.body && req.body.image || '').length);
    if (!getAnthropic()) return res.json({ ok: false, error: 'Screenshot parsing is not configured on the server yet.' });

    const { image, mediaType } = req.body || {};
    if (!image || typeof image !== 'string') return res.status(400).json({ ok: false, error: 'image (base64) required' });
    const data = image.replace(/^data:[^,]+,/, '');

    let parsed;
    try {
      parsed = await runBetslipModel(data, mediaType);
    } catch (e) {
      return res.json({ ok: false, error: 'Could not read the screenshot — try a clearer crop.' });
    }
    console.log('[parse-betslip] model replied in', ((Date.now() - t0) / 1000).toFixed(1) + 's');

    if (parsed.oddsDecimal == null && parsed.oddsFractional) parsed.oddsDecimal = fractionalToDecimal(parsed.oddsFractional);

    let teamGuess = null;
    if (_playerLookup && parsed.scorerPlayer) {
      try { const g = _playerLookup.guessTeam(parsed.scorerPlayer); if (g && g.team) teamGuess = g; } catch (e) {}
    }

    const warnings = [];
    if (!parsed.stake) warnings.push('Stake not detected — check it before saving.');
    if (!parsed.oddsDecimal) warnings.push('Odds not detected — enter them manually.');
    if (!parsed.assistPlayer) warnings.push('No assist leg found on the slip.');
    if (!parsed.scorerPlayer) warnings.push('No scorer leg found on the slip.');
    if (parsed.bookmaker && !/betfred/i.test(parsed.bookmaker)) warnings.push(`Bookmaker reads as "${parsed.bookmaker}", not Betfred.`);
    if (parsed.confidenceNotes) warnings.push(String(parsed.confidenceNotes));

    console.log('[parse-betslip] done in', ((Date.now() - t0) / 1000).toFixed(1) + 's — assist=' + (parsed.assistPlayer || '?') + ' scorer=' + (parsed.scorerPlayer || '?') + ' stake=' + parsed.stake + ' odds=' + parsed.oddsDecimal);
    res.json({
      ok: true,
      parsed: {
        bookmaker: parsed.bookmaker || 'Betfred',
        betType: parsed.betType || null,
        stake: parsed.stake ?? null,
        oddsFractional: parsed.oddsFractional || null,
        oddsDecimal: parsed.oddsDecimal ?? null,
        potentialReturn: parsed.potentialReturn ?? null,
        assist: parsed.assistPlayer || null,
        scorer: parsed.scorerPlayer || null,
        scorerFirstHalf: !!parsed.scorerFirstHalf,
        teamGuess,
        legs: Array.isArray(parsed.legs) ? parsed.legs : [],
      },
      warnings,
    });
  } catch (err) {
    console.error('[parse-betslip]', err && err.message);
    res.json({ ok: false, error: 'Screenshot read failed: ' + (err && err.message || 'unknown error') });
  }
});

// ================== BACK & LAY — parse a matched-betting calculator screenshot ==================
// POST /api/ledger/parse-backlay { image, mediaType }. Reads a calculator screenshot (bookie back
// side + Betfair lay side) into the fields the Quick-add Back & Lay modal needs. The bookie ACCOUNT is
// never in the image — the frontend prompts for it. Admin-only.
const BACKLAY_PROMPT = `You are reading a screenshot of a matched-betting / back-and-lay calculator (bookmaker "Back" panel on the left, Betfair Exchange "Lay" panel on the right).
Respond with ONLY a JSON object, no prose, no markdown fences, with exactly these keys:
- "event": the Event line text (e.g. "14:49 Market Rasen"), else null.
- "selection": the Selection line text, else null.
- "competition": the Competition line text, else null.
- "eventDate": the date/time heading at the top if shown (e.g. "26th Nov 14:49"), else null.
- "betType": the bet-type dropdown text exactly as shown (e.g. "Qualifying Bet", "Free Bet (SNR)", "Free Bet (SR)", "Risk Free Bet", "Simple"), else null. Use the FIRST dropdown (the one about bet/free-bet type), not the "Simple/Advanced" mode one.
- "bookmaker": the bookmaker named on the back (left) panel logo/button (e.g. "Paddy Power" from "Go to Paddy Power"), else null.
- "backStake": number from Back Stake, else null.
- "backOdds": decimal number from Back Odds, else null.
- "backComm": number from Back Comm. (percent), else 0.
- "layOdds": decimal number from Lay Odds, else null.
- "layComm": number from Lay Comm. (percent), else null.
- "layStake": the lay stake in pounds from the text "Lay £X at odds of Y", else null.
- "liability": liability in pounds from "Your liability will be £X", else null.
- "profit": overall profit in pounds from "overall profit ... will be £X" (negative if a loss), else null.
- "notes": brief note of anything unreadable, else null.
Read only what is visible. Never guess numbers.`;

router.post('/parse-backlay', requireAdmin, async (req, res) => {
  try {
    const client = getAnthropic();
    if (!client) return res.json({ ok: false, error: 'Screenshot parsing is not configured on the server yet.' });
    const { image, mediaType } = req.body || {};
    if (!image || typeof image !== 'string') return res.status(400).json({ ok: false, error: 'image (base64) required' });
    const data = image.replace(/^data:[^,]+,/, '');
    const media = /jpe?g/i.test(mediaType || '') ? 'image/jpeg' : /webp/i.test(mediaType || '') ? 'image/webp' : 'image/png';
    let parsed;
    try {
      const msg = await client.messages.create({
        model: BETSLIP_MODEL, max_tokens: 1024, output_config: { effort: 'low' },
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: media, data } },
          { type: 'text', text: BACKLAY_PROMPT },
        ] }],
      });
      const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
      try { parsed = JSON.parse(text); } catch (e) { const m = text.match(/\{[\s\S]*\}/); parsed = JSON.parse(m ? m[0] : '{}'); }
    } catch (e) {
      console.error('[parse-backlay] model call failed:', e && e.message);
      return res.json({ ok: false, error: 'Could not read the screenshot — try a clearer crop.' });
    }
    const num = v => { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.-]/g, '')); return isFinite(n) ? n : null; };
    const t = String(parsed.betType || '');
    const out = {
      event: parsed.event || null, selection: parsed.selection || null, competition: parsed.competition || null,
      eventDate: parsed.eventDate || null, betType: parsed.betType || null, bookmaker: parsed.bookmaker || null,
      backStake: num(parsed.backStake), backOdds: num(parsed.backOdds), backComm: num(parsed.backComm) || 0,
      layOdds: num(parsed.layOdds), layComm: num(parsed.layComm), layStake: num(parsed.layStake),
      liability: num(parsed.liability), profit: num(parsed.profit),
      snr: /snr/i.test(t), freeSr: /\bsr\b/i.test(t) && !/snr/i.test(t),
    };
    const warnings = [];
    if (!out.backStake) warnings.push('Back stake not detected.');
    if (!out.backOdds) warnings.push('Back odds not detected.');
    if (!out.layOdds) warnings.push('Lay odds not detected.');
    if (!out.bookmaker) warnings.push('Bookmaker not detected — pick it.');
    if (out.freeSr) warnings.push('Free bet (SR) — the ledger only supports stake-not-returned free bets; check before logging.');
    if (out.backComm) warnings.push('Back commission is ' + out.backComm + '% — the ledger has no back commission, so it is ignored.');
    if (parsed.notes) warnings.push(String(parsed.notes));
    res.json({ ok: true, parsed: out, warnings });
  } catch (err) {
    console.error('[parse-backlay]', err && err.message);
    res.json({ ok: false, error: 'Screenshot read failed: ' + (err && err.message || 'unknown error') });
  }
});

// ================== VIPER HORSES — parse a settled-bet screenshot ==================
//
// POST /api/ledger/parse-viper  { image: "<base64>", mediaType: "image/png" }
// Reads a screenshot from the Viper racing tool of one or more ALREADY-SETTLED each-way bets
// and returns one entry per bet found in the image. The frontend (Bet Tracker -> Viper Horses)
// then books each via the normal POST /bets with autoSettlePl set to the P/L off the slip, so
// the account balance moves immediately and there's no separate settle step.
//
// Two Viper layouts are supported in the same image:
//  - Singles list: a table with columns Horse (course + time + date on a sub-line), Book, Odds,
//    EV %, Stake (EW), Terms ("N @ f/f"), Outcome, P/L, Notes (= our account code).
//  - Multiples: a card per slip — header "Double"/"Treble"/"Fourfold" + bookmaker + date, a left
//    panel with Slip EV %, Total Stake, Potential Return, P/L and Notes, and a right-hand table
//    with one row per leg (Race incl. date+course+time, Horse, Odds, EV %, Terms, Outcome).
//
// NOT admin-only: staff file the Assistant-side ("Viper Horse (VA)") screenshots. Booking is
// still gated by POST /bets' staff-can-only-use-Assistant check, so this only reads an image.
const VIPER_MODEL = process.env.BETSLIP_MODEL || 'claude-opus-5-5';
const VIPER_PROMPT = `You are reading a screenshot from a horse-racing bet tracker ("Viper"). It shows one or more
ALREADY-PLACED each-way bets, either as rows in a "Singles" list or as one card per multiple
(Double / Treble / Fourfold). The same screenshot may contain several bets — return every one.

Respond with ONLY a JSON object, no prose, no markdown fences, with exactly this shape:
{
  "bets": [
    {
      "slipType": "Single" | "Double" | "Treble" | "4-Fold",   // "Fourfold"/"4 fold" -> "4-Fold"
      "bookie": <bookmaker name shown, e.g. "Boylesports", "SkyBet">, or null,
      "accountCode": <the "Notes" value, e.g. "C007">, or null,
      "totalStake": <total each-way stake in pounds as a number (strip the currency symbol and commas); for a Single this is the "Stake (EW)" cell; for a multiple it is "Total Stake">, or null,
      "potentialReturn": <"Potential Return" in pounds as a number, multiples only>, or null,
      "slipEvPct": <"Slip EV %" as a number, e.g. 109.57, multiples only>, or null,
      "outcome": <the slip's overall Outcome text exactly as shown, e.g. "Won", "Placed", "Lost", "Void", "-">, or null,
      "pl": <the "P/L" value in pounds as a number, may be negative, 0 is allowed; null ONLY if the P/L cell is blank or shows "-">,
      "selections": [
        {
          "horse": <horse name>,
          "course": <racecourse, e.g. "Worcester">, or null,
          "time": <race time, e.g. "15:20">, or null,
          "raceDate": <race date exactly as shown, e.g. "10/09/26">, or null,
          "oddsDecimal": <odds as a decimal number, e.g. 101.00>, or null,
          "oddsFractional": <odds if only shown fractional, e.g. "100/1">, or null,
          "evPct": <that selection's "EV %" as a number>, or null,
          "terms": <the each-way terms exactly as shown, e.g. "3 @ 1/5">, or null,
          "outcome": <that selection's Outcome text if the multiple's leg table has one>, or null
        }
      ]
    }
  ],
  "confidenceNotes": <brief note of anything unreadable or ambiguous>, or null
}

Rules:
- A Single has exactly one entry in "selections". A Double has 2, a Treble 3, a 4-Fold 4.
- Read only what is visible. Never guess a horse name, a number, or an account code.
- Give money as plain numbers: "£7,065.20" -> 7065.2, "-£10.00" -> -10, "+£1,234" -> 1234.
- Percentages as plain numbers: "28.45%" -> 28.45.
- If a cell shows "-" or is blank, use null for that field.`;

function viperNormaliseOutcome(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === '-' || s === '—') return null;
  if (/void|non[-\s]?runner|\bnr\b|refund/.test(s)) return 'Void';
  if (/(^|\b)(won|win|winner)\b/.test(s)) return 'Won';
  if (/place/.test(s)) return 'Placed';
  if (/los(t|e)|lose|lost/.test(s)) return 'Lost';
  return null;
}
function viperNum(v) {
  if (v == null) return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  const s = String(v).replace(/[£$,\s]/g, '').replace(/[–—]/g, '-');
  if (s === '' || s === '-') return null;
  const n = Number(s);
  return isFinite(n) ? n : null;
}
function viperSlipType(raw, legCount) {
  const byCount = { 1: 'Single', 2: 'Double', 3: 'Treble', 4: '4-Fold' };
  if (byCount[legCount]) return byCount[legCount];
  const s = String(raw || '').trim().toLowerCase().replace(/[\s-]/g, '');
  if (s.startsWith('single')) return 'Single';
  if (s.startsWith('double')) return 'Double';
  if (s.startsWith('treble') || s.startsWith('triple')) return 'Treble';
  if (s === '4fold' || s === 'fourfold' || s.startsWith('4fold') || s.startsWith('fourfold')) return '4-Fold';
  return legCount === 1 ? 'Single' : null;
}

router.post('/parse-viper', async (req, res) => {
  const t0 = Date.now();
  try {
    console.log('[parse-viper] request received, body image chars =', (req.body && req.body.image || '').length);
    const client = getAnthropic();
    if (!client) return res.json({ ok: false, error: 'Screenshot parsing is not configured on the server yet.' });

    const { image, mediaType } = req.body || {};
    if (!image || typeof image !== 'string') return res.status(400).json({ ok: false, error: 'image (base64) required' });
    const data = image.replace(/^data:[^,]+,/, '');
    const media = /jpe?g/i.test(mediaType || '') ? 'image/jpeg'
      : /webp/i.test(mediaType || '') ? 'image/webp' : 'image/png';

    let parsed;
    try {
      const msg = await client.messages.create({
        model: VIPER_MODEL,
        max_tokens: 4096,
        output_config: { effort: 'low' },
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: media, data } },
            { type: 'text', text: VIPER_PROMPT },
          ],
        }],
      });
      const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
      try { parsed = JSON.parse(text); }
      catch (e) { const m = text.match(/\{[\s\S]*\}/); parsed = JSON.parse(m ? m[0] : '{}'); }
    } catch (e) {
      console.error('[parse-viper] model call failed:', e && e.message);
      return res.json({ ok: false, error: 'Could not read the screenshot — try a clearer crop.' });
    }
    console.log('[parse-viper] model replied in', ((Date.now() - t0) / 1000).toFixed(1) + 's');

    const rawBets = Array.isArray(parsed.bets) ? parsed.bets : (parsed.slipType || parsed.selections ? [parsed] : []);
    const bets = rawBets.map(b => {
      const rawSels = Array.isArray(b.selections) ? b.selections : [];
      const selections = rawSels.map(s => {
        let odds = viperNum(s.oddsDecimal);
        if (odds == null && s.oddsFractional) odds = fractionalToDecimal(s.oddsFractional);
        const course = s.course || null, time = s.time || null;
        const race = [course, time].filter(Boolean).join(' ') || null;
        return {
          horse: s.horse || null,
          course, time, race,
          raceDate: s.raceDate || null,
          odds,
          evPct: viperNum(s.evPct),
          terms: s.terms || null,
          outcome: viperNormaliseOutcome(s.outcome),
          outcomeRaw: s.outcome || null,
        };
      });
      const slip = viperSlipType(b.slipType, selections.length);
      const pl = viperNum(b.pl);
      const totalStake = viperNum(b.totalStake);
      const warnings = [];
      if (!b.accountCode) warnings.push('No account code (Notes) read — pick the account manually.');
      if (totalStake == null) warnings.push('Stake not read — enter it before booking.');
      if (pl == null) warnings.push('P/L not read — this bet looks unsettled or the P/L cell was blank.');
      if (!slip) warnings.push('Could not tell if this is a single/double/treble/4-fold.');
      else if (slip !== 'Single') {
        const need = { Double: 2, Treble: 3, '4-Fold': 4 }[slip];
        if (need && selections.length !== need) warnings.push(`${slip} should have ${need} selections but ${selections.length} were read.`);
      }
      if (selections.some(s => s.odds == null)) warnings.push('An odds value was not read — check each leg.');
      return {
        slip,
        bookie: b.bookie || null,
        accountCode: b.accountCode ? String(b.accountCode).trim() : null,
        totalStake,
        potentialReturn: viperNum(b.potentialReturn),
        slipEvPct: viperNum(b.slipEvPct),
        outcome: viperNormaliseOutcome(b.outcome),
        outcomeRaw: b.outcome || null,
        pl,
        selections,
        warnings,
      };
    });

    const warnings = [];
    if (!bets.length) warnings.push('No bets were found in that screenshot.');
    if (parsed.confidenceNotes) warnings.push(String(parsed.confidenceNotes));

    console.log('[parse-viper] done in', ((Date.now() - t0) / 1000).toFixed(1) + 's —', bets.length, 'bet(s)');
    res.json({ ok: true, bets, warnings });
  } catch (err) {
    console.error('[parse-viper]', err && err.message);
    res.json({ ok: false, error: 'Screenshot read failed: ' + (err && err.message || 'unknown error') });
  }
});

// ================== DISCORD CORNER-BET AUTO-ENTRY ==================
// Config + booking endpoints for discord-corners-bot.js. The bot posts each corner-slip
// image to /discord-corners-book; everything else (parse, validate, book) is here so the
// bot stays a thin relay.

// Books one 'Corners' bet, single real-stake leg — minimal self-contained version of the
// /bets route's placeBet, since the bot always books an open, real-money, one-account bet.
const _bookCornerBet = db.transaction((fields, account_id, stake, date) => {
  const info = db.prepare(
    `INSERT INTO bets (bet_type, date, fields, total_stake, result, pl) VALUES ('Corners', ?, ?, ?, 'open', 0)`
  ).run(date, JSON.stringify(fields), stake);
  const betId = info.lastInsertRowid;
  db.prepare(`INSERT INTO bet_legs (bet_id, account_id, stake) VALUES (?, ?, ?)`).run(betId, account_id, stake);
  db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(stake, account_id);
  return betId;
});

// The last message the bot actually reacted to — the point a catch-up resumes from.
function lastReactedMessageId() {
  const r = db.prepare(
    `SELECT message_id FROM discord_corner_posts WHERE status IN ('booked','skipped','error','duplicate')
     ORDER BY CAST(message_id AS INTEGER) DESC LIMIT 1`
  ).get();
  return r ? r.message_id : null;
}

function discordCornersConfig() {
  const row = db.prepare(`SELECT * FROM discord_corners_config WHERE id = 1`).get() || { enabled: 0, account_id: null, default_stake: null, catchup_from: null };
  let account_label = null;
  if (row.account_id) {
    const a = db.prepare(`SELECT account_id, bookie, profile FROM accounts WHERE id = ?`).get(row.account_id);
    if (a) account_label = `${a.account_id || '—'} · ${a.bookie} · ${a.profile}`;
  }
  return {
    enabled: !!row.enabled, account_id: row.account_id || null, account_label,
    default_stake: row.default_stake ?? null, catchup_from: row.catchup_from || null,
  };
}

// GET /api/ledger/discord-corners-config
router.get('/discord-corners-config', (req, res) => {
  try {
    const cfg = discordCornersConfig();
    const recent = db.prepare(
      `SELECT message_id, status, note, bet_id, parsed, created_at FROM discord_corner_posts ORDER BY created_at DESC LIMIT 10`
    ).all().map(r => ({ ...r, parsed: (() => { try { return JSON.parse(r.parsed); } catch (e) { return null; } })() }));
    res.json({ ok: true, ...cfg, recent });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/discord-corners-config  body: { enabled, account_id, default_stake }
router.post('/discord-corners-config', requireAdmin, (req, res) => {
  try {
    const { enabled, account_id, default_stake } = req.body || {};
    const acct = account_id ? db.prepare(`SELECT id FROM accounts WHERE id = ?`).get(account_id) : null;
    if (enabled && !acct) return res.status(400).json({ ok: false, error: 'Pick a valid account before turning the bot on.' });
    const wasEnabled = !!(db.prepare(`SELECT enabled FROM discord_corners_config WHERE id = 1`).get() || {}).enabled;
    // Flipping on: tell the bot to catch up on everything since the last slip it reacted to.
    // Flipping off (or staying off): clear any pending catch-up.
    const catchupFrom = (enabled && !wasEnabled) ? lastReactedMessageId() : null;
    db.prepare(
      `UPDATE discord_corners_config
         SET enabled = ?, account_id = ?, default_stake = ?, catchup_from = ?, updated_at = datetime('now'), updated_by = ?
       WHERE id = 1`
    ).run(enabled ? 1 : 0, acct ? account_id : null, default_stake != null && default_stake !== '' ? Number(default_stake) : null, catchupFrom, req.username || null);
    res.json({ ok: true, ...discordCornersConfig() });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/discord-corners-catchup-clear — bot calls this once it's finished a
// catch-up run (ledger-key gate only, no session).
router.post('/discord-corners-catchup-clear', (req, res) => {
  try {
    db.prepare(`UPDATE discord_corners_config SET catchup_from = NULL WHERE id = 1`).run();
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/discord-corners-book  body: { message_id, channel_id, image_url }
// Called only by the bot (server-level x-ledger-key gate is enough — no user session).
// Always returns { ok:true, status, ... } so the bot can react without treating a business
// outcome as a transport failure.
router.post('/discord-corners-book', async (req, res) => {
  const { message_id, channel_id, image_url } = req.body || {};
  if (!message_id || !image_url) return res.status(400).json({ ok: false, error: 'message_id and image_url required' });

  const record = (status, note, bet_id, parsed) => {
    try {
      db.prepare(
        `INSERT INTO discord_corner_posts (message_id, channel_id, image_url, parsed, bet_id, status, note)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET status = excluded.status, note = excluded.note, bet_id = excluded.bet_id, parsed = excluded.parsed`
      ).run(message_id, channel_id || null, image_url, parsed ? JSON.stringify(parsed) : null, bet_id || null, status, note || null);
    } catch (e) { console.error('[discord-corners-book] audit write failed:', e.message); }
  };

  try {
    const existing = db.prepare(`SELECT status, bet_id FROM discord_corner_posts WHERE message_id = ?`).get(message_id);
    if (existing && existing.status === 'booked') return res.json({ ok: true, status: 'duplicate', betId: existing.bet_id });

    const cfg = discordCornersConfig();
    // Bot off / no account: do nothing at all — no audit row, no reaction.
    if (!cfg.enabled || !cfg.account_id) return res.json({ ok: true, status: 'disabled' });

    // Discord CDN URLs are short-lived — fetch straight away.
    const imgRes = await fetch(image_url);
    if (!imgRes.ok) { record('error', `image fetch HTTP ${imgRes.status}`); return res.json({ ok: true, status: 'error', note: `couldn't download the image (HTTP ${imgRes.status})` }); }
    const buf = Buffer.from(await imgRes.arrayBuffer());
    const mediaType = imgRes.headers.get('content-type') || (/\.jpe?g/i.test(image_url) ? 'image/jpeg' : /\.webp/i.test(image_url) ? 'image/webp' : 'image/png');

    let parsed;
    try { parsed = await runBetslipModel(buf.toString('base64'), mediaType); }
    catch (e) { record('error', 'parse failed: ' + e.message); return res.json({ ok: true, status: 'error', note: 'could not read the screenshot' }); }

    const odds = parsed.oddsDecimal;
    const scorer = parsed.scorerPlayer || null;
    let stake = parsed.stake != null ? Number(parsed.stake) : (cfg.default_stake != null ? Number(cfg.default_stake) : null);
    const miss = [];
    if (!(odds > 1)) miss.push('odds');
    if (!scorer) miss.push('scorer leg');
    if (!(stake > 0)) miss.push('stake (and no default set)');
    if (miss.length) { record('skipped', 'missing ' + miss.join(', '), null, parsed); return res.json({ ok: true, status: 'skipped', note: 'not booked — missing ' + miss.join(', ') }); }

    let teamGuess = null;
    if (_playerLookup && scorer) { try { const g = _playerLookup.guessTeam(scorer); if (g && g.team) teamGuess = g.team; } catch (e) {} }

    const fields = {
      Bookie: parsed.bookmaker || 'Betfred',
      Team: teamGuess || '',
      Assist: parsed.assistPlayer || '',
      Scorer: scorer,
      Odds: +Number(odds).toFixed(3),
      Stake: +Number(stake).toFixed(2),
    };
    const betId = _bookCornerBet(fields, cfg.account_id, +Number(stake).toFixed(2), new Date().toISOString());
    record('booked', null, betId, parsed);
    const summary = `${fields.Team ? fields.Team + ' — ' : ''}${fields.Assist || '?'} → ${scorer} @ ${fields.Odds} · £${fields.Stake}`;
    console.log('[discord-corners-book] booked bet', betId, '-', summary);
    res.json({ ok: true, status: 'booked', betId, summary });
  } catch (err) {
    console.error('[discord-corners-book]', err && err.message);
    record('error', err && err.message);
    res.json({ ok: true, status: 'error', note: 'server error booking the bet' });
  }
});

// ================== DISCORD GROSVENOR-BET AUTO-ENTRY ==================
// Same pattern as the corners bot above, for the Outliers channel: each Grosvenor bet-builder
// screenshot (match, player leg, extra leg(s), total odds, total stake) is booked as a
// 'Grosvenor' bet. The BB fair and next-best price come from the text the user posts with it
// ("2.21 bb, 2.38 next best" / "5.12 bb next best 5.0") — the bot pairs that text with the
// image and forwards both; the text parse is here so the bot stays a relay.

const GROSVENOR_SLIP_PROMPT = `You are reading a screenshot of a Grosvenor Sport bet builder / multi that has just been placed.
Respond with ONLY a JSON object, no prose, no markdown fences, with exactly these keys:
- "match": the fixture line as shown (e.g. "São Paulo-SP - Santos-SP"), with the separator rewritten as " v " (e.g. "São Paulo-SP v Santos-SP"); null if not visible.
- "legs": array of every selection, in order, as {"selection": <the bold selection text, e.g. "Damián Bobadilla - Over 0.5" or "Under 2.5">, "marketText": <the grey market line, e.g. "Player's shots on target" or "Total Goals by Santos-SP">, "player": <the player's name if this is a PLAYER market, else null>}.
- "playerMarket": short label for the PLAYER leg's market using these where they fit: "SOT 1+", "SOT 2+", "SOT 3+" (shots on target over 0.5/1.5/2.5), "Shots 1+", "Shots 2+", "Shots 3+", "AGS" (to score), "FGS" (first goalscorer), "Header" (to score a header), "OTB" (to score from outside the box), "Assist", "Card"; otherwise a short faithful description. null if there is no player leg.
- "oddsDecimal": the TOTAL odds in decimal (convert fractional a/b to a/b + 1); null if not visible.
- "stake": the TOTAL stake in pounds, number only; null if not visible.
- "potentialPayout": potential payout in pounds if shown; else null.
- "confidenceNotes": brief note of anything cut off/unreadable/ambiguous; null if all clean.
- "isMultiple": true when the slip combines selections from MORE THAN ONE match (Double / Treble / Fourfold / Accumulator etc.), else false.
- "multipleLabel": the slip's own bet-type heading when isMultiple (e.g. "Fourfold", "Treble"); else null.
- "groups": when isMultiple, one entry per MATCH in slip order: {"match": <fixture with " v " separator>, "odds": <that match's own price shown on its right, decimal>, "legs": [{"selection", "marketText", "player", "playerMarket"}]} — a match with "2 selections" has both in its legs. Same field meanings as above. [] when not isMultiple.
If more than one leg is a player market, put the one Grosvenor is being bet for (the first player leg) as the player leg.
Read only what is visible. Never guess names or numbers.`;

async function runGrosvenorSlipModel(base64Data, mediaType) {
  const client = getAnthropic();
  if (!client) throw new Error('Screenshot parsing is not configured on the server (no ANTHROPIC_API_KEY).');
  const media = /jpe?g/i.test(mediaType || '') ? 'image/jpeg'
    : /webp/i.test(mediaType || '') ? 'image/webp' : 'image/png';
  const msg = await client.messages.create({
    model: BETSLIP_MODEL,
    max_tokens: 1024,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: media, data: base64Data } },
      { type: 'text', text: GROSVENOR_SLIP_PROMPT },
    ] }],
  });
  const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
  try { return JSON.parse(text); }
  catch (e) { const m = text.match(/\{[\s\S]*\}/); return JSON.parse(m ? m[0] : '{}'); }
}

// "2.21 bb, 2.38 next best" / "5.12 bb next best 5.0" / "bb 3.58 nb 3.5" -> { fair, nextBest }.
// Orientation comes from the first token: text opening with a number has numbers before their
// keyword ("2.21 bb"), otherwise after it ("bb 4.1"); a keyword with no free number on its
// preferred side takes the one on the other side ("5.12 bb next best 5.0").
// Multiples (2026-10-11): every bb / nb in the text is kept, in order — "2.6 bb 2.8 nb, 1.5 bb
// 1.55 nb, 1.9 bb 2 nb" gives fairs [2.6, 1.5, 1.9] and nextBests [2.8, 1.55, 2], one pair per
// match leg in slip order. fair / nextBest stay the first of each, so singles are unchanged.
function parseGrosvenorBbText(text) {
  const toks = (String(text || '').toLowerCase().match(/\d+(?:\.\d+)?|next\s*best|\bnb\b|\bbb\b|\bfair\b/g) || [])
    .map(x => /^\d/.test(x) ? { n: Number(x) } : { k: /next|nb/.test(x) ? 'nb' : 'bb' });
  const numFirst = toks.length > 0 && toks[0].n != null;
  const used = new Set(), out = { bb: [], nb: [] };
  const take = (j) => (toks[j] && toks[j].n != null && !used.has(j)) ? (used.add(j), toks[j].n) : null;
  toks.forEach((tk, i) => {
    if (!tk.k) return;
    const v = numFirst ? (take(i - 1) ?? take(i + 1)) : (take(i + 1) ?? take(i - 1));
    out[tk.k].push(v > 1 ? v : null);
  });
  return { fair: out.bb[0] || null, nextBest: out.nb[0] || null, fairs: out.bb, nextBests: out.nb };
}

// Accounts + stakes named in the same text: "C104 £20", "C104: 20", "£20 on C104",
// "C104 20, C105 £15", one per line or all on one. Returns { named: [{ code, stake|null }], rest }
// — `rest` is the text with those removed, so a stake can't be mistaken for the bb / next-best
// figure. A number followed by bb/nb/next/fair is never taken as a stake ("C104 2.21 bb" names
// C104 with no stake), and a trailing stake never crosses a line break. Whether a stake belongs
// to the code before or after it is settled by how the FIRST code is written: "£14.17 C104 ..."
// (2026-10-04, live) means leading stakes, otherwise trailing ("C104 £10 C105 £15").
// Every ledger account code is one letter + three digits (C104) — keeping to that shape stops a
// bookie name like "Bet365" in pasted text from reading as an account.
const GROS_ACCT_LEAD = /£\s*(\d+(?:\.\d+)?)\s*(?:on\s+)?\b([a-z]\d{3})\b/gi;
const GROS_ACCT_TRAIL = /\b([a-z]\d{3})\b[ \t]*[:=@\-–]?[ \t]*£?[ \t]*(\d+(?:\.\d+)?)(?![\d.])(?!\s*(?:bb|nb|next|fair)\b)/gi;
const GROS_ACCT_BARE = /\b([a-z]\d{3})\b/gi;
function parseGrosvenorAccountText(text) {
  const found = [];
  const pull = (s, re, codeIdx, stakeIdx) => s.replace(re, (...m) => {
    const st = stakeIdx ? Number(m[stakeIdx]) : null;
    found.push({ at: m[m.length - 2], code: m[codeIdx].toUpperCase(), stake: st > 0 ? st : null });
    return ' '.repeat(m[0].length); // keep offsets, so `at` orders codes as written
  });
  let rest = String(text || '');
  const first = rest.search(GROS_ACCT_BARE);
  const leadFirst = first >= 0 && /£\s*\d+(?:\.\d+)?\s*(?:on\s+)?$/i.test(rest.slice(0, first));
  rest = leadFirst
    ? pull(pull(rest, GROS_ACCT_LEAD, 2, 1), GROS_ACCT_TRAIL, 1, 2)
    : pull(pull(rest, GROS_ACCT_TRAIL, 1, 2), GROS_ACCT_LEAD, 2, 1);
  rest = pull(rest, GROS_ACCT_BARE, 1, 0);
  const named = found.sort((a, b) => a.at - b.at).map(({ code, stake }) => ({ code, stake }));
  return { named, rest };
}

// legs: [{ account_id, stake }]. Several legs = one bet staked across several Grosvenor
// accounts, same shape as the ledger's Add Account (each leg keeps the slip odds on record).
const _bookGrosvenorBet = db.transaction((fields, legs, odds, date) => {
  const total = +legs.reduce((s, l) => s + l.stake, 0).toFixed(2);
  const info = db.prepare(
    `INSERT INTO bets (bet_type, date, fields, total_stake, result, pl) VALUES ('Grosvenor', ?, ?, ?, 'open', 0)`
  ).run(date, JSON.stringify(fields), total);
  const betId = info.lastInsertRowid;
  for (const l of legs) {
    db.prepare(`INSERT INTO bet_legs (bet_id, account_id, stake, odds) VALUES (?, ?, ?, ?)`).run(betId, l.account_id, l.stake, legs.length > 1 ? odds : null);
    db.prepare(`UPDATE accounts SET balance = balance - ?, updated_at = datetime('now') WHERE id = ?`).run(l.stake, l.account_id);
  }
  return betId;
});

function discordGrosvenorConfig() {
  const row = db.prepare(`SELECT * FROM discord_grosvenor_config WHERE id = 1`).get() || { enabled: 0, account_id: null, default_stake: null, catchup_from: null };
  let account_label = null;
  if (row.account_id) {
    const a = db.prepare(`SELECT account_id, bookie, profile FROM accounts WHERE id = ?`).get(row.account_id);
    if (a) account_label = `${a.account_id || '—'} · ${a.bookie} · ${a.profile}`;
  }
  return {
    enabled: !!row.enabled, account_id: row.account_id || null, account_label,
    default_stake: row.default_stake ?? null, catchup_from: row.catchup_from || null,
  };
}

router.get('/discord-grosvenor-config', (req, res) => {
  try {
    const recent = db.prepare(
      `SELECT message_id, status, note, bet_id, parsed, text, created_at FROM discord_grosvenor_posts ORDER BY created_at DESC LIMIT 10`
    ).all().map(r => ({ ...r, parsed: (() => { try { return JSON.parse(r.parsed); } catch (e) { return null; } })() }));
    res.json({ ok: true, ...discordGrosvenorConfig(), recent });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/discord-grosvenor-config', requireAdmin, (req, res) => {
  try {
    const { enabled, account_id, default_stake } = req.body || {};
    const acct = account_id ? db.prepare(`SELECT id FROM accounts WHERE id = ?`).get(account_id) : null;
    if (account_id && !acct) return res.status(400).json({ ok: false, error: 'That account no longer exists.' });
    const wasEnabled = !!(db.prepare(`SELECT enabled FROM discord_grosvenor_config WHERE id = 1`).get() || {}).enabled;
    let catchupFrom = null;
    if (enabled && !wasEnabled) {
      const r = db.prepare(
        `SELECT message_id FROM discord_grosvenor_posts WHERE status IN ('booked','skipped','error','duplicate')
         ORDER BY CAST(message_id AS INTEGER) DESC LIMIT 1`
      ).get();
      catchupFrom = r ? String(r.message_id).split(':')[0] : null;
    }
    db.prepare(
      `UPDATE discord_grosvenor_config
         SET enabled = ?, account_id = ?, default_stake = ?, catchup_from = ?, updated_at = datetime('now'), updated_by = ?
       WHERE id = 1`
    ).run(enabled ? 1 : 0, acct ? account_id : null, default_stake != null && default_stake !== '' ? Number(default_stake) : null, catchupFrom, req.username || null);
    res.json({ ok: true, ...discordGrosvenorConfig() });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/discord-grosvenor-catchup-clear', (req, res) => {
  try {
    db.prepare(`UPDATE discord_grosvenor_config SET catchup_from = NULL WHERE id = 1`).run();
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/discord-grosvenor-book  body: { message_id, channel_id, image_url, text }
// Bot-only (x-ledger-key gate). Always { ok:true, status, ... } like the corners route.
router.post('/discord-grosvenor-book', async (req, res) => {
  const { message_id, channel_id, image_url, text } = req.body || {};
  if (!message_id || !image_url) return res.status(400).json({ ok: false, error: 'message_id and image_url required' });

  const record = (status, note, bet_id, parsed) => {
    try {
      db.prepare(
        `INSERT INTO discord_grosvenor_posts (message_id, channel_id, image_url, text, parsed, bet_id, status, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET status = excluded.status, note = excluded.note, bet_id = excluded.bet_id, parsed = excluded.parsed, text = excluded.text`
      ).run(message_id, channel_id || null, image_url, text || null, parsed ? JSON.stringify(parsed) : null, bet_id || null, status, note || null);
    } catch (e) { console.error('[discord-grosvenor-book] audit write failed:', e.message); }
  };

  try {
    const existing = db.prepare(`SELECT status, bet_id FROM discord_grosvenor_posts WHERE message_id = ?`).get(message_id);
    if (existing && existing.status === 'booked') return res.json({ ok: true, status: 'duplicate', betId: existing.bet_id });

    const cfg = discordGrosvenorConfig();
    if (!cfg.enabled) return res.json({ ok: true, status: 'disabled' });

    const imgRes = await fetch(image_url);
    if (!imgRes.ok) { record('error', `image fetch HTTP ${imgRes.status}`); return res.json({ ok: true, status: 'error', note: `couldn't download the image (HTTP ${imgRes.status})` }); }
    const buf = Buffer.from(await imgRes.arrayBuffer());
    const mediaType = imgRes.headers.get('content-type') || (/\.jpe?g/i.test(image_url) ? 'image/jpeg' : /\.webp/i.test(image_url) ? 'image/webp' : 'image/png');

    let parsed;
    try { parsed = await runGrosvenorSlipModel(buf.toString('base64'), mediaType); }
    catch (e) { record('error', 'parse failed: ' + e.message); return res.json({ ok: true, status: 'error', note: 'could not read the screenshot' }); }

    const legs = Array.isArray(parsed.legs) ? parsed.legs : [];
    const playerIdx = legs.findIndex(l => l && l.player);
    const playerLeg = playerIdx >= 0 ? legs[playerIdx] : null;
    const otherLegs = legs.filter((l, i) => i !== playerIdx && l)
      .map(l => [l.selection, l.marketText].filter(Boolean).join(' — '));
    const odds = Number(parsed.oddsDecimal);
    const slipStake = parsed.stake != null ? Number(parsed.stake) : (cfg.default_stake != null ? Number(cfg.default_stake) : null);
    const { named, rest } = parseGrosvenorAccountText(text);
    const { fair, nextBest } = parseGrosvenorBbText(rest);

    // Accounts come from the text; the card's account is only a fallback when it names none.
    // A lone named account with no stake takes the slip's stake; with several, each needs its own.
    const miss = [], acctLegs = [];
    if (named.length) {
      const seen = new Set();
      for (const n of named) {
        if (seen.has(n.code)) continue;
        seen.add(n.code);
        const a = db.prepare(`SELECT id FROM accounts WHERE upper(account_id) = ? AND bookie LIKE '%grosvenor%' AND closed_at IS NULL`).get(n.code);
        if (!a) { miss.push(`${n.code} isn't an open Grosvenor account`); continue; }
        const s = n.stake != null ? n.stake : (named.length === 1 ? slipStake : null);
        if (!(s > 0)) { miss.push(`stake for ${n.code}`); continue; }
        acctLegs.push({ account_id: a.id, stake: +Number(s).toFixed(2) });
      }
    } else if (cfg.account_id) {
      if (slipStake > 0) acctLegs.push({ account_id: cfg.account_id, stake: +slipStake.toFixed(2) });
      else miss.push('stake (and no default set)');
    } else {
      miss.push('account (name it in the message, e.g. "C104 £20")');
    }
    // Multiples (2026-10-11, user): a Double/Treble/Fourfold across matches books as ONE
    // Grosvenor bet at the slip's total odds. Fair = product of the per-match BB fairs and Next
    // Best = product of the per-match next-best prices, one bb/nb pair per match in slip order;
    // a single bb (and/or nb) in the text is taken as the whole multiple's figure instead.
    // Any other count leaves it 0 and books with the usual ⚠️ "add it on the bet" note.
    const groups = parsed.isMultiple && Array.isArray(parsed.groups) ? parsed.groups.filter(g => g && g.match) : [];
    const isMulti = groups.length >= 2;
    if (!(odds > 1)) miss.push('odds');
    if (!isMulti && !playerLeg) miss.push('player leg');
    if (miss.length) { record('skipped', 'missing ' + miss.join(', '), null, parsed); return res.json({ ok: true, status: 'skipped', note: 'not booked — missing ' + miss.join(', ') }); }

    const st = +acctLegs.reduce((s, l) => s + l.stake, 0).toFixed(2);
    if (isMulti) {
      const { fairs, nextBests } = parseGrosvenorBbText(rest);
      // One pair per MATCH, or one per SELECTION (2026-10-11, live: the user priced the
      // two-selection Cagliari leg as two separate pairs) — either way, slip order, multiplied.
      const sizes = groups.map(g => Math.max(1, (g.legs || []).length));
      const nSel = sizes.reduce((a, b) => a + b, 0);
      const combine = (vals) => {
        if (vals.length === 1 && vals[0]) return vals[0];
        if ((vals.length === groups.length || vals.length === nSel) && vals.every(v => v)) return vals.reduce((p, v) => p * v, 1);
        return null;
      };
      const mFair = combine(fairs), mNext = combine(nextBests);
      // Each match's own bb / nb for the Other Leg column: its single figure, or its selections' product.
      const perMatch = (vals) => {
        if (vals.length === groups.length) return vals;
        if (vals.length !== nSel) return null;
        let at = 0;
        return sizes.map(n => { const s = vals.slice(at, at += n); return s.every(v => v) ? +s.reduce((p, v) => p * v, 1).toFixed(2) : null; });
      };
      const gFair = perMatch(fairs), gNext = perMatch(nextBests);
      const legText = (l) => l.player ? `${l.player} ${l.playerMarket || l.marketText || ''}`.trim() : [l.selection, l.marketText].filter(Boolean).join(' — ');
      const fields = {
        Bookie: 'Grosvenor',
        Match: groups.map(g => g.match).join(' / '),
        Market: `${parsed.multipleLabel || 'Multiple'} (${groups.length} matches)`,
        Player: groups.map(g => (g.legs || []).map(legText).join(' + ')).join(' / '),
        // Per-match price, with that match's bb / nb when given one each.
        'Other Leg': groups.map((g, i) => {
          const bits = [gFair && gFair[i] ? `bb ${gFair[i]}` : null, gNext && gNext[i] ? `nb ${gNext[i]}` : null].filter(Boolean);
          return `${g.odds != null ? g.odds : '?'}${bits.length ? ` (${bits.join(', ')})` : ''}`;
        }).join(' · '),
        'Next Best': mNext ? +mNext.toFixed(3) : 0,
        Odds: +odds.toFixed(3),
        'Fair Odds': mFair ? +mFair.toFixed(3) : 0,
        EV: mFair ? +(st * (odds / mFair - 1)).toFixed(2) : 0,
        Stake: st,
      };
      const betId = _bookGrosvenorBet(fields, acctLegs, fields.Odds, new Date().toISOString());
      const warn = [];
      if (!mFair) warn.push(fairs.length ? `${fairs.length} bb price(s) for ${groups.length} matches / ${nSel} selections — need one per match, one per selection or one overall` : 'no BB fair found in the message text');
      if (!mNext) warn.push('no usable next-best price');
      record('booked', warn.length ? warn.join('; ') : null, betId, parsed);
      const summary = `${fields.Market} @ ${fields.Odds} · £${st}${mFair ? ` · fair ${fields['Fair Odds']}` : ''}`;
      console.log('[discord-grosvenor-book] booked multiple', betId, '-', summary);
      return res.json({ ok: true, status: 'booked', betId, summary, note: warn.length ? `booked, but ${warn.join(' and ')} — add it on the bet` : null });
    }
    const fields = {
      Bookie: 'Grosvenor',
      Match: parsed.match || '',
      Market: parsed.playerMarket || playerLeg.marketText || '',
      Player: playerLeg.player,
      'Other Leg': otherLegs.join(' + '),
      'Next Best': nextBest || 0,
      Odds: +odds.toFixed(3),
      'Fair Odds': fair || 0,
      // Same EV £ the entry form computes for pairedBlended: stake × (odds/fair − 1).
      EV: fair ? +(st * (odds / fair - 1)).toFixed(2) : 0,
      Stake: st, // the manual Grosvenor entry stores it too — Bet Tracking's Stake column reads it
    };
    const betId = _bookGrosvenorBet(fields, acctLegs, fields.Odds, new Date().toISOString());
    const warn = [];
    if (!fair) warn.push('no BB fair found in the message text');
    if (!nextBest) warn.push('no next-best price found');
    record('booked', warn.length ? warn.join('; ') : null, betId, parsed);
    const summary = `${fields.Player} ${fields.Market}${fields['Other Leg'] ? ' + ' + fields['Other Leg'] : ''} @ ${fields.Odds} · £${st}${fair ? ` · fair ${fair}` : ''}`;
    console.log('[discord-grosvenor-book] booked bet', betId, '-', summary);
    res.json({ ok: true, status: 'booked', betId, summary, note: warn.length ? `booked, but ${warn.join(' and ')} — add it on the bet` : null });
  } catch (err) {
    console.error('[discord-grosvenor-book]', err && err.message);
    record('error', err && err.message);
    res.json({ ok: true, status: 'error', note: 'server error booking the bet' });
  }
});

// ================== FOTMOB LEAGUES (Today's Matches league list) ==================

// GET /api/ledger/fotmob-leagues
router.get('/fotmob-leagues', (req, res) => {
  try {
    const leagues = db.prepare(`SELECT * FROM fotmob_leagues ORDER BY league_name`).all();
    res.json({ ok: true, leagues });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/fotmob-leagues — body: { league_id, league_name }. Open to any role —
// Edit Leagues is a Calculations tool, not a financial action, so it isn't Admin-gated.
router.post('/fotmob-leagues', (req, res) => {
  try {
    const { league_id, league_name } = req.body;
    if (!league_id || !String(league_id).trim()) return res.status(400).json({ ok: false, error: 'league_id is required' });
    if (!league_name || !league_name.trim()) return res.status(400).json({ ok: false, error: 'league_name is required' });
    const existing = db.prepare(`SELECT 1 FROM fotmob_leagues WHERE league_id = ?`).get(String(league_id).trim());
    if (existing) return res.status(409).json({ ok: false, error: `League ID ${league_id} is already in the list` });
    db.prepare(`INSERT INTO fotmob_leagues (league_id, league_name) VALUES (?, ?)`).run(String(league_id).trim(), league_name.trim());
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/fotmob-leagues/:id — :id is the row id, not the FotMob league_id. Open
// to any role — see note on the POST route above.
router.delete('/fotmob-leagues/:id', (req, res) => {
  try {
    db.prepare(`DELETE FROM fotmob_leagues WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.get('/bets/open-summary', (req, res) => {
  try {
    const rows = db.prepare(`SELECT bet_type, COUNT(*) c FROM bets WHERE result = 'open' GROUP BY bet_type ORDER BY bet_type`).all();
    if (req.userRole === 'staff') {
      const h = db.prepare(`SELECT COUNT(*) c FROM bets WHERE bet_type = 'Casino (Personal)' AND result = 'open' AND json_extract(fields, '$."Handed Over"') = 1`).get().c;
      if (h) { const r = rows.find(x => x.bet_type === 'Casino'); if (r) r.c += h; else rows.push({ bet_type: 'Casino', c: h }); }
    }
    res.json({ ok: true, types: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== ACCOUNT SUMMARY ==================

// GET /api/ledger/account-summary?bookie=PaddyPower (optional — omit for every bookie)
// Counts every account ever created for that bookie (any status, matching "accounts used"
// as a historical/cumulative figure, not just currently-live ones).
router.get('/account-summary', (req, res) => {
  try {
    const { bookie } = req.query;
    const bookies = bookie ? [bookie] : db.prepare(`SELECT DISTINCT bookie FROM accounts ORDER BY bookie`).all().map(r => r.bookie);

    const summary = bookies.map(b => {
      const accountsUsed = db.prepare(`SELECT COUNT(*) c FROM accounts WHERE bookie = ?`).get(b).c;
      const totalDeposits = db.prepare(
        `SELECT COALESCE(SUM(d.amount),0) t FROM deposits d JOIN accounts a ON a.id=d.account_id WHERE a.bookie = ?`
      ).get(b).t;
      const totalWithdrawals = db.prepare(
        `SELECT COALESCE(SUM(w.amount),0) t FROM withdrawals w JOIN accounts a ON a.id=w.account_id WHERE a.bookie = ?`
      ).get(b).t;
      const pl = db.prepare(
        `SELECT COALESCE(SUM(bl.leg_pl),0) t FROM bet_legs bl JOIN accounts a ON a.id=bl.account_id WHERE a.bookie = ? AND bl.settled = 1`
      ).get(b).t;
      return { bookie: b, accountsUsed, totalDeposits, totalWithdrawals, pl };
    });

    res.json({ ok: true, summary });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== BALANCES (grid-friendly) ==================

// GET /api/ledger/balances — same shape as accounts, trimmed for the Live Balances grid
router.get('/balances', (req, res) => {
  try {
    const accounts = db.prepare(`SELECT id, profile, bookie, status, balance FROM accounts ORDER BY profile, bookie`).all();
    const rows = accounts.map(a => ({ ...a, open_stake: openStakeFor(a.id) }));
    res.json({ ok: true, balances: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== BOOKIE AUTOFILL SETTINGS ==================
// Purely a site-side registry for Bulk Account Entry's "no specific book" mode.
// The Accounts Google Sheet is write-only from the app's side and is never read back.

// GET /api/ledger/bookie-settings
router.get('/bookie-settings', (req, res) => {
  try {
    const rows = db.prepare(`SELECT bookie, autofill_enabled FROM bookie_settings ORDER BY bookie`).all();
    res.json({ ok: true, bookies: rows.map(r => ({ bookie: r.bookie, autofill_enabled: !!r.autofill_enabled })) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bookie-settings — body: { bookie, autofill_enabled? }
router.post('/bookie-settings', (req, res) => {
  try {
    const { bookie, autofill_enabled = false } = req.body;
    if (!bookie || !bookie.trim()) return res.status(400).json({ ok: false, error: 'bookie required' });
    db.prepare(
      `INSERT INTO bookie_settings (bookie, autofill_enabled) VALUES (?, ?)
       ON CONFLICT(bookie) DO UPDATE SET autofill_enabled = excluded.autofill_enabled, updated_at = datetime('now')`
    ).run(bookie.trim(), autofill_enabled ? 1 : 0);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// PATCH /api/ledger/bookie-settings/:bookie — body: { autofill_enabled }
router.patch('/bookie-settings/:bookie', (req, res) => {
  try {
    const { autofill_enabled } = req.body;
    const info = db.prepare(
      `UPDATE bookie_settings SET autofill_enabled = ?, updated_at = datetime('now') WHERE bookie = ?`
    ).run(autofill_enabled ? 1 : 0, req.params.bookie);
    if (info.changes === 0) return res.status(404).json({ ok: false, error: 'Bookie not found in settings' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/bookie-settings/:bookie
router.delete('/bookie-settings/:bookie', (req, res) => {
  try {
    db.prepare(`DELETE FROM bookie_settings WHERE bookie = ?`).run(req.params.bookie);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== BET ALERTS ==================
// Backs the Bet Alerts page (index.html #view-bet-alerts). Two concerns:
//   1. bet_alert_posts — a per-day de-duped record of every distinct bet each edge has
//      surfaced, so the page can show "N unique bets posted today" and an all-time /
//      per-day breakdown. The alert feeds are stateless "what's valuable right now"
//      snapshots; the frontend POSTs whatever the active tab currently shows on each
//      refresh and this table accumulates the union.
//   2. bet_alert_books — which bookmakers the page's bookmaker filter has ticked.

// Every edge the Bet Alerts page knows about, in tab order. Kept here so /bet-alert-stats
// always returns a row per edge even before anything has been posted for it.
const BET_ALERT_EDGES = ['oc-ev', 'calc-ev', 'ddhh', 'corners', 'f1-ew', 'arbs', 'dnf', 'watch'];

// London calendar day, 'YYYY-MM-DD' — matches how the rest of the app thinks about "today".
function betAlertDay() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
}

// match | market | selection, lower-cased and stripped to alphanumerics+spaces so the same
// bet keeps one key across price / bookie / casing / punctuation drift within a day.
function betAlertNorm(s) {
  return String(s == null ? '' : s)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function betAlertKey(b) {
  return [betAlertNorm(b && b.match), betAlertNorm(b && b.market), betAlertNorm(b && b.selection)].join(' | ');
}

// POST /api/ledger/bet-alert-seen — body: { edge, bets:[{match,market,selection,bk?,odds?,ev?}] }
// Upserts one row per distinct bet for today. Returns today's unique count for that edge.
router.post('/bet-alert-seen', (req, res) => {
  try {
    const edge = String((req.body && req.body.edge) || '').trim();
    if (!BET_ALERT_EDGES.includes(edge)) return res.status(400).json({ ok: false, error: 'unknown edge' });
    const bets = Array.isArray(req.body && req.body.bets) ? req.body.bets : [];
    const day = betAlertDay();

    const upsert = db.prepare(
      `INSERT INTO bet_alert_posts (edge, day, bet_key, sample)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(edge, day, bet_key)
       DO UPDATE SET last_seen = datetime('now'), sample = excluded.sample`
    );
    const seen = new Set();
    const tx = db.transaction(() => {
      for (const b of bets) {
        if (!b || (!b.match && !b.selection)) continue;
        const key = betAlertKey(b);
        if (seen.has(key)) continue;
        seen.add(key);
        const sample = JSON.stringify({
          match: b.match ?? '', market: b.market ?? '', selection: b.selection ?? '',
          bk: b.bk ?? null, odds: b.odds ?? null, ev: b.ev ?? null,
        });
        upsert.run(edge, day, key, sample);
      }
    });
    tx();

    const todayUnique = db.prepare(
      `SELECT COUNT(*) AS c FROM bet_alert_posts WHERE edge = ? AND day = ?`
    ).get(edge, day).c;
    res.json({ ok: true, todayUnique });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ---- "placed" ticks (per user) ----
// Only the last few days are returned: the key has no date in it, so an old tick on the same
// player/market/fixture shouldn't turn a later row green.
const BET_PLACED_LOOKBACK = '-3 days';
function placedRows(username) {
  return db.prepare(
    `SELECT bet_key, edge, match, market, selection, bookie, odds, ev, placed_at
       FROM bet_alert_placed WHERE username = ? AND placed_at >= datetime('now', ?)`
  ).all(username, BET_PLACED_LOOKBACK);
}

// Who can see whose ticks — the "<name> placed?" column. Keep in sync with index.html
// BA_WATCH_MAP (the frontend only uses it to label the column; this is what's enforced).
const BET_PLACED_WATCH = { Jordan: 'Rafael', Dezpic: 'Russ', Kieran: 'Chester' };

// GET /api/ledger/bet-alert-placed → { ok, mine:[...], also:{ <watched user>:[...] } }
// `also` is only filled for a user listed in BET_PLACED_WATCH, and only with their pair.
// GET /api/ledger/bet-alert-bfex-book?legs=marketId:selectionId:handicap,... (2026-11-15) — live best
// back/lay (+ size) for Normal +EV single bets: the Lay column, the B&L button's locked profit and
// its modal's lay stake. Cached 15s per leg set; at most 120 legs. Every role (Bet Alerts route).
const BFEX_BOOK_CACHE = new Map();
// legs: [{key, marketId, selectionId, handicap}] -> { key: {status,inplay,runnerStatus,back,backSize,lay,laySize}|null }, cached 15s.
async function fetchBfexBooks(legs) {
  const ck = legs.map(l => l.key).sort().join(',');
  const hit = BFEX_BOOK_CACHE.get(ck);
  if (hit && Date.now() - hit.at < 15000) return hit.books;
  const bf = require('./netlify/functions/betfair-horses');
  const appKey = process.env.BFEX_APP_KEY;
  const session = await bf.getCachedSessionToken(appKey);
  const ids = [...new Set(legs.map(l => l.marketId))];
  const byMarket = new Map();
  for (let i = 0; i < ids.length; i += 40) {
    for (const b of (await bf.bfCall('listMarketBook', { marketIds: ids.slice(i, i + 40), priceProjection: { priceData: ['EX_BEST_OFFERS'] } }, appKey, session)) || []) byMarket.set(b.marketId, b);
  }
  const books = {};
  for (const l of legs) {
    const b = byMarket.get(l.marketId);
    const rn = b && (b.runners || []).find(x => x.selectionId === l.selectionId && Number(x.handicap || 0) === l.handicap);
    if (!b || !rn) { books[l.key] = null; continue; }
    const back = (rn.ex && rn.ex.availableToBack || [])[0], lay = (rn.ex && rn.ex.availableToLay || [])[0];
    books[l.key] = { status: b.status, inplay: !!b.inplay, runnerStatus: rn.status,
      back: back ? back.price : null, backSize: back ? back.size : null, lay: lay ? lay.price : null, laySize: lay ? lay.size : null,
      // up to 3 best levels each side (EX_BEST_OFFERS depth), for the Back & Lay tab's liquidity-within-the-price check
      layL: ((rn.ex && rn.ex.availableToLay) || []).slice(0, 3).map(x => ({ price: x.price, size: x.size })),
      backL: ((rn.ex && rn.ex.availableToBack) || []).slice(0, 3).map(x => ({ price: x.price, size: x.size })) };
  }
  BFEX_BOOK_CACHE.set(ck, { at: Date.now(), books });
  if (BFEX_BOOK_CACHE.size > 200) BFEX_BOOK_CACHE.delete(BFEX_BOOK_CACHE.keys().next().value);
  return books;
}
router.get('/bet-alert-bfex-book', async (req, res) => {
  try {
    const legs = String(req.query.legs || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 120)
      .map(s => { const [m, sel, h] = s.split(':'); return { key: s, marketId: m, selectionId: Number(sel), handicap: Number(h || 0) }; })
      .filter(l => /^1\.\d+$/.test(l.marketId) && Number.isFinite(l.selectionId));
    if (!legs.length) return res.json({ ok: true, books: {} });
    res.json({ ok: true, books: await fetchBfexBooks(legs) });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// GET /api/ledger/backlay-bets?comm=2&min=5&minLay=10 (2026-12-21, user: "Back & Lay" Bet Alerts tab)
// Every single-Betfair-leg bet any Normal +EV feed currently holds (including the thin ones the feeds flag
// legs[].blArb, which Normal +EV never shows), priced against the LIVE best lay: back at the bookie, lay the
// same selection on Betfair, profit locked as a % of the back stake after commission. Amount traded is
// ignored on purpose; only a lay of at least minLay (£10) at the best price counts. Inverse legs
// (side:'no') convert the opposing back price into a lay, as the Normal +EV Lay column does; blArb ones skip.
router.get('/backlay-bets', async (req, res) => {
  try {
    const c = Math.min(0.5, Math.max(0, (parseFloat(req.query.comm) || 2) / 100));
    const minPct = parseFloat(req.query.min); const minLock = Number.isFinite(minPct) ? minPct : 3;
    const minLayRaw = parseFloat(req.query.minLay); const minLay = Number.isFinite(minLayRaw) ? minLayRaw : 10;
    const now = Date.now();
    const rows = [];
    for (const b of require('./corner-model/normalEvLog').readFeeds({ includeBl: true })) {
      if (!b || !Array.isArray(b.legs) || b.legs.length !== 1) continue;
      const l = b.legs[0];
      if (!l || !/^1\.\d+$/.test(String(l.marketId)) || l.selectionId == null) continue;
      if (l.side === 'no' && l.blArb) continue;
      if (!(b.odds > 1)) continue;
      if (b.hideAt && Date.parse(b.hideAt) <= now) continue;
      rows.push(b);
    }
    const keyOf = l => l.marketId + ':' + l.selectionId + ':' + Number(l.handicap || 0);
    const legs = [...new Map(rows.map(b => [keyOf(b.legs[0]), { key: keyOf(b.legs[0]), marketId: String(b.legs[0].marketId), selectionId: Number(b.legs[0].selectionId), handicap: Number(b.legs[0].handicap || 0) }])).values()];
    const books = {};
    for (let i = 0; i < legs.length; i += 120) Object.assign(books, await fetchBfexBooks(legs.slice(i, i + 120)));
    const best = new Map();
    for (const b of rows) {
      const k = keyOf(b.legs[0]);
      const bk = books[k];
      if (!bk || bk.inplay || bk.status !== 'OPEN' || bk.runnerStatus !== 'ACTIVE') continue;
      // Ladder of lay levels (best first). Inverse legs (side:'no') turn each back level into a lay level.
      let levels;
      if (b.legs[0].side === 'no') {
        const bl = (bk.backL && bk.backL.length) ? bk.backL : (bk.back ? [{ price: bk.back, size: bk.backSize }] : []);
        levels = bl.filter(x => x.price > 1.01 && x.size > 0).map(x => ({ lay: +(x.price / (x.price - 1)).toFixed(3), size: x.size * (x.price - 1) }));
      } else {
        const ll = (bk.layL && bk.layL.length) ? bk.layL : (bk.lay ? [{ price: bk.lay, size: bk.laySize }] : []);
        levels = ll.filter(x => x.price > 1 && x.size > 0).map(x => ({ lay: x.price, size: x.size }));
      }
      const odds = Number(b.odds);
      const lockAt = lay => (100 * odds / (lay - c)) * (1 - c) - 100;
      levels.forEach(lv => { lv.lock = lockAt(lv.lay); });
      // 2026-12-21 (user): stays posted while the TOTAL liquidity at lay prices still locking minLock% is at least minLay,
      // not just the single best level (an £8 level at 1.98 with more just above used to drop the row).
      const qual = levels.filter(lv => lv.lock >= minLock);
      if (!qual.length || levels[0].lock < minLock) continue;
      const qualLiquidity = qual.reduce((t, lv) => t + lv.size, 0);
      if (!(qualLiquidity >= minLay)) continue;
      const lay = levels[0].lay, size = levels[0].size, profit100 = levels[0].lock;
      const layStake100 = 100 * odds / (lay - c);
      const maxStake = qual.reduce((t, lv) => t + lv.size * (lv.lay - c) / odds, 0);   // back stake the qualifying lays can fully hedge
      const nx = levels[1] ? { lay: levels[1].lay, size: Math.round(levels[1].size * 100) / 100, lock: Math.round(levels[1].lock * 100) / 100, ok: levels[1].lock >= minLock } : null;
      const row = Object.assign({}, b, { blLay: lay, blLaySize: Math.round(size * 100) / 100, blLockPct: Math.round(profit100 * 100) / 100,
        blNext: nx, blLevels: levels.slice(0, 3).map(lv => ({ lay: lv.lay, size: Math.round(lv.size * 100) / 100, lock: Math.round(lv.lock * 100) / 100, ok: lv.lock >= minLock })), blQualLiquidity: Math.round(qualLiquidity * 100) / 100,
        blLayStake100: Math.round(layStake100 * 100) / 100, blMaxStake: Math.round(maxStake * 100) / 100,
        blAlsoNormal: !(b.legs[0].blArb), blKey: k });
      const id = [b.match, b.mkt, b.sel].map(x => String(x || '').toLowerCase()).join('|') + '|' + k;
      const cur = best.get(id);
      if (!cur || row.blLockPct > cur.blLockPct) best.set(id, row);
    }
    const out = [...best.values()].sort((a, b) => b.blLockPct - a.blLockPct);
    res.json({ ok: true, comm: c, minLock, minLay, rows: out, books, updated: new Date().toISOString() });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

router.get('/bet-alert-placed', (req, res) => {
  try {
    if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
    const also = {};
    const watched = BET_PLACED_WATCH[req.username];
    if (watched) also[watched] = placedRows(watched);
    res.json({ ok: true, mine: placedRows(req.username), watching: watched || null, also });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bet-alert-placed — body: { placed, edge, match, market, selection, bookie, odds, ev }
// placed:true upserts the current user's tick (re-ticking refreshes odds/bookie/time), false removes it.
router.post('/bet-alert-placed', (req, res) => {
  try {
    if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
    const b = req.body || {};
    if (!b.match && !b.selection) return res.status(400).json({ ok: false, error: 'match or selection required' });
    const key = betAlertKey(b);
    if (b.placed === false) {
      db.prepare(`DELETE FROM bet_alert_placed WHERE username = ? AND bet_key = ?`).run(req.username, key);
    } else {
      const odds = parseFloat(b.odds);
      const ev = parseFloat(b.ev);
      db.prepare(
        `INSERT INTO bet_alert_placed (username, bet_key, edge, match, market, selection, bookie, odds, ev)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(username, bet_key) DO UPDATE SET edge = excluded.edge, match = excluded.match,
           market = excluded.market, selection = excluded.selection, bookie = excluded.bookie,
           odds = excluded.odds, ev = excluded.ev, placed_at = datetime('now')`
      ).run(req.username, key, b.edge || null, b.match || '', b.market || '', b.selection || '',
            b.bookie || null, isFinite(odds) ? odds : null, isFinite(ev) ? ev : null);
    }
    res.json({ ok: true, key });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ---- removed bets (per user) — Grosvenor Lineups Confirmed "Remove" (2026-10-12) ----
// Hides a bet for this user only, never globally. Same 3-day lookback as placed ticks (the key
// has no date); the frontend also drops rows whose kickoff has passed from the Removed list.
// GET /api/ledger/bet-alert-removed?edge=grosvenor → { ok, removed:[...] }
router.get('/bet-alert-removed', (req, res) => {
  try {
    if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
    const edge = String(req.query.edge || '');
    const rows = db.prepare(
      `SELECT bet_key, edge, match, market, selection, bookie, odds, kickoff_d, kickoff_t, removed_at
         FROM bet_alert_removed WHERE username = ? AND (? = '' OR edge = ?) AND removed_at >= datetime('now', ?)
        ORDER BY kickoff_d, kickoff_t, match`
    ).all(req.username, edge, edge, BET_PLACED_LOOKBACK);
    res.json({ ok: true, removed: rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bet-alert-removed — body: { removed, edge, match, market, selection, bookie, odds, d, t }
// removed:true hides it for the current user, false restores it.
router.post('/bet-alert-removed', (req, res) => {
  try {
    if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
    const b = req.body || {};
    if (!b.match && !b.selection) return res.status(400).json({ ok: false, error: 'match or selection required' });
    // Grosvenor keeps the bare key (its existing rows); any other tab's key carries the tab, so
    // removing a bet on Outliers doesn't also hide the same player/market on Grosvenor.
    const key = (!b.edge || b.edge === 'grosvenor') ? betAlertKey(b) : `${b.edge} | ${betAlertKey(b)}`;
    if (b.removed === false) {
      db.prepare(`DELETE FROM bet_alert_removed WHERE username = ? AND bet_key = ?`).run(req.username, key);
    } else {
      const odds = parseFloat(b.odds);
      db.prepare(
        `INSERT INTO bet_alert_removed (username, bet_key, edge, match, market, selection, bookie, odds, kickoff_d, kickoff_t)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(username, bet_key) DO UPDATE SET edge = excluded.edge, bookie = excluded.bookie, odds = excluded.odds,
           kickoff_d = excluded.kickoff_d, kickoff_t = excluded.kickoff_t, removed_at = datetime('now')`
      ).run(req.username, key, b.edge || null, b.match || '', b.market || '', b.selection || '',
            b.bookie || null, isFinite(odds) ? odds : null, b.d || null, b.t || null);
    }
    res.json({ ok: true, key });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ---- sound alert toggles (per user, per tab) ----
// GET /api/ledger/bet-alert-sound → { ok, prefs: { edgeKey: bool } } (missing key = on)
router.get('/bet-alert-sound', (req, res) => {
  if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
  const row = db.prepare(`SELECT prefs FROM user_bet_alert_sound WHERE username = ?`).get(req.username);
  let prefs = {};
  if (row) { try { prefs = JSON.parse(row.prefs) || {}; } catch (e) { prefs = {}; } }
  res.json({ ok: true, prefs });
});
// POST /api/ledger/bet-alert-sound  body: { prefs: {...} }
router.post('/bet-alert-sound', (req, res) => {
  if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
  const prefs = (req.body && typeof req.body.prefs === 'object' && req.body.prefs) || {};
  db.prepare(
    `INSERT INTO user_bet_alert_sound (username, prefs, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(username) DO UPDATE SET prefs = excluded.prefs, updated_at = excluded.updated_at`
  ).run(req.username, JSON.stringify(prefs), new Date().toISOString());
  res.json({ ok: true });
});

/// ---- Discord bet alerts (per user, 2026-10-27) — sending lives in discord-alerts-poller.js ----
// The webhook URL is write-only from the browser: GET only ever returns a masked copy.
// Each user can save two webhooks (slot 1 / slot 2, 2026-10-30), each with its own tabs and
// 'Confirmed lineups only' switch. Every endpoint takes an optional slot (body or ?slot=),
// default 1, so the single-webhook setup behaves exactly as before.
const discordAlerts = require('./discord-alerts-poller');
const DISCORD_SLOTS = [1, 2];
function discordSlot(req) {
  const v = Number((req.body && req.body.slot) || (req.query && req.query.slot) || 1);
  return DISCORD_SLOTS.includes(v) ? v : null;
}
function discordHookRow(username, slot) {
  return db.prepare(`SELECT url, status, last_error, last_sent_at, updated_at, confirmed_only FROM discord_hooks WHERE username = ? AND slot = ?`).get(username, slot);
}
function discordHookJson(r, slot) {
  if (!r) return { slot, configured: false };
  return { slot, configured: true, masked: discordAlerts.maskWebhook(r.url), status: r.status,
           lastError: r.last_error || null, lastSentAt: r.last_sent_at || null, confirmedOnly: !!r.confirmed_only };
}
function discordTabPrefs(username, slot) {
  const row = db.prepare(`SELECT prefs FROM discord_hook_tabs WHERE username = ? AND slot = ?`).get(username, slot);
  try { return (row && JSON.parse(row.prefs)) || {}; } catch (e) { return {}; }
}
const DISCORD_BAD_URL = 'That isn\'t a Discord webhook URL — it should start https://discord.com/api/webhooks/';
// GET /api/ledger/discord-webhook → { ok, ...slot 1 (configured, masked, status, lastError, lastSentAt,
// confirmedOnly), hooks: [slot 1, slot 2] }
router.get('/discord-webhook', (req, res) => {
  if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
  const hooks = DISCORD_SLOTS.map(s => discordHookJson(discordHookRow(req.username, s), s));
  res.json(Object.assign({ ok: true }, hooks[0], { hooks }));
});
// POST /api/ledger/discord-webhook  body: { url, slot? } — saves (and re-arms a dead one); url '' removes it.
// A fresh save re-seeds that webhook's tabs silently, so it doesn't dump what's already listed.
router.post('/discord-webhook', (req, res) => {
  if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
  const slot = discordSlot(req);
  if (!slot) return res.status(400).json({ ok: false, error: 'bad slot' });
  const url = String((req.body && req.body.url) || '').trim();
  if (!url) {
    db.prepare(`DELETE FROM discord_hooks WHERE username = ? AND slot = ?`).run(req.username, slot);
    db.prepare(`DELETE FROM discord_hook_seeded WHERE username = ? AND slot = ?`).run(req.username, slot);
    return res.json(Object.assign({ ok: true }, discordHookJson(null, slot)));
  }
  if (!discordAlerts.validWebhook(url)) return res.status(400).json({ ok: false, error: DISCORD_BAD_URL });
  db.prepare(
    `INSERT INTO discord_hooks (username, slot, url, status, last_error, updated_at) VALUES (?, ?, ?, 'ok', NULL, ?)
     ON CONFLICT(username, slot) DO UPDATE SET url = excluded.url, status = 'ok', last_error = NULL, updated_at = excluded.updated_at`
  ).run(req.username, slot, url, new Date().toISOString());
  db.prepare(`DELETE FROM discord_hook_seeded WHERE username = ? AND slot = ?`).run(req.username, slot);
  res.json(Object.assign({ ok: true }, discordHookJson(discordHookRow(req.username, slot), slot)));
});
// POST /api/ledger/discord-webhook/options  body: { confirmedOnly, slot? } — that webhook's 'Confirmed
// lineups only' switch. Flipping it either way re-seeds the webhook's tabs silently: switching it
// off would otherwise post every predicted-XI bet currently listed at once.
router.post('/discord-webhook/options', (req, res) => {
  if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
  const slot = discordSlot(req);
  if (!slot) return res.status(400).json({ ok: false, error: 'bad slot' });
  if (!discordHookRow(req.username, slot)) return res.status(400).json({ ok: false, error: 'Save a webhook first.' });
  const on = !!(req.body && req.body.confirmedOnly);
  db.prepare(`UPDATE discord_hooks SET confirmed_only = ?, updated_at = ? WHERE username = ? AND slot = ?`).run(on ? 1 : 0, new Date().toISOString(), req.username, slot);
  db.prepare(`DELETE FROM discord_hook_seeded WHERE username = ? AND slot = ?`).run(req.username, slot);
  res.json({ ok: true, slot, confirmedOnly: on });
});
// POST /api/ledger/discord-webhook/test  body: { url?, slot? } — tests the pasted URL, or that slot's saved one.
// A 401/403/404 on the saved URL marks it dead, same as the poller does.
router.post('/discord-webhook/test', async (req, res) => {
  if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
  const slot = discordSlot(req);
  if (!slot) return res.status(400).json({ ok: false, error: 'bad slot' });
  const pasted = String((req.body && req.body.url) || '').trim();
  const saved = discordHookRow(req.username, slot);
  const url = pasted || (saved && saved.url);
  if (!url) return res.status(400).json({ ok: false, error: 'Paste a webhook URL first.' });
  if (!discordAlerts.validWebhook(url)) return res.status(400).json({ ok: false, error: DISCORD_BAD_URL });
  const r = await discordAlerts.sendTest(url, req.username, slot);
  if (saved && saved.url === url) {
    if (r.ok) db.prepare(`UPDATE discord_hooks SET status = 'ok', last_error = NULL, last_sent_at = ? WHERE username = ? AND slot = ?`).run(new Date().toISOString(), req.username, slot);
    else if (discordAlerts.isDeadStatus(r.status)) db.prepare(`UPDATE discord_hooks SET status = 'dead', last_error = ? WHERE username = ? AND slot = ?`).run(r.error, req.username, slot);
  }
  if (r.ok) return res.json({ ok: true });
  const dead = discordAlerts.isDeadStatus(r.status);
  res.json({ ok: false, dead, error: dead ? `Discord says this webhook doesn't exist any more (${r.error}). Make a new one and save it.` : r.error });
});
// GET /api/ledger/bet-alert-discord → { ok, prefs: slot 1 { edgeKey: bool }, prefsBySlot: { 1: {...}, 2: {...} }, edges }
// (missing key = off)
router.get('/bet-alert-discord', (req, res) => {
  if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
  const prefsBySlot = {};
  for (const s of DISCORD_SLOTS) prefsBySlot[s] = discordTabPrefs(req.username, s);
  res.json({ ok: true, prefs: prefsBySlot[1], prefsBySlot, edges: Object.keys(discordAlerts.DISCORD_EDGES) });
});
// POST /api/ledger/bet-alert-discord  body: { prefs: {...}, slot? } — a tab switched on re-seeds silently.
router.post('/bet-alert-discord', (req, res) => {
  if (!req.username) return res.status(400).json({ ok: false, error: 'no session' });
  const slot = discordSlot(req);
  if (!slot) return res.status(400).json({ ok: false, error: 'bad slot' });
  const prefs = (req.body && typeof req.body.prefs === 'object' && req.body.prefs) || {};
  const clean = {};
  for (const k of Object.keys(discordAlerts.DISCORD_EDGES)) if (k in prefs) clean[k] = prefs[k] === true;
  db.transaction(() => {
    db.prepare(
      `INSERT INTO discord_hook_tabs (username, slot, prefs, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(username, slot) DO UPDATE SET prefs = excluded.prefs, updated_at = excluded.updated_at`
    ).run(req.username, slot, JSON.stringify(clean), new Date().toISOString());
    for (const [k, on] of Object.entries(clean)) {
      if (!on) db.prepare(`DELETE FROM discord_hook_seeded WHERE username = ? AND slot = ? AND edge = ?`).run(req.username, slot, k);
    }
  })();
  res.json({ ok: true, slot, prefs: clean });
});

// ---- OC Coverage ignores (shared, 12h) ----
const OC_COVERAGE_IGNORE_WINDOW = '-12 hours';

// GET /api/ledger/oc-coverage-ignored → { ok, keys:[normalised match], rows:[...] }
router.get('/oc-coverage-ignored', (req, res) => {
  try {
    const rows = db.prepare(
      `SELECT match_key, match, ignored_by, ignored_at FROM oc_coverage_ignored
        WHERE ignored_at >= datetime('now', ?)`
    ).all(OC_COVERAGE_IGNORE_WINDOW);
    res.json({ ok: true, keys: rows.map(r => r.match_key), rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/oc-coverage-ignored — body: { match } — (re)starts the 12h hide.
router.post('/oc-coverage-ignored', (req, res) => {
  try {
    const match = String((req.body && req.body.match) || '').trim();
    if (!match) return res.status(400).json({ ok: false, error: 'match required' });
    const key = betAlertNorm(match);
    db.prepare(
      `INSERT INTO oc_coverage_ignored (match_key, match, ignored_by) VALUES (?, ?, ?)
       ON CONFLICT(match_key) DO UPDATE SET match = excluded.match, ignored_by = excluded.ignored_by,
         ignored_at = datetime('now')`
    ).run(key, match, req.username || null);
    res.json({ ok: true, key });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/bet-alert-stats — per-edge totals for the Bet post stats panel.
router.get('/bet-alert-stats', (req, res) => {
  try {
    const day = betAlertDay();
    const since = new Date(Date.now() - 13 * 86400000).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });

    const today = new Map(db.prepare(
      `SELECT edge, COUNT(*) AS c FROM bet_alert_posts WHERE day = ? GROUP BY edge`
    ).all(day).map(r => [r.edge, r.c]));
    const allTime = new Map(db.prepare(
      `SELECT edge, COUNT(*) AS c FROM bet_alert_posts GROUP BY edge`
    ).all().map(r => [r.edge, r.c]));
    const days = new Map(db.prepare(
      `SELECT edge, COUNT(DISTINCT day) AS d FROM bet_alert_posts GROUP BY edge`
    ).all().map(r => [r.edge, r.d]));
    const seriesRows = db.prepare(
      `SELECT edge, day, COUNT(*) AS c FROM bet_alert_posts WHERE day >= ? GROUP BY edge, day ORDER BY day`
    ).all(since);
    const series = {};
    for (const r of seriesRows) (series[r.edge] = series[r.edge] || []).push({ day: r.day, count: r.c });

    const stats = {};
    for (const edge of BET_ALERT_EDGES) {
      const allTimeTotal = allTime.get(edge) || 0;
      const daysTracked = days.get(edge) || 0;
      stats[edge] = {
        todayUnique: today.get(edge) || 0,
        allTimeTotal,
        daysTracked,
        avgPerDay: daysTracked ? +(allTimeTotal / daysTracked).toFixed(2) : 0,
        last14: series[edge] || [],
      };
    }
    res.json({ ok: true, generatedAt: new Date().toISOString(), day, stats });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/bet-alert-books — { ok, books:{ <bookie>: true|false } }, explicit rows only.
router.get('/bet-alert-books', (req, res) => {
  try {
    const rows = db.prepare(`SELECT bookie, enabled FROM bet_alert_books`).all();
    const books = {};
    for (const r of rows) books[r.bookie] = !!r.enabled;
    res.json({ ok: true, books });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bet-alert-books — body: { books:{ <bookie>: bool } }. Replace-upsert.
router.post('/bet-alert-books', requireAdmin, (req, res) => {
  try {
    const books = (req.body && req.body.books) || {};
    const upsert = db.prepare(
      `INSERT INTO bet_alert_books (bookie, enabled) VALUES (?, ?)
       ON CONFLICT(bookie) DO UPDATE SET enabled = excluded.enabled, updated_at = datetime('now')`
    );
    const tx = db.transaction(() => {
      for (const [bookie, enabled] of Object.entries(books)) {
        if (!bookie || !bookie.trim()) continue;
        upsert.run(bookie.trim(), enabled ? 1 : 0);
      }
    });
    tx();
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== BET365 SOT-METHOD ODDS (Today's Matches paste) ==================
// Oddschecker has the header/OTB *goal* markets but not the SoT-method ones (headed shots on
// target, shots on target outside the box). Staff paste Bet365 screenshots per match from the
// Today's Matches list; Claude vision parses player + decimal odds; stored per match+market.
// Read by the frontend's "365" tick + the box-side ones_to_watch_scan.py / boost-calc feed.

const B365_SOT_MARKETS = ['OTB_SOT', 'HEADER_SOT'];

// GET /api/ledger/bet365-sot-odds?matchId=123
//   -> { ok, byMarket:{ OTB_SOT:[{player,odds}], HEADER_SOT:[...] }, filled:{ OTB_SOT:bool, HEADER_SOT:bool }, updatedAt }
router.get('/bet365-sot-odds', (req, res) => {
  try {
    const matchId = String(req.query.matchId || '').trim();
    if (!matchId) return res.status(400).json({ ok: false, error: 'matchId required' });
    const rows = db.prepare(
      `SELECT market, player, odds, updated_at, checked_at, bk_updated_at FROM bet365_sot_odds WHERE match_id = ? ORDER BY market, player`
    ).all(matchId);
    const byMarket = { OTB_SOT: [], HEADER_SOT: [] };
    let updatedAt = null;
    for (const r of rows) {
      // checkedAt = last confirmation of this price (falls back to updated_at for rows written
      // before the column existed); bkUpdatedAt = Bet365's own market timestamp via odds-api.
      (byMarket[r.market] = byMarket[r.market] || []).push({
        player: r.player, odds: r.odds,
        checkedAt: r.checked_at || r.updated_at, bkUpdatedAt: r.bk_updated_at || null,
      });
      if (!updatedAt || r.updated_at > updatedAt) updatedAt = r.updated_at;
    }
    res.json({
      ok: true,
      byMarket,
      filled: { OTB_SOT: byMarket.OTB_SOT.length > 0, HEADER_SOT: byMarket.HEADER_SOT.length > 0 },
      updatedAt,
    });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/bet365-sot-status  -> { ok, matches:{ <matchId>: { OTB_SOT:bool, HEADER_SOT:bool } } }
// One call to render every match row's "365" tick without N per-match fetches.
router.get('/bet365-sot-status', (req, res) => {
  try {
    const rows = db.prepare(
      `SELECT match_id, market, COUNT(*) AS n FROM bet365_sot_odds GROUP BY match_id, market`
    ).all();
    const matches = {};
    for (const r of rows) {
      const m = matches[r.match_id] || (matches[r.match_id] = { OTB_SOT: false, HEADER_SOT: false });
      if (r.n > 0 && (r.market in m)) m[r.market] = true;
    }
    res.json({ ok: true, matches });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bet365-sot-odds  body: { matchId, market, players:[{player, odds}] }
// Replace-upsert for that match+market: every existing row for (matchId, market) is cleared
// and the supplied players inserted. An empty players array clears the market. No server-side
// role check — index.html's b365SotCanEdit() (staff/admin/calculator) is the only gate.
router.post('/bet365-sot-odds', (req, res) => {
  try {
    const { matchId, market } = req.body || {};
    const mid = String(matchId || '').trim();
    if (!mid) return res.status(400).json({ ok: false, error: 'matchId required' });
    if (!B365_SOT_MARKETS.includes(market)) return res.status(400).json({ ok: false, error: 'market must be OTB_SOT or HEADER_SOT' });
    const players = Array.isArray(req.body && req.body.players) ? req.body.players : [];
    const clean = [];
    for (const p of players) {
      const player = String((p && p.player) || '').trim();
      const odds = Number(p && p.odds);
      if (!player || !isFinite(odds) || odds <= 1) continue;
      clean.push({ player, odds: +odds.toFixed(3) });
    }
    const now = new Date().toISOString();
    const by = req.username || null;
    const tx = db.transaction(() => {
      db.prepare(`DELETE FROM bet365_sot_odds WHERE match_id = ? AND market = ?`).run(mid, market);
      const ins = db.prepare(
        `INSERT INTO bet365_sot_odds (match_id, market, player, odds, updated_at, updated_by, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(match_id, market, player) DO UPDATE SET odds = excluded.odds, updated_at = excluded.updated_at, updated_by = excluded.updated_by, checked_at = excluded.checked_at`
      );
      for (const p of clean) ins.run(mid, market, p.player, p.odds, now, by, now);
    });
    tx();
    res.json({ ok: true, saved: clean.length });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/parse-bet365-sot  { image: "<base64>", mediaType: "image/png" }
// Reads one Bet365 screenshot of a "Player Shots on Target Outside the Box" or "Player Headed
// Shots on Target" market and returns { players:[{player, odds}], marketHint, warnings }.
// Not admin-only (staff paste these). Clone of /parse-viper's model call shape.
const B365_SOT_MODEL = process.env.BETSLIP_MODEL || 'claude-opus-5-5';
const B365_SOT_PROMPT = `You are reading ONE screenshot of a Bet365 football player market. It is either
"Player Shots on Target Outside the Box" (shots on target from outside the penalty area) or
"Player Headed Shots on Target" (headed shots on target). Each row is a player name and a
price for 1 or more (sometimes shown as "1+", "Over 0.5", or just a single price column).

Respond with ONLY a JSON object, no prose, no markdown fences, with exactly this shape:
{
  "marketHint": "OTB_SOT" | "HEADER_SOT" | null,   // which market the header text implies; null if unclear
  "players": [
    { "player": <player name in natural "Firstname Surname" order>, "odds": <decimal odds as a number, e.g. 3.75; convert fractional a/b -> a/b + 1> }
  ],
  "confidenceNotes": <brief note of anything unreadable/ambiguous> or null
}

Rules:
- One entry per player row. If a row shows several columns (1+, 2+, 3+), take the "1+" / "Over 0.5" price only.
- Read only what is visible. Never guess a player name or a number.
- Odds as plain decimal numbers: "7/2" -> 4.5, "3.75" -> 3.75, "EVS" -> 2.0.
- Skip header rows, "Cash Out", bet-slip and totals lines — players only.`;

router.post('/parse-bet365-sot', async (req, res) => {
  const t0 = Date.now();
  try {
    const client = getAnthropic();
    if (!client) return res.json({ ok: false, error: 'Screenshot parsing is not configured on the server yet.' });
    const { image, mediaType } = req.body || {};
    if (!image || typeof image !== 'string') return res.status(400).json({ ok: false, error: 'image (base64) required' });
    const data = image.replace(/^data:[^,]+,/, '');
    const media = /jpe?g/i.test(mediaType || '') ? 'image/jpeg'
      : /webp/i.test(mediaType || '') ? 'image/webp' : 'image/png';

    let parsed;
    try {
      const msg = await client.messages.create({
        model: B365_SOT_MODEL,
        max_tokens: 2048,
        output_config: { effort: 'low' },
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: media, data } },
            { type: 'text', text: B365_SOT_PROMPT },
          ],
        }],
      });
      const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
      try { parsed = JSON.parse(text); }
      catch (e) { const m = text.match(/\{[\s\S]*\}/); parsed = JSON.parse(m ? m[0] : '{}'); }
    } catch (e) {
      console.error('[parse-bet365-sot] model call failed:', e && e.message);
      return res.json({ ok: false, error: 'Could not read the screenshot — try a clearer crop.' });
    }

    const rawPlayers = Array.isArray(parsed.players) ? parsed.players : [];
    const players = rawPlayers.map(p => {
      let odds = viperNum(p && p.odds);
      if (odds == null && p && p.oddsFractional) odds = fractionalToDecimal(p.oddsFractional);
      return { player: (p && p.player) ? String(p.player).trim() : null, odds };
    }).filter(p => p.player);

    const warnings = [];
    if (!players.length) warnings.push('No player rows read from that screenshot.');
    if (players.some(p => p.odds == null)) warnings.push('An odds value was not read — check each row.');
    if (parsed.confidenceNotes) warnings.push(String(parsed.confidenceNotes));

    const marketHint = ['OTB_SOT', 'HEADER_SOT'].includes(parsed.marketHint) ? parsed.marketHint : null;
    console.log('[parse-bet365-sot] done in', ((Date.now() - t0) / 1000).toFixed(1) + 's —', players.length, 'player(s), hint=' + marketHint);
    res.json({ ok: true, players, marketHint, warnings });
  } catch (err) {
    console.error('[parse-bet365-sot]', err && err.message);
    res.json({ ok: false, error: 'Screenshot read failed: ' + (err && err.message || 'unknown error') });
  }
});

// ================== ONES TO WATCH (pre-lineup early-value sweep) ==================
// Rows produced by oc-scraper/scripts/ones_to_watch_scan.py and POSTed to /ones-to-watch/
// ingest. The Bet Alerts "Ones to Watch" tab reads /ones-to-watch, ticks via /:id/tick, and
// removes via DELETE /:id. Shared/global (like bet_alert_books).

const OTW_TRIGGER_DIR = path.join(__dirname, 'oc-scraper', 'data', 'otw_triggers');

// Kicked-off matches leave Ones to Watch (2026-10-11): the scanner only clears a match when a
// scan catches its confirmed XI before kickoff, and a slow pipeline cycle (10:12→12:26 UTC on
// 10-10) missed that window, stranding 12 of the day's matches on the tab overnight. Same hard
// delete as the confirmed-lineup clear; 'removed' rows stay for the Removed Bets recovery list.
// kickoff/kickoff_date are Europe/London 'HH:MM' / 'YYYY-MM-DD' (ones_to_watch_scan.py).
function pruneKickedOffOtw() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map(x => [x.type, x.value]));
  const londonNow = `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  db.prepare(
    `DELETE FROM ones_to_watch
      WHERE state != 'removed' AND kickoff_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
        AND kickoff GLOB '[0-9][0-9]:[0-9][0-9]' AND kickoff_date || ' ' || kickoff <= ?`
  ).run(londonNow);
}

// GET /api/ledger/ones-to-watch -> { ok, rows:[...] }  (all non-removed rows, highest EV first; ticked pinned on top)
router.get('/ones-to-watch', (req, res) => {
  try {
    pruneKickedOffOtw();
    const rows = db.prepare(
      `SELECT id, match_id AS matchId, match, kickoff, kickoff_date AS kickoffDate, market, selection, fair, base_fair AS baseFair, conf, bookie, odds, ev, source, bfex_lpm AS bfexLpm, bfex_matched AS bfexMatched, bfex_fair AS bfexFair, oc_bb_blend_fair AS ocBbBlendFair, oc_safety_margin_fair AS ocSafetyMarginFair, base_bfex_fair AS baseBfexFair, base_oc_bb_blend_fair AS baseOcBbBlendFair, base_oc_safety_margin_fair AS baseOcSafetyMarginFair, state, checked_at AS checkedAt, hist_p AS histP, sel_id AS selId, form, form_note AS formNote
         FROM ones_to_watch
        WHERE state != 'removed'
        ORDER BY (state = 'ticked') DESC, ev DESC`
    ).all();
    for (const r of rows) { try { r.histP = r.histP ? JSON.parse(r.histP) : null; } catch (_) { r.histP = null; } }
    res.json({ ok: true, rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/ones-to-watch/removed -> { ok, rows:[...] }  (2026-09-14 — the X button used
// to hard-delete; a real bet got accidentally clicked off and had to be manually reconstructed
// from a stray test-response capture since nothing else remembered it. Most recently removed
// first, so a mistaken click is easy to find and undo via /:id/restore below.)
router.get('/ones-to-watch/removed', (req, res) => {
  try {
    const rows = db.prepare(
      `SELECT id, match_id AS matchId, match, kickoff, kickoff_date AS kickoffDate, market, selection, fair, base_fair AS baseFair, conf, bookie, odds, ev, source, bfex_lpm AS bfexLpm, bfex_matched AS bfexMatched, bfex_fair AS bfexFair, oc_bb_blend_fair AS ocBbBlendFair, oc_safety_margin_fair AS ocSafetyMarginFair, base_bfex_fair AS baseBfexFair, base_oc_bb_blend_fair AS baseOcBbBlendFair, base_oc_safety_margin_fair AS baseOcSafetyMarginFair, state, updated_at AS removedAt
         FROM ones_to_watch
        WHERE state = 'removed'
        ORDER BY updated_at DESC`
    ).all();
    res.json({ ok: true, rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/ones-to-watch/touch  body: { matchId, rows:[{market, selection, checkedAt}] }
// ones_to_watch_scan.py, hash-unchanged match (2026-11-02): its OC best prices + Bet365 prices are
// re-confirmed, so move those pending rows' Checked time forward (never backwards). Price untouched.
router.post('/ones-to-watch/touch', (req, res) => {
  try {
    const b = req.body || {};
    const mid = String(b.matchId || '').trim();
    if (!mid) return res.status(400).json({ ok: false, error: 'matchId required' });
    const upd = db.prepare(
      `UPDATE ones_to_watch SET checked_at = @t
        WHERE match_id = @mid AND market = @market AND selection = @selection AND state = 'pending'
          AND (checked_at IS NULL OR checked_at < @t)`
    );
    let n = 0;
    db.transaction(() => {
      for (const r of (Array.isArray(b.rows) ? b.rows : [])) {
        if (!r || !r.market || !r.selection || typeof r.checkedAt !== 'string') continue;
        n += upd.run({ mid, market: String(r.market), selection: String(r.selection), t: r.checkedAt }).changes;
      }
    })();
    res.json({ ok: true, touched: n });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/ones-to-watch/ingest
//   body: { matchId, match?, kickoff?, confirmed?:bool, rows:[{market,selection,fair,baseFair,conf,bookie,odds,ev,source,bfexLpm,bfexMatched}] }
// - confirmed:true  -> delete every row for that match (Calculated +EV takes over).
// - otherwise       -> refresh this match's 'pending' rows from `rows`; leave 'ticked' rows untouched.
router.post('/ones-to-watch/ingest', (req, res) => {
  try {
    const b = req.body || {};
    const mid = String(b.matchId || '').trim();
    if (!mid) return res.status(400).json({ ok: false, error: 'matchId required' });

    if (b.confirmed) {
      const info = db.prepare(`DELETE FROM ones_to_watch WHERE match_id = ?`).run(mid);
      return res.json({ ok: true, cleared: info.changes });
    }

    const incoming = Array.isArray(b.rows) ? b.rows : [];
    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      db.prepare(`DELETE FROM ones_to_watch WHERE match_id = ? AND state = 'pending'`).run(mid);
      const ins = db.prepare(
        `INSERT INTO ones_to_watch (match_id, match, kickoff, kickoff_date, market, selection, fair, base_fair, conf, bookie, odds, ev, source, bfex_lpm, bfex_matched, bfex_fair, oc_bb_blend_fair, oc_safety_margin_fair, base_bfex_fair, base_oc_bb_blend_fair, base_oc_safety_margin_fair, checked_at, hist_p, sel_id, form, form_note, state, created_at, updated_at)
         VALUES (@match_id, @match, @kickoff, @kickoff_date, @market, @selection, @fair, @base_fair, @conf, @bookie, @odds, @ev, @source, @bfex_lpm, @bfex_matched, @bfex_fair, @oc_bb_blend_fair, @oc_safety_margin_fair, @base_bfex_fair, @base_oc_bb_blend_fair, @base_oc_safety_margin_fair, @checked_at, @hist_p, @sel_id, @form, @form_note, 'pending', @now, @now)
         ON CONFLICT(match_id, market, selection) DO NOTHING`   // a ticked row already holds this key — keep it
      );
      for (const r of incoming) {
        if (!r || !r.market || !r.selection) continue;
        ins.run({
          match_id: mid,
          match: b.match || r.match || null,
          kickoff: b.kickoff || r.kickoff || r.t || null,
          kickoff_date: b.kickoffDate || r.kickoffDate || null,
          market: String(r.market),
          selection: String(r.selection),
          fair: r.fair != null ? Number(r.fair) : null,
          base_fair: r.baseFair != null ? Number(r.baseFair) : null,
          conf: r.conf || null,
          bookie: r.bookie || r.bk || null,
          odds: r.odds != null ? Number(r.odds) : null,
          ev: r.ev != null ? Number(r.ev) : null,
          source: r.source || null,
          bfex_lpm: r.bfexLpm != null ? Number(r.bfexLpm) : null,
          bfex_matched: r.bfexMatched != null ? Number(r.bfexMatched) : null,
          bfex_fair: r.bfexFair != null ? Number(r.bfexFair) : null,
          oc_bb_blend_fair: r.ocBbBlendFair != null ? Number(r.ocBbBlendFair) : null,
          oc_safety_margin_fair: r.ocSafetyMarginFair != null ? Number(r.ocSafetyMarginFair) : null,
          base_bfex_fair: r.baseBfexFair != null ? Number(r.baseBfexFair) : null,
          base_oc_bb_blend_fair: r.baseOcBbBlendFair != null ? Number(r.baseOcBbBlendFair) : null,
          base_oc_safety_margin_fair: r.baseOcSafetyMarginFair != null ? Number(r.baseOcSafetyMarginFair) : null,
          checked_at: typeof r.checkedAt === 'string' ? r.checkedAt : null,
          hist_p: Array.isArray(r.histP) ? JSON.stringify(r.histP) : null,
          sel_id: r.selId != null ? String(r.selId) : null,
          form: r.form ? 1 : 0,
          form_note: typeof r.formNote === 'string' ? r.formNote : null,
          now,
        });
      }
    });
    tx();
    const n = db.prepare(`SELECT COUNT(*) AS c FROM ones_to_watch WHERE match_id = ?`).get(mid).c;
    res.json({ ok: true, rows: n });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/ones-to-watch/:id/tick  -> mark a pending row valid (turns green, persists across re-scans)
router.post('/ones-to-watch/:id/tick', (req, res) => {
  try {
    const info = db.prepare(
      `UPDATE ones_to_watch SET state = 'ticked', updated_at = ? WHERE id = ?`
    ).run(new Date().toISOString(), req.params.id);
    if (!info.changes) return res.status(404).json({ ok: false, error: 'not found' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// DELETE /api/ledger/ones-to-watch/:id  -> the X. Soft delete (2026-09-14 — was a hard
// DELETE; a genuine bet got clicked off by mistake with no way to get it back short of
// reconstructing it by hand from whatever happened to still be lying around). Just moves the
// row to state='removed', which GET /ones-to-watch now filters out — the "Removed Bets"
// list (GET /ones-to-watch/removed) and /:id/restore below are the recovery path. A rescan's
// own DELETE...WHERE state='pending' (see /ones-to-watch/ingest) never touches a removed row,
// and its ON CONFLICT(match_id,market,selection) DO NOTHING means a removed edge also won't
// silently reappear on its own while still removed — same "stays gone until someone actively
// restores it" behaviour the ticked state already has, just for the opposite intent.
router.delete('/ones-to-watch/:id', (req, res) => {
  try {
    const info = db.prepare(
      `UPDATE ones_to_watch SET state = 'removed', updated_at = ? WHERE id = ?`
    ).run(new Date().toISOString(), req.params.id);
    if (!info.changes) return res.status(404).json({ ok: false, error: 'not found' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/ones-to-watch/:id/restore  -> undo a removal, back to 'pending'
router.post('/ones-to-watch/:id/restore', (req, res) => {
  try {
    const info = db.prepare(
      `UPDATE ones_to_watch SET state = 'pending', updated_at = ? WHERE id = ? AND state = 'removed'`
    ).run(new Date().toISOString(), req.params.id);
    if (!info.changes) return res.status(404).json({ ok: false, error: 'not found (or not currently removed)' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/ones-to-watch/rescan  body: { matchId }
// Drops a trigger file the box scan picks up next cycle to force a re-scan of that match
// (e.g. right after its Bet365 SoT odds were filled). Fire-and-forget.
router.post('/ones-to-watch/rescan', (req, res) => {
  try {
    const mid = String((req.body && req.body.matchId) || '').trim();
    if (!mid || !/^[A-Za-z0-9_-]{1,40}$/.test(mid)) return res.status(400).json({ ok: false, error: 'valid matchId required' });
    try {
      fs.mkdirSync(OTW_TRIGGER_DIR, { recursive: true });
      fs.writeFileSync(path.join(OTW_TRIGGER_DIR, mid), new Date().toISOString());
    } catch (e) {
      return res.json({ ok: false, error: 'could not queue rescan: ' + e.message });
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== BOYLESPORTS PLAYER PROPS (raw scraped odds) ==================
// Fed by a Tampermonkey userscript run from the user's own real Chrome — server-side fetching
// of boylesports.com is blocked by a Cloudflare Turnstile challenge (confirmed via curl,
// curl_cffi Chrome-impersonation, and three separate Playwright attempts, 2026-09-13 — see
// [[boylesports-scraping]] memory). The userscript loops over today's matches on its own,
// extracts every player-prop market already present in the DOM (no per-player interaction
// needed — confirmed live that BoyleSports pre-renders every player/sub-market combination,
// zero extra network calls to switch between them), and POSTs a snapshot per match here. No
// fair-odds calc consumes this yet — purely a raw-odds store for whenever that gets built.

// GET /api/ledger/boylesports-props?matchSlug=coventry-v-brighton (matchSlug optional — omit
// for every match currently stored)
router.get('/boylesports-props', (req, res) => {
  try {
    const slug = (req.query.matchSlug || '').trim();
    const rows = slug
      ? db.prepare(`SELECT * FROM boylesports_player_props WHERE match_slug = ? ORDER BY market, selection, line`).all(slug)
      : db.prepare(`SELECT * FROM boylesports_player_props ORDER BY match_slug, market, selection, line`).all();
    res.json({ ok: true, rows });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/boylesports-props/ingest
//   body: { matchSlug, match?, kickoff?, rows: [{market, selection, line, oddsFrac, odds}, ...] }
// Upserts every row (a re-scrape just refreshes the odds/scraped_at on the same
// match_slug+market+selection+line key) — this is a live snapshot, not an append-only log.
router.post('/boylesports-props/ingest', (req, res) => {
  try {
    const b = req.body || {};
    const matchSlug = String(b.matchSlug || '').trim();
    if (!matchSlug) return res.status(400).json({ ok: false, error: 'matchSlug required' });

    const incoming = Array.isArray(b.rows) ? b.rows : [];
    const now = new Date().toISOString();
    const ins = db.prepare(`
      INSERT INTO boylesports_player_props (match_slug, match, kickoff, market, selection, line, odds_frac, odds, scraped_at)
      VALUES (@match_slug, @match, @kickoff, @market, @selection, @line, @odds_frac, @odds, @now)
      ON CONFLICT(match_slug, market, selection, line) DO UPDATE SET
        match = excluded.match, kickoff = excluded.kickoff,
        odds_frac = excluded.odds_frac, odds = excluded.odds, scraped_at = excluded.scraped_at
    `);
    let upserted = 0;
    const tx = db.transaction(() => {
      for (const r of incoming) {
        if (!r || !r.market || !r.selection) continue;
        ins.run({
          match_slug: matchSlug,
          match: b.match || null,
          kickoff: b.kickoff || null,
          market: String(r.market),
          selection: String(r.selection),
          line: r.line != null ? Number(r.line) : null,
          odds_frac: r.oddsFrac || null,
          odds: r.odds != null ? Number(r.odds) : null,
          now,
        });
        upserted++;
      }
    });
    tx();
    res.json({ ok: true, upserted });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== PRICEDUP BOOSTS (raw scraped odds) ==================
// Fed by its own Tampermonkey userscript, same reason as BoyleSports above — PricedUp's
// Price Boosts page renders entirely client-side behind a real session token their own
// frontend bootstraps on page load (not a plain public API key — confirmed live 2026-09-14,
// see [[pricedup-boosts-scraping]] memory), so a browser tab is the only practical way to
// read it. One page covers both sports (Horse Racing + Football), unlike BoyleSports' one
// scrape per match — the userscript reloads that single page on a timer (default 30 min,
// see the script itself) rather than looping continuously. No fair-odds calc consumes this
// yet — purely a raw-odds store for whenever that gets built.

// Guards every xxx-boosts GET below against a Tampermonkey tab that's silently stopped
// scraping (closed, laptop asleep, browser crashed, etc). The 2026-09-14 ingest fix (see the
// ingest handlers' own comments) only self-heals a removed boost when a NEW scrape actually
// comes in — if scraping stops entirely, no new ingest ever arrives to trigger that delete, so
// the last snapshot just sits there forever, growing staler, and every acca/boost EV scan keeps
// treating it as live. Confirmed live 2026-09-16: starsports_boosts/dragonbet_boosts/
// planetsportbet_boosts/pricedup_boosts were respectively 4h/3h/7h/26h+ stale (all rows share
// one scraped_at per table — a full-batch replace each successful ingest, so its age IS the
// whole table's age) while several EFL Cup/Europa League legs from those stale boosts had
// already kicked off and were still being scanned/posted with nonsense EV off BFEX's now-in-play
// price. `maxAgeMin` is roughly 2x each userscript's own RELOAD_INTERVAL_MIN, so one merely-late
// reload doesn't false-trigger this, but a tab that's actually stopped does.
function freshBoostRows(table, maxAgeMin) {
  const row = db.prepare(`SELECT MAX(scraped_at) AS latest FROM ${table}`).get();
  if (!row || !row.latest) return { rows: [], stale: false, scrapedAt: null };
  const ageMin = (Date.now() - new Date(row.latest).getTime()) / 60000;
  if (ageMin > maxAgeMin) return { rows: [], stale: true, scrapedAt: row.latest, ageMin: Math.round(ageMin) };
  const rows = db.prepare(`SELECT * FROM ${table} ORDER BY sport, group_title, selection`).all();
  return { rows, stale: false, scrapedAt: row.latest, ageMin: Math.round(ageMin) };
}

// GET /api/ledger/feed-health (2026-12-07, user: warn when a userscript tab has gone to sleep)
// Age of the last successful scrape per Tampermonkey-fed bookie table. Empty scrapes are never
// posted (the scripts only POST when they found rows), so "age" is time since the last scrape
// that had rows. Feeds silent for >7 days are treated as retired and left out.
// 2026-12-07 (user: "should be like 12 hours of dead-ness, not including 12 hours during the night"):
// a feed is only stale after 12 hours of silence that fall OUTSIDE the UK night window 22:00-10:00.
const FEED_HEALTH_TABLES = [
  ['PricedUp', 'pricedup_boosts'], ['Sky Bet', 'skybet_boosts'], ['Star Sports', 'starsports_boosts'],
  ['ProperBet', 'properbet_boosts'], ['SportingBet', 'sportingbet_boosts'],
  ['DragonBet', 'dragonbet_boosts'], ['Planet Sport Bet', 'planetsportbet_boosts'],
  // 2026-12-21 (user: "alert for when the bet365 script doesn't seem to have been ran"): darts
  // session specials / 100+ checkout boosts need fresh Bet365 pages, so warn after 90 daytime minutes.
  ['Bet365 darts', 'bet365_props', "sport = 'darts'", 90],
];
const FEED_STALE_ACTIVE_MIN = 12 * 60;
const FEED_NIGHT_START_H = 22, FEED_NIGHT_END_H = 10;
const _ukHourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hour12: false });
function activeMinutesSince(fromMs, toMs) {  // minutes in [from,to] that are outside the night window (5-min steps)
  let n = 0;
  for (let t = fromMs; t < toMs; t += 5 * 60000) {
    const h = Number(_ukHourFmt.format(new Date(t))) % 24;
    if (h >= FEED_NIGHT_END_H && h < FEED_NIGHT_START_H) n += Math.min(5, (toMs - t) / 60000);
  }
  return Math.round(n);
}
router.get('/feed-health', (req, res) => {
  try {
    const feeds = [];
    const now = Date.now();
    for (const [name, table, where, staleMin] of FEED_HEALTH_TABLES) {
      let latest = null;
      try { latest = db.prepare(`SELECT MAX(scraped_at) AS m FROM ${table}${where ? ' WHERE ' + where : ''}`).get().m; } catch (_) {}
      if (!latest) continue;
      const lastMs = new Date(latest).getTime();
      const ageMin = Math.round((now - lastMs) / 60000);
      if (ageMin > 7 * 24 * 60) continue;
      const activeDeadMin = activeMinutesSince(lastMs, now);
      feeds.push({ name, lastPostAt: latest, ageMin, activeDeadMin, stale: activeDeadMin >= (staleMin || FEED_STALE_ACTIVE_MIN) });
    }
    res.json({ ok: true, feeds });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/pricedup-boosts (no filter — this is one page's worth of rows, not per-match)
router.get('/pricedup-boosts', (req, res) => {
  try {
    const { rows, stale, ageMin } = freshBoostRows('pricedup_boosts', 30); // userscript reloads every 15min
    res.json({ ok: true, rows, stale, staleMinutes: stale ? ageMin : undefined });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/pricedup-boosts/ingest
//   body: { rows: [{sport?, groupTitle, selection, oddsFrac, odds}, ...] }
// Upserts every row (a re-scrape just refreshes the odds/scraped_at on the same
// group_title+selection key), THEN deletes every existing row this run didn't touch
// (scraped_at still older than this run's timestamp) — 2026-09-14 fix: the original version
// left a removed boost's row in place forever once scraped (reasoning at the time: "PricedUp
// doesn't say a boost ended, it just stops rendering it"), but the userscript re-scrapes the
// *entire* boosts page every cycle, not incrementally — so a boost's absence from an
// otherwise-successful scrape IS the "this ended" signal, and the PricedUp horse/acca +EV
// scans (which just read whatever's currently in this table) kept flagging boosts that had
// long since been pulled from the live site as confirmed live: the AS Roma & Internazionale
// acca and all four horse doubles stayed on the Normal +EV page well after PricedUp itself
// had removed them. The stale-delete only runs when this scrape actually found rows at all
// (`incoming.length`) — an empty/failed scrape must never be allowed to wipe the table just
// because nothing came through that cycle.
router.post('/pricedup-boosts/ingest', (req, res) => {
  try {
    const b = req.body || {};
    const incoming = Array.isArray(b.rows) ? b.rows : [];
    const now = new Date().toISOString();
    const ins = db.prepare(`
      INSERT INTO pricedup_boosts (sport, group_title, selection, odds_frac, odds, scraped_at)
      VALUES (@sport, @group_title, @selection, @odds_frac, @odds, @now)
      ON CONFLICT(group_title, selection) DO UPDATE SET
        sport = excluded.sport, odds_frac = excluded.odds_frac, odds = excluded.odds, scraped_at = excluded.scraped_at
    `);
    let upserted = 0;
    let removed = 0;
    const tx = db.transaction(() => {
      for (const r of incoming) {
        if (!r || !r.groupTitle || !r.selection) continue;
        ins.run({
          sport: r.sport || null,
          group_title: String(r.groupTitle),
          selection: String(r.selection),
          odds_frac: r.oddsFrac || null,
          odds: r.odds != null ? Number(r.odds) : null,
          now,
        });
        upserted++;
      }
      if (upserted > 0) {
        removed = db.prepare(`DELETE FROM pricedup_boosts WHERE scraped_at != ?`).run(now).changes;
      }
    });
    tx();
    res.json({ ok: true, upserted, removed });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== SKY BET BOOSTS (raw scraped odds, 2026-11-18) ==================
// Fed by oc-scraper/skybet-userscript.js reading skybet.com/horse-racing/s-7 directly. Same
// upsert-then-delete-stale contract as pricedup-boosts/ingest (absence from a successful scrape
// = boost pulled); skybet_horse_ev_scan.py prefers these rows over the BB-tracker copy.
// 2026-11-18: one table, several Sky pages (Horse Racing doubles, Football accas) — freshness and the
// delete-what-this-scrape-didn't-touch step are scoped PER SPORT so one userscript can't wipe or keep-alive another's rows.
router.get('/skybet-boosts', (req, res) => {
  try {
    const sport = req.query.sport ? String(req.query.sport) : null;
    const maxAgeMin = (sport === 'Football' || sport === 'Golf') ? 20 : 12; // horse tab reloads ~3-4 min, football/golf ~5 min
    const where = sport ? 'WHERE sport = ?' : '';
    const args = sport ? [sport] : [];
    const latest = (db.prepare(`SELECT MAX(scraped_at) AS latest FROM skybet_boosts ${where}`).get(...args) || {}).latest;
    if (!latest) return res.json({ ok: true, rows: [], stale: false });
    const ageMin = (Date.now() - new Date(latest).getTime()) / 60000;
    if (ageMin > maxAgeMin) return res.json({ ok: true, rows: [], stale: true, staleMinutes: Math.round(ageMin) });
    const rows = db.prepare(`SELECT * FROM skybet_boosts ${where} ORDER BY sport, group_title, selection`).all(...args);
    res.json({ ok: true, rows, stale: false, scrapedAt: latest });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/skybet-boosts/ingest', (req, res) => {
  try {
    const incoming = Array.isArray((req.body || {}).rows) ? req.body.rows : [];
    const now = new Date().toISOString();
    const ins = db.prepare(`
      INSERT INTO skybet_boosts (sport, group_title, selection, odds_frac, odds, was_frac, scraped_at)
      VALUES (@sport, @group_title, @selection, @odds_frac, @odds, @was_frac, @now)
      ON CONFLICT(group_title, selection) DO UPDATE SET
        sport = excluded.sport, odds_frac = excluded.odds_frac, odds = excluded.odds,
        was_frac = excluded.was_frac, scraped_at = excluded.scraped_at
    `);
    let upserted = 0, removed = 0;
    const sports = new Set();
    db.transaction(() => {
      for (const r of incoming) {
        if (!r || !r.groupTitle || !r.selection) continue;
        ins.run({
          sport: r.sport || null, group_title: String(r.groupTitle), selection: String(r.selection),
          odds_frac: r.oddsFrac || null, odds: r.odds != null ? Number(r.odds) : null, was_frac: r.wasFrac || null, now,
        });
        sports.add(r.sport || null);
        upserted++;
      }
      if (upserted > 0) {
        // only retire untouched rows of the sport(s) this scrape covered
        for (const sp of sports) {
          removed += (sp === null
            ? db.prepare(`DELETE FROM skybet_boosts WHERE scraped_at != ? AND sport IS NULL`).run(now)
            : db.prepare(`DELETE FROM skybet_boosts WHERE scraped_at != ? AND sport = ?`).run(now, sp)).changes;
        }
      } else if (req.body && req.body.clear === true) {
        const sp = req.body.sport ? String(req.body.sport) : null;
        removed = (sp ? db.prepare(`DELETE FROM skybet_boosts WHERE sport = ?`).run(sp) : db.prepare(`DELETE FROM skybet_boosts`).run()).changes;
      }
    })();
    res.json({ ok: true, upserted, removed });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== STARSPORTS BOOSTS (raw scraped odds) ==================
// Fed by its own Tampermonkey userscript (oc-scraper/starsports-userscript.js) — StarSports'
// "Star Boosts" page (starsports.bet/sport-special/StarBoosts) runs the exact same underlying
// platform as PricedUp (confirmed live 2026-09-15, see the ledger-db.js table comment), so this
// is a near-verbatim port of the PRICEDUP BOOSTS block above. One page covers Football, Cricket
// and Golf together (no per-sport scrape needed). No fair-odds calc consumes this yet beyond
// the win-acca scan — purely a raw-odds store otherwise.

// GET /api/ledger/starsports-boosts (no filter — one page's worth of rows, not per-match)
router.get('/starsports-boosts', (req, res) => {
  try {
    const { rows, stale, ageMin } = freshBoostRows('starsports_boosts', 60); // userscript reloads every 30min
    res.json({ ok: true, rows, stale, staleMinutes: stale ? ageMin : undefined });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/starsports-boosts/ingest
//   body: { rows: [{sport?, groupTitle, selection, oddsFrac, odds}, ...] }
// Same upsert-then-delete-stale shape as pricedup-boosts/ingest — a re-scrape refreshes every
// row it found, and anything not touched this run (odds_frac/odds unchanged since scraped_at
// still older than `now`) gets deleted, since the userscript re-scrapes the whole page every
// cycle rather than incrementally.
router.post('/starsports-boosts/ingest', (req, res) => {
  try {
    const b = req.body || {};
    const incoming = Array.isArray(b.rows) ? b.rows : [];
    const now = new Date().toISOString();
    const ins = db.prepare(`
      INSERT INTO starsports_boosts (sport, group_title, selection, odds_frac, odds, scraped_at)
      VALUES (@sport, @group_title, @selection, @odds_frac, @odds, @now)
      ON CONFLICT(group_title, selection) DO UPDATE SET
        sport = excluded.sport, odds_frac = excluded.odds_frac, odds = excluded.odds, scraped_at = excluded.scraped_at
    `);
    let upserted = 0;
    let removed = 0;
    const tx = db.transaction(() => {
      for (const r of incoming) {
        if (!r || !r.groupTitle || !r.selection) continue;
        ins.run({
          sport: r.sport || null,
          group_title: String(r.groupTitle),
          selection: String(r.selection),
          odds_frac: r.oddsFrac || null,
          odds: r.odds != null ? Number(r.odds) : null,
          now,
        });
        upserted++;
      }
      if (upserted > 0) {
        removed = db.prepare(`DELETE FROM starsports_boosts WHERE scraped_at != ?`).run(now).changes;
      }
    });
    tx();
    res.json({ ok: true, upserted, removed });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== PROPERBET BOOSTS (raw scraped odds) ==================
// 2026-09-29 — same platform as StarSports; clone of the starsports-boosts routes above, fed by
// oc-scraper/properbet-userscript.js.
router.get('/properbet-boosts', (req, res) => {
  try {
    const { rows, stale, ageMin } = freshBoostRows('properbet_boosts', 60); // userscript reloads every 30min
    res.json({ ok: true, rows, stale, staleMinutes: stale ? ageMin : undefined });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/properbet-boosts/ingest
//   body: { rows: [{sport?, groupTitle, selection, oddsFrac, odds}, ...] }
// Same upsert-then-delete-stale shape as pricedup-boosts/ingest — a re-scrape refreshes every
// row it found, and anything not touched this run (odds_frac/odds unchanged since scraped_at
// still older than `now`) gets deleted, since the userscript re-scrapes the whole page every
// cycle rather than incrementally.
router.post('/properbet-boosts/ingest', (req, res) => {
  try {
    const b = req.body || {};
    const incoming = Array.isArray(b.rows) ? b.rows : [];
    const now = new Date().toISOString();
    const ins = db.prepare(`
      INSERT INTO properbet_boosts (sport, group_title, selection, odds_frac, odds, scraped_at)
      VALUES (@sport, @group_title, @selection, @odds_frac, @odds, @now)
      ON CONFLICT(group_title, selection) DO UPDATE SET
        sport = excluded.sport, odds_frac = excluded.odds_frac, odds = excluded.odds, scraped_at = excluded.scraped_at
    `);
    let upserted = 0;
    let removed = 0;
    const tx = db.transaction(() => {
      for (const r of incoming) {
        if (!r || !r.groupTitle || !r.selection) continue;
        ins.run({
          sport: r.sport || null,
          group_title: String(r.groupTitle),
          selection: String(r.selection),
          odds_frac: r.oddsFrac || null,
          odds: r.odds != null ? Number(r.odds) : null,
          now,
        });
        upserted++;
      }
      if (upserted > 0) {
        removed = db.prepare(`DELETE FROM properbet_boosts WHERE scraped_at != ?`).run(now).changes;
      }
    });
    tx();
    res.json({ ok: true, upserted, removed });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== SPORTINGBET BOOSTS (raw boost feed) ==================
// 2026-09-30 — SportingBet 403s the DO box's IP, so oc-scraper/sportingbet-userscript.js reads
// Entain's cds-api (isPriceBoost=true, per sport) from the user's browser and POSTs the result.
router.get('/sportingbet-boosts', (req, res) => {
  try {
    // Not freshBoostRows(): that helper sorts by group_title, which this structured table doesn't have.
    const latest = db.prepare(`SELECT MAX(scraped_at) AS latest FROM sportingbet_boosts`).get().latest;
    const ageMin = latest ? Math.round((Date.now() - new Date(latest).getTime()) / 60000) : null;
    const stale = ageMin != null && ageMin > 75; // userscript polls every 30min
    const rows = stale ? [] : db.prepare(`SELECT * FROM sportingbet_boosts ORDER BY sport, start_time, fixture, market`).all();
    res.json({ ok: true, rows, stale, staleMinutes: stale ? ageMin : undefined });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/sportingbet-boosts/ingest
//   body: { rows: [{optionId, fixtureId, sport, competition, fixture, startTime, market, selection, wasOdds, odds}, ...] }
// Same upsert-then-delete-stale shape as the other *-boosts/ingest routes; the userscript sends
// every sport's full boost list each cycle (every 30 min).
router.post('/sportingbet-boosts/ingest', (req, res) => {
  try {
    const b = req.body || {};
    const incoming = Array.isArray(b.rows) ? b.rows : [];
    const now = new Date().toISOString();
    const ins = db.prepare(`
      INSERT INTO sportingbet_boosts (option_id, fixture_id, sport, competition, fixture, start_time, market, selection, was_odds, odds, scraped_at)
      VALUES (@option_id, @fixture_id, @sport, @competition, @fixture, @start_time, @market, @selection, @was_odds, @odds, @now)
      ON CONFLICT(option_id) DO UPDATE SET
        fixture_id = excluded.fixture_id, sport = excluded.sport, competition = excluded.competition, fixture = excluded.fixture,
        start_time = excluded.start_time, market = excluded.market, selection = excluded.selection,
        was_odds = excluded.was_odds, odds = excluded.odds, scraped_at = excluded.scraped_at
    `);
    let upserted = 0;
    let removed = 0;
    const tx = db.transaction(() => {
      for (const r of incoming) {
        if (!r || r.optionId == null || !r.fixture || !r.selection) continue;
        ins.run({
          option_id: String(r.optionId),
          fixture_id: r.fixtureId != null ? String(r.fixtureId) : null,
          sport: r.sport || null,
          competition: r.competition || null,
          fixture: String(r.fixture),
          start_time: r.startTime || null,
          market: r.market || null,
          selection: String(r.selection),
          was_odds: r.wasOdds != null ? Number(r.wasOdds) : null,
          odds: r.odds != null ? Number(r.odds) : null,
          now,
        });
        upserted++;
      }
      // An empty-but-successful scrape (b.complete) means SportingBet genuinely has no boosts up
      // right now, so clear the table then too — unlike a page scrape, an empty list here isn't
      // a sign the read failed.
      if (upserted > 0 || b.complete === true) {
        removed = db.prepare(`DELETE FROM sportingbet_boosts WHERE scraped_at != ?`).run(now).changes;
      }
    });
    tx();
    res.json({ ok: true, upserted, removed });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});


// ================== NEW BOOST BOOKS (LiveScore Bet / BarOne / 888sport) ==================
// 2026-12-08 — userscript-fed (the box's IP is blocked by LiveScore's gateway, BarOne is a
// websocket widget, 888 is a Spectate SPA). One row per boost; multi-leg boosts carry `legs`.
router.get('/newbook-boosts', (req, res) => {
  try {
    const bookie = String(req.query.bookie || '').trim();
    const where = bookie ? 'WHERE bookie = ?' : '';
    const args = bookie ? [bookie] : [];
    const latest = db.prepare(`SELECT MAX(scraped_at) AS latest FROM newbook_boosts ${where}`).get(...args).latest;
    const ageMin = latest ? Math.round((Date.now() - new Date(latest).getTime()) / 60000) : null;
    const stale = ageMin != null && ageMin > 90;   // userscripts poll every 15-30 min
    const rows = stale ? [] : db.prepare(`SELECT * FROM newbook_boosts ${where} ORDER BY bookie, sport, start_time, fixture, market`).all(...args);
    for (const r of rows) { try { r.legs = r.legs ? JSON.parse(r.legs) : null; } catch (_) { r.legs = null; } }
    res.json({ ok: true, rows, stale, staleMinutes: stale ? ageMin : undefined });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/newbook-boosts/ingest
//   body: { bookie, rows: [{optionId, fixtureId, sport, competition, fixture, startTime, market, selection,
//           wasOdds, odds, legs, url}], complete? }
// Replaces that bookie's rows with this scrape (an empty scrape only clears when complete === true).
router.post('/newbook-boosts/ingest', (req, res) => {
  try {
    const b = req.body || {};
    const bookie = String(b.bookie || '').trim();
    if (!bookie) return res.status(400).json({ ok: false, error: 'bookie required' });
    const incoming = Array.isArray(b.rows) ? b.rows : [];
    const now = new Date().toISOString();
    const ins = db.prepare(`
      INSERT INTO newbook_boosts (bookie, option_id, fixture_id, sport, competition, fixture, start_time, market, selection, was_odds, odds, legs, url, scraped_at)
      VALUES (@bookie, @option_id, @fixture_id, @sport, @competition, @fixture, @start_time, @market, @selection, @was_odds, @odds, @legs, @url, @now)
      ON CONFLICT(bookie, option_id) DO UPDATE SET
        fixture_id = excluded.fixture_id, sport = excluded.sport, competition = excluded.competition, fixture = excluded.fixture,
        start_time = excluded.start_time, market = excluded.market, selection = excluded.selection, was_odds = excluded.was_odds,
        odds = excluded.odds, legs = excluded.legs, url = excluded.url, scraped_at = excluded.scraped_at
    `);
    let upserted = 0, removed = 0;
    db.transaction(() => {
      for (const r of incoming) {
        if (!r || r.optionId == null || !r.fixture || !r.selection) continue;
        ins.run({
          bookie, option_id: String(r.optionId), fixture_id: r.fixtureId != null ? String(r.fixtureId) : null,
          sport: r.sport || null, competition: r.competition || null, fixture: String(r.fixture),
          start_time: r.startTime || null, market: r.market || null, selection: String(r.selection),
          was_odds: r.wasOdds != null && Number(r.wasOdds) > 1 ? Number(r.wasOdds) : null,
          odds: r.odds != null ? Number(r.odds) : null,
          legs: Array.isArray(r.legs) ? JSON.stringify(r.legs) : null, url: r.url || null, now,
        });
        upserted++;
      }
      if (upserted > 0 || b.complete === true) {
        removed = db.prepare(`DELETE FROM newbook_boosts WHERE bookie = ? AND scraped_at != ?`).run(bookie, now).changes;
      }
    })();
    res.json({ ok: true, upserted, removed });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// Discovery capture for books whose data source isn't known yet (888sport's Spectate SPA can't be opened by the
// assistant's browser): a userscript posts what the page itself fetches + a DOM text sample, one file per bookie.
//   POST /api/ledger/newbook-boosts/debug  body: { bookie, kind, data }   GET /api/ledger/newbook-boosts/debug?bookie=
router.post('/newbook-boosts/debug', (req, res) => {
  try {
    const b = req.body || {};
    const bookie = String(b.bookie || '').replace(/[^A-Za-z0-9]/g, '');
    if (!bookie) return res.status(400).json({ ok: false, error: 'bookie required' });
    const dir = path.join(__dirname, 'oc-scraper', 'data');
    const file = path.join(dir, `newbook_debug_${bookie}.json`);
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* first capture */ }
    const kind = String(b.kind || 'misc').slice(0, 40);
    cur[kind] = { at: new Date().toISOString(), data: b.data };
    fs.writeFileSync(file, JSON.stringify(cur));
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});
router.get('/newbook-boosts/debug', (req, res) => {
  try {
    const bookie = String(req.query.bookie || '').replace(/[^A-Za-z0-9]/g, '');
    const file = path.join(__dirname, 'oc-scraper', 'data', `newbook_debug_${bookie}.json`);
    res.json({ ok: true, capture: JSON.parse(fs.readFileSync(file, 'utf8')) });
  } catch (err) { res.status(404).json({ ok: false, error: 'no capture' }); }
});

// ================== BET365 MATCH-PAGE MARKETS (passive userscript, 2026-11-16) ==================
// GET /api/ledger/bet365-props?sport=darts&maxAgeMin=240 — rows scraped within maxAgeMin
// (default 240). The userscript only posts while the user has a Bet365 match page open, so the
// age gate is what stops a price read hours ago from being treated as current.
// Same routes serve Betfred (2026-11-17): GET /betfred-props, POST /betfred-props/ingest, table
// betfred_props, fed by oc-scraper/betfred-userscript.js (Akamai blocks the server; see
// [[betfred-darts-checkout]]).
const PROPS_TABLES = { bet365: 'bet365_props', betfred: 'betfred_props', bbdarts: 'bb_darts_props', ppdarts: 'pp_darts_props', livescore: 'livescore_props', virginbet: 'virginbet_props', skydarts: 'sky_darts_props', bfsbdarts: 'bfsb_darts_props' };
for (const [book, table] of Object.entries(PROPS_TABLES)) router.get(`/${book}-props`, (req, res) => {
  try {
    const maxAge = Math.max(1, Math.min(1440, Number(req.query.maxAgeMin) || 240));
    const since = new Date(Date.now() - maxAge * 60000).toISOString();
    const sport = String(req.query.sport || '').trim().toLowerCase();
    const rows = sport
      ? db.prepare(`SELECT * FROM ${table} WHERE sport = ? AND scraped_at >= ? ORDER BY event, market, player, selection`).all(sport, since)
      : db.prepare(`SELECT * FROM ${table} WHERE scraped_at >= ? ORDER BY event, market, player, selection`).all(since);
    res.json({ ok: true, rows, maxAgeMin: maxAge });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// GET /api/ledger/bet365-props/targets?hours=8 — upcoming Bet365 darts matches with a direct link
// onto the match's Extra tab (/I4/), for the userscript's auto-cycle. Bet365 ignores the script's
// synthetic clicks on its list page (2026-11-16), but loading a match URL works, and the Extra tab
// opens with the checkout/bull markets already expanded. Links come from odds-api.io (the same
// ODDS_API_IO_KEY as bet365-poller): /events for the darts card, /odds/multi for each event's urls.
const _b365Targets = { at: 0, events: [], urls: new Map() };
async function oddsApiGet(p, params) {
  const zlib = require('zlib');
  const qs = new URLSearchParams({ ...params, apiKey: process.env.ODDS_API_IO_KEY || '' });
  const r = await fetch(`https://api.odds-api.io/v3/${p}?${qs}`, { headers: { Accept: 'application/json' } });
  let buf = Buffer.from(await r.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);   // gzipped without a header
  if (!r.ok) throw new Error(`odds-api ${p} HTTP ${r.status}: ${buf.toString('utf8').slice(0, 200)}`);
  return JSON.parse(buf.toString('utf8'));
}
// Live darts boosts Bet365's pages can price (same shapes as oc-scraper/oc/darts_props.py), from
// every darts boost feed: Ladbrokes (scan cache file), SportingBet, and the page-scraped books.
// -> [{book, event, selection, kind: 'match'|'player', tab: 'Extra'}]
const b365Norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const B365_N = String.raw`(?:(\d+)\s*(?:or\s+more|\+)|an?y?)`;
const B365_SHAPES = [   // [regex, kind, Bet365 tab]
  [new RegExp(String.raw`^${B365_N}\s+100\s*\+\s+checkouts?(?:\s+(?:in|is)\s+the\s+match)?$`, 'i'), 'match', 'Extra'],
  [new RegExp(String.raw`^([^&\d+]+?)\s+(?:to\s+hit\s+)?${B365_N}\s+100\s*\+\s+checkouts?(?:\s+in\s+(?:the|his)\s+match)?$`, 'i'), 'player', 'Extra'],
  [new RegExp(String.raw`^${B365_N}\s+bull\s+finish(?:es)?(?:\s+in\s+the\s+match)?$`, 'i'), 'match', 'Extra'],
  [new RegExp(String.raw`^([^&\d+]+?)\s+(?:to\s+hit\s+)?${B365_N}\s+bull\s+finish(?:es)?(?:\s+in\s+(?:the|his)\s+match)?$`, 'i'), 'player', 'Extra'],
];
// Betfred's Checkout tab (match highest-checkout ladder + one line per player) serves highest-checkout
// boosts: "<Player> To Hit a 130+ Checkout" (also WH-priced) and "A 120+ Checkout In The Match".
const BETFRED_SHAPES = [
  [/^(.+?)\s+to\s+hit\s+an?\s+(\d{2,3})\s*\+\s+checkout(?:\s+in\s+(?:the|his)\s+match)?$/i, 'player', 'checkout'],
  [/^(?:an?y?\s+)?(\d{2,3})\s*\+\s+checkout\s+in\s+the\s+match$/i, 'match', 'checkout'],
];
const DARTS_TITLE_RE = /darts|world grand prix|world matchplay|grand slam of darts|players championship|world series/i;
function liveBet365DartsBoosts(shapes = B365_SHAPES) {
  const raw = [];
  try {   // Ladbrokes: no table, its scan caches the SiteServer pull
    const c = JSON.parse(fs.readFileSync(path.join(__dirname, 'oc-scraper', 'data', 'ladbrokes_boosts_cache.json'), 'utf8'));
    if (c && Date.now() / 1000 - (c.at || 0) < 3 * 3600) {
      for (const r of c.rows || []) if (/darts/i.test(r.category || '')) raw.push({ book: 'Ladbrokes', event: r.eventName || '', selection: r.name || '' });
    }
  } catch (_) {}
  try {
    try {   // William Hill (2026-11-17): oc/wh_darts_boosts.py caches WH's open search API pull
      const w = JSON.parse(fs.readFileSync(path.join(__dirname, 'oc-scraper', 'data', 'wh_darts_boosts_cache.json'), 'utf8'));
      if (w && Date.now() / 1000 - (w.at || 0) < 3 * 3600) for (const x of w.rows || []) raw.push({ book: 'William Hill', event: x.event || '', selection: x.selection || '' });
    } catch (_) {}
    const sb = db.prepare(`SELECT market, selection, scraped_at FROM sportingbet_boosts WHERE lower(sport) = 'darts'`).all();
    for (const r of sb) if (Date.now() - Date.parse(r.scraped_at) < 75 * 60000) raw.push({ book: 'SportingBet', event: r.market || '', selection: r.selection || '' });
  } catch (_) {}
  for (const [table, book] of [['pricedup_boosts', 'PricedUp'], ['starsports_boosts', 'Star Sports'], ['dragonbet_boosts', 'DragonBet'],
                               ['planetsportbet_boosts', 'Planet Sport Bet'], ['properbet_boosts', 'ProperBet']]) {
    try {
      for (const r of freshBoostRows(table, 120).rows) {
        if (/darts/i.test(r.sport || '') || DARTS_TITLE_RE.test(r.group_title || '')) raw.push({ book, event: r.group_title || '', selection: r.selection || '' });
      }
    } catch (_) {}
  }
  const out = [];
  for (const b of raw) {
    const sel = b.selection.replace(/\|?\s*\(\s*was\b[^)]*\)\s*$/i, '').replace(/^[\s|]+|[\s|]+$/g, '');
    const hit = shapes.find(([re]) => re.test(sel));
    if (hit) out.push({ ...b, selection: sel, kind: hit[1], tab: hit[2] });
  }
  return out;
}

router.get('/bet365-props/targets', async (req, res) => {
  try {
    if (!process.env.ODDS_API_IO_KEY) return res.status(500).json({ ok: false, error: 'ODDS_API_IO_KEY not set' });
    const hours = Math.max(1, Math.min(48, Number(req.query.hours) || 8));
    if (Date.now() - _b365Targets.at > 10 * 60000) {
      const evs = await oddsApiGet('events', { sport: 'darts', bookmaker: 'Bet365', status: 'pending', limit: '200' });
      _b365Targets.events = Array.isArray(evs) ? evs : [];
      _b365Targets.at = Date.now();
    }
    const now = Date.now();
    const flipName = n => String(n || '').split(',').map(s => s.trim()).reverse().join(' ');
    let soon = _b365Targets.events.filter(e => {
      const t = Date.parse(e.date);
      return t > now + 5 * 60000 && t < now + hours * 3600000;
    });
    // ?boosts=1 (2026-11-16, user): only matches with a live darts boost Bet365 can price, so the
    // userscript loads Bet365 on demand instead of sweeping the whole card on a loop.
    const boostsMode = req.query.boosts === '1';
    const bookQ = req.query.book === 'betfred' ? 'betfred' : 'bet365';   // betfred: no Bet365 links needed
    const boostsByEvent = new Map();
    if (boostsMode) {
      const boosts = liveBet365DartsBoosts(bookQ === 'betfred' ? BETFRED_SHAPES : B365_SHAPES);
      for (const e of soon) {
        const sur = [e.home, e.away].map(n => b365Norm(flipName(n)).split(' ').pop()).filter(Boolean);
        const hits = boosts.filter(b => {
          const toks = new Set(b365Norm(`${b.event} ${b.selection}`).split(' '));
          // match boosts name both players; player boosts may only name one of them
          return b.kind === 'match' ? sur.every(s => toks.has(s)) : sur.some(s => toks.has(s));
        });
        if (hits.length) boostsByEvent.set(String(e.id), hits);
      }
      // Bet365 (2026-11-17, user): every upcoming darts match is also read on its 180s tab (Total/Player/Most
      // 180s ladders for the x180s model), boosted or not; only Betfred stays boost-only.
      if (bookQ === 'betfred') soon = soon.filter(e => boostsByEvent.has(String(e.id)));
    }
    const flipB = n => String(n || '').split(',').map(s => s.trim()).reverse().join(' ');
    if (bookQ === 'betfred') {
      // The Betfred userscript finds the event id itself from Betfred's competition page, so it
      // only needs names, start and the competition name (odds-api league minus "International - ",
      // year and ", Group X" -> "Grand Slam of Darts").
      const targets = soon.map(e => {
        const hits = boostsByEvent.get(String(e.id));
        const comp = String((e.league && e.league.name) || '').replace(/^[^-]*-\s*/, '').replace(/\s+\d{4}\b.*$/, '').replace(/,.*$/, '').trim();
        return { names: [flipB(e.home), flipB(e.away)], start: e.date, league: e.league && e.league.name, competition: comp,
          ...(hits ? { tabs: [...new Set(hits.map(b => b.tab))], boosts: hits.map(b => `${b.book}: ${b.selection}`) } : {}) };
      }).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
      return res.json({ ok: true, targets, hours });
    }
    soon = soon.filter(e => /\bPDC\b/i.test((e.league && e.league.name) || ''));   // 2026-12-11 (user): Bet365 reads PDC only, no Modus
    const missing = soon.map(e => String(e.id)).filter(id => !_b365Targets.urls.has(id));
    for (let i = 0; i < missing.length; i += 10) {
      const chunk = await oddsApiGet('odds/multi', { eventIds: missing.slice(i, i + 10).join(','), bookmakers: 'Bet365' });
      for (const ev of Array.isArray(chunk) ? chunk : []) {
        const u = ev && ev.urls && ev.urls.Bet365;
        if (u) _b365Targets.urls.set(String(ev.id), u);
      }
    }
    const flip = n => String(n || '').split(',').map(s => s.trim()).reverse().join(' ');   // "Dobey, Chris" -> "Chris Dobey"
    const targets = soon.filter(e => _b365Targets.urls.has(String(e.id))).map(e => {
      const hits = boostsByEvent.get(String(e.id));
      return {
        names: [flip(e.home), flip(e.away)], start: e.date, league: e.league && e.league.name,
        url: _b365Targets.urls.get(String(e.id)).replace(/\/I\d+\/(P\d+\/)?$/, '/I4/'),
        // 2026-12-11 (user): every PDC match gets its tabs read, boosted or not, so we have Bet365's own prices.
        // The Set tab (Total Sets / Alternative Total Sets) only exists where matches are played in sets.
        tabs: [...new Set([...(hits || []).map(b => b.tab), 'Extra',
          ...(/world championship/i.test((e.league && e.league.name) || '') ? ['Set'] : []), '180s'])],
        ...(hits ? { boosts: hits.map(b => `${b.book}: ${b.selection}`) } : {}),
      };
    }).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    res.json({ ok: true, targets, hours });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// POST /api/ledger/bet365-props/ingest
//   body: { event, sport?, competition?, kickoff?, url?, rows: [{market, player?, selection, odds}] }
// The page only shows one tab's markets at a time, so this replaces just the markets in the post
// (for that event): upsert every row, then delete that event+market's rows this post didn't touch.
for (const [book, table] of Object.entries(PROPS_TABLES)) router.post(`/${book}-props/ingest`, (req, res) => {
  try {
    const b = req.body || {};
    const event = String(b.event || '').trim();
    if (!event) return res.status(400).json({ ok: false, error: 'event required' });
    const incoming = (Array.isArray(b.rows) ? b.rows : []).filter(r => r && r.market && r.selection && Number(r.odds) > 1);
    const now = new Date().toISOString();
    const hasWas = ['betfred_props', 'pp_darts_props', 'sky_darts_props', 'bfsb_darts_props'].includes(table);   // Betfred Price Boosts carry a "was" price
    const ins = db.prepare(`
      INSERT INTO ${table} (event, sport, competition, kickoff, market, player, selection, odds, url, scraped_at${hasWas ? ', was_odds' : ''})
      VALUES (@event, @sport, @competition, @kickoff, @market, @player, @selection, @odds, @url, @now${hasWas ? ', @was' : ''})
      ON CONFLICT(event, market, player, selection) DO UPDATE SET
        sport = excluded.sport, competition = excluded.competition, kickoff = excluded.kickoff,
        odds = excluded.odds, url = excluded.url, scraped_at = excluded.scraped_at${hasWas ? ', was_odds = excluded.was_odds' : ''}
    `);
    const del = db.prepare(`DELETE FROM ${table} WHERE event = ? AND market = ? AND scraped_at != ?`);
    let upserted = 0, removed = 0;
    const markets = new Set();
    db.transaction(() => {
      for (const r of incoming) {
        ins.run({
          event, sport: b.sport ? String(b.sport).toLowerCase() : null, competition: b.competition || null,
          kickoff: b.kickoff || null, market: String(r.market).trim(), player: String(r.player || '').trim(),
          selection: String(r.selection).trim(), odds: Number(r.odds), url: b.url || null, now,
          ...(hasWas ? { was: Number(r.was) > 1 ? Number(r.was) : null } : {}),
        });
        markets.add(String(r.market).trim());
        upserted++;
      }
      for (const m of markets) removed += del.run(event, m, now).changes;
      // 2026-11-18: body.clear = ["<market>", ...] -> wipe that event+market even when this post carries no rows for it
      // (Betfred horse carousel loaded fine and is EMPTY: the old boosts are gone from the site, don't let them linger).
      for (const m of (Array.isArray(b.clear) ? b.clear : [])) {
        const mk = String(m).trim();
        if (mk && !markets.has(mk)) removed += db.prepare(`DELETE FROM ${table} WHERE event = ? AND market = ?`).run(event, mk).changes;
      }
    })();
    res.json({ ok: true, upserted, removed, markets: markets.size });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ================== DRAGONBET / PLANETSPORTBET BOOSTS (raw scraped odds) ==================
// Both confirmed live 2026-09-15 to run the exact same underlying platform as PricedUp/
// StarSports (see ledger-db.js table comment) — same upsert-then-delete-stale ingest shape,
// fed by their own Tampermonkey userscripts (oc-scraper/dragonbet-userscript.js,
// oc-scraper/planetsportbet-userscript.js).

router.get('/dragonbet-boosts', (req, res) => {
  try {
    const { rows, stale, ageMin } = freshBoostRows('dragonbet_boosts', 60); // userscript reloads every 30min
    res.json({ ok: true, rows, stale, staleMinutes: stale ? ageMin : undefined });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/dragonbet-boosts/ingest', (req, res) => {
  try {
    const b = req.body || {};
    const incoming = Array.isArray(b.rows) ? b.rows : [];
    const now = new Date().toISOString();
    const ins = db.prepare(`
      INSERT INTO dragonbet_boosts (sport, group_title, selection, odds_frac, odds, scraped_at)
      VALUES (@sport, @group_title, @selection, @odds_frac, @odds, @now)
      ON CONFLICT(group_title, selection) DO UPDATE SET
        sport = excluded.sport, odds_frac = excluded.odds_frac, odds = excluded.odds, scraped_at = excluded.scraped_at
    `);
    let upserted = 0;
    let removed = 0;
    const tx = db.transaction(() => {
      for (const r of incoming) {
        if (!r || !r.groupTitle || !r.selection) continue;
        ins.run({
          sport: r.sport || null,
          group_title: String(r.groupTitle),
          selection: String(r.selection),
          odds_frac: r.oddsFrac || null,
          odds: r.odds != null ? Number(r.odds) : null,
          now,
        });
        upserted++;
      }
      if (upserted > 0) {
        removed = db.prepare(`DELETE FROM dragonbet_boosts WHERE scraped_at != ?`).run(now).changes;
      }
    });
    tx();
    res.json({ ok: true, upserted, removed });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.get('/planetsportbet-boosts', (req, res) => {
  try {
    const { rows, stale, ageMin } = freshBoostRows('planetsportbet_boosts', 60); // userscript reloads every 30min
    res.json({ ok: true, rows, stale, staleMinutes: stale ? ageMin : undefined });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/planetsportbet-boosts/ingest', (req, res) => {
  try {
    const b = req.body || {};
    const incoming = Array.isArray(b.rows) ? b.rows : [];
    const now = new Date().toISOString();
    const ins = db.prepare(`
      INSERT INTO planetsportbet_boosts (sport, group_title, selection, odds_frac, odds, scraped_at)
      VALUES (@sport, @group_title, @selection, @odds_frac, @odds, @now)
      ON CONFLICT(group_title, selection) DO UPDATE SET
        sport = excluded.sport, odds_frac = excluded.odds_frac, odds = excluded.odds, scraped_at = excluded.scraped_at
    `);
    let upserted = 0;
    let removed = 0;
    const tx = db.transaction(() => {
      for (const r of incoming) {
        if (!r || !r.groupTitle || !r.selection) continue;
        ins.run({
          sport: r.sport || null,
          group_title: String(r.groupTitle),
          selection: String(r.selection),
          odds_frac: r.oddsFrac || null,
          odds: r.odds != null ? Number(r.odds) : null,
          now,
        });
        upserted++;
      }
      if (upserted > 0) {
        removed = db.prepare(`DELETE FROM planetsportbet_boosts WHERE scraped_at != ?`).run(now).changes;
      }
    });
    tx();
    res.json({ ok: true, upserted, removed });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

module.exports = router;
