'use strict';

/**
 * test/studio.test.js — Unit & Integration Tests for SceneFlow Studio Section 01 & Zip Ingestion
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('zlib');
const http = require('node:http');

const { extractZipMedia } = require('../src/zip_extractor');
const { generateASS, chunkWords, parseCaptionText } = require('../src/captions');
const settingsStore = require('../src/settings');
const app = require('../server');

/**
 * Build a minimal valid PKZIP buffer from an array of { name, data, deflate }.
 */
function buildTestZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '');
    const method = entry.deflate ? 8 : 0;
    const compData = entry.deflate ? zlib.deflateRawSync(rawData) : rawData;
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const flags = 0x0800; // UTF-8 filename

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(compData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    localParts.push(localHeader, nameBuf, compData);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(compData.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('extractZipMedia extracts UTF-8 em-dash media files and skips metadata/non-media entries', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sceneflow-zip-test-'));
  try {
    const zipPath = path.join(tmpRoot, 'batch_frames.zip');
    const outDir = path.join(tmpRoot, 'extracted');

    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
    const zipBuf = buildTestZipBuffer([
      { name: 'frames/', data: Buffer.alloc(0) },
      { name: '__MACOSX/frames/._0_00—0_03.png', data: Buffer.from('junk') },
      { name: 'frames/readme.txt', data: Buffer.from('ignore text') },
      { name: 'frames/0_00—0_03.png', data: fakePng, deflate: true },
      { name: 'frames/0_03—0_06.png', data: fakePng, deflate: false },
      { name: 'scene_01.mp4', data: Buffer.from('fake-mp4-bytes'), deflate: true }
    ]);
    fs.writeFileSync(zipPath, zipBuf);

    const extracted = extractZipMedia(zipPath, outDir);
    assert.equal(extracted.length, 3);
    assert.deepEqual(
      extracted.map(f => ({ name: f.name, type: f.type })),
      [
        { name: '0_00—0_03.png', type: 'image' },
        { name: '0_03—0_06.png', type: 'image' },
        { name: 'scene_01.mp4', type: 'video' }
      ]
    );
    assert.ok(fs.existsSync(path.join(outDir, '0_00—0_03.png')));
    assert.deepEqual(fs.readFileSync(path.join(outDir, '0_00—0_03.png')), fakePng);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('POST /api/upload-zip extracts uploaded zip archive media entries cleanly', async () => {
  const srv = app.listen(0);
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const uploadsDir = path.join(__dirname, '..', 'uploads');
  const createdNames = [];

  try {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const zipBuf = buildTestZipBuffer([
      { name: '__studio_zip_test_0_00—0_03.png', data: fakePng, deflate: true },
      { name: '__studio_zip_test_0_03—0_06.png', data: fakePng, deflate: true }
    ]);
    createdNames.push('__studio_zip_test_0_00—0_03.png', '__studio_zip_test_0_03—0_06.png');

    const form = new FormData();
    form.append('zip', new Blob([zipBuf], { type: 'application/zip' }), '__studio_test_frames.zip');

    const res = await fetch(`${baseUrl}/api/upload-zip`, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.count, 2);
    assert.deepEqual(body.files.map(f => f.name), createdNames);
    assert.equal(fs.existsSync(path.join(uploadsDir, '__studio_test_frames.zip')), false, 'Temporary zip upload should be cleaned up');
  } finally {
    srv.close();
    for (const name of createdNames) {
      try { fs.unlinkSync(path.join(uploadsDir, name)); } catch {}
    }
  }
});

test('Studio Section 01 HTML & CSS reflect Add Zip, Reset, 8-image fixed-height grid + slider, and clean audio labels', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
  const start = html.indexOf('<div id="page-studio"');
  const end = html.indexOf('<!-- SECTION 2', start);
  assert.ok(start > 0 && end > start, 'Expected #page-studio Section 01 bounds');
  const sec1 = html.slice(start, end);

  for (const removed of [
    '(Timestamp Driven Ingestion)',
    'Scan Folder on Disk',
    'Clear Media',
    'Recognized formats:',
    '0_00—0_03.png',
    '0_30—0_33.png',
    'scene_01.mp4',
    '(Sync Master)',
    '(Bed Audio)'
  ]) {
    assert.equal(sec1.includes(removed), false, `Removed text still present in Studio Section 01: ${removed}`);
  }

  assert.equal(sec1.includes('id="btn-add-zip"'), false, 'Add Zip button should be removed');
  assert.ok(sec1.includes('id="btn-clear"') && sec1.includes('>Reset</span>'), 'Expected Reset button');
  assert.ok(sec1.includes('id="media-slider"'), 'Expected media slider for overflow past 8 images');

  const voiceStart = sec1.indexOf('Voiceover Track');
  const musicStart = sec1.indexOf('Background Music');
  assert.ok(voiceStart > 0 && musicStart > voiceStart, 'Expected Voiceover Track before Background Music');
  assert.ok(sec1.slice(voiceStart, musicStart).includes('optional'), 'Voiceover Track should keep optional label');
  assert.ok(sec1.slice(musicStart).includes('optional'), 'Background Music should have optional label');

  assert.ok(css.includes('calc((100% - 7 * 0.65rem) / 8)'), 'Expected 8-image horizontal grid sizing');
  assert.ok(css.includes('height: 204px;'), 'Expected fixed-height drop zone box so height does not expand');
  assert.ok(css.includes('scrollbar-width: none;'), 'Expected native horizontal scrollbar hidden above slider');

  const sec2End = html.indexOf('<!-- SECTION 3', end);
  assert.ok(sec2End > end, 'Expected Studio Section 02 bounds');
  const sec2 = html.slice(end, sec2End);
  assert.equal(sec2.includes('(Hardware Accelerated Engine)'), false, 'Hardware Accelerated Engine subtitle should be removed');
  assert.equal(sec2.includes('Toggle active motion types'), false, 'Toggle active motion types hint should be removed');
  const transIdx = sec2.indexOf('id="transition-types"');
  assert.equal(sec2.slice(transIdx).includes('border-t'), false, 'Transition Sound Volume should not have a top border line');
});

test('Studio Section 03 HTML & captions.js support full line default, No Caption default, font, color, highlight, and stretched box', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const sec3Start = html.indexOf('<!-- SECTION 3');
  const sec4Start = html.indexOf('<!-- SECTION 4', sec3Start);
  assert.ok(sec3Start > 0 && sec4Start > sec3Start, 'Expected Studio Section 03 bounds');
  const sec3 = html.slice(sec3Start, sec4Start);

  for (const removed of [
    '(Synced to Speech Timecodes)',
    'Words Per Line:',
    'id="s-caption-words"',
    '[ Frame Canvas — Ready ]',
    'SAMPLE CAPTION TEXT',
    '>Synced</span>',
    'shadow-teal-500/20',
    '<div class="h-10',
    "Or click 'Send to Studio' from Timing!"
  ]) {
    assert.equal(sec3.includes(removed), false, `Removed content still present in Section 03: ${removed}`);
  }

  assert.match(sec3, /<button[^>]*class="template-card active[^"]*"[^>]*data-style="none"/, 'No Caption card should be active by default');
  assert.doesNotMatch(sec3, /<button[^>]*class="template-card active[^"]*"[^>]*data-style="bold"/, 'Bold Pop card should not be active by default');
  assert.match(sec3, /<textarea[^>]*id="caption-text"[^>]*class="[^"]*flex-1/, 'Caption textarea should use flex-1 to stretch to bottom footer');

  assert.match(sec3, /<select[^>]*id="s-caption-segment"/, 'Segment per line dropdown should be present in Section 03 header');
  assert.ok(sec3.indexOf('id="s-caption-segment"') < sec3.indexOf('id="s-caption-font"'), 'Segment selector should appear before Font selector in Section 03 header');
  assert.match(sec3, /<option[^>]*value="all"[^>]*selected>Full Sentence<\/option>/, 'Segment selector should have Full Sentence selected by default');
  assert.match(sec3, /<option[^>]*value="smart">Smart \(4-6 Words\)<\/option>/, 'Segment selector should include Smart (4-6 Words) option');
  assert.match(sec3, /<option[^>]*value="3">3 Words<\/option>/, 'Segment selector should include 3 Words option');
  assert.match(sec3, /<option[^>]*value="4">4 Words<\/option>/, 'Segment selector should include 4 Words option');
  assert.match(sec3, /<option[^>]*value="5">5 Words<\/option>/, 'Segment selector should include 5 Words option');
  assert.match(sec3, /<option[^>]*value="6">6 Words<\/option>/, 'Segment selector should include 6 Words option');

  const sampleWords = 'You have been exhausted all day long'.split(' ').map((w, i) => ({
    word: w,
    startSec: i * 0.4,
    endSec: (i + 1) * 0.4,
    lineIndex: 0,
    lineStart: 0,
    lineEnd: 2.8,
  }));
  assert.equal(chunkWords(sampleWords).length, 1, 'Default chunkWords should keep the full line in 1 chunk');
  assert.equal(chunkWords(sampleWords, 'all').length, 1, 'chunkWords with all should keep the full line in 1 chunk');
  assert.equal(chunkWords(sampleWords, '3').length, 2, 'chunkWords with 3 should divide 7 words into 2 chunks [3, 4] avoiding single-word orphans');
  assert.equal(chunkWords(sampleWords, '4').length, 2, 'chunkWords with 4 should divide 7 words into 2 chunks [4, 3]');
  assert.equal(chunkWords(sampleWords, '5').length, 1, 'chunkWords with 5 should merge 7 words [5, 2] into 1 chunk to avoid orphan');
  assert.equal(chunkWords(sampleWords, 'smart').length, 2, 'chunkWords with smart should divide 7 words into 2 balanced chunks [4, 3]');

  // Verify smart punctuation clause splitting (4-6 words)
  const clauseWords = "You've been exhausted all day, and yet your mind switches on".split(' ').map((w, i) => ({
    word: w,
    startSec: i * 0.3,
    endSec: (i + 1) * 0.3,
    lineIndex: 0,
    lineStart: 0,
    lineEnd: 3.3,
  }));
  const smartChunks = chunkWords(clauseWords, 'smart');
  assert.equal(smartChunks.length, 2, 'Smart 4-6 words chunking should split 11 words at comma into 2 balanced segments');
  assert.equal(smartChunks[0].map(w => w.word).join(' '), "You've been exhausted all day,", 'Smart chunking should split at comma clause');
  assert.equal(smartChunks[1].map(w => w.word).join(' '), 'and yet your mind switches on', 'Second smart chunk has 6 words');

  const ass = generateASS(sampleWords, {
    style: 'beast',
    font: 'Outfit',
    color: '#FF5555',
    highlightColor: '#00FFFF',
  });
  assert.ok(ass.includes('Style: Default,Outfit,'), 'Generated ASS should use custom Fontname');
  assert.ok(ass.includes('&H005555FF'), 'Generated ASS should use custom primary text color in BBGGRR');
  assert.ok(ass.includes('{\\c&H00FFFF00&'), 'Generated ASS should use custom highlight color in BBGGRR');
  assert.ok(ass.includes('YOU') && ass.includes('LONG'), 'Default generateASS should keep full line of words in Dialogue');

  const assBold = generateASS(sampleWords, { style: 'bold' });
  assert.ok(assBold.includes('YOU HAVE BEEN EXHAUSTED ALL DAY LONG'), 'Bold ASS should render full line when wordsPerLine omitted');

  const ass2Words = generateASS(sampleWords, { style: 'bold', wordsPerLine: '2' });
  assert.ok(ass2Words.includes('YOU HAVE'), '2-words ASS should contain 2-word dialogue chunk');
  assert.ok(!ass2Words.includes('YOU HAVE BEEN EXHAUSTED ALL DAY LONG'), '2-words ASS should NOT render entire sentence on single dialogue event');

  const assSmart = generateASS(clauseWords, { style: 'bold', wordsPerLine: 'smart' });
  assert.ok(assSmart.includes('ALL DAY,'), 'Smart ASS should contain natural clause segment');

  // Verify parseCaptionText seamlessly parses SubRip (.srt) timestamp format as well as (m:ss)
  const srtSample = '1\n00:00:00,000 --> 00:00:03,300\nYou have been exhausted all day\n\n2\n00:00:03,300 --> 00:00:06,130\nthe moment your head hits';
  const parsedSrt = parseCaptionText(srtSample);
  assert.equal(parsedSrt.length, 2, 'parseCaptionText should parse 2 SRT blocks');
  assert.equal(parsedSrt[0].text, 'You have been exhausted all day');
  assert.equal(parsedSrt[0].startSec, 0);
  assert.equal(parsedSrt[0].endSec, 3.3);
  assert.equal(parsedSrt[1].startSec, 3.3);
  assert.equal(parsedSrt[1].endSec, 6.13);

  const sec5Start = html.indexOf('<!-- SECTION 5', sec4Start);
  assert.ok(sec5Start > sec4Start, 'Expected Studio Section 04 bounds');
  const sec4 = html.slice(sec4Start, sec5Start);
  assert.equal(sec4.includes('id="btn-timeline-play"'), false, 'Timeline play button should be removed');
  assert.equal(sec4.includes('id="btn-timeline-fit"'), false, 'Timeline FIT button should be removed');
  assert.equal(sec4.includes('id="timeline-time"'), false, 'Timeline clock box should be removed');
  assert.equal(sec4.includes('id="timeline-scale"'), false, 'Timeline zoom slider should be removed');
  const h2End = sec4.indexOf('</h2>');
  assert.equal(sec4.slice(0, h2End).includes('Total Duration:'), false, 'Total Duration should be removed from left heading');
  assert.ok(sec4.slice(h2End).includes('id="timeline-duration"') && sec4.slice(h2End).includes('Total Duration:'), 'Total Duration should appear on right side of Section 04 header');

  const studioEnd = html.indexOf('<!-- /#page-studio -->', sec5Start);
  assert.ok(studioEnd > sec5Start, 'Expected Studio Section 05 bounds');
  const sec5 = html.slice(sec5Start, studioEnd);
  assert.equal(sec5.includes('FFmpeg Accelerated'), false, 'FFmpeg Accelerated badge should be removed');
  assert.equal(sec5.includes('Quick Path:'), false, 'Quick Path label should be removed');
  assert.equal(sec5.includes('id="out-dir-presets"'), false, 'Quick Path chips container should be removed');
  assert.equal(sec5.includes('Start Render'), false, 'Start Render text should be removed');
  assert.ok(sec5.includes('>Create Video</span>'), 'Render button should be named Create Video');
  assert.ok(sec5.includes('justify-center'), 'Render button container should center the button');
  assert.ok(sec5.includes('id="out-dir"') && sec5.includes('value="C:\\"'), 'Destination Folder should default to C:\\');
  assert.ok(sec5.includes('id="btn-browse-out-dir"'), 'Browse button should be present');
  assert.equal(html.includes('id="modal-folder-browser"'), false, 'Custom HTML folder modal should not be used');

  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.ok(appJs.includes('window.showDirectoryPicker'), 'Browse should use Chrome native Windows Explorer showDirectoryPicker');
});

test('Settings & export download endpoints handle C:\\ default and missing job cleanly', async () => {
  settingsStore.save({ saveFolder: 'C:\\' });
  const srv = app.listen(0);
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const sRes = await fetch(`${baseUrl}/api/settings`);
    assert.equal(sRes.status, 200);
    const settings = await sRes.json();
    if (process.platform === 'win32') {
      assert.equal(settings.saveFolder, 'C:\\', 'Settings default saveFolder should be C:\\ on Windows');
    }

    const dlRes = await fetch(`${baseUrl}/api/export/nonexistent_job/download`);
    assert.equal(dlRes.status, 404);

    const streamRes = await fetch(`${baseUrl}/api/export/nonexistent_job/stream`);
    assert.equal(streamRes.status, 404);
  } finally {
    srv.close();
  }
});

test('Render completion hides Cancel Render and wires Play Video inline player without /api/open-file', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.ok(html.includes('id="render-video-player"'), 'Render modal should contain inline <video> player');
  assert.equal(appJs.includes('/api/open-file'), false, 'Play Video should not call non-existent /api/open-file');
  assert.ok(appJs.includes("$('btn-cancel-render').classList.add('hidden')"), 'Completion/error should hide Cancel Render button');
});

test('Studio preview supports video clips via <video id="preview-frame-video"> and renders video frame in thumbnail', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

  assert.ok(html.includes('id="preview-frame-video"'), 'caption-preview-box must contain <video id="preview-frame-video">');
  assert.ok(html.includes('id="preview-frame-img"'), 'caption-preview-box must contain <img id="preview-frame-img">');
  assert.ok(css.includes('.preview-frame-video'), 'style.css must style .preview-frame-video with object-fit: cover');

  assert.ok(appJs.includes('updatePreviewFrameDisplay'), 'app.js must define updatePreviewFrameDisplay');
  assert.ok(appJs.includes('vidEl.dataset.currentSrc !== src'), 'app.js must manage video source loading');
  assert.ok(appJs.includes('Math.abs(vidEl.currentTime - localTime)'), 'app.js must sync video currentTime during seek/playback');
});

test('Captions ASS templates use crisp preview-matched stroke and subtle shadow across all templates', () => {
  const words = [
    { word: 'and', startSec: 0, endSec: 0.4, lineIndex: 0, lineStart: 0, lineEnd: 1.5, lineText: 'and something in your chest' },
    { word: 'something', startSec: 0.4, endSec: 0.8, lineIndex: 0, lineStart: 0, lineEnd: 1.5, lineText: 'and something in your chest' },
    { word: 'in', startSec: 0.8, endSec: 1.0, lineIndex: 0, lineStart: 0, lineEnd: 1.5, lineText: 'and something in your chest' },
    { word: 'your', startSec: 1.0, endSec: 1.25, lineIndex: 0, lineStart: 0, lineEnd: 1.5, lineText: 'and something in your chest' },
    { word: 'chest', startSec: 1.25, endSec: 1.5, lineIndex: 0, lineStart: 0, lineEnd: 1.5, lineText: 'and something in your chest' },
  ];

  for (const style of ['bold', 'poppins-lower', 'box-highlight', 'bold-highlight', 'electric-cyan', 'soft-fade']) {
    const ass = generateASS(words, { style, size: 48, videoWidth: 1920, videoHeight: 1080 });
    assert.ok(ass, `Expected ASS output for style=${style}`);
    const defaultLine = ass.split('\n').find(l => l.startsWith('Style: Default,'));
    assert.ok(defaultLine, `Missing Default style line for ${style}`);
    const cols = defaultLine.split(',');
    const outlineVal = parseFloat(cols[16]);
    const shadowVal = parseFloat(cols[17]);
    assert.ok(outlineVal >= 1.5 && outlineVal <= 4, `Expected crisp Outline (1.5..4) for ${style}, got ${outlineVal}`);
    assert.ok(shadowVal >= 0 && shadowVal <= 2, `Expected subtle Shadow (0..2) for ${style}, got ${shadowVal}`);
  }

  const softAss = generateASS(words, { style: 'soft-fade', size: 48 });
  assert.ok(softAss.includes('\\3a&H00&') && softAss.includes('\\3a&H8C&'), 'Soft Fade should control outline alpha between active and faded words');
});

test('Box Highlight generates snug rounded vector PillDraw + centered BoxText without BorderStyle=3', () => {
  const { getFontMetrics, roundedRectPath } = require('../src/font_metrics');

  for (const fn of ['Poppins ExtraBold', 'Poppins Black', 'Inter 24pt', 'Montserrat', 'Outfit', 'Rajdhani']) {
    const m = getFontMetrics(fn);
    assert.ok(m.span > 0 && m.capHeight > 0, `Metrics should load for ${fn}`);
    assert.ok(m.measureTextUnits('your') > 0, `Advance width should measure > 0 for ${fn}`);
  }

  const pathStr = roundedRectPath(160, 72, 12);
  assert.ok(pathStr.includes('m ') && pathStr.includes(' b ') && pathStr.includes(' l '), 'roundedRectPath must produce cubic Bezier ASS vector path');

  const words = [
    { word: 'and', startSec: 0, endSec: 0.4, lineIndex: 0, lineStart: 0, lineEnd: 1.5, lineText: 'and something in your chest' },
    { word: 'something', startSec: 0.4, endSec: 0.8, lineIndex: 0, lineStart: 0, lineEnd: 1.5, lineText: 'and something in your chest' },
    { word: 'in', startSec: 0.8, endSec: 1.0, lineIndex: 0, lineStart: 0, lineEnd: 1.5, lineText: 'and something in your chest' },
    { word: 'your', startSec: 1.0, endSec: 1.25, lineIndex: 0, lineStart: 0, lineEnd: 1.5, lineText: 'and something in your chest' },
    { word: 'chest', startSec: 1.25, endSec: 1.5, lineIndex: 0, lineStart: 0, lineEnd: 1.5, lineText: 'and something in your chest' },
  ];

  const boxAss = generateASS(words, { style: 'box-highlight', size: 48, highlightColor: '#FADC4C', videoWidth: 1920, videoHeight: 1080 });
  assert.equal(boxAss.includes('Style: BoxWord,'), false, 'Old sharp BorderStyle=3 BoxWord should not be used');
  assert.ok(boxAss.includes('Style: PillDraw,'), 'Should define PillDraw vector style');
  assert.ok(boxAss.includes('Style: BoxText,'), 'Should define BoxText style with zero outline');
  assert.ok(boxAss.includes('\\p1}') || boxAss.includes('\\p1'), 'Should emit ASS vector pill drawing');
  assert.ok(boxAss.includes('\\an3\\pos(') && boxAss.includes('\\an2\\pos(') && boxAss.includes('\\an1\\pos('), 'Should align left, active pill word, and right text cleanly');
});
