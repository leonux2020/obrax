// Hands-free voice of the Copilot: the answer is read aloud by the device itself (Web Speech `speechSynthesis`: offline, no library, nothing leaves the phone), the
// dictation locale follows the chosen accent, and three preferences (voice on/off, personality, accent) live in localStorage. Every function is safe where the browser
// has no speech support, a storage that fails or junk input: silence, never an error.

import { COPILOT_TONES } from './copilot.js';

export const ACCENTS = Object.freeze(['auto', 'es-ES', 'es-CL', 'it-IT', 'en-US']);
export const VOICE_PREFS_KEY = 'cubrax.copilotVoice';
export const DEFAULT_VOICE_PREFS = Object.freeze({ voiceEnabled: false, tone: 'friendly', accent: 'auto' });

const LANG_LOCALES = { es: 'es-ES', en: 'en-US', it: 'it-IT', pt: 'pt-BR', fr: 'fr-FR', de: 'de-DE' };
const own = (obj, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj, key);
const isAccent = (a) => ACCENTS.includes(a) && a !== 'auto';
const win = () => (typeof window === 'undefined' ? null : window);

// Spoken words for the symbols a voice reads badly ("m²" -> "eme dos"), only for the languages that have them; any other language keeps its symbols.
const SPOKEN = {
  es: { m2: 'metros cuadrados', m3: 'metros cúbicos', clp: 'pesos', eur: 'euros', ge: 'al menos', le: 'como máximo', about: 'aproximadamente' },
  it: { m2: 'metri quadri', m3: 'metri cubi', clp: 'pesos', eur: 'euro', ge: 'almeno', le: 'al massimo', about: 'circa' },
  en: { m2: 'square meters', m3: 'cubic meters', clp: 'pesos', eur: 'euros', ge: 'at least', le: 'at most', about: 'approximately' },
};

// ---- numbers in words (0 .. 999 999 999; es / it / en; no library) -------------------------------------------------------------------------------
const ES_UNITS = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte', 'veintiuno', 'veintidós', 'veintitrés', 'veinticuatro', 'veinticinco', 'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve'];
const ES_TENS = ['', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];
const ES_HUNDREDS = ['', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos', 'seiscientos', 'setecientos', 'ochocientos', 'novecientos'];
const IT_UNITS = ['zero', 'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove', 'dieci', 'undici', 'dodici', 'tredici', 'quattordici', 'quindici', 'sedici', 'diciassette', 'diciotto', 'diciannove'];
const IT_TENS = ['', '', 'venti', 'trenta', 'quaranta', 'cinquanta', 'sessanta', 'settanta', 'ottanta', 'novanta'];
const EN_UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const EN_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

// 1..999 (`apocope`: "uno" -> "un" / "veintiuno" -> "veintiún" in front of a masculine noun: "veintiún mil", "treinta y un pesos")
function es999(n, apocope) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const out = [];
  if (h) out.push(n === 100 ? 'cien' : ES_HUNDREDS[h]);
  if (r) {
    let w = r < 30 ? ES_UNITS[r] : ES_TENS[Math.floor(r / 10)] + (r % 10 ? ` y ${ES_UNITS[r % 10]}` : '');
    if (apocope) w = w.replace(/veintiuno$/, 'veintiún').replace(/uno$/, 'un');
    out.push(w);
  }
  return out.join(' ');
}

// one written word, 1..999 ("trecentoquarantatré"); `tail` puts the accent on a final "tré"
function it999(n, tail) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  let w = h ? (h === 1 ? 'cento' : `${IT_UNITS[h]}cento`) : '';
  if (r) {
    if (h && r >= 80 && r < 90) w = w.slice(0, -1); // centottanta
    const u = r % 10;
    const t = IT_TENS[Math.floor(r / 10)];
    w += r < 20 ? IT_UNITS[r] : u === 0 ? t : (u === 1 || u === 8 ? t.slice(0, -1) : t) + IT_UNITS[u];
  }
  return tail ? w.replace(/(.)tre$/, '$1tré') : w;
}

function en999(n) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const out = [];
  if (h) out.push(`${EN_UNITS[h]} hundred`);
  if (r) out.push(r < 20 ? EN_UNITS[r] : EN_TENS[Math.floor(r / 10)] + (r % 10 ? `-${EN_UNITS[r % 10]}` : ''));
  return out.join(' ');
}

function spokenWords(n, lang, apocope = false) {
  if (n === 0) return lang === 'es' ? 'cero' : 'zero';
  const m = Math.floor(n / 1e6);
  const k = Math.floor(n / 1e3) % 1000;
  const r = n % 1000;
  const out = [];
  if (lang === 'es') {
    if (m) out.push(m === 1 ? 'un millón' : `${es999(m, true)} millones`);
    if (k) out.push(k === 1 ? 'mil' : `${es999(k, true)} mil`);
    if (r) out.push(es999(r, apocope));
  } else if (lang === 'it') {
    if (m) out.push(m === 1 ? 'un milione' : `${it999(m, true)} milioni`);
    const rest = (k ? (k === 1 ? 'mille' : `${it999(k)}mila`) : '') + (r ? it999(r, true) : ''); // the rest of an Italian number is ONE word
    if (rest) out.push(rest);
  } else {
    if (m) out.push(`${en999(m)} million`);
    if (k) out.push(`${en999(k)} thousand`);
    if (r) out.push(en999(r));
  }
  return out.join(' ');
}

/** A whole number as the ear wants it: 100 -> "cien", 101 -> "ciento uno", 1000 -> "mil", 1200343 -> "un millón doscientos mil trescientos cuarenta y tres" (es / it / en). '' when it is not an integer in 0..999 999 999 or the language is another. */
export function numberToSpokenWords(n, lang = 'es') {
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 999_999_999 || !(lang === 'es' || lang === 'it' || lang === 'en')) return '';
  return spokenWords(n, lang);
}

// ---- money and thousands in words ------------------------------------------------------------------------------------------------------------
const MONEY = {
  es: { eur: ['euro', 'euros'], clp: ['peso', 'pesos'], usd: ['dólar', 'dólares'], cent: ['centavo', 'centavos'], and: 'con', of: ' de' },
  it: { eur: ['euro', 'euro'], clp: ['peso', 'pesos'], usd: ['dollaro', 'dollari'], cent: ['centesimo', 'centesimi'], and: 'e', of: ' di' },
  en: { eur: ['euro', 'euros'], clp: ['peso', 'pesos'], usd: ['dollar', 'dollars'], cent: ['cent', 'cents'], and: 'and', of: '' },
};
const CODE = { CLP: 'clp', EUR: 'eur', USD: 'usd' };
const AMOUNT = String.raw`(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)`;
const AMOUNT_END = String.raw`(?!\d|[.,]\d)`;
const MAX_SPOKEN = 999_999_999;

/** "1.200.343" / "1.500,50" / "1,500.50" / "250,5" / "450.000" -> { whole, cents } (a dot or comma followed by exactly 3 digits is a thousands separator, one followed by 1-2 digits is the decimal); null when it is not believable. */
function parseAmount(raw) {
  const sep = Math.max(raw.lastIndexOf('.'), raw.lastIndexOf(','));
  let whole = raw;
  let cents = 0;
  if (sep >= 0) {
    const kind = raw[sep];
    const tail = raw.slice(sep + 1);
    const mixed = raw.includes(kind === '.' ? ',' : '.');
    const count = raw.split(kind).length - 1;
    if (tail.length === 3 && mixed) return null; // "1.500,500": not a number
    if (tail.length !== 3 && (mixed || count === 1)) {
      whole = raw.slice(0, sep);
      cents = Number(tail.padEnd(2, '0'));
    } else if (tail.length !== 3) return null; // "1.2.5"
  }
  const n = Number(whole.replace(/[.,]/g, ''));
  return Number.isInteger(n) && n <= MAX_SPOKEN ? { whole: n, cents } : null;
}

// the number in front of a masculine noun ("un peso", "veintiún pesos", "ventun euro"); "un millón de pesos" when the millions are exact
function say(n, lang) {
  if (lang === 'it' && n === 1) return 'un';
  return spokenWords(n, lang, lang === 'es');
}

function spokenMoney(whole, cents, code, lang) {
  const w = MONEY[lang];
  const [one, many] = w[code];
  const exactMillions = whole > 0 && whole % 1e6 === 0 && lang !== 'en';
  const main = `${say(whole, lang)}${exactMillions ? w.of : ''} ${whole === 1 ? one : many}`;
  if (!cents) return main;
  return `${main} ${w.and} ${say(cents, lang)} ${cents === 1 ? w.cent[0] : w.cent[1]}`;
}

/** "$1.200.343" -> "un millón doscientos mil trescientos cuarenta y tres pesos"; "€1.500,50", "CLP 50.000", "50000 CLP", "1.500 EUR", "USD 250" the same way (es / it / en). "$" is pesos in es and dollars in en; in it it stays as typed (it is ambiguous there). */
function spokenAmounts(text, lang) {
  const symbol = (sym) => (sym === '€' ? 'eur' : lang === 'es' ? 'clp' : lang === 'en' ? 'usd' : null);
  const speak = (raw, code) => {
    const a = parseAmount(raw);
    return a ? spokenMoney(a.whole, a.cents, code, lang) : null;
  };
  return text
    .replace(new RegExp(String.raw`(^|[^\w])([$€])\s?${AMOUNT}${AMOUNT_END}`, 'g'), (m, pre, sym, raw) => {
      const code = symbol(sym);
      const out = code ? speak(raw, code) : null;
      return out ? `${pre}${out}` : m;
    })
    .replace(new RegExp(String.raw`(^|[^\w])(CLP|EUR|USD)\s?${AMOUNT}${AMOUNT_END}`, 'g'), (m, pre, code, raw) => {
      const out = speak(raw, CODE[code]);
      return out ? `${pre}${out}` : m;
    })
    .replace(new RegExp(String.raw`(^|[^\w.,])${AMOUNT}\s?(CLP\b|EUR\b|USD\b|€)`, 'g'), (m, pre, raw, code) => {
      const out = speak(raw, code === '€' ? 'eur' : CODE[code]);
      return out ? `${pre}${out}` : m;
    });
}

/** Thousands that are not money ("1.200 m²", "en 12.500 sacos") in words, in the notation of the language (es / it: dots; en: commas). Dates, versions, decimals and percentages are left alone. */
function spokenThousands(text, lang) {
  const sep = lang === 'en' ? ',' : '\\.';
  return text.replace(new RegExp(String.raw`(^|[^\w.,$€/])(\d{1,3}(?:${sep}\d{3})+)(?!\d|[.,]\d)(?!\s?%)`, 'g'), (m, pre, raw) => {
    const n = Number(raw.replace(/[.,]/g, ''));
    return n <= MAX_SPOKEN ? `${pre}${spokenWords(n, lang)}` : m;
  });
}

/** Dry punctuation for a smoother reading: "Salud de la obra: 80 %" -> "Salud de la obra, 80 %" (a phrase, a colon, a figure), long dashes and middle dots -> a comma. One-word labels ("Gastado: $3.000") keep their colon. */
function softenPunctuation(text) {
  return text
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/\s*·\s*/g, ', ')
    .replace(/([^\s:.!?;]+(?:[ \t]+[^\s:.!?;]+)+):[ \t]+(?=[$€]?\d|(?:CLP|EUR|USD)\b)/g, '$1, ');
}

/** The phonetic safety net (before the symbol cleaning, which would eat ">=", "<=" and "~"): "80/100" -> "80%" for every language; units, currencies and relations in words for es / it / en. */
function humanizeForSpeech(text, lang) {
  const fractionOver100 = /(^|[^\w/.-])(\d{1,3})\s*\/\s*100(?![\w/]|\.\d)/g; // not a date (10/100/2026), a path, a version (2.5/100.1) or 3/1000
  const out = text.replace(fractionOver100, '$1$2%');
  const w = typeof lang === 'string' && own(SPOKEN, lang) ? SPOKEN[lang] : null;
  if (!w) return out;
  return out
    .replace(/(>=|≥)\s*(?=\d)/g, `${w.ge} `)
    .replace(/(<=|≤)\s*(?=\d)/g, `${w.le} `)
    .replace(/(≈|~)\s*(?=\d)/g, `${w.about} `)
    .replace(/(\d)\s*m(?:²|2\b)/g, `$1 ${w.m2}`)
    .replace(/(\d)\s*m(?:³|3\b)/g, `$1 ${w.m3}`)
    .replace(/(^|[^\w])m(?:²|2\b)/g, `$1${w.m2}`)
    .replace(/(^|[^\w])m(?:³|3\b)/g, `$1${w.m3}`)
    .replace(/\bCLP\b/g, w.clp)
    .replace(/\bEUR\b/g, w.eur);
}

/**
 * Text of an answer -> text for the speaker: no markdown (`**`, `*`, `#`, backticks, `_`, links keep their words), no <CUBRAX_...> tags (a whole pair with its data
 * goes away), no emojis or loose symbols; every line break becomes a pause (a full stop unless the line already ends in punctuation). Anything but a string is ''.
 * `lang` (es by default) picks the words for "m²", "CLP", ">=", ...; "100/100" is always said as "100%".
 * When the caller NAMES a language (es / it / en) the figures are also spoken in words ("$1.200.343" -> "un millón doscientos mil trescientos cuarenta y tres pesos", "€1.500" ->
 * "mil quinientos euros", "1.200 m²" -> "mil doscientos metros cuadrados") and the dry punctuation is smoothed; without one the text keeps its figures as typed.
 */
export function cleanTextForSpeech(text, lang) {
  if (typeof text !== 'string') return '';
  const named = typeof lang === 'string' && own(SPOKEN, lang);
  const said = named ? spokenThousands(spokenAmounts(softenPunctuation(text), lang), lang) : text;
  const lines = humanizeForSpeech(said, lang === undefined ? 'es' : lang)
    .replace(/<(CUBRAX_[A-Z_]*)>[\s\S]*?<\/\1>/g, ' ')
    .replace(/<\/?CUBRAX_[A-Z_]*>/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]/gu, '')
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*(?:[-*+•]\s+|#{1,6}\s*)/, '')
        .replace(/[*`#~|^=<>\\]/g, ' ')
        .replace(/(^|\s)_+|_+(?=\s|$|[.,;:!?])/g, '$1')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean);
  return lines.reduce((out, line, i) => (i === 0 ? line : `${out}${/[.!?:;,]$/.test(out) ? ' ' : '. '}${line}`), '');
}

const fold = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const FEMALE = /\b(female|woman|mujer|femenin\w*|femmina|donna|helena|paulina|francisca|monica|lucia|elena|carla|alice|federica|silvia|samantha|zira|aria|jenny|sabina|paola|isabel|laura|catalina|marisol)\b/;
const NATURAL = /\b(natural|neural|premium|enhanced|google)\b/;
const localeOf = (v) => (typeof v?.lang === 'string' ? v.lang.replace('_', '-').toLowerCase() : '');

/**
 * The best voice of `speechSynthesis.getVoices()` for a language / accent. The accent (when it is not 'auto' or unknown) decides: an exact locale first, then its language;
 * without accent the language decides. Inside a group: female voices, then natural / neural / Google ones, then device-local ones, then the order of the list.
 * @returns the voice, or null when nothing matches (the utterance then carries only a language and the browser picks)
 */
export function pickPreferredVoice(voices, { lang, accent } = {}) {
  const list = (Array.isArray(voices) ? voices : []).filter((v) => v && typeof v === 'object' && localeOf(v));
  const chosen = isAccent(accent) ? accent.toLowerCase() : '';
  const code = (chosen || (typeof lang === 'string' ? lang : '')).slice(0, 2).toLowerCase();
  if (!code) return null;
  let best = null;
  let bestScore = 0;
  for (const v of list) {
    const locale = localeOf(v);
    const base = chosen && locale === chosen ? 100 : locale.slice(0, 2) === code ? 50 : 0;
    if (!base) continue;
    const name = fold(v.name);
    const score = base + (FEMALE.test(name) ? 10 : 0) + (NATURAL.test(name) ? 5 : 0) + (v.localService === true ? 2 : 0);
    if (score > bestScore) {
      best = v;
      bestScore = score;
    }
  }
  return best;
}

/** BCP-47 locale of the dictation: the chosen accent, else the one of the language ('es-ES', 'it-IT', 'en-US', 'pt-BR'...; unknown = 'es-ES'). */
export function speechRecognitionLocale(lang, accent = 'auto') {
  if (isAccent(accent)) return accent;
  return (own(LANG_LOCALES, lang) && LANG_LOCALES[lang]) || LANG_LOCALES.es;
}

/** Stops whatever is being read. Silent when the browser has no speech synthesis. */
export function stopCopilotSpeech() {
  try {
    win()?.speechSynthesis?.cancel?.();
  } catch {
    /* nothing to stop */
  }
}

/**
 * Reads an answer aloud: cancels the previous reading, then speaks the clean text with the best voice for the language / accent.
 * @returns {boolean} true when it was handed to the speaker (false: nothing to say, or the browser cannot speak)
 */
export function speakCopilotText(text, { lang, accent } = {}) {
  try {
    const w = win();
    const synth = w?.speechSynthesis;
    const Utterance = w?.SpeechSynthesisUtterance;
    const clean = cleanTextForSpeech(text, isAccent(accent) ? accent.slice(0, 2).toLowerCase() : lang); // the language it will be heard in
    if (!synth || typeof synth.speak !== 'function' || typeof Utterance !== 'function' || !clean) return false;
    synth.cancel?.();
    const utterance = new Utterance(clean);
    const voice = pickPreferredVoice(synth.getVoices?.(), { lang, accent });
    if (voice) utterance.voice = voice;
    utterance.lang = voice?.lang || speechRecognitionLocale(lang, accent);
    synth.speak(utterance);
    return true;
  } catch {
    return false;
  }
}

const sanitize = (p) => ({
  voiceEnabled: p?.voiceEnabled === true,
  tone: own(COPILOT_TONES, p?.tone) ? p.tone : DEFAULT_VOICE_PREFS.tone,
  accent: ACCENTS.includes(p?.accent) ? p.accent : DEFAULT_VOICE_PREFS.accent,
});

/** The saved preferences, each value validated on its own (an invalid one is the default; junk or a broken storage is all defaults). */
export function loadVoicePrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(VOICE_PREFS_KEY));
    return sanitize(raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
  } catch {
    return { ...DEFAULT_VOICE_PREFS };
  }
}

/** Saves a patch over the current preferences (validated) and returns the result; a storage that fails still returns it. */
export function saveVoicePrefs(patch) {
  const next = sanitize({ ...loadVoicePrefs(), ...(patch !== null && typeof patch === 'object' ? patch : {}) });
  try {
    localStorage.setItem(VOICE_PREFS_KEY, JSON.stringify(next));
  } catch {
    /* private mode or full: the choice lasts only while the panel is open */
  }
  return next;
}
