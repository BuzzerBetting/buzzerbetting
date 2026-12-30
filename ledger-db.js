// ledger-db.js
// Initializes (or opens) the Ledger SQLite database on the DO server.
// Requires: npm install better-sqlite3 --save
//
// Usage in your main server file:
//   const db = require('./ledger-db');

const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = path.join(__dirname, 'ledger.db');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL'); // safer under concurrent reads/writes

db.exec(`
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT,               -- the human-readable ID, e.g. 'D014' or 'C001'. D-series are globally
                                  -- unique forever; C-series are unique per bookie only (reusable across
                                  -- different bookies). Enforced in application code, see ledger-routes.js.
  profile TEXT NOT NULL,         -- repurposed as "linked bank" — e.g. 'Rev 1', 'Monzo 2'
  bookie TEXT NOT NULL,          -- e.g. 'SkyBet', 'Betfair'
  account_name TEXT DEFAULT '',  -- legacy field, no longer collected — personal identity names live only
                                  -- in the external Account Bank sheet, never in this database
  label TEXT DEFAULT '',         -- optional, disambiguates 2+ accounts on the same profile+bookie
  status TEXT NOT NULL DEFAULT 'good',
    -- one of: good, restricted, closed, locked. Closed/locked accounts are kept (not deleted)
    -- — needed for the account_id uniqueness check and per-bookie counts — but are filtered
    -- out of Live Accounts.
  note TEXT DEFAULT '',
  balance REAL NOT NULL DEFAULT 0,
  starting_balance REAL DEFAULT 0, -- balance at publish time; kept separate from 'balance' so
                                    -- bank-balance deductions only count genuine deposits/withdrawals,
                                    -- not pre-existing float brought in at Account Entry
  closed_at TEXT,                -- set specifically when marked Finished; used for the 7-day
                                  -- "recently archived" undo window. Cleared if restored.
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  amount REAL NOT NULL,
  date TEXT NOT NULL DEFAULT (datetime('now')),
  balance_after REAL NOT NULL,
  sheet_row INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  amount REAL NOT NULL,
  date TEXT NOT NULL DEFAULT (datetime('now')),
  balance_after REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | confirmed | reversed
  sheet_row INTEGER,                      -- row number on the Withdrawals-Pending sheet tab, for the confirm step
  processed_sheet_row INTEGER,            -- row number on the Withdrawals-Processed sheet tab, once confirmed
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bet_type TEXT NOT NULL,       -- e.g. 'Value', 'Keithbot', 'BB Horse', 'Discord'...
  date TEXT NOT NULL DEFAULT (datetime('now')),
  fields TEXT NOT NULL,         -- JSON blob of bet-type-specific fields (Bet, Odds, EV, etc.)
  total_stake REAL NOT NULL,
  result TEXT NOT NULL DEFAULT 'open',  -- open, won, lost, void
  pl REAL DEFAULT 0,
  settled_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bet_legs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bet_id INTEGER NOT NULL REFERENCES bets(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  stake REAL NOT NULL,
  leg_pl REAL DEFAULT 0,
  settled INTEGER NOT NULL DEFAULT 0 -- 0 = open, 1 = settled
);

CREATE INDEX IF NOT EXISTS idx_bet_legs_bet ON bet_legs(bet_id);
CREATE INDEX IF NOT EXISTS idx_bet_legs_account ON bet_legs(account_id);
CREATE INDEX IF NOT EXISTS idx_deposits_account ON deposits(account_id);
CREATE INDEX IF NOT EXISTS idx_withdrawals_account ON withdrawals(account_id);

-- Registry of bookies known to the site, purely for Bulk Account Entry's "no specific book"
-- mode. Managed entirely on the site — the Accounts Google Sheet is write-only and is never
-- read back, so this list and its toggles live here instead of in the Sheet.
CREATE TABLE IF NOT EXISTS bookie_settings (
  bookie TEXT PRIMARY KEY,
  autofill_enabled INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Money moved out of live tracking — either a withdrawal request the bookie refused to pay
-- (confiscated) or a balance manually locked away on an account. Denormalized (not a foreign
-- key to accounts) so the record survives even if the source account is later deleted.
CREATE TABLE IF NOT EXISTS locked_funds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_code TEXT,
  bookie TEXT,
  bank TEXT,
  amount REAL NOT NULL,
  source TEXT NOT NULL, -- 'confiscated_withdrawal' | 'account_locked'
  linked_account_id INTEGER, -- set only for 'account_locked' rows, so Unlock can restore the exact account
  date TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Each bank's own tracked starting balance — the pool that live account balances are
-- notionally drawn from. Live Accounts shows starting_balance minus net deposits/withdrawals
-- across its live accounts, i.e. how much is still sitting uncommitted.
CREATE TABLE IF NOT EXISTS banks (
  name TEXT PRIMARY KEY,
  starting_balance REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Direct money movement in/out of a bank's own pool (not via any betting account) —
-- e.g. topping up a bank, or pulling money out of it. Adjusts banks.starting_balance.
-- Referred to as "External transaction" in the UI.
CREATE TABLE IF NOT EXISTS bank_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank TEXT NOT NULL,
  amount REAL NOT NULL,      -- always positive; direction stored separately
  direction TEXT NOT NULL,   -- 'in' | 'out'
  reason TEXT DEFAULT '',
  date TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Money moved directly between two banks on the site (not via any betting account).
-- One row per transfer so reversal is a single atomic undo, rather than trying to link
-- two separate bank_transactions rows together.
CREATE TABLE IF NOT EXISTS bank_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_bank TEXT NOT NULL,
  to_bank TEXT NOT NULL,
  amount REAL NOT NULL,
  date TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Free-text notes attached to an account, shown in its detail panel's Notes tab.
CREATE TABLE IF NOT EXISTS account_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_account_notes_account ON account_notes(account_id);

-- One editable note per bet row, shown as a Notes column on the tracker (currently only
-- surfaced for Casino, but the mechanism is generic).
CREATE TABLE IF NOT EXISTS bet_notes (
  bet_id INTEGER PRIMARY KEY REFERENCES bets(id),
  text TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- User-defined bet tracker sheets, created via the Bets page's "Add New Sheet" — the key is
-- used directly as the bet_type string everywhere else (Bet Entry, Bet Tracking, Dashboard).
-- columns is a JSON array of column definitions in display order, e.g.
-- [{"type":"Bookie"},{"type":"Bet Description"},{"type":"Back Odds"},{"type":"Fair Odds"},
--  {"type":"Custom","label":"Selection"}]
CREATE TABLE IF NOT EXISTS custom_sheets (
  key TEXT PRIMARY KEY,
  user_group TEXT NOT NULL,
  columns TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A "card" (C-number) is a physical/virtual deposit card, linked to exactly one bank.
-- It's a standalone entity — created on its own, then referenced by one or more accounts
-- rows (each a specific bookie's account funded by this same card). The same card can back
-- accounts at multiple different bookies; accounts.account_id + accounts.bookie together
-- enforce that it's never used twice for the *same* bookie (see validateAccountId).
CREATE TABLE IF NOT EXISTS cards (
  card_number TEXT PRIMARY KEY,
  bank TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Real per-user accounts, replacing the old shared PIN. passcode_hash is a salted scrypt
-- hash (Node's built-in crypto, no extra dependency), never the plain passcode.
CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  passcode_hash TEXT NOT NULL,
  role TEXT NOT NULL, -- 'admin' | 'staff' | 'calculator' | 'freeze'
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Session tokens issued on login. Checked on every role-gated request so restrictions are
-- enforced server-side, not just hidden in the UI.
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  username TEXT NOT NULL REFERENCES users(username),
  role TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Per-user UI preferences for the Freeze acca builder (strategy, # accas, filters, ...).
-- One JSON blob per user so each person's builder settings persist across logins without
-- affecting anyone else.
CREATE TABLE IF NOT EXISTS user_strategy_prefs (
  username   TEXT PRIMARY KEY,
  prefs      TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT
);

-- ================== BANKROLL BREAKDOWN ==================
-- Manually-updated figures (Savings/Pension/Misc) — everything else on the page (Liquid
-- Bankroll) is computed live from banks + accounts, not stored here.
CREATE TABLE IF NOT EXISTS bankroll_manual (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL, -- 'savings' | 'pension' | 'misc'
  label TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per person owed to/by. Positive balance = they owe the user, negative = the user
-- owes them.
CREATE TABLE IF NOT EXISTS debts (
  name TEXT PRIMARY KEY,
  balance REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Permanent record of every debt-affecting event — external stakes and plain manual
-- transactions alike — so there's a real audit trail per person, not just a running total.
CREATE TABLE IF NOT EXISTS debt_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person TEXT NOT NULL,
  type TEXT NOT NULL, -- 'stake_for_me' | 'stake_by_me' | 'transaction'
  amount REAL NOT NULL, -- the delta actually applied to their balance (signed)
  reason TEXT NOT NULL DEFAULT '',
  linked_bet_id INTEGER, -- set for stake_for_me, links to the real bet
  linked_external_stake_id INTEGER, -- set for stake_by_me
  date TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- "Staked by me" bets — money placed on someone else's behalf through one of our accounts.
-- Deliberately NOT part of the bets table: it doesn't count toward monthly P&L, and has its
-- own Win/Lose settlement here rather than the normal Settle modal.
CREATE TABLE IF NOT EXISTS external_stakes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person TEXT NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  bet_description TEXT NOT NULL DEFAULT '',
  odds REAL NOT NULL,
  stake REAL NOT NULL,
  result TEXT NOT NULL DEFAULT 'open', -- 'open' | 'won' | 'lost'
  pl REAL NOT NULL DEFAULT 0,
  date TEXT NOT NULL DEFAULT (datetime('now')),
  settled_at TEXT
);

-- Links a real bet (someone staked the user, so it IS a genuine bet on our pages) back to
-- the person who funded it, so settling it through the normal Settle modal can also adjust
-- their debt automatically.
CREATE TABLE IF NOT EXISTS bet_external_stakes (
  bet_id INTEGER PRIMARY KEY REFERENCES bets(id),
  person TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per month, captured on (or shortly after) the last day, so Liquid Bankroll growth
-- can be tracked over time rather than only ever showing the current live figure.
CREATE TABLE IF NOT EXISTS bankroll_snapshots (
  month TEXT PRIMARY KEY, -- 'YYYY-MM'
  liquid_bankroll REAL NOT NULL,
  net_asset REAL NOT NULL,
  savings_total REAL NOT NULL,
  pension_total REAL NOT NULL,
  misc_total REAL NOT NULL,
  debt_total REAL NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Personal spending tracker (Bankroll Breakdown page) — money in/out of a specific bank.
-- Structurally similar to bank_transactions (External Transaction, on the Money page) but
-- kept deliberately separate: this is personal spending history, not business/betting bank
-- movements, and mixing the two lists would make both harder to review cleanly.
CREATE TABLE IF NOT EXISTS spendings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank TEXT NOT NULL,
  direction TEXT NOT NULL, -- 'in' | 'out'
  amount REAL NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL DEFAULT (datetime('now')), -- time of entry, recorded automatically
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Admin-to-Assistant requests. status: 'open' -> 'completed' or 'problem'. problem_note is
-- only set when Assistant flags it as a problem, so Admin knows what actually went wrong.
CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note TEXT NOT NULL,
  urgency TEXT NOT NULL, -- 'asap' | 'today' | 'week' | 'whenever'
  status TEXT NOT NULL DEFAULT 'open', -- 'open' | 'completed' | 'problem'
  problem_note TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

-- One row per direct balance override — the manual "correct this balance" box on an
-- account, not any normal deposit/withdrawal/bet flow. Kept separate from those so it can
-- be shown clearly in the account's transaction history as its own distinct event type.
CREATE TABLE IF NOT EXISTS manual_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  old_balance REAL NOT NULL,
  new_balance REAL NOT NULL,
  delta REAL NOT NULL,
  created_by TEXT,
  date TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Which FotMob leagues Today's Matches pulls fixtures for. Previously hardcoded directly
-- into fixtures.js; now editable via the "Edit Leagues" button, with fixtures.js fetching
-- this list fresh on every request instead of reading a fixed array.
CREATE TABLE IF NOT EXISTS fotmob_leagues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  league_id TEXT NOT NULL UNIQUE,
  league_name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- In-app notification feed powering the header bell. Rows are pruned to a rolling 24h on
-- every read (GET /notifications) and by the lineup poller. audience gates who sees a row:
-- 'all' = every role incl. calculator, 'admin'/'staff' = that role (admin also sees staff).
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,                     -- 'lineup' | 'todo'
  audience TEXT NOT NULL DEFAULT 'all',   -- 'all' | 'admin' | 'staff'
  title TEXT NOT NULL,
  body TEXT,
  meta TEXT,                              -- JSON, e.g. {"matchId":123}
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Dedupe guard for the server-side lineup poller: one row per match once its "Lineups
-- Confirmed" notification has been emitted, so re-scanning the same match never re-alerts.
-- Pruned to 24h alongside notifications.
CREATE TABLE IF NOT EXISTS lineup_notify_state (
  match_id TEXT PRIMARY KEY,
  notified_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ================== BET ALERTS ==================
-- One row per distinct bet an edge has surfaced on the Bet Alerts page on a given day.
-- The alert feeds themselves are stateless snapshots of what's valuable right now; this
-- table accumulates the de-duped set over the day so "N unique bets posted today" and the
-- all-time / per-day Bet post stats can be shown. Written by POST /bet-alert-seen, which
-- the frontend calls with whatever the active tab currently shows on each refresh.
-- bet_key is a normalised  match | market | selection  — price / bookie / EV drift within
-- the same day is still the same bet (locked with the user).
CREATE TABLE IF NOT EXISTS bet_alert_posts (
  edge     TEXT NOT NULL,   -- 'oc-ev' | 'calc-ev' | 'ddhh' | 'corners' | 'f1-ew' | 'arbs' | 'dnf'
  day      TEXT NOT NULL,   -- 'YYYY-MM-DD', Europe/London
  bet_key  TEXT NOT NULL,   -- normalised  match | market | selection
  sample   TEXT,            -- JSON of a representative sighting: {match,market,selection,bk,odds,ev}
  first_seen TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (edge, day, bet_key)
);
CREATE INDEX IF NOT EXISTS idx_bet_alert_posts_edge_day ON bet_alert_posts(edge, day);

-- Per-user "I've placed this" ticks on Bet Alerts rows (Normal +EV, Calculated +EV, Outliers).
-- bet_key is the same normalised  match | market | selection  as bet_alert_posts, so a bet
-- stays ticked when its price or bookie moves, or it drops off the feed and comes back.
-- odds/bookie record what it was actually placed at.
CREATE TABLE IF NOT EXISTS bet_alert_placed (
  username  TEXT NOT NULL,
  bet_key   TEXT NOT NULL,
  edge      TEXT,
  match     TEXT,
  market    TEXT,
  selection TEXT,
  bookie    TEXT,
  odds      REAL,
  placed_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (username, bet_key)
);
CREATE INDEX IF NOT EXISTS idx_bet_alert_placed_at ON bet_alert_placed(placed_at);

-- Per-user "remove this bet" on the Grosvenor Lineups Confirmed tab (2026-10-12) — hides the row
-- for that user only until kickoff. Same normalised bet_key as bet_alert_placed. kickoff_d/t
-- (London) let the "Removed" list drop bets once they have kicked off.
CREATE TABLE IF NOT EXISTS bet_alert_removed (
  username   TEXT NOT NULL,
  bet_key    TEXT NOT NULL,
  edge       TEXT,
  match      TEXT,
  market     TEXT,
  selection  TEXT,
  bookie     TEXT,
  odds       REAL,
  kickoff_d  TEXT,
  kickoff_t  TEXT,
  removed_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (username, bet_key)
);

-- OC Coverage "Ignore" (2026-09-29, user-requested) — a fixture that genuinely isn't on
-- Oddschecker (e.g. an MLS game) can be hidden from the OC Coverage tab. Shared across users;
-- the hide lapses after 12h (see /oc-coverage-ignored) so it can reappear if still unmatched.
CREATE TABLE IF NOT EXISTS oc_coverage_ignored (
  match_key  TEXT PRIMARY KEY,   -- betAlertNorm(match)
  match      TEXT,
  ignored_by TEXT,
  ignored_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ================== DISCORD CORNER-BET AUTO-ENTRY ==================
-- Single-row config for the Discord bot (discord-corners-bot.js) that reads Betfred corner
-- bet-builder screenshots posted to a channel and books them as 'Corners' bets. The bot
-- only acts when enabled=1 AND account_id is set — both controlled from the site (Corners
-- tracker section). default_stake is used only when a slip's stake can't be read.
CREATE TABLE IF NOT EXISTS discord_corners_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  account_id INTEGER,
  default_stake REAL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT
);
INSERT OR IGNORE INTO discord_corners_config (id, enabled) VALUES (1, 0);

-- One row per Discord message the bot has handled — dedupe across restarts + an audit trail.
CREATE TABLE IF NOT EXISTS discord_corner_posts (
  message_id TEXT PRIMARY KEY,
  channel_id TEXT,
  image_url TEXT,
  parsed TEXT,                 -- JSON of the parsed slip
  bet_id INTEGER,              -- set when status='booked'
  status TEXT NOT NULL,        -- 'booked' | 'skipped' | 'error' | 'disabled' | 'duplicate'
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_discord_corner_posts_created ON discord_corner_posts(created_at);

-- Which bookmakers the Bet Alerts bookmaker filter currently has ticked. Only books the
-- user has actively toggled get a row; anything absent is treated as enabled by the
-- frontend (default-on, merged over BOOKIES_LIST). Same one-row-per-bookie shape as
-- bookie_settings above.
CREATE TABLE IF NOT EXISTS bet_alert_books (
  bookie TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Single-row store for the VA-pasted SkyBet Acca Freeze coupon (see freeze-eligible-parser.js
-- and the Freeze Builder's paste box in index.html). SkyBet's direct-scrape ban (2026-09-09,
-- see skybet-throttle.js) knocked out the automated accafreeze feed, so eligibility now comes
-- from a couple of manual pastes a day instead. raw_text is kept so the UI can show what was
-- last pasted; parsed is the freeze-eligible-parser.js output (JSON: {teams, warnings}).
CREATE TABLE IF NOT EXISTS freeze_eligible_list (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  raw_text TEXT,
  parsed TEXT,
  team_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT
);

-- Bet365 shots-on-target-method odds, staff-entered from screenshots on Today's Matches.
-- Oddschecker carries the header/OTB *goal* markets already, but not the SoT-method ones
-- (headed SOT, SOT outside the box) — those come from a Bet365 screenshot paste, parsed by
-- Claude vision (POST /parse-bet365-sot), stored one row per match+market+player. Replace-
-- upsert per (match_id, market): re-saving a match's "OTB SOT" box wipes and re-inserts that
-- market's players. Feeds ones_to_watch_scan.py's SoT-method EV leg and the Calculated +EV
-- boost-calc feed. Shared/global, no per-user scoping (like bet_alert_books).
CREATE TABLE IF NOT EXISTS bet365_sot_odds (
  match_id   TEXT NOT NULL,
  market     TEXT NOT NULL,          -- 'OTB_SOT' | 'HEADER_SOT'
  player     TEXT NOT NULL,
  odds       REAL NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT,
  PRIMARY KEY (match_id, market, player)
);
CREATE INDEX IF NOT EXISTS idx_bet365_sot_odds_match ON bet365_sot_odds(match_id);

-- "Ones to Watch" — the pre-lineup early-value sweep. ones_to_watch_scan.py (box) scans every
-- match in Today's Matches, every player in the FotMob *predicted* XI + bench, for OTB/Header
-- goal + OTB/Headed SoT value off the OC/BB combo fair, and POSTs the hits here via
-- /ones-to-watch/ingest. Each row starts 'pending'; the user ticks it ('ticked' -> green,
-- persists across re-scans) or X's it (hard delete). When a match's real XI is confirmed the
-- scan sends confirmed:true and every row for that match is deleted (Calculated +EV takes
-- over). Shared/global list. UNIQUE key lets a re-scan refresh pending rows without touching
-- ticked ones.
CREATE TABLE IF NOT EXISTS ones_to_watch (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id  TEXT NOT NULL,
  match     TEXT,
  kickoff   TEXT,                    -- 'HH:MM' Europe/London, display only
  market    TEXT NOT NULL,           -- 'OTB Goal' | 'Header Goal' | 'OTB SOT' | 'Headed SOT'
  selection TEXT NOT NULL,
  fair      REAL,
  conf      TEXT,                    -- 'green' | 'yellow'
  bookie    TEXT,
  odds      REAL,
  ev        REAL,
  source    TEXT,                    -- 'combo' | 'bfex' | ...
  state     TEXT NOT NULL DEFAULT 'pending',   -- 'pending' | 'ticked'
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(match_id, market, selection)
);
CREATE INDEX IF NOT EXISTS idx_ones_to_watch_match ON ones_to_watch(match_id);

-- Manual penalty-taker override, per (match, team). corner-model's predictPenTaker() is an
-- algorithmic guess from historical pens-taken data — usually right, but the user can see
-- team news or gut-know a change the model has no data for yet. Setting a row here wins over
-- the model prediction everywhere pen-taker feeds the goal/SOT fair-odds calc (Header/OTB goal
-- EV, the boost-calc feed, Ones to Watch, and the client SOT-Outside-Box scan) — see
-- GET/POST/DELETE /pen-taker-override in ledger-routes.js. Deleting the row reverts to the
-- model's own prediction. Shared/global (like bet365_sot_odds), one row per team per match.
CREATE TABLE IF NOT EXISTS pen_taker_overrides (
  match_id   TEXT NOT NULL,
  team_id    TEXT NOT NULL,
  team_name  TEXT,
  player_id  TEXT NOT NULL,
  player_name TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT,
  PRIMARY KEY (match_id, team_id)
);
CREATE INDEX IF NOT EXISTS idx_pen_taker_overrides_match ON pen_taker_overrides(match_id);
`);

// Safe migration — ALTER TABLE ADD COLUMN errors if the column already exists, so this is
// wrapped to silently no-op on every restart after the first. Needed because `withdrawals`
// already existed with live data before this column was added; CREATE TABLE IF NOT EXISTS
// only creates a brand new table, it never adds columns to one that's already there.
try { db.exec(`ALTER TABLE withdrawals ADD COLUMN reversed_at TEXT`); } catch (e) { /* already exists */ }
// 2026-12-21: dated To Do reminders (Casino offer rewards). due_date = UK day it becomes eligible; available_days = how long it stays claimable.
for (const col of ['reward_row INTEGER', 'due_date TEXT', 'available_days INTEGER', 'bet_id INTEGER', 'kind TEXT', 'notified INTEGER NOT NULL DEFAULT 0']) {
  try { db.exec(`ALTER TABLE todos ADD COLUMN ${col}`); } catch (e) { /* already exists */ }
}
// Free-text note on a withdrawal, written from the pending list (2026-12-13).
try { db.exec(`ALTER TABLE withdrawals ADD COLUMN notes TEXT`); } catch (e) { /* already exists */ }
// SkyBet accounts that have been cut off from the Acca Freeze promo.
try { db.exec(`ALTER TABLE accounts ADD COLUMN freeze_gubbed INTEGER NOT NULL DEFAULT 0`); } catch (e) { /* already exists */ }
// Manual balance audit (2026-12-14): 0 = not yet checked, shows an orange tick on the account cell.
try { db.exec(`ALTER TABLE accounts ADD COLUMN balance_checked INTEGER NOT NULL DEFAULT 0`); } catch (e) { /* already exists */ }

// Locked Funds review process (2026-10-16): every entry starts 'fresh' (not yet checked) and
// is worked to 'in_progress' (with notes), 'unlocked' (money restored to the account / back
// to a pending withdrawal) or 'irrecoverable'. Unlocked rows are kept for the running total
// but no longer count as locked money anywhere (balance integrity, bank locked totals).
try { db.exec(`ALTER TABLE locked_funds ADD COLUMN status TEXT NOT NULL DEFAULT 'fresh'`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE locked_funds ADD COLUMN status_at TEXT`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE locked_funds ADD COLUMN status_by TEXT`); } catch (e) { /* already exists */ }
// bet365_sot_odds freshness (2026-11-02): checked_at = last time the odds-api poller (or a staff
// save) CONFIRMED this price, refreshed even when unchanged (updated_at only moves on a change);
// bk_updated_at = Bet365's own market updatedAt as odds-api reports it. Feeds Bet Alerts' Checked column.
try { db.exec(`ALTER TABLE bet365_sot_odds ADD COLUMN checked_at TEXT`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE bet365_sot_odds ADD COLUMN bk_updated_at TEXT`); } catch (e) { /* already exists */ }
// Ones to Watch Checked column (2026-11-02): when the row's own bookie price was last fetched/confirmed.
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN checked_at TEXT`); } catch (e) { /* already exists */ }
// Per-season own-record chances (JSON [this, last, before]) for the Calc +EV history criteria (2026-12-05).
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN hist_p TEXT`); } catch (e) { /* already exists */ }
// FotMob player id, for the last-5 dots under the player (2026-12-05).
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN sel_id TEXT`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN form INTEGER`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN form_note TEXT`); } catch (e) { /* already exists */ }
db.exec(`
CREATE TABLE IF NOT EXISTS locked_fund_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  locked_fund_id INTEGER NOT NULL,
  note TEXT NOT NULL,
  author TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_locked_fund_notes_lf ON locked_fund_notes(locked_fund_id);
`);

// Back & Lay support — every other bet type shares one bet-level Odds value across all its
// legs (bets.fields.Odds), but Back & Lay needs its own odds per leg (back accounts and
// exchange accounts are priced independently), plus which side of the bet each leg is on,
// plus a per-exchange-leg commission rate. NULL/unused for every other bet type.
try { db.exec(`ALTER TABLE bet_legs ADD COLUMN role TEXT`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE bet_legs ADD COLUMN odds REAL`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE bet_legs ADD COLUMN commission REAL`); } catch (e) { /* already exists */ }

// Free bet (SNR — Stake Not Returned) support for a Back & Lay bet's BOOKIE leg(s) only — the
// exchange/lay leg always risks real liability regardless, so this deliberately lives per-leg
// rather than at the bet level (unlike every other bet type's fields['Bet Type']-driven free
// bet flag, which applies uniformly since those types only have one kind of leg). 0/absent for
// every non-back leg and every other bet type. See legCommitted() in ledger-routes.js.
try { db.exec(`ALTER TABLE bet_legs ADD COLUMN free_bet INTEGER DEFAULT 0`); } catch (e) { /* already exists */ }

// When the Discord corners toggle is flipped on, this is set to the id of the last message
// the bot reacted to — the bot catches up on everything since, then clears it. NULL = live
// only, no backfill.
try { db.exec(`ALTER TABLE discord_corners_config ADD COLUMN catchup_from TEXT`); } catch (e) { /* already exists */ }

// Discord Grosvenor auto-entry (2026-10-03) — same shape as the corners bot's tables, for
// Grosvenor bet-builder screenshots posted in the Outliers channel (booked as 'Grosvenor' bets,
// with the BB fair + next-best price read from the message text "2.21 bb, 2.38 next best").
db.exec(`
CREATE TABLE IF NOT EXISTS discord_grosvenor_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  account_id INTEGER,
  default_stake REAL,
  catchup_from TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT
);
INSERT OR IGNORE INTO discord_grosvenor_config (id, enabled) VALUES (1, 0);
CREATE TABLE IF NOT EXISTS discord_grosvenor_posts (
  message_id TEXT PRIMARY KEY,   -- '<message id>' or '<message id>:<n>' for the nth image in a message
  channel_id TEXT,
  image_url TEXT,
  text TEXT,                     -- the bb / next-best text the bot paired with the image
  parsed TEXT,
  bet_id INTEGER,
  status TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_discord_grosvenor_posts_created ON discord_grosvenor_posts(created_at);
`);

// The AGS (goal methods) or SOT-1+ (SOT-split methods) fair odds a row's market fair was
// derived from — e.g. Header Goal's fair comes from AGS fair x the player's headed-xG share,
// so this is that AGS fair. Lets the user sanity-check the source price behind a row, same
// info Calculated +EV's own rows already carry as `baseFair` — ones_to_watch_scan.py just
// never plumbed it through to here. Display only, never used in any calc.
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN base_fair REAL`); } catch (e) { /* already exists */ }

// Raw BFEX Last Price Matched + totalMatched behind a row's base AGS/SOT-1+ fair, regardless
// of whether BFEX actually won as the fair-odds source (see fair_resolver.py's `bfexLpm`/
// `bfexMatched`, 2026-09-14) — lets staff see how much liquidity/price is on BFEX for a
// player even while the displayed fair came from the OC/BB combo, as a signal of how urgently
// that combo fair needs re-checking. Display only, never used in any calc.
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN bfex_lpm REAL`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN bfex_matched REAL`); } catch (e) { /* already exists */ }

// Companion calendar date for `kickoff` ("HH:MM" only) — a bare time can't tell a tonight
// 20:00 match apart from a tomorrow 20:00 one for the Bet Alerts "Start time" sort (confirmed
// live 2026-09-15: Milan v Benfica tomorrow and Arsenal v Ipswich tonight both read "20:00").
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN kickoff_date TEXT`); } catch (e) { /* already exists */ }

// The same row's fair odds recomputed under each of the OTHER two candidate sources
// (fair_resolver.py's FairResolver.fair() now exposes all three side by side — BFEX-only,
// the plain OC/BB blend, and the OC-ladder-case tiered safety margin on top of that blend —
// instead of only ever returning whichever one the priority chain picked). `fair`/`base_fair`
// above stay the OFFICIAL (BFEX-priority, unmargined) source that decides posting/tracking;
// these three let the Bet Alerts "Fairs source" dropdown switch the DISPLAYED fair/EV for
// Ones to Watch and Calculated +EV without a re-scan (2026-09-17). NULL wherever that row's
// market never had a usable value for that particular source (e.g. no BFEX liquidity).
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN bfex_fair REAL`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN oc_bb_blend_fair REAL`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN oc_safety_margin_fair REAL`); } catch (e) { /* already exists */ }

// Same idea, but for the BASE market (AGS/SOT-1+) that `base_fair`/`source` above are derived
// from, not the row's own final market — the Bet Alerts table's "Source Fair" column shows
// base_fair (tagged with `source`), separately from the main "Fair" column above. Without
// these, switching the Fairs source dropdown moved the main Fair column but left Source Fair
// pinned to the official value always (2026-09-17, user-reported — "why is the source fair not
// changing when I select safety margin instead of oc/bb blend").
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN base_bfex_fair REAL`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN base_oc_bb_blend_fair REAL`); } catch (e) { /* already exists */ }
try { db.exec(`ALTER TABLE ones_to_watch ADD COLUMN base_oc_safety_margin_fair REAL`); } catch (e) { /* already exists */ }

// BoyleSports player-prop odds (Shots Inside/Outside Box, SOT Right/Left/Header/Inside/Outside
// Box, Goals Right/Left/Header/Inside(incl 6yd)/Outside) — scraped by a Tampermonkey userscript
// run from the user's own real Chrome (server-side fetching is Cloudflare-Turnstile-blocked;
// see [[boylesports-scraping]] memory for the full investigation) and POSTed here on a loop.
// No fair-odds calc for these yet (2026-09-13) — this table is purely the raw scraped odds,
// keyed on BoyleSports' own match-page URL slug (there's no FotMob matchId available from the
// scrape itself; whatever calc gets built later resolves player names the same fuzzy way
// ones_to_watch_scan.py already does for OC/BB). Re-scraped odds for an existing
// (match_slug, market, selection, line) upsert in place — this is a live snapshot, not a log.
db.exec(`
CREATE TABLE IF NOT EXISTS boylesports_player_props (
  match_slug TEXT NOT NULL,        -- BoyleSports URL slug, e.g. 'coventry-v-brighton'
  match      TEXT,                 -- display name, e.g. 'Coventry V Brighton'
  kickoff    TEXT,                 -- as scraped, display string
  market     TEXT NOT NULL,        -- e.g. 'Player Shots On Target Header'
  selection  TEXT NOT NULL,        -- player display name as BoyleSports shows it
  line       REAL,                 -- Over-threshold (0.5/1.5/...); NULL for a single-price market
  odds_frac  TEXT,                 -- raw fractional odds as scraped, e.g. '15/4'
  odds       REAL,                 -- decimal odds, converted from odds_frac
  scraped_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (match_slug, market, selection, line)
);
CREATE INDEX IF NOT EXISTS idx_boylesports_props_match ON boylesports_player_props(match_slug);
`);

// Same "raw snapshot, upsert in place" shape as boylesports_player_props above — PricedUp's
// Price Boosts page (Horse Racing + Football, both sports on one page — see
// boylesports-player-props-scraping / pricedup-boosts-scraping memory), fed by its own
// Tampermonkey userscript since PricedUp's boost data is client-rendered behind a real
// (non-public) session token, not a plain API. group_title is the boost's own name as
// PricedUp shows it — either a match name ("Leeds United vs Newcastle United Price Boosts")
// for football or a specific boost name ("Thirsk Enhanced Double") for horse racing — since
// that's the only reliable "what is this boost about" label the page itself gives per row.
db.exec(`
CREATE TABLE IF NOT EXISTS pricedup_boosts (
  sport        TEXT,                 -- 'Horse Racing' | 'Football' | NULL if not resolved
  group_title  TEXT NOT NULL,        -- e.g. 'Leeds United vs Newcastle United Price Boosts' or 'Thirsk Enhanced Double'
  selection    TEXT NOT NULL,        -- e.g. 'Newcastle To Win Either Half'
  odds_frac    TEXT,                 -- raw fractional odds as scraped, e.g. '5/4'
  odds         REAL,                 -- decimal odds, converted from odds_frac
  scraped_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_title, selection)
);
`);

// Sky Bet horse-racing boosted doubles (skybet.com/horse-racing/s-7), read straight off the
// rendered page by oc-scraper/skybet-userscript.js (2026-11-18) instead of via BookieBashing's
// tracker. selection = the runner line ("A (14:08 Hexham) & B (15:38 Hexham) both to win"),
// odds_frac = the boosted price, was_frac = the struck-through pre-boost price.
db.exec(`
CREATE TABLE IF NOT EXISTS skybet_boosts (
  sport        TEXT,
  group_title  TEXT NOT NULL,
  selection    TEXT NOT NULL,
  odds_frac    TEXT,
  odds         REAL,
  was_frac     TEXT,
  scraped_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_title, selection)
);
`);

// Same shape/reasoning as pricedup_boosts above — StarSports' "Star Boosts" page
// (starsports.bet/sport-special/StarBoosts) turned out to run the exact same underlying
// platform as PricedUp (confirmed live 2026-09-15: identical emotion CSS class names —
// SelectionsGroupLiItem/SelectionsGroupName/SelectionItemStyle/CollapseWrapper — down to the
// same DOM nesting), so it gets its own Tampermonkey userscript
// (oc-scraper/starsports-userscript.js, a near-verbatim port of pricedup-userscript.js) and
// its own raw-odds table rather than trying to merge into pricedup_boosts. group_title is
// the boost group's own heading as StarSports shows it (e.g. "Tuesday's League Cup Boosts
// (All In 90 Minutes)"); unlike PricedUp, football/cricket/golf all share this one page.
db.exec(`
CREATE TABLE IF NOT EXISTS starsports_boosts (
  sport        TEXT,                 -- 'Football' | 'Cricket' | 'Golf' | 'Horse Racing' | NULL if not resolved
  group_title  TEXT NOT NULL,
  selection    TEXT NOT NULL,        -- e.g. 'Arsenal, Liverpool & Brentford - All To Win (Was 9/5)'
  odds_frac    TEXT,
  odds         REAL,
  scraped_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_title, selection)
);
`);

// ProperBet's "Proper Boosts" page (proper.bet/sport-special/ProperBoosts) — same platform,
// confirmed live 2026-09-29, fed by oc-scraper/properbet-userscript.js. Same shape.
db.exec(`
CREATE TABLE IF NOT EXISTS properbet_boosts (
  sport        TEXT,
  group_title  TEXT NOT NULL,
  selection    TEXT NOT NULL,
  odds_frac    TEXT,
  odds         REAL,
  scraped_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_title, selection)
);
`);

// SportingBet price boosts (2026-09-30), fed by oc-scraper/sportingbet-userscript.js. Unlike the
// page-scraped books above, the userscript reads Entain's own cds-api JSON (isPriceBoost=true), so
// each row arrives already structured — fixture, market and selection as separate fields plus the
// pre-boost price — keyed by SportingBet's own option id.
db.exec(`
CREATE TABLE IF NOT EXISTS sportingbet_boosts (
  option_id    TEXT PRIMARY KEY,
  fixture_id   TEXT,
  sport        TEXT,
  competition  TEXT,
  fixture      TEXT NOT NULL,
  start_time   TEXT,
  market       TEXT,
  selection    TEXT NOT NULL,
  was_odds     REAL,
  odds         REAL,
  scraped_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
`);


// New boost books (2026-12-08): LiveScore Bet / BarOne / 888sport price boosts, fed by their own
// Tampermonkey userscripts (oc-scraper/livescore-userscript.js, barone-userscript.js, 888-userscript.js).
// One shared table keyed by (bookie, option_id): fixture + market + selection structured like
// sportingbet_boosts, plus `legs` (JSON) for multi-leg boosts (bet builders / accas) and `was_odds`.
db.exec(`
CREATE TABLE IF NOT EXISTS newbook_boosts (
  bookie       TEXT NOT NULL,
  option_id    TEXT NOT NULL,
  fixture_id   TEXT,
  sport        TEXT,
  competition  TEXT,
  fixture      TEXT NOT NULL,
  start_time   TEXT,
  market       TEXT,
  selection    TEXT NOT NULL,
  was_odds     REAL,
  odds         REAL,
  legs         TEXT,
  url          TEXT,
  scraped_at   TEXT NOT NULL,
  PRIMARY KEY (bookie, option_id)
);
CREATE INDEX IF NOT EXISTS idx_newbook_boosts_bk ON newbook_boosts(bookie, scraped_at);
-- LiveScore Bet player markets (header/OTB goal, headed/OTB SOT) — same shape as betfred_props.
CREATE TABLE IF NOT EXISTS livescore_props (
  event        TEXT NOT NULL,
  sport        TEXT,
  competition  TEXT,
  kickoff      TEXT,
  market       TEXT NOT NULL,
  player       TEXT NOT NULL DEFAULT '',
  selection    TEXT NOT NULL,
  odds         REAL,
  url          TEXT,
  scraped_at   TEXT NOT NULL,
  PRIMARY KEY (event, market, player, selection)
);
CREATE INDEX IF NOT EXISTS idx_livescore_props_sport ON livescore_props(sport, scraped_at);
-- Virgin Bet player markets (2026-12-09): same shape/platform as LiveScore, scraped server-side via Oxylabs.
CREATE TABLE IF NOT EXISTS virginbet_props (
  event        TEXT NOT NULL,
  sport        TEXT,
  competition  TEXT,
  kickoff      TEXT,
  market       TEXT NOT NULL,
  player       TEXT NOT NULL DEFAULT '',
  selection    TEXT NOT NULL,
  odds         REAL,
  url          TEXT,
  scraped_at   TEXT NOT NULL,
  PRIMARY KEY (event, market, player, selection)
);
CREATE INDEX IF NOT EXISTS idx_virginbet_props_sport ON virginbet_props(sport, scraped_at);
`);

// Bet365 match-page markets (2026-11-16), fed by oc-scraper/bet365-userscript.js. The userscript is
// passive: it reads whatever markets are expanded on a Bet365 match page the user has open
// (odds-api.io only carries Bet365 darts ML/handicap/total legs, no checkout or bull markets).
// One row per price: player = the row/column entity (player name, or a line like "105.5"),
// '' when the market has none; selection = the outcome label ("2+", "Yes", "Over", a player name).
// Each ingest replaces the markets it carries for that event, so a pulled price disappears.
db.exec(`
CREATE TABLE IF NOT EXISTS bet365_props (
  event        TEXT NOT NULL,        -- 'Chris Dobey vs Martin Schindler'
  sport        TEXT,                 -- 'darts' | 'football' | other
  competition  TEXT,
  kickoff      TEXT,                 -- as shown, e.g. '17 Nov 20:10'
  market       TEXT NOT NULL,        -- 'Total 100+ Checkouts In Match'
  player       TEXT NOT NULL DEFAULT '',
  selection    TEXT NOT NULL,
  odds         REAL,
  url          TEXT,
  scraped_at   TEXT NOT NULL,
  PRIMARY KEY (event, market, player, selection)
);
CREATE INDEX IF NOT EXISTS idx_bet365_props_sport ON bet365_props(sport, scraped_at);
`);

// Betfred match-page markets (2026-11-17), same shape as bet365_props, fed by
// oc-scraper/betfred-userscript.js (Betfred's Akamai blocks the server). Darts Checkout tab:
// "Highest Checkout Score (100.5)" Over/Under ladder, "Highest <Player> Checkout 90.5" per player.
db.exec(`
CREATE TABLE IF NOT EXISTS betfred_props (
  event        TEXT NOT NULL,
  sport        TEXT,
  competition  TEXT,
  kickoff      TEXT,
  market       TEXT NOT NULL,
  player       TEXT NOT NULL DEFAULT '',
  selection    TEXT NOT NULL,
  odds         REAL,
  url          TEXT,
  scraped_at   TEXT NOT NULL,
  PRIMARY KEY (event, market, player, selection)
);
CREATE INDEX IF NOT EXISTS idx_betfred_props_sport ON betfred_props(sport, scraped_at);
`);
// BookieBashing darts detail-page rows (2026-11-17), fed by oc-scraper/bookiebashing-userscript.js:
// BB's own "X to win and over 180s" fairs (worked out in the page, not in its feed), handicap ladders etc.
// event = BB market id ('1.265608683', joins to darts/list id); market = row label with the player
// and line stripped; player = the player in the row; selection = 'Over <line>' / 'Value'; odds = BB fair.
db.exec(`
CREATE TABLE IF NOT EXISTS bb_darts_props (
  event        TEXT NOT NULL,
  sport        TEXT,
  competition  TEXT,
  kickoff      TEXT,
  market       TEXT NOT NULL,
  player       TEXT NOT NULL DEFAULT '',
  selection    TEXT NOT NULL,
  odds         REAL,
  url          TEXT,
  scraped_at   TEXT NOT NULL,
  PRIMARY KEY (event, market, player, selection)
);
CREATE INDEX IF NOT EXISTS idx_bb_darts_props_sport ON bb_darts_props(sport, scraped_at);
`);
// Paddy Power darts (2026-11-17): the "#WhatOddsPaddy - Featured" card (X to win & N+ 180s, both players N+ 180s,
// win + 180s + checkout combos — priced WITH correlation) and the "Boosts" card, scraped server-side from the
// open PP GraphQL by oc-scraper/scripts/paddypower_darts_scan.py. event = 'A vs B'; market = card name;
// selection = runner text; was_odds = the previous price (boost cards).
db.exec(`
CREATE TABLE IF NOT EXISTS pp_darts_props (
  event        TEXT NOT NULL,
  sport        TEXT,
  competition  TEXT,
  kickoff      TEXT,
  market       TEXT NOT NULL,
  player       TEXT NOT NULL DEFAULT '',
  selection    TEXT NOT NULL,
  odds         REAL,
  url          TEXT,
  scraped_at   TEXT NOT NULL,
  was_odds     REAL,
  PRIMARY KEY (event, market, player, selection)
);
CREATE INDEX IF NOT EXISTS idx_pp_darts_props_sport ON pp_darts_props(sport, scraped_at);
`);
// Sky Bet / Betfair Sportsbook darts boosts + combo cards, read by oc-scraper/skybf-darts-userscript.js (2026-12-11).
for (const t of ['sky_darts_props', 'bfsb_darts_props']) db.exec(`
CREATE TABLE IF NOT EXISTS ${t} (
  event TEXT NOT NULL, sport TEXT, competition TEXT, kickoff TEXT, market TEXT NOT NULL,
  player TEXT NOT NULL DEFAULT '', selection TEXT NOT NULL, odds REAL, url TEXT, scraped_at TEXT NOT NULL, was_odds REAL,
  PRIMARY KEY (event, market, player, selection)
);
`);
// Betfred Price Boosts carry a pre-boost "was" price (2026-11-17).
try { db.exec(`ALTER TABLE betfred_props ADD COLUMN was_odds REAL`); } catch (_) { /* already there */ }

// Same shape/reasoning as starsports_boosts above — DragonBet's "DragonBoosts" page
// (dragonbet.co.uk/sport-special/DragonBoosts) and PlanetSportBet's "Rocket Boosts" page
// (planetsportbet.com/sport-special/RocketBoosts) both confirmed live 2026-09-15 to run the
// same underlying platform too (identical SelectionsGroupLiItem/window.$appState). Two
// separate tables (not merged into starsports_boosts) for the same "keep each bookmaker's
// raw feed independently inspectable" reasoning as every other *_boosts table here.
// PlanetSportBet's page additionally carries horse-racing jockey "Enhanced Doubles" (e.g.
// "Jason Hart Double: Blake's Monarch (13:53) & Startling (16:23) Both To Win") — unlike
// PricedUp's, these don't name a track anywhere in the group title or selection text, which
// is why planetsportbet_horse_ev_scan.py has to resolve each leg by (horse name, local time)
// across every today's race rather than by track+time.
db.exec(`
CREATE TABLE IF NOT EXISTS dragonbet_boosts (
  sport        TEXT,
  group_title  TEXT NOT NULL,
  selection    TEXT NOT NULL,
  odds_frac    TEXT,
  odds         REAL,
  scraped_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_title, selection)
);
CREATE TABLE IF NOT EXISTS planetsportbet_boosts (
  sport        TEXT,
  group_title  TEXT NOT NULL,
  selection    TEXT NOT NULL,
  odds_frac    TEXT,
  odds         REAL,
  scraped_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_title, selection)
);
`);

// Bet Alerts sound alerts (2026-09-29): EV% at the moment a bet was ticked as placed, so a
// re-appearing placed bet only re-alerts once it's steamed 10+ points past it.
try { db.exec(`ALTER TABLE bet_alert_placed ADD COLUMN ev REAL`); } catch (e) { /* already exists */ }
// Per-user Bet Alerts sound on/off per tab — { edgeKey: bool }, missing key = on.
db.exec(`
CREATE TABLE IF NOT EXISTS user_bet_alert_sound (
  username   TEXT PRIMARY KEY,
  prefs      TEXT NOT NULL,
  updated_at TEXT
);
`);

// Discord bet alerts (2026-10-27) — see discord-alerts-poller.js. Each user can save up to two
// webhooks (slot 1 / slot 2, 2026-10-30), each with its own tabs and 'Confirmed lineups only'
// switch. The URL is never sent back to the browser; discord_hook_sent / discord_hook_seeded
// remember what each webhook has already posted so a bet posts once.
db.exec(`
CREATE TABLE IF NOT EXISTS discord_hooks (
  username       TEXT NOT NULL,
  slot           INTEGER NOT NULL,             -- 1 | 2
  url            TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'ok',   -- 'ok' | 'dead' (Discord said 401/403/404)
  last_error     TEXT,
  last_sent_at   TEXT,
  updated_at     TEXT,
  confirmed_only INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (username, slot)
);
-- Per webhook on/off per tab — { edgeKey: bool }, missing key = off.
CREATE TABLE IF NOT EXISTS discord_hook_tabs (
  username   TEXT NOT NULL,
  slot       INTEGER NOT NULL,
  prefs      TEXT NOT NULL,
  updated_at TEXT,
  PRIMARY KEY (username, slot)
);
CREATE TABLE IF NOT EXISTS discord_hook_sent (
  username TEXT NOT NULL,
  slot     INTEGER NOT NULL,
  edge     TEXT NOT NULL,
  bet_key  TEXT NOT NULL,
  odds     REAL,
  ev       REAL,
  sent_at  TEXT NOT NULL DEFAULT (datetime('now')),
  seen_day TEXT NOT NULL,
  PRIMARY KEY (username, slot, edge, bet_key)
);
-- A (user, slot, tab) row here means its first look has happened; missing = next look seeds silently.
CREATE TABLE IF NOT EXISTS discord_hook_seeded (
  username TEXT NOT NULL,
  slot     INTEGER NOT NULL,
  edge     TEXT NOT NULL,
  PRIMARY KEY (username, slot, edge)
);
`);
// One-off move of the single-webhook tables (2026-10-27 → 10-30) into slot 1. The old tables are
// renamed *_pre_slots rather than dropped, so this only ever runs once.
{
  const has = t => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t);
  if (has('user_discord_webhook')) {
    db.transaction(() => {
      const cols = db.prepare(`PRAGMA table_info(user_discord_webhook)`).all().map(c => c.name);
      const co = cols.includes('confirmed_only') ? 'confirmed_only' : '0';
      db.exec(`INSERT OR IGNORE INTO discord_hooks (username, slot, url, status, last_error, last_sent_at, updated_at, confirmed_only)
               SELECT username, 1, url, status, last_error, last_sent_at, updated_at, ${co} FROM user_discord_webhook`);
      db.exec(`ALTER TABLE user_discord_webhook RENAME TO user_discord_webhook_pre_slots`);
      if (has('user_bet_alert_discord')) {
        db.exec(`INSERT OR IGNORE INTO discord_hook_tabs (username, slot, prefs, updated_at) SELECT username, 1, prefs, updated_at FROM user_bet_alert_discord`);
        db.exec(`ALTER TABLE user_bet_alert_discord RENAME TO user_bet_alert_discord_pre_slots`);
      }
      if (has('discord_sent')) {
        db.exec(`INSERT OR IGNORE INTO discord_hook_sent (username, slot, edge, bet_key, odds, ev, sent_at, seen_day)
                 SELECT username, 1, edge, bet_key, odds, ev, sent_at, seen_day FROM discord_sent`);
        db.exec(`ALTER TABLE discord_sent RENAME TO discord_sent_pre_slots`);
      }
      if (has('discord_seeded')) {
        db.exec(`INSERT OR IGNORE INTO discord_hook_seeded (username, slot, edge) SELECT username, 1, edge FROM discord_seeded`);
        db.exec(`ALTER TABLE discord_seeded RENAME TO discord_seeded_pre_slots`);
      }
    })();
  }
}


module.exports = db;
