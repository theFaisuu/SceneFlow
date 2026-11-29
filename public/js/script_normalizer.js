/**
 * script_normalizer.js — Script alignment for closely related spoken languages
 *
 * Smaller Whisper models (especially tiny/base) frequently transcribe spoken
 * Hindi in Perso-Arabic (Urdu) script even when `language="hi"` is forced,
 * or occasionally emit Devanagari when `language="ur"` is requested.
 *
 * This module keeps timestamps 1:1 while aligning the output script to match
 * the selected/detected language (`hi` -> Devanagari, `ur` -> Perso-Arabic).
 */

const PERSO_ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const DEVANAGARI_RE = /[\u0900-\u097F]/;
const EDGE_PUNCT_RE = /^([\s"'“”‘’(\[{]*)([\s\S]*?)([\s.,!?;:۔،؟।"'”’)\]}]*)$/;

// Exact Urdu-script / Whisper-phonetic word -> Devanagari Hindi dictionary
const URDU_TO_HI_LEXICON = {
  'ہر': 'हर', 'سبہ': 'सुबह', 'صبح': 'सुबह', 'ایک': 'एक', 'نئی': 'नई', 'نی': 'नई',
  'نیا': 'नया', 'نئے': 'नए', 'نے': 'ने', 'امید': 'उम्मीद', 'لیکر': 'लेकर', 'لے': 'ले',
  'کر': 'कर', 'آتی': 'आती', 'آتا': 'आता', 'آتے': 'आते', 'آنا': 'आना', 'آ': 'आ',
  'ہے': 'है', 'ہیں': 'हैं', 'ہو': 'हो', 'ہوں': 'हूँ', 'تھا': 'था', 'تھی': 'थी', 'تھے': 'थे',
  'سورز': 'सूरज', 'سورج': 'सूरज', 'سورس': 'सूरज', 'کی': 'की', 'کے': 'के', 'کا': 'का',
  'کو': 'को', 'سے': 'से', 'میں': 'में', 'پر': 'पर', 'تک': 'तक', 'پہلی': 'पहली',
  'پہلا': 'पहला', 'پہلے': 'पहले', 'قرن': 'किरण', 'کرن': 'किरण', 'جب': 'जब', 'تب': 'तब',
  'اب': 'अब', 'کب': 'कब', 'سب': 'सब', 'اسمان': 'आसमान', 'آسمان': 'आसमान', 'اثمان': 'आसमान',
  'روشان': 'रोशन', 'روشن': 'रोशन', 'روشنی': 'रोशनी', 'کرتی': 'करती', 'کرتا': 'करता',
  'کرتے': 'करते', 'کرنا': 'करना', 'کرنے': 'करने', 'تو': 'तो', 'ایسا': 'ऐसा', 'ایسی': 'ऐसी',
  'ایسے': 'ऐसे', 'لگتا': 'लगता', 'لگتی': 'लगती', 'لگتے': 'लगते', 'جسے': 'जैसे',
  'جیسے': 'जैसे', 'جیسا': 'जैसा', 'جیسی': 'जैसी', 'ہم': 'हम', 'ہمیں': 'हमें',
  'ہمارا': 'हमारा', 'ہماری': 'हमारी', 'ہمارے': 'हमारे', 'تم': 'तुम', 'تمہیں': 'तुम्हें',
  'آپ': 'आप', 'موکہ': 'मौका', 'موقع': 'मौका', 'رہی': 'रही', 'رہا': 'रहा', 'رہے': 'रहे',
  'رہنا': 'रहना', 'رہتا': 'रहता', 'رہتی': 'रहती', 'رہتے': 'रहते', 'زندگی': 'ज़िंदगी',
  'کئی': 'कई', 'بار': 'बार', 'مشکل': 'मुश्किल', 'مشکلی': 'मुश्किलें', 'مشکلیں': 'मुश्किलें',
  'مشکلات': 'मुश्किलें', 'راستہ': 'रास्ता', 'راستے': 'रास्ते', 'بند': 'बंद', 'ہوتے': 'होते',
  'ہوتا': 'होता', 'ہوتی': 'होती', 'ہونا': 'होना', 'ہونے': 'होने', 'دکھائی': 'दिखाई',
  'دیتے': 'देते', 'دیتا': 'देता', 'دیتی': 'देती', 'دی': 'दी', 'دے': 'दे', 'دینا': 'देना',
  'اور': 'और', 'خود': 'खुद', 'بھروسا': 'भरोसा', 'بھروسہ': 'भरोसा', 'کھونے': 'खोने',
  'کھو': 'खो', 'لیکن': 'लेकिन', 'کبھی': 'कभी', 'ہار': 'हार', 'جیت': 'जीत', 'نہیں': 'नहीं',
  'نہ': 'न', 'مانی': 'माननी', 'ماننی': 'माननी', 'ماننا': 'मानना', 'چاہیے': 'चाहिए',
  'چاہی': 'चाहिए', 'ضرور': 'ज़रूर', 'ضروری': 'ज़रूरी', 'کیون': 'क्यों', 'کیوں': 'क्यों',
  'کیونکہ': 'क्योंकि', 'اندھیرا': 'अंधेरा', 'اندھیری': 'अंधेरी', 'رات': 'रात', 'دن': 'दिन',
  'شام': 'शाम', 'بعد': 'बाद', 'خوب': 'खूब', 'سورت': 'सूरत', 'خوبصورت': 'खूबसूरत',
  'یہ': 'यह', 'وہ': 'वह', 'اس': 'इस', 'اسے': 'इसे', 'اسکا': 'इसका', 'اسکی': 'उसकी',
  'ان': 'इन', 'انہیں': 'इन्हें', 'جس': 'जिस', 'کچھ': 'कुछ', 'کوئی': 'कोई', 'کون': 'कौन',
  'کیا': 'क्या', 'کیے': 'किए', 'کیسے': 'कैसे', 'کیسا': 'कैसा', 'کیسی': 'कैसी',
  'جہاں': 'जहाँ', 'وہاں': 'वहाँ', 'یہاں': 'यहाँ', 'کہاں': 'कहाँ', 'اگر': 'अगर', 'مگر': 'मगर',
  'یا': 'या', 'بھی': 'भी', 'ہی': 'ही', 'مت': 'मत', 'ہاں': 'हाँ', 'جی': 'जी',
  'بہت': 'बहुत', 'زیادہ': 'ज़्यादा', 'کم': 'कम', 'صرف': 'सिर्फ़', 'دو': 'दो', 'تین': 'तीन',
  'چار': 'चार', 'پانچ': 'पाँच', 'اپنا': 'अपना', 'اپنی': 'अपनी', 'اپنے': 'अपने',
  'وقت': 'वक़्त', 'دنیا': 'दुनिया', 'زمین': 'ज़मीन', 'دل': 'दिल', 'من': 'मन',
  'لوگ': 'लोग', 'انسان': 'इंसान', 'آدمی': 'आदमी', 'عورت': 'औरत', 'گھر': 'घर',
  'کام': 'काम', 'نام': 'नाम', 'بات': 'बात', 'باتیں': 'बातें', 'محنت': 'मेहनत',
  'ہمت': 'हिम्मत', 'یقین': 'यकीन', 'کامیابی': 'कामयाबी', 'خوشی': 'खुशी', 'غم': 'ग़म',
  'پیار': 'प्यार', 'محبت': 'मोहब्बत', 'شکریہ': 'शुक्रिया', 'سلام': 'सलाम', 'نمستے': 'नमस्ते',
  'ساتھ': 'साथ', 'پاس': 'पास', 'دور': 'दूर', 'آگے': 'आगे', 'پیچھے': 'पीछे', 'اوپر': 'ऊपर',
  'نیچے': 'नीचे', 'اندر': 'अंदर', 'باہر': 'बाहर', 'اچھا': 'अच्छा', 'اچھی': 'अच्छी',
  'اچھے': 'अच्छे', 'برا': 'बुरा', 'بری': 'बुरी', 'برے': 'बुरे', 'بڑا': 'बड़ा', 'بڑی': 'बड़ी',
  'بڑے': 'बड़े', 'چھوٹا': 'छोटा', 'چھوٹی': 'छोटी', 'چھوٹے': 'छोटे', 'صحیح': 'सही',
  'غلط': 'ग़लत', 'سچ': 'सच', 'جھوٹ': 'झूठ', 'ملتا': 'मिलता', 'ملتی': 'मिलती',
  'ملتے': 'मिलते', 'ملنا': 'मिलना', 'چلتا': 'चलता', 'چلتی': 'चलती', 'چلتے': 'चलते',
  'بولتا': 'बोलता', 'بولتی': 'बोलती', 'بولنا': 'बोलना', 'سوچ': 'सोच', 'سوچنا': 'सोचना',
  'سمجھ': 'समझ', 'سمجھنا': 'समझना', 'لینا': 'लेना', 'لیتا': 'लेता', 'لیتی': 'लेती',
  'جاتا': 'जाता', 'جاتی': 'जाती', 'جاتے': 'जाते', 'جانا': 'जाना', 'گیا': 'गया',
  'گئی': 'गई', 'گئے': 'गए', 'بن': 'बन', 'بنا': 'बना', 'بنی': 'बनी', 'بنے': 'बने',
  'پانی': 'पानी', 'ہوا': 'हवा', 'آگ': 'आग', 'رنگ': 'रंग', 'کھانا': 'खाना',
  'سپنو': 'सपनों', 'سپنوں': 'सपनों', 'سپنے': 'सपने', 'سپنا': 'सपना',
  'وشواس': 'विश्वास', 'وشواز': 'विश्वास', 'وشواش': 'विश्वास',
  'رکھو': 'रखो', 'کرو': 'करो', 'رہو': 'रहो', 'کوشش': 'कोशिश', 'کوششی': 'कोशिशें', 'کوششیں': 'कोशिशें',
  'سفلتا': 'सफलता', 'سفل': 'सफल', 'وجہ': 'वजह', 'وجا': 'वजह', 'آخری': 'आखिरी', 'آخر': 'आखिर', 'آخرکار': 'आखिरकार',
  'سیکھنے': 'सीखने', 'سیکھنا': 'सीखना', 'بنتی': 'बनती', 'بنتا': 'बनता', 'بنتے': 'बनते',
  'بس': 'बस', 'مشکلے': 'मुश्किलें', 'اندھری': 'अंधेरी', 'لکتے': 'लगते', 'مہند': 'मेहनत', 'محند': 'मेहनत',
};

// Context-sensitive multi-word merges / corrections for Whisper Hindustani splits
const URDU_BIGRAM_TO_HI = new Map([
  ['کیون|کی', { word: 'क्योंकि', merge: true }],
  ['کیوں|کی', { word: 'क्योंकि', merge: true }],
  ['کیون|کہ', { word: 'क्योंकि', merge: true }],
  ['پر|کرتی', { word: 'प्रकृति', merge: true }],
  ['خوب|سورت', { word: 'खूबसूरत', merge: true }],
  ['خوب|صورت', { word: 'खूबसूरत', merge: true }],
  ['اس|لئے', { word: 'इसलिए', merge: true }],
  ['اس|لیے', { word: 'इसलिए', merge: true }],
  ['چاہی|ہے', { word: 'चाहिए', merge: true }],
  ['آخر|کار', { word: 'आखिरकार', merge: true }],
  ['دی|رہی', { first: 'दे' }],
  ['دی|رہا', { first: 'दे' }],
  ['دی|رہے', { first: 'दे' }],
]);

// Build reverse dictionary for Devanagari -> Urdu normalization
const HI_TO_URDU_LEXICON = {};
for (const [ur, hi] of Object.entries(URDU_TO_HI_LEXICON)) {
  if (!HI_TO_URDU_LEXICON[hi] && ur !== 'سبہ' && ur !== 'سورز' && ur !== 'سورس' &&
      ur !== 'قرن' && ur !== 'اسمان' && ur !== 'اثمان' && ur !== 'روشان' &&
      ur !== 'موکہ' && ur !== 'چاہی' && ur !== 'کیون' && ur !== 'سورت' && ur !== 'نی') {
    HI_TO_URDU_LEXICON[hi] = ur;
  }
}
Object.assign(HI_TO_URDU_LEXICON, {
  'सुबह': 'صبح', 'सूरज': 'سورج', 'किरण': 'کرن', 'आसमान': 'آسمان', 'रोशन': 'روشن',
  'प्रकृति': 'قدرت', 'मौका': 'موقع', 'क्योंकि': 'کیونکہ', 'चाहिए': 'چاہیے', 'खूबसूरत': 'خوبصورت',
  'ज़िंदगी': 'زندگی', 'मुश्किलें': 'مشکلیں', 'इसलिए': 'اس لیے', 'लेकर': 'لے کر', 'मैं': 'میں', 'में': 'میں',
});

const UR_ASPIRATES = {
  'بھ': 'भ', 'پھ': 'फ', 'تھ': 'थ', 'ٹھ': 'ठ', 'جھ': 'झ', 'چھ': 'छ',
  'دھ': 'ध', 'ڈھ': 'ढ', 'ڑھ': 'ढ़', 'کھ': 'ख', 'گھ': 'घ',
};

const UR_CONSONANTS = {
  'ب': 'ब', 'پ': 'प', 'ت': 'त', 'ٹ': 'ट', 'ث': 'स', 'ج': 'ज', 'چ': 'च',
  'ح': 'ह', 'خ': 'ख़', 'د': 'द', 'ڈ': 'ड', 'ذ': 'ज़', 'ر': 'र', 'ڑ': 'ड़',
  'ز': 'ज़', 'ژ': 'ज़', 'س': 'स', 'ش': 'श', 'ص': 'स', 'ض': 'ज़', 'ط': 'त',
  'ظ': 'ज़', 'ع': 'अ', 'غ': 'ग़', 'ف': 'फ़', 'ق': 'क़', 'ک': 'क', 'گ': 'ग',
  'ل': 'ल', 'م': 'म', 'ن': 'न', 'ں': 'ं', 'ھ': 'ह', 'ہ': 'ह', 'ۃ': 'ह',
};

const HI_TO_UR_CHARS = {
  'अ': 'ا', 'आ': 'آ', 'इ': 'اِ', 'ई': 'ای', 'उ': 'اُ', 'ऊ': 'او', 'ए': 'اے', 'ऐ': 'اے', 'ओ': 'او', 'औ': 'او',
  'क': 'ک', 'ख': 'کھ', 'ग': 'گ', 'घ': 'گھ', 'च': 'چ', 'छ': 'چھ', 'ज': 'ج', 'झ': 'جھ',
  'ट': 'ٹ', 'ठ': 'ٹھ', 'ड': 'ڈ', 'ढ': 'ڈھ', 'ण': 'ن', 'त': 'ت', 'थ': 'تھ', 'द': 'د', 'ध': 'دھ', 'न': 'ن',
  'प': 'پ', 'फ': 'پھ', 'ब': 'ب', 'भ': 'بھ', 'म': 'م', 'य': 'ی', 'र': 'ر', 'ल': 'ل', 'व': 'و',
  'श': 'ش', 'ष': 'ش', 'स': 'س', 'ह': 'ہ', 'ड़': 'ڑ', 'ढ़': 'ڑھ', 'क़': 'ق', 'ख़': 'خ', 'ग़': 'غ', 'ज़': 'ز', 'फ़': 'ف',
  'ा': 'ا', 'ि': 'ِ', 'ी': 'ی', 'ु': 'ُ', 'ू': 'و', 'े': 'ے', 'ै': 'ے', 'ो': 'و', 'ौ': 'و',
  'ं': 'ں', 'ँ': 'ں', '्': '', '़': '', '।': '۔',
};

const HI_VOWELS_ONLY = new Set(['ा', 'ि', 'ी', 'ु', 'ू', 'े', 'ै', 'ो', 'ौ', 'ं', 'ँ', '्', '़', 'ृ']);

function normalizePunctuationForLang(punct, lang) {
  if (!punct) return punct;
  if (lang === 'hi') {
    return punct.replace(/۔/g, '।').replace(/،/g, ',').replace(/؟/g, '?').replace(/؛/g, ';');
  }
  if (lang === 'ur') {
    return punct.replace(/।/g, '۔').replace(/\?/g, '؟');
  }
  return punct;
}

function normalizeUrduDigitsAndMarks(word) {
  // Strip Arabic short diacritics / tatweel; map Eastern Arabic digits if any
  return word
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/یٰ/g, 'ا')
    .replace(/آ/g, 'آ')
    .replace(/أ|إ|ٱ/g, 'ا')
    .replace(/ك/g, 'ک')
    .replace(/ي/g, 'ی');
}

function phoneticUrduWordToDevanagari(rawWord) {
  const w = normalizeUrduDigitsAndMarks(rawWord);
  if (!w) return '';
  if (URDU_TO_HI_LEXICON[w]) return URDU_TO_HI_LEXICON[w];

  let out = '';
  let i = 0;
  const n = w.length;

  while (i < n) {
    const ch = w[i];
    const next = i + 1 < n ? w[i + 1] : '';
    const pair = ch + next;

    // Initial vowels
    if (i === 0) {
      if (ch === 'آ') { out += 'आ'; i++; continue; }
      if (ch === 'ا') {
        if (next === 'و') { out += 'ओ'; i += 2; continue; }
        if (next === 'ی' || next === 'ے') { out += 'ई'; i += 2; continue; }
        out += 'अ';
        i++;
        continue;
      }
      if (ch === 'ع') { out += 'अ'; i++; continue; }
    }

    // Aspirated consonants (بھ etc.)
    if (UR_ASPIRATES[pair]) {
      out += UR_ASPIRATES[pair];
      i += 2;
      continue;
    }

    if (UR_CONSONANTS[ch]) {
      // Final ہ without preceding consonant acts like 'ा' / 'ह'
      if ((ch === 'ہ' || ch === 'ۃ') && i === n - 1 && out.length > 0) {
        out += 'ा';
      } else {
        out += UR_CONSONANTS[ch];
      }
      i++;
      continue;
    }

    if (ch === 'آ' || ch === 'ا') {
      out += 'ा';
      i++;
      continue;
    }

    if (ch === 'و') {
      out += (i === 0 || next === 'ا' || next === 'آ') ? 'व' : 'ो';
      i++;
      continue;
    }

    if (ch === 'ے') {
      out += i === 0 ? 'ए' : 'े';
      i++;
      continue;
    }

    if (ch === 'ی') {
      if (i === 0) {
        out += 'य';
      } else if (i === n - 1) {
        out += 'ी';
      } else {
        out += 'ी';
      }
      i++;
      continue;
    }

    if (ch === 'ئ' || ch === 'ؤ' || ch === 'ء') {
      out += ch === 'ؤ' ? 'ओ' : 'इ';
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

function phoneticDevanagariWordToUrdu(rawWord) {
  if (!rawWord) return '';
  if (HI_TO_URDU_LEXICON[rawWord]) return HI_TO_URDU_LEXICON[rawWord];

  // Handle precomposed nukta pairs first
  let s = rawWord
    .replace(/क़/g, 'ق')
    .replace(/ख़/g, 'خ')
    .replace(/ग़/g, 'غ')
    .replace(/ज़/g, 'ز')
    .replace(/फ़/g, 'ف')
    .replace(/ड़/g, 'ڑ')
    .replace(/ढ़/g, 'ڑھ');

  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (HI_VOWELS_ONLY.has(ch)) {
      if (ch === 'ी' || ch === 'े' || ch === 'ै' || ch === 'ो' || ch === 'ौ' || ch === 'ा' || ch === 'ू' || ch === 'ं' || ch === 'ँ') {
        out += HI_TO_UR_CHARS[ch] || '';
      }
      continue;
    }
    out += HI_TO_UR_CHARS[ch] !== undefined ? HI_TO_UR_CHARS[ch] : ch;
  }
  return out;
}

/**
 * Convert a single word string cleanly while preserving leading/trailing whitespace & punctuation.
 */
export function normalizeTextForLanguage(text, language) {
  if (!text || typeof text !== 'string') return text;
  if (language !== 'hi' && language !== 'ur') return text;

  const needsHi = language === 'hi' && PERSO_ARABIC_RE.test(text);
  const needsUr = language === 'ur' && DEVANAGARI_RE.test(text);
  if (!needsHi && !needsUr) return text;

  // Tokenize whitespace runs and non-whitespace tokens to preserve spacing identically
  const tokens = text.split(/(\s+)/);
  const outTokens = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || /^\s+$/.test(tok)) {
      outTokens.push(tok);
      continue;
    }

    const m = tok.match(EDGE_PUNCT_RE);
    const lead = m ? m[1] : '';
    const core = m ? m[2] : tok;
    const trail = m ? normalizePunctuationForLang(m[3], language) : '';

    if (needsHi && PERSO_ARABIC_RE.test(core)) {
      // Check next non-whitespace token for known Urdu bigram splits
      let nextWordIdx = -1;
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j] && !/^\s+$/.test(tokens[j])) {
          nextWordIdx = j;
          break;
        }
      }
      if (nextWordIdx !== -1) {
        const nm = tokens[nextWordIdx].match(EDGE_PUNCT_RE);
        const nCore = nm ? normalizeUrduDigitsAndMarks(nm[2]) : '';
        const bigramRule = URDU_BIGRAM_TO_HI.get(`${normalizeUrduDigitsAndMarks(core)}|${nCore}`);
        if (bigramRule) {
          if (bigramRule.merge) {
            const nTrail = nm ? normalizePunctuationForLang(nm[3], language) : '';
            outTokens.push(`${lead}${bigramRule.word}${nTrail || trail}`);
            i = nextWordIdx; // consume space + second word
            continue;
          }
          if (bigramRule.first) {
            outTokens.push(`${lead}${bigramRule.first}${trail}`);
            continue;
          }
        }
      }
      outTokens.push(`${lead}${phoneticUrduWordToDevanagari(core)}${trail}`);
    } else if (needsUr && DEVANAGARI_RE.test(core)) {
      outTokens.push(`${lead}${phoneticDevanagariWordToUrdu(core)}${trail}`);
    } else {
      outTokens.push(`${lead}${core}${trail}`);
    }
  }

  return outTokens.join('');
}

/**
 * Normalize an array of timed word objects (`{ word, start, end, probability }`) 1:1
 * (merging multi-word Hindustani splits seamlessly while keeping valid timestamps).
 */
export function normalizeWordsForLanguage(words, language) {
  if (!Array.isArray(words) || (language !== 'hi' && language !== 'ur')) return words;

  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w || typeof w.word !== 'string') {
      out.push(w);
      continue;
    }

    const m = w.word.match(EDGE_PUNCT_RE);
    const lead = m ? m[1] : '';
    const core = m ? m[2] : w.word;
    const trail = m ? normalizePunctuationForLang(m[3], language) : '';

    if (language === 'hi' && PERSO_ARABIC_RE.test(core) && i + 1 < words.length && words[i + 1]?.word) {
      const nw = words[i + 1];
      const nm = nw.word.match(EDGE_PUNCT_RE);
      const nCore = nm ? normalizeUrduDigitsAndMarks(nm[2]) : '';
      const bigramRule = URDU_BIGRAM_TO_HI.get(`${normalizeUrduDigitsAndMarks(core)}|${nCore}`);
      if (bigramRule) {
        if (bigramRule.merge) {
          const nTrail = nm ? normalizePunctuationForLang(nm[3], language) : '';
          out.push({
            ...w,
            word: `${lead}${bigramRule.word}${nTrail || trail}`,
            end: nw.end !== undefined ? nw.end : w.end,
          });
          i++; // skip absorbed word
          continue;
        }
        if (bigramRule.first) {
          out.push({
            ...w,
            word: `${lead}${bigramRule.first}${trail}`,
          });
          continue;
        }
      }
    }

    out.push({
      ...w,
      word: normalizeTextForLanguage(w.word, language),
    });
  }
  return out;
}

/**
 * Normalize a Whisper progress/done payload (`start`, `segment`, `done`) for the active language.
 */
export function normalizeTranscriptionPayload(payload, targetLanguage) {
  if (!payload || typeof payload !== 'object') return payload;
  const lang = (targetLanguage && targetLanguage !== 'auto') ? targetLanguage : payload.language;
  if (lang !== 'hi' && lang !== 'ur') return payload;

  const cloned = { ...payload };
  if (Array.isArray(cloned.words)) {
    cloned.words = normalizeWordsForLanguage(cloned.words, lang);
  }
  if (cloned.segment && typeof cloned.segment === 'object') {
    const segWords = Array.isArray(cloned.segment.words)
      ? normalizeWordsForLanguage(cloned.segment.words, lang)
      : cloned.segment.words;
    cloned.segment = {
      ...cloned.segment,
      words: segWords,
      text: normalizeTextForLanguage(cloned.segment.text, lang),
    };
  }
  if (Array.isArray(cloned.segments)) {
    cloned.segments = cloned.segments.map((seg) => ({
      ...seg,
      words: Array.isArray(seg.words) ? normalizeWordsForLanguage(seg.words, lang) : seg.words,
      text: normalizeTextForLanguage(seg.text, lang),
    }));
  }
  if (typeof cloned.text === 'string') {
    cloned.text = normalizeTextForLanguage(cloned.text, lang);
  }
  return cloned;
}
