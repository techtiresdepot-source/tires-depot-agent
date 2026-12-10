'use strict';

require('dotenv').config();
const express = require('express');
const crypto  = require('crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { handleMessage, socialReply, getLeadsCSV } = require('./agent');

const app  = express();
const PORT = process.env.PORT || 3000;
const WHATSAPP_MANUAL_PAUSE_MINUTES = 10;
const manualReplyExpiry = new Map();

app.use(express.json({
  verify: (req, _res, buf) => { req.rawBody = buf; }
}));

// ── Helpers ──────────────────────────────────────────────────────────────────
function verifyMetaSignature(req) {
  const sig = req.headers['x-hub-signature-256'];
  if (!sig) return false;
  const expected = 'sha256=' + crypto
    .createHmac('sha256', process.env.META_APP_SECRET)
    .update(req.rawBody)
    .digest('hex');
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

function recordManualWhatsAppReplies(entries) {
  const now = Date.now();
  for (const entry of entries) {
    for (const { field, value } of entry.changes || []) {
      if (field !== 'smb_message_echoes' || !value?.metadata?.phone_number_id
        || value.metadata.phone_number_id !== process.env.WHATSAPP_PHONE_ID) continue;

      for (const echo of value.message_echoes || []) {
        const recipient = echo.to || echo.to_user_id;
        const sentAt = Number(echo.timestamp) * 1000;
        const expiresAt = Math.min(sentAt, now) + WHATSAPP_MANUAL_PAUSE_MINUTES * 60_000;
        if (!recipient || !Number.isFinite(sentAt) || expiresAt <= now
          || expiresAt <= (manualReplyExpiry.get(recipient) ?? 0)) continue;

        manualReplyExpiry.set(recipient, expiresAt);
        setTimeout(() => {
          if (manualReplyExpiry.get(recipient) === expiresAt) manualReplyExpiry.delete(recipient);
        }, expiresAt - now).unref();
      }
    }
  }
}

function isWhatsAppPaused(recipient) {
  return (manualReplyExpiry.get(recipient) ?? 0) > Date.now();
}

async function sendWhatsApp(to, text) {
  if (isWhatsAppPaused(to)) return;
  const res = await fetch(
    `https://graph.facebook.com/v19.0/${process.env.WHATSAPP_PHONE_ID}/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}` },
      body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } }),
    }
  );
  if (!res.ok) console.error('WhatsApp send error:', await res.text());
}

const socialAccounts = [
  {
    brand: 'tires',
    pageId: process.env.META_TIRES_PAGE_ID,
    instagramId: process.env.META_TIRES_INSTAGRAM_ID,
    pageToken: process.env.META_TIRES_PAGE_ACCESS_TOKEN,
    commentToken: process.env.META_TIRES_COMMENT_ACCESS_TOKEN,
    instagramCommentToken: process.env.META_TIRES_INSTAGRAM_COMMENT_ACCESS_TOKEN,
  },
  {
    brand: 'delta',
    pageId: process.env.META_DELTA_PAGE_ID,
    instagramId: process.env.META_DELTA_INSTAGRAM_ID,
    pageToken: process.env.META_DELTA_PAGE_ACCESS_TOKEN,
    commentToken: process.env.META_DELTA_COMMENT_ACCESS_TOKEN,
    instagramCommentToken: process.env.META_DELTA_INSTAGRAM_COMMENT_ACCESS_TOKEN,
  },
];

function findSocialAccount(platform, accountId) {
  if (!accountId) return null;
  const matches = socialAccounts.filter(account =>
    (platform === 'instagram' ? account.instagramId : account.pageId) === accountId
  );
  if (matches.length !== 1) return null;
  const [account] = matches;
  return account.pageId ? account : null;
}

async function sendInstagramOrFB(account, recipientId, text) {
  const res = await fetch(
    `https://graph.facebook.com/v23.0/${encodeURIComponent(account.pageId)}/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.pageToken}` },
      body: JSON.stringify({
        messaging_type: 'RESPONSE', recipient: { id: recipientId }, message: { text },
      }),
    }
  );
  if (!res.ok) {
    const result = await res.json().catch(() => ({}));
    console.error('[SOCIAL SEND ERROR]', account.brand, res.status, result.error?.code);
  }
}

const commentStateDir = process.env.META_SOCIAL_COMMENT_STATE_DIR
  || (process.env.RAILWAY_VOLUME_MOUNT_PATH
    ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'social-comment-replies')
    : null);

function publicCommentEvent(platform, account, change) {
  const data = change?.value;
  if (!data?.from?.id || data.is_hidden) return null;
  if ([account.pageId, account.instagramId, data.self_ig_scoped_id].includes(data.from.id)) return null;
  if (platform === 'page') {
    if (change.field !== 'feed' || data.item !== 'comment' || data.verb !== 'add') return null;
    if (!data.post_id?.startsWith(`${account.pageId}_`)) return null;
    if (data.parent_id && data.parent_id !== data.post_id) return null;
    return { id: data.comment_id, text: data.message };
  }
  if (change.field !== 'comments' || data.parent_id || !data.media?.id) return null;
  return { id: data.comment_id ?? data.id, text: data.text };
}

async function replyToPublicComments(platform, account, changes) {
  const enabled = platform === 'page' ? process.env.META_FACEBOOK_COMMENT_REPLIES
    : process.env.META_INSTAGRAM_COMMENT_REPLIES;
  const token = platform === 'page' ? account.commentToken : account.instagramCommentToken;
  if (enabled !== 'true' || !token || !commentStateDir) return;

  for (const change of changes || []) {
    const comment = publicCommentEvent(platform, account, change);
    if (!comment || !/^\d+(?:_\d+)?$/.test(comment.id || '') || typeof comment.text !== 'string') continue;
    const text = socialReply(comment.text, account.brand);
    if (!text) continue;

    const key = crypto.createHash('sha256').update(`${platform}:${comment.id}`).digest('hex');
    const marker = path.join(commentStateDir, key);
    try {
      await fs.mkdir(commentStateDir, { recursive: true });
      await fs.writeFile(marker, '', { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code !== 'EEXIST') console.error('[SOCIAL COMMENT STATE ERROR]', err.code);
      continue;
    }

    try {
      const edge = platform === 'page' ? 'comments' : 'replies';
      const response = await fetch(`https://graph.facebook.com/v23.0/${comment.id}/${edge}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: new URLSearchParams({ message: text }),
        signal: AbortSignal.timeout(12000),
      });
      if (response.ok) {
        console.log('[SOCIAL COMMENT REPLIED]', account.brand, platform);
      } else {
        const body = await response.json().catch(() => ({}));
        console.error('[SOCIAL COMMENT ERROR]', account.brand, platform, response.status, body.error?.code);
        // A definite rejection can be retried on redelivery. Keep the marker after an ambiguous failure.
        if (response.status >= 400 && response.status < 500 && response.status !== 408) await fs.unlink(marker);
      }
    } catch (err) {
      console.error('[SOCIAL COMMENT ERROR]', account.brand, platform, err.name);
    }
  }
}

const MEDIA_REPLY = 'Por el momento no puedo interpretar archivos multimedia (imágenes, audios o videos). Por favor escríbeme en texto y con gusto te ayudo 🛞';

// ── Webhook verification (GET) ────────────────────────────────────────────────
app.get('/webhook', (req, res) => {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === process.env.META_VERIFY_TOKEN) {
    console.log('Webhook verified ✓');
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// ── Incoming messages (POST) ──────────────────────────────────────────────────
app.post('/webhook', async (req, res) => {
  res.sendStatus(200);

  if (!verifyMetaSignature(req)) {
    console.warn('Invalid signature — request ignored');
    return;
  }

  const body     = req.body;
  if (!body?.object) return;
  const platform = body.object;

  try {
    const entries = body.entry || [];
    if (platform === 'whatsapp_business_account') recordManualWhatsAppReplies(entries);
    for (const entry of entries) {

      // ── WhatsApp ────────────────────────────────────────────────────────────
      if (platform === 'whatsapp_business_account') {
        for (const change of entry.changes || []) {
          const phoneId = change.value?.metadata?.phone_number_id;
          if (phoneId && phoneId !== process.env.WHATSAPP_PHONE_ID) continue;
          const messages = change.value?.messages;
          if (!messages) continue;

          for (const msg of messages) {
            const userId = msg.from;
            if (!userId || isWhatsAppPaused(userId)) continue;

            if (msg.type === 'text') {
              const text = msg.text.body;
              console.log(`[WA] ${userId}: ${text}`);
              const reply = await handleMessage(userId, text, 'whatsapp');
              await sendWhatsApp(userId, reply);
              // Send service center location+photo when client confirms mounting
              if (/monte|montar|instala/i.test(text) && /centro de servicios|9710|bay#1/i.test(reply)) {
                await sendServiceCenterInfo(userId).catch(e => console.error('Service center info error:', e.message));
              }
            } else {
              console.log(`[WA] ${userId}: [${msg.type}]`);
              await sendWhatsApp(userId, MEDIA_REPLY);
            }
          }
        }
      }

      // ── Instagram DM & Facebook Messenger ──────────────────────────────────
      if (platform === 'instagram' || platform === 'page') {
        const account = findSocialAccount(platform, entry.id);
        if (!account) {
          console.warn('[SOCIAL ACCOUNT UNCONFIGURED]', platform, entry.id || 'missing ID');
          continue;
        }
        await replyToPublicComments(platform, account, entry.changes);
        if (!account.pageToken) continue;
        for (const messaging of entry.messaging || []) {
          const msg = messaging.message;
          const sender = messaging.sender?.id;
          if (!msg?.text || msg.is_echo || msg.is_self || !sender || sender === entry.id) continue;
          if (messaging.recipient?.id && messaging.recipient.id !== entry.id) continue;

          const reply = await handleMessage(sender, msg.text, platform, account.brand);
          if (reply) await sendInstagramOrFB(account, sender, reply);
        }
      }
    }
  } catch (err) {
    console.error('Handler error:', err);
  }
});

// ── Send service center location + photo when client chooses mount ───────────
async function sendServiceCenterInfo(to) {
  if (isWhatsAppPaused(to)) return;
  const token = process.env.META_ACCESS_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_ID;
  const base = `https://graph.facebook.com/v19.0/${phoneId}`;
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  // Send location
  await fetch(`${base}/messages`, {
    method: 'POST', headers,
    body: JSON.stringify({
      messaging_product: 'whatsapp', to,
      type: 'location',
      location: {
        latitude: 25.876764,
        longitude: -80.355644,
        name: 'Tires Depot Service Center',
        address: '9710 NW 114 Way Bay#1, Medley FL 33178'
      }
    })
  });

  // Send photo of service center
  if (isWhatsAppPaused(to)) return;
  await fetch(`${base}/messages`, {
    method: 'POST', headers,
    body: JSON.stringify({
      messaging_product: 'whatsapp', to,
      type: 'image',
      image: {
        link: 'https://tires-depot.com/wp-content/uploads/2026/05/Centro-de-Servicios-Tires-depot.jpeg',
        caption: '🔧 Tires Depot Service Center — 9710 NW 114 Way Bay#1, Medley FL 33178 | Lun-Vie 9am-5pm | Sáb 9am-1pm | Sin cita previa'
      }
    })
  });
}

// ── Leads CSV ─────────────────────────────────────────────────────────────────
app.get('/leads', (req, res) => {
  if (req.query.token !== process.env.META_VERIFY_TOKEN) return res.status(401).send('Unauthorized');
  const csv = getLeadsCSV();
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="leads-${new Date().toISOString().slice(0,10)}.csv"`);
  res.send(csv);
});

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ status: 'ok', uptime: process.uptime() }));

app.listen(PORT, () => {
  console.log(`Tires Depot Agent running on port ${PORT}`);
  console.log(`[WHATSAPP MANUAL PAUSE] ${WHATSAPP_MANUAL_PAUSE_MINUTES} minutes`);
});
