'use strict';

/**
 * routes_voice.js — Express Router for SceneFlow Voice (Fish Audio Neural Studio)
 */

const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const os = require('os');
const { v4: uuidv4 } = require('uuid');

const isVercel = Boolean(process.env.VERCEL);
const UPLOADS_DIR = isVercel ? path.join(os.tmpdir(), 'sceneflow_uploads') : path.join(__dirname, '..', 'uploads');
try { if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true }); } catch {}

const DEFAULT_MODEL = 's2.1-pro-free';
const DEFAULT_VOICE_ID = 'bf322df2096a46f18c579d0baa36f41d';

function clampNumber(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function formatFetchError(err) {
  if (!err) return 'Unknown connection error';

  const code = err.cause?.code || err.code;
  const syscall = err.cause?.syscall || err.syscall;
  const hostname = err.cause?.hostname || err.hostname;
  const causeMsg = err.cause?.message || (typeof err.cause === 'string' ? err.cause : '');

  if (err.name === 'TimeoutError' || err.name === 'AbortError' || err.message?.includes('aborted') || code === 'ETIMEDOUT') {
    return 'Connection to Fish Audio timed out (90s). The server may be busy or your internet connection is slow. Please try again.';
  }

  if (code === 'ENOTFOUND' || (causeMsg && causeMsg.includes('ENOTFOUND'))) {
    return `DNS resolution failed for ${hostname || 'api.fish.audio'}. Please check your internet connection or DNS settings.`;
  }

  if (code === 'ECONNRESET' || (causeMsg && (causeMsg.includes('ECONNRESET') || causeMsg.includes('other side closed')))) {
    return 'Connection to Fish Audio was abruptly closed or reset. Please check your network and try again.';
  }

  if (code === 'ECONNREFUSED') {
    return 'Connection refused by Fish Audio. The service may be temporarily unavailable.';
  }

  if (causeMsg && causeMsg !== err.message) {
    const codeTag = code ? `[${code}] ` : '';
    return `${codeTag}${causeMsg}`;
  }

  if (code) {
    return `[${code}] ${err.message || 'Network request failed'}`;
  }

  return err.message || 'Network request failed';
}

async function fetchWithRetry(url, options = {}, maxRetries = 2, delayMs = 800) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(90000) : undefined;
      const mergedOpts = signal && !options.signal ? { signal, ...options } : options;
      const res = await fetch(url, mergedOpts);

      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < maxRetries) {
        console.warn(`Fish Audio responded with ${res.status} on attempt ${attempt + 1}, retrying in ${delayMs * (attempt + 1)}ms...`);
        await new Promise(r => setTimeout(r, delayMs * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        console.warn(`Fish Audio fetch attempt ${attempt + 1} failed (${formatFetchError(err)}), retrying in ${delayMs * (attempt + 1)}ms...`);
        await new Promise(r => setTimeout(r, delayMs * (attempt + 1)));
      }
    }
  }
  throw lastError;
}

function buildFishTtsPayload(body = {}) {
  const voiceId = String(body.voiceId ?? body.reference_id ?? '').trim();
  const format = String(body.format || 'mp3').trim().toLowerCase() === 'wav' ? 'wav' : 'mp3';

  const payload = {
    text: String(body.text || '').trim(),
    format
  };

  if (voiceId) {
    payload.reference_id = voiceId;
  }

  if (body.temperature !== undefined) {
    payload.temperature = clampNumber(body.temperature, 0.0, 1.0, 0.7);
  }
  if (body.top_p !== undefined || body.topP !== undefined) {
    payload.top_p = clampNumber(body.top_p ?? body.topP, 0.0, 1.0, 0.8);
  }

  if (body.speed !== undefined || body.volume !== undefined) {
    payload.prosody = {
      speed: clampNumber(body.speed, 0.5, 2.0, 1.0),
      volume: clampNumber(body.volume, -20, 20, 0.0)
    };
  }

  return payload;
}

/**
 * POST /api/voice/test-key (alias: /api/voiceover/test-key)
 * Tests if the Fish Audio API key is valid without logging or persisting it.
 */
router.post(['/api/voice/test-key', '/api/voiceover/test-key'], async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    let apiKey = req.body?.apiKey;
    if (!apiKey && authHeader && authHeader.startsWith('Bearer ')) {
      apiKey = authHeader.substring(7).trim();
    }

    if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
      return res.status(400).json({ success: false, error: 'API key is required' });
    }

    const cleanKey = apiKey.trim();

    const fishRes = await fetchWithRetry('https://api.fish.audio/wallet/self/package', {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${cleanKey}`,
        'Connection': 'close'
      }
    });

    if (fishRes.ok) {
      const data = await fishRes.json().catch(() => ({}));
      return res.json({
        success: true,
        message: 'Fish Audio API key is valid',
        package: data
      });
    }

    if (fishRes.status === 401 || fishRes.status === 403) {
      return res.status(401).json({
        success: false,
        error: 'Invalid Fish Audio API key. Please check your key.'
      });
    }

    const errText = await fishRes.text().catch(() => '');
    return res.status(fishRes.status).json({
      success: false,
      error: `Fish Audio returned error ${fishRes.status}: ${errText || 'Authentication failed'}`
    });
  } catch (err) {
    const detail = formatFetchError(err);
    return res.status(500).json({
      success: false,
      error: `Network error connecting to Fish Audio: ${detail}`
    });
  }
});

/**
 * POST /api/voice/tts (alias: /api/voiceover/tts)
 * Generates speech via Fish Audio API (model: s2.1-pro-free by default)
 * Streams binary audio back and also writes to a temporary file for local playback / Timing handoff.
 */
router.post(['/api/voice/tts', '/api/voiceover/tts'], async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    let apiKey = req.body?.apiKey;
    if (!apiKey && authHeader && authHeader.startsWith('Bearer ')) {
      apiKey = authHeader.substring(7).trim();
    }

    if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
      return res.status(400).json({ error: 'Fish Audio API key is required' });
    }

    const text = req.body?.text;
    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ error: 'Text to synthesize is required' });
    }

    const cleanKey = apiKey.trim();
    const model = String(req.body?.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
    const fishPayload = buildFishTtsPayload(req.body);
    const voiceId = fishPayload.reference_id || '';
    const format = fishPayload.format;

    const fishRes = await fetchWithRetry('https://api.fish.audio/v1/tts', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${cleanKey}`,
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg, audio/wav, */*',
        'Connection': 'close',
        'model': model
      },
      body: JSON.stringify(fishPayload)
    });

    if (!fishRes.ok) {
      let errorMsg = `Fish Audio TTS failed with status ${fishRes.status}`;
      try {
        const errJson = await fishRes.json();
        errorMsg = errJson.message || errJson.error || errJson.detail || errorMsg;
      } catch {
        const errTxt = await fishRes.text().catch(() => '');
        if (errTxt) errorMsg = errTxt;
      }

      if (fishRes.status === 401) {
        errorMsg = `Fish Audio API Key is invalid or expired (${errorMsg}). Please update your API key in the settings above.`;
      } else if (fishRes.status === 402) {
        errorMsg = `Fish Audio credits exhausted (${errorMsg}). Please check your Fish Audio wallet balance.`;
      } else if (fishRes.status === 429) {
        errorMsg = `Fish Audio rate limit reached (${errorMsg}). Please wait a few moments and try again.`;
      }

      return res.status(fishRes.status).json({ error: errorMsg });
    }

    let buffer;
    try {
      const arrayBuffer = await fishRes.arrayBuffer();
      buffer = Buffer.from(arrayBuffer);
    } catch (streamErr) {
      const streamDetail = formatFetchError(streamErr);
      return res.status(502).json({
        error: `Audio download stream interrupted: ${streamDetail}. Please try again.`
      });
    }

    // Cache temporary audio file in uploads/ for easy sharing with Timing
    const ext = format === 'wav' ? '.wav' : '.mp3';
    const filename = `sceneflow_voice_${uuidv4().substring(0, 8)}${ext}`;
    try {
      if (!fs.existsSync(UPLOADS_DIR)) {
        fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      }
      const filePath = path.join(UPLOADS_DIR, filename);
      await fs.promises.writeFile(filePath, buffer);
    } catch (saveErr) {
      console.warn('Could not cache voice file to disk:', saveErr.message);
    }

    const mimeType = format === 'wav' ? 'audio/wav' : 'audio/mpeg';

    if (req.query?.responseType === 'json' || req.headers.accept?.includes('application/json')) {
      return res.json({
        success: true,
        filename,
        audioUrl: `/uploads/${filename}`,
        size: buffer.length,
        model,
        voiceId
      });
    }

    res.set({
      'Content-Type': mimeType,
      'Content-Length': buffer.length,
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Audio-Url': `/uploads/${filename}`,
      'X-Audio-Filename': filename
    });

    return res.send(buffer);
  } catch (err) {
    const detail = formatFetchError(err);
    return res.status(500).json({ error: `TTS Generation failed: ${detail}` });
  }
});

router.DEFAULT_MODEL = DEFAULT_MODEL;
router.DEFAULT_VOICE_ID = DEFAULT_VOICE_ID;
router.buildFishTtsPayload = buildFishTtsPayload;
router.formatFetchError = formatFetchError;
router.fetchWithRetry = fetchWithRetry;

module.exports = router;
