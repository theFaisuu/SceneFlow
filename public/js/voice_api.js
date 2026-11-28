/**
 * voice_api.js — API client for SceneFlow Voice (Fish Audio Text-to-Speech)
 */

/**
 * Tests the Fish Audio API key against the server test endpoint.
 * @param {string} apiKey
 * @returns {Promise<{success: boolean, message?: string, error?: string, package?: any}>}
 */
export async function testFishApiKey(apiKey) {
  if (!apiKey || !apiKey.trim()) {
    return { success: false, error: 'No API key provided' };
  }

  try {
    const res = await fetch('/api/voice/test-key', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ apiKey: apiKey.trim() })
    });

    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      return {
        success: true,
        message: data.message || 'Fish Audio API key is valid',
        package: data.package
      };
    }

    return {
      success: false,
      error: data.error || `Validation failed (status ${res.status})`
    };
  } catch (err) {
    return {
      success: false,
      error: `Network error: ${err.message}`
    };
  }
}

/**
 * Splits large text into natural, sentence-aware chunks (max ~1400 chars).
 * Splits at paragraphs -> sentences (.!?) -> clauses (,;:) -> whitespace.
 * @param {string} text
 * @param {number} [maxChunkSize=1400]
 * @returns {string[]}
 */
export function splitTextIntoChunks(text, maxChunkSize = 1400) {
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
 * Synthesizes text into audio using Fish Audio API (model: s2.1-pro-free by default)
 * Automatically chunks large texts (> 1400 chars) and stitches the parts seamlessly.
 * @param {object} params
 * @param {string} params.apiKey
 * @param {string} params.text
 * @param {string} [params.voiceId]
 * @param {string} [params.model]
 * @param {string} [params.format]
 * @param {number} [params.speed]
 * @param {number} [params.volume]
 * @param {number} [params.temperature]
 * @param {number} [params.topP]
 * @param {Function} [params.onProgress] - ({ stage, current, total, percent, message })
 * @returns {Promise<{audioUrl: string, blobUrl: string, blob: Blob, filename: string}>}
 */
export async function synthesizeSpeech({
  apiKey,
  text,
  voiceId = '',
  model = 's2.1-pro-free',
  format = 'mp3',
  speed = 1.0,
  volume = 0.0,
  temperature = 0.7,
  topP = 0.8,
  onProgress = null
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('Please enter and save your Fish Audio API key first.');
  }
  if (!text || !text.trim()) {
    throw new Error('Please enter text to synthesize.');
  }

  const cleanText = text.trim();
  const chunks = splitTextIntoChunks(cleanText, 1400);

  // Single chunk: direct fast synthesis
  if (chunks.length <= 1) {
    if (onProgress) {
      onProgress({ stage: 'synthesizing', current: 1, total: 1, percent: 50, message: 'Synthesizing audio...' });
    }

    let res;
    try {
      res = await fetch('/api/voice/tts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          apiKey: apiKey.trim(),
          text: cleanText,
          voiceId: String(voiceId || '').trim(),
          model: String(model || 's2.1-pro-free').trim() || 's2.1-pro-free',
          format: format || 'mp3',
          speed: Number(speed) || 1.0,
          volume: Number(volume) || 0.0,
          temperature: Number(temperature),
          top_p: Number(topP)
        })
      });
    } catch (netErr) {
      throw new Error(`Unable to reach SceneFlow local server: ${netErr.message || 'connection failed'}. Please make sure the server is running.`);
    }

    if (!res.ok) {
      let errorMsg = `Synthesis failed (${res.status})`;
      try {
        const errJson = await res.json();
        errorMsg = errJson.error || errorMsg;
      } catch {
        const errTxt = await res.text().catch(() => '');
        if (errTxt) errorMsg = errTxt;
      }
      throw new Error(errorMsg);
    }

    const serverAudioUrl = res.headers.get('X-Audio-Url') || '';
    const filename = res.headers.get('X-Audio-Filename') || `sceneflow_voice_${Date.now()}.${format}`;
    const blob = await res.blob();
    const localBlobUrl = URL.createObjectURL(blob);

    return {
      audioUrl: serverAudioUrl || localBlobUrl,
      blobUrl: localBlobUrl,
      blob,
      filename
    };
  }

  // Multi-chunk: chunk-by-chunk synthesis with live progress & stitching
  const chunkFilenames = [];
  const chunkUrls = [];
  for (let i = 0; i < chunks.length; i++) {
    const partNum = i + 1;
    const pct = Math.round((i / chunks.length) * 88);
    if (onProgress) {
      onProgress({
        stage: 'synthesizing',
        current: partNum,
        total: chunks.length,
        percent: pct,
        message: `Synthesizing part ${partNum} of ${chunks.length}...`
      });
    }

    let chunkRes;
    let attempts = 0;
    while (attempts < 2) {
      attempts++;
      try {
        chunkRes = await fetch('/api/voice/tts?responseType=json', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
          body: JSON.stringify({
            apiKey: apiKey.trim(),
            text: chunks[i],
            voiceId: String(voiceId || '').trim(),
            model: String(model || 's2.1-pro-free').trim() || 's2.1-pro-free',
            format: format || 'mp3',
            speed: Number(speed) || 1.0,
            volume: Number(volume) || 0.0,
            temperature: Number(temperature),
            top_p: Number(topP)
          })
        });

        if (chunkRes.ok) break;

        if (chunkRes.status === 429 && attempts < 2) {
          await new Promise(r => setTimeout(r, 1500));
          continue;
        }
      } catch (err) {
        if (attempts >= 2) throw err;
        await new Promise(r => setTimeout(r, 1000));
      }
    }

    if (!chunkRes || !chunkRes.ok) {
      let errorMsg = `Synthesis failed on part ${partNum} of ${chunks.length}`;
      try {
        const errJson = await chunkRes.json();
        errorMsg = errJson.error || errorMsg;
      } catch {}
      throw new Error(errorMsg);
    }

    const chunkData = await chunkRes.json();
    if (!chunkData.filename) {
      throw new Error(`Part ${partNum} failed to generate an audio file.`);
    }
    chunkFilenames.push(chunkData.filename);
    chunkUrls.push(chunkData.audioUrl || `/uploads/${chunkData.filename}`);

    if (i < chunks.length - 1) {
      await new Promise(r => setTimeout(r, 150));
    }
  }

  // Stitching into master track
  if (onProgress) {
    onProgress({
      stage: 'stitching',
      current: chunks.length,
      total: chunks.length,
      percent: 92,
      message: `Stitching ${chunks.length} parts into master track...`
    });
  }

  const concatRes = await fetch('/api/voice/concat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filenames: chunkFilenames, format })
  });

  // Fallback: if an un-restarted local server returns 404 for /api/voice/concat, stitch MP3 frames in browser
  if (concatRes.status === 404 && format !== 'wav') {
    const cleanParts = await Promise.all(chunkUrls.map(async (url, idx) => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Failed to fetch chunk ${idx + 1} for stitching (${r.status})`);
      const bytes = new Uint8Array(await r.arrayBuffer());
      let start = 0;
      if (idx > 0 && bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
        const tagSize = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
        const footer = (bytes[5] & 0x10) ? 10 : 0;
        start = Math.min(bytes.length, 10 + tagSize + footer);
      }
      let end = bytes.length;
      if (idx < chunkUrls.length - 1 && end - start > 128 &&
          bytes[end - 128] === 0x54 && bytes[end - 127] === 0x41 && bytes[end - 126] === 0x47) {
        end -= 128;
      }
      return bytes.subarray(start, end);
    }));

    const blob = new Blob(cleanParts, { type: 'audio/mpeg' });
    const localBlobUrl = URL.createObjectURL(blob);
    const filename = `sceneflow_voice_${Date.now()}.mp3`;
    return {
      audioUrl: localBlobUrl,
      blobUrl: localBlobUrl,
      blob,
      filename
    };
  }

  if (!concatRes.ok) {
    let errorMsg = `Failed to stitch audio parts together (${concatRes.status})`;
    try {
      const errJson = await concatRes.json();
      errorMsg = errJson.error || errorMsg;
    } catch {
      const errTxt = await concatRes.text().catch(() => '');
      if (errTxt && errTxt.length < 200) errorMsg = `${errorMsg}: ${errTxt}`;
    }
    if (concatRes.status === 404) {
      errorMsg = 'Server update required for WAV stitching (/api/voice/concat returned 404). Please restart Start_SceneFlow.cmd and try again.';
    }
    throw new Error(errorMsg);
  }

  const concatData = await concatRes.json();
  const audioFetchRes = await fetch(concatData.audioUrl);
  const blob = await audioFetchRes.blob();
  const localBlobUrl = URL.createObjectURL(blob);

  return {
    audioUrl: concatData.audioUrl || localBlobUrl,
    blobUrl: localBlobUrl,
    blob,
    filename: concatData.filename
  };
}
