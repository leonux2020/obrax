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
 */
export function cleanTextForSpeech(text, lang = 'es') {
  if (typeof text !== 'string') return '';
  const lines = humanizeForSpeech(text, lang)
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
  return lines.reduce((out, line, i) => (i === 0 ? line : `${out}${/[.!?:;]$/.test(out) ? ' ' : '. '}${line}`), '');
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
