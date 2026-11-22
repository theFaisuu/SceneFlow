'use strict';

/**
 * verify-ffmpeg.js — Validates and repairs the FFmpeg binary.
 * Prevents "spawn EFTYPE" / "spawn ENOENT" errors caused by corrupt,
 * 0-byte, incomplete, or missing FFmpeg executables.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const http = require('http');
const zlib = require('zlib');
const { pipeline } = require('stream');
const { execFileSync } = require('child_process');

const PROJECT_ROOT = path.join(__dirname, '..');
const STATIC_DIR = path.join(PROJECT_ROOT, 'node_modules', 'ffmpeg-static');
const STATIC_EXE_NAME = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const STATIC_EXE_PATH = path.join(STATIC_DIR, STATIC_EXE_NAME);
const LOCAL_BIN_PATH = path.join(__dirname, STATIC_EXE_NAME);

/**
 * Test whether a path points to a functioning FFmpeg executable.
 */
function testFfmpegExecutable(binPath) {
  if (!binPath || typeof binPath !== 'string') return false;

  // If testing a full path, verify existence and non-trivial file size (> 1MB)
  if (path.isAbsolute(binPath)) {
    try {
      if (!fs.existsSync(binPath)) return false;
      const stat = fs.statSync(binPath);
      if (!stat.isFile() || stat.size < 1000000) {
        return false;
      }
    } catch {
      return false;
    }
  }

  // Attempt to execute -version
  try {
    const out = execFileSync(binPath, ['-version'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
      encoding: 'utf8'
    });
    return out && out.includes('ffmpeg version');
  } catch {
    return false;
  }
}

/**
 * Scan for any valid FFmpeg executable on the system.
 */
function findWorkingFfmpeg() {
  const candidates = [];

  // 1. ffmpeg-static inside node_modules
  candidates.push(STATIC_EXE_PATH);

  // 2. Local fallback inside bin/
  candidates.push(LOCAL_BIN_PATH);

  // 3. require('ffmpeg-static') resolution if different
  try {
    const reqPath = require('ffmpeg-static');
    if (reqPath && !candidates.includes(reqPath)) {
      candidates.push(reqPath);
    }
  } catch {}

  // 4. System PATH
  candidates.push('ffmpeg');

  // 5. Common OS paths
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    candidates.push('C:\\ffmpeg\\bin\\ffmpeg.exe');
    candidates.push(path.join(progFiles, 'ffmpeg', 'bin', 'ffmpeg.exe'));
    candidates.push(path.join(localApp, 'Programs', 'ffmpeg', 'bin', 'ffmpeg.exe'));
    candidates.push('C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe');
  } else if (process.platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/ffmpeg');
    candidates.push('/usr/local/bin/ffmpeg');
  } else {
    candidates.push('/usr/bin/ffmpeg');
    candidates.push('/usr/local/bin/ffmpeg');
  }

  for (const c of candidates) {
    if (testFfmpegExecutable(c)) {
      return c;
    }
  }

  return null;
}

/**
 * Clean up a corrupt/0-byte binary file if found.
 */
function purgeCorruptFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      // Remove if 0 bytes or cannot run
      if (stat.size < 1000000 || !testFfmpegExecutable(filePath)) {
        fs.unlinkSync(filePath);
        return true;
      }
    }
  } catch {}
  return false;
}

/**
 * Download a file with automatic redirect following and streaming decompression.
 */
function downloadAndDecompress(url, destPath) {
  return new Promise((resolve, reject) => {
    const tempPath = `${destPath}.tmp_${Date.now()}`;
    const initialIsGz = url.toLowerCase().includes('.gz');

    function handleRequest(reqUrl, redirectCount = 0) {
      if (redirectCount > 10) {
        return reject(new Error('Too many redirects while downloading FFmpeg.'));
      }

      let parsedUrl;
      try {
        parsedUrl = new URL(reqUrl);
      } catch (err) {
        return reject(new Error(`Invalid URL: ${reqUrl}`));
      }

      const client = parsedUrl.protocol === 'http:' ? http : https;

      const req = client.get(parsedUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) SceneFlow-FFmpeg/1.0',
          'Accept': '*/*'
        }
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const nextUrl = new URL(res.headers.location, reqUrl).href;
          res.resume();
          return handleRequest(nextUrl, redirectCount + 1);
        }

        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
        }

        const outStream = fs.createWriteStream(tempPath);
        const cdHeader = res.headers['content-disposition'] || '';
        const ctHeader = res.headers['content-type'] || '';
        const isGz = initialIsGz ||
                     reqUrl.toLowerCase().includes('.gz') ||
                     parsedUrl.pathname.toLowerCase().endsWith('.gz') ||
                     cdHeader.toLowerCase().includes('.gz') ||
                     ctHeader.toLowerCase().includes('gzip');

        const gunzip = zlib.createGunzip();

        let receivedBytes = 0;
        let lastReport = Date.now();
        res.on('data', chunk => {
          receivedBytes += chunk.length;
          const now = Date.now();
          if (now - lastReport > 2000) {
            lastReport = now;
            const mb = (receivedBytes / (1024 * 1024)).toFixed(1);
            process.stdout.write(`\r[FFmpeg] Downloading: ${mb} MB received...`);
          }
        });

        const streams = isGz
          ? [res, gunzip, outStream]
          : [res, outStream];

        pipeline(...streams, (err) => {
          if (err) {
            try { outStream.close(); } catch {}
            try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
            return reject(err);
          }

          process.stdout.write(`\r[FFmpeg] Download complete (${(receivedBytes / (1024 * 1024)).toFixed(1)} MB). Finalizing...\n`);

          try {
            const stat = fs.statSync(tempPath);
            if (stat.size < 5000000) { // FFmpeg should be at least 5MB
              try { fs.unlinkSync(tempPath); } catch {}
              return reject(new Error(`Downloaded file too small (${stat.size} bytes). Download incomplete.`));
            }

            // Make executable
            try { fs.chmodSync(tempPath, 0o755); } catch {}

            // Atomic replace
            if (fs.existsSync(destPath)) {
              try { fs.unlinkSync(destPath); } catch {}
            }
            fs.renameSync(tempPath, destPath);
            resolve(destPath);
          } catch (statErr) {
            try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
            reject(statErr);
          }
        });
      });

      req.on('error', (err) => {
        try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
        reject(err);
      });
      req.setTimeout(120000, () => {
        req.destroy();
        try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
        reject(new Error('Download timed out after 120 seconds.'));
      });
    }

    handleRequest(url);
  });
}

/**
 * Repair or download a valid FFmpeg binary for the current system.
 */
async function repairFfmpeg() {
  // Purge known corrupt locations first
  purgeCorruptFile(STATIC_EXE_PATH);
  purgeCorruptFile(LOCAL_BIN_PATH);

  // If local bin already has a working copy, sync to static path
  if (!testFfmpegExecutable(STATIC_EXE_PATH) && testFfmpegExecutable(LOCAL_BIN_PATH)) {
    try {
      if (!fs.existsSync(STATIC_DIR)) fs.mkdirSync(STATIC_DIR, { recursive: true });
      fs.copyFileSync(LOCAL_BIN_PATH, STATIC_EXE_PATH);
      if (testFfmpegExecutable(STATIC_EXE_PATH)) {
        return STATIC_EXE_PATH;
      }
    } catch {}
  }

  // Check if system has a working alternative before downloading
  const working = findWorkingFfmpeg();
  if (working) {
    return working;
  }

  // Determine target platform & arch
  let platform = os.platform();
  let arch = os.arch();

  // Windows ARM64 (Surface / Snapdragon) runs x64 binary under emulation
  if (platform === 'win32' && arch === 'arm64') {
    arch = 'x64';
  }

  const release = 'b6.1.1';
  const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/${release}/ffmpeg-${platform}-${arch}.gz`;

  // Destination folder: prefer node_modules/ffmpeg-static, fallback to bin/
  let destDir = STATIC_DIR;
  if (!fs.existsSync(destDir)) {
    try {
      fs.mkdirSync(destDir, { recursive: true });
    } catch {
      destDir = path.join(__dirname);
    }
  }
  const destPath = path.join(destDir, STATIC_EXE_NAME);

  console.log(`[FFmpeg] Downloading static binary for ${platform}-${arch} from:`);
  console.log(`         ${url}`);

  await downloadAndDecompress(url, destPath);

  if (testFfmpegExecutable(destPath)) {
    console.log(`[FFmpeg] Verified and ready at ${destPath}`);
    // Also store a backup copy in LOCAL_BIN_PATH
    try {
      if (destPath !== LOCAL_BIN_PATH) {
        fs.copyFileSync(destPath, LOCAL_BIN_PATH);
      }
    } catch {}
    return destPath;
  }

  throw new Error(`Downloaded FFmpeg binary at ${destPath} failed execution check.`);
}

/**
 * Main verification routine.
 */
async function verifyFfmpeg(autoRepair = false) {
  // Clean corrupt files first
  purgeCorruptFile(STATIC_EXE_PATH);
  purgeCorruptFile(LOCAL_BIN_PATH);

  // If local backup exists, sync to node_modules
  if (!testFfmpegExecutable(STATIC_EXE_PATH) && testFfmpegExecutable(LOCAL_BIN_PATH)) {
    try {
      if (!fs.existsSync(STATIC_DIR)) fs.mkdirSync(STATIC_DIR, { recursive: true });
      fs.copyFileSync(LOCAL_BIN_PATH, STATIC_EXE_PATH);
    } catch {}
  }

  const existing = findWorkingFfmpeg();
  if (existing) {
    return existing;
  }

  if (autoRepair) {
    console.log('[FFmpeg] No functioning FFmpeg executable found. Initializing repair...');
    return await repairFfmpeg();
  }

  return null;
}

// CLI entry point
if (require.main === module) {
  const shouldRepair = process.argv.includes('--repair') || process.argv.includes('-r');

  verifyFfmpeg(shouldRepair)
    .then((binaryPath) => {
      if (binaryPath) {
        console.log(`[OK] FFmpeg is operational: ${binaryPath}`);
        process.exit(0);
      } else {
        console.error('[ERROR] FFmpeg is missing, empty, or corrupt. Run with --repair to fix.');
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error(`[ERROR] FFmpeg repair failed: ${err.message}`);
      process.exit(1);
    });
}

module.exports = {
  testFfmpegExecutable,
  findWorkingFfmpeg,
  repairFfmpeg,
  verifyFfmpeg,
  STATIC_EXE_PATH,
  LOCAL_BIN_PATH
};
