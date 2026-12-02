// @vitest-environment happy-dom
// Sprint 19, Lote 19A: field resilience. Four shields, tested against the REAL modules and components:
//   1. manual expense entry, 100 % offline (no Gemini key, no network): "+ Gasto" in the Gastos sheet and the "Ingresar gasto sin boleta" shortcut of
//      the receipt flow (before AND after the key request), ONE shared sheet on the app's own NumberPad;
//   2. a soft, non-blocking duplicate check (same day + same amount) across manual / voice / receipt channels, through ConfirmSheet;
//   3. natural offline voice (1st person, no "gasto") + the multi-amount guard (never a silent loss) + "no, mejor no";
//   4. three silent data failures: regional numeric strings, QuotaExceeded in saveWorkers, a price above MAX_PRICE dropped by the pad.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { I18nProvider } from '../src/lib/i18n.jsx';
import ProjectWorkspace from '../src/components/ProjectWorkspace.jsx';
import NumberPad from '../src/components/workspace/NumberPad.jsx';
import ToastHost from '../src/components/workspace/ToastHost.jsx';
import { DICT } from '../src/lib/dict.js';
import { coerceNumber, sanitizeNumericText } from '../src/lib/sanitize.js';
import { MAX_PRICE } from '../src/lib/pricing.js';
import { padInit, padReduce, padValue } from '../src/lib/numpad.js';
import { dayOf, findSameDayExpense, normalizeExpenses } from '../src/lib/ledger.js';
import { buildManualExpense } from '../src/lib/workspaceModel.js';
import { applyCopilotAction, parseDirectVoiceAction, voiceVerdict } from '../src/lib/copilotActions.js';
import { createGeminiCopilot } from '../src/lib/copilot.js';
import { loadWorkers, saveWorkers } from '../src/lib/workers.js';
import { projectStore } from '../src/lib/projectStore.js';
import { newProject, toDayString } from '../src/lib/projects.js';
import { setSimulatedPro } from '../src/lib/pro.js';
import { clearGeminiKey } from '../src/lib/geminiKey.js';
import { resetToasts } from '../src/lib/notify.js';
import { resetRegistry } from '../src/lib/priceRegistry.js';
import { q, click, flush, typeInto } from './helpers/appHarness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const read = (rel) => readFileSync(resolve(process.cwd(), rel), 'utf8');
const NOW = new Date(2026, 10, 11, 12, 0, 0).getTime();
const TODAY = dayOf(Date.now());

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('4a. sanitizeNumericText: regional separators are read, not corrupted', () => {
  it('"1.250,50" -> 1250.5, "12.500" -> 12500, "1e9" -> 1000000000 (never 19)', () => {
    expect(sanitizeNumericText('1.250,50')).toBe('1250.50');
    expect(sanitizeNumericText('1,250.50')).toBe('1250.50');
    expect(sanitizeNumericText('12.500')).toBe('12500');
    expect(sanitizeNumericText('12,500')).toBe('12500');
    expect(sanitizeNumericText('1.250.000')).toBe('1250000');
    expect(sanitizeNumericText('1,250,000')).toBe('1250000');
    expect(sanitizeNumericText('1e9')).toBe('1000000000');
    expect(sanitizeNumericText('2E3')).toBe('2000');
    expect(coerceNumber('1.250,50', { min: 0, max: MAX_PRICE })).toBe(1250.5);
    expect(coerceNumber('12.500', { min: 0, max: MAX_PRICE })).toBe(12500);
    expect(coerceNumber('1e9', { min: 0, max: MAX_PRICE })).toBe(1e9);
    expect(coerceNumber('1e12', { min: 0, max: MAX_PRICE })).toBeNull(); // over the cap: refused, not mangled into 112
  });

  it('what already worked keeps working (decimal marks, junk, full-width digits, 12-char cap, sign dropped)', () => {
    expect(sanitizeNumericText('12,5abc')).toBe('12.5');
    expect(sanitizeNumericText('1.2.3')).toBe('1.23');
    expect(sanitizeNumericText('<script>alert(1)</script>')).toBe('1');
    expect(sanitizeNumericText('-5; DROP TABLE')).toBe('5');
    expect(sanitizeNumericText('１２３')).toBe('123');
    expect(sanitizeNumericText('1.239', 2)).toBe('1.23');
    expect(sanitizeNumericText('0.500')).toBe('0.50');
    expect(sanitizeNumericText('7.5', 0)).toBe('7');
    expect(sanitizeNumericText('9'.repeat(40)).length).toBeLessThanOrEqual(12);
    expect(sanitizeNumericText('')).toBe('');
    expect(sanitizeNumericText(null)).toBe('');
    expect(sanitizeNumericText('1e')).toBe('1');
    expect(sanitizeNumericText('1e999')).not.toBe('Infinity');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('4b. saveWorkers: a full storage is reported, never swallowed', () => {
  const failing = (err) => {
    const real = window.localStorage;
    return new Proxy(real, {
      get: (target, prop) => (prop === 'setItem' ? () => { throw err; } : typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop]),
    });
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('QuotaExceededError -> projectStore.reportDegraded(err), the list still comes back, nothing is thrown', () => {
    const spy = vi.spyOn(projectStore, 'reportDegraded').mockImplementation(() => {});
    const quota = Object.assign(new Error('full'), { name: 'QuotaExceededError', code: 22 });
    vi.stubGlobal('localStorage', failing(quota));
    let out;
    expect(() => {
      out = saveWorkers([{ id: 'w1abcd', name: 'Pedro' }]);
    }).not.toThrow();
    expect(out).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe(quota);
  });

  it('a blocked storage (SecurityError) is reported too; a healthy write reports nothing', () => {
    const spy = vi.spyOn(projectStore, 'reportDegraded').mockImplementation(() => {});
    vi.stubGlobal('localStorage', failing(Object.assign(new Error('blocked'), { name: 'SecurityError' })));
    expect(() => saveWorkers([{ id: 'w2abcd', name: 'Luis' }])).not.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
    spy.mockClear();
    saveWorkers([{ id: 'w3abcd', name: 'Ana' }]);
    expect(spy).not.toHaveBeenCalled();
    expect(loadWorkers().some((w) => w.name === 'Ana')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('4c. NumberPad: a price above MAX_PRICE is never dropped in silence', () => {
  const type = (digits, state = padInit(null, 2)) => [...digits].reduce((s, d) => padReduce(s, { type: 'digit', digit: d }), state);

  it('padReduce refuses the digit that would pass MAX_PRICE, so what is shown is always an applicable value', () => {
    const edge = type('1000000000');
    expect(padValue(edge)).toBe(MAX_PRICE);
    expect(type('0', edge).text).toBe('1000000000'); // one more digit: refused
    const nine = type('9999999999');
    expect(nine.text).toBe('999999999'); // the 10th nine would be 9.99e9 > MAX_PRICE
    expect(padValue(nine)).toBe(999999999);
    expect(padValue(padReduce(padReduce(edge, { type: 'dot' }), { type: 'digit', digit: '5' }))).toBe(MAX_PRICE); // 1000000000.5 is over too
  });

  let host;
  let root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('the component says so quietly (pad-limit) and keeps applying the last valid value', async () => {
    const onChange = vi.fn();
    const onEmpty = vi.fn();
    await act(async () => root.render(React.createElement(I18nProvider, { lang: 'es', regionCode: 'CL' }, React.createElement(NumberPad, { title: 'Precio', value: null, decimals: 2, onChange, onEmpty, onClose: () => {} }))));
    for (const d of '100000000') await click(q(`pad-${d}`));
    expect(q('pad-limit')).toBeNull();
    await click(q('pad-0')); // 1.000.000.000 = MAX_PRICE: allowed
    expect(q('pad-limit')).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith(MAX_PRICE);
    await click(q('pad-0')); // one more: refused, and said
    expect(q('pad-limit')).not.toBeNull();
    expect(q('pad-limit').textContent).toMatch(/1\.000\.000\.000/);
    expect(q('pad-display').getAttribute('data-value')).toBe('1000000000');
    expect(onChange).toHaveBeenLastCalledWith(MAX_PRICE);
    expect(onEmpty).not.toHaveBeenCalled();
    await click(q('pad-back'));
    expect(q('pad-limit')).toBeNull(); // any accepted key clears the notice
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('2a. findSameDayExpense: ONE pure detector, same day + same amount, nothing else', () => {
  const at = new Date(2026, 10, 11, 9, 30).getTime();
  const list = [
    { id: 'e1', at, date: '2026-11-11', amount: 12500, supplier: 'Sodimac' },
    { id: 'e2', at, amount: 3000, supplier: '' }, // no printed date: the day it was registered counts
    { id: 'e3', at, date: '2026-11-10', amount: 777 },
  ];
  it('matches the same day and amount, whatever the shop', () => {
    expect(findSameDayExpense(list, { amount: 12500, date: '2026-11-11' })?.id).toBe('e1');
    expect(findSameDayExpense(list, { amount: 12500, date: '2026-11-11', supplier: 'Otro' })?.id).toBe('e1');
    expect(findSameDayExpense(list, { amount: 3000, at })?.id).toBe('e2'); // by registration day
    expect(findSameDayExpense(list, { amount: 3000, date: '2026-11-11' })?.id).toBe('e2');
  });
  it('tolerance is 0.005; another day or another amount is not a duplicate', () => {
    expect(findSameDayExpense(list, { amount: 12500.005, date: '2026-11-11' })?.id).toBe('e1');
    expect(findSameDayExpense(list, { amount: 12500.01, date: '2026-11-11' })).toBeNull();
    expect(findSameDayExpense(list, { amount: 12500, date: '2026-11-12' })).toBeNull();
    expect(findSameDayExpense(list, { amount: 777, date: '2026-11-11' })).toBeNull();
  });
  it('junk in, null out; it never reads a clock', () => {
    for (const bad of [null, undefined, {}, { amount: 0, date: '2026-11-11' }, { amount: NaN, date: '2026-11-11' }, { amount: -5, date: '2026-11-11' }, { amount: 12500 }, { amount: 12500, date: 'ayer' }]) {
      expect(findSameDayExpense(list, bad)).toBeNull();
    }
    expect(findSameDayExpense(null, { amount: 1, date: '2026-11-11' })).toBeNull();
    expect(findSameDayExpense([null, 5, 'x'], { amount: 1, date: '2026-11-11' })).toBeNull();
    const src = read('src/lib/ledger.js');
    const from = src.indexOf('export function findSameDayExpense');
    const body = src.slice(from, src.indexOf('\n}\n', from));
    expect(body).not.toMatch(/Date\.now|new Date\(\)/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('1a. buildManualExpense: the same normalized path as a scanned receipt', () => {
  const ctx = { currency: 'CLP', digits: 0, now: NOW };
  it('a typed expense is a normal expense: id, at, date (today by default), amount, supplier, category, project context after saving', () => {
    const raw = buildManualExpense({ amount: 12500, description: '  Cemento  ', supplier: ' Sodimac ' }, ctx);
    const [e] = normalizeExpenses([raw]);
    expect(e).toMatchObject({ amount: 12500, description: 'Cemento', supplier: 'Sodimac', category: 'other', date: dayOf(NOW), at: NOW, currency: 'CLP' });
    expect(e.id).toMatch(/^[a-z0-9]{4,24}$/);
  });
  it('an explicit valid date wins; a broken one falls back to today; empty text is allowed (the caller names it)', () => {
    expect(buildManualExpense({ amount: 10, date: '2026-10-01' }, ctx).date).toBe('2026-10-01');
    expect(buildManualExpense({ amount: 10, date: 'mañana' }, ctx).date).toBe(dayOf(NOW));
    expect(buildManualExpense({ amount: 10 }, ctx).description).toBe('');
  });
  it('NaN, 0, negative, null, strings and absurd amounts build nothing', () => {
    for (const amount of [NaN, 0, -1, null, undefined, '12', Infinity, 1e13]) expect(buildManualExpense({ amount, description: 'x' }, ctx), String(amount)).toBeNull();
    expect(buildManualExpense(null, ctx)).toBeNull();
  });
  it('script-looking text is sanitized and long text is cut to the ledger limits', () => {
    const e = normalizeExpenses([buildManualExpense({ amount: 5, description: '<b>Clavos</b>'.repeat(30), supplier: 'x'.repeat(200) }, ctx)])[0];
    expect(e.description).not.toMatch(/[<>]/);
    expect(e.description.length).toBeLessThanOrEqual(120);
    expect(e.supplier.length).toBeLessThanOrEqual(60);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('3. offline voice: 1st person, no word "gasto", multi-amount guard, natural cancel', () => {
  const silva = newProject({ regionCode: 'CL', name: 'Casa Silva', client: 'Ana', now: NOW });
  const p = (text, extra = {}) => parseDirectVoiceAction(text, { projects: [silva], activeProjectId: silva.id, now: NOW, reminders: [], ...extra });
  const exp = (amount, description) => ({ type: 'add_expense', projectId: silva.id, amount, description });

  it('understands how the crew really talks (es)', () => {
    expect(p('anoto 15 mil de cemento')).toEqual(exp(15000, 'cemento'));
    expect(p('registro 12 mil en arena')).toEqual(exp(12000, 'arena'));
    expect(p('agrego un gasto de 8 mil')).toEqual(exp(8000, 'Gasto'));
    expect(p('gasté 5000 en clavos')).toEqual(exp(5000, 'clavos'));
    expect(p('gaste 5000 en clavos')).toEqual(exp(5000, 'clavos')); // speech-to-text often drops the accent
    expect(p('pagué 20 mil de flete')).toEqual(exp(20000, 'flete'));
    expect(p('compré 15 mil en fierro')).toEqual(exp(15000, 'fierro'));
    expect(p('registra 5000 de cemento')).toEqual(exp(5000, 'cemento'));
    expect(p('Anoto 1,5 millones en el anticipo del terreno')).toEqual(exp(1500000, 'el anticipo del terreno'));
  });
  it('the amount-only fallback name follows the language asked; en / it work too', () => {
    expect(p('agrego un gasto de 8 mil', { lang: 'en' })).toEqual(exp(8000, 'Expense'));
    expect(p('aggiungo una spesa di 8 mila', { lang: 'it' })).toEqual(exp(8000, 'Spesa'));
    expect(p('I spent 5000 on nails')).toEqual(exp(5000, 'nails'));
    expect(p('ho speso 5000 per chiodi')).toEqual(exp(5000, 'chiodi'));
  });
  it('the old phrases and the neighbours keep their meaning', () => {
    expect(p('agrega gasto de 25000 en cemento')).toEqual(exp(25000, 'cemento'));
    expect(p('anota en la bitácora que gasté 5000 en clavos')).toMatchObject({ type: 'add_log' });
    expect(p('anota 5 minutos de retraso')).toBeNull();
    expect(p('anoto 3 bolsas de cemento')).toBeNull(); // 3 is a quantity: never a $3 expense
    expect(p('gasté mucho en clavos')).toBeNull();
    expect(p('registro 12 mil')).toBeNull(); // nothing says what it is
    expect(p('compré cemento')).toBeNull();
  });
  it('2+ different amounts in one sentence: NOTHING is created, a controlled signal says so', () => {
    for (const q2 of ['registra gasto de 12 mil en cemento y 8 mil en clavos', 'gasté 5000 en clavos y 3000 en cemento', 'anoto 15 mil de cemento, 8000 de arena', 'pagué 20 mil de flete y $4.500 de peaje', 'compré 15 mil en fierro y 2 millones en un camión', 'gasté 5000 en clavos $300']) {
      const got = p(q2);
      expect(got, q2).toMatchObject({ type: 'multi_amount' });
      expect(got.amounts.length, q2).toBeGreaterThanOrEqual(2);
      expect(new Set(got.amounts).size, q2).toBe(got.amounts.length);
    }
    expect(p('registra gasto de 12 mil en cemento y 8 mil en clavos').amounts).toEqual([12000, 8000]);
  });
  it('not a second amount: quantities, the same amount said twice, dates', () => {
    expect(p('gasté 5000 en 2 camiones de arena')).toEqual(exp(5000, '2 camiones de arena'));
    expect(p('gasté 5000 en 3 bolsas y 2 sacos de cal')).toMatchObject({ type: 'add_expense', amount: 5000 });
    expect(p('gasté 12 mil en cemento, o sea 12000')).toMatchObject({ type: 'add_expense', amount: 12000 });
    expect(p('registra gasto de 5000 en cemento 2026-12-01')).toMatchObject({ type: 'add_expense', amount: 5000 });
  });
  it('an applied voice expense still goes through the real ledger (the card = what is stored)', () => {
    const a = p('anoto 15 mil de cemento');
    const out = applyCopilotAction({ projects: [silva], reminders: [] }, a, { now: NOW, activeProjectId: silva.id, lang: 'es' });
    expect(out.ok).toBe(true);
    expect(out.projects[0].expenses[0]).toMatchObject({ amount: 15000, description: 'cemento', date: dayOf(NOW) });
  });
  it('voiceVerdict: "mejor no" / "no, mejor no" cancel; digits, longer phrases and unrelated words never do', () => {
    expect(voiceVerdict('mejor no')).toBe('no');
    expect(voiceVerdict('no, mejor no')).toBe('no');
    expect(voiceVerdict('No, mejor no.')).toBe('no');
    expect(voiceVerdict('no gracias')).toBe('no');
    expect(voiceVerdict('Sí.')).toBe('yes');
    expect(voiceVerdict('sí 5000')).toBeNull();
    expect(voiceVerdict('no, mejor 5000')).toBeNull();
    expect(voiceVerdict('mejor')).toBeNull();
    expect(voiceVerdict('no, mejor no te lo pedí ayer')).toBeNull();
    expect(voiceVerdict('')).toBeNull();
  });
  it('copilotActions.js stays pure: no clock, no network, no storage, no UI', () => {
    const src = read('src/lib/copilotActions.js');
    expect(src).not.toMatch(/Date\.now\(|new Date\(\)|fetch\(|localStorage|sessionStorage|indexedDB|document\.|window\.|Math\.random/);
    expect([...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1])).toEqual(['./ledger.js', './projects.js', './sanitize.js']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('3b. Copilot: multi-amount warning + soft duplicate note, no key and no network needed', () => {
  const silva = newProject({ regionCode: 'CL', name: 'Casa Silva', client: 'Ana', now: NOW });
  const withExpense = { ...silva, expenses: normalizeExpenses([{ id: 'ex01abcd', at: NOW, date: dayOf(NOW), amount: 15000, description: 'cemento' }]) };
  const ask = (text, project, lang = 'es') => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    });
    const copilot = createGeminiCopilot({ getKey: () => '', fetchImpl, now: () => NOW, getActionScope: () => ({ projects: [project], activeProjectId: project.id, reminders: [] }) });
    return copilot(text, { lang }).then((out) => ({ out, fetchImpl }));
  };
  it('a multi-amount dictation answers with a "one expense at a time" text and proposes nothing', async () => {
    const { out, fetchImpl } = await ask('registra gasto de 12 mil en cemento y 8 mil en clavos', silva);
    expect(out.proposedAction).toBeUndefined();
    expect(out.source).toBe('local');
    expect(out.text).toMatch(/un gasto a la vez/i);
    expect(out.text).toMatch(/12\.000/);
    expect(out.text).toMatch(/8\.000/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await ask('I spent 5000 on nails and 3000 on cement', silva, 'en')).out.text).toMatch(/one expense at a time/i);
  });
  it('a single natural dictation becomes a card at once, offline', async () => {
    const { out, fetchImpl } = await ask('anoto 15 mil de cemento', silva);
    expect(out.proposedAction).toMatchObject({ type: 'add_expense', amount: 15000, description: 'cemento' });
    expect(out.text).not.toMatch(/ya existe/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('the same amount on the same day: the card still comes (not blocking) but the text warns', async () => {
    const { out } = await ask('anoto 15 mil de cemento', withExpense);
    expect(out.proposedAction).toMatchObject({ type: 'add_expense', amount: 15000 });
    expect(out.text).toMatch(/ya existe un gasto por ese monto hoy/i);
    expect((await ask('anoto 16 mil de cemento', withExpense)).out.text).not.toMatch(/ya existe/i);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('1b. UI: manual expense, offline, no key — from the Gastos sheet and from the receipt shortcut', () => {
  let host;
  let root;
  let spy;
  let fetchSpy;
  const day = (o) => {
    const d = new Date();
    d.setDate(d.getDate() + o);
    return toDayString(d);
  };
  const base = (extra = {}) => ({ ...newProject({ regionCode: 'CL', name: 'Casa Pérez', client: 'Ana', startDate: day(-5), endDate: day(20) }), ...extra });
  function Harness({ initial }) {
    const [project, set] = useState(initial);
    spy.project = project;
    const setProject = (u) => set((pr) => (typeof u === 'function' ? u(pr) : u));
    const setDraft = (u) => set((pr) => ({ ...pr, draft: typeof u === 'function' ? u(pr.draft) : u }));
    return React.createElement(React.Fragment, null, React.createElement(ProjectWorkspace, { project, setProject, setDraft, photos: [null, null, null, null], setPhotos: () => {}, company: project.company, onBack: () => {}, onEdit: () => {}, onPro: () => {} }), React.createElement(ToastHost));
  }
  const mount = async (initial) => {
    await act(async () => root.render(React.createElement(I18nProvider, { lang: 'es', regionCode: 'CL' }, React.createElement(Harness, { initial }))));
    await flush();
  };
  const fill = async ({ amount = '12500', what = 'Cemento', supplier = '', date = '' } = {}) => {
    await typeInto(q('expense-amount'), amount);
    if (what) await typeInto(q('expense-desc'), what);
    if (supplier) await typeInto(q('expense-supplier'), supplier);
    if (date) await typeInto(q('expense-date'), date);
  };

  beforeEach(() => {
    localStorage.clear();
    clearGeminiKey(); // NO Gemini key
    resetToasts();
    resetRegistry();
    setSimulatedPro(true);
    spy = {};
    fetchSpy = vi.fn(async () => {
      throw new Error('no network');
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false); // NO connection
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearGeminiKey();
  });

  it('"+ Gasto" lives in the Gastos sheet (>= 44 px) and saves a normal expense: no key, no network, NumberPad only', async () => {
    await mount(base());
    await click(q('ws-expenses'));
    const add = q('exp-add');
    expect(add).not.toBeNull();
    expect(add.className).toContain('min-h-[44px]');
    expect(add.textContent).toMatch(/\+ Gasto/);
    await click(add);
    expect(q('expense-manual')).not.toBeNull();
    expect(q('ws-expenses-sheet')).toBeNull(); // the sheets do not stack: the form replaces the list
    const amount = q('expense-amount');
    expect(amount.readOnly).toBe(true); // readonly-numpad: the OS keyboard never opens
    expect(amount.getAttribute('inputmode')).toBe('none');
    expect(q('expense-manual').querySelector('input[type="number"]')).toBeNull();
    expect(q('expense-save').disabled).toBe(true); // nothing typed yet
    await fill({ amount: '12500', what: 'Cemento', supplier: 'Sodimac' });
    expect(q('expense-save').disabled).toBe(false);
    await click(q('expense-save'));
    expect(q('expense-manual')).toBeNull();
    expect(spy.project.expenses).toHaveLength(1);
    expect(spy.project.expenses[0]).toMatchObject({ amount: 12500, description: 'Cemento', supplier: 'Sodimac', category: 'other', date: TODAY, currency: 'CLP', projectId: spy.project.id });
    expect(typeof spy.project.expenses[0].at).toBe('number');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('without a description the expense is still saved (named "Gasto"); amounts with decimals follow the market digits', async () => {
    await mount(base());
    await click(q('ws-expenses'));
    await click(q('exp-add'));
    await fill({ amount: '8000', what: '' });
    await click(q('expense-save'));
    expect(spy.project.expenses[0]).toMatchObject({ amount: 8000, description: 'Gasto' });
  });

  it('a closed job offers no "+ Gasto"', async () => {
    await mount(base({ closedAt: Date.now() }));
    await click(q('ws-expenses'));
    expect(q('exp-add')).toBeNull();
  });

  it('the dock "Boleta IA" without a key shows the key request AND the shortcut; the shortcut opens the SAME sheet', async () => {
    await mount(base());
    await click(q('dock-scan'));
    expect(q('gemini-key-sheet')).not.toBeNull(); // the soft key request is still the first thing
    expect(q('receipt-sheet')).toBeNull();
    const shortcut = q('receipt-manual');
    expect(shortcut).not.toBeNull();
    expect(shortcut.className).toContain('min-h-[44px]');
    expect(shortcut.textContent).toMatch(/Ingresar gasto sin boleta/);
    await click(shortcut);
    expect(q('gemini-key-sheet')).toBeNull();
    expect(q('expense-manual')).not.toBeNull();
    await fill({ amount: '20000', what: 'Flete' });
    await click(q('expense-save'));
    expect(spy.project.expenses[0]).toMatchObject({ amount: 20000, description: 'Flete', date: TODAY });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('with a key the receipt sheet carries the same shortcut and it opens the same form', async () => {
    const { seedKey } = await import('./helpers/gemini.js');
    seedKey();
    await mount(base());
    await click(q('dock-scan'));
    expect(q('receipt-sheet')).not.toBeNull();
    await click(q('receipt-manual'));
    expect(q('receipt-sheet')).toBeNull();
    expect(q('expense-manual')).not.toBeNull();
  });

  it('ONE form: the sheet is defined once and both entries use it (no duplicated forms)', () => {
    const files = ['src/components/workspace/ExpensesBlock.jsx', 'src/components/ReceiptSheet.jsx', 'src/components/ProjectWorkspace.jsx'];
    const sources = files.map(read);
    expect(sources.join('\n').match(/data-testid="expense-manual"/g)).toHaveLength(1);
    expect(sources.join('\n').match(/testId="expense-amount"/g)).toHaveLength(1);
    expect(sources.join('\n')).not.toMatch(/type="number"/);
    expect(sources[1]).toContain('receipt-manual');
  });

  it('soft duplicate: same day + same amount asks through ConfirmSheet (not window.confirm); cancel keeps the form, "guardar igual" saves', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const seeded = base({ expenses: normalizeExpenses([{ id: 'ex01abcd', at: Date.now(), date: TODAY, amount: 12500, description: 'Cemento' }]) });
    await mount(seeded);
    await click(q('ws-expenses'));
    await click(q('exp-add'));
    await fill({ amount: '12500', what: 'Cemento otra vez' });
    await click(q('expense-save'));
    expect(q('confirm-sheet')).not.toBeNull();
    expect(q('confirm-sheet-message').textContent).toBe('Ya existe un gasto por ese monto hoy — ¿guardar igual?');
    expect(spy.project.expenses).toHaveLength(1); // nothing yet
    await click(q('confirm-sheet-cancel'));
    expect(q('confirm-sheet')).toBeNull();
    expect(q('expense-manual')).not.toBeNull(); // one tap back to the form
    expect(spy.project.expenses).toHaveLength(1);
    await click(q('expense-save'));
    await click(q('confirm-sheet-ok'));
    expect(q('expense-manual')).toBeNull();
    expect(spy.project.expenses).toHaveLength(2);
    expect(spy.project.expenses.map((e) => e.amount)).toEqual([12500, 12500]);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('another amount or another day never asks', async () => {
    const seeded = base({ expenses: normalizeExpenses([{ id: 'ex01abcd', at: Date.now(), date: TODAY, amount: 12500, description: 'Cemento' }]) });
    await mount(seeded);
    await click(q('ws-expenses'));
    await click(q('exp-add'));
    await fill({ amount: '12600' });
    await click(q('expense-save'));
    expect(q('confirm-sheet')).toBeNull();
    expect(spy.project.expenses).toHaveLength(2);
    await click(q('ws-expenses'));
    await click(q('exp-add'));
    await fill({ amount: '12500', date: day(-1) });
    await click(q('expense-save'));
    expect(q('confirm-sheet')).toBeNull(); // 12.500 yesterday is not "today"
    expect(spy.project.expenses).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('i18n: every new key exists in the six languages with the same placeholders', () => {
  const KEYS = ['exp.manual.add', 'exp.manual.title', 'exp.manual.shortcut', 'exp.manual.what', 'exp.manual.save', 'exp.dup.today', 'exp.dup.day', 'exp.dup.confirm', 'ws.pad.max'];
  it('es / en / pt / fr / it / de', () => {
    for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de']) {
      for (const k of KEYS) expect(typeof DICT[lang][k], `${lang}:${k}`).toBe('string');
    }
    for (const lang of ['en', 'pt', 'fr', 'it', 'de']) {
      for (const k of KEYS) expect(DICT[lang][k].match(/\{\w+\}/g)?.sort(), `${lang}:${k}`).toEqual(DICT.es[k].match(/\{\w+\}/g)?.sort());
    }
    expect(DICT.es['exp.dup.today']).toBe('Ya existe un gasto por ese monto hoy — ¿guardar igual?');
  });
});

describe('OLED / zero-stress: the new UI never uses the forbidden classes', () => {
  it('no text-white, font-bold, tracking-wide, text-[10px]/[11px], window.confirm in the touched UI', () => {
    for (const f of ['src/components/workspace/ExpensesBlock.jsx', 'src/components/ReceiptSheet.jsx']) {
      const src = read(f);
      expect(src, f).not.toMatch(/text-white|font-bold|tracking-wide|text-\[1[01]px\]|window\.confirm/);
    }
  });
});
