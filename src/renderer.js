/**
 * renderer.js — FFmpeg render pipeline for SceneFlow.
 *
 * Strategy:
 *  1. Build per-clip filter_complex in BATCHES of 50 clips → intermediate MP4 segments
 *  2. Concat all intermediate segments → final video
 *  3. Mix audio (voiceover + music)
 *  4. Burn captions (.ass) if provided
 *  5. Output H.264 MP4 with yuv420p + faststart
 */

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { probeEncoder, getFfmpegPath } = require('./encoder');

const RESOLUTION = {
  '720p':  { w: 1280, h: 720  },
  '1080p': { w: 1920, h: 1080 },
  '2K':    { w: 2560, h: 1440 },
  '4K':    { w: 3840, h: 2160 },
};

const QUALITY_PRESETS = {
  draft:   { crf: 35, bitrate: '2000k'  },
  web:     { crf: 28, bitrate: '4000k'  },
  youtube: { crf: 23, bitrate: '8000k'  },
  high:    { crf: 18, bitrate: '16000k' },
  max:     { crf: 15, bitrate: '24000k' },
};

const MOTION_SPEED_SCALE = { slow: 0.5, medium: 1.0, fast: 2.0 };

// Active render jobs keyed by jobId
const activeJobs = {};

/**
 * Build a zoompan filter for a single clip.
 * @param {string} motion - 'zoomIn'|'zoomOut'|'panLeft'|'panRight'|'none'|'auto'
 * @param {number} durationSec
 * @param {number} w - output width
 * @param {number} h - output height
 * @param {string} speed - 'slow'|'medium'|'fast'
 * @param {number} fps
 */
function buildZoompan(motion, durationSec, w, h, speed, fps) {
  const frames = Math.max(1, Math.round(durationSec * fps));
  const s = MOTION_SPEED_SCALE[speed] || 1.0;

  // Zoom range for smooth, visible cinematic Ken Burns motion
  const zoomRange = 0.10 * s;

  // High-precision closed-form expressions that eliminate recursion jumps, subpixel jitter, and shaking
  const motionFilters = {
    none:     `scale=${w}:${h},setsar=1`,
    zoomIn:   `zoompan=z='1.0+${zoomRange}*(on/${frames})':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=${frames}:s=${w}x${h}:fps=${fps},setsar=1`,
    zoomOut:  `zoompan=z='1.0+${zoomRange}*(1.0-(on/${frames}))':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=${frames}:s=${w}x${h}:fps=${fps},setsar=1`,
    panLeft:  `zoompan=z='1.12':x='(iw-(iw/zoom))*(on/${frames})':y='(ih-ih/zoom)/2':d=${frames}:s=${w}x${h}:fps=${fps},setsar=1`,
    panRight: `zoompan=z='1.12':x='(iw-(iw/zoom))*(1.0-(on/${frames}))':y='(ih-ih/zoom)/2':d=${frames}:s=${w}x${h}:fps=${fps},setsar=1`,
  };

  return motionFilters[motion] || motionFilters.none;
}

// Cycle through motion effects for 'auto'
const AUTO_MOTIONS = ['zoomIn', 'zoomOut', 'panLeft', 'panRight'];
function pickAutoMotion(index, enabledEffects = {}) {
  const available = AUTO_MOTIONS.filter(m => enabledEffects[m] !== false);
  if (!available.length) return 'none';
  return available[index % available.length];
}

/**
 * Probe audio duration via ffprobe.
 */
function getAudioDuration(filePath) {
  return new Promise((resolve) => {
    let resolved = false;
    const done = (val) => {
      if (!resolved) {
        resolved = true;
        resolve(val);
      }
    };
    const timer = setTimeout(() => done(0), 4000);
    try {
      const ffprobeStatic = require('ffprobe-static');
      let ffprobe = ffprobeStatic?.path || 'ffprobe';
      if (path.isAbsolute(ffprobe) && (!fs.existsSync(ffprobe) || fs.statSync(ffprobe).size < 1000000)) {
        ffprobe = 'ffprobe';
      }
      let proc;
      try {
        proc = spawn(ffprobe, [
          '-v', 'quiet', '-print_format', 'json', '-show_format', filePath
        ]);
      } catch (spawnErr) {
        clearTimeout(timer);
        console.warn('ffprobe synchronous spawn error:', spawnErr.message);
        return done(0);
      }
      let out = '';
      if (proc.stdout) {
        proc.stdout.on('data', d => out += d);
      }
      proc.on('error', (err) => {
        clearTimeout(timer);
        console.warn('ffprobe spawn error in getAudioDuration:', err.message);
        done(0);
      });
      proc.on('close', () => {
        clearTimeout(timer);
        try {
          const info = JSON.parse(out);
          done(parseFloat(info.format?.duration || 0));
        } catch { done(0); }
      });
    } catch (err) {
      clearTimeout(timer);
      console.warn('getAudioDuration exception:', err.message);
      done(0);
    }
  });
}

/**
 * Run ffmpeg with args, reporting progress via onProgress(pct, fps, speed).
 * Returns promise that resolves when done.
 */
function runFfmpeg(args, totalDuration, onProgress, jobId) {
  return new Promise((resolve, reject) => {
    let ffmpeg = getFfmpegPath();
    let proc;
    try {
      proc = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (spawnErr) {
      // If EFTYPE or bad format, attempt forced refresh/fallback
      if (spawnErr.code === 'EFTYPE' || spawnErr.code === 'ENOEXEC' || (spawnErr.message && spawnErr.message.includes('EFTYPE'))) {
        try {
          ffmpeg = getFfmpegPath(true);
          proc = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (retryErr) {
          return reject(new Error(`Failed to start FFmpeg (${ffmpeg}): ${retryErr.message}. The FFmpeg binary appears corrupt or incompatible (EFTYPE). Please run: node bin/verify-ffmpeg.js --repair`));
        }
      } else {
        return reject(new Error(`Failed to start FFmpeg (${ffmpeg}): ${spawnErr.message}`));
      }
    }

    if (jobId) {
      activeJobs[jobId] = { proc, cancelled: false };
    }

    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;

      // Parse progress: time=00:01:23.45
      const timeMatch = text.match(/time=(\d+):(\d+):(\d+\.\d+)/);
      if (timeMatch && totalDuration > 0 && onProgress) {
        const elapsed = parseInt(timeMatch[1]) * 3600 +
                        parseInt(timeMatch[2]) * 60 +
                        parseFloat(timeMatch[3]);
        const pct = Math.min(99, Math.round((elapsed / totalDuration) * 100));
        const fpsMatch = text.match(/fps=\s*([\d.]+)/);
        const speedMatch = text.match(/speed=\s*([\d.]+)x/);
        onProgress(pct, parseFloat(fpsMatch?.[1] || 0), parseFloat(speedMatch?.[1] || 0));
      }
    });

    proc.on('close', (code) => {
      if (jobId) delete activeJobs[jobId];
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg exited with code ${code}.\n${stderr.slice(-2000)}`));
      }
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to start ffmpeg: ${err.message}`));
    });
  });
}

/**
 * Cancel an active render job.
 */
function cancelJob(jobId) {
  const job = activeJobs[jobId];
  if (job && job.proc) {
    job.cancelled = true;
    job.proc.kill('SIGTERM');
    return true;
  }
  return false;
}

/**
 * Fit/fill a source image into output dimensions.
 * fitMode: 'fit' → pad with black bars, 'fill' → scale+crop to fill
 */
function buildScaleFilter(w, h, fitMode) {
  if (fitMode === 'fill') {
    return `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`;
  }
  // fit with black bars
  return `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`;
}

/**
 * Main render function.
 *
 * @param {Object} job
 * @param {Function} onProgress - called with (stage, pct, detail)
 * @param {string} jobId
 */
async function render(job, onProgress, jobId) {
  const {
    clips,              // timeline clips from buildTimeline()
    voiceover,          // path or null
    music,              // path or null
    musicVolume = 0.3,
    videoSize = '1080p',
    quality = 'youtube',
    fps = 30,
    fitMode = 'fit',
    motionSpeed = 'medium',
    motionEffects = {},
    transitions = {},
    assFile = null,     // pre-generated .ass path or null
    outputPath,         // final output path
    tempDir,            // temp directory for intermediates
    voiceoverMode = 'cut', // 'cut' or 'extend'
  } = job;

  const { w, h } = RESOLUTION[videoSize] || RESOLUTION['1080p'];
  const { crf, bitrate } = QUALITY_PRESETS[quality] || QUALITY_PRESETS.youtube;
  const { encoder } = probeEncoder();
  const hasSubtitles = Boolean(assFile && fs.existsSync(assFile));

  // Ensure temp dir exists
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

  const progress = (stage, pct, detail = '') => {
    onProgress && onProgress({ stage, pct, detail });
  };

  // ── Step 1: Get voiceover duration ──────────────────────────────────────
  let voiceoverDuration = 0;
  if (voiceover && fs.existsSync(voiceover)) {
    voiceoverDuration = await getAudioDuration(voiceover);
  }

  // ── Compute total video duration ────────────────────────────────────────
  const lastClipEnd = clips.length > 0 ? clips[clips.length - 1].endSec : 0;
  let totalDuration = Math.max(lastClipEnd, voiceoverDuration);
  if (voiceoverMode === 'cut') {
    totalDuration = lastClipEnd > 0 ? lastClipEnd : voiceoverDuration;
  }

  progress('Preparing', 2, 'Analyzing clips...');

  // ── Step 2: Render clips in compact batches for low RAM & butter-smooth zoom ───
  const BATCH_SIZE = 4;
  const batches = [];
  for (let i = 0; i < clips.length; i += BATCH_SIZE) {
    batches.push(clips.slice(i, i + BATCH_SIZE));
  }

  const segmentPaths = [];

  for (let bIdx = 0; bIdx < batches.length; bIdx++) {
    const batch = batches[bIdx];
    const segPath = path.join(tempDir, `segment_${bIdx}.mp4`);
    segmentPaths.push(segPath);

    // Build ffmpeg args for this batch
    const args = ['-y'];

    // Input files
    for (const clip of batch) {
      const isVideo = clip.type === 'video' || (clip.path && /\.(mp4|mov|avi|mkv|webm|m4v)$/i.test(clip.path));
      if (clip.type === 'gap' || !clip.path) {
        // Black frame input
        args.push('-f', 'lavfi', '-i', `color=black:s=${w}x${h}:r=${fps}`);
      } else if (isVideo) {
        // Trim video input to clip duration
        args.push('-t', String(Math.max(0.1, clip.durationSec)), '-i', clip.path);
      } else {
        // Loop image for its duration at exact native fps to prevent 25->30 telecine judder
        args.push('-framerate', String(fps), '-loop', '1', '-t', String(Math.max(0.1, clip.durationSec)), '-i', clip.path);
      }
    }

    // Build filter_complex
    const filterParts = [];
    const streamLabels = [];

    for (let i = 0; i < batch.length; i++) {
      const clip = batch[i];
      const dur = Math.max(0.1, clip.durationSec);
      const frames = Math.max(1, Math.round(dur * fps));
      const isVideo = clip.type === 'video' || (clip.path && /\.(mp4|mov|avi|mkv|webm|m4v)$/i.test(clip.path));

      let motion = clip.motion === 'auto'
        ? pickAutoMotion(clips.indexOf(clip), motionEffects)
        : clip.motion || 'none';

      if (clip.type === 'gap' || isVideo) motion = 'none';

      let f;
      if (motion !== 'none' && clip.type !== 'gap' && !isVideo) {
        const zoompanFilter = buildZoompan(motion, dur, w, h, motionSpeed, fps);
        // High-precision canvas (at least 8K UHD: 7680x4320) eliminates
        // integer sub-pixel rounding jitter so zoom in, zoom out, and pan animate
        // with buttery smoothness without shaking
        const scaleW = Math.max(w * 4, 7680);
        const scaleH = Math.max(h * 4, 4320);
        const scaleFirst = buildScaleFilter(scaleW, scaleH, fitMode);
        f = `[${i}:v]${scaleFirst},${zoompanFilter},setpts=PTS-STARTPTS,fps=${fps},trim=duration=${dur}[v${i}]`;
      } else if (clip.type === 'gap') {
        f = `[${i}:v]scale=${w}:${h},fps=${fps},trim=duration=${dur}[v${i}]`;
      } else {
        const scaleFilter = buildScaleFilter(w, h, fitMode);
        f = `[${i}:v]${scaleFilter},fps=${fps},trim=duration=${dur},setpts=PTS-STARTPTS[v${i}]`;
      }

      filterParts.push(f);
      streamLabels.push(`[v${i}]`);
    }

    // Concat
    filterParts.push(`${streamLabels.join('')}concat=n=${batch.length}:v=1:a=0[outv]`);

    args.push('-filter_complex', filterParts.join(';'));
    args.push('-map', '[outv]');
    args.push('-c:v', encoder);
    if (encoder === 'libx264') {
      args.push('-crf', String(crf), '-preset', 'veryfast', '-threads', '0');
    } else if (encoder === 'h264_nvenc') {
      args.push('-b:v', bitrate, '-preset', 'fast', '-rc', 'vbr');
    } else {
      args.push('-b:v', bitrate);
    }
    args.push('-pix_fmt', 'yuv420p');
    args.push('-r', String(fps));
    args.push('-an');
    args.push(segPath);

    const batchProgress = (pct) => {
      const segMax = hasSubtitles ? 50 : 80;
      const overall = Math.round((bIdx / batches.length) * segMax + (pct / 100) * (segMax / batches.length));
      progress('Rendering', overall, `Batch ${bIdx + 1}/${batches.length}`);
    };

    // Estimate batch duration
    const batchDuration = batch.reduce((sum, c) => sum + (c.durationSec || 0), 0);
    await runFfmpeg(args, batchDuration, (pct) => batchProgress(pct), jobId);
  }

  progress('Concatenating', hasSubtitles ? 52 : 82, 'Joining segments...');

  // ── Step 3: Concat all segments ─────────────────────────────────────────
  const concatListPath = path.join(tempDir, 'concat.txt');
  const concatContent = segmentPaths.map(p => `file '${p.replace(/\\/g, '/')}'`).join('\n');
  fs.writeFileSync(concatListPath, concatContent, 'utf8');

  const concatVideoPath = path.join(tempDir, 'concat_video.mp4');
  const concatArgs = [
    '-y', '-f', 'concat', '-safe', '0',
    '-i', concatListPath,
    '-c', 'copy',
    concatVideoPath,
  ];
  await runFfmpeg(concatArgs, totalDuration, null, jobId);

  progress('Audio', hasSubtitles ? 55 : 85, 'Mixing audio...');

  // ── Step 4: Mix audio + captions → final output ─────────────────────────
  const finalArgs = ['-y'];

  // Video input
  finalArgs.push('-i', concatVideoPath);

  // Audio inputs
  let audioInputCount = 0;
  if (voiceover && fs.existsSync(voiceover)) {
    finalArgs.push('-i', voiceover);
    audioInputCount++;
  }
  if (music && fs.existsSync(music)) {
    finalArgs.push('-i', music);
    audioInputCount++;
  }

  const filterParts = [];
  let videoMap = '0:v';
  let audioMap = null;

  if (hasSubtitles) {
    const assPathEscaped = assFile.replace(/\\/g, '/').replace(/:/g, '\\:');
    const fontsDir = path.join(__dirname, '..', 'fonts');
    const fontsDirEscaped = fontsDir.replace(/\\/g, '/').replace(/:/g, '\\:');
    filterParts.push(`[0:v]subtitles='${assPathEscaped}':fontsdir='${fontsDirEscaped}'[vout]`);
    videoMap = '[vout]';
  }

  const durFixed = Math.max(0.1, Number(totalDuration.toFixed(3)));

  if (audioInputCount === 2) {
    const voiceover_idx = 1;
    const music_idx = 2;
    filterParts.push(
      `[${voiceover_idx}:a]atrim=0:${durFixed},apad=whole_dur=${durFixed},aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[vo]`,
      `[${music_idx}:a]atrim=0:${durFixed},volume=${musicVolume},apad=whole_dur=${durFixed},aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[music]`,
      `[vo][music]amix=inputs=2:duration=first:dropout_transition=0[aout]`
    );
    audioMap = '[aout]';
  } else if (audioInputCount === 1) {
    filterParts.push(
      `[1:a]atrim=0:${durFixed},apad=whole_dur=${durFixed},aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[aout]`
    );
    audioMap = '[aout]';
  }

  if (filterParts.length > 0) {
    finalArgs.push('-filter_complex', filterParts.join(';'));
  }

  // Map video + audio
  finalArgs.push('-map', videoMap);
  if (audioMap) finalArgs.push('-map', audioMap);

  if (hasSubtitles) {
    finalArgs.push('-c:v', encoder);
    if (encoder === 'libx264') {
      finalArgs.push('-crf', String(crf), '-preset', 'veryfast', '-threads', '0');
    } else if (encoder === 'h264_nvenc') {
      finalArgs.push('-b:v', bitrate, '-preset', 'fast', '-rc', 'vbr');
    } else {
      finalArgs.push('-b:v', bitrate);
    }
    finalArgs.push('-pix_fmt', 'yuv420p');
    finalArgs.push('-r', String(fps));
  } else {
    // Fast stream copy without re-encoding video
    finalArgs.push('-c:v', 'copy');
  }

  // Audio codec
  if (audioInputCount > 0) {
    finalArgs.push('-c:a', 'aac', '-b:a', '192k');
  }

  // Constrain total duration precisely to avoid any trailing infinite audio padding
  finalArgs.push('-t', String(durFixed));
  finalArgs.push('-movflags', '+faststart');
  finalArgs.push(outputPath);

  await runFfmpeg(finalArgs, totalDuration, (pct) => {
    const finalStart = hasSubtitles ? 55 : 85;
    const finalSpan = hasSubtitles ? 43 : 13;
    const currentPct = Math.min(98, finalStart + Math.round((pct / 100) * finalSpan));
    progress('Finalizing', currentPct, hasSubtitles ? 'Burning captions & muxing audio...' : 'Muxing audio...');
  }, jobId);

  let finalOutput = outputPath;

  progress('Done', 100, 'Complete');

  // Cleanup temp files
  try {
    for (const f of segmentPaths) if (fs.existsSync(f)) fs.unlinkSync(f);
    if (fs.existsSync(concatListPath)) fs.unlinkSync(concatListPath);
    if (fs.existsSync(concatVideoPath)) fs.unlinkSync(concatVideoPath);
  } catch {}

  // Get final file size
  const stat = fs.existsSync(finalOutput) ? fs.statSync(finalOutput) : null;
  return {
    outputPath: finalOutput,
    fileSize: stat ? stat.size : 0,
    duration: totalDuration,
    encoder,
    resolution: `${w}x${h}`,
    fps,
    bitrate: encoder === 'libx264' ? `CRF ${crf}` : bitrate,
  };
}

module.exports = { render, cancelJob, RESOLUTION, QUALITY_PRESETS, getAudioDuration };
