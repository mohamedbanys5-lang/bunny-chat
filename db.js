const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'bunny.db');
const SECRET_PATH = path.join(DATA_DIR, '.secret');

function loadSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
    return process.env.SESSION_SECRET;
  }
  if (fs.existsSync(SECRET_PATH)) {
    return fs.readFileSync(SECRET_PATH, 'utf8').trim();
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SECRET_PATH, secret, { mode: 0o600 });
  return secret;
}

const SESSION_SECRET = loadSecret();

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    bio TEXT NOT NULL DEFAULT 'متاح على BUNNY 🐰',
    avatar_color TEXT NOT NULL,
    avatar_url TEXT,
    is_bot INTEGER NOT NULL DEFAULT 0,
    last_seen TEXT NOT NULL DEFAULT (datetime('now')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    is_group INTEGER NOT NULL DEFAULT 0,
    title TEXT,
    avatar_color TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS chat_members (
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member',
    pinned INTEGER NOT NULL DEFAULT 0,
    fav INTEGER NOT NULL DEFAULT 0,
    last_read_message_id INTEGER NOT NULL DEFAULT 0,
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (chat_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL DEFAULT 'text',
    text TEXT,
    media_url TEXT,
    media_name TEXT,
    media_duration TEXT,
    reply_to_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    reactions_json TEXT NOT NULL DEFAULT '{}',
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, id);
  CREATE INDEX IF NOT EXISTS idx_chat_members_user ON chat_members(user_id);

  CREATE TABLE IF NOT EXISTS stories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL DEFAULT 'text',
    text TEXT,
    emoji TEXT DEFAULT '🐰',
    bg TEXT DEFAULT 'linear-gradient(145deg,#0f766e,#115e59)',
    media_url TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    caller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    callee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    call_type TEXT NOT NULL DEFAULT 'voice',
    status TEXT NOT NULL DEFAULT 'missed',
    duration_sec INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// ==================== PASSWORD & TOKEN HELPERS ====================
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, keyHex] = stored.split(':');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derived = crypto.scryptSync(String(password), salt, 64);
  if (keyBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(keyBuf, derived);
}

function createToken(user) {
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id,
      u: user.username,
      iat: Date.now(),
      exp: Date.now() + 1000 * 60 * 60 * 24 * 30 // 30 days
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

const AVATAR_COLORS = [
  'linear-gradient(135deg,#10b981,#047857)',
  'linear-gradient(135deg,#f472b6,#db2777)',
  'linear-gradient(135deg,#38bdf8,#0284c7)',
  'linear-gradient(135deg,#fb923c,#ea580c)',
  'linear-gradient(135deg,#a78bfa,#6366f1)',
  'linear-gradient(135deg,#fbbf24,#d97706)',
  'linear-gradient(135deg,#2dd4bf,#0f766e)'
];

function randomAvatarColor(seedStr = '') {
  if (!seedStr) return AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
  let hash = 0;
  for (let i = 0; i < seedStr.length; i++) hash = (hash * 31 + seedStr.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function sanitizeUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    bio: u.bio,
    avatarColor: u.avatar_color,
    avatarUrl: u.avatar_url || null,
    isBot: Boolean(u.is_bot),
    lastSeen: u.last_seen
  };
}

// ==================== SEED OFFICIAL BUNNY WELCOME BOT ====================
function ensureBunnyBot() {
  let bot = db.prepare('SELECT * FROM users WHERE username = ?').get('bunny');
  if (!bot) {
    const res = db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, bio, avatar_color, avatar_url, is_bot)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      )
      .run(
        'bunny',
        'BUNNY الرسمي',
        hashPassword(crypto.randomBytes(32).toString('hex')),
        'حساب الترحيب والمساعدة لتطبيق BUNNY 🐰',
        'linear-gradient(135deg,#16d19c,#0a7a62)',
        '/icons/bunny-logo.png'
      );
    bot = db.prepare('SELECT * FROM users WHERE id = ?').get(res.lastInsertRowid);
  }
  return bot;
}

const BUNNY_BOT = ensureBunnyBot();

function createWelcomeChat(userId) {
  const existing = db
    .prepare(
      `SELECT c.id FROM chats c
       JOIN chat_members m1 ON m1.chat_id = c.id AND m1.user_id = ?
       JOIN chat_members m2 ON m2.chat_id = c.id AND m2.user_id = ?
       WHERE c.is_group = 0`
    )
    .get(userId, BUNNY_BOT.id);
  if (existing) return existing.id;

  const chatRes = db
    .prepare(`INSERT INTO chats (is_group, created_by) VALUES (0, ?)`)
    .run(BUNNY_BOT.id);
  const chatId = Number(chatRes.lastInsertRowid);
  db.prepare(`INSERT INTO chat_members (chat_id, user_id) VALUES (?, ?)`).run(chatId, BUNNY_BOT.id);
  db.prepare(`INSERT INTO chat_members (chat_id, user_id, pinned) VALUES (?, ?, 1)`).run(chatId, userId);

  db.prepare(
    `INSERT INTO messages (chat_id, sender_id, type, text)
     VALUES (?, ?, 'text', ?)`
  ).run(
    chatId,
    BUNNY_BOT.id,
    'أهلاً بك في BUNNY! 🐰✨\nده حسابك الحقيقي وشغال بالوقت الفعلي. تقدر تجرب تبعت رسالة نصية أو صورة أو رسالة صوتية هنا — أو اضغط زر (+) لإنشاء محادثة أو مجموعة مع أي شخص سجّل في التطبيق!'
  );
  return chatId;
}

function getMessageById(id) {
  const m = db
    .prepare(
      `SELECT m.*, u.display_name AS sender_name, u.username AS sender_username,
              u.avatar_color AS sender_color, u.avatar_url AS sender_avatar_url, u.is_bot AS sender_is_bot
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.id = ?`
    )
    .get(id);
  if (!m) return null;
  return formatMessage(m);
}

function formatMessage(m) {
  let reactions = {};
  try {
    reactions = JSON.parse(m.reactions_json || '{}');
  } catch {
    reactions = {};
  }
  let replyTo = null;
  if (m.reply_to_id) {
    const r = db
      .prepare(
        `SELECT m.id, m.type, m.text, m.deleted, u.display_name AS sender_name
         FROM messages m JOIN users u ON u.id = m.sender_id
         WHERE m.id = ?`
      )
      .get(m.reply_to_id);
    if (r) {
      replyTo = {
        id: r.id,
        senderName: r.sender_name,
        text: r.deleted
          ? 'تم حذف هذه الرسالة'
          : r.type === 'text'
            ? r.text
            : r.type === 'voice'
              ? 'رسالة صوتية'
              : r.type === 'image'
                ? 'صورة'
                : 'ملف مرفق'
      };
    }
  }
  return {
    id: m.id,
    chatId: m.chat_id,
    senderId: m.sender_id,
    senderName: m.sender_name,
    senderUsername: m.sender_username,
    senderColor: m.sender_color,
    senderAvatarUrl: m.sender_avatar_url || null,
    type: m.deleted ? 'deleted' : m.type,
    text: m.deleted ? '' : m.text || '',
    mediaUrl: m.deleted ? null : m.media_url || null,
    mediaName: m.deleted ? null : m.media_name || null,
    mediaDuration: m.deleted ? null : m.media_duration || null,
    replyTo,
    reactions,
    deleted: Boolean(m.deleted),
    createdAt: m.created_at
  };
}

function getChatSummaryForUser(chatId, userId) {
  const c = db
    .prepare(
      `SELECT c.*, cm.pinned, cm.fav, cm.last_read_message_id
       FROM chats c
       JOIN chat_members cm ON cm.chat_id = c.id AND cm.user_id = ?
       WHERE c.id = ?`
    )
    .get(userId, chatId);
  if (!c) return null;

  const members = db
    .prepare(
      `SELECT u.id, u.username, u.display_name, u.bio, u.avatar_color, u.avatar_url, u.is_bot, u.last_seen, cm.last_read_message_id
       FROM chat_members cm
       JOIN users u ON u.id = cm.user_id
       WHERE cm.chat_id = ?`
    )
    .all(chatId);

  const otherMembers = members.filter((m) => m.id !== userId);
  const peer = !c.is_group ? otherMembers[0] || members[0] : null;

  const lastRow = db
    .prepare(
      `SELECT m.*, u.display_name AS sender_name, u.username AS sender_username,
              u.avatar_color AS sender_color, u.avatar_url AS sender_avatar_url
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.chat_id = ?
       ORDER BY m.id DESC
       LIMIT 1`
    )
    .get(chatId);

  const unreadRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM messages
       WHERE chat_id = ? AND id > ? AND sender_id != ? AND deleted = 0`
    )
    .get(chatId, c.last_read_message_id || 0, userId);

  // Determine max read message id among other members (for double-tick read receipts)
  const peerMaxRead = otherMembers.length
    ? Math.max(...otherMembers.map((m) => m.last_read_message_id || 0))
    : 0;

  return {
    id: c.id,
    isGroup: Boolean(c.is_group),
    title: c.is_group ? c.title || 'مجموعة' : peer ? peer.display_name : 'محادثة',
    avatarColor: c.is_group ? c.avatar_color || AVATAR_COLORS[2] : peer ? peer.avatar_color : AVATAR_COLORS[0],
    avatarUrl: c.is_group ? null : peer ? peer.avatar_url || null : null,
    peerId: peer ? peer.id : null,
    peerUsername: peer ? peer.username : null,
    peerBio: peer ? peer.bio : null,
    peerIsBot: peer ? Boolean(peer.is_bot) : false,
    peerLastSeen: peer ? peer.last_seen : null,
    memberIds: members.map((m) => m.id),
    memberCount: members.length,
    pinned: Boolean(c.pinned),
    fav: Boolean(c.fav),
    unread: unreadRow ? unreadRow.cnt : 0,
    peerMaxReadId: peerMaxRead,
    lastMessage: lastRow ? formatMessage(lastRow) : null,
    updatedAt: lastRow ? lastRow.created_at : c.updated_at
  };
}

function getUserChats(userId) {
  const rows = db
    .prepare(`SELECT chat_id FROM chat_members WHERE user_id = ?`)
    .all(userId);
  const chats = rows
    .map((r) => getChatSummaryForUser(r.chat_id, userId))
    .filter(Boolean);
  chats.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const ta = a.updatedAt || '';
    const tb = b.updatedAt || '';
    return tb.localeCompare(ta);
  });
  return chats;
}

module.exports = {
  db,
  BUNNY_BOT,
  hashPassword,
  verifyPassword,
  createToken,
  verifyToken,
  randomAvatarColor,
  sanitizeUser,
  createWelcomeChat,
  getMessageById,
  formatMessage,
  getChatSummaryForUser,
  getUserChats
};
