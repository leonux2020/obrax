// @vitest-environment happy-dom
// Sprint 17 / Lote 17A (P0): (1) a failing storage is NEVER silent: projectStore reports the degradation (IndexedDB -> memory, or a localStorage write that did not
// stick) and App.jsx keeps a one-row banner on screen with a direct way to Settings; (2) ONE pure number parser (ledger.js parseMoneyNumber) shared by toAmount and by the
// normalizers of expenses / payments / advances: "1.250,50", "1,250.50", "12,5", "$1.250,50", "-407.250" keep their exact value instead of becoming 1.25 or vanishing.
import { act } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createFakeDrive } from './helpers/fakeDrive.js';
import { CLIENT, q, flush, click, installFakeGoogle, createHost, createProjectViaDraft } from './helpers/appHarness.js';
import { clearDriveToken, setDriveToken } from '../src/lib/driveToken.js';
import { createProjectStore, isQuotaError } from '../src/lib/projectStore.js';
import { normalizeAdvances, normalizeExpenses, normalizePayments, parseMoneyNumber, toAmount } from '../src/lib/ledger.js';
import { newProject } from '../src/lib/projects.js';
import { DICT } from '../src/lib/dict.js';

const read = (rel) => readFileSync(resolve(process.cwd(), rel), 'utf8');
const quota = () => Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError', code: 22 });
const job = (name = 'Quincho') => newProject({ regionCode: 'CL', name });

/** An IndexedDB-like backend over a Map; `failWith` makes the next operations throw. */
function disk(failWith = null) {
  const rows = new Map();
  const be = {
    kind: 'indexeddb',
    failWith,
    getAll: async () => {
      if (be.failWith) throw be.failWith;
      return [...rows.values()];
    },
    put: async (p) => {
      if (be.failWith) throw be.failWith;
      rows.set(p.id, p);
    },
    remove: async (id) => {
      if (be.failWith) throw be.failWith;
      rows.delete(id);
    },
    rows,
  };
  return be;
}

// ---- 1. projectStore: the degradation is reported ------------------------------------------------------------------------------------------------
describe('projectStore: a failing IndexedDB is reported, never silent', () => {
  it('healthy at the start: kind indexeddb, not degraded, no reason', () => {
    const store = createProjectStore(disk());
    expect(store.getStatus()).toEqual({ kind: 'indexeddb', degraded: false, reason: '' });
  });

  it('QuotaExceededError on put: the status becomes { kind: memory, degraded: true, reason: quota } and onStorageDegraded fires once with it', async () => {
    const seen = [];
    const be = disk();
    const store = createProjectStore(be, { onStorageDegraded: (s) => seen.push(s) });
    await store.save(job('Uno'));
    expect(seen).toEqual([]);
    be.failWith = quota();
    await store.save(job('Dos'));
    expect(store.getStatus()).toEqual({ kind: 'memory', degraded: true, reason: 'quota' });
    expect(seen).toEqual([{ kind: 'memory', degraded: true, reason: 'quota' }]);
    await store.save(job('Tres')); // already degraded: no second alarm
    expect(seen).toHaveLength(1);
  });

  it('any other failure is degraded too, with reason "error" (also on load and on remove)', async () => {
    for (const run of [(s) => s.save(job()), (s) => s.load(), (s) => s.remove('abc')]) {
      const store = createProjectStore(disk(new Error('boom')));
      await run(store);
      expect(store.getStatus()).toEqual({ kind: 'memory', degraded: true, reason: 'error' });
    }
  });

  it('the save does not throw (the app keeps working in memory) and the memory copy is what load() returns', async () => {
    const be = disk(quota());
    const store = createProjectStore(be);
    const saved = await store.save(job('Sofía'));
    expect(saved.draft.project.name).toBe('Sofía');
    expect((await store.load()).map((p) => p.draft.project.name)).toEqual(['Sofía']);
    expect(be.rows.size).toBe(0); // nothing reached the disk: that is exactly what the banner says
  });

  it('subscribe notifies the listeners (and stops after unsubscribe); a throwing listener never breaks the store', async () => {
    const be = disk();
    const store = createProjectStore(be);
    const a = vi.fn();
    const off = store.subscribe(a);
    store.subscribe(() => {
      throw new Error('bad listener');
    });
    be.failWith = quota();
    await expect(store.save(job())).resolves.toBeTruthy();
    expect(a).toHaveBeenCalledTimes(1);
    off();
    const b = disk();
    const second = createProjectStore(b);
    const c = vi.fn();
    second.subscribe(c)();
    b.failWith = quota();
    await second.save(job());
    expect(c).not.toHaveBeenCalled();
  });

  it('reportDegraded: a localStorage write that did not stick marks the store degraded (reason local, kind unchanged) and the first reason wins', async () => {
    const store = createProjectStore(disk());
    const seen = [];
    store.subscribe(() => seen.push(store.getStatus()));
    store.reportDegraded('local');
    expect(store.getStatus()).toEqual({ kind: 'indexeddb', degraded: true, reason: 'local' });
    store.reportDegraded(quota()); // already degraded: nothing changes, nobody is called again
    expect(store.getStatus().reason).toBe('local');
    expect(seen).toHaveLength(1);
  });

  it('reportDegraded accepts an error: a quota error is "quota", anything else "error"; junk is "error"', () => {
    const a = createProjectStore(disk());
    a.reportDegraded(quota());
    expect(a.getStatus().reason).toBe('quota');
    const b = createProjectStore(disk());
    b.reportDegraded(new Error('x'));
    expect(b.getStatus().reason).toBe('error');
    const c = createProjectStore(disk());
    c.reportDegraded(undefined);
    expect(c.getStatus().reason).toBe('error');
  });

  it('a store that was built on memory because the device has no IndexedDB is the environment, not a failure: not degraded', () => {
    const store = createProjectStore(null);
    expect(store.getStatus()).toEqual({ kind: 'memory', degraded: false, reason: '' });
  });

  it('isQuotaError: DOMException name or code 22, the Firefox name, and nothing else', () => {
    expect(isQuotaError(quota())).toBe(true);
    expect(isQuotaError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe(true);
    expect(isQuotaError({ code: 22 })).toBe(true);
    expect(isQuotaError(new Error('x'))).toBe(false);
    expect(isQuotaError(null)).toBe(false);
    expect(isQuotaError('quota')).toBe(false);
  });
});

// ---- 2. the amounts ------------------------------------------------------------------------------------------------------------------------------
describe('parseMoneyNumber / toAmount: European, Latin and US formats', () => {
  const MATRIX = [
    // [input, expected]
    ['1.250,50', 1250.5],
    ['1,250.50', 1250.5],
    ['12,5', 12.5],
    ['12.5', 12.5],
    ['12,50', 12.5],
    ['12.50', 12.5],
    ['12.500', 12500], // three digits after ONE separator = thousands (money has at most 2 decimals)
    ['12,500', 12500],
    ['1.250', 1250],
    ['0.500', 0.5], // a leading zero group is a decimal, not thousands
    ['0,125', 0.125],
    ['1250.500', 1250.5], // a 4-digit head is not a thousands group
    ['1.250.500', 1250500],
    ['1,250,500', 1250500],
    ['1.250.500,75', 1250500.75],
    ['1,250,500.75', 1250500.75],
    ['1250,50', 1250.5],
    ['1250.50', 1250.5],
    ['1250', 1250],
    ['$1.250,50', 1250.5],
    ['$ 1,250.50', 1250.5],
    ['€1.250,50', 1250.5],
    ['1 250,50', 1250.5],
    ['1\u00a0250,50', 1250.5],
    [' 7 ', 7],
    ['-407.250', -407250],
    ['-1.250,50', -1250.5],
    ['-1,250.50', -1250.5],
    ['-12,5', -12.5],
    ['\u221212,5', -12.5], // the typographic minus
    ['+12,5', 12.5],
    ['0', 0],
    ['0,00', 0],
    ['-0', 0], // never a negative zero
    ['-0,00', 0],
    ['1e3', 1000],
    [5, 5],
    [-5, -5],
    [1250.5, 1250.5],
    [0, 0],
  ];
  for (const [input, expected] of MATRIX) {
    it(`${JSON.stringify(input)} -> ${expected}`, () => {
      expect(parseMoneyNumber(input)).toBe(expected);
      expect(toAmount(input)).toBe(expected);
    });
  }

  it('invalid input is null for the parser (never a guess) and 0 for toAmount, which never returns NaN', () => {
    for (const bad of ['', '   ', 'abc', '1.2.3', '1,2,3', '1.25,50.5', '--5', '5-', '1..5', '.', ',', '$', null, undefined, NaN, Infinity, -Infinity, {}, [], true]) {
      expect(parseMoneyNumber(bad), String(bad)).toBeNull();
      expect(toAmount(bad), String(bad)).toBe(0);
    }
  });

  it('toAmount keeps its old leniency for text with trailing junk ("12abc" is 12) without ever mistaking the format', () => {
    expect(toAmount('12abc')).toBe(12);
    expect(toAmount('1.250,50 CLP')).toBe(1250.5);
    expect(parseMoneyNumber('12abc')).toBeNull(); // the parser itself is strict
  });
});

describe('normalizers: the same parser for expenses, payments and advances; nothing disappears at a restore', () => {
  const ID = 'abc123';
  const exp = (amount, extra = {}) => normalizeExpenses([{ id: ID, amount, description: 'x', ...extra }])[0];
  const pay = (amount) => normalizePayments([{ id: ID, amount }])[0];
  const adv = (amount) => normalizeAdvances([{ id: ID, worker: 'Juan', amount }])[0];

  it('a formatted text amount is kept with its exact value (it used to be dropped, or read as 1.25)', () => {
    for (const [text, n] of [['1.250,50', 1250.5], ['1,250.50', 1250.5], ['12,5', 12.5], ['$1.250,50', 1250.5], ['12.500', 12500]]) {
      expect(exp(text)?.amount, text).toBe(n);
      expect(pay(text)?.amount, text).toBe(n);
      expect(adv(text)?.amount, text).toBe(n);
    }
  });

  it('native numbers are untouched and rounded to cents', () => {
    expect(exp(1250.5).amount).toBe(1250.5);
    expect(pay(100000).amount).toBe(100000);
    expect(exp(10.005).amount).toBe(10.01);
  });

  it('an expense may be negative (a refund / adjustment): "-407.250" stays -407250 and -5 stays -5; payments and advances are never negative or zero', () => {
    expect(exp('-407.250').amount).toBe(-407250);
    expect(exp('-1.250,50').amount).toBe(-1250.5);
    expect(exp(-5).amount).toBe(-5);
    expect(pay('-407.250')).toBeUndefined();
    expect(pay(-5)).toBeUndefined();
    expect(adv('-5')).toBeUndefined();
  });

  it('zero, junk and out-of-range amounts are still refused (and 0 is not an expense)', () => {
    for (const bad of ['0', 0, '0,00', 'abc', '', null, undefined, NaN, '1.2.3', '12abc', 1e13, '1e13']) {
      expect(exp(bad), String(bad)).toBeUndefined();
      expect(pay(bad), String(bad)).toBeUndefined();
    }
  });

  it('the optional fiscal numbers keep 0 as a real value and read the same formats (tax 0 of an exempt document; "1.250,50" net)', () => {
    const e = exp(1000, { taxAmount: '0', netAmount: '1.250,50', quantity: '2,5', unitPrice: '1.000' });
    expect(e).toMatchObject({ taxAmount: 0, netAmount: 1250.5, quantity: 2.5, unitPrice: 1000 });
  });

  it('a foreign expense reads its frozen base from a formatted text too', () => {
    const e = exp(0, { currencyOriginal: 'USD', amountOriginal: '1.250,50', exchangeRate: 2, amountBase: '2.501,00' });
    expect(e?.amountBase).toBe(2501);
  });

  it('ONE parser: ledger.js has a single number-reading function and the three helpers call it (no second regex of its own)', () => {
    const ledger = read('src/lib/ledger.js');
    expect(ledger.match(/export const parseMoneyNumber|export function parseMoneyNumber/g)).toHaveLength(1);
    for (const helper of ['const amount = ', 'const signedAmount = ', 'const amount0 = ']) {
      const at = ledger.indexOf(helper);
      expect(at, helper).toBeGreaterThan(-1);
      const body = ledger.slice(at, ledger.indexOf('\n};', at));
      expect(body, helper).toContain('parseMoneyNumber(');
      expect(body, helper).not.toMatch(/replace\(',', '\.'\)/);
    }
    const toAmountAt = ledger.indexOf('export const toAmount');
    expect(ledger.slice(toAmountAt, ledger.indexOf('\n};', toAmountAt))).toContain('parseMoneyNumber(');
  });
});

// ---- 3. the banner in App.jsx --------------------------------------------------------------------------------------------------------------------
describe('App.jsx: no blind catch on the project saves, and a banner when the storage fails', () => {
  const app = read('src/App.jsx');

  it('no projectStore.save / remove ends in a blind `.catch(() => {})` any more', () => {
    expect(app).not.toMatch(/projectStore\.(save|remove)\([^\n]*\)\.catch\(\(\) => \{\}\)/);
    expect(app).toContain('projectStore.reportDegraded');
    expect(app.match(/projectStore\.save\([\w.]+\)\.catch\(reportStoreFailure\)/g)).toHaveLength(7); // every fire-and-forget save reports a failure
    expect(app).toContain('projectStore.remove(id).catch(reportStoreFailure)');
    expect(app).toContain('const reportStoreFailure = (err) => projectStore.reportDegraded(err);'); // the shared handler really reports
  });

  it('the banner is one row, OLED (no border, no grey), with a 44 px button', () => {
    const at = app.indexOf('data-testid="storage-banner"');
    expect(at).toBeGreaterThan(-1);
    const row = app.slice(at - 200, at + 900);
    expect(row).toContain('role="alert"');
    expect(row).toContain('min-h-[44px]');
    expect(row).not.toMatch(/\bborder\b|bg-gray|bg-neutral-[0-9]/);
  });

  it('6 languages carry the two keys, translated (not the Spanish text)', () => {
    for (const lang of ['es', 'en', 'it', 'pt', 'fr', 'de']) {
      for (const key of ['storage.degraded', 'storage.degraded.action']) expect(DICT[lang][key], `${lang} ${key}`).toBeTruthy();
      if (lang !== 'es') for (const key of ['storage.degraded', 'storage.degraded.action']) expect(DICT[lang][key], `${lang} ${key}`).not.toBe(DICT.es[key]);
    }
  });

  describe('end to end', () => {
    let App;
    let drive;
    let h;
    beforeEach(async () => {
      vi.stubEnv('VITE_GOOGLE_CLIENT_ID', CLIENT);
      vi.resetModules(); // a fresh projectStore singleton per test: every test starts healthy
      App = (await import('../src/App.jsx')).default;
      localStorage.clear();
      sessionStorage.clear();
      clearDriveToken();
      drive = createFakeDrive();
      vi.stubGlobal('fetch', drive.fetchImpl);
      installFakeGoogle(drive);
      localStorage.setItem('cp.settings.v1', JSON.stringify({ region: 'CL', lang: 'es' }));
      localStorage.setItem('cp.user.v1', JSON.stringify({ provider: 'google', name: 'Ana', email: 'ana@example.com' }));
      localStorage.setItem('cp.company.v1', JSON.stringify({ name: 'Aurora' }));
      localStorage.setItem('cp.profile.v1', JSON.stringify({ onboarded: true, drive: true }));
      localStorage.setItem('cp.drive.linked.v1', '1');
      setDriveToken(drive.token, 3600);
    });
    afterEach(() => {
      h?.unmount();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      delete window.google;
    });

    it('healthy storage: no banner. When the store degrades (quota) the banner appears at once, says it is memory only, and its button leads to Settings', async () => {
      const { projectStore } = await import('../src/lib/projectStore.js');
      h = createHost(App);
      await h.mount();
      expect(q('storage-banner')).toBeNull();
      await act(async () => {
        projectStore.reportDegraded(quota());
      });
      await flush(20);
      const banner = q('storage-banner');
      expect(banner).not.toBeNull();
      expect(banner.getAttribute('role')).toBe('alert');
      expect(banner.textContent).toContain(DICT.es['storage.degraded']);
      const button = q('storage-banner-action');
      expect(button.textContent).toBe(DICT.es['storage.degraded.action']);
      await click(button);
      await flush(30);
      expect(q('settings-view')).not.toBeNull(); // straight to the place where the backup lives
      expect(q('storage-banner')).not.toBeNull(); // and it stays: only a restart clears a memory-only session
    });

    it('a deleted job whose tombstone could not be written to localStorage raises the banner (it would come back from the Drive backup)', async () => {
      const { projectStore } = await import('../src/lib/projectStore.js');
      const { TOMB_KEY } = await import('../src/lib/tombstones.js');
      h = createHost(App);
      await h.mount();
      expect(await createProjectViaDraft('Casa Sur')).toBe(true);
      await flush(300);
      const real = window.localStorage;
      vi.stubGlobal(
        'localStorage',
        new Proxy(real, {
          get: (target, key) => {
            if (key === 'setItem') {
              return (k, v) => {
                if (k === TOMB_KEY) throw quota();
                return target.setItem(k, v);
              };
            }
            const value = target[key];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        })
      );
      await click(q('ws-edit'));
      const del = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === DICT.es['proj.delete']);
      expect(del).toBeTruthy();
      await click(del);
      await click(q('confirm-sheet-ok'));
      await flush(60);
      expect(projectStore.getStatus().degraded).toBe(true);
      expect(q('storage-banner')).not.toBeNull();
    });
  });
});
