// @vitest-environment happy-dom
// Lote 17B: (1) the Post-Mortem tells the REAL profit (the tax collected belongs to the tax office), (2) the price pad can strip a double tax in one tap,
// (3) the Copilot understands spoken multipliers ("12 mil", "1,5 millones", "12k", "12 mila", "12 thousand") and never leaves them in the description.
import fs from 'node:fs';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../src/lib/i18n.jsx';
import NumberPad from '../src/components/workspace/NumberPad.jsx';
import SupplierPad from '../src/components/workspace/SupplierPad.jsx';
import PostMortem from '../src/components/PostMortem.jsx';
import { newProject } from '../src/lib/projects.js';
import { normalizeExpenses, normalizePayments, projectTaxReserve } from '../src/lib/ledger.js';
import { postMortem, stripTaxFromGross } from '../src/lib/postMortem.js';
import { applyCopilotAction, extractProposedAction, parseAmount, parseDirectVoiceAction } from '../src/lib/copilotActions.js';
import { DICT } from '../src/lib/dict.js';
import { click, q } from './helpers/appHarness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const NOW = Date.UTC(2026, 10, 10, 12);

/** A closed project of a market, with its tax typed (null = the market's official rate), what the client paid and what it cost. */
function proj(code, { tax = null, paid = 0, spent = 0, advance = 0 } = {}) {
  const p = newProject({ regionCode: code, mode: 'project', name: 'Quincho', now: NOW });
  return {
    ...p,
    closedAt: NOW,
    draft: { ...p.draft, finance: { ...p.draft.finance, tax } },
    payments: paid ? normalizePayments([{ id: 'pay1', amount: paid, at: NOW }]) : [],
    expenses: spent ? normalizeExpenses([{ id: 'exp1', amount: spent, at: NOW, description: 'Cemento' }]) : [],
    advances: advance ? [{ id: 'adv1', amount: advance, at: NOW, workerId: 'w1' }] : [],
  };
}

describe('postMortem: the real profit does not count the tax that is the tax office\'s', () => {
  it('119.000 collected with 19 % IVA and 50.000 spent: reserve 19.000, net profit 50.000, net margin 50 %', () => {
    const pm = postMortem(proj('CL', { paid: 119000, spent: 50000 }));
    expect(pm.taxReserve).toBe(19000);
    expect(pm.netCollected).toBe(100000);
    expect(pm.netProfit).toBe(50000);
    expect(pm.netMargin).toBe(50);
    // the older fields stay exactly as they were (they are what other readers use)
    expect(pm.collected).toBe(119000);
    expect(pm.profit).toBe(69000);
    expect(pm.margin).toBeCloseTo((69000 / 119000) * 100, 10);
  });
  it('the reserve is the ledger\'s own number (one formula): 22 % and a reduced 10 % too', () => {
    const it22 = proj('IT', { paid: 122000, spent: 20000 });
    expect(postMortem(it22).taxReserve).toBe(projectTaxReserve(it22));
    expect(postMortem(it22)).toMatchObject({ taxReserve: 22000, netCollected: 100000, netProfit: 80000, netMargin: 80 });
    const it10 = proj('IT', { tax: 10, paid: 110000, spent: 30000 });
    expect(postMortem(it10)).toMatchObject({ taxReserve: 10000, netCollected: 100000, netProfit: 70000, netMargin: 70 });
  });
  it('an exempt job (0 %): no reserve, net profit = profit, net margin = margin', () => {
    const pm = postMortem(proj('CL', { tax: 0, paid: 119000, spent: 50000 }));
    expect(pm.taxReserve).toBe(0);
    expect(pm.netCollected).toBe(119000);
    expect(pm.netProfit).toBe(pm.profit);
    expect(pm.netProfit).toBe(69000);
    expect(pm.netMargin).toBeCloseTo(pm.margin, 10);
  });
  it('worker advances are spent too; a loss stays a loss; nothing collected is 0 (never NaN / null)', () => {
    expect(postMortem(proj('CL', { paid: 119000, spent: 80000, advance: 20000 }))).toMatchObject({ spent: 100000, profit: 19000, netProfit: 0, netMargin: 0 });
    const loss = postMortem(proj('CL', { paid: 119000, spent: 130000 }));
    expect(loss.netProfit).toBe(-30000);
    expect(loss.netMargin).toBe(-30);
    const none = postMortem(proj('CL', { spent: 5000 }));
    expect(none).toMatchObject({ taxReserve: 0, netCollected: 0, netProfit: -5000, netMargin: 0 });
    expect(Number.isNaN(none.netMargin)).toBe(false);
    expect(postMortem({}).netProfit).toBe(0);
  });
  it('the rounding is to the cent', () => {
    const pm = postMortem(proj('IT', { paid: 100, spent: 0 })); // 100 collected at 22 %: 18.03 of tax
    expect(pm.taxReserve).toBe(18.03);
    expect(pm.netCollected).toBe(81.97);
    expect(pm.netProfit).toBe(81.97);
    expect(pm.netMargin).toBe(100);
  });
});

describe('stripTaxFromGross: shelf price -> net, to the money of the currency', () => {
  it('CLP (0 decimals): 11900 at 19 % is exactly 10000', () => {
    expect(stripTaxFromGross(11900, 19, 'CLP')).toBe(10000);
    expect(stripTaxFromGross(1000, 19, 'CLP')).toBe(840); // 840.336... -> no decimals in pesos
  });
  it('EUR (2 decimals): 122 at 22 % is 100, 100 is 81.97', () => {
    expect(stripTaxFromGross(122, 22, 'EUR')).toBe(100);
    expect(stripTaxFromGross(100, 22, 'EUR')).toBe(81.97);
    expect(stripTaxFromGross(10, 10, 'EUR')).toBe(9.09);
  });
  it('a number of decimals works instead of a currency; exempt / junk never changes or breaks the price', () => {
    expect(stripTaxFromGross(122, 22, 0)).toBe(100);
    expect(stripTaxFromGross(100, 22, 2)).toBe(81.97);
    expect(stripTaxFromGross(500, 0, 'EUR')).toBe(500);
    expect(stripTaxFromGross(12.345, 0, 'EUR')).toBe(12.345); // exempt: the price is returned untouched (not even rounded)
    expect(stripTaxFromGross(500, null, 'EUR')).toBe(500);
    expect(stripTaxFromGross(500, -5, 'EUR')).toBe(500);
    expect(stripTaxFromGross(500, NaN, 'EUR')).toBe(500);
    for (const bad of [0, -3, NaN, null, undefined, 'x', Infinity]) expect(stripTaxFromGross(bad, 19, 'EUR'), String(bad)).toBe(0);
  });
});

describe('parseAmount: spoken multipliers and regional formats', () => {
  it.each([
    ['12 mil', 12000],
    ['12,5 mil', 12500],
    ['12.5 mil', 12500],
    ['12k', 12000],
    ['12 k', 12000],
    ['12 mila', 12000],
    ['12 thousand', 12000],
    ['2 millones', 2000000],
    ['1,5 millones', 1500000],
    ['1.5 millones', 1500000],
    ['1,5 millón', 1500000],
    ['1,5 milioni', 1500000],
    ['1 milione', 1000000],
    ['1.5 million', 1500000],
    ['2 Millions', 2000000],
    ['$12 mil', 12000],
    ['12 MIL', 12000],
    ['0,5 mil', 500],
    ['1,1 mil', 1100],
    ['12.500 mil', 12500], // with a multiplier the lone separator is the decimal (12,5 x 1000), never a thousands group
    ['1.500 millones', 1500000],
  ])('%s -> %s', (text, n) => expect(parseAmount(text)).toBe(n));
  it.each([
    ['1.250,50', 1250.5],
    ['1,250.50', 1250.5],
    ['12,5', 12.5],
    ['12.500', 12500],
    ['12,555', 12555], // one separator + exactly 3 digits after a 1-3 digit head is the THOUSANDS group (same rule as ledger.parseMoneyNumber): never 12.555
    ['12.50', 12.5],
    ['25000', 25000],
    ['25.000', 25000],
    ['$1.250,50', 1250.5],
    ['0,5', 0.5],
  ])('%s -> %s (plain formats keep working)', (text, n) => expect(parseAmount(text)).toBe(n));
  it('numbers pass through; nothing that is not an amount is guessed', () => {
    expect(parseAmount(25000)).toBe(25000);
    expect(parseAmount(12.5)).toBe(12.5);
    for (const bad of ['', 'mil', 'k', 'abc', '12 mil mil', '12 milx', '1.2.3', '0 mil', '-12 mil', 0, -5, NaN, Infinity, null, undefined, {}, '1e3', '1000000000 millones']) {
      expect(parseAmount(bad), String(bad)).toBeNull();
    }
  });
  it('the Copilot\'s block carries "12 mil" as a string too', () => {
    const block = (o) => `<CUBRAX_ACTION>${JSON.stringify(o)}</CUBRAX_ACTION>`;
    expect(extractProposedAction(block({ type: 'add_expense', amount: '12 mil', description: 'Cemento' })).action).toEqual({ type: 'add_expense', amount: 12000, description: 'Cemento' });
  });
});

describe('direct voice commands: the multiplier is eaten with the number, never glued to the description', () => {
  const silva = { id: 'sil1', draft: { project: { name: 'Casa Silva' } }, expenses: [], logbook: [] };
  const bodega = { id: 'bod1', draft: { project: { name: 'Bodega Sur' } }, expenses: [], logbook: [] };
  const p = (text) => parseDirectVoiceAction(text, { projects: [silva, bodega], activeProjectId: bodega.id, now: NOW, reminders: [] });
  const expense = (amount, description, projectId = bodega.id) => ({ type: 'add_expense', projectId, amount, description });

  it.each([
    ['registra un gasto de 12 mil en cemento', expense(12000, 'cemento')],
    ['registra un gasto de 12,5 mil en cemento', expense(12500, 'cemento')],
    ['registra un gasto de 12k en cemento', expense(12000, 'cemento')],
    ['registra un gasto de 1,5 millones en cemento', expense(1500000, 'cemento')],
    ['registra un gasto de 2 millones de pesos en cemento', expense(2000000, 'cemento')],
    ['agrega gasto de 12 mil pesos en cemento en Casa Silva', expense(12000, 'cemento', silva.id)],
    ['registra una spesa di 12 mila in cemento', expense(12000, 'cemento')],
    ['aggiungi una spesa di 1,5 milioni per cemento', expense(1500000, 'cemento')],
    ['add an expense of 12 thousand for nails', expense(12000, 'nails')],
    ['add an expense of 1.5 million for steel', expense(1500000, 'steel')],
    ['registra gasto de 1.250,50 en clavos', expense(1250.5, 'clavos')],
    ['registra gasto de 12.500 en clavos', expense(12500, 'clavos')],
    ['registra gasto de 12,5 en clavos', expense(12.5, 'clavos')],
    ['agrega gasto de 12 mil euros en cemento', expense(12000, 'cemento')],
  ])('%s', (text, want) => {
    const got = p(text);
    expect(got).toEqual(want);
    expect(got.description).not.toMatch(/\b(?:mil|mila|thousand|k|millon|millones|milioni|million)\b/i);
  });
  it('a description that merely STARTS like a multiplier is kept (milímetros, kilos, miles)', () => {
    expect(p('registra un gasto de 5000 en milimetros de cable').description).toBe('milimetros de cable');
    expect(p('registra un gasto de 5000 en kilos de clavos').description).toBe('kilos de clavos');
    expect(p('registra un gasto de 12 mil en milanesas').description).toBe('milanesas');
  });
  it('removing an expense by amount understands the same words ("borra el gasto de 12 mil")', () => {
    const withExpense = { ...bodega, expenses: normalizeExpenses([{ id: 'exp1', amount: 12000, at: NOW, description: 'Cemento' }]) };
    const got = parseDirectVoiceAction('borra el gasto de 12 mil', { projects: [withExpense], activeProjectId: withExpense.id, now: NOW, reminders: [] });
    expect(got).toMatchObject({ type: 'remove_expense', projectId: withExpense.id, expenseId: 'exp1' });
  });
  it('"registra un pago de 1,5 millones" is not an action (payments are never written by voice); its number does read 1.500.000', () => {
    expect(p('registra un pago de 1,5 millones')).toBeNull();
    expect(parseAmount('1,5 millones')).toBe(1500000);
  });
  it('the proposal applies to the ledger with the spoken amount', () => {
    const action = p('registra un gasto de 12 mil en cemento');
    const out = applyCopilotAction({ projects: [bodega], reminders: [] }, action, { now: NOW });
    expect(out.ok).toBe(true);
    expect(out.projects[0].expenses[0]).toMatchObject({ amount: 12000, description: 'cemento' });
  });
});

describe('NumberPad: "Neto (sin IVA)" + one-tap "Quitar IVA"', () => {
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
  const render = async (props, { lang = 'es', regionCode = 'CL' } = {}) => {
    const seen = [];
    await act(async () => {
      root.render(h(I18nProvider, { lang, regionCode }, h(NumberPad, { title: 'Precio de Cemento', value: null, onChange: (n) => seen.push(n), onClose: () => {}, ...props })));
    });
    return seen;
  };
  const type = async (digits) => {
    for (const d of digits) await click(q(`pad-${d}`));
  };
  const adjustFor = (taxPct, currency, decimals) => ({
    label: `−${taxPct} % IVA`,
    apply: (v) => stripTaxFromGross(v, taxPct, currency ?? decimals),
  });

  it('CLP 19 %: 11900 + "Quitar IVA" -> 10000, applied at once and shown on the display', async () => {
    const seen = await render({ decimals: 0, note: 'Neto (sin IVA)', adjust: adjustFor(19, 'CLP') });
    expect(q('pad-note').textContent).toBe('Neto (sin IVA)');
    expect(q('pad-adjust')).toBeNull(); // nothing typed: nothing to strip
    await type('11900');
    expect(q('pad-adjust').textContent).toBe('−19 % IVA');
    await click(q('pad-adjust'));
    expect(seen.at(-1)).toBe(10000);
    expect(q('pad-display').getAttribute('data-value')).toBe('10000');
  });
  it('EUR 22 %: 122 -> 100, and 100 -> 81.97', async () => {
    const a = await render({ decimals: 2, adjust: adjustFor(22, 'EUR') }, { lang: 'it', regionCode: 'IT' });
    await type('122');
    await click(q('pad-adjust'));
    expect(a.at(-1)).toBe(100);
    expect(q('pad-display').getAttribute('data-value')).toBe('100');
    await act(async () => root.unmount());
    root = createRoot(host);
    const b = await render({ decimals: 2, adjust: adjustFor(22, 'EUR') }, { lang: 'it', regionCode: 'IT' });
    await type('100');
    await click(q('pad-adjust'));
    expect(b.at(-1)).toBe(81.97);
    expect(q('pad-display').getAttribute('data-value')).toBe('81.97');
  });
  it('without `adjust` (exempt job): no button and no note, the pad is exactly what it was', async () => {
    await render({ decimals: 0 });
    await type('11900');
    expect(q('pad-adjust')).toBeNull();
    expect(q('pad-note')).toBeNull();
  });
  it('the button is a 44 px, border-free OLED control; typing keeps working after it', async () => {
    const seen = await render({ decimals: 0, adjust: adjustFor(19, 'CLP') });
    await type('11900');
    const cls = q('pad-adjust').className;
    expect(cls).toContain('min-h-[44px]');
    expect(cls).not.toMatch(/\bborder\b|bg-gray|ring|outline/);
    await click(q('pad-adjust'));
    await type('5');
    expect(seen.at(-1)).toBe(5); // a digit after the conversion starts a fresh number, like after any pad value
  });
});

describe('SupplierPad: the strip follows the job\'s tax and the market\'s money', () => {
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
  const mount = async (regionCode, extra = {}) => {
    const seen = [];
    await act(async () => {
      root.render(h(I18nProvider, { lang: regionCode === 'IT' ? 'it' : 'es', regionCode }, h(SupplierPad, { regionCode, kind: 'materials', itemId: 'cement', title: 'Precio', value: null, decimals: regionCode === 'CL' ? 0 : 2, onApply: (n) => seen.push(n), onClose: () => {}, ...extra })));
    });
    return seen;
  };
  const type = async (digits) => {
    for (const d of digits) await click(q(`pad-${d}`));
  };
  it('Chile (19 %, CLP): says Neto, shows "−19 %" only once an amount is typed, 11900 -> 10000', async () => {
    const seen = await mount('CL');
    expect(q('pad-note').textContent).toMatch(/Neto/);
    expect(q('pad-adjust')).toBeNull();
    await type('11900');
    expect(q('pad-adjust').textContent).toContain('19');
    expect(q('pad-adjust').textContent).toMatch(/IVA/);
    await click(q('pad-adjust'));
    expect(seen.at(-1)).toBe(10000);
  });
  it('Chile rounds to whole pesos (1000 -> 840, not 840.34); Italy keeps cents', async () => {
    const seen = await mount('CL');
    await type('1000');
    await click(q('pad-adjust'));
    expect(seen.at(-1)).toBe(840);
  });
  it('Italy (22 %, EUR): 122 -> 100 and 100 -> 81.97', async () => {
    const a = await mount('IT');
    await type('122');
    expect(q('pad-adjust').textContent).toContain('22');
    await click(q('pad-adjust'));
    expect(a.at(-1)).toBe(100);
    await act(async () => root.unmount());
    root = createRoot(host);
    const b = await mount('IT');
    await type('100');
    await click(q('pad-adjust'));
    expect(b.at(-1)).toBe(81.97);
  });
  it('the job\'s own rate wins over the market\'s: a reduced 10 % says −10 %, an exempt job (0) shows neither note nor button', async () => {
    await mount('CL', { taxPct: 10 });
    await type('110');
    expect(q('pad-adjust').textContent).toContain('10');
    expect(q('pad-adjust').textContent).not.toContain('19');
    await act(async () => root.unmount());
    root = createRoot(host);
    await mount('CL', { taxPct: 0 });
    await type('11900');
    expect(q('pad-adjust')).toBeNull();
    expect(q('pad-note')).toBeNull();
  });
});

describe('SupplierPad / PostMortem wiring and i18n (source guards)', () => {
  const supplier = fs.readFileSync('src/components/workspace/SupplierPad.jsx', 'utf8');
  const view = fs.readFileSync('src/components/PostMortem.jsx', 'utf8');
  it('the price pad only offers the strip when the job has tax (> 0) and builds it from the shared pure helper', () => {
    expect(supplier).toContain('stripTaxFromGross');
    expect(supplier).toMatch(/rate\s*>\s*0/);
  });
  it('the Post-Mortem shows the net profit and the reserve only when there is a reserve', () => {
    expect(view).toMatch(/pm\.taxReserve\s*>\s*0/);
    expect(view).toContain('pm-net-profit');
    expect(view).toContain('pm-tax-reserve');
  });
  it('the new keys exist in the 6 languages and are really translated', () => {
    for (const key of ['pm.netProfit', 'pm.taxReserve', 'ws.pad.net', 'ws.pad.stripTax']) {
      const es = DICT.es[key];
      expect(es, key).toBeTruthy();
      for (const lang of ['en', 'pt', 'fr', 'it', 'de']) {
        expect(DICT[lang][key], `${lang}.${key}`).toBeTruthy();
        expect(DICT[lang][key], `${lang}.${key} translated`).not.toBe(es);
      }
    }
    for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de']) expect(DICT[lang]['ws.pad.stripTax']).toContain('{pct}');
  });
});

describe('PostMortem view', () => {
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
  const render = async (project) => {
    await act(async () => {
      root.render(h(I18nProvider, { lang: 'es', regionCode: 'CL' }, h(PostMortem, { project, company: {}, photos: {}, setDraft: () => {}, onReopen: () => {}, onExtend: () => {} })));
    });
  };
  it('with IVA to reserve: the net profit and the reserve line are on screen, separate from the gross figures', async () => {
    await render(proj('CL', { paid: 119000, spent: 50000 }));
    expect(q('pm-net-profit').textContent).toContain('50.000');
    expect(q('pm-net-profit').textContent).toContain('50');
    expect(q('pm-tax-reserve').textContent).toContain('19.000');
    expect(q('pm-collected').textContent).toContain('119.000');
  });
  it('exempt job: no reserve line and no net-profit block (no visual noise)', async () => {
    await render(proj('CL', { tax: 0, paid: 119000, spent: 50000 }));
    expect(q('pm-net-profit')).toBeNull();
    expect(q('pm-tax-reserve')).toBeNull();
    expect(q('pm-profit').textContent).toContain('69.000');
  });
});
