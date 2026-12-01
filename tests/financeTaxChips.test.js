// @vitest-environment happy-dom
// Lote 15B: the tax chips of "Parámetros" (FinanceBlock): one tap between the official rate, the reduced rates of the Country Pack and exempt (0 %),
// built from countryPacks.js (no country or percentage in the component), disabled while the parameters are locked / the budget is sealed,
// next to the numpad button of the editable markets (US, CA, BR). Plus: regions.js no longer carries the dead `taxRateFor`.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React, { act, useState } from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../src/lib/i18n.jsx';
import FinanceBlock from '../src/components/workspace/FinanceBlock.jsx';
import { newDraft, newPartida } from '../src/lib/draft.js';
import { computeAll } from '../src/lib/engine.js';
import { DICT } from '../src/lib/dict.js';
import * as regions from '../src/lib/regions.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const NOW = Date.UTC(2026, 10, 10, 12);
const read = (rel) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

let host;
let root;
let spy;
const qd = (id) => document.querySelector(`[data-testid="${id}"]`); // the sheet lives in a portal
const chips = () => [...document.querySelectorAll('[data-testid^="tax-chip-"]')];
const labels = () => chips().map((c) => c.textContent);
const chip = (id) => qd(`tax-chip-${id}`);
const flush = (ms = 0) => act(async () => new Promise((r) => setTimeout(r, ms)));
const click = async (el) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
};

function draftOf(code, finance = {}, extra = {}) {
  const d = newDraft(code, 'project');
  const slab = newPartida('slab');
  slab.dims = { ...slab.dims, length: 6, width: 4, thickness: 10 };
  return { ...d, partidas: [slab], finance: { ...d.finance, contingency: 5, profit: 10, ...finance }, ...extra };
}
function Harness({ initial, locked: lockedAtStart }) {
  const [draft, set] = useState(initial);
  const [locked, setLocked] = useState(lockedAtStart);
  spy.draft = draft;
  spy.setLocked = setLocked;
  return React.createElement(FinanceBlock, { draft, locked, onBlocked: () => { spy.blocked = (spy.blocked || 0) + 1; }, setDraft: set, open: true, onToggle: () => {} });
}
const mount = async (code, { lang = 'es', finance, extra, locked = false, unlock = true } = {}) => {
  spy = {};
  await act(async () => {
    root.render(React.createElement(I18nProvider, { lang, regionCode: code }, React.createElement(Harness, { initial: draftOf(code, finance, extra), locked, key: `${code}-${Math.random()}` })));
  });
  await flush();
  if (unlock && !locked) await click(qd('finance-edit-toggle')); // the parameters start locked: the pencil turns the edit mode on
};
const quote = () => computeAll(spy.draft, NOW).quote;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('the chips come from the Country Pack of the market', () => {
  it('Chile: IVA 19 % and Sin IVA, nothing else; no numpad button', async () => {
    await mount('CL');
    expect(labels()).toEqual(['IVA 19%', 'Sin IVA']);
    expect(qd('tax-edit')).toBeNull();
    expect(chip('official').getAttribute('aria-checked')).toBe('true');
    expect(chip('exempt').getAttribute('aria-checked')).toBe('false');
  });
  it('Italy: IVA 22 %, 10 %, 4 % (the reduced rates of its pack) and Esente', async () => {
    await mount('IT', { lang: 'it' });
    expect(labels()).toEqual(['IVA 22%', 'IVA 10%', 'IVA 4%', 'Esente']);
    expect(qd('tax-edit')).toBeNull();
  });
  it('United States: official + exempt chips AND the numpad button, side by side', async () => {
    await mount('US', { lang: 'en' });
    expect(labels()).toEqual(['Sales tax 8%', 'Tax-free']);
    expect(qd('tax-edit')).not.toBeNull();
    await click(qd('tax-edit'));
    expect(qd('tax-pad')).not.toBeNull();
  });
  it('the group is a labelled radio group; every chip is a radio of at least 44 px', async () => {
    await mount('IT', { lang: 'it' });
    const group = qd('tax-chips');
    expect(group.getAttribute('role')).toBe('radiogroup');
    expect(group.getAttribute('aria-label')).toBe(DICT.it['fin.tax.group']);
    for (const c of chips()) {
      expect(c.getAttribute('role')).toBe('radio');
      expect(c.className).toMatch(/min-h-\[44px\]/);
    }
  });
  it('a rate sealed in the capsule is the one the official chip shows', async () => {
    await mount('CL', { extra: { capsule: { v: 1, tax: { rate: 0.22, at: 1 }, prices: {}, rents: {} } } });
    expect(labels()).toEqual(['IVA 22%', 'Sin IVA']);
  });
  it('the exempt chip speaks the six languages', async () => {
    const word = { es: 'Sin IVA', it: 'Esente', en: 'Tax-free', pt: 'Isento', fr: 'Exonéré', de: 'Steuerfrei' };
    const market = { es: 'CL', it: 'IT', en: 'GB', pt: 'PT', fr: 'FR', de: 'DE' };
    for (const lang of Object.keys(word)) {
      expect(DICT[lang]['fin.tax.exempt'], lang).toBe(word[lang]);
      expect(DICT[lang]['fin.tax.group'], lang).toBeTruthy();
      await mount(market[lang], { lang, unlock: false });
      expect(chip('exempt').textContent, lang).toBe(word[lang]);
      expect(qd('tax-chips').getAttribute('aria-label'), lang).toBe(DICT[lang]['fin.tax.group']);
    }
  });
});

describe('one tap changes the rate and the total follows', () => {
  it('Chile: Sin IVA stores 0 and the total loses its tax at once; IVA 19 % returns to null', async () => {
    await mount('CL');
    const withTax = quote();
    expect(withTax.taxRate).toBe(0.19);
    expect(withTax.total).toBeGreaterThan(withTax.subtotal);

    await click(chip('exempt'));
    expect(spy.draft.finance.tax).toBe(0);
    expect(quote()).toMatchObject({ taxRate: 0, tax: 0, subtotal: withTax.subtotal });
    expect(quote().total).toBe(withTax.subtotal);
    expect(chip('exempt').getAttribute('aria-checked')).toBe('true');
    expect(chip('official').getAttribute('aria-checked')).toBe('false');

    await click(chip('official'));
    expect(spy.draft.finance.tax).toBeNull();
    expect(quote().total).toBe(withTax.total);
    expect(chip('official').getAttribute('aria-checked')).toBe('true');
  });
  it('Italy: standard -> 10 % -> 4 % -> exempt -> standard, each in one tap', async () => {
    await mount('IT', { lang: 'it' });
    const std = quote();
    expect(std.taxRate).toBe(0.22);
    await click(chip('reduced-10'));
    expect(spy.draft.finance.tax).toBe(10);
    expect(quote().taxRate).toBe(0.1);
    expect(quote().total).toBeLessThan(std.total);
    expect(quote().total).toBeGreaterThan(std.subtotal);
    expect(chip('reduced-10').getAttribute('aria-checked')).toBe('true');
    await click(chip('reduced-4'));
    expect(spy.draft.finance.tax).toBe(4);
    expect(quote().taxRate).toBe(0.04);
    await click(chip('exempt'));
    expect(spy.draft.finance.tax).toBe(0);
    expect(quote().total).toBe(std.subtotal);
    await click(chip('official'));
    expect(spy.draft.finance.tax).toBeNull();
    expect(quote().total).toBe(std.total);
  });
  it('United States: the chips and the numpad share the same value', async () => {
    await mount('US', { lang: 'en' });
    await click(chip('exempt'));
    expect(spy.draft.finance.tax).toBe(0);
    expect(quote().tax).toBe(0);
    await click(chip('official'));
    expect(spy.draft.finance.tax).toBeNull();
    expect(quote().taxRate).toBe(0.08);
  });
  it('a typed local rate (7.5 %) leaves every chip unchecked and the button shows it', async () => {
    await mount('US', { lang: 'en', finance: { tax: 7.5 } });
    for (const c of chips()) expect(c.getAttribute('aria-checked')).toBe('false');
    expect(qd('tax-edit').textContent).toContain('7');
  });
});

describe('locked: no chip changes anything', () => {
  it('the parameters start locked: the chips are disabled and a tap does nothing', async () => {
    await mount('IT', { lang: 'it', unlock: false });
    expect(qd('finance-params').disabled).toBe(true);
    for (const c of chips()) expect(c.disabled).toBe(true);
    await click(chip('exempt'));
    await click(chip('reduced-10'));
    expect(spy.draft.finance.tax).toBeNull();
  });
  it('a sealed budget (locked) keeps them disabled even with the pencil pressed', async () => {
    await mount('CL', { locked: true });
    expect(qd('finance-edit-toggle').disabled).toBe(true);
    for (const c of chips()) expect(c.disabled).toBe(true);
    await click(chip('exempt'));
    expect(spy.draft.finance.tax).toBeNull();
    await click(qd('locked-shield'));
    expect(spy.blocked).toBeGreaterThan(0);
    expect(spy.draft.finance.tax).toBeNull();
  });
  it('the budget gets signed while the pencil is on: the chips lock at once', async () => {
    await mount('CL');
    for (const c of chips()) expect(c.disabled).toBe(false);
    await act(async () => spy.setLocked(true));
    for (const c of chips()) expect(c.disabled).toBe(true);
    await click(chip('exempt'));
    expect(spy.draft.finance.tax).toBeNull();
  });
  it('locking again (closing the edit mode) disables them again', async () => {
    await mount('CL');
    for (const c of chips()) expect(c.disabled).toBe(false);
    await click(qd('finance-edit-toggle'));
    for (const c of chips()) expect(c.disabled).toBe(true);
  });
});

describe('source guards', () => {
  it('FinanceBlock names no country and no percentage: everything comes from countryPacks.js', () => {
    const src = read('src/components/workspace/FinanceBlock.jsx');
    expect(src).toContain("from '../../lib/countryPacks.js'");
    expect(src).not.toMatch(/['"](CL|IT|US|CA|BR|ES|MX)['"]/);
    expect(src).not.toMatch(/\b(19|22|21|10)\s*%/);
    expect(src).not.toMatch(/border-2|text-\[1[01]px\]|tracking-wide|#e0e0e0|neutral-600/i);
  });
  it('regions.js no longer exports the dead taxRateFor (the live one is in countryPacks.js) and does not import countryPacks', () => {
    expect(regions.taxRateFor).toBeUndefined();
    expect(read('src/lib/regions.js')).not.toMatch(/countryPacks/);
    expect(read('src/lib/regions.js')).not.toMatch(/export function taxRateFor/);
  });
});
