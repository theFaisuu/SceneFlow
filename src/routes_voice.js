'use strict';

/**
 * routes_voice.js — Express Router for SceneFlow Voice (Fish Audio Neural Studio)
 */

const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { v4: uuidv4 } = require('uuid');
const { getFfmpegPath } = require('./encoder');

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
 * Splits large text into natural, sentence-aware chunks (max ~1400 chars).
 * Splits at paragraphs -> sentences (.!?) -> clauses (,;:) -> whitespace.
 */
function splitTextIntoChunks(text, maxChunkSize = 1400) {
  if (!text || typeof text !== 'string') return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChunkSize) return [trimmed];

  const paragraphs = trimmed.split(/\n+/).map(p => p.trim()).filter(Boolean);
  const chunks = [];
  let currentChunk = '';

  function pushChunk(str) {
    const s = str.trim();
    if (s) chunks.push(s);
  }

  function addPiece(piece) {
    if (!piece) return;
    if (piece.length > maxChunkSize) {
      const words = piece.split(/\s+/).filter(Boolean);
      for (const word of words) {
        if (!currentChunk) {
          currentChunk = word;
        } else if ((currentChunk + ' ' + word).length <= maxChunkSize) {
          currentChunk += ' ' + word;
        } else {
          pushChunk(currentChunk);
          currentChunk = word;
        }
      }
      return;
    }

    if (!currentChunk) {
      currentChunk = piece;
    } else if ((currentChunk + ' ' + piece).length <= maxChunkSize) {
      currentChunk += ' ' + piece;
    } else {
      pushChunk(currentChunk);
      currentChunk = piece;
    }
  }

  for (const para of paragraphs) {
    if ((currentChunk + (currentChunk ? '\n\n' : '') + para).length <= maxChunkSize) {
      currentChunk = currentChunk ? currentChunk + '\n\n' + para : para;
    } else {
      const rawSentences = para.split(/(?<=[.!?…])\s+/).map(s => s.trim()).filter(Boolean);
      for (const sent of rawSentences) {
        if (sent.length > maxChunkSize) {
          const clauses = sent.split(/(?<=[,;:])\s+/).map(c => c.trim()).filter(Boolean);
          for (const clause of clauses) {
            addPiece(clause);
          }
        } else {
          addPiece(sent);
        }
      }
    }
  }

  if (currentChunk.trim()) {
    pushChunk(currentChunk);
  }

  return chunks;
}

/**
 * Concatenates multiple audio files into a single master audio file using FFmpeg,
 * with fallback to buffer concatenation for test/mock environments.
 */
async function concatenateAudioFiles(filePaths, outputPath, format = 'mp3') {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    throw new Error('No audio files to concatenate');
  }
  if (filePaths.length === 1) {
    await fs.promises.copyFile(filePaths[0], outputPath);
    return outputPath;
  }

  const ffmpeg = getFfmpegPath();
  const listFileName = `concat_${uuidv4().substring(0, 8)}.txt`;
  const listFilePath = path.join(path.dirname(outputPath), listFileName);

  const listContent = filePaths
    .map(fp => `file '${fp.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
    .join('\n');

  await fs.promises.writeFile(listFilePath, listContent, 'utf8');

  let success = false;
  // 1. Try FFmpeg stream copy (-c copy)
  try {
    await new Promise((resolve, reject) => {
      const args = ['-y', '-f', 'concat', '-safe', '0', '-i', listFilePath, '-c', 'copy', outputPath];
      const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', d => { stderr += d.toString(); });
      proc.on('close', code => {
        if (code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
          resolve();
        } else {
          reject(new Error(`FFmpeg concat copy failed (code ${code}): ${stderr}`));
        }
      });
      proc.on('error', reject);
    });
    success = true;
  } catch (copyErr) {
    // 2. Try FFmpeg re-encode
    try {
      const codecArgs = format === 'wav'
        ? ['-c:a', 'pcm_s16le']
        : ['-c:a', 'libmp3lame', '-b:a', '192k'];
      const args = ['-y', '-f', 'concat', '-safe', '0', '-i', listFilePath, ...codecArgs, outputPath];
      await new Promise((resolve, reject) => {
        const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        proc.stderr.on('data', d => { stderr += d.toString(); });
        proc.on('close', code => {
          if (code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
            resolve();
          } else {
            reject(new Error(`FFmpeg concat re-encode failed (code ${code}): ${stderr}`));
          }
        });
        proc.on('error', reject);
      });
      success = true;
    } catch (reencodeErr) {
      // 3. Fallback: buffer concatenation (especially for tests/mocks or if ffmpeg unavailable)
      try {
        const buffers = await Promise.all(filePaths.map(fp => fs.promises.readFile(fp)));
        const merged = Buffer.concat(buffers);
        await fs.promises.writeFile(outputPath, merged);
        success = true;
      } catch (bufErr) {
        throw new Error(`Audio stitching failed: ${reencodeErr.message || copyErr.message}`);
      }
    }
  } finally {
    try { await fs.promises.unlink(listFilePath); } catch {}
  }

  if (!success) {
    throw new Error('Failed to create concatenated audio output');
  }

  return outputPath;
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
 * POST /api/voice/concat (alias: /api/voiceover/concat)
 * Concatenates an ordered list of audio chunk files from uploads/ into a single master audio track.
 */
router.post(['/api/voice/concat', '/api/voiceover/concat'], async (req, res) => {
  try {
    const filenames = req.body?.filenames;
    if (!Array.isArray(filenames) || filenames.length === 0) {
      return res.status(400).json({ error: 'Array of filenames is required' });
    }

    const format = String(req.body?.format || 'mp3').trim().toLowerCase() === 'wav' ? 'wav' : 'mp3';
    const ext = format === 'wav' ? '.wav' : '.mp3';

    // Sanitize filenames to prevent directory traversal
    const safePaths = [];
    for (const rawName of filenames) {
      const cleanName = path.basename(String(rawName || ''));
      if (!cleanName) continue;
      const fullPath = path.join(UPLOADS_DIR, cleanName);
      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({ error: `Audio chunk not found: ${cleanName}` });
      }
      safePaths.push(fullPath);
    }

    if (safePaths.length === 0) {
      return res.status(400).json({ error: 'No valid audio chunk files found' });
    }

    const masterFilename = `sceneflow_voice_${uuidv4().substring(0, 8)}${ext}`;
    const masterPath = path.join(UPLOADS_DIR, masterFilename);

    await concatenateAudioFiles(safePaths, masterPath, format);

    // Clean up temporary chunk files
    for (const chunkPath of safePaths) {
      if (chunkPath !== masterPath) {
        fs.promises.unlink(chunkPath).catch(() => {});
      }
    }

    const stat = await fs.promises.stat(masterPath);
    return res.json({
      success: true,
      filename: masterFilename,
      audioUrl: `/uploads/${masterFilename}`,
      size: stat.size,
      parts: safePaths.length
    });
  } catch (err) {
    console.error('Audio concatenation error:', err);
    return res.status(500).json({ error: `Audio stitching failed: ${err.message}` });
  }
});

/**
 * POST /api/voice/tts (alias: /api/voiceover/tts)
 * Generates speech via Fish Audio API (model: s2.1-pro-free by default)
 * Automatically chunks and stitches long scripts (> 1400 chars) to prevent timeouts.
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
    const ext = format === 'wav' ? '.wav' : '.mp3';
    const mimeType = format === 'wav' ? 'audio/wav' : 'audio/mpeg';

    const chunks = splitTextIntoChunks(text, 1400);

    // If text fits in 1 chunk, synthesize directly
    if (chunks.length <= 1) {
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
    }

    // MULTI-CHUNK AUTO-SYNTHESIS & CONCATENATION for long text (> 1400 chars)
    const chunkPaths = [];
    try {
      if (!fs.existsSync(UPLOADS_DIR)) {
        fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      }

      for (let i = 0; i < chunks.length; i++) {
        const chunkPayload = { ...fishPayload, text: chunks[i] };
        const fishRes = await fetchWithRetry('https://api.fish.audio/v1/tts', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${cleanKey}`,
            'Content-Type': 'application/json',
            'Accept': 'audio/mpeg, audio/wav, */*',
            'Connection': 'close',
            'model': model
          },
          body: JSON.stringify(chunkPayload)
        });

        if (!fishRes.ok) {
          let errorMsg = `Fish Audio TTS part ${i + 1}/${chunks.length} failed with status ${fishRes.status}`;
          try {
            const errJson = await fishRes.json();
            errorMsg = errJson.message || errJson.error || errJson.detail || errorMsg;
          } catch {}
          return res.status(fishRes.status).json({ error: errorMsg });
        }

        const arrayBuffer = await fishRes.arrayBuffer();
        const chunkBuf = Buffer.from(arrayBuffer);
        const chunkName = `sceneflow_part_${uuidv4().substring(0, 8)}${ext}`;
        const chunkFile = path.join(UPLOADS_DIR, chunkName);
        await fs.promises.writeFile(chunkFile, chunkBuf);
        chunkPaths.push(chunkFile);

        if (i < chunks.length - 1) {
          await new Promise(r => setTimeout(r, 150));
        }
      }

      const masterFilename = `sceneflow_voice_${uuidv4().substring(0, 8)}${ext}`;
      const masterPath = path.join(UPLOADS_DIR, masterFilename);
      await concatenateAudioFiles(chunkPaths, masterPath, format);

      // Clean up chunk files
      for (const cp of chunkPaths) {
        fs.promises.unlink(cp).catch(() => {});
      }

      const masterBuffer = await fs.promises.readFile(masterPath);

      if (req.query?.responseType === 'json' || req.headers.accept?.includes('application/json')) {
        return res.json({
          success: true,
          filename: masterFilename,
          audioUrl: `/uploads/${masterFilename}`,
          size: masterBuffer.length,
          model,
          voiceId,
          parts: chunks.length
        });
      }

      res.set({
        'Content-Type': mimeType,
        'Content-Length': masterBuffer.length,
        'Content-Disposition': `attachment; filename="${masterFilename}"`,
        'X-Audio-Url': `/uploads/${masterFilename}`,
        'X-Audio-Filename': masterFilename
      });

      return res.send(masterBuffer);
    } catch (chunkErr) {
      for (const cp of chunkPaths) {
        try { fs.promises.unlink(cp).catch(() => {}); } catch {}
      }
      throw chunkErr;
    }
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
router.splitTextIntoChunks = splitTextIntoChunks;
router.concatenateAudioFiles = concatenateAudioFiles;

module.exports = router;
