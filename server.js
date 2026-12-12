require('dotenv').config();

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// Configure FFmpeg binary path from ffmpeg-static
if (ffmpegPath) {
  ffmpeg.setFfmpegPath(ffmpegPath);
}

const app = express();
const PORT = process.env.PORT || 3000;
const GRAPH_API_VERSION = 'v21.0';
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_UPLOAD_BYTES = 60 * 1024 * 1024; // 60 MB

// Runtime WhatsApp token (can be updated live via Admin panel without redeploying)
let runtimeWhatsAppToken = (process.env.WHATSAPP_TOKEN || '').trim();
let tokenUpdatedAt = runtimeWhatsAppToken ? new Date().toISOString() : null;

function getWhatsAppToken() {
  return runtimeWhatsAppToken;
}

function getAdminPin() {
  return (process.env.ADMIN_PIN || process.env.WEBHOOK_VERIFY_TOKEN || 'nethuna_verify_2026').trim();
}

// Ensure required directories exist on startup
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const PROCESSED_DIR = path.join(__dirname, 'processed');
const PUBLIC_DIR = path.join(__dirname, 'public');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(PROCESSED_DIR, { recursive: true });

// Core middleware
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(PUBLIC_DIR));

// ---------------------------------------------------------------------------
// In-Memory Session Store (Auto-expiring after 30 minutes)
// ---------------------------------------------------------------------------
const sessionsById = new Map();
const sessionsByCode = new Map();

function isSessionExpired(session) {
  return !session || Date.now() - session.createdAt > SESSION_TTL_MS;
}

function removeSession(session) {
  if (!session) return;
  sessionsById.delete(session.sessionId);
  sessionsByCode.delete(session.code);
}

function getValidSessionById(sessionId) {
  if (!sessionId) return null;
  const session = sessionsById.get(sessionId);
  if (!session) return null;
  if (isSessionExpired(session)) {
    removeSession(session);
    return null;
  }
  return session;
}

function getValidSessionByCode(code) {
  if (!code) return null;
  const normalized = String(code).trim().toUpperCase();
  const session = sessionsByCode.get(normalized);
  if (!session) return null;
  if (isSessionExpired(session)) {
    removeSession(session);
    return null;
  }
  return session;
}

function generateUniqueCode() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const digits = crypto.randomInt(1000, 10000);
    const code = `NETH-${digits}`;
    if (!sessionsByCode.has(code)) {
      return code;
    }
  }
  // Fallback using random hex if numeric space is somehow saturated
  const fallback = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `NETH-${fallback}`;
}

function formatMaskedPhone(rawDigits) {
  if (!rawDigits) return null;
  const digits = String(rawDigits).replace(/\D/g, '');
  if (digits.length <= 6) {
    return `+${digits}`;
  }
  const prefix = digits.slice(0, Math.min(4, digits.length - 4));
  const suffix = digits.slice(-4);
  const maskedLen = Math.max(2, digits.length - prefix.length - suffix.length);
  return `+${prefix} ${'*'.repeat(maskedLen)} ${suffix}`;
}

// Periodic cleanup of expired sessions (every 5 minutes)
setInterval(() => {
  const now = Date.now();
  for (const session of sessionsById.values()) {
    if (now - session.createdAt > SESSION_TTL_MS) {
      removeSession(session);
    }
  }
}, 5 * 60 * 1000).unref();

// ---------------------------------------------------------------------------
// Multer Upload Configuration
// ---------------------------------------------------------------------------
const ALLOWED_VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.mkv',
  '.avi',
  '.3gp',
  '.mpeg',
  '.mpg',
]);

const ALLOWED_IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
]);

function isImageFile(file) {
  const isImageMime = typeof file.mimetype === 'string' && file.mimetype.startsWith('image/');
  const ext = path.extname(file.originalname || '').toLowerCase();
  return isImageMime || ALLOWED_IMAGE_EXTENSIONS.has(ext);
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    let safeExt = '.mp4';
    if (ALLOWED_VIDEO_EXTENSIONS.has(ext) || ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      safeExt = ext;
    } else if (isImageFile(file)) {
      safeExt = '.jpg';
    }
    const uniqueName = `raw-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${safeExt}`;
    cb(null, uniqueName);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const isVideoMime = typeof file.mimetype === 'string' && file.mimetype.startsWith('video/');
    const ext = path.extname(file.originalname || '').toLowerCase();
    const isVideoExt = ALLOWED_VIDEO_EXTENSIONS.has(ext);

    if (isVideoMime || isVideoExt || isImageFile(file)) {
      return cb(null, true);
    }

    const err = new Error('Invalid file type. Please upload a valid video or photo file.');
    err.statusCode = 400;
    return cb(err);
  },
});

// ---------------------------------------------------------------------------
// Helpers: File Cleanup, FFmpeg Processing, WhatsApp Cloud API
// ---------------------------------------------------------------------------
async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.error(`[Cleanup] Failed to remove ${filePath}:`, err.message);
    }
  }
}

function processVideoTo1080p(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .outputOptions([
        '-vf', 'scale=1080:-2',
        '-r', '30',
        '-c:v', 'libx264',
        '-profile:v', 'high',
        '-level', '4.2',
        '-pix_fmt', 'yuv420p',
        '-preset', 'veryfast',
        '-threads', '2',
        '-b:v', '3500k',
        '-maxrate', '4000k',
        '-bufsize', '8000k',
        '-map', '0:v:0',
        '-map', '0:a?',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-movflags', '+faststart',
      ])
      .format('mp4')
      .on('end', () => resolve(outputPath))
      .on('error', (err, _stdout, stderr) => {
        const detail = stderr ? stderr.trim().split('\n').slice(-3).join(' | ') : err.message;
        const wrapped = new Error(`Video optimization failed: ${detail || err.message}`);
        wrapped.statusCode = 500;
        reject(wrapped);
      })
      .save(outputPath);
  });
}

function processImageToHD(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .outputOptions([
        '-vf', "scale='min(1920,iw)':-2",
        '-q:v', '2',
        '-frames:v', '1',
      ])
      .on('end', () => resolve(outputPath))
      .on('error', (err, _stdout, stderr) => {
        const detail = stderr ? stderr.trim().split('\n').slice(-3).join(' | ') : err.message;
        const wrapped = new Error(`Photo optimization failed: ${detail || err.message}`);
        wrapped.statusCode = 500;
        reject(wrapped);
      })
      .save(outputPath);
  });
}

async function sendWhatsAppText(toPhoneDigits, bodyText) {
  const token = getWhatsAppToken();
  const phoneNumberId = process.env.PHONE_NUMBER_ID;

  if (!token || !phoneNumberId) {
    console.warn('[WhatsApp] Missing WHATSAPP_TOKEN or PHONE_NUMBER_ID; skipping text reply.');
    return null;
  }

  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: toPhoneDigits,
      type: 'text',
      text: { body: bodyText },
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const apiMsg = data?.error?.message || `HTTP ${response.status}`;
    throw new Error(`WhatsApp text send failed: ${apiMsg}`);
  }
  return data;
}

async function uploadMediaToWhatsApp(filePath, mimeType, fileName) {
  const token = getWhatsAppToken();
  const phoneNumberId = process.env.PHONE_NUMBER_ID;

  const fileBuffer = await fs.promises.readFile(filePath);
  const formData = new FormData();
  formData.append('messaging_product', 'whatsapp');
  formData.append('type', mimeType);
  formData.append(
    'file',
    new Blob([fileBuffer], { type: mimeType }),
    fileName
  );

  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneNumberId}/media`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
    },
    body: formData,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.id) {
    const apiMsg = data?.error?.message || `HTTP ${response.status}`;
    const err = new Error(`WhatsApp media upload failed: ${apiMsg}`);
    err.statusCode = 502;
    throw err;
  }

  return data.id;
}

async function sendWhatsAppMedia(toPhoneDigits, mediaId, mediaType) {
  const token = getWhatsAppToken();
  const phoneNumberId = process.env.PHONE_NUMBER_ID;

  const caption =
    mediaType === 'image'
      ? '✨ Optimized in HD by WhatsappHD by Nethuna!\n\nSave this photo to your gallery, select it in WhatsApp Status, and tap the HD icon at the top before posting.'
      : '✨ Optimized in 1080p by WhatsappHD by Nethuna!\n\nSave this video to your gallery, select it in WhatsApp Status, and tap the HD icon at the top before posting.';

  const payload =
    mediaType === 'image'
      ? {
          messaging_product: 'whatsapp',
          to: toPhoneDigits,
          type: 'image',
          image: {
            id: mediaId,
            caption,
          },
        }
      : {
          messaging_product: 'whatsapp',
          to: toPhoneDigits,
          type: 'video',
          video: {
            id: mediaId,
            caption,
          },
        };

  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const apiMsg = data?.error?.message || `HTTP ${response.status}`;
    const err = new Error(`WhatsApp delivery failed: ${apiMsg}`);
    err.statusCode = 502;
    throw err;
  }

  return data;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'WhatsappHD by Nethuna' });
});

// Admin: Check current token status (masked)
app.get('/api/admin/token-status', (_req, res) => {
  const token = getWhatsAppToken();
  const preview =
    token && token.length > 16
      ? `${token.slice(0, 10)}...${token.slice(-6)}`
      : token
        ? 'Configured'
        : null;
  res.json({
    configured: Boolean(token),
    preview,
    updatedAt: tokenUpdatedAt,
  });
});

// Admin: Live-update WhatsApp token without redeploying
app.post('/api/admin/token', async (req, res) => {
  const pin = String(req.body?.pin || '').trim();
  const newToken = String(req.body?.token || '').trim();

  if (!pin || pin !== getAdminPin()) {
    return res.status(403).json({ error: 'Invalid Admin PIN / Verify Token.' });
  }

  if (!newToken || newToken.length < 20) {
    return res.status(400).json({ error: 'Please paste a valid Meta WhatsApp Access Token.' });
  }

  // Validate token live against Meta Graph API if PHONE_NUMBER_ID is configured
  const phoneNumberId = process.env.PHONE_NUMBER_ID;
  if (phoneNumberId) {
    try {
      const checkRes = await fetch(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneNumberId}?fields=id,display_phone_number`,
        {
          headers: { Authorization: `Bearer ${newToken}` },
        }
      );
      const checkData = await checkRes.json().catch(() => ({}));
      if (!checkRes.ok) {
        const msg = checkData?.error?.message || `HTTP ${checkRes.status}`;
        return res.status(400).json({ error: `Meta rejected this token: ${msg}` });
      }
    } catch (err) {
      return res.status(502).json({ error: `Could not verify token with Meta: ${err.message}` });
    }
  }

  runtimeWhatsAppToken = newToken;
  tokenUpdatedAt = new Date().toISOString();
  console.log('[Admin] WhatsApp token updated live at', tokenUpdatedAt);

  return res.json({
    success: true,
    message: 'WhatsApp token verified and updated live!',
    preview: `${newToken.slice(0, 10)}...${newToken.slice(-6)}`,
    updatedAt: tokenUpdatedAt,
  });
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Create a new activation session
app.post('/api/session', (_req, res) => {
  const sessionId = crypto.randomUUID();
  const code = generateUniqueCode();
  const session = {
    sessionId,
    code,
    status: 'pending',
    phoneNumber: null,
    createdAt: Date.now(),
  };

  sessionsById.set(sessionId, session);
  sessionsByCode.set(code, session);

  const botNumber = (process.env.BOT_PHONE_NUMBER || '').replace(/\D/g, '');

  res.status(201).json({
    sessionId,
    code,
    botNumber,
  });
});

// Poll session verification status
app.get('/api/session/:sessionId', (req, res) => {
  const session = getValidSessionById(req.params.sessionId);
  if (!session) {
    return res.status(404).json({ error: 'Session not found or expired. Please generate a new activation link.' });
  }

  return res.json({
    sessionId: session.sessionId,
    code: session.code,
    status: session.status,
    phoneNumber: formatMaskedPhone(session.phoneNumber),
  });
});

// Optional disconnect endpoint to clear session cleanly
app.delete('/api/session/:sessionId', (req, res) => {
  const session = sessionsById.get(req.params.sessionId);
  if (session) {
    removeSession(session);
  }
  return res.json({ success: true });
});

// Meta Cloud API Webhook Verification
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (
    mode === 'subscribe' &&
    process.env.WEBHOOK_VERIFY_TOKEN &&
    token === process.env.WEBHOOK_VERIFY_TOKEN
  ) {
    console.log('[Webhook] Verification succeeded.');
    return res.status(200).send(challenge);
  }

  console.warn('[Webhook] Verification failed.');
  return res.sendStatus(403);
});

// Meta Cloud API Incoming Messages Webhook
app.post('/webhook', (req, res) => {
  // Respond 200 immediately so Meta never retries
  res.sendStatus(200);

  setImmediate(async () => {
    try {
      const value = req.body?.entry?.[0]?.changes?.[0]?.value;
      const statusUpdate = value?.statuses?.[0];
      if (statusUpdate) {
        if (statusUpdate.status === 'failed') {
          console.error(
            '[Webhook] Meta async delivery FAILED:',
            JSON.stringify(statusUpdate.errors || statusUpdate)
          );
        } else {
          console.log(
            `[Webhook] Status update: ${statusUpdate.status} (to ${formatMaskedPhone(statusUpdate.recipient_id)})`
          );
        }
      }

      const message = value?.messages?.[0];
      if (!message) {
        return; // Status update, read receipt, or non-message event
      }

      const incomingText =
        message?.text?.body ||
        message?.button?.text ||
        message?.interactive?.button_reply?.title ||
        '';

      if (!incomingText) return;

      const match = String(incomingText).match(/NETH-[A-Z0-9]{4}/i);
      if (!match) return;

      const matchedCode = match[0].toUpperCase();
      const session = getValidSessionByCode(matchedCode);
      if (!session) {
        console.log(`[Webhook] Received unknown or expired code: ${matchedCode}`);
        return;
      }

      const senderDigits = String(message.from || '').replace(/\D/g, '');
      if (!senderDigits) return;

      session.status = 'verified';
      session.phoneNumber = senderDigits;
      console.log(`[Webhook] Session ${session.code} verified for ${formatMaskedPhone(senderDigits)}`);

      await sendWhatsAppText(
        senderDigits,
        '✅ Connected to WhatsappHD by Nethuna! You can now upload your video on the website.'
      );
    } catch (err) {
      console.error('[Webhook] Processing error:', err.message);
    }
  });
});

// Upload, Optimize to 1080p, and Deliver via WhatsApp
app.post('/api/upload', upload.single('video'), async (req, res, next) => {
  const rawFilePath = req.file ? req.file.path : null;
  let processedFilePath = null;

  try {
    const sessionId = req.body?.sessionId;
    const session = getValidSessionById(sessionId);

    if (!session || session.status !== 'verified' || !session.phoneNumber) {
      const err = new Error('WhatsApp session is not verified or has expired. Please reconnect your WhatsApp.');
      err.statusCode = 401;
      throw err;
    }

    if (!req.file) {
      const err = new Error('No video file uploaded. Please select a video up to 60MB.');
      err.statusCode = 400;
      throw err;
    }

    if (!getWhatsAppToken() || !process.env.PHONE_NUMBER_ID) {
      const err = new Error(
        'Server WhatsApp API credentials (WHATSAPP_TOKEN / PHONE_NUMBER_ID) are not configured.'
      );
      err.statusCode = 500;
      throw err;
    }

    const isImage = isImageFile(req.file);

    if (isImage) {
      const outputFileName = `hd-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.jpg`;
      processedFilePath = path.join(PROCESSED_DIR, outputFileName);

      // 1. Optimize photo to crisp HD JPEG
      await processImageToHD(rawFilePath, processedFilePath);

      // 2. Upload processed image to Meta WhatsApp Cloud API
      const mediaId = await uploadMediaToWhatsApp(
        processedFilePath,
        'image/jpeg',
        'WhatsappHD_Photo.jpg'
      );

      // 3. Deliver as normal WhatsApp photo (type: "image")
      const deliveryResult = await sendWhatsAppMedia(session.phoneNumber, mediaId, 'image');

      return res.json({
        success: true,
        message: 'Your HD photo has been delivered to your WhatsApp inbox!',
        mediaId,
        messageId: deliveryResult?.messages?.[0]?.id || null,
      });
    }

    const outputFileName = `hd-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.mp4`;
    processedFilePath = path.join(PROCESSED_DIR, outputFileName);

    // 1. Optimize video to 1080p using low-RAM-safe FFmpeg settings
    await processVideoTo1080p(rawFilePath, processedFilePath);

    // 2. Upload processed MP4 to Meta WhatsApp Cloud API
    const mediaId = await uploadMediaToWhatsApp(
      processedFilePath,
      'video/mp4',
      'WhatsappHD_1080p.mp4'
    );

    // 3. Always deliver as normal playable WhatsApp video (type: "video")
    const deliveryResult = await sendWhatsAppMedia(session.phoneNumber, mediaId, 'video');
    console.log(
      `[Upload] Sent video to ${formatMaskedPhone(session.phoneNumber)} (mediaId=${mediaId}, msgId=${deliveryResult?.messages?.[0]?.id || 'n/a'})`
    );

    return res.json({
      success: true,
      message: 'Your 1080p video has been delivered to your WhatsApp inbox!',
      mediaId,
      messageId: deliveryResult?.messages?.[0]?.id || null,
    });
  } catch (err) {
    return next(err);
  } finally {
    // Always clean up both raw and processed files immediately
    await Promise.all([safeUnlink(rawFilePath), safeUnlink(processedFilePath)]);
  }
});

// 404 handler for unknown API routes
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// Global Express Error Handler
app.use((err, _req, res, _next) => {
  console.error('[Error]', err.message);

  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'File too large. Maximum allowed video size is 60MB.' });
    }
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }

  const statusCode = err.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
  return res.status(statusCode).json({
    error: err.message || 'An unexpected server error occurred.',
  });
});

app.listen(PORT, () => {
  console.log(`WhatsappHD by Nethuna running on http://localhost:${PORT}`);
});
