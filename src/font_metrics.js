'use strict';

/**
 * font_metrics.js — Zero-dependency TTF/OTF SFNT metrics reader & ASS rounded-box vector helper.
 * Reads head, hhea, OS/2, cmap (fmt 4/12), and hmtx directly from bundled fonts/
 * so libass vector drawings (Box Highlight pill) align 1:1 with rendered glyphs.
 */

const fs = require('fs');
const path = require('path');

const FONTS_DIR = path.join(__dirname, '..', 'fonts');

const FONT_FILE_MAP = {
  'poppins extrabold': 'Poppins-ExtraBold.ttf',
  'poppins black': 'Poppins-Black.ttf',
  'poppins bold': 'Poppins-Bold.ttf',
  'poppins semibold': 'Poppins-SemiBold.ttf',
  'poppins medium': 'Poppins-Medium.ttf',
  'poppins': 'Poppins-Regular.ttf',
  'inter 24pt': 'Inter_24pt-Bold.ttf',
  'inter': 'Inter_24pt-Bold.ttf',
  'montserrat': 'Montserrat.ttf',
  'outfit': 'Outfit.ttf',
  'rajdhani': 'rajdhani.bold.ttf',
  'oswald': 'Oswald-Bold.ttf',
  'bebas neue': 'BebasNeue-Regular.otf',
};

const _metricsCache = new Map();

function resolveFontPath(fontname) {
  const key = String(fontname || 'Poppins ExtraBold').trim().toLowerCase();
  const mapped = FONT_FILE_MAP[key];
  if (mapped) {
    const p = path.join(FONTS_DIR, mapped);
    if (fs.existsSync(p)) return p;
  }

  // Try matching any bundled font file in fonts/ by normalized name
  try {
    if (fs.existsSync(FONTS_DIR)) {
      const normalized = key.replace(/[^a-z0-9]/g, '');
      for (const file of fs.readdirSync(FONTS_DIR)) {
        if (!/\.(ttf|otf)$/i.test(file)) continue;
        const baseNorm = file.replace(/\.(ttf|otf)$/i, '').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (baseNorm === normalized || baseNorm.startsWith(normalized)) {
          return path.join(FONTS_DIR, file);
        }
      }
    }
  } catch {}

  // Default fallback to bundled Poppins-ExtraBold
  const fallback = path.join(FONTS_DIR, 'Poppins-ExtraBold.ttf');
  return fs.existsSync(fallback) ? fallback : null;
}

function parseSfntMetrics(fontPath) {
  const buf = fs.readFileSync(fontPath);
  const numTables = buf.readUInt16BE(4);
  const tables = {};
  for (let i = 0; i < numTables; i++) {
    const off = 12 + i * 16;
    if (off + 16 > buf.length) break;
    const tag = buf.toString('ascii', off, off + 4);
    tables[tag] = { offset: buf.readUInt32BE(off + 8), length: buf.readUInt32BE(off + 12) };
  }

  const headOff = tables.head?.offset ?? 0;
  const unitsPerEm = headOff ? buf.readUInt16BE(headOff + 18) : 1000;

  const hheaOff = tables.hhea?.offset ?? 0;
  const ascender = hheaOff ? buf.readInt16BE(hheaOff + 4) : Math.round(unitsPerEm * 0.9);
  const descender = hheaOff ? buf.readInt16BE(hheaOff + 6) : -Math.round(unitsPerEm * 0.25);
  const numHMetrics = hheaOff ? buf.readUInt16BE(hheaOff + 34) : 0;

  let capHeight = Math.round(unitsPerEm * 0.7);
  let xHeight = Math.round(unitsPerEm * 0.52);
  let winAsc = 0;
  let winDesc = 0;
  if (tables['OS/2']) {
    const os2Off = tables['OS/2'].offset;
    const ver = buf.readUInt16BE(os2Off);
    if (os2Off + 78 <= buf.length) {
      winAsc = buf.readUInt16BE(os2Off + 74);
      winDesc = buf.readUInt16BE(os2Off + 76);
    }
    if (ver >= 2 && os2Off + 90 <= buf.length) {
      const xh = buf.readInt16BE(os2Off + 86);
      const ch = buf.readInt16BE(os2Off + 88);
      if (xh > 0) xHeight = xh;
      if (ch > 0) capHeight = ch;
    }
  }

  let fmt4Off = null;
  let fmt12Off = null;
  if (tables.cmap) {
    const cmapOff = tables.cmap.offset;
    const numSubtables = buf.readUInt16BE(cmapOff + 2);
    for (let i = 0; i < numSubtables; i++) {
      const subOff = cmapOff + 4 + i * 8;
      if (subOff + 8 > buf.length) break;
      const platformID = buf.readUInt16BE(subOff);
      const offset = cmapOff + buf.readUInt32BE(subOff + 4);
      if (offset + 2 > buf.length) continue;
      const fmt = buf.readUInt16BE(offset);
      if (fmt === 12 && (platformID === 3 || platformID === 0)) fmt12Off = offset;
      if (fmt === 4 && (platformID === 3 || platformID === 0) && !fmt4Off) fmt4Off = offset;
    }
  }

  function getGlyphId(cp) {
    if (fmt12Off) {
      const nGroups = buf.readUInt32BE(fmt12Off + 12);
      let lo = 0, hi = nGroups - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const gOff = fmt12Off + 16 + mid * 12;
        const start = buf.readUInt32BE(gOff);
        const end = buf.readUInt32BE(gOff + 4);
        if (cp < start) hi = mid - 1;
        else if (cp > end) lo = mid + 1;
        else return buf.readUInt32BE(gOff + 8) + (cp - start);
      }
    }
    if (fmt4Off) {
      const segCount = buf.readUInt16BE(fmt4Off + 6) / 2;
      const endCodes = fmt4Off + 14;
      const startCodes = endCodes + segCount * 2 + 2;
      const idDeltas = startCodes + segCount * 2;
      const idRangeOffsets = idDeltas + segCount * 2;
      for (let i = 0; i < segCount; i++) {
        const end = buf.readUInt16BE(endCodes + i * 2);
        if (cp > end) continue;
        const start = buf.readUInt16BE(startCodes + i * 2);
        if (cp < start) return 0;
        const idDelta = buf.readInt16BE(idDeltas + i * 2);
        const idRangeOff = buf.readUInt16BE(idRangeOffsets + i * 2);
        if (idRangeOff === 0) return (cp + idDelta) & 0xFFFF;
        const gidPos = idRangeOffsets + i * 2 + idRangeOff + (cp - start) * 2;
        if (gidPos + 2 > buf.length) return 0;
        const gid = buf.readUInt16BE(gidPos);
        return gid === 0 ? 0 : (gid + idDelta) & 0xFFFF;
      }
    }
    return 0;
  }

  const hmtxOff = tables.hmtx?.offset ?? 0;
  function getAdvance(gid) {
    if (!hmtxOff || numHMetrics === 0) return Math.round(unitsPerEm * 0.55);
    const idx = Math.min(gid, numHMetrics - 1);
    return buf.readUInt16BE(hmtxOff + idx * 4);
  }

  // libass (DirectWrite/GDI) scales Fontsize by OS/2 usWinAscent + usWinDescent when present
  const winSpan = winAsc + winDesc;
  const span = winSpan > 0 ? winSpan : Math.max(1, ascender - descender);
  const descenderSpan = winDesc > 0 ? winDesc : Math.abs(descender);
  return {
    unitsPerEm,
    ascender,
    descender,
    winAsc,
    winDesc,
    span,
    descenderSpan,
    capHeight,
    xHeight,
    measureTextUnits(str) {
      let total = 0;
      for (const ch of String(str || '')) {
        total += getAdvance(getGlyphId(ch.codePointAt(0)));
      }
      return total;
    }
  };
}

function getFontMetrics(fontname) {
  const fontPath = resolveFontPath(fontname);
  const cacheKey = fontPath || '__default__';
  if (_metricsCache.has(cacheKey)) return _metricsCache.get(cacheKey);

  let metrics;
  if (fontPath) {
    try {
      metrics = parseSfntMetrics(fontPath);
    } catch {}
  }

  if (!metrics) {
    metrics = {
      unitsPerEm: 1000,
      ascender: 1050,
      descender: -350,
      span: 1762,
      descenderSpan: 627,
      capHeight: 709,
      xHeight: 561,
      measureTextUnits(str) {
        return String(str || '').length * 560;
      }
    };
  }

  _metricsCache.set(cacheKey, metrics);
  return metrics;
}

/**
 * Generate an ASS vector drawing (\p1) rounded rectangle of width w, height h, corner radius r.
 */
function roundedRectPath(w, h, r) {
  const safeW = Math.max(4, Math.round(w));
  const safeH = Math.max(4, Math.round(h));
  const rad = Math.min(Math.max(0, r), safeW / 2, safeH / 2);
  if (rad <= 0) {
    return `m 0 0 l ${safeW} 0 l ${safeW} ${safeH} l 0 ${safeH}`;
  }
  const k = rad * 0.55228475;
  const rnd = (n) => Math.round(n);
  return [
    `m ${rnd(rad)} 0`,
    `l ${rnd(safeW - rad)} 0`,
    `b ${rnd(safeW - rad + k)} 0 ${rnd(safeW)} ${rnd(rad - k)} ${rnd(safeW)} ${rnd(rad)}`,
    `l ${rnd(safeW)} ${rnd(safeH - rad)}`,
    `b ${rnd(safeW)} ${rnd(safeH - rad + k)} ${rnd(safeW - rad + k)} ${rnd(safeH)} ${rnd(safeW - rad)} ${rnd(safeH)}`,
    `l ${rnd(rad)} ${rnd(safeH)}`,
    `b ${rnd(rad - k)} ${rnd(safeH)} 0 ${rnd(safeH - rad + k)} 0 ${rnd(safeH - rad)}`,
    `l 0 ${rnd(rad)}`,
    `b 0 ${rnd(rad - k)} ${rnd(rad - k)} 0 ${rnd(rad)} 0`
  ].join(' ');
}

module.exports = { getFontMetrics, roundedRectPath, resolveFontPath };
