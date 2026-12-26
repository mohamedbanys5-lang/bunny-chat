const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const multer = require('multer');
const { Server } = require('socket.io');

const {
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
} = require('./db');

const PORT = Number(process.env.PORT) || 3000;
const UPLOADS_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: false },
  maxHttpBufferSize: 2 * 1024 * 1024
});

app.use(express.json({ limit: '1mb' }));

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// Static assets & safe uploads
app.use('/uploads', express.static(UPLOADS_DIR, { fallthrough: false, maxAge: '7d' }));
app.use(express.static(path.join(__dirname, 'public')));

// ==================== MULTER UPLOAD CONFIG ====================
const ALLOWED_MIMES = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['audio/webm', '.webm'],
  ['audio/ogg', '.ogg'],
  ['audio/mp4', '.m4a'],
  ['audio/mpeg', '.mp3'],
  ['audio/wav', '.wav'],
  ['audio/x-m4a', '.m4a'],
  ['application/pdf', '.pdf']
]);

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, UPLOADS_DIR),
  filename: (_, file, cb) => {
    const baseMime = (file.mimetype || '').split(';')[0].trim().toLowerCase();
    const ext = ALLOWED_MIMES.get(baseMime) || '.bin';
    cb(null, `${Date.now()}-${crypto.randomUUID()}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_, file, cb) => {
    const baseMime = (file.mimetype || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_MIMES.has(baseMime)) {
      return cb(new Error('نوع الملف غير مدعوم'));
    }
    cb(null, true);
  }
});

// ==================== AUTH MIDDLEWARE ====================
function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: 'يرجى تسجيل الدخول أولاً' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
  if (!user) return res.status(401).json({ error: 'الحساب غير موجود' });
  req.user = user;
  next();
}

// ==================== ONLINE PRESENCE MAP ====================
// userId -> Set<socketId>
const onlineSockets = new Map();

function getOnlineUserIds() {
  const ids = [BUNNY_BOT.id];
  for (const [uid, set] of onlineSockets.entries()) {
    if (set.size > 0 && uid !== BUNNY_BOT.id) ids.push(uid);
  }
  return ids;
}

function broadcastPresence() {
  io.emit('presence:update', { onlineUserIds: getOnlineUserIds() });
}

function emitToUser(userId, event, data) {
  const set = onlineSockets.get(userId);
  if (!set) return;
  for (const sid of set) {
    io.to(sid).emit(event, data);
  }
}

function getChatMemberIds(chatId) {
  return db
    .prepare('SELECT user_id FROM chat_members WHERE chat_id = ?')
    .all(chatId)
    .map((r) => r.user_id);
}

// Smart friendly reply when testing chat with BUNNY Official bot
const BOT_REPLIES = [
  'رسالتك وصلت السيرفر وتحفظت في قاعدة البيانات! 🐰✨ لو عايز تجرب محادثة حقيقية بين شخصين، افتح نافذة تصفح خفي (أو موبايل تاني) وسجّل حساب جديد وابعت لنفسك رسالة!',
  'حلو جداً! جرب كمان تبعت صورة 📷 أو تسجل رسالة صوتية حقيقية من زر المايك 🎤',
  'ممتاز! كل الرسائل والحالات هنا شغالة بـ WebSockets بالوقت الفعلي ⚡',
  'أهلاً بيك في BUNNY! اضغط زر (+) فوق عشان تبدأ محادثة خاصة أو مجموعة مع أي مستخدم مسجّل.'
];

function maybeBotReply(chatId, senderId, incomingMsg) {
  const members = getChatMemberIds(chatId);
  if (members.length !== 2 || !members.includes(BUNNY_BOT.id) || senderId === BUNNY_BOT.id) return;

  io.to(`chat:${chatId}`).emit('typing:start', { chatId, userId: BUNNY_BOT.id, displayName: BUNNY_BOT.display_name });
  setTimeout(() => {
    io.to(`chat:${chatId}`).emit('typing:stop', { chatId, userId: BUNNY_BOT.id });
    const text = incomingMsg.type === 'image'
      ? 'وصلتني الصورة وحُفظت على السيرفر! 🔥 تقدر تشوفها حتى لو عملت Refresh.'
      : incomingMsg.type === 'voice'
        ? 'سمعت رسالتك الصوتية! المايك والتسجيل شغالين تمام 🎤✅'
        : BOT_REPLIES[Math.floor(Math.random() * BOT_REPLIES.length)];

    const r = db
      .prepare(`INSERT INTO messages (chat_id, sender_id, type, text) VALUES (?, ?, 'text', ?)`)
      .run(chatId, BUNNY_BOT.id, text);
    db.prepare(`UPDATE chats SET updated_at = datetime('now') WHERE id = ?`).run(chatId);
    const botMsg = getMessageById(Number(r.lastInsertRowid));
    io.to(`chat:${chatId}`).emit('message:new', botMsg);
    emitToUser(senderId, 'chat:updated', getChatSummaryForUser(chatId, senderId));
  }, 1100);
}

// ==================== REST API: HEALTH ====================
app.get('/api/health', (_, res) => {
  res.json({ ok: true, app: 'BUNNY Chat', onlineCount: getOnlineUserIds().length });
});

// ==================== REST API: AUTH ====================
app.post('/api/auth/register', (req, res) => {
  try {
    const rawUser = String(req.body.username || '').trim().toLowerCase();
    const displayName = String(req.body.displayName || '').trim();
    const password = String(req.body.password || '');

    if (!/^[a-z0-9._]{3,24}$/.test(rawUser)) {
      return res.status(400).json({ error: 'اسم المستخدم يجب أن يكون 3-24 حرفاً إنجليزياً أو أرقاماً بدون مسافات' });
    }
    if (displayName.length < 2 || displayName.length > 40) {
      return res.status(400).json({ error: 'الاسم الظاهر يجب أن يكون بين حرفين و 40 حرفاً' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'كلمة المرور يجب أن لا تقل عن 6 أحرف' });
    }

    const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(rawUser);
    if (exists) {
      return res.status(409).json({ error: 'اسم المستخدم مستخدم بالفعل، جرّب اسماً آخر' });
    }

    const result = db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, avatar_color)
         VALUES (?, ?, ?, ?)`
      )
      .run(rawUser, displayName, hashPassword(password), randomAvatarColor(rawUser));

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
    createWelcomeChat(user.id);

    const token = createToken(user);
    res.status(201).json({ token, user: sanitizeUser(user) });
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء إنشاء الحساب' });
  }
});

app.post('/api/auth/login', (req, res) => {
  try {
    const rawUser = String(req.body.username || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(rawUser);
    if (!user || user.is_bot || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
    }

    db.prepare(`UPDATE users SET last_seen = datetime('now') WHERE id = ?`).run(user.id);
    const token = createToken(user);
    res.json({ token, user: sanitizeUser(user) });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء تسجيل الدخول' });
  }
});

app.get('/api/auth/me', authMiddleware, (req, res) => {
  res.json({ user: sanitizeUser(req.user), onlineUserIds: getOnlineUserIds() });
});

app.put('/api/profile', authMiddleware, (req, res) => {
  const displayName = String(req.body.displayName || '').trim();
  const bio = String(req.body.bio || '').trim().slice(0, 120);
  if (displayName.length < 2 || displayName.length > 40) {
    return res.status(400).json({ error: 'الاسم الظاهر يجب أن يكون بين حرفين و 40 حرفاً' });
  }
  db.prepare(`UPDATE users SET display_name = ?, bio = ? WHERE id = ?`).run(displayName, bio, req.user.id);
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: sanitizeUser(updated) });
});

app.post('/api/profile/avatar', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'لم يتم اختيار صورة' });
  const baseMime = (req.file.mimetype || '').split(';')[0].trim().toLowerCase();
  if (!baseMime.startsWith('image/')) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: 'يرجى اختيار صورة صالحة' });
  }
  const url = `/uploads/${req.file.filename}`;
  db.prepare(`UPDATE users SET avatar_url = ? WHERE id = ?`).run(url, req.user.id);
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: sanitizeUser(updated) });
});

// ==================== REST API: USERS ====================
app.get('/api/users', authMiddleware, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  let rows;
  if (q) {
    const like = `%${q}%`;
    rows = db
      .prepare(
        `SELECT * FROM users
         WHERE id != ? AND (LOWER(username) LIKE ? OR LOWER(display_name) LIKE ?)
         ORDER BY is_bot ASC, display_name ASC LIMIT 30`
      )
      .all(req.user.id, like, like);
  } else {
    rows = db
      .prepare(`SELECT * FROM users WHERE id != ? ORDER BY is_bot ASC, created_at DESC LIMIT 30`)
      .all(req.user.id);
  }
  const onlineSet = new Set(getOnlineUserIds());
  res.json({
    users: rows.map((u) => ({ ...sanitizeUser(u), online: onlineSet.has(u.id) }))
  });
});

// ==================== REST API: CHATS ====================
app.get('/api/chats', authMiddleware, (req, res) => {
  res.json({ chats: getUserChats(req.user.id), onlineUserIds: getOnlineUserIds() });
});

app.post('/api/chats/direct', authMiddleware, (req, res) => {
  const targetId = Number(req.body.userId);
  if (!targetId || targetId === req.user.id) {
    return res.status(400).json({ error: 'مستخدم غير صالح' });
  }
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });

  const existing = db
    .prepare(
      `SELECT c.id FROM chats c
       JOIN chat_members m1 ON m1.chat_id = c.id AND m1.user_id = ?
       JOIN chat_members m2 ON m2.chat_id = c.id AND m2.user_id = ?
       WHERE c.is_group = 0`
    )
    .get(req.user.id, targetId);

  let chatId;
  let created = false;
  if (existing) {
    chatId = existing.id;
  } else {
    const r = db.prepare(`INSERT INTO chats (is_group, created_by) VALUES (0, ?)`).run(req.user.id);
    chatId = Number(r.lastInsertRowid);
    db.prepare(`INSERT INTO chat_members (chat_id, user_id) VALUES (?, ?)`).run(chatId, req.user.id);
    db.prepare(`INSERT INTO chat_members (chat_id, user_id) VALUES (?, ?)`).run(chatId, targetId);
    created = true;
  }

  for (const uid of [req.user.id, targetId]) {
    const set = onlineSockets.get(uid);
    if (set) for (const sid of set) io.sockets.sockets.get(sid)?.join(`chat:${chatId}`);
    if (created) emitToUser(uid, 'chat:created', getChatSummaryForUser(chatId, uid));
  }

  res.status(created ? 201 : 200).json({ chat: getChatSummaryForUser(chatId, req.user.id) });
});

app.post('/api/chats/group', authMiddleware, (req, res) => {
  const title = String(req.body.title || '').trim();
  const memberIds = Array.isArray(req.body.memberIds)
    ? [...new Set(req.body.memberIds.map(Number).filter((id) => id > 0 && id !== req.user.id))]
    : [];

  if (title.length < 2 || title.length > 50) {
    return res.status(400).json({ error: 'اسم المجموعة يجب أن يكون بين حرفين و 50 حرفاً' });
  }
  if (memberIds.length === 0) {
    return res.status(400).json({ error: 'اختر عضواً واحداً على الأقل للمجموعة' });
  }

  const r = db
    .prepare(`INSERT INTO chats (is_group, title, avatar_color, created_by) VALUES (1, ?, ?, ?)`)
    .run(title, randomAvatarColor(title), req.user.id);
  const chatId = Number(r.lastInsertRowid);

  db.prepare(`INSERT INTO chat_members (chat_id, user_id, role) VALUES (?, ?, 'admin')`).run(chatId, req.user.id);
  for (const mid of memberIds) {
    const u = db.prepare('SELECT id FROM users WHERE id = ?').get(mid);
    if (u) db.prepare(`INSERT OR IGNORE INTO chat_members (chat_id, user_id) VALUES (?, ?)`).run(chatId, mid);
  }

  db.prepare(`INSERT INTO messages (chat_id, sender_id, type, text) VALUES (?, ?, 'text', ?)`).run(
    chatId,
    req.user.id,
    `أنشأ ${req.user.display_name} مجموعة "${title}" 🎉`
  );

  const allIds = getChatMemberIds(chatId);
  for (const uid of allIds) {
    const set = onlineSockets.get(uid);
    if (set) for (const sid of set) io.sockets.sockets.get(sid)?.join(`chat:${chatId}`);
    emitToUser(uid, 'chat:created', getChatSummaryForUser(chatId, uid));
  }

  res.status(201).json({ chat: getChatSummaryForUser(chatId, req.user.id) });
});

app.put('/api/chats/:chatId/prefs', authMiddleware, (req, res) => {
  const chatId = Number(req.params.chatId);
  const member = db
    .prepare('SELECT * FROM chat_members WHERE chat_id = ? AND user_id = ?')
    .get(chatId, req.user.id);
  if (!member) return res.status(403).json({ error: 'غير مسموح' });

  const pinned = typeof req.body.pinned === 'boolean' ? Number(req.body.pinned) : member.pinned;
  const fav = typeof req.body.fav === 'boolean' ? Number(req.body.fav) : member.fav;
  db.prepare('UPDATE chat_members SET pinned = ?, fav = ? WHERE chat_id = ? AND user_id = ?').run(
    pinned,
    fav,
    chatId,
    req.user.id
  );
  res.json({ chat: getChatSummaryForUser(chatId, req.user.id) });
});

app.get('/api/chats/:chatId/messages', authMiddleware, (req, res) => {
  const chatId = Number(req.params.chatId);
  const member = db
    .prepare('SELECT * FROM chat_members WHERE chat_id = ? AND user_id = ?')
    .get(chatId, req.user.id);
  if (!member) return res.status(403).json({ error: 'غير مسموح بعرض هذه المحادثة' });

  const rows = db
    .prepare(
      `SELECT m.*, u.display_name AS sender_name, u.username AS sender_username,
              u.avatar_color AS sender_color, u.avatar_url AS sender_avatar_url
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.chat_id = ?
       ORDER BY m.id ASC
       LIMIT 300`
    )
    .all(chatId);

  const messages = rows.map(formatMessage);

  // Mark as read
  if (messages.length > 0) {
    const lastId = messages[messages.length - 1].id;
    if (lastId > (member.last_read_message_id || 0)) {
      db.prepare('UPDATE chat_members SET last_read_message_id = ? WHERE chat_id = ? AND user_id = ?').run(
        lastId,
        chatId,
        req.user.id
      );
      io.to(`chat:${chatId}`).emit('messages:read', { chatId, userId: req.user.id, lastReadMessageId: lastId });
    }
  }

  const chat = getChatSummaryForUser(chatId, req.user.id);
  res.json({ chat, messages });
});

// Upload media (image / voice / pdf)
app.post('/api/upload', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'لم يتم إرفاق ملف' });
  const baseMime = (req.file.mimetype || '').split(';')[0].trim().toLowerCase();
  const kind = baseMime.startsWith('image/')
    ? 'image'
    : baseMime.startsWith('audio/')
      ? 'voice'
      : 'doc';
  res.json({
    url: `/uploads/${req.file.filename}`,
    kind,
    originalName: req.file.originalname
  });
});

// ==================== REST API: STORIES ====================
app.get('/api/stories', authMiddleware, (req, res) => {
  const rows = db
    .prepare(
      `SELECT s.*, u.display_name, u.username, u.avatar_color, u.avatar_url
       FROM stories s
       JOIN users u ON u.id = s.user_id
       WHERE s.created_at >= datetime('now', '-24 hours')
       ORDER BY s.id DESC
       LIMIT 50`
    )
    .all();
  res.json({
    stories: rows.map((s) => ({
      id: s.id,
      userId: s.user_id,
      userName: s.display_name,
      username: s.username,
      avatarColor: s.avatar_color,
      avatarUrl: s.avatar_url || null,
      type: s.type,
      text: s.text || '',
      emoji: s.emoji || '🐰',
      bg: s.bg,
      mediaUrl: s.media_url || null,
      createdAt: s.created_at
    }))
  });
});

app.post('/api/stories', authMiddleware, (req, res) => {
  const text = String(req.body.text || '').trim().slice(0, 280);
  const emoji = String(req.body.emoji || '🐰').slice(0, 8);
  const bg = String(req.body.bg || 'linear-gradient(145deg,#0f766e,#115e59)');
  const mediaUrl = req.body.mediaUrl ? String(req.body.mediaUrl) : null;
  const type = mediaUrl ? 'image' : 'text';

  if (!text && !mediaUrl) return res.status(400).json({ error: 'اكتب نصاً أو ارفع صورة للحالة' });

  const r = db
    .prepare(`INSERT INTO stories (user_id, type, text, emoji, bg, media_url) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(req.user.id, type, text, emoji, bg, mediaUrl);

  const story = {
    id: Number(r.lastInsertRowid),
    userId: req.user.id,
    userName: req.user.display_name,
    username: req.user.username,
    avatarColor: req.user.avatar_color,
    avatarUrl: req.user.avatar_url || null,
    type,
    text,
    emoji,
    bg,
    mediaUrl,
    createdAt: new Date().toISOString()
  };

  io.emit('story:new', story);
  res.status(201).json({ story });
});

// ==================== REST API: CALL LOG ====================
app.get('/api/calls', authMiddleware, (req, res) => {
  const rows = db
    .prepare(
      `SELECT c.*,
              u1.display_name AS caller_name, u1.avatar_color AS caller_color, u1.avatar_url AS caller_avatar,
              u2.display_name AS callee_name, u2.avatar_color AS callee_color, u2.avatar_url AS callee_avatar
       FROM calls c
       JOIN users u1 ON u1.id = c.caller_id
       JOIN users u2 ON u2.id = c.callee_id
       WHERE c.caller_id = ? OR c.callee_id = ?
       ORDER BY c.id DESC
       LIMIT 40`
    )
    .all(req.user.id, req.user.id);

  res.json({
    calls: rows.map((c) => {
      const isOut = c.caller_id === req.user.id;
      return {
        id: c.id,
        peerId: isOut ? c.callee_id : c.caller_id,
        peerName: isOut ? c.callee_name : c.caller_name,
        peerColor: isOut ? c.callee_color : c.caller_color,
        peerAvatarUrl: isOut ? c.callee_avatar : c.caller_avatar,
        direction: isOut ? 'outgoing' : 'incoming',
        type: c.call_type,
        status: c.status,
        durationSec: c.duration_sec,
        createdAt: c.created_at
      };
    })
  });
});

// ==================== SOCKET.IO REAL-TIME ENGINE ====================
io.use((socket, next) => {
  const token = socket.handshake.auth && socket.handshake.auth.token;
  const payload = verifyToken(token);
  if (!payload) return next(new Error('UNAUTHORIZED'));
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
  if (!user) return next(new Error('UNAUTHORIZED'));
  socket.user = user;
  next();
});

io.on('connection', (socket) => {
  const user = socket.user;
  if (!onlineSockets.has(user.id)) onlineSockets.set(user.id, new Set());
  onlineSockets.get(user.id).add(socket.id);

  db.prepare(`UPDATE users SET last_seen = datetime('now') WHERE id = ?`).run(user.id);

  // Join all user chat rooms
  const chatIds = db
    .prepare('SELECT chat_id FROM chat_members WHERE user_id = ?')
    .all(user.id)
    .map((r) => r.chat_id);
  for (const cid of chatIds) socket.join(`chat:${cid}`);

  broadcastPresence();

  // Real-time send message
  socket.on('message:send', (payload, ack) => {
    try {
      const chatId = Number(payload && payload.chatId);
      const member = db
        .prepare('SELECT * FROM chat_members WHERE chat_id = ? AND user_id = ?')
        .get(chatId, user.id);
      if (!member) return ack && ack({ error: 'غير مسموح بالإرسال في هذه المحادثة' });

      const type = ['text', 'image', 'voice', 'doc', 'location'].includes(payload.type) ? payload.type : 'text';
      const text = String(payload.text || '').trim().slice(0, 4000);
      const mediaUrl = payload.mediaUrl ? String(payload.mediaUrl).slice(0, 500) : null;
      const mediaName = payload.mediaName ? String(payload.mediaName).slice(0, 120) : null;
      const mediaDuration = payload.mediaDuration ? String(payload.mediaDuration).slice(0, 20) : null;
      const replyToId = payload.replyToId ? Number(payload.replyToId) : null;

      if (type === 'text' && !text) return ack && ack({ error: 'الرسالة فارغة' });
      if (['image', 'voice', 'doc'].includes(type) && !mediaUrl) return ack && ack({ error: 'الملف المرفق مفقود' });

      const r = db
        .prepare(
          `INSERT INTO messages (chat_id, sender_id, type, text, media_url, media_name, media_duration, reply_to_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(chatId, user.id, type, text, mediaUrl, mediaName, mediaDuration, replyToId);
      const msgId = Number(r.lastInsertRowid);

      db.prepare(`UPDATE chats SET updated_at = datetime('now') WHERE id = ?`).run(chatId);
      db.prepare(`UPDATE chat_members SET last_read_message_id = ? WHERE chat_id = ? AND user_id = ?`).run(
        msgId,
        chatId,
        user.id
      );

      const message = getMessageById(msgId);
      io.to(`chat:${chatId}`).emit('message:new', message);

      for (const uid of getChatMemberIds(chatId)) {
        emitToUser(uid, 'chat:updated', getChatSummaryForUser(chatId, uid));
      }

      if (ack) ack({ ok: true, message });
      maybeBotReply(chatId, user.id, message);
    } catch (err) {
      console.error('message:send error:', err);
      if (ack) ack({ error: 'فشل إرسال الرسالة' });
    }
  });

  // Read receipt
  socket.on('messages:mark_read', ({ chatId, lastMessageId }) => {
    const cid = Number(chatId);
    const mid = Number(lastMessageId);
    if (!cid || !mid) return;
    const member = db
      .prepare('SELECT last_read_message_id FROM chat_members WHERE chat_id = ? AND user_id = ?')
      .get(cid, user.id);
    if (!member || mid <= (member.last_read_message_id || 0)) return;
    db.prepare('UPDATE chat_members SET last_read_message_id = ? WHERE chat_id = ? AND user_id = ?').run(
      mid,
      cid,
      user.id
    );
    io.to(`chat:${cid}`).emit('messages:read', { chatId: cid, userId: user.id, lastReadMessageId: mid });
  });

  // Typing indicators
  socket.on('typing:start', ({ chatId }) => {
    socket.to(`chat:${Number(chatId)}`).emit('typing:start', {
      chatId: Number(chatId),
      userId: user.id,
      displayName: user.display_name
    });
  });

  socket.on('typing:stop', ({ chatId }) => {
    socket.to(`chat:${Number(chatId)}`).emit('typing:stop', {
      chatId: Number(chatId),
      userId: user.id
    });
  });

  // Reactions
  socket.on('message:react', ({ messageId, emoji }) => {
    const mid = Number(messageId);
    const em = String(emoji || '').slice(0, 8);
    if (!mid || !em) return;
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
    if (!row) return;
    const isMember = db
      .prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?')
      .get(row.chat_id, user.id);
    if (!isMember) return;

    let reactions = {};
    try {
      reactions = JSON.parse(row.reactions_json || '{}');
    } catch {
      reactions = {};
    }
    const list = Array.isArray(reactions[em]) ? reactions[em] : [];
    const idx = list.indexOf(user.id);
    if (idx > -1) list.splice(idx, 1);
    else list.push(user.id);
    if (list.length > 0) reactions[em] = list;
    else delete reactions[em];

    db.prepare('UPDATE messages SET reactions_json = ? WHERE id = ?').run(JSON.stringify(reactions), mid);
    io.to(`chat:${row.chat_id}`).emit('message:reaction', { chatId: row.chat_id, messageId: mid, reactions });
  });

  // Delete own message
  socket.on('message:delete', ({ messageId }) => {
    const mid = Number(messageId);
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
    if (!row || row.sender_id !== user.id) return;
    db.prepare('UPDATE messages SET deleted = 1 WHERE id = ?').run(mid);
    io.to(`chat:${row.chat_id}`).emit('message:deleted', { chatId: row.chat_id, messageId: mid });
    for (const uid of getChatMemberIds(row.chat_id)) {
      emitToUser(uid, 'chat:updated', getChatSummaryForUser(row.chat_id, uid));
    }
  });

  // ==================== WEBRTC CALL SIGNALING ====================
  socket.on('call:offer', ({ toUserId, callType, offer }) => {
    const targetId = Number(toUserId);
    if (!targetId) return;
    const callRow = db
      .prepare(`INSERT INTO calls (caller_id, callee_id, call_type, status) VALUES (?, ?, ?, 'missed')`)
      .run(user.id, targetId, callType === 'video' ? 'video' : 'voice');
    const callId = Number(callRow.lastInsertRowid);

    emitToUser(targetId, 'call:incoming', {
      callId,
      fromUser: sanitizeUser(user),
      callType: callType === 'video' ? 'video' : 'voice',
      offer
    });
    socket.emit('call:initiated', { callId });
  });

  socket.on('call:answer', ({ callId, toUserId, answer }) => {
    if (callId) db.prepare(`UPDATE calls SET status = 'answered' WHERE id = ?`).run(Number(callId));
    emitToUser(Number(toUserId), 'call:answered', { callId: Number(callId), answer });
  });

  socket.on('call:ice', ({ toUserId, candidate }) => {
    emitToUser(Number(toUserId), 'call:ice', { fromUserId: user.id, candidate });
  });

  socket.on('call:reject', ({ callId, toUserId }) => {
    if (callId) db.prepare(`UPDATE calls SET status = 'rejected' WHERE id = ?`).run(Number(callId));
    emitToUser(Number(toUserId), 'call:rejected', { callId: Number(callId) });
  });

  socket.on('call:end', ({ callId, toUserId, durationSec }) => {
    if (callId && durationSec > 0) {
      db.prepare(`UPDATE calls SET status = 'answered', duration_sec = ? WHERE id = ?`).run(
        Number(durationSec),
        Number(callId)
      );
    }
    emitToUser(Number(toUserId), 'call:ended', { callId: Number(callId) });
  });

  socket.on('disconnect', () => {
    const set = onlineSockets.get(user.id);
    if (set) {
      set.delete(socket.id);
      if (set.size === 0) onlineSockets.delete(user.id);
    }
    db.prepare(`UPDATE users SET last_seen = datetime('now') WHERE id = ?`).run(user.id);
    broadcastPresence();
  });
});

// Handle multer upload errors cleanly
app.use((err, req, res, next) => {
  if (err) {
    return res.status(400).json({ error: err.message || 'خطأ في معالجة الطلب' });
  }
  next();
});

// SPA fallback for all non-API routes
app.get('/{*splat}', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🐰 BUNNY Chat Server running on http://localhost:${PORT}`);
});
