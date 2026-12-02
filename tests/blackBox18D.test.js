// @vitest-environment happy-dom
// Lote 18D, the local BLACK BOX: a 30-event ring in localStorage that can only hold short technical codes (Zero-PII by design), never leaves the device by itself,
// and is shown in Ajustes (closed by default) as the exact text the user may copy for support.
import fs from 'node:fs';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { BLACKBOX_KEY, BUILD_LABEL, MAX_EVENTS, buildDiagnosticReport, clearDiagnostics, installGlobalErrorHooks, readDiagnostics, recordDiagnostic, sanitizeText, uninstallGlobalErrorHooks } from '../src/lib/blackBox.js';
import { DICT } from '../src/lib/dict.js';
import { CLIENT, q, flush, click, createHost } from './helpers/appHarness.js';
import { clearDriveToken } from '../src/lib/driveToken.js';

const read = (f) => fs.readFileSync(f, 'utf8');
const raw = () => localStorage.getItem(BLACKBOX_KEY) ?? '';

// what a hostile / careless message could carry. NONE of it may survive in the storage or in the report.
const PII = [
  'ana.perez@gmail.com',
  '+56 9 8765 4321',
  '+39 333 123 4567',
  '987654321',
  'sk-abcdef1234567890ABCDEF',
  'AIzaSyA1234567890abcdefghijKLMNOP',
  'Bearer eyJhbGciOiJIUzI1NiJ9.abc.def',
  'ya29.a0AfH6SMBxyz123456',
  'access_token=SECRET123abc',
  'key=ABCD1234efgh',
  'lat=-36.92',
  '-36.92',
  '-73.05',
  '$150.000',
  '150.000',
  '€ 1.250,50',
  '/home/ana/Obra Casa Pérez/plano.pdf',
  'C:\\Users\\Ana\\foto-cliente.jpg',
  'plano.pdf',
  '1AbCdEfGhIjKlMnOpQrStUvWxYz012345',
  'Casa Pérez',
  'Ferretería Don Pepe',
  'https://api.example.com/v1/save?token=abc',
];
const dirty = `fail for ${PII.slice(0, 2).join(' ')} ${PII.slice(2, 4).join(' ')} ${PII.slice(4).join(' ')}`;

beforeEach(() => {
  localStorage.clear();
  uninstallGlobalErrorHooks();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  uninstallGlobalErrorHooks();
});

// ---- 1. the ring ----------------------------------------------------------------------------------------------------------------------------------------------
describe('the ring: 30 events, first in first out', () => {
  it('the 31st event pushes the 1st out; whatever the volume, the stored ring never holds more than 30', () => {
    expect(MAX_EVENTS).toBe(30);
    for (let i = 1; i <= 31; i += 1) recordDiagnostic({ type: 'sync', code: `e${i}`, area: 'drive' });
    const events = readDiagnostics();
    expect(events).toHaveLength(30);
    expect(events[0].code).toBe('e2');
    expect(events.at(-1).code).toBe('e31');
    expect(events.some((e) => e.code === 'e1')).toBe(false);
    for (let i = 32; i <= 120; i += 1) recordDiagnostic({ type: 'error', code: `e${i}` });
    expect(JSON.parse(raw())).toHaveLength(30);
    expect(readDiagnostics().at(0).code).toBe('e91');
  });
  it('an event is ONLY { ts, type, code, area, status, online }; the type is one of the five; extra fields never reach the storage', () => {
    const e = recordDiagnostic({ type: 'hacker', code: 'x', client: 'Ana Silva', name: 'Casa Pérez', notes: 'llamar al 987654321', photo: 'data:image/png;base64,AAAA', token: 'ya29.zzz' });
    expect(Object.keys(e).sort()).toEqual(['area', 'code', 'online', 'status', 'ts', 'type']);
    expect(e.type).toBe('error'); // unknown types fall to the generic one
    for (const type of ['error', 'rejection', 'storage', 'sync', 'export']) expect(recordDiagnostic({ type, code: 'ok' }).type).toBe(type);
    expect(raw()).not.toMatch(/Ana Silva|Casa Pérez|987654321|base64|ya29/);
  });
  it('the code is cut at 120 characters', () => {
    expect(recordDiagnostic({ type: 'error', code: 'x'.repeat(500) }).code.length).toBeLessThanOrEqual(120);
    expect(sanitizeText('y'.repeat(500)).length).toBeLessThanOrEqual(120);
  });
});

// ---- 2. Zero-PII ----------------------------------------------------------------------------------------------------------------------------------------------
describe('Zero-PII: an email, a phone, a token, a key, a coordinate, an amount or a path can never be stored or exported', () => {
  const leaks = (text) => PII.filter((p) => text.includes(p));
  it('every injected piece is gone from sanitizeText, from the storage and from the report', () => {
    expect(leaks(sanitizeText(dirty))).toEqual([]);
    recordDiagnostic({ type: 'error', code: dirty, area: `Obra ${PII[16]}`, status: 'ana.perez@gmail.com' });
    recordDiagnostic({ type: 'rejection', code: PII.join(' | ') });
    expect(leaks(raw())).toEqual([]);
    const report = buildDiagnosticReport({ appVersion: 'ana.perez@gmail.com', lang: 'es', region: '+56 9 8765 4321' });
    expect(leaks(report)).toEqual([]);
    expect(report).not.toMatch(/@/);
  });
  it.each([
    ['an email', 'user ana.perez@gmail.com failed', /ana\.perez|gmail/],
    ['a Chilean phone', 'call +56 9 8765 4321 now', /8765|4321/],
    ['an Italian phone', 'tel 333 123 4567', /333|4567/],
    ['an OpenAI-style key', 'key sk-abcdef1234567890ABCDEF used', /abcdef1234567890/],
    ['a Google API key', 'AIzaSyA1234567890abcdefghijKLMNOP rejected', /AIzaSy/],
    ['a Bearer token', 'Authorization: Bearer abc.def.ghi-123456', /abc\.def|ghi-123456/],
    ['a token in a URL', 'GET https://x.com/a?access_token=SECRET123&key=ABCD1234 failed', /SECRET123|ABCD1234|x\.com/],
    ['a coordinate', 'at lat=-36.92 lng=-73.05', /36\.92|73\.05/],
    ['a positive labelled coordinate', 'at lat=41.90 lng=12.49', /41\.90|12\.49/],
    ['an amount with a trailing symbol or code', 'total 250 € and 1500 USD', /250|1500/],
    ['a bare coordinate pair', 'point -36.9201, -73.0512 failed', /36\.9201|73\.0512/],
    ['a CLP amount', 'total $150.000 rejected', /150\.000/],
    ['a euro amount', 'saldo € 1.250,50 mismatch', /1\.250/],
    ['a path', 'open /home/ana/Obra Casa/plano.pdf failed', /\/home|plano\.pdf/],
    ['a windows path', 'read C:\\Users\\Ana\\foto-cliente.jpg', /Users|foto-cliente/],
    ['a Drive file id', 'file 1AbCdEfGhIjKlMnOpQrStUvWxYz012345 missing', /1AbCdEf/],
    ['a quoted name', `Unexpected token 'Casa Pérez' in JSON`, /Casa Pérez/],
  ])('%s', (_what, message, forbidden) => {
    const out = sanitizeText(message);
    expect(out).not.toMatch(forbidden);
    expect(out.length).toBeGreaterThan(0);
  });
  it('plain technical codes survive (the report is still useful)', () => {
    expect(sanitizeText('QuotaExceededError')).toBe('QuotaExceededError');
    expect(sanitizeText('drive http_401 pull')).toBe('drive http_401 pull');
    expect(recordDiagnostic({ type: 'sync', code: 'http_503', area: 'drive.pull', status: 503 })).toMatchObject({ code: 'http_503', area: 'drive.pull', status: '503' });
  });
  it('the SAME sanitizer cleans what is read: a ring tampered with by hand (or written by an older build) leaks nothing', () => {
    localStorage.setItem(BLACKBOX_KEY, JSON.stringify([{ ts: 1, type: 'error', code: dirty, area: 'Casa Pérez', status: 'ana.perez@gmail.com', online: true, client: 'Ana Silva' }, 'junk', null, 42]));
    const events = readDiagnostics();
    expect(events).toHaveLength(1);
    expect(leaks(JSON.stringify(events))).toEqual([]);
    expect(JSON.stringify(events)).not.toMatch(/Ana Silva/);
    expect(leaks(buildDiagnosticReport({ appVersion: 'x', lang: 'es', region: 'CL' }))).toEqual([]);
  });
});

// ---- 3. storage trouble --------------------------------------------------------------------------------------------------------------------------------------
describe('a full or blocked localStorage never breaks the app', () => {
  const quota = () => Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError', code: 22 });
  // happy-dom's localStorage ignores spies on Storage.prototype: swap the global for a Proxy whose methods can be overridden (override(real, ...args))
  const stubStorage = (over) => {
    const real = window.localStorage;
    vi.stubGlobal('localStorage', new Proxy(real, { get: (t, k) => (over[k] ? (...a) => over[k](t, ...a) : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) }));
  };
  it('QuotaExceededError on every write: no throw; the app keeps going; nothing is stored', () => {
    stubStorage({ setItem: () => { throw quota(); } });
    expect(() => recordDiagnostic({ type: 'storage', code: 'QuotaExceededError' })).not.toThrow();
    expect(window.localStorage.getItem(BLACKBOX_KEY)).toBeNull();
    expect(() => buildDiagnosticReport({ appVersion: 'x', lang: 'es', region: 'CL' })).not.toThrow();
    expect(() => clearDiagnostics()).not.toThrow();
  });
  it('a full disk loses the oldest events, not the new one', () => {
    for (let i = 1; i <= 20; i += 1) recordDiagnostic({ type: 'sync', code: `old${i}` });
    let first = true;
    stubStorage({
      setItem: (t, k, v) => {
        if (first) {
          first = false;
          throw quota();
        }
        return t.setItem(k, v);
      },
    });
    recordDiagnostic({ type: 'error', code: 'fresh' });
    const codes = readDiagnostics().map((e) => e.code);
    expect(codes.at(-1)).toBe('fresh');
    expect(codes.length).toBeLessThan(21);
  });
  it('a blocked storage (getItem throws) reads as empty; corrupt JSON too', () => {
    localStorage.setItem(BLACKBOX_KEY, '{not json');
    expect(readDiagnostics()).toEqual([]);
    stubStorage({ getItem: () => { throw new Error('denied'); } });
    expect(() => recordDiagnostic({ type: 'error', code: 'x' })).not.toThrow();
    expect(readDiagnostics()).toEqual([]);
  });
  it('clearDiagnostics empties the ring in one call; the report says so plainly', () => {
    recordDiagnostic({ type: 'error', code: 'boom' });
    expect(buildDiagnosticReport({ appVersion: 'x', lang: 'es', region: 'CL' })).toContain('boom');
    clearDiagnostics();
    expect(localStorage.getItem(BLACKBOX_KEY)).toBeNull();
    expect(readDiagnostics()).toEqual([]);
    expect(buildDiagnosticReport({ appVersion: 'x', lang: 'es', region: 'CL' })).toContain('Sin incidentes técnicos registrados');
  });
});

// ---- the report -------------------------------------------------------------------------------------------------------------------------------------------------
describe('buildDiagnosticReport: a plain, coarse, human-readable text', () => {
  it('the header is only coarse facts (version, language, market, online, screen class, PWA mode, storage), no fingerprint', () => {
    const r = buildDiagnosticReport({ appVersion: '1.2.3', lang: 'it', region: 'IT' });
    expect(r).toMatch(/Versión: 1\.2\.3/);
    expect(r).toMatch(/Idioma: it/);
    expect(r).toMatch(/Región: IT/);
    expect(r).toMatch(/Conexión: (online|offline)/);
    expect(r).toMatch(/Pantalla: (mobile|desktop)/);
    expect(r).toMatch(/Modo: (standalone|browser)/);
    expect(r).toMatch(/Almacenamiento:/);
    expect(r).not.toMatch(/userAgent|Mozilla|platform|hardwareConcurrency|screen\.|\d{3,4}x\d{3,4}/i);
  });
  it('lists at most 30 events, oldest first, with an ISO minute', () => {
    for (let i = 1; i <= 45; i += 1) recordDiagnostic({ type: 'sync', code: `ev${i}`, area: 'drive' });
    const lines = buildDiagnosticReport({ appVersion: 'x', lang: 'es', region: 'CL' }).split('\n').filter((l) => /\bev\d+\b/.test(l));
    expect(lines).toHaveLength(30);
    expect(lines[0]).toMatch(/ev16\b/);
    expect(lines[0]).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z/);
  });
});

// ---- 4. the global hooks ----------------------------------------------------------------------------------------------------------------------------------
describe('installGlobalErrorHooks: passive, idempotent, sanitized', () => {
  it('installing twice adds ONE listener of each kind', () => {
    const add = vi.spyOn(window, 'addEventListener');
    installGlobalErrorHooks();
    installGlobalErrorHooks();
    const kinds = add.mock.calls.map((c) => c[0]);
    expect(kinds.filter((k) => k === 'error')).toHaveLength(1);
    expect(kinds.filter((k) => k === 'unhandledrejection')).toHaveLength(1);
  });
  it('a window error and an unhandled rejection are recorded WITHOUT their PII, and the page flow is not touched', () => {
    installGlobalErrorHooks();
    installGlobalErrorHooks();
    const err = new ErrorEvent('error', { message: `Uncaught Error: ${dirty}`, filename: 'https://cubrax.app/assets/index-abc.js?token=zzz', cancelable: true });
    window.dispatchEvent(err);
    expect(err.defaultPrevented).toBe(false);
    const rej = new Event('unhandledrejection', { cancelable: true });
    rej.reason = new Error(`rejected for ${dirty}`);
    window.dispatchEvent(rej);
    expect(rej.defaultPrevented).toBe(false);
    const events = readDiagnostics();
    expect(events.map((e) => e.type)).toEqual(['error', 'rejection']); // one each (no double listener)
    expect(PII.filter((p) => raw().includes(p))).toEqual([]);
    expect(raw()).not.toMatch(/token=zzz|cubrax\.app/);
    uninstallGlobalErrorHooks();
    window.dispatchEvent(new ErrorEvent('error', { message: 'after' }));
    expect(readDiagnostics()).toHaveLength(2);
  });
  it('a reason that is not an Error (an object with a name, a number, undefined) never throws and never stores its fields', () => {
    installGlobalErrorHooks();
    for (const reason of [{ client: 'Ana Silva', phone: '987654321' }, 42, undefined, null, 'plain']) {
      const rej = new Event('unhandledrejection');
      rej.reason = reason;
      expect(() => window.dispatchEvent(rej)).not.toThrow();
    }
    expect(raw()).not.toMatch(/Ana Silva|987654321/);
  });
});

// ---- no network, ever ------------------------------------------------------------------------------------------------------------------------------------------
describe('100 % local', () => {
  it('recording, reporting and clearing never touch the network', () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const beacon = vi.fn();
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    installGlobalErrorHooks();
    window.dispatchEvent(new ErrorEvent('error', { message: 'x' }));
    recordDiagnostic({ type: 'export', code: 'pdf' });
    buildDiagnosticReport({ appVersion: 'x', lang: 'es', region: 'CL' });
    clearDiagnostics();
    expect(f).not.toHaveBeenCalled();
    expect(beacon).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    const src = read('src/lib/blackBox.js');
    expect(src).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|import\s*\(|new Image/);
  });
  it('main.jsx installs the hooks once at start, before the first render', () => {
    const main = read('src/main.jsx');
    expect(main).toMatch(/import \{ installGlobalErrorHooks \} from '\.\/lib\/blackBox\.js';/);
    expect(main.indexOf('installGlobalErrorHooks();')).toBeGreaterThan(0);
    expect(main.indexOf('installGlobalErrorHooks();')).toBeLessThan(main.indexOf('createRoot('));
  });
});

// ---- 5. Ajustes -------------------------------------------------------------------------------------------------------------------------------------------------
describe('Ajustes: "Diagnóstico técnico (sin datos personales)"', () => {
  let App;
  let h;
  beforeAll(async () => {
    vi.stubEnv('VITE_GOOGLE_CLIENT_ID', CLIENT);
    App = (await import('../src/App.jsx')).default;
  });
  beforeEach(() => {
    sessionStorage.clear();
    clearDriveToken();
    window.history.replaceState(null, '');
    localStorage.setItem('cp.settings.v1', JSON.stringify({ region: 'CL', lang: 'es' }));
    localStorage.setItem('cp.user.v1', JSON.stringify({ provider: 'local', name: 'Ana', email: '' }));
    localStorage.setItem('cp.company.v1', JSON.stringify({ name: 'Aurora', proName: 'Ana Ruiz', phone: '', email: '' }));
    localStorage.setItem('cp.profile.v1', JSON.stringify({ onboarded: true, drive: false }));
  });
  afterEach(() => h?.unmount());
  const openAjustes = async () => {
    h = createHost(App);
    await h.mount();
    await click(h.tab('Ajustes'));
    for (let i = 0; i < 200 && !q('settings-view'); i += 1) await flush(25);
  };
  const openDiag = async () => {
    await click(q('settings-ops-summary'));
    await click(q('settings-diag-summary'));
  };
  const OFF = /\bborder\b|text-white|font-bold|tracking-wide|text-\[1[01]px\]|bg-gray/;

  it('starts CLOSED: Ajustes keeps its three closed accordions, the diagnostics row lives inside Operaciones and opens only on a tap', async () => {
    await openAjustes();
    expect(q('settings-ops').open).toBe(false);
    expect(q('settings-ops').contains(q('settings-diag'))).toBe(true); // no 4th top-level header: the initial screen stays as quiet as before
    await click(q('settings-ops-summary'));
    const row = q('settings-diag-summary');
    expect(row.textContent).toBe('Diagnóstico técnico (sin datos personales)');
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(row.className).toContain('min-h-[44px]');
    expect(row.className).not.toMatch(OFF);
    expect(q('diag-preview')).toBeNull();
    expect(q('diag-copy')).toBeNull();
    await click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(q('diag-preview')).not.toBeNull();
    await click(row);
    expect(q('diag-preview')).toBeNull(); // a second tap folds it again
  });

  it('opened: an honest one-liner, the EXACT report as a preview, "Copiar diagnóstico" and "Limpiar registro" (44 px, OLED)', async () => {
    recordDiagnostic({ type: 'sync', code: 'http_503', area: 'drive.pull' });
    await openAjustes();
    await openDiag();
    expect(q('diag-note').textContent).toBe(DICT.es['diag.note']);
    expect(q('diag-note').textContent).toMatch(/automáticamente/);
    const expected = buildDiagnosticReport({ appVersion: BUILD_LABEL, lang: 'es', region: 'CL' });
    expect(q('diag-preview').textContent).toBe(expected);
    expect(q('diag-preview').textContent).toContain('http_503');
    for (const id of ['diag-copy', 'diag-clear']) {
      expect(q(id).className, id).toContain('min-h-[44px]');
      expect(q(id).className, id).not.toMatch(OFF);
    }
    expect(q('diag-copy').textContent).toBe('Copiar diagnóstico');
    expect(q('diag-clear').textContent).toBe('Limpiar registro');
    expect(q('diag-preview').className).not.toMatch(OFF);
    expect(q('diag-note').className).not.toMatch(OFF);
  });

  it('copy puts exactly the previewed text on the clipboard and says so; clear empties the ring and the preview', async () => {
    recordDiagnostic({ type: 'error', code: 'boom_1' });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await openAjustes();
    await openDiag();
    const shown = q('diag-preview').textContent;
    await click(q('diag-copy'));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(shown);
    expect(q('diag-copy').textContent).toBe('Copiado');
    await click(q('diag-clear'));
    expect(localStorage.getItem(BLACKBOX_KEY)).toBeNull();
    expect(q('diag-preview').textContent).toContain('Sin incidentes técnicos registrados');
    expect(q('diag-preview').textContent).not.toContain('boom_1');
  });

  it('a clipboard that refuses says so quietly (no throw); a lone cleared ring still offers both buttons', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('denied');
    });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await openAjustes();
    await openDiag();
    await click(q('diag-copy'));
    expect(q('diag-copy').textContent).toBe(DICT.es['diag.copyFail']);
  });

  it('the new texts exist in the 6 languages, distinct from Spanish; the screen never sends anything by itself', () => {
    for (const key of ['settings.diag', 'diag.note', 'diag.copy', 'diag.copied', 'diag.clear', 'diag.copyFail']) {
      for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de']) expect(typeof DICT[lang][key], `${lang} ${key}`).toBe('string');
      for (const lang of ['en', 'pt', 'fr', 'it', 'de']) expect(DICT[lang][key], `${lang} ${key}`).not.toBe(DICT.es[key]);
    }
    expect(DICT.es['settings.diag']).toBe('Diagnóstico técnico (sin datos personales)');
    const view = read('src/components/SettingsView.jsx');
    expect(view).toMatch(/buildDiagnosticReport\(/);
    expect(view).toMatch(/clearDiagnostics\(\)/);
    expect(view).not.toMatch(/mailto:|sendBeacon|fetch\(/);
  });
});
