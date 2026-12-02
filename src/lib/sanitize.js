// Strict input sanitization. Everything coming from a text box, localStorage, or a token
// goes through here before it reaches the calculation engine or the DOM.

const MAX_NUMERIC_CHARS = 12;

const SCIENTIFIC = /^[+\-\u2212]?(\d+(?:\.\d+)?)e[+\-\u2212]?\d+$/i;
const THOUSANDS_GROUPS = (parts) => parts.length > 1 && /^\d{1,3}$/.test(parts[0]) && parts.slice(1).every((g) => /^\d{3}$/.test(g));

/**
 * Regional separators ("1.250,50", "1,250.50", "12.500", "1.250.000") and scientific notation ("1e9") are READ, not stripped: the old filter turned
 * "1.250,50" into 1.25, "12.500" into 12.5 and "1e9" into 19, a silent 1000x error. Returns plain text ("1250.50"; "" for an absurd exponent), or null when the text is not one of those shapes
 * (then the legacy digit filter below decides, so every previous input keeps its previous result).
 * With both separators the LAST one is the decimal mark. A lone separator is a thousands group only when exactly three digits follow a 2-3 digit head ("12.500",
 * "123,456"); a one-digit head ("1.239") stays a decimal, as it always was. Several equal separators are grouping only when every group has three digits.
 */
function readRegional(raw) {
  const s = raw.replace(/[\s\u00a0\u202f]/g, '');
  const sci = SCIENTIFIC.exec(s);
  if (sci) {
    const n = Math.abs(Number(s.replace(/\u2212/g, '-')));
    if (!Number.isFinite(n) || n >= 1e12) return ''; // absurdly big: refused (empty), never mangled into some other number
    return n < 1e-6 ? '0' : String(n); // 1e-7 would print as "1e-7": the exponent must never reach the digit filter
  }
  if (!/^[+\-\u2212]?\d[\d.,]*$/.test(s)) return null;
  const body = s.replace(/^[+\-\u2212]/, '');
  const dots = body.split('.').length - 1;
  const commas = body.split(',').length - 1;
  if (dots && commas) {
    const at = Math.max(body.lastIndexOf('.'), body.lastIndexOf(','));
    const mark = body[at];
    const head = body.slice(0, at);
    return head.includes(mark) || !/^\d*$/.test(body.slice(at + 1)) ? null : `${head.replace(/[.,]/g, '')}.${body.slice(at + 1)}`;
  }
  const sep = dots ? '.' : commas ? ',' : '';
  if (!sep) return null;
  const parts = body.split(sep);
  if (parts.length > 2) return THOUSANDS_GROUPS(parts) ? parts.join('') : null;
  return /^[1-9]\d$|^[1-9]\d{2}$/.test(parts[0]) && /^\d{3}$/.test(parts[1]) ? parts.join('') : null;
}

/**
 * Keep only digits and a single decimal separator. Accepts "," or "." as decimal mark; regional thousands separators and "1e9" are understood (see readRegional).
 * The sign is dropped (callers that need one parse it themselves). NFKC normalisation turns full-width / exotic digits into ASCII before filtering.
 */
export function sanitizeNumericText(raw, decimals = 2) {
  const folded = String(raw ?? '').normalize('NFKC');
  const regional = readRegional(folded);
  let s = (regional ?? folded).replace(/,/g, '.');
  s = s.replace(/[^0-9.]/g, '');
  const firstDot = s.indexOf('.');
  if (firstDot !== -1) {
    const intPart = s.slice(0, firstDot);
    const frac = s.slice(firstDot + 1).replace(/\./g, '');
    s = decimals > 0 ? `${intPart}.${frac.slice(0, decimals)}` : intPart;
  }
  return s.slice(0, MAX_NUMERIC_CHARS);
}

/** Parse sanitized text; returns null for empty / incomplete / non-finite input. */
export function parseDecimal(text) {
  const s = String(text ?? '');
  if (s === '' || s === '.') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Coerce any unknown value into a finite number within [min,max] or return fallback. */
export function coerceNumber(value, { min = 0, max = Number.MAX_SAFE_INTEGER, decimals = 2, fallback = null } = {}) {
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string') n = parseDecimal(sanitizeNumericText(value, decimals));
  else n = null;
  if (n === null || !Number.isFinite(n) || n < min || n > max) return fallback;
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

/** Free text (project / client names). Strips markup, control chars and collapses whitespace. */
export function sanitizeText(raw, maxLen = 80) {
  return String(raw ?? '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/g, ' ')
    .replace(/[<>`\\{}[\]$|^~]/g, '')
    .replace(/\s+/g, ' ')
    .trimStart()
    .slice(0, maxLen);
}

/** Live typing for free-text fields: strips dangerous chars but KEEPS a trailing space so "Nombre Apellido" can be typed.
 *  Do NOT use for persistence — call sanitizeText(...).trim() (or normalizeCompany) only on blur / autosave. */
export function sanitizeTextInput(raw, maxLen = 80) {
  const src = String(raw ?? '');
  const keepTrail = /\s$/.test(src); // the user just typed a space (or more): keep one so the next word can follow
  let s = src
    .normalize('NFKC')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/g, ' ')
    .replace(/[<>`\\{}[\]$|^~]/g, '')
    .replace(/\s+/g, ' ')
    .trimStart();
  if (keepTrail && s && !s.endsWith(' ')) s += ' ';
  return s.slice(0, maxLen);
}



export function sanitizeEmail(raw) {
  const s = String(raw ?? '').normalize('NFKC').trim().toLowerCase().slice(0, 120);
  return /^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,63}\.[a-z]{2,24}$/.test(s) ? s : '';
}

/** Only https images hosted by Google are allowed as avatar. */
export function sanitizeAvatarUrl(raw) {
  try {
    const u = new URL(String(raw ?? ''));
    if (u.protocol === 'https:' && /(^|\.)googleusercontent\.com$/.test(u.hostname)) return u.href;
  } catch {
    /* ignore */
  }
  return '';
}

export function oneOf(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

/** Tax / fiscal id (RUT, NIF, RFC, NIT, RUC, EIN ...): letters, digits and . - / only. */
export function sanitizeTaxId(raw, maxLen = 20) {
  return String(raw ?? '')
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9.\-/]/g, '')
    .toUpperCase()
    .slice(0, maxLen);
}

/** Phone: digits, one leading "+", spaces, dashes and parentheses (e.g. "+56 9 1234 5678"). Never digits-only. */
export function sanitizePhone(raw, maxLen = 32) {
  let s = String(raw ?? '')
    .normalize('NFKC')
    .replace(/[^0-9+\-() ]/g, '') // keep +, spaces, dashes, ()
    .replace(/\s+/g, ' ');
  // a single "+" only at the very start (after optional spaces that we then drop)
  s = s.replace(/^\s+/, '');
  const lead = s.startsWith('+') ? '+' : '';
  s = lead + s.slice(lead ? 1 : 0).replace(/\+/g, '');
  return s.slice(0, maxLen);
}

/** Live typing filter for an e-mail box (keeps partial input). Use sanitizeEmail for the final value. */
export function sanitizeEmailInput(raw, maxLen = 120) {
  return String(raw ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9._%+\-@]/g, '')
    .slice(0, maxLen);
}
