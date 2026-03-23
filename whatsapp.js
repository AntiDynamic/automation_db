import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers
} from '@whiskeysockets/baileys';
import pino from 'pino';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const AUTH_DIR = path.join(__dirname, 'wa_auth');
const STORE_FILE = path.join(__dirname, 'wa_store.json');

// ── Lightweight manual store (makeInMemoryStore removed in v7) ────────────────
// Tracks chats and last N messages per chat JID
let chats = {};       // { [jid]: { id, name, conversationTimestamp } }
let messages = {};    // { [jid]: WAMessage[] }
let contacts = {};    // { [jid]: { id, name, notify, verifiedName, pushName } }

function loadStore() {
  if (fs.existsSync(STORE_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      chats = data.chats || {};
      messages = data.messages || {};
      contacts = data.contacts || {};
    } catch {
      console.warn('[WA] Could not read store file, starting fresh.');
    }
  }
}

function saveStore() {
  try {
    fs.writeFileSync(STORE_FILE, JSON.stringify({ chats, messages, contacts }));
  } catch {
    console.warn('[WA] Could not save store file.');
  }
}

function normalizeJid(jid = '') {
  return jid.split(':')[0] || jid;
}

function toNumberTimestamp(ts) {
  if (ts === undefined || ts === null) return 0;
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'bigint') return Number(ts);
  if (typeof ts === 'object') {
    if (typeof ts.low === 'number') return ts.low;
    if (typeof ts.toNumber === 'function') {
      try { return ts.toNumber(); } catch { return 0; }
    }
  }
  const n = Number(ts);
  return Number.isFinite(n) ? n : 0;
}

function unwrapMessageContent(m) {
  if (!m) return null;
  if (m.ephemeralMessage?.message) return unwrapMessageContent(m.ephemeralMessage.message);
  if (m.viewOnceMessage?.message) return unwrapMessageContent(m.viewOnceMessage.message);
  if (m.viewOnceMessageV2?.message) return unwrapMessageContent(m.viewOnceMessageV2.message);
  if (m.viewOnceMessageV2Extension?.message) return unwrapMessageContent(m.viewOnceMessageV2Extension.message);
  if (m.documentWithCaptionMessage?.message) return unwrapMessageContent(m.documentWithCaptionMessage.message);
  if (m.editedMessage?.message?.protocolMessage?.editedMessage) return unwrapMessageContent(m.editedMessage.message.protocolMessage.editedMessage);
  return m;
}

function extractMessageText(msg) {
  const m = unwrapMessageContent(msg?.message);
  if (!m) return '';

  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return `[Image] ${m.imageMessage.caption}`;
  if (m.videoMessage?.caption) return `[Video] ${m.videoMessage.caption}`;
  if (m.documentMessage?.fileName) return `[Document] ${m.documentMessage.fileName}`;
  if (m.audioMessage) return '[Audio]';
  if (m.stickerMessage) return '[Sticker]';
  if (m.reactionMessage?.text) return `[Reaction] ${m.reactionMessage.text}`;

  return '';
}

function upsertMessages(newMsgs) {
  for (const msg of newMsgs) {
    const jid = normalizeJid(msg.key?.remoteJid || '');
    if (!jid) continue;
    if (!messages[jid]) messages[jid] = [];
    // Avoid duplicates
    const exists = messages[jid].some(m => m.key?.id === msg.key?.id);
    if (!exists) {
      messages[jid].push(msg);
      // Keep deeper history per chat for richer chat previews in UI.
      if (messages[jid].length > 200) messages[jid].shift();
    }
  }
}

// getMessage is required by v7 docs for poll decryption & message resending
async function getMessage(key) {
  const { remoteJid, id } = key;
  const jid = normalizeJid(remoteJid || '');
  const jidMsgs = messages[jid] || [];
  return jidMsgs.find(m => m.key?.id === id)?.message || undefined;
}

loadStore();
// Auto-save store every 10 seconds
setInterval(saveStore, 10_000);

let sock = null;
let qrCode = null;
let waStatus = 'initializing'; // 'initializing' | 'disconnected' | 'qr_ready' | 'connected'
let reconnectAttempts = 0;
let lastError = null; // last known error message
let incomingNotifications = []; // rolling queue of inbound messages for UI notifications

function queueIncomingNotification(msg) {
  const jid = normalizeJid(msg?.key?.remoteJid || '');
  if (!jid || msg?.key?.fromMe) return;

  const text = extractMessageText(msg) || '[New message]';
  const tsSec = toNumberTimestamp(msg?.messageTimestamp) || Math.floor(Date.now() / 1000);
  const tsMs = tsSec * 1000;
  const chat = chats[jid] || {};
  const contact = contacts[jid] || {};
  const jidPart = jid.split('@')[0];
  const isGroup = jid.endsWith('@g.us');
  const chatName =
    chat.subject ||
    chat.name ||
    contact.name ||
    contact.notify ||
    contact.verifiedName ||
    contact.pushName ||
    msg?.pushName ||
    (isGroup ? `Group ${jidPart.slice(0, 8)}` : jidPart);

  incomingNotifications.push({
    id: msg?.key?.id || `${jid}-${tsMs}`,
    jid,
    chat_name: chatName,
    text,
    timestamp: tsMs
  });

  if (incomingNotifications.length > 500) {
    incomingNotifications = incomingNotifications.slice(-500);
  }
}

function bindStoreEvents() {
  // Track contacts for reliable display names
  sock.ev.on('contacts.upsert', (newContacts) => {
    for (const c of newContacts || []) {
      const id = normalizeJid(c.id || '');
      if (!id) continue;
      contacts[id] = {
        ...(contacts[id] || {}),
        ...c,
        id
      };
    }
  });

  sock.ev.on('contacts.update', (updates) => {
    for (const c of updates || []) {
      const id = normalizeJid(c.id || '');
      if (!id) continue;
      contacts[id] = {
        ...(contacts[id] || {}),
        ...c,
        id
      };
    }
  });

  // Track chats
  sock.ev.on('chats.upsert', (newChats) => {
    for (const chat of newChats) {
      const jid = normalizeJid(chat.id || '');
      if (!jid) continue;
      chats[jid] = {
        ...(chats[jid] || {}),
        ...chat,
        id: jid,
        conversationTimestamp: chat.conversationTimestamp || 0
      };
    }
  });

  sock.ev.on('chats.update', (updates) => {
    for (const update of updates) {
      const jid = normalizeJid(update.id || '');
      if (!jid) continue;
      chats[jid] = {
        ...(chats[jid] || { id: jid }),
        ...update
      };
    }
  });

  // Track messages
  sock.ev.on('messages.upsert', ({ messages: newMsgs }) => {
    upsertMessages(newMsgs);
    for (const msg of newMsgs || []) {
      queueIncomingNotification(msg);
    }
  });

  sock.ev.on('messages.update', (updates) => {
    for (const { key, update } of updates) {
      const jid = normalizeJid(key.remoteJid || '');
      if (!messages[jid]) continue;
      const msg = messages[jid].find(m => m.key?.id === key.id);
      if (msg) Object.assign(msg, update);
    }
  });

  // Track history sync
  sock.ev.on('messaging-history.set', ({ chats: histChats, messages: histMsgs }) => {
    for (const chat of (histChats || [])) {
      const jid = normalizeJid(chat.id || '');
      if (!jid) continue;
      if (!chats[jid]) {
        chats[jid] = {
          id: jid,
          name: chat.name,
          conversationTimestamp: chat.conversationTimestamp || 0
        };
      }
    }
    upsertMessages(histMsgs || []);
  });
}

async function connectToWhatsApp() {
  if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });

  // NOTE: useMultiFileAuthState is for dev/demo ONLY — replace with a proper
  // SQL/NoSQL/Redis auth state in production (per Baileys v7 docs).
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  // Enable info logging so we can see connection errors in terminal
  const logger = pino({ level: 'info' });

  sock = makeWASocket({
    logger,
    auth: state,
    version: [2, 3000, 1034074495], // hardcoded working WA Web version fix for 405
    browser: Browsers.ubuntu('Chrome'), 
    markOnlineOnConnect: false,
    getMessage,
  });

  // Bind our manual store to socket events
  bindStoreEvents();

  console.log('[WA] Socket created, waiting for connection...');

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrCode = qr;
      waStatus = 'qr_ready';
      console.log('[WA] QR code generated. Scan it in the app.');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errMsg = lastDisconnect?.error?.message || `code ${statusCode}`;
      waStatus = 'disconnected';
      qrCode = null;
      lastError = `Connection closed: ${errMsg}`;
      console.log(`[WA] ${lastError}`);

      if (statusCode === DisconnectReason.loggedOut) {
        // User explicitly logged out — clear auth and stop
        console.log('[WA] Logged out. Clearing auth credentials.');
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        reconnectAttempts = 0;
        return;
      }

      if (statusCode === DisconnectReason.badSession) {
        // Corrupted session — wipe it and start fresh
        console.log('[WA] Bad session. Clearing auth and reconnecting...');
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        reconnectAttempts = 0;
        setTimeout(connectToWhatsApp, 2000);
        return;
      }

      // restartRequired: fired after QR scan before auth completes (per docs)
      if (statusCode === DisconnectReason.restartRequired) {
        console.log('[WA] Restart required (post-QR). Reconnecting...');
        reconnectAttempts = 0;
        setTimeout(connectToWhatsApp, 1000);
        return;
      }

      // All other disconnects (including unknown codes like 405) —
      // reconnect with exponential backoff to avoid hammering WhatsApp
      reconnectAttempts++;
      const delay = Math.min(3000 * reconnectAttempts, 30000); // max 30s
      console.log(`[WA] Connection closed (code: ${statusCode}). Attempt ${reconnectAttempts}, retrying in ${delay}ms...`);
      setTimeout(connectToWhatsApp, delay);
    }

    if (connection === 'open') {
      waStatus = 'connected';
      qrCode = null;
      console.log('[WA] Connected!');
    }
  });

  sock.ev.on('creds.update', saveCreds);
}

// ── Exported helpers ──────────────────────────────────────────────────────────
export { connectToWhatsApp };

export function getWAStatus() {
  return { status: waStatus, qr: qrCode, error: lastError, attempts: reconnectAttempts };
}

export function hasWACredentials() {
  // Check if WhatsApp credentials exist in wa_auth
  return fs.existsSync(AUTH_DIR) && fs.readdirSync(AUTH_DIR).length > 0;
}

export async function resetWhatsApp() {
  try {
    if (sock) {
      await sock.logout();
    }
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
    qrCode = null;
    waStatus = 'initializing';
    reconnectAttempts = 0;
    lastError = null;
    console.log('[WA] Auth cleared, restart required');
  } catch (e) {
    console.error('[WA] Reset error:', e);
    throw e;
  }
}

export async function getRecentChats(limit = 5) {
  if (!sock || waStatus !== 'connected') {
    throw new Error('WhatsApp not connected');
  }

  // Build candidates from both chat store and message store to avoid missing chats.
  const candidateIds = new Set([
    ...Object.keys(chats || {}),
    ...Object.keys(messages || {})
  ]);

  const recent = [...candidateIds]
    .filter((id) => id && !id.endsWith('@broadcast'))
    .map((id) => {
      const chat = chats[id] || { id };
      const jidMsgs = messages[id] || [];
      const lastMsgTs = jidMsgs.length
        ? toNumberTimestamp(jidMsgs[jidMsgs.length - 1]?.messageTimestamp)
        : 0;
      const chatTs = toNumberTimestamp(chat.conversationTimestamp);
      return { ...chat, id, __sortTs: Math.max(chatTs, lastMsgTs) };
    })
    .sort((a, b) => (b.__sortTs || 0) - (a.__sortTs || 0))
    .slice(0, limit);

  const results = [];
  for (const chat of recent) {
    const jidMsgs = messages[chat.id] || [];
    const normalizedJid = normalizeJid(chat.id);
    const jidPart = normalizedJid.split('@')[0];
    const isGroup = normalizedJid.endsWith('@g.us');

    const sortedMsgs = [...jidMsgs]
      .sort((a, b) => toNumberTimestamp(a?.messageTimestamp) - toNumberTimestamp(b?.messageTimestamp));

    // Extract a deeper conversation window, preserving message order.
    const messageTexts = sortedMsgs
      .slice(-120)
      .map(extractMessageText)
      .filter(Boolean)
      .slice(-20);

    // Build a robust display name priority chain
    const contact = contacts[normalizedJid] || {};
    const latestMsgWithName = [...sortedMsgs].reverse().find(m => !!m.pushName);
    const messagePushName = latestMsgWithName?.pushName || '';
    const lastIncomingTs = [...sortedMsgs].reverse().find(m => !m?.key?.fromMe)?.messageTimestamp;
    const lastMessageTs = sortedMsgs.length ? sortedMsgs[sortedMsgs.length - 1].messageTimestamp : chat.conversationTimestamp;
    const displayName =
      chat.subject ||
      chat.name ||
      contact.name ||
      contact.notify ||
      contact.verifiedName ||
      contact.pushName ||
      messagePushName ||
      (isGroup ? `Group ${jidPart.slice(0, 8)}` : jidPart);

    results.push({
      jid: normalizedJid,
      chat_name: displayName,
      messages: messageTexts,
      last_message: messageTexts[messageTexts.length - 1] || '',
      unread_count: Number(chat.unreadCount || 0),
      last_message_ts: toNumberTimestamp(lastMessageTs),
      last_incoming_ts: toNumberTimestamp(lastIncomingTs)
    });
  }

  return results
    .sort((a, b) => (b.last_message_ts || 0) - (a.last_message_ts || 0));
}

export async function sendWAMessage(jid, text) {
  if (!sock || waStatus !== 'connected') {
    throw new Error('WhatsApp not connected');
  }

  const base = normalizeJid(jid || '');
  const user = base.split('@')[0] || base;
  const candidates = [];

  if (base) candidates.push(base);
  if (base.endsWith('@lid')) candidates.push(`${user}@s.whatsapp.net`);
  if (!base.includes('@')) candidates.push(`${base}@s.whatsapp.net`);

  const uniqueCandidates = [...new Set(candidates)];
  let lastErr = null;

  for (const candidate of uniqueCandidates) {
    try {
      if (candidate.endsWith('@s.whatsapp.net') && sock.onWhatsApp) {
        const check = await sock.onWhatsApp(candidate);
        if (Array.isArray(check) && check[0] && check[0].exists === false) {
          continue;
        }
      }
      return await sock.sendMessage(candidate, { text });
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr || new Error(`Could not send message to ${jid}`);
}

export function getWANotificationsSince(sinceMs = 0) {
  const since = Number(sinceMs) || 0;
  const updates = incomingNotifications.filter((n) => (n.timestamp || 0) > since);
  return {
    updates,
    now: Date.now()
  };
}
