// discord-corners-bot.js
//
// Watches one Discord channel for Betfred corner bet-builder screenshots and books each one
// as a 'Corners' bet via the DO server. All the real work (parse, validate, book, dedupe,
// audit) is server-side in ledger-routes.js POST /discord-corners-book — this file is just a
// gateway relay that forwards the image URL and reacts to the message with the outcome.
//
// Behaviour:
//   - Toggle OFF (site): the bot does nothing — no reaction, no record.
//   - Toggle ON: live screenshots are booked as they arrive, AND on the flip-to-on the bot
//     catches up on every slip posted since the last one it reacted to (server sets
//     config.catchup_from; the bot works through it, then clears it).
//
// Runs as its own PM2 process on the DO box alongside server.js. Requires:
//   DISCORD_BOT_TOKEN            - bot token (Reset Token in the Discord dev portal)
//   LEDGER_API_KEY               - same value server.js uses (already set for the app)
//   DISCORD_CORNERS_ALLOWED_IDS  - optional; comma-separated Discord user IDs to accept
//   DISCORD_CORNERS_CHANNEL_ID   - optional; defaults to the corner-bets channel below
//   PORT                         - optional; the DO server port, defaults to 3000
const { Client, GatewayIntentBits } = require('discord.js');

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const KEY = process.env.LEDGER_API_KEY;
const CHANNEL_ID = process.env.DISCORD_CORNERS_CHANNEL_ID || '1347882651004047420';
const ALLOWED_IDS = (process.env.DISCORD_CORNERS_ALLOWED_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const BASE = `http://localhost:${process.env.PORT || 3000}/api/ledger`;

if (!TOKEN) { console.error('[discord-corners] DISCORD_BOT_TOKEN not set — exiting'); process.exit(1); }
if (!KEY) { console.error('[discord-corners] LEDGER_API_KEY not set — exiting'); process.exit(1); }

const EMOJI = { booked: '✅', skipped: '⚠️', error: '❌', duplicate: '🔁' };
const HDRS = { 'Content-Type': 'application/json', 'x-ledger-key': KEY };

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

client.once('ready', () => {
  console.log(`[discord-corners] logged in as ${client.user.tag}; watching channel ${CHANNEL_ID}`);
  setInterval(pollCatchup, 30000);
});
client.on('error', (e) => console.error('[discord-corners] client error:', e.message));

function isImage(att) {
  return (att.contentType || '').startsWith('image/') || /\.(png|jpe?g|webp)(\?|$)/i.test(att.name || att.url || '');
}
function fromAllowedSender(msg) {
  return !msg.author.bot && (!ALLOWED_IDS.length || ALLOWED_IDS.includes(msg.author.id));
}
async function getConfig() {
  try {
    const d = await (await fetch(`${BASE}/discord-corners-config`, { headers: HDRS })).json();
    return d && d.ok ? d : null;
  } catch (e) { return null; }
}

// Book one image and react to its message. Shared by the live handler and the catch-up.
async function processImage(msg, img) {
  try {
    const r = await fetch(`${BASE}/discord-corners-book`, {
      method: 'POST', headers: HDRS,
      body: JSON.stringify({ message_id: msg.id, channel_id: msg.channelId, image_url: img.url }),
    });
    const d = await r.json().catch(() => ({}));
    const status = d.status || 'error';
    console.log(`[discord-corners] msg ${msg.id} -> ${status}${d.note ? ' (' + d.note + ')' : ''}`);
    // disabled: never react. duplicate: already booked (and already has its ✅) — e.g. a catch-up
    // re-reaching a message the live handler just booked — so no extra reaction either.
    if (status === 'disabled' || status === 'duplicate') return;
    await msg.react(EMOJI[status] || '❓').catch(() => {});
    // On a successful booking the ✅ reaction is the only confirmation — no reply.
    // Skips/errors still get a reply since the reason (d.note) isn't conveyable by a reaction alone.
    if (status === 'skipped' || status === 'error') await msg.reply(`${EMOJI[status]} ${d.note || status}`).catch(() => {});
  } catch (e) {
    console.error('[discord-corners] book request failed:', e.message);
    await msg.react('❌').catch(() => {});
  }
}

// ---- live ----
client.on('messageCreate', async (msg) => {
  if (msg.channelId !== CHANNEL_ID) return;
  const images = [...msg.attachments.values()].filter(isImage);
  if (!images.length) return;
  console.log(`[discord-corners] image from ${msg.author.tag} (${msg.author.id})`);
  if (!fromAllowedSender(msg)) { console.log('[discord-corners] ignored — sender not allowed'); return; }
  const cfg = await getConfig();
  if (!cfg || !cfg.enabled || !cfg.account_id) return; // toggle off => nothing happens
  for (const img of images) await processImage(msg, img);
});

// ---- catch-up on flip-to-on ----
let catchingUp = false;
async function pollCatchup() {
  if (catchingUp) return;
  const cfg = await getConfig();
  if (!cfg || !cfg.enabled || !cfg.account_id || !cfg.catchup_from) return;
  catchingUp = true;
  let after = cfg.catchup_from;
  let processed = 0;
  try {
    const channel = await client.channels.fetch(CHANNEL_ID);
    for (let page = 0; page < 20; page++) {         // safety cap ~2000 messages
      const batch = await channel.messages.fetch({ after, limit: 100 });
      if (!batch.size) break;
      const asc = [...batch.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
      for (const m of asc) {
        if (!fromAllowedSender(m)) continue;
        for (const img of [...m.attachments.values()].filter(isImage)) { await processImage(m, img); processed++; }
      }
      after = asc[asc.length - 1].id;               // advance forward to the newest we just saw
      if (batch.size < 100) break;
    }
    console.log(`[discord-corners] catch-up done — processed ${processed} slip(s) since ${cfg.catchup_from}`);
  } catch (e) {
    console.error('[discord-corners] catch-up failed:', e.message);
  } finally {
    await fetch(`${BASE}/discord-corners-catchup-clear`, { method: 'POST', headers: HDRS }).catch(() => {});
    catchingUp = false;
  }
}

// ================== #WhatOddsPaddy bet365 checks (2026-12-10) ==================
// Posts each Paddy Power combo that is 5%+ EV vs Pinnacle and BookieBashing to the staff channel; staff REPLY
// with the bet365 bet builder screenshot. All the checking is server-side (wop-routes.js).
//   DISCORD_WOP_CHANNEL_ID - optional; defaults to the staff channel below
const wopChannelId = process.env.DISCORD_WOP_CHANNEL_ID || '1580654991843262514';
const WOP_EMOJI = { passed: '✅', failed: '❌', unreadable: '⚠️', unknown: '❓' };
let wopPosting = false;

const wopWhen = (iso) => new Date(iso).toLocaleString('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', minute: '2-digit' });
const wopText = (a) => [
  `**bet365 check needed** · ${a.home} v ${a.away} · ${wopWhen(a.kickoff)}`,
  a.legs.map(l => `• ${l}`).join('\n'),
  `Paddy Power **${a.ppOdds.toFixed(2)}** · Pinnacle ${a.pinFair.toFixed(2)} · BB ${a.bbFair.toFixed(2)}`,
  "Reply to this message with the bet365 bet builder screenshot, and type **each selection's own odds** in the same message, e.g. 2.10 1.53 1.38.",
  `<${a.url}>`,
].join('\n');

async function postWopAlerts() {
  if (wopPosting) return;
  wopPosting = true;
  try {
    const d = await (await fetch(`${BASE}/wop/pending`, { headers: HDRS })).json();
    if (!d.ok || (!d.alerts.length && !(d.changes || []).length)) return;
    const channel = await client.channels.fetch(wopChannelId);
    for (const c of (d.changes || []).slice(0, 5)) {   // reply on the original alert when its value goes or returns
      try {
        const alert = await channel.messages.fetch(c.message_id);
        await alert.reply(c.text);
      } catch (e) {
        console.error('[discord-wop] could not reply to a moved alert:', e.message);
        if (e.code !== 10008) continue;               // 10008 = the alert was deleted: stop retrying it
      }
      await fetch(`${BASE}/wop/moved`, { method: 'POST', headers: HDRS, body: JSON.stringify({ key: c.key, dropped: c.dropped }) });
    }
    for (const a of d.alerts.slice(0, 5)) {   // a few a minute, soonest kickoff first
      const sent = await channel.send(a.text || wopText(a));   // darts combos arrive pre-worded
      await fetch(`${BASE}/wop/posted`, { method: 'POST', headers: HDRS, body: JSON.stringify({ key: a.key, message_id: sent.id }) });
    }
  } catch (e) {
    console.error('[discord-wop] posting alerts failed:', e.message);
  } finally {
    wopPosting = false;
  }
}

client.once('ready', () => {
  console.log(`[discord-wop] watching channel ${wopChannelId}`);
  setInterval(postWopAlerts, 60000);
});

// ✅/❌ on the original alert, so the channel shows at a glance what has been checked. A re-sent
// screenshot can change the verdict, so the bot's own opposite mark comes off first.
async function markAlert(channel, alertId, emoji) {
  try {
    const alert = await channel.messages.fetch(alertId);
    const other = emoji === WOP_EMOJI.passed ? WOP_EMOJI.failed : WOP_EMOJI.passed;
    await alert.reactions.cache.get(other)?.users.remove(client.user.id);
    await alert.react(emoji);
  } catch (e) {
    console.error('[discord-wop] could not mark the alert:', e.message);
  }
}

client.on('messageCreate', async (msg) => {
  if (msg.channelId !== wopChannelId || msg.author.bot) return;
  const images = [...msg.attachments.values()].filter(isImage);
  if (!images.length) return;
  const alertId = msg.reference && msg.reference.messageId;
  if (!alertId) { await msg.reply('❓ Reply to the bet alert with the screenshot, so I know which bet it is.').catch(() => {}); return; }
  try {
    const r = await fetch(`${BASE}/wop/screenshot`, { method: 'POST', headers: HDRS,
      body: JSON.stringify({ alert_message_id: alertId, image_url: images[0].url, posted_by: msg.author.username, text: msg.content }) });
    const d = await r.json();
    console.log(`[discord-wop] ${msg.author.tag}: ${d.status} (${d.note})`);
    await msg.react(WOP_EMOJI[d.status] || '❓').catch(() => {});
    await msg.reply(`${WOP_EMOJI[d.status] || '❓'} ${d.note || d.error}`).catch(() => {});
    if (d.status === 'passed' || d.status === 'failed') await markAlert(msg.channel, alertId, WOP_EMOJI[d.status]);
  } catch (e) {
    console.error('[discord-wop] screenshot check failed:', e.message);
    await msg.reply('⚠️ The check failed on the server. Send it again in a minute.').catch(() => {});
  }
});

client.login(TOKEN);

// ================== GROSVENOR (Outliers channel) ==================
// Same toggle/account/catch-up flow as the corners above, against /discord-grosvenor-*. Each
// Grosvenor slip screenshot is paired with the user's "2.21 bb, 2.38 next best, C104 £20" text, taken
// from (in order): the image message's own text, the sender's message just before it, or the
// sender's message just after it (waits up to ~90s live). A text is only ever used once.
//   DISCORD_GROSVENOR_CHANNEL_ID - optional; defaults to the #outliers channel under
//                                  "Important". (The server has another, older text channel also
//                                  named "outliers" — a by-name lookup picked that one on
//                                  2026-10-03, so the id is fixed instead.)
const grosChannelId = process.env.DISCORD_GROSVENOR_CHANNEL_ID || '1473670417427202272';
const claimedTexts = new Set();

client.once('ready', () => {
  console.log(`[discord-grosvenor] watching channel ${grosChannelId}`);
  setInterval(pollGrosCatchup, 30000);
});

// bb / next-best text, or one naming the account(s) + stake(s) the slip went on ("C104 £20").
const isBbText = (s) => /\d/.test(s || '') && /\bbb\b|next\s*best|\bnb\b|\b[a-z]\d{3}\b/i.test(s || '');
const hasImage = (m) => [...m.attachments.values()].some(isImage);
const usableText = (m, author) => m && m.author.id === author && !hasImage(m) && !claimedTexts.has(m.id) && isBbText(m.content);

async function getGrosConfig() {
  try {
    const d = await (await fetch(`${BASE}/discord-grosvenor-config`, { headers: HDRS })).json();
    return d && d.ok ? d : null;
  } catch (e) { return null; }
}

async function findBbText(msg, live) {
  if (isBbText(msg.content)) return msg.content;
  const author = msg.author.id;
  const near = (m) => Math.abs(m.createdTimestamp - msg.createdTimestamp) < 10 * 60 * 1000;
  try {
    const before = (await msg.channel.messages.fetch({ before: msg.id, limit: 1 })).first();
    if (usableText(before, author) && near(before)) { claimedTexts.add(before.id); return before.content; }
    // Live, the follow-up text may not exist yet — look a few times before giving up.
    for (let i = 0; i < (live ? 6 : 1); i++) {
      if (i) await new Promise(r => setTimeout(r, 15000));
      const after = [...(await msg.channel.messages.fetch({ after: msg.id, limit: 5 })).values()]
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .filter(m => m.author.id === author);
      const next = after[0];
      if (next && hasImage(next)) break;             // next slip arrived first — no text for this one
      if (usableText(next, author) && near(next)) { claimedTexts.add(next.id); return next.content; }
    }
  } catch (e) { console.error('[discord-grosvenor] text lookup failed:', e.message); }
  return null;
}

async function processGrosMessage(msg, live) {
  const images = [...msg.attachments.values()].filter(isImage);
  const text = await findBbText(msg, live);
  for (let i = 0; i < images.length; i++) {
    const key = i ? `${msg.id}:${i}` : msg.id;
    try {
      const r = await fetch(`${BASE}/discord-grosvenor-book`, {
        method: 'POST', headers: HDRS,
        body: JSON.stringify({ message_id: key, channel_id: msg.channelId, image_url: images[i].url, text }),
      });
      const d = await r.json().catch(() => ({}));
      const status = d.status || 'error';
      console.log(`[discord-grosvenor] msg ${key} -> ${status}${d.note ? ' (' + d.note + ')' : ''}`);
      if (status === 'disabled' || status === 'duplicate') return; // duplicate = already ✅'d
      await msg.react(EMOJI[status] || '❓').catch(() => {});
      if (status === 'skipped' || status === 'error' || (status === 'booked' && d.note)) {
        await msg.reply(`${status === 'booked' ? '⚠️' : EMOJI[status]} ${d.note || status}`).catch(() => {});
      }
    } catch (e) {
      console.error('[discord-grosvenor] book request failed:', e.message);
      await msg.react('❌').catch(() => {});
    }
  }
}

// Serialise so text claims happen in posting order.
let grosQueue = Promise.resolve();
client.on('messageCreate', (msg) => {
  if (!grosChannelId || msg.channelId !== grosChannelId) return;
  if (!hasImage(msg) || !fromAllowedSender(msg)) return;
  grosQueue = grosQueue.then(async () => {
    const cfg = await getGrosConfig();
    if (!cfg || !cfg.enabled) return; // accounts come from the message text now
    await processGrosMessage(msg, true);
  }).catch(e => console.error('[discord-grosvenor] live error:', e.message));
});

let grosCatchingUp = false;
async function pollGrosCatchup() {
  if (grosCatchingUp || !grosChannelId) return;
  const cfg = await getGrosConfig();
  if (!cfg || !cfg.enabled || !cfg.catchup_from) return;
  grosCatchingUp = true;
  let after = cfg.catchup_from, processed = 0;
  try {
    const channel = await client.channels.fetch(grosChannelId);
    for (let page = 0; page < 20; page++) {
      const batch = await channel.messages.fetch({ after, limit: 100 });
      if (!batch.size) break;
      const asc = [...batch.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
      for (const m of asc) {
        if (!fromAllowedSender(m) || !hasImage(m)) continue;
        await (grosQueue = grosQueue.then(() => processGrosMessage(m, false)));
        processed++;
      }
      after = asc[asc.length - 1].id;
      if (batch.size < 100) break;
    }
    console.log(`[discord-grosvenor] catch-up done — processed ${processed} message(s) since ${cfg.catchup_from}`);
  } catch (e) {
    console.error('[discord-grosvenor] catch-up failed:', e.message);
  } finally {
    await fetch(`${BASE}/discord-grosvenor-catchup-clear`, { method: 'POST', headers: HDRS }).catch(() => {});
    grosCatchingUp = false;
  }
}
