import express from 'express';
import { google } from 'googleapis';
import { GoogleGenerativeAI } from '@google/generative-ai';
import fs from 'fs';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { connectToWhatsApp, getWAStatus, getRecentChats, sendWAMessage, resetWhatsApp, hasWACredentials, getWANotificationsSince } from './whatsapp.js';

dotenv.config();

// Start WhatsApp connection in background
connectToWhatsApp().catch(err => console.error('[WA] Init error:', err));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const EMAIL_MODEL = process.env.GEMINI_EMAIL_MODEL || 'gemini-2.5-flash';
const WA_MODEL = process.env.GEMINI_WA_MODEL || 'gemini-2.5-pro';
let waLastAnalyzedAt = 0;

// Serve static frontend files (React dist folder)
app.use(express.static(path.join(__dirname, 'desktop-frontend', 'dist')));

// Gemini Setup
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// OAuth2 Setup
const CREDENTIALS_PATH = path.join(__dirname, 'credentials.json');
const TOKEN_PATH = path.join(__dirname, 'token.json');
let oAuth2Client;

try {
  const content = fs.readFileSync(CREDENTIALS_PATH, 'utf8');
  const credentials = JSON.parse(content);
  const { client_secret, client_id, redirect_uris } = credentials.installed;
  oAuth2Client = new google.auth.OAuth2(
    client_id, client_secret, redirect_uris[0]
  );
} catch (err) {
  console.error("Error loading credentials.json:", err);
  process.exit(1);
}

const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];

// ── Load saved credentials on startup ──────────────────────────────────────
if (fs.existsSync(TOKEN_PATH)) {
  try {
    const tokens = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
    oAuth2Client.setCredentials(tokens);
    console.log('[Auth] Credentials loaded from disk');
  } catch (err) {
    console.error('[Auth] Failed to load credentials:', err.message);
  }
}

// Endpoints
app.get('/auth', (req, res) => {
  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
  });
  res.redirect(authUrl);
});

// ── Check auth status (for frontend) ────────────────────────────────────────
app.get('/api/auth/check', (req, res) => {
  const isAuthenticated = Object.keys(oAuth2Client.credentials).length > 0 || fs.existsSync(TOKEN_PATH);
  res.json({ authenticated: isAuthenticated });
});

// ── Logout endpoint ────────────────────────────────────────────────────────
app.post('/api/auth/logout', (req, res) => {
  try {
    if (fs.existsSync(TOKEN_PATH)) {
      fs.unlinkSync(TOKEN_PATH);
    }
    oAuth2Client.setCredentials({});
    res.json({ ok: true, message: 'Logged out successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/oauth2callback', async (req, res) => {
  const code = req.query.code;
  if (!code) {
    return res.status(400).send("No code provided.");
  }
  try {
    const { tokens } = await oAuth2Client.getToken(code);
    oAuth2Client.setCredentials(tokens);
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens));
    res.redirect('/');
  } catch (err) {
    console.error("Error retrieving access token", err);
    res.status(500).send("Authentication failed");
  }
});

// Middleware to check if authenticated
const checkAuth = (req, res, next) => {
  if (Object.keys(oAuth2Client.credentials).length === 0) {
    if (fs.existsSync(TOKEN_PATH)) {
      oAuth2Client.setCredentials(JSON.parse(fs.readFileSync(TOKEN_PATH)));
      next();
    } else {
      return res.status(401).json({ error: "Not authenticated", authUrl: '/auth' });
    }
  } else {
    next();
  }
};

app.get('/api/emails', checkAuth, async (req, res) => {
  try {
    const gmail = google.gmail({ version: 'v1', auth: oAuth2Client });
    // Fetch last 5 emails (reduced from 10 to save quota)
    const response = await gmail.users.messages.list({
      userId: 'me',
      maxResults: 5,
    });

    const messages = response.data.messages;
    if (!messages || messages.length === 0) {
      return res.json([]);
    }

    const emailDetails = [];
    for (const msg of messages) {
      const messageResponse = await gmail.users.messages.get({
        userId: 'me',
        id: msg.id,
      });
      const data = messageResponse.data;
      const headers = data.payload.headers;
      const subjectHeader = headers.find(h => h.name === 'Subject');
      const fromHeader = headers.find(h => h.name === 'From');
      const dateHeader = headers.find(h => h.name === 'Date');

      emailDetails.push({
        id: msg.id,
        subject: subjectHeader ? subjectHeader.value : 'No Subject',
        from: fromHeader ? fromHeader.value : 'Unknown',
        date: dateHeader ? dateHeader.value : 'Unknown',
        snippet: (data.snippet || '').substring(0, 200) // limit snippet length
      });
    }

    // Optimized prompt - shorter, fewer tokens
    const prompt = `Analyze these emails. Return ONLY a JSON array with no markdown.
Each item: {id, summary (1 line), importance ("high"|"medium"|"low"), action ("reply"|"read"|"ignore"), reason, urgent_today (bool)}

Rules: High=deadlines/personal/urgent. Medium=useful. Low=promo/spam. Be strict.

Emails: ${JSON.stringify(emailDetails)}`;

    try {
      const model = genAI.getGenerativeModel({
          model: EMAIL_MODEL,
          generationConfig: { responseMimeType: "application/json" }
      });

      const result = await model.generateContent(prompt);
      let textResponse = result.response.text();
      textResponse = textResponse.replace(/\`\`\`json|\`\`\`/g, "").trim();
      const parsedData = JSON.parse(textResponse);

      // Merge AI insights with original email details
      let finalData = parsedData.map((item, index) => {
        const original = emailDetails.find(e => e.id === item.id) || emailDetails[index];
        return { ...original, ...item };
      });

      res.json(finalData);
    } catch (geminiErr) {
      const errStr = geminiErr.toString();
      if (errStr.includes('429') || errStr.includes('quota') || errStr.includes('Too Many Requests') || errStr.includes('RESOURCE_EXHAUSTED')) {
        return res.status(429).json({ 
          error: '429: Gemini quota exceeded. Free tier limit is 5 requests/minute. Please wait 60 seconds before retrying.'
        });
      }
      throw geminiErr;
    }
  } catch (error) {
    console.error("API error:", error.message);
    if(error.response && error.response.status === 401) {
        try { fs.unlinkSync(TOKEN_PATH); } catch {}
        res.status(401).json({ error: "Token expired", authUrl: '/auth' });
    } else {
        res.status(500).json({ error: error.message || "Failed to process emails" });
    }
  }
});

// ── WhatsApp Status ─────────────────────────────────────────────────────────
app.get('/api/wa/status', (req, res) => {
  res.json(getWAStatus());
});

// ── Check if WhatsApp credentials exist ────────────────────────────────────
app.get('/api/wa/has-credentials', (req, res) => {
  res.json({ hasCredentials: hasWACredentials() });
});

// ── WhatsApp Real-time Updates ──────────────────────────────────────────────
app.get('/api/wa/updates', (req, res) => {
  const since = Number(req.query.since || 0);
  res.json(getWANotificationsSince(since));
});

// ── WhatsApp Analyze ─────────────────────────────────────────────────────────
app.get('/api/wa/analyze', async (req, res) => {
  try {
    // Return a much wider list for UI completeness (groups + personal chats).
    const chats = await getRecentChats(50);
    if (!chats.length) return res.json([]);

    // Send only new/unread subset to Gemini to reduce usage.
    const candidates = chats
      .filter((c) => (c.unread_count || 0) > 0 || (c.last_incoming_ts || 0) > waLastAnalyzedAt)
      .slice(0, 5);

    const analysisInput = candidates.map((c) => ({
      jid: c.jid,
      chat_name: c.chat_name,
      messages: c.messages,
      last_message: c.last_message
    }));

    let aiByJid = new Map();
    if (analysisInput.length > 0) {
      // Use AI only for triage labels and suggested reply. Keep summary/reason from raw messages.
      const waPrompt = `Analyze these WhatsApp chats. Return ONLY JSON array, no markdown.

  Each item MUST be: {jid, importance ("high"|"medium"|"low"), action ("reply"|"read"|"ignore"), suggested_reply}
  Use the exact same jid values from input.
  Do not invent facts. Classify from the provided messages only.

Rules:
- High: direct questions, personal, urgent
- Medium: info updates
- Low: memes, casual

Chats:
${JSON.stringify(analysisInput)}`;

      const model = genAI.getGenerativeModel({
        model: WA_MODEL,
        generationConfig: { responseMimeType: 'application/json' }
      });
      const result = await model.generateContent(waPrompt);
      let text = result.response.text();
      text = text.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(text);
      aiByJid = new Map((Array.isArray(parsed) ? parsed : []).map((item) => [item?.jid, item]));
    }

    const merged = chats.map((base) => {
      const aiItem = aiByJid.get(base.jid) || {};
      const lastTwo = (base.messages || []).slice(-2);
      const summary = lastTwo.length ? lastTwo.join(' | ').slice(0, 220) : (base.last_message || '[No text preview]');
      const isNew = (base.unread_count || 0) > 0 || (base.last_incoming_ts || 0) > waLastAnalyzedAt;
      return {
        jid: base.jid,
        chat_name: base.chat_name,
        messages: base.messages,
        summary,
        importance: ['high', 'medium', 'low'].includes(aiItem?.importance)
          ? aiItem.importance
          : ((base.unread_count || 0) > 0 ? 'high' : 'medium'),
        action: ['reply', 'read', 'ignore'].includes(aiItem?.action)
          ? aiItem.action
          : ((base.unread_count || 0) > 0 ? 'reply' : 'read'),
        reason: isNew ? 'New or unread activity in this chat.' : 'No new unread activity; shown for top chats coverage.',
        suggested_reply: aiItem?.suggested_reply || ''
      };
    });

    waLastAnalyzedAt = Math.floor(Date.now() / 1000);
    res.json(merged);
  } catch (err) {
    console.error('[WA analyze]', err.message);
    
    const errStr = err.toString();
    if (errStr.includes('429') || errStr.includes('quota') || errStr.includes('Too Many Requests') || errStr.includes('RESOURCE_EXHAUSTED')) {
      return res.status(429).json({ 
        error: '429: Gemini quota exceeded. Free tier limit is 5 requests/minute. Please wait 60 seconds before retrying.'
      });
    }
    
    if (err.message.includes('WhatsApp not connected')) {
      res.status(503).json({ error: 'WhatsApp not connected' });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
});

// ── WhatsApp Send ────────────────────────────────────────────────────────────
app.post('/api/wa/send', express.json(), async (req, res) => {
  const { jid, message } = req.body;
  if (!jid || !message) return res.status(400).json({ error: 'jid and message required' });
  
  try {
    console.log(`[WA send] Sending to ${jid}: "${message.substring(0, 50)}${message.length > 50 ? '...' : ''}"`);
    const result = await sendWAMessage(jid, message);
    console.log('[WA send] ✓ Message sent successfully to', jid, '| Key:', result?.key?.id || 'unknown');
    res.json({ 
      ok: true, 
      message: 'Message sent successfully',
      jid, 
      messageKey: result?.key?.id 
    });
  } catch (err) {
    console.error('[WA send] ✗ Error:', {
      jid,
      message: message.substring(0, 50),
      error: err.message,
      stack: err.stack?.split('\n').slice(0, 3).join(' | ')
    });
    res.status(500).json({ 
      error: err.message,
      details: 'Failed to send WhatsApp message. Check that WhatsApp is connected and the chat number is valid.'
    });
  }
});

// ── WhatsApp Reset ───────────────────────────────────────────────────────────
app.post('/api/wa/reset', async (req, res) => {
  try {
    await resetWhatsApp();
    res.json({ ok: true, message: 'WhatsApp reset. Restart the app to reconnect.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── WhatsApp Chat Priority Analysis ────────────────────────────────────────
app.get('/api/wa/analyze-priority', async (req, res) => {
  try {
    const chats = await getRecentChats(50);
    if (!chats.length) return res.json([]);

    // Format input for Gemini with all necessary context
    const analysisInput = chats.map((c) => ({
      chat_name: c.chat_name,
      last_message: c.last_message || '[No message]',
      messages_preview: (c.messages || []).slice(-3).join(' | ') || '[No messages]',
      unread_count: c.unread_count || 0,
      is_group: c.jid.includes('@g.us')
    }));

    const priorityPrompt = `You are a smart personal assistant. Analyze these WhatsApp chats and return ONLY a valid JSON array. No markdown, no code blocks.

For each chat, return exactly:
{
  "chat_name": "string",
  "summary": "1-line max 12-15 words",
  "importance": "high" | "medium" | "low",
  "action": "reply" | "read" | "ignore",
  "reason": "max 8 words"
}

STRICT Rules:
- HIGH only if: direct question, urgent request, personal needing reply
- MEDIUM if: useful info but no urgency
- LOW if: memes, random chat, noise, spam
- Be VERY strict: most should be medium/low, only few high
- action="ignore" → when no action needed
- DO NOT list messages, DO NOT repeat content
- Keep summaries minimal and clean

Analyze these chats:
${JSON.stringify(analysisInput)}`;

    const model = genAI.getGenerativeModel({
      model: WA_MODEL,
      generationConfig: { responseMimeType: 'application/json' }
    });

    const result = await model.generateContent(priorityPrompt);
    let text = result.response.text();
    
    // Clean up response
    text = text.replace(/```json|```/g, '').trim();
    
    // Try to extract JSON if wrapped in extra text
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      text = jsonMatch[0];
    }

    const analyzed = JSON.parse(text);

    // Validate and clean response
    const cleaned = (Array.isArray(analyzed) ? analyzed : []).map((item, idx) => {
      const chat = chats[idx] || {};
      return {
        chat_name: (item.chat_name || chat.chat_name || 'Unknown').substring(0, 100),
        summary: (item.summary || '').substring(0, 100).trim(),
        importance: ['high', 'medium', 'low'].includes(item.importance) ? item.importance : 'medium',
        action: ['reply', 'read', 'ignore'].includes(item.action) ? item.action : 'read',
        reason: (item.reason || '').substring(0, 50).trim()
      };
    });

    res.json(cleaned);
  } catch (err) {
    console.error('[WA analyze-priority]', err.message);
    
    const errStr = err.toString();
    if (errStr.includes('429') || errStr.includes('quota') || errStr.includes('Too Many Requests') || errStr.includes('RESOURCE_EXHAUSTED')) {
      return res.status(429).json({ 
        error: '429: Gemini quota exceeded. Free tier limit is 5 requests/minute. Please wait 60 seconds before retrying.'
      });
    }
    
    if (err.message.includes('WhatsApp not connected')) {
      res.status(503).json({ error: 'WhatsApp not connected' });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});