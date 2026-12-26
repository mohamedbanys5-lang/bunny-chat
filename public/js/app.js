/* ==================== BUNNY Real-Time Client ==================== */
const EMOJIS = ['❤️', '😂', '🔥', '👍', '🐰', '😍', '👏', '🎉', '🙏', '✨', '😎', '💬'];
const STORY_BGS = [
  'linear-gradient(145deg,#0f766e,#115e59)',
  'linear-gradient(145deg,#9a3412,#7c2d12)',
  'linear-gradient(145deg,#0369a1,#1e3a8a)',
  'linear-gradient(145deg,#be123c,#881337)'
];

let state = {
  token: localStorage.getItem('bunny_token') || null,
  me: null,
  socket: null,
  authMode: 'login',
  tab: 'chats',
  filter: 'all',
  onlineIds: new Set(),
  chats: [],
  activeChatId: null,
  messages: [],
  typingUsers: new Map(), // chatId -> Map<userId, displayName>
  replyTo: null,
  stories: [],
  calls: [],
  newChatMode: 'direct',
  selectedGroupIds: new Set(),
  deferredInstallPrompt: null,
  // Media recording
  mediaRecorder: null,
  recChunks: [],
  recStream: null,
  recTimer: null,
  recSec: 0,
  // Story viewer
  storyTimer: null,
  activeStory: null,
  // WebRTC call
  pc: null,
  localStream: null,
  callId: null,
  callPeerId: null,
  callPeerName: '',
  callType: 'voice',
  incomingOffer: null,
  callTimer: null,
  callSec: 0,
  muted: false
};

// ==================== THEME & ACCENT ====================
function loadPrefs() {
  const theme = localStorage.getItem('bunny_theme') || 'light';
  const accent = localStorage.getItem('bunny_accent') || 'mint';
  document.documentElement.setAttribute('data-theme', theme);
  document.documentElement.setAttribute('data-accent', accent);
  updateThemeLabels();
  document.querySelectorAll('.accent-opt').forEach((b) => {
    b.classList.toggle('active', b.dataset.accent === accent);
  });
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', cur);
  localStorage.setItem('bunny_theme', cur);
  updateThemeLabels();
}

function updateThemeLabels() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const btn = document.getElementById('settings-theme-btn');
  if (btn) btn.textContent = isDark ? 'تبديل للفاتح' : 'تبديل للداكن';
}

function setAccent(accent) {
  document.documentElement.setAttribute('data-accent', accent);
  localStorage.setItem('bunny_accent', accent);
  document.querySelectorAll('.accent-opt').forEach((b) => {
    b.classList.toggle('active', b.dataset.accent === accent);
  });
}

// ==================== PWA INSTALL ====================
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.deferredInstallPrompt = e;
  document.getElementById('pwa-banner')?.classList.remove('hidden');
  document.getElementById('auth-install-btn')?.classList.remove('hidden');
});

async function triggerInstall() {
  if (!state.deferredInstallPrompt) {
    showToast('لتثبيت BUNNY على iPhone: اضغط مشاركة ← إضافة إلى الشاشة الرئيسية');
    return;
  }
  state.deferredInstallPrompt.prompt();
  await state.deferredInstallPrompt.userChoice;
  state.deferredInstallPrompt = null;
  document.getElementById('pwa-banner')?.classList.add('hidden');
  document.getElementById('auth-install-btn')?.classList.add('hidden');
}

// ==================== API HELPER ====================
async function api(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers['Authorization'] = `Bearer ${state.token}`;
  if (!(opts.body instanceof FormData) && opts.body && typeof opts.body === 'object') {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'حدث خطأ غير متوقع');
  return data;
}

// ==================== AUTH ====================
function switchAuthMode(mode) {
  state.authMode = mode;
  document.getElementById('tab-login').classList.toggle('active', mode === 'login');
  document.getElementById('tab-register').classList.toggle('active', mode === 'register');
  document.getElementById('display-name-field').classList.toggle('hidden', mode === 'login');
  document.getElementById('auth-submit-btn').textContent = mode === 'login' ? 'دخول إلى BUNNY' : 'إنشاء حساب وبدء المحادثة';
  document.getElementById('auth-error').classList.add('hidden');
}

async function submitAuth(e) {
  e.preventDefault();
  const errEl = document.getElementById('auth-error');
  const btn = document.getElementById('auth-submit-btn');
  errEl.classList.add('hidden');

  const username = document.getElementById('auth-username').value.trim();
  const password = document.getElementById('auth-password').value;
  const displayName = document.getElementById('auth-display-name').value.trim();

  btn.disabled = true;
  try {
    const endpoint = state.authMode === 'login' ? '/api/auth/login' : '/api/auth/register';
    const body = state.authMode === 'login' ? { username, password } : { username, password, displayName };
    const data = await api(endpoint, { method: 'POST', body });
    state.token = data.token;
    state.me = data.user;
    localStorage.setItem('bunny_token', data.token);
    await enterApp();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
}

function logout() {
  localStorage.removeItem('bunny_token');
  if (state.socket) state.socket.disconnect();
  state.token = null;
  state.me = null;
  state.chats = [];
  state.activeChatId = null;
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('auth-screen').classList.remove('hidden');
}

// ==================== BOOT APP ====================
async function enterApp() {
  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
  populateSettings();
  initEmojis();
  connectSocket();

  const chatsRes = await api('/api/chats');
  state.chats = chatsRes.chats || [];
  state.onlineIds = new Set(chatsRes.onlineUserIds || []);
  renderChatList();

  if (state.chats.length > 0 && window.innerWidth >= 768) {
    openChat(state.chats[0].id);
  }
  loadStories();
  loadCalls();
}

function populateSettings() {
  if (!state.me) return;
  const av = document.getElementById('settings-avatar');
  av.style.background = state.me.avatarColor;
  av.innerHTML = state.me.avatarUrl
    ? `<img src="${escapeAttr(state.me.avatarUrl)}" alt="" />`
    : escapeHtml((state.me.displayName || 'B')[0]);
  document.getElementById('settings-username').textContent = '@' + state.me.username;
  document.getElementById('settings-display-name').value = state.me.displayName;
  document.getElementById('settings-bio').value = state.me.bio || '';
}

async function saveProfile() {
  try {
    const displayName = document.getElementById('settings-display-name').value.trim();
    const bio = document.getElementById('settings-bio').value.trim();
    const data = await api('/api/profile', { method: 'PUT', body: { displayName, bio } });
    state.me = data.user;
    populateSettings();
    showToast('تم حفظ بيانات حسابك بنجاح ✅');
  } catch (err) {
    showToast(err.message);
  }
}

async function uploadAvatar(e) {
  const file = e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  try {
    const data = await api('/api/profile/avatar', { method: 'POST', body: fd });
    state.me = data.user;
    populateSettings();
    showToast('تم تحديث صورتك الشخصية 🖼️');
  } catch (err) {
    showToast(err.message);
  }
}

// ==================== SOCKET.IO ====================
function connectSocket() {
  if (state.socket) state.socket.disconnect();
  const socket = io({ auth: { token: state.token } });
  state.socket = socket;

  socket.on('connect', () => {
    document.getElementById('conn-dot').classList.remove('offline');
    document.getElementById('conn-text').textContent = 'متصل بالوقت الفعلي';
  });

  socket.on('disconnect', () => {
    document.getElementById('conn-dot').classList.add('offline');
    document.getElementById('conn-text').textContent = 'إعادة الاتصال...';
  });

  socket.on('presence:update', ({ onlineUserIds }) => {
    state.onlineIds = new Set(onlineUserIds || []);
    renderChatList();
    updateActiveHeader();
  });

  socket.on('chat:created', (chat) => {
    if (!chat) return;
    if (!state.chats.some((c) => c.id === chat.id)) {
      state.chats.unshift(chat);
      renderChatList();
    }
  });

  socket.on('chat:updated', (chat) => {
    if (!chat) return;
    const idx = state.chats.findIndex((c) => c.id === chat.id);
    if (idx > -1) state.chats[idx] = chat;
    else state.chats.unshift(chat);
    sortChats();
    renderChatList();
    if (chat.id === state.activeChatId) updateActiveHeader();
  });

  socket.on('message:new', (msg) => {
    if (msg.chatId === state.activeChatId) {
      if (!state.messages.some((m) => m.id === msg.id)) {
        state.messages.push(msg);
        renderMessages();
      }
      if (msg.senderId !== state.me.id) {
        socket.emit('messages:mark_read', { chatId: msg.chatId, lastMessageId: msg.id });
      }
    }
    const c = state.chats.find((x) => x.id === msg.chatId);
    if (c) {
      c.lastMessage = msg;
      c.updatedAt = msg.createdAt;
      if (msg.chatId !== state.activeChatId && msg.senderId !== state.me.id) {
        c.unread = (c.unread || 0) + 1;
      }
      sortChats();
      renderChatList();
    }
  });

  socket.on('messages:read', ({ chatId, userId, lastReadMessageId }) => {
    if (userId === state.me.id) return;
    const c = state.chats.find((x) => x.id === chatId);
    if (c) c.peerMaxReadId = Math.max(c.peerMaxReadId || 0, lastReadMessageId);
    if (chatId === state.activeChatId) renderMessages();
    renderChatList();
  });

  socket.on('message:reaction', ({ chatId, messageId, reactions }) => {
    if (chatId !== state.activeChatId) return;
    const m = state.messages.find((x) => x.id === messageId);
    if (m) {
      m.reactions = reactions;
      renderMessages();
    }
  });

  socket.on('message:deleted', ({ chatId, messageId }) => {
    if (chatId !== state.activeChatId) return;
    const m = state.messages.find((x) => x.id === messageId);
    if (m) {
      m.deleted = true;
      m.type = 'deleted';
      m.text = '';
      renderMessages();
    }
  });

  socket.on('typing:start', ({ chatId, userId, displayName }) => {
    if (!state.typingUsers.has(chatId)) state.typingUsers.set(chatId, new Map());
    state.typingUsers.get(chatId).set(userId, displayName);
    if (chatId === state.activeChatId) updateTypingBanner();
  });

  socket.on('typing:stop', ({ chatId, userId }) => {
    state.typingUsers.get(chatId)?.delete(userId);
    if (chatId === state.activeChatId) updateTypingBanner();
  });

  socket.on('story:new', (story) => {
    if (!state.stories.some((s) => s.id === story.id)) {
      state.stories.unshift(story);
      renderStories();
    }
  });

  // WebRTC Signaling Events
  socket.on('call:initiated', ({ callId }) => {
    state.callId = callId;
  });

  socket.on('call:incoming', ({ callId, fromUser, callType, offer }) => {
    state.callId = callId;
    state.callPeerId = fromUser.id;
    state.callPeerName = fromUser.displayName;
    state.callType = callType;
    state.incomingOffer = offer;
    showCallOverlay(fromUser.displayName, fromUser.avatarColor, fromUser.avatarUrl, callType === 'video' ? 'مكالمة فيديو واردة...' : 'مكالمة صوتية واردة...', true);
  });

  socket.on('call:answered', async ({ answer }) => {
    if (state.pc && answer) {
      await state.pc.setRemoteDescription(new RTCSessionDescription(answer));
      document.getElementById('call-status').textContent = 'متصل الآن';
      startCallTimer();
    }
  });

  socket.on('call:ice', async ({ candidate }) => {
    if (state.pc && candidate) {
      try {
        await state.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {}
    }
  });

  socket.on('call:rejected', () => {
    showToast('تم رفض المكالمة');
    cleanupCall();
  });

  socket.on('call:ended', () => {
    showToast('انتهت المكالمة');
    cleanupCall();
  });
}

// ==================== TABS & FILTERS ====================
function setTab(tab) {
  state.tab = tab;
  ['chats', 'stories', 'calls', 'settings'].forEach((t) => {
    document.getElementById('panel-' + t).classList.toggle('hidden', t !== tab);
  });
  document.querySelectorAll('[data-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  if (tab === 'stories') loadStories();
  if (tab === 'calls') loadCalls();
}

function setFilter(f) {
  state.filter = f;
  document.querySelectorAll('.filter-chip').forEach((b) => {
    b.classList.toggle('active', b.dataset.filter === f);
  });
  renderChatList();
}

function sortChats() {
  state.chats.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return (b.updatedAt || '').localeCompare(a.updatedAt || '');
  });
}

// ==================== RENDER CHATS ====================
function avatarHTML(name, color, url, isOnline = false) {
  const inner = url
    ? `<img src="${escapeAttr(url)}" alt="" />`
    : escapeHtml((name || 'B').trim()[0] || 'B');
  return inner + (isOnline ? `<span class="online-dot"></span>` : '');
}

function tickSVG(read, isOutBubble) {
  const color = read
    ? (isOutBubble ? 'var(--b-tick-read)' : 'var(--b-tick-read-list)')
    : (isOutBubble ? 'var(--b-out-muted)' : 'var(--b-text-soft)');
  return `<svg width="15" height="13" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round"><polyline points="18 6 7 17 2 12"/><polyline points="22 6 11 17 9 15"/></svg>`;
}

function renderChatList() {
  const q = (document.getElementById('chat-search').value || '').trim().toLowerCase();
  let list = [...state.chats];
  if (state.filter === 'unread') list = list.filter((c) => c.unread > 0);
  if (state.filter === 'fav') list = list.filter((c) => c.fav);
  if (state.filter === 'groups') list = list.filter((c) => c.isGroup);
  if (q) list = list.filter((c) => (c.title || '').toLowerCase().includes(q));

  const container = document.getElementById('chat-list');
  const totalUnread = state.chats.reduce((s, c) => s + (c.unread || 0), 0);
  ['rail-unread', 'mob-unread'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = totalUnread;
    el.classList.toggle('hidden', totalUnread === 0);
  });

  if (list.length === 0) {
    container.innerHTML = `<div class="empty-hint">لا توجد محادثات بعد — اضغط زر <strong>(+)</strong> للبحث عن أصدقائك وبدء محادثة حقيقية!</div>`;
    return;
  }

  container.innerHTML = list.map((c) => {
    const online = !c.isGroup && state.onlineIds.has(c.peerId);
    const last = c.lastMessage;
    const preview = !last
      ? 'ابدأ المحادثة...'
      : last.deleted
        ? 'تم حذف هذه الرسالة'
        : last.type === 'image'
          ? '🖼️ صورة'
          : last.type === 'voice'
            ? '🎤 رسالة صوتية'
            : last.type === 'doc'
              ? '📄 ملف مرفق'
              : (c.isGroup ? last.senderName + ': ' : '') + last.text;
    const isMeLast = last && state.me && last.senderId === state.me.id;
    const isRead = isMeLast && last.id <= (c.peerMaxReadId || 0);

    return `
      <button class="chat-item ${c.id === state.activeChatId ? 'active' : ''}" onclick="openChat(${c.id})">
        <div class="avatar" style="background:${escapeAttr(c.avatarColor)};">
          ${avatarHTML(c.title, c.avatarColor, c.avatarUrl, online)}
        </div>
        <div class="chat-item-body">
          <div class="chat-item-top">
            <span class="chat-item-name">${escapeHtml(c.title)} ${c.pinned ? '📌' : ''}</span>
            <span class="chat-item-time ${c.unread ? 'unread' : ''}">${last ? formatShortTime(last.createdAt) : ''}</span>
          </div>
          <div class="chat-item-bottom">
            <span class="chat-item-preview">
              ${isMeLast ? tickSVG(isRead, false) : ''}
              <span style="overflow:hidden; text-overflow:ellipsis;">${escapeHtml(preview)}</span>
            </span>
            ${c.unread > 0 ? `<span class="badge-count">${c.unread}</span>` : ''}
          </div>
        </div>
      </button>
    `;
  }).join('');
}

// ==================== OPEN CHAT & MESSAGES ====================
async function openChat(chatId) {
  state.activeChatId = chatId;
  clearReply();
  document.getElementById('chat-empty').classList.add('hidden');
  document.getElementById('chat-active').classList.remove('hidden');
  if (window.innerWidth < 768) {
    document.getElementById('app-shell').classList.add('mobile-chat-open');
  }

  try {
    const data = await api(`/api/chats/${chatId}/messages`);
    const idx = state.chats.findIndex((c) => c.id === chatId);
    if (idx > -1) state.chats[idx] = data.chat;
    else state.chats.unshift(data.chat);
    state.messages = data.messages || [];
    updateActiveHeader();
    renderChatList();
    renderMessages();
    updateTypingBanner();
  } catch (err) {
    showToast(err.message);
  }
}

function closeMobileChat() {
  document.getElementById('app-shell').classList.remove('mobile-chat-open');
}

function getActiveChat() {
  return state.chats.find((c) => c.id === state.activeChatId);
}

function updateActiveHeader() {
  const c = getActiveChat();
  if (!c) return;
  const online = !c.isGroup && state.onlineIds.has(c.peerId);
  const av = document.getElementById('active-avatar');
  av.style.background = c.avatarColor;
  av.innerHTML = avatarHTML(c.title, c.avatarColor, c.avatarUrl, online);
  document.getElementById('active-name').textContent = c.title;
  const st = document.getElementById('active-status');
  st.textContent = c.isGroup
    ? `${c.memberCount} أعضاء في المجموعة`
    : online
      ? 'متصل الآن'
      : (c.peerBio || 'غير متصل');
  st.classList.toggle('online', online);

  const showCalls = !c.isGroup && !c.peerIsBot;
  document.getElementById('btn-call-voice').classList.toggle('hidden', !showCalls);
  document.getElementById('btn-call-video').classList.toggle('hidden', !showCalls);
  document.getElementById('btn-fav').style.color = c.fav ? '#f59e0b' : 'var(--b-text-muted)';
  document.getElementById('btn-pin').style.color = c.pinned ? 'var(--b-accent)' : 'var(--b-text-muted)';
}

function renderMessages() {
  const c = getActiveChat();
  const area = document.getElementById('messages-area');
  if (!c) return;

  if (state.messages.length === 0) {
    area.innerHTML = `<div class="date-chip">بداية المحادثة — أرسل أول رسالة!</div>`;
    return;
  }

  area.innerHTML = state.messages.map((m) => {
    const isMe = m.senderId === state.me.id;
    const isRead = isMe && m.id <= (c.peerMaxReadId || 0);
    let content = '';

    if (m.replyTo) {
      content += `
        <div class="msg-reply-quote">
          <strong>${escapeHtml(m.replyTo.senderName)}</strong>
          <span>${escapeHtml(m.replyTo.text)}</span>
        </div>
      `;
    }
    if (!isMe && c.isGroup) {
      content += `<div class="msg-sender">${escapeHtml(m.senderName)}</div>`;
    }

    if (m.deleted) {
      content += `<span>تم حذف هذه الرسالة</span>`;
    } else if (m.type === 'image') {
      content += `<img src="${escapeAttr(m.mediaUrl)}" class="msg-image" onclick="openLightbox('${escapeAttr(m.mediaUrl)}')" alt="" />`;
      if (m.text) content += `<div>${escapeHtml(m.text)}</div>`;
    } else if (m.type === 'voice') {
      content += `<div class="msg-voice"><audio controls src="${escapeAttr(m.mediaUrl)}"></audio></div>`;
    } else if (m.type === 'doc') {
      content += `<a class="msg-doc" href="${escapeAttr(m.mediaUrl)}" target="_blank" rel="noopener">📄 <span>${escapeHtml(m.mediaName || 'ملف PDF')}</span></a>`;
    } else {
      content += escapeHtml(m.text);
    }

    const reactionsEntries = Object.entries(m.reactions || {});
    const reactionsHTML = reactionsEntries.length
      ? `<div class="msg-reactions">
          ${reactionsEntries.map(([em, users]) => `<button class="reaction-pill" onclick="reactMsg(${m.id}, '${em}')">${em} <span>${users.length}</span></button>`).join('')}
        </div>`
      : '';

    return `
      <div class="msg-row ${isMe ? 'me' : 'them'}">
        <div class="msg-col">
          <div class="bubble ${m.deleted ? 'deleted' : ''}">
            ${content}
            <div class="msg-meta">
              <span>${formatShortTime(m.createdAt)}</span>
              ${isMe && !m.deleted ? tickSVG(isRead, true) : ''}
            </div>
          </div>
          ${reactionsHTML}
        </div>
        ${!m.deleted ? `
          <div class="msg-actions">
            <button class="msg-act-btn" onclick="reactMsg(${m.id}, '❤️')" title="إعجاب">❤️</button>
            <button class="msg-act-btn" onclick="setReply(${m.id})" title="رد">↩</button>
            ${isMe ? `<button class="msg-act-btn" onclick="deleteMsg(${m.id})" title="حذف">🗑</button>` : ''}
          </div>
        ` : ''}
      </div>
    `;
  }).join('');

  area.scrollTop = area.scrollHeight;
}

function updateTypingBanner() {
  const map = state.typingUsers.get(state.activeChatId);
  const banner = document.getElementById('typing-banner');
  if (!map || map.size === 0) {
    banner.classList.add('hidden');
    return;
  }
  const names = [...map.values()].join('، ');
  document.getElementById('typing-text').textContent = `${names} يكتب الآن...`;
  banner.classList.remove('hidden');
}

// ==================== SEND / TYPING / UPLOAD / VOICE ====================
let typingTimeout = null;
function handleTypingInput() {
  const val = document.getElementById('msg-input').value;
  document.getElementById('mic-icon').classList.toggle('hidden', val.trim().length > 0);
  document.getElementById('send-icon').classList.toggle('hidden', val.trim().length === 0);

  if (state.socket && state.activeChatId) {
    state.socket.emit('typing:start', { chatId: state.activeChatId });
    clearTimeout(typingTimeout);
    typingTimeout = setTimeout(() => {
      state.socket?.emit('typing:stop', { chatId: state.activeChatId });
    }, 1500);
  }
}

function handleSendOrRecord() {
  if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
    stopAndSendRecording();
    return;
  }
  const input = document.getElementById('msg-input');
  const text = input.value.trim();
  if (text) {
    sendSocketMessage({ type: 'text', text });
    input.value = '';
    handleTypingInput();
    state.socket?.emit('typing:stop', { chatId: state.activeChatId });
  } else {
    startVoiceRecording();
  }
}

function sendSocketMessage(payload) {
  if (!state.activeChatId || !state.socket) return;
  closePopovers();
  state.socket.emit(
    'message:send',
    {
      chatId: state.activeChatId,
      replyToId: state.replyTo ? state.replyTo.id : null,
      ...payload
    },
    (ack) => {
      if (ack && ack.error) showToast(ack.error);
    }
  );
  clearReply();
}

function reactMsg(messageId, emoji) {
  state.socket?.emit('message:react', { messageId, emoji });
}

function deleteMsg(messageId) {
  state.socket?.emit('message:delete', { messageId });
}

function setReply(messageId) {
  const m = state.messages.find((x) => x.id === messageId);
  if (!m) return;
  state.replyTo = m;
  document.getElementById('reply-sender').textContent = m.senderName;
  document.getElementById('reply-text').textContent = m.text || (m.type === 'image' ? 'صورة' : m.type === 'voice' ? 'رسالة صوتية' : 'ملف');
  document.getElementById('reply-bar').classList.remove('hidden');
  document.getElementById('msg-input').focus();
}

function clearReply() {
  state.replyTo = null;
  document.getElementById('reply-bar').classList.add('hidden');
}

async function toggleChatPref(key) {
  const c = getActiveChat();
  if (!c) return;
  try {
    const res = await api(`/api/chats/${c.id}/prefs`, {
      method: 'PUT',
      body: { [key]: !c[key] }
    });
    const idx = state.chats.findIndex((x) => x.id === c.id);
    if (idx > -1) state.chats[idx] = res.chat;
    sortChats();
    renderChatList();
    updateActiveHeader();
  } catch (err) {
    showToast(err.message);
  }
}

// File upload
function pickFile(accept) {
  closePopovers();
  const inp = document.getElementById('file-input');
  inp.accept = accept;
  inp.value = '';
  inp.click();
}

async function handleFilePicked(e) {
  const file = e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  showToast('جارٍ رفع الملف...');
  try {
    const res = await api('/api/upload', { method: 'POST', body: fd });
    sendSocketMessage({ type: res.kind, mediaUrl: res.url, mediaName: res.originalName });
    showToast('تم الإرسال ✅');
  } catch (err) {
    showToast(err.message);
  }
}

// Real Voice Recording via MediaRecorder
async function startVoiceRecording() {
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    showToast('متصفحك لا يدعم تسجيل الصوت المباشر');
    return;
  }
  try {
    state.recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    state.recChunks = [];
    const mr = new MediaRecorder(state.recStream);
    state.mediaRecorder = mr;
    mr.ondataavailable = (ev) => {
      if (ev.data.size > 0) state.recChunks.push(ev.data);
    };
    mr.start();

    state.recSec = 0;
    document.getElementById('composer-normal').classList.add('hidden');
    document.getElementById('recording-bar').classList.remove('hidden');
    document.getElementById('send-fab').classList.add('recording');
    document.getElementById('mic-icon').classList.add('hidden');
    document.getElementById('send-icon').classList.remove('hidden');

    state.recTimer = setInterval(() => {
      state.recSec++;
      const m = Math.floor(state.recSec / 60);
      const s = String(state.recSec % 60).padStart(2, '0');
      document.getElementById('rec-timer').textContent = `${m}:${s}`;
    }, 1000);
  } catch {
    showToast('يرجى السماح بصلاحية الميكروفون لتسجيل الرسائل الصوتية');
  }
}

function stopAndSendRecording() {
  const mr = state.mediaRecorder;
  if (!mr) return;
  const duration = document.getElementById('rec-timer').textContent;
  mr.onstop = async () => {
    const blob = new Blob(state.recChunks, { type: mr.mimeType || 'audio/webm' });
    cleanupRecordingUI();
    const fd = new FormData();
    fd.append('file', blob, 'voice.webm');
    try {
      const res = await api('/api/upload', { method: 'POST', body: fd });
      sendSocketMessage({ type: 'voice', mediaUrl: res.url, mediaDuration: duration });
    } catch (err) {
      showToast(err.message);
    }
  };
  mr.stop();
}

function cancelRecording() {
  if (state.mediaRecorder) {
    state.mediaRecorder.onstop = () => {};
    state.mediaRecorder.stop();
  }
  cleanupRecordingUI();
}

function cleanupRecordingUI() {
  clearInterval(state.recTimer);
  state.recStream?.getTracks().forEach((t) => t.stop());
  state.mediaRecorder = null;
  state.recStream = null;
  document.getElementById('composer-normal').classList.remove('hidden');
  document.getElementById('recording-bar').classList.add('hidden');
  document.getElementById('send-fab').classList.remove('recording');
  handleTypingInput();
}

// ==================== NEW CHAT / GROUP MODAL ====================
function openNewChatModal(mode) {
  state.newChatMode = mode;
  state.selectedGroupIds.clear();
  document.getElementById('new-chat-title').textContent = mode === 'group' ? 'إنشاء مجموعة جديدة' : 'محادثة جديدة';
  document.getElementById('group-title-wrap').classList.toggle('hidden', mode !== 'group');
  document.getElementById('create-group-btn').classList.toggle('hidden', mode !== 'group');
  document.getElementById('user-search-input').value = '';
  document.getElementById('group-title-input').value = '';
  document.getElementById('new-chat-modal').classList.remove('hidden');
  searchUsers();
}

async function searchUsers() {
  const q = document.getElementById('user-search-input').value.trim();
  try {
    const res = await api('/api/users?q=' + encodeURIComponent(q));
    const list = document.getElementById('users-results');
    if (!res.users.length) {
      list.innerHTML = `<div class="empty-hint" style="padding:18px;">لا يوجد مستخدمون مطابقون. اطلب من صديقك فتح رابط التطبيق وتسجيل حساب!</div>`;
      return;
    }
    list.innerHTML = res.users.map((u) => {
      const checked = state.selectedGroupIds.has(u.id);
      return `
        <div class="user-pick-row">
          <div style="display:flex; align-items:center; gap:10px; min-width:0;">
            <div class="avatar sm" style="background:${escapeAttr(u.avatarColor)};">
              ${avatarHTML(u.displayName, u.avatarColor, u.avatarUrl, u.online)}
            </div>
            <div style="min-width:0;">
              <div style="font-weight:700; font-size:13.5px;">${escapeHtml(u.displayName)}</div>
              <div style="font-size:12px; color:var(--b-text-muted);" dir="ltr">@${escapeHtml(u.username)}</div>
            </div>
          </div>
          ${state.newChatMode === 'group'
            ? `<input type="checkbox" ${checked ? 'checked' : ''} onchange="toggleGroupPick(${u.id})" style="width:18px; height:18px;" />`
            : `<button class="btn-soft" onclick="startDirectChat(${u.id})">محادثة</button>`}
        </div>
      `;
    }).join('');
  } catch (err) {
    showToast(err.message);
  }
}

function toggleGroupPick(uid) {
  if (state.selectedGroupIds.has(uid)) state.selectedGroupIds.delete(uid);
  else state.selectedGroupIds.add(uid);
}

async function startDirectChat(userId) {
  try {
    const res = await api('/api/chats/direct', { method: 'POST', body: { userId } });
    closeModal('new-chat-modal');
    if (!state.chats.some((c) => c.id === res.chat.id)) state.chats.unshift(res.chat);
    setTab('chats');
    openChat(res.chat.id);
  } catch (err) {
    showToast(err.message);
  }
}

async function createGroup() {
  const title = document.getElementById('group-title-input').value.trim();
  const memberIds = [...state.selectedGroupIds];
  try {
    const res = await api('/api/chats/group', { method: 'POST', body: { title, memberIds } });
    closeModal('new-chat-modal');
    if (!state.chats.some((c) => c.id === res.chat.id)) state.chats.unshift(res.chat);
    setTab('chats');
    openChat(res.chat.id);
    showToast('تم إنشاء المجموعة 🎉');
  } catch (err) {
    showToast(err.message);
  }
}

// ==================== STORIES ====================
async function loadStories() {
  try {
    const res = await api('/api/stories');
    state.stories = res.stories || [];
    renderStories();
  } catch {}
}

function renderStories() {
  const el = document.getElementById('stories-list');
  if (!state.stories.length) {
    el.innerHTML = `<div class="empty-hint">لا توجد حالات حالياً — اضغط "+ حالة جديدة" لمشاركة يومك!</div>`;
    return;
  }
  el.innerHTML = state.stories.map((s) => `
    <button class="story-card" onclick="openStoryViewer(${s.id})">
      <div class="story-ring accent-grad">
        <div class="avatar sm" style="background:${escapeAttr(s.avatarColor)}; border:2px solid var(--b-surface);">
          ${avatarHTML(s.userName, s.avatarColor, s.avatarUrl, false)}
        </div>
      </div>
      <div style="flex:1; min-width:0;">
        <div style="font-weight:700; font-size:14px;">${escapeHtml(s.userName)}</div>
        <div style="font-size:12px; color:var(--b-text-muted);">${formatShortTime(s.createdAt)}</div>
      </div>
      <span style="font-size:20px;">${s.type === 'image' ? '🖼️' : escapeHtml(s.emoji || '🐰')}</span>
    </button>
  `).join('');
}

function openStoryModal() {
  document.getElementById('story-text-input').value = '';
  document.getElementById('story-file-input').value = '';
  document.getElementById('story-create-modal').classList.remove('hidden');
}

async function submitStory() {
  const text = document.getElementById('story-text-input').value.trim();
  const file = document.getElementById('story-file-input').files[0];
  let mediaUrl = null;
  try {
    if (file) {
      const fd = new FormData();
      fd.append('file', file);
      const up = await api('/api/upload', { method: 'POST', body: fd });
      mediaUrl = up.url;
    }
    const bg = STORY_BGS[Math.floor(Math.random() * STORY_BGS.length)];
    await api('/api/stories', { method: 'POST', body: { text, mediaUrl, bg } });
    closeModal('story-create-modal');
    showToast('تم نشر حالتك ✨');
    loadStories();
  } catch (err) {
    showToast(err.message);
  }
}

function openStoryViewer(id) {
  const s = state.stories.find((x) => x.id === id);
  if (!s) return;
  state.activeStory = s;
  document.getElementById('story-viewer').classList.remove('hidden');
  const av = document.getElementById('sv-avatar');
  av.style.background = s.avatarColor;
  av.innerHTML = avatarHTML(s.userName, s.avatarColor, s.avatarUrl, false);
  document.getElementById('sv-name').textContent = s.userName;
  document.getElementById('sv-time').textContent = formatShortTime(s.createdAt);
  const body = document.getElementById('sv-content');
  body.style.background = s.bg;
  body.innerHTML = s.mediaUrl
    ? `<img src="${escapeAttr(s.mediaUrl)}" alt="" />${s.text ? `<p style="margin-top:12px; font-weight:700;">${escapeHtml(s.text)}</p>` : ''}`
    : `<div style="font-size:48px; margin-bottom:14px;">${escapeHtml(s.emoji || '🐰')}</div><p style="font-size:20px; font-weight:800; line-height:1.5;">${escapeHtml(s.text)}</p>`;

  let pct = 0;
  const bar = document.getElementById('story-progress-bar');
  bar.style.width = '0%';
  clearInterval(state.storyTimer);
  state.storyTimer = setInterval(() => {
    pct += 2;
    bar.style.width = pct + '%';
    if (pct >= 100) closeStoryViewer();
  }, 100);
}

function closeStoryViewer() {
  clearInterval(state.storyTimer);
  document.getElementById('story-viewer').classList.add('hidden');
  document.getElementById('sv-reply-input').value = '';
}

async function sendStoryReply() {
  const text = document.getElementById('sv-reply-input').value.trim();
  const s = state.activeStory;
  if (!text || !s || s.userId === state.me.id) return;
  closeStoryViewer();
  await startDirectChat(s.userId);
  sendSocketMessage({ type: 'text', text: `رد على حالتك: ${text}` });
}

// ==================== CALLS & WEBRTC ====================
async function loadCalls() {
  try {
    const res = await api('/api/calls');
    state.calls = res.calls || [];
    const el = document.getElementById('calls-list');
    if (!state.calls.length) {
      el.innerHTML = `<div class="empty-hint">سجل المكالمات فارغ حالياً</div>`;
      return;
    }
    el.innerHTML = state.calls.map((c) => `
      <div class="call-card">
        <div class="avatar sm" style="background:${escapeAttr(c.peerColor)};">${avatarHTML(c.peerName, c.peerColor, c.peerAvatarUrl, false)}</div>
        <div style="flex:1; min-width:0;">
          <div style="font-weight:700; font-size:14px; color:${c.status === 'missed' || c.status === 'rejected' ? 'var(--b-danger)' : 'var(--b-text)'};">${escapeHtml(c.peerName)}</div>
          <div style="font-size:12px; color:var(--b-text-muted);">${c.direction === 'outgoing' ? '↗ صادرة' : '↙ واردة'} • ${c.type === 'video' ? 'فيديو' : 'صوت'} • ${formatShortTime(c.createdAt)}</div>
        </div>
        <button class="icon-btn" onclick="startCallWith(${c.peerId}, '${escapeAttr(c.peerName)}', '${escapeAttr(c.peerColor)}', '${escapeAttr(c.peerAvatarUrl || '')}', '${c.type}')">📞</button>
      </div>
    `).join('');
  } catch {}
}

function createPeerConnection(targetUserId) {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  pc.onicecandidate = (e) => {
    if (e.candidate) state.socket?.emit('call:ice', { toUserId: targetUserId, candidate: e.candidate });
  };
  pc.ontrack = (e) => {
    const rv = document.getElementById('remote-video');
    rv.srcObject = e.streams[0];
    document.getElementById('call-videos').classList.toggle('hidden', state.callType !== 'video');
  };
  return pc;
}

async function startCall(type) {
  const c = getActiveChat();
  if (!c || c.isGroup || c.peerIsBot) return;
  await startCallWith(c.peerId, c.title, c.avatarColor, c.avatarUrl, type);
}

async function startCallWith(peerId, name, color, avatarUrl, type) {
  state.callPeerId = peerId;
  state.callPeerName = name;
  state.callType = type;
  showCallOverlay(name, color, avatarUrl, 'جارٍ الاتصال...', false);

  try {
    state.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: type === 'video' });
    document.getElementById('local-video').srcObject = state.localStream;
    state.pc = createPeerConnection(peerId);
    state.localStream.getTracks().forEach((t) => state.pc.addTrack(t, state.localStream));

    const offer = await state.pc.createOffer();
    await state.pc.setLocalDescription(offer);
    state.socket.emit('call:offer', { toUserId: peerId, callType: type, offer });
  } catch {
    showToast('تعذّر الوصول للميكروفون/الكاميرا (تأكد من الصلاحيات و HTTPS)');
    cleanupCall();
  }
}

async function answerIncomingCall() {
  document.getElementById('call-answer-btn').classList.add('hidden');
  try {
    state.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: state.callType === 'video' });
    document.getElementById('local-video').srcObject = state.localStream;
    state.pc = createPeerConnection(state.callPeerId);
    state.localStream.getTracks().forEach((t) => state.pc.addTrack(t, state.localStream));
    await state.pc.setRemoteDescription(new RTCSessionDescription(state.incomingOffer));
    const answer = await state.pc.createAnswer();
    await state.pc.setLocalDescription(answer);
    state.socket.emit('call:answer', { callId: state.callId, toUserId: state.callPeerId, answer });
    document.getElementById('call-status').textContent = 'متصل الآن';
    startCallTimer();
  } catch {
    showToast('تعذّر تشغيل الميكروفون أو الكاميرا');
    hangupCall();
  }
}

function showCallOverlay(name, color, avatarUrl, status, isIncoming) {
  document.getElementById('call-overlay').classList.remove('hidden');
  const av = document.getElementById('call-avatar');
  av.style.background = color;
  av.innerHTML = avatarHTML(name, color, avatarUrl, false);
  document.getElementById('call-name').textContent = name;
  document.getElementById('call-status').textContent = status;
  document.getElementById('call-timer').textContent = '';
  document.getElementById('call-answer-btn').classList.toggle('hidden', !isIncoming);
  document.getElementById('call-videos').classList.add('hidden');
}

function startCallTimer() {
  state.callSec = 0;
  clearInterval(state.callTimer);
  state.callTimer = setInterval(() => {
    state.callSec++;
    const m = String(Math.floor(state.callSec / 60)).padStart(2, '0');
    const s = String(state.callSec % 60).padStart(2, '0');
    document.getElementById('call-timer').textContent = `${m}:${s}`;
  }, 1000);
}

function toggleMute() {
  state.muted = !state.muted;
  state.localStream?.getAudioTracks().forEach((t) => (t.enabled = !state.muted));
  document.getElementById('call-mute-btn').style.background = state.muted ? 'rgba(225,29,72,0.85)' : 'rgba(0,0,0,0.28)';
}

function hangupCall() {
  if (state.incomingOffer && state.callSec === 0) {
    state.socket?.emit('call:reject', { callId: state.callId, toUserId: state.callPeerId });
  } else {
    state.socket?.emit('call:end', { callId: state.callId, toUserId: state.callPeerId, durationSec: state.callSec });
  }
  cleanupCall();
  loadCalls();
}

function cleanupCall() {
  clearInterval(state.callTimer);
  state.localStream?.getTracks().forEach((t) => t.stop());
  state.pc?.close();
  state.localStream = null;
  state.pc = null;
  state.incomingOffer = null;
  state.callId = null;
  state.callPeerId = null;
  state.callSec = 0;
  state.muted = false;
  document.getElementById('call-overlay').classList.add('hidden');
}

// ==================== UTILITIES ====================
function initEmojis() {
  const g = document.getElementById('emoji-grid');
  if (!g) return;
  g.innerHTML = EMOJIS.map((e) => `<button onclick="insertEmoji('${e}')">${e}</button>`).join('');
}

function insertEmoji(e) {
  const inp = document.getElementById('msg-input');
  inp.value += e;
  inp.focus();
  handleTypingInput();
  closePopovers();
}

function togglePopover(which) {
  document.getElementById('emoji-popover').classList.toggle('hidden', which !== 'emoji' || !document.getElementById('emoji-popover').classList.contains('hidden'));
  document.getElementById('attach-popover').classList.toggle('hidden', which !== 'attach' || !document.getElementById('attach-popover').classList.contains('hidden'));
}

function closePopovers() {
  document.getElementById('emoji-popover')?.classList.add('hidden');
  document.getElementById('attach-popover')?.classList.add('hidden');
}

function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}

function openLightbox(url) {
  document.getElementById('lightbox-img').src = url;
  document.getElementById('lightbox').classList.remove('hidden');
}

let toastTimer;
function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

function formatShortTime(ts) {
  if (!ts) return '';
  const iso = ts.includes('T') ? ts : ts.replace(' ', 'T') + 'Z';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function escapeAttr(s) {
  return escapeHtml(s);
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.popover') && !e.target.closest('.composer-btn')) closePopovers();
});

// ==================== INITIALIZE ====================
loadPrefs();
(async function boot() {
  if (!state.token) return;
  try {
    const res = await api('/api/auth/me');
    state.me = res.user;
    state.onlineIds = new Set(res.onlineUserIds || []);
    await enterApp();
  } catch {
    localStorage.removeItem('bunny_token');
    state.token = null;
  }
})();
