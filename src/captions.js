/**
 * captions.js — Generate .ASS subtitle file from timed words + style config.
 *
 * Supports styles: none, simple, bold, highlight, karaoke, box, neon, tiktok,
 * outline, cinema, pop, bar, typewriter, bounce, underline, glow
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ASS timestamp: H:MM:SS.cs (centiseconds)
function toASSTime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.round((sec % 1) * 100);
  return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}.${String(cs).padStart(2,'0')}`;
}

/**
 * Parse timestamped caption text into an array of lines.
 * Input format: "(0:03) Some words here\n(0:07) More words"
 * Returns: [{ startSec, endSec, duration, timeSec, text }]
 */
function parseCaptionText(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const lines = [];
  const lineRe = /\((\d+):(\d+)(?::(\d+))?\)\s*(.+)/g;
  let m;
  while ((m = lineRe.exec(raw)) !== null) {
    const [, a, b, c, text] = m;
    const timeSec = c !== undefined
      ? parseInt(a) * 3600 + parseInt(b) * 60 + parseInt(c)
      : parseInt(a) * 60 + parseInt(b);
    lines.push({ startSec: timeSec, timeSec, text: text.trim() });
  }

  if (lines.length > 0) {
    // Calculate clean non-overlapping endSec for each line
    for (let i = 0; i < lines.length; i++) {
      const nextStart = (i + 1 < lines.length) ? lines[i + 1].startSec : lines[i].startSec + 3.5;
      lines[i].endSec = nextStart;
      lines[i].duration = Math.max(0.1, nextStart - lines[i].startSec);
    }
    return lines;
  }

  // Fallback: parse SubRip (.srt) timestamp format: 00:00:00,000 --> 00:00:03,300
  if (raw.includes('-->')) {
    const srtBlocks = raw.replace(/\r\n/g, '\n').split(/\n\s*\n+/);
    for (const block of srtBlocks) {
      const rows = block.trim().split('\n').map(r => r.trim()).filter(Boolean);
      if (rows.length < 2) continue;
      const arrowRowIdx = rows.findIndex(r => r.includes('-->'));
      if (arrowRowIdx === -1) continue;
      const timeMatch = rows[arrowRowIdx].match(/(\d+):(\d+):(\d+)[,\.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,\.](\d+)/);
      if (!timeMatch) continue;
      const startSec = parseInt(timeMatch[1], 10) * 3600 +
                       parseInt(timeMatch[2], 10) * 60 +
                       parseInt(timeMatch[3], 10) +
                       parseInt(timeMatch[4], 10) / 1000;
      const endSec = parseInt(timeMatch[5], 10) * 3600 +
                     parseInt(timeMatch[6], 10) * 60 +
                     parseInt(timeMatch[7], 10) +
                     parseInt(timeMatch[8], 10) / 1000;
      const text = rows.slice(arrowRowIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
      if (text) {
        lines.push({
          startSec,
          endSec,
          timeSec: Math.floor(startSec),
          duration: Math.max(0.1, endSec - startSec),
          text
        });
      }
    }
    return lines;
  }

  return lines;
}

/**
 * Spread words evenly across each line's exact time range.
 * Returns [{ word, startSec, endSec, lineIndex, lineStart, lineEnd, lineText }]
 */
function spreadWords(lines) {
  const words = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const duration = line.duration || Math.max(0.1, line.endSec - line.startSec);
    const ws = line.text.split(/\s+/).filter(Boolean);
    const wordDur = duration / ws.length;
    ws.forEach((word, j) => {
      words.push({
        word,
        startSec: line.startSec + j * wordDur,
        endSec: line.startSec + (j + 1) * wordDur,
        lineIndex: i,
        lineStart: line.startSec,
        lineEnd: line.endSec,
        lineText: line.text,
      });
    });
  }
  return words;
}

/**
 * Build ASS style block based on chosen style name and options.
 */
/**
 * Build ASS style block based on chosen style name and options.
 */
function hexToAss(hex, fallback = '&H00FFFFFF') {
  const clean = String(hex || '').trim().replace('#', '');
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return `&H00${clean.substring(4, 6)}${clean.substring(2, 4)}${clean.substring(0, 2)}`.toUpperCase();
  }
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    const r = clean[0] + clean[0];
    const g = clean[1] + clean[1];
    const b = clean[2] + clean[2];
    return `&H00${b}${g}${r}`.toUpperCase();
  }
  return fallback;
}

function buildASSStyle(style, color, size, position, videoWidth = 1920, videoHeight = 1080, font = null) {
  const assWhite = '&H00FFFFFF';
  const assColor = hexToAss(color, assWhite);
  const assBlack = '&H00000000';
  const assYellow = '&H0000FFFF';

  // Calculate proportional font size to match web preview visual scale
  // At videoHeight=1080 and slider default size=48, maps to 100px (exact 1:1 match with web preview)
  const fontScale = (videoHeight || 1080) / 518;
  const scaledSize = Math.max(32, Math.round((size || 48) * fontScale));

  // Dynamic outline and shadow scaled with font size for high contrast and readability
  const defaultOutline = Math.max(4, Math.round(scaledSize * 0.065));
  const defaultShadow = Math.max(2, Math.round(scaledSize * 0.038));

  // Calculate vertical margin from bottom: position.y is % from top (default 80 = 20% from bottom)
  // Subtitle alignment is bottom-centered (Alignment: 2), so adjust by half-line height for exact centering
  const bottomCenter = ((100 - (position?.y ?? 80)) / 100) * (videoHeight || 1080);
  const marginV = Math.max(10, Math.round(bottomCenter - (scaledSize * 0.325)));

  const styleMap = {
    none: null,
    simple: {
      Fontname: 'Poppins Bold', Fontsize: scaledSize, PrimaryColour: assColor, OutlineColour: assBlack,
      Outline: Math.round(defaultOutline * 0.7), Shadow: Math.round(defaultShadow * 0.7), Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    bold: {
      Fontname: 'Poppins Black', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: assColor,
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    'poppins-lower': {
      Fontname: 'Poppins ExtraBold', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: assColor,
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    'pop-lower': {
      Fontname: 'Poppins ExtraBold', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: assColor,
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    'bold-highlight': {
      Fontname: 'Poppins Black', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: assYellow,
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    'poppin-clean': {
      Fontname: 'Poppins Black', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: assColor,
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    poppin: {
      Fontname: 'Poppins Black', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: assYellow,
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    'box-highlight': {
      Fontname: 'Poppins ExtraBold', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: '&H004CDCFA',
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    badge: {
      Fontname: 'Poppins ExtraBold', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: '&H004CDCFA',
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    beast: {
      Fontname: 'Arial Black', Fontsize: Math.round(scaledSize * 1.05),
      PrimaryColour: assColor, SecondaryColour: assYellow,
      OutlineColour: assBlack, Outline: Math.round(defaultOutline * 1.15), Shadow: Math.round(defaultShadow * 1.2), Bold: 0, Italic: -1, Alignment: 2,
      MarginV: marginV,
    },
    mrbeast: {
      Fontname: 'Arial Black', Fontsize: Math.round(scaledSize * 1.05),
      PrimaryColour: assColor, SecondaryColour: assYellow,
      OutlineColour: assBlack, Outline: Math.round(defaultOutline * 1.15), Shadow: Math.round(defaultShadow * 1.2), Bold: 0, Italic: -1, Alignment: 2,
      MarginV: marginV,
    },
    hustle: {
      Fontname: 'Poppins ExtraBold', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: '&H005EC522',
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    'soft-fade': {
      Fontname: 'Poppins ExtraBold', Fontsize: scaledSize,
      PrimaryColour: '&H75FFFFFF', SecondaryColour: '&H00FFFFFF',
      OutlineColour: '&H75000000', Outline: Math.round(defaultOutline * 0.9), Shadow: 0, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    'soft-ai': {
      Fontname: 'Poppins ExtraBold', Fontsize: scaledSize,
      PrimaryColour: '&H75FFFFFF', SecondaryColour: '&H00FFFFFF',
      OutlineColour: '&H75000000', Outline: Math.round(defaultOutline * 0.9), Shadow: 0, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    'electric-cyan': {
      Fontname: 'Poppins ExtraBold', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: '&H00FFF500',
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    cyan: {
      Fontname: 'Poppins ExtraBold', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: '&H00FFF500',
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    pupcaps: {
      Fontname: 'Inter 24pt', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: assYellow,
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: -1, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    podcast: {
      Fontname: 'Inter 24pt', Fontsize: Math.round(scaledSize * 0.95),
      PrimaryColour: assColor, SecondaryColour: '&H0076E600',
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: -1, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    aarit: {
      Fontname: 'Poppins Black', Fontsize: scaledSize,
      PrimaryColour: assColor, SecondaryColour: '&H001673F9',
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    'simple-one-word': {
      Fontname: 'Poppins Black', Fontsize: Math.round(scaledSize * 1.2),
      PrimaryColour: assColor, SecondaryColour: assYellow,
      OutlineColour: assBlack, Outline: Math.round(defaultOutline * 1.15), Shadow: Math.round(defaultShadow * 1.15), Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    'gaming-stream': {
      Fontname: 'Arial Black', Fontsize: scaledSize,
      PrimaryColour: color ? assColor : '&H00FF00FF', SecondaryColour: '&H00FFFF00',
      OutlineColour: assBlack, Outline: defaultOutline, Shadow: defaultShadow, Bold: 0, Italic: 0, Alignment: 2,
      MarginV: marginV,
    },
    bar: {
      Fontsize: scaledSize, PrimaryColour: assWhite, BackColour: assColor,
      OutlineColour: assColor, BorderStyle: 4, Outline: 0, Shadow: 0,
      Bold: 0, Alignment: 2, MarginV: 0,
    },
    typewriter: {
      Fontsize: scaledSize, PrimaryColour: assColor, OutlineColour: assBlack,
      Outline: Math.round(defaultOutline * 0.6), Shadow: Math.round(defaultShadow * 0.5), Bold: 0, Alignment: 2,
      MarginV: marginV,
    },
    bounce: {
      Fontsize: scaledSize, PrimaryColour: assColor, OutlineColour: assBlack,
      Outline: Math.round(defaultOutline * 0.8), Shadow: Math.round(defaultShadow * 0.6), Bold: -1, Alignment: 2,
      MarginV: marginV,
    },
    underline: {
      Fontsize: scaledSize, PrimaryColour: assColor, OutlineColour: assBlack,
      Outline: Math.round(defaultOutline * 0.6), Shadow: Math.round(defaultShadow * 0.5), Underline: -1, Bold: 0, Alignment: 2,
      MarginV: marginV,
    },
    glow: {
      Fontsize: scaledSize, PrimaryColour: assColor, OutlineColour: assColor,
      Outline: Math.round(defaultOutline * 1.3), Shadow: 0, Bold: 0, Alignment: 2,
      MarginV: marginV,
    },
  };

  if (style === 'none') return null;
  const selectedStyle = { ...(styleMap[style] || styleMap.simple) };
  if (font && String(font).trim()) {
    const f = String(font).trim();
    if (f === 'Poppins') {
      selectedStyle.Fontname = (style === 'poppins-lower' || style === 'pop-lower' || style === 'box-highlight' || style === 'badge' || style === 'hustle' || style === 'soft-fade' || style === 'soft-ai' || style === 'electric-cyan' || style === 'cyan') ? 'Poppins ExtraBold' : 'Poppins Black';
    } else if (f === 'Inter') {
      selectedStyle.Fontname = 'Inter 24pt';
    } else {
      selectedStyle.Fontname = f;
    }
  }
  return selectedStyle;
}

function chunkWords(words, option = 'all') {
  if (!words || !words.length) return [];
  if (!option || option === 'all' || option === 'full') return [words];

  // 1 word per line (single-word pop / focus)
  if (option === '1' || option === 1) {
    return words.map(w => [w]);
  }

  // Smart natural splitting (4-6 words): splits at natural clause punctuation, balances 4-6 words, avoids orphans
  if (option === 'smart' || option === '4-6' || option === '3-4') {
    const n = words.length;
    if (n <= 6) return [words];

    const targetChunks = Math.max(2, Math.ceil(n / 6));
    const chunks = [];
    let start = 0;

    while (start < n) {
      const remainingTotal = n - start;
      const chunksLeft = targetChunks - chunks.length;

      if (chunksLeft <= 1 || remainingTotal <= 6) {
        chunks.push(words.slice(start));
        break;
      }

      const idealEnd = start + Math.min(6, Math.max(4, Math.round(remainingTotal / chunksLeft)));

      let bestSplit = idealEnd;
      const minSplit = start + 3;
      const maxSplit = Math.min(n - 3, start + 6);

      for (let i = maxSplit; i >= minSplit; i--) {
        const w = words[i - 1];
        const rawText = (typeof w === 'string') ? w : (w.word || '');
        if (/[,\;:—\.\?!]$/.test(rawText.trim())) {
          bestSplit = i;
          break;
        }
      }

      if (n - bestSplit < 3) bestSplit = n - 3;
      bestSplit = Math.min(start + 6, Math.max(start + 3, bestSplit));

      chunks.push(words.slice(start, bestSplit));
      start = bestSplit;
    }

    return chunks;
  }

  // Fixed word count: 2, 3, 4, 5, 6, etc.
  const chunkSize = parseInt(option, 10);
  if (!chunkSize || isNaN(chunkSize) || chunkSize <= 0) return [words];

  const chunks = [];
  for (let i = 0; i < words.length; i += chunkSize) {
    const slice = words.slice(i, i + chunkSize);
    // If the last chunk is an orphan (<= 1 word for 3-4, or <= 2 words for 5-6), merge it
    const minOrphan = chunkSize >= 5 ? 2 : 1;
    if (slice.length <= minOrphan && chunks.length > 0) {
      chunks[chunks.length - 1].push(...slice);
    } else {
      chunks.push(slice);
    }
  }
  return chunks;
}

/**
 * Generate full .ASS file content from timed words.
 * Honors each script line's exact timestamp range, showing words chunked per line!
 */
function generateASS(words, options = {}) {
  const {
    style = 'bold',
    color = '#FFFFFF',
    highlightColor = null,
    font = null,
    size = 48,
    position = { x: 50, y: 80 },
    videoWidth = 1920,
    videoHeight = 1080,
    wordsPerLine = 'all',
  } = options;

  if (style === 'none' || !words.length) return null;

  const s = buildASSStyle(style, color, size, position, videoWidth, videoHeight, font);
  if (!s) return null;

  const fontname = s.Fontname || 'Poppins';
  const marginV = s.MarginV ?? 216;
  const bold = s.Bold ?? -1;
  const italic = s.Italic ?? 0;
  const underline = s.Underline ?? 0;
  const outline = s.Outline ?? 4;
  const shadow = s.Shadow ?? 2.5;
  const borderStyle = s.BorderStyle ?? 1;
  const alignment = s.Alignment ?? 2;
  const primaryColour = s.PrimaryColour ?? '&H00FFFFFF';
  const secondaryColour = s.SecondaryColour ?? '&H0000FFFF';
  const outlineColour = s.OutlineColour ?? '&H00000000';
  const backColour = s.BackColour ?? '&H00000000';
  const fontsize = s.Fontsize ?? size;

  // Group words strictly by user script line (using lineIndex / lineStart)
  const scriptLines = [];
  for (const w of words) {
    const lIdx = (w.lineIndex !== undefined) ? w.lineIndex : 0;
    if (!scriptLines[lIdx]) {
      scriptLines[lIdx] = {
        startSec: w.lineStart !== undefined ? w.lineStart : w.startSec,
        endSec: w.lineEnd !== undefined ? w.lineEnd : w.endSec,
        text: w.lineText || '',
        words: []
      };
    }
    scriptLines[lIdx].words.push(w);
    scriptLines[lIdx].endSec = Math.max(scriptLines[lIdx].endSec, w.endSec);
  }

  const validLines = scriptLines.filter(Boolean);

  let dialogues = '';

  const STYLE_HIGHLIGHTS = {
    'electric-cyan': { color: '&H00FFF500', scale: 100 },
    'cyan': { color: '&H00FFF500', scale: 100 },
    'bold-highlight': { color: '&H0000FFFF', scale: 100 },
    'poppin': { color: '&H0000FFFF', scale: 100 },
    'beast': { color: '&H0000FFFF', scale: 108 },
    'mrbeast': { color: '&H0000FFFF', scale: 108 },
    'hustle': { color: '&H005EC522', scale: 104 },
    'pupcaps': { color: '&H0000FFFF', scale: 100 },
    'podcast': { color: '&H0076E600', scale: 100 },
    'aarit': { color: '&H00F97316', scale: 105 },
    'gaming-stream': { color: '&H00FF00FF', scale: 100 },
    'karaoke': { color: '&H0000FFFF', scale: 100 },
    'highlight': { color: '&H0000FFFF', scale: 100 },
  };

  const uppercaseStyles = [
    'bold', 'bold-highlight', 'poppin', 'poppin-clean',
    'beast', 'mrbeast', 'hustle', 'simple-one-word',
    'aarit', 'gaming-stream', 'tiktok', 'hormozi',
    'electric-cyan', 'cyan'
  ];

  if (style === 'simple-one-word') {
    for (const line of validLines) {
      for (const w of line.words) {
        dialogues += `Dialogue: 0,${toASSTime(w.startSec)},${toASSTime(w.endSec)},Default,,0,0,0,,${w.word.toUpperCase()}\n`;
      }
    }
  } else if (style === 'box-highlight' || style === 'badge') {
    // Dynamic Active-Word Yellow Box / Badge style matching user reference!
    for (const line of validLines) {
      const chunks = chunkWords(line.words, wordsPerLine);
      for (const chunk of chunks) {
        if (!chunk.length) continue;
        const chunkStart = chunk[0].startSec;
        const chunkEnd = chunk[chunk.length - 1].endSec;

        for (let i = 0; i < chunk.length; i++) {
          const wActive = chunk[i];
          const wStart = (i === 0) ? chunkStart : wActive.startSec;
          const wEnd = (i === chunk.length - 1) ? chunkEnd : wActive.endSec;
          if (wEnd <= wStart) continue;

          const textParts = chunk.map((w, j) => {
            if (j === i) {
              return `{\\rBoxWord}${w.word}{\\rDefault}`;
            }
            return w.word;
          });

          dialogues += `Dialogue: 0,${toASSTime(wStart)},${toASSTime(wEnd)},Default,,0,0,0,,${textParts.join(' ')}\n`;
        }
      }
    }
  } else if (style === 'soft-fade' || style === 'soft-ai') {
    // Soft Fade: Inactive words are soft/faded, active word pops 100% solid white
    for (const line of validLines) {
      const chunks = chunkWords(line.words, wordsPerLine);
      for (const chunk of chunks) {
        if (!chunk.length) continue;
        const chunkStart = chunk[0].startSec;
        const chunkEnd = chunk[chunk.length - 1].endSec;

        for (let i = 0; i < chunk.length; i++) {
          const wActive = chunk[i];
          const wStart = (i === 0) ? chunkStart : wActive.startSec;
          const wEnd = (i === chunk.length - 1) ? chunkEnd : wActive.endSec;
          if (wEnd <= wStart) continue;

          const textParts = chunk.map((w, j) => {
            if (j === i) {
              return `{\\c&H00FFFFFF&\\alpha&H00&}${w.word}{\\c&H75FFFFFF&\\alpha&H75&}`;
            }
            return w.word;
          });

          dialogues += `Dialogue: 0,${toASSTime(wStart)},${toASSTime(wEnd)},Default,,0,0,0,,${textParts.join(' ')}\n`;
        }
      }
    }
  } else if (style === 'bold' || style === 'poppin-clean' || style === 'poppins-lower' || style === 'pop-lower') {
    for (const line of validLines) {
      const chunks = chunkWords(line.words, wordsPerLine);
      for (const chunk of chunks) {
        if (!chunk.length) continue;
        const chunkStart = chunk[0].startSec;
        const chunkEnd = chunk[chunk.length - 1].endSec;
        const isLower = (style === 'poppins-lower' || style === 'pop-lower');
        const chunkText = chunk.map(w => isLower ? w.word : w.word.toUpperCase()).join(' ');
        dialogues += `Dialogue: 0,${toASSTime(chunkStart)},${toASSTime(chunkEnd)},Default,,0,0,0,,${chunkText}\n`;
      }
    }
  } else if (STYLE_HIGHLIGHTS[style]) {
    // Discrete active-word highlight matching modern Shorts/Reels Remotion themes!
    const activeCfg = STYLE_HIGHLIGHTS[style];
    const userHighlightAss = highlightColor ? hexToAss(highlightColor, null) : null;
    const activeColor = userHighlightAss || activeCfg.color;
    const isUppercase = uppercaseStyles.includes(style);
    const scale = activeCfg.scale || 100;
    const scaleTag = (scale !== 100) ? `\\fscx${scale}\\fscy${scale}` : '';
    const resetScaleTag = (scale !== 100) ? '\\fscx100\\fscy100' : '';

    for (const line of validLines) {
      const chunks = chunkWords(line.words, wordsPerLine);
      for (const chunk of chunks) {
        if (!chunk.length) continue;
        const chunkStart = chunk[0].startSec;
        const chunkEnd = chunk[chunk.length - 1].endSec;

        for (let i = 0; i < chunk.length; i++) {
          const wActive = chunk[i];
          const wStart = (i === 0) ? chunkStart : wActive.startSec;
          const wEnd = (i === chunk.length - 1) ? chunkEnd : wActive.endSec;
          if (wEnd <= wStart) continue;

          const textParts = chunk.map((w, j) => {
            const wordText = isUppercase ? w.word.toUpperCase() : w.word;
            if (j === i) {
              return `{\\c${activeColor}&${scaleTag}}${wordText}{\\c${primaryColour}&${resetScaleTag}}`;
            }
            return wordText;
          });

          dialogues += `Dialogue: 0,${toASSTime(wStart)},${toASSTime(wEnd)},Default,,0,0,0,,${textParts.join(' ')}\n`;
        }
      }
    }
  } else {
    // Plain styles fallback
    for (const line of validLines) {
      const chunks = chunkWords(line.words, wordsPerLine);
      for (const chunk of chunks) {
        if (!chunk.length) continue;
        const chunkStart = chunk[0].startSec;
        const chunkEnd = chunk[chunk.length - 1].endSec;
        const chunkText = chunk.map(w => uppercaseStyles.includes(style) ? w.word.toUpperCase() : w.word).join(' ');
        dialogues += `Dialogue: 0,${toASSTime(chunkStart)},${toASSTime(chunkEnd)},Default,,0,0,0,,${chunkText}\n`;
      }
    }
  }

  const userHighlightAss = highlightColor ? hexToAss(highlightColor, null) : null;
  const boxColor = userHighlightAss || '&H004CDCFA';
  const boxOutline = Math.max(2, Math.round(fontsize * 0.03));
  const boxStyleHeader = (style === 'box-highlight' || style === 'badge')
    ? `\nStyle: BoxWord,${fontname},${fontsize},&H00000000,&H00000000,${boxColor},&H00000000,${bold},${italic},0,0,100,100,0,0,3,${boxOutline},0,${alignment},10,10,${marginV},1`
    : '';

  const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: ${videoWidth}
PlayResY: ${videoHeight}
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${fontname},${fontsize},${primaryColour},${secondaryColour},${outlineColour},${backColour},${bold},${italic},${underline},0,100,100,0,0,${borderStyle},${outline},${shadow},${alignment},10,10,${marginV},1${boxStyleHeader}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${dialogues}`;

  return ass;
}

/**
 * Write ASS file to disk and return path.
 */
function writeASSFile(words, options, outputDir) {
  const content = generateASS(words, options);
  if (!content) return null;
  const filePath = path.join(outputDir, `captions_${Date.now()}.ass`);
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

module.exports = { parseCaptionText, spreadWords, chunkWords, generateASS, writeASSFile, toASSTime };
