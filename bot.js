// bot.js
require('dotenv').config();
const { Client, GatewayIntentBits, Partials } = require('discord.js');
const express = require('express');
const bodyParser = require('body-parser');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const path = require('path');

// Config from env
const TOKEN = process.env.BOT_TOKEN;
const ADMIN_ROLE_NAME = process.env.ADMIN_ROLE_NAME || 'Admin';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'change-me';
const ROLE_ON_REDEEM = process.env.ROLE_ON_REDEEM || null; // optional Discord role ID
const PORT = parseInt(process.env.PORT, 10) || 3000;
const DB_FILE = path.join(__dirname, 'keys.db');

// --- Database setup ---
const db = new Database(DB_FILE);
db.exec(`
CREATE TABLE IF NOT EXISTS keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT UNIQUE,
  meta TEXT,
  created_at INTEGER,
  expires_at INTEGER,
  redeemed_by TEXT,
  redeemed_at INTEGER
);
`);
const insertKeyStmt = db.prepare('INSERT INTO keys (key, meta, created_at, expires_at) VALUES (?, ?, ?, ?)');
const getKeyStmt = db.prepare('SELECT * FROM keys WHERE key = ?');
const redeemKeyStmt = db.prepare('UPDATE keys SET redeemed_by = ?, redeemed_at = ? WHERE key = ? AND redeemed_at IS NULL');
const listAllStmt = db.prepare('SELECT * FROM keys ORDER BY id DESC LIMIT ?');
const listUnusedStmt = db.prepare('SELECT * FROM keys WHERE redeemed_at IS NULL ORDER BY id DESC LIMIT ?');

// --- Helpers ---
function generateKey(bytes = 8) {
  const raw = crypto.randomBytes(bytes).toString('hex').toUpperCase();
  // make groups of 4 like XXXX-XXXX-XXXX-XXXX
  return raw.match(/.{1,4}/g).slice(0, 4).join('-');
}

function createKeys(count = 1, meta = '', ttlSeconds = 0) {
  const now = Date.now();
  const created = [];
  for (let i = 0; i < count; i++) {
    let k;
    do {
      k = generateKey(8);
    } while (getKeyStmt.get(k));
    const expiresAt = ttlSeconds > 0 ? now + ttlSeconds * 1000 : null;
    insertKeyStmt.run(k, meta, now, expiresAt);
    created.push(k);
  }
  return created;
}

// --- Discord bot setup ---
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  partials: [Partials.Channel]
});

client.once('ready', () => {
  console.log(`Bot ready: ${client.user.tag}`);
});

// Admin check: role name OR Administrator permission
function isAdmin(member) {
  if (!member) return false;
  if (member.permissions && member.permissions.has('Administrator')) return true;
  if (member.roles && member.roles.cache.some(r => r.name === ADMIN_ROLE_NAME)) return true;
  return false;
}

// Simple prefix commands
const PREFIX = '!';

client.on('messageCreate', async (msg) => {
  if (msg.author.bot) return;
  if (!msg.content.startsWith(PREFIX)) return;

  const args = msg.content.slice(PREFIX.length).trim().split(/\s+/);
  const cmd = args.shift().toLowerCase();

  // !genkeys <count> [ttlSeconds] [meta...]
  if (cmd === 'genkeys' || cmd === 'gen') {
    if (!isAdmin(msg.member)) return msg.reply('You need admin permissions or the admin role.');
    const count = Math.min(Math.max(parseInt(args[0]) || 1, 1), 500);
    const ttl = parseInt(args[1]) || 0;
    const meta = args.slice(ttl ? 2 : 1).join(' ') || '';
    try {
      const keys = createKeys(count, meta, ttl);
      await msg.author.send(`Created ${keys.length} keys (meta="${meta}", ttl=${ttl}):\n\`\`\`\n${keys.join('\n')}\n\`\`\``);
      return msg.reply(`✅ Created ${keys.length} keys and sent them to your DMs.`);
    } catch (err) {
      console.error('createKeys error', err);
      return msg.reply('Error creating keys.');
    }
  }

  // !listkeys [limit]
  if (cmd === 'listkeys') {
    if (!isAdmin(msg.member)) return msg.reply('You need admin permissions or the admin role.');
    const limit = Math.min(Math.max(parseInt(args[0]) || 50, 1), 500);
    const rows = listAllStmt.all(limit);
    if (!rows.length) return msg.reply('No keys in DB.');
    let out = rows.map(r => `${r.id} ${r.key} ${r.redeemed_at ? '(USED)' : '(UNUSED)'} ${r.expires_at ? '- Expires: ' + new Date(r.expires_at).toLocaleString() : ''} ${r.meta ? '- ' + r.meta : ''}`).join('\n');
    if (out.length > 1900) {
      // send as file
      await msg.author.send({ files: [{ attachment: Buffer.from(out, 'utf8'), name: 'keys.txt' }]});
      return msg.reply('Sent keys to DMs (attached).');
    } else {
      await msg.author.send('Keys:\n' + '```' + out + '```');
      return msg.reply('Sent keys to your DMs.');
    }
  }

  // !redeem <KEY>
  if (cmd === 'redeem') {
    const key = args[0];
    if (!key) return msg.reply('Usage: `!redeem <KEY>`');
    const row = getKeyStmt.get(key);
    if (!row) return msg.reply('❌ Key not found.');
    if (row.expires_at && Date.now() > row.expires_at) return msg.reply('❌ Key expired.');
    if (row.redeemed_at) return msg.reply(`❌ Key already redeemed by <@${row.redeemed_by}> at ${new Date(row.redeemed_at).toLocaleString()}`);
    const now = Date.now();
    const res = redeemKeyStmt.run(msg.author.id, now, key);
    if (res.changes === 1) {
      msg.reply('✅ Key redeemed successfully! If you expected an item/role, contact an admin.');
      // optionally grant role if configured
      if (ROLE_ON_REDEEM && msg.member && msg.member.roles) {
        try {
          await msg.member.roles.add(ROLE_ON_REDEEM);
        } catch (err) {
          console.warn('failed to add role on redeem', err);
        }
      }
    } else {
      msg.reply('❌ Failed to redeem (maybe someone just used it).');
    }
    return;
  }

  // !countkeys
  if (cmd === 'countkeys') {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM keys').get();
    return msg.reply(`Total keys in DB: ${row.cnt}`);
  }

  if (cmd === 'help') {
    return msg.reply(
      '**Key Bot commands**\n' +
      '`!genkeys <count> [ttlSeconds] [meta]` - (admin) generate keys and receive in DM\n' +
      '`!listkeys [limit]` - (admin) DM list of keys\n' +
      '`!redeem <KEY>` - (user) redeem a key\n' +
      '`!countkeys` - show total keys\n'
    );
  }
});

// --- Express webhook for auto-issuing keys (POST /webhook)
// Expects JSON: { discord_id: "123456", meta: "order#123", ttl: 3600 }
// HMAC-SHA256 using WEBHOOK_SECRET over raw body is used for auth (header 'x-signature')
const app = express();
// keep raw body for signature check
app.use(bodyParser.json({
  verify: function (req, res, buf) {
    req.rawBody = buf;
  }
}));

function verifySignature(rawBody, signature) {
  if (!signature) return false;
  const hmac = crypto.createHmac('sha256', WEBHOOK_SECRET);
  hmac.update(rawBody);
  const digest = 'sha256=' + hmac.digest('hex');
  // constant-time compare
  return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(signature));
}

app.post('/webhook', async (req, res) => {
  const sig = req.get('x-signature') || '';
  if (!verifySignature(req.rawBody, sig)) {
    return res.status(403).json({ error: 'Invalid signature' });
  }

  const { discord_id, meta = '', ttl = 0 } = req.body;
  if (!discord_id) return res.status(400).json({ error: 'discord_id required' });

  try {
    const keys = createKeys(1, meta, parseInt(ttl) || 0);
    const key = keys[0];
    // DM the buyer if possible
    try {
      const user = await client.users.fetch(discord_id);
      await user.send(`Thanks for your purchase! Here is your key:\n\`\`\`\n${key}\n\`\`\`\nMeta: ${meta}`);
    } catch (err) {
      console.warn('failed to DM user', discord_id, err);
    }
    return res.json({ success: true, key });
  } catch (err) {
    console.error('webhook create key error', err);
    return res.status(500).json({ error: 'server error' });
  }
});

// start express after bot is logged in
client.login(TOKEN).then(() => {
  app.listen(PORT, () => {
    console.log(`Webhook server running on port ${PORT}`);
  });
}).catch(err => {
  console.error('Login failed', err);
});
