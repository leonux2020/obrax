// The local BLACK BOX. A ring of the last 30 technical incidents, kept in localStorage on this device only. It is Zero-PII by design:
//   - an event has six fields and nothing else; `type` and `area` are closed shapes, `code` is short text that goes through ONE sanitizer (sanitizeText)
//     on the way in AND on the way out (so a ring edited by hand or written by an older build can not leak either);
//   - nothing is ever sent: no fetch, no beacon, no telemetry. The user may copy the report from Ajustes after reading it, and wipeLocalData() clears it on logout.
// Never record names, clients, suppliers, workers, addresses, notes, photos, keys, tokens or user / Drive ids. The sanitizer is the safety net, not a licence.
import { isDesktopWidth } from './useIsDesktop.js';
import { isStandalone } from '../pwa/installPrompt.js';

export const BLACKBOX_KEY = 'cubrax.blackbox.v1';
export const MAX_EVENTS = 30;
export const BUILD_LABEL = import.meta.env?.MODE ?? 'n/a';
const MAX_CODE = 120;
const TYPES = ['error', 'rejection', 'storage', 'sync', 'export'];
const FILE_EXT = 'pdf|xlsx?|docx?|csv|txt|zip|json|jpe?g|png|webp|heic|gif|svg';

// Order matters: the most specific first (a Bearer token before the generic key=value, a whole URL before anything inside it).
const RULES = [
  [/\b(?:Bearer|Basic)\s+[\w.~+/=-]{4,}/gi, '[token]'],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]'],
  [/\bAIza[\w-]{10,}/g, '[key]'],
  [/\b(?:sk|pk)[-_][\w-]{8,}/gi, '[key]'],
  [/\b(?:ya29|gho|ghp)[._][\w.-]{6,}/gi, '[key]'],
  [/[a-z][a-z0-9+.-]*:\/\/[^\s)'"<>]+/gi, '[url]'],
  [/\b(?:access_token|id_token|refresh_token|token|api_?key|key|secret|password|authorization)\s*[=:]\s*[^\s&;,]+/gi, '[secret]'],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]'],
  [/(?:[A-Za-z]:\\|~\/|\/)(?:[^\\/:*?"<>|\n]+[\\/])+[^\s\\/:*?"<>|]*/g, '[path]'],
  [/\b(?:lat|lng|lon|long|latitude|longitude)\s*[=:]\s*-?\d+(?:[.,]\d+)?/gi, '[geo]'],
  [/-?\d{1,3}[.,]\d{3,}\s*[,;]\s*-?\d{1,3}[.,]\d{3,}/g, '[geo]'],
  [/-\d{1,3}[.,]\d{2,}/g, '[geo]'], // a lone negative decimal (south / west coordinates)
  [/(?:R\$|[$€£¥₡])\s?\d[\d.,]*|\d[\d.,]*\s?(?:[$€£¥₡]|\b(?:CLP|USD|EUR|BRL|GBP|CHF)\b)/gi, '[money]'],
  [/\b\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?\b/g, '[amount]'], // 150.000 / 1.250,50 even without a currency symbol
  [/\+?\d(?:[\s().-]?\d){6,}/g, '[phone]'],
  [/\b(?=[\w-]*\d)[A-Za-z0-9_-]{25,}\b/g, '[id]'],
  [new RegExp(`[\\w.-]+\\.(?:${FILE_EXT})\\b`, 'gi'), '[file]'],
  [/(["'`])[^"'`\n]{1,80}\1/g, '$1…$1'], // whatever sits between quotes may be a name
];

/** The ONE sanitizer: redacts emails, phones (>= 7 digits), URLs / tokens / keys, GPS, money, paths and file names, drops quoted text, then cuts to `max`. */
export function sanitizeText(value, max = MAX_CODE) {
  let s = String(value ?? '');
  for (const [re, to] of RULES) s = s.replace(re, to);
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// area / status / report tags: a closed shape or nothing (a name with a space or an @ is simply dropped, never "cleaned").
const shape = (value, re) => {
  const s = String(value ?? '').trim();
  return re.test(s) && sanitizeText(s) === s ? s : '';
};

const store = () => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

const nowMinute = () => Math.round(Date.now() / 60000) * 60000;

function normalize(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  return {
    ts: Number.isFinite(e.ts) ? e.ts : 0,
    type: TYPES.includes(e.type) ? e.type : 'error',
    code: sanitizeText(e.code),
    area: shape(e.area, /^[A-Za-z][\w.-]{0,23}$/),
    status: shape(e.status, /^[\w.-]{1,16}$/),
    online: typeof e.online === 'boolean' ? e.online : null,
  };
}

/** The ring as stored, oldest first, every event passed through the sanitizer again. Never throws. */
export function readDiagnostics() {
  try {
    const list = JSON.parse(store()?.getItem(BLACKBOX_KEY) || '[]');
    return (Array.isArray(list) ? list : []).map(normalize).filter(Boolean).slice(-MAX_EVENTS);
  } catch {
    return [];
  }
}

function write(events) {
  let list = events;
  for (let attempt = 0; attempt < 3 && list.length; attempt += 1) {
    try {
      store()?.setItem(BLACKBOX_KEY, JSON.stringify(list));
      return;
    } catch {
      list = list.slice(Math.ceil(list.length / 2)); // full disk (QuotaExceededError): lose the oldest half, keep the newest
    }
  }
}

/** Adds one event ({ type, code, area, status, online }; anything else is ignored). Returns the stored event. Never throws. */
export function recordDiagnostic(input) {
  try {
    const src = input && typeof input === 'object' ? input : {};
    const online = typeof src.online === 'boolean' ? src.online : typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean' ? navigator.onLine : null;
    const event = normalize({ ...src, ts: nowMinute(), online });
    write([...readDiagnostics(), event].slice(-MAX_EVENTS));
    return event;
  } catch {
    return null;
  }
}

/** Empties the ring in one call. */
export function clearDiagnostics() {
  try {
    store()?.removeItem(BLACKBOX_KEY);
  } catch {
    /* blocked storage: nothing to clear */
  }
}

const storageState = () => {
  try {
    const s = localStorage;
    s.setItem('cubrax.probe', '1');
    s.removeItem('cubrax.probe');
    return 'ok';
  } catch {
    return 'bloqueado';
  }
};

const iso = (ts) => (ts > 0 ? `${new Date(ts).toISOString().slice(0, 16)}Z` : '----');

/** The exact plain text the user may copy: a coarse header (no fingerprint) and up to 30 events, or a clear "nothing registered". */
export function buildDiagnosticReport({ appVersion, lang, region } = {}) {
  const win = typeof window === 'undefined' ? null : window;
  const tag = (v, re) => shape(v, re) || 'n/a';
  const online = typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean' ? (navigator.onLine ? 'online' : 'offline') : 'n/a';
  const events = readDiagnostics();
  const lines = [
    'CUBRAX · diagnóstico técnico',
    `Versión: ${tag(appVersion, /^[\w.+-]{1,24}$/)} · Idioma: ${tag(lang, /^[A-Za-z-]{2,8}$/)} · Región: ${tag(region, /^[A-Za-z]{2,3}$/)}`,
    `Conexión: ${online} · Pantalla: ${isDesktopWidth(win?.innerWidth) ? 'desktop' : 'mobile'} · Modo: ${isStandalone(win) ? 'standalone' : 'browser'}`,
    `Almacenamiento: ${storageState()} · IndexedDB: ${win && 'indexedDB' in win ? 'sí' : 'no'}`,
    '',
  ];
  if (!events.length) return [...lines, 'Sin incidentes técnicos registrados'].join('\n');
  const rows = events.map((e, i) => `${i + 1}. ${iso(e.ts)} ${e.type} ${e.area || '-'} ${e.status || '-'} ${e.online === null ? 'n/a' : e.online ? 'online' : 'offline'} ${e.code}`.trimEnd());
  return [...lines, `Incidentes: ${events.length}`, ...rows].join('\n');
}

// ---- passive global hooks (installed once at start; they only record, never prevent, never rethrow) -------------------------------------------------
let installed = null;

const reasonCode = (r) => {
  if (r instanceof Error) return `${r.name}: ${r.message}`;
  if (typeof r === 'string') return r;
  if (r && typeof r.message === 'string') return r.message;
  return 'non_error_reason';
};

export function installGlobalErrorHooks(win = typeof window === 'undefined' ? null : window) {
  if (!win || installed) return false;
  const onError = (e) => recordDiagnostic({ type: 'error', code: e?.message || 'resource_error', area: 'window' });
  const onRejection = (e) => recordDiagnostic({ type: 'rejection', code: reasonCode(e?.reason), area: 'promise' });
  win.addEventListener('error', onError);
  win.addEventListener('unhandledrejection', onRejection);
  installed = { win, onError, onRejection };
  return true;
}

export function uninstallGlobalErrorHooks() {
  if (!installed) return;
  installed.win.removeEventListener('error', installed.onError);
  installed.win.removeEventListener('unhandledrejection', installed.onRejection);
  installed = null;
}
