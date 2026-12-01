// Lote 15A: the tax (IVA) flow from end to end. No double tax in the AI prices (they are NET), the rates a Country Pack allows (null = official,
// 0 = exempt, the reduced ones of the pack, any number in the editable markets), ONE effective rate for the engine / the tax reserve / the Copilot,
// and a client PDF that always reads: value without tax -> tax -> total with tax (or the "exempt" note and a total without tax when the rate is 0).
import { describe, it, expect } from 'vitest';
import { PRICES_QUOTER_RULE, buildPricesPrompt } from '../src/lib/geminiRequests.js';
import { allowedTaxRatesFor, getCountryPack, normalizeTaxPct, taxRateFor } from '../src/lib/countryPacks.js';
import { taxRateFor as pricingTaxRateFor, roundMoney } from '../src/lib/pricing.js';
import { TAX_LIMITS, newDraft, newPartida, normalizeDraft } from '../src/lib/draft.js';
import { computeAll } from '../src/lib/engine.js';
import { REGIONS, getRegion } from '../src/lib/regions.js';
import { projectTaxRate, projectTaxReserve } from '../src/lib/ledger.js';
import { newProject } from '../src/lib/projects.js';
import { CONTEXT_CLOSE, CONTEXT_OPEN, buildCopilotContext } from '../src/lib/copilotContext.js';
import { buildClientModel, clientSummaryText } from '../src/lib/reports.js';
import { pdfMoneyFormatter, pdfSafe, renderClientPdf } from '../src/lib/pdf.js';
import { makeI18n } from '../src/lib/i18n.jsx';
import { DICT } from '../src/lib/dict.js';

const NOW = Date.UTC(2026, 10, 10, 12);
const raw = (pdf) => Buffer.from(pdf.output('arraybuffer')).toString('latin1');
const esc = (s) => pdfSafe(s).replace(/([()\\])/g, '\\$1'); // how a string shows inside the PDF stream
const cents = (n, region) => Math.round(n * 10 ** region.digits);

/** A project with a real quote (a 6 x 4 slab), 5 % contingency and 10 % profit, optionally with a tax typed in it and a capsule sealed at `capsuleRate`. */
function proj(code, { tax = null, capsuleRate = null, payments = [] } = {}) {
  const p = newProject({ regionCode: code, mode: 'project', name: 'Quincho', now: NOW });
  const slab = newPartida('slab');
  slab.dims = { ...slab.dims, length: 6, width: 4, thickness: 10 };
  const capsule = capsuleRate === null ? {} : { capsule: { v: 1, tax: { rate: capsuleRate, at: 1 }, prices: {}, rents: {} } };
  return { ...p, payments, draft: { ...p.draft, ...capsule, partidas: [slab], finance: { ...p.draft.finance, contingency: 5, profit: 10, tax } } };
}
const quoteOf = (p, opts) => computeAll(p.draft, NOW, opts).quote;

describe('AI prices are NET: no double tax', () => {
  it('PRICES_QUOTER_RULE asks for net unit prices and tells how to strip the consumer tax', () => {
    expect(PRICES_QUOTER_RULE).toMatch(/NETOS/);
    expect(PRICES_QUOTER_RULE).toMatch(/sin IVA|sin impuesto/i);
    expect(PRICES_QUOTER_RULE).toContain('precio / (1 + taxRate)');
    expect(PRICES_QUOTER_RULE).toMatch(/una sola vez/);
    // the older instructions stay
    expect(PRICES_QUOTER_RULE).toContain('Debes actuar como un cotizador experto');
    expect(PRICES_QUOTER_RULE).toContain('evitando promedios históricos obsoletos');
  });
  it('the prompt of every market says NET, names its tax and rate, and never says the prices include taxes', () => {
    for (const [code, name, pct] of [['CL', 'IVA', '19'], ['IT', 'IVA', '22'], ['US', 'Sales tax', '8'], ['GB', 'VAT', '20']]) {
      const prompt = buildPricesPrompt(code);
      expect(prompt, code).toMatch(/NET unit prices/);
      expect(prompt, code).toContain(`excluding ${name} (${pct}%)`);
      expect(prompt, code).toContain('price / (1 + taxRate)');
      expect(prompt, code).not.toMatch(/include the usual consumer taxes/i);
    }
    expect(buildPricesPrompt('CL', { grounded: true })).toMatch(/NET unit prices/);
  });
});

describe('allowed tax rates by Country Pack (one helper)', () => {
  it('Chile: official (null) and exempt (0); a reduced or arbitrary rate is refused', () => {
    expect(allowedTaxRatesFor('CL')).toEqual({ official: 19, rates: [0], range: null });
    expect(normalizeTaxPct('CL', null)).toBeNull();
    expect(normalizeTaxPct('CL', undefined)).toBeNull();
    expect(normalizeTaxPct('CL', 0)).toBe(0);
    for (const bad of [10, 15, 19, 50, -1, 'x', '0', NaN, Infinity, {}, []]) expect(normalizeTaxPct('CL', bad), String(bad)).toBeNull();
  });
  it('Italy: official, exempt and the reduced rates its pack declares (10 %, 4 %); 15 % is refused', () => {
    const pack = getCountryPack('IT').tax.reduced.map((r) => Math.round(r.rate * 10000) / 100);
    expect(pack).toEqual([10, 4]);
    expect(allowedTaxRatesFor('IT')).toEqual({ official: 22, rates: [0, ...pack], range: null });
    for (const ok of [0, 10, 4]) expect(normalizeTaxPct('IT', ok), String(ok)).toBe(ok);
    for (const bad of [15, 22, 5, 100]) expect(normalizeTaxPct('IT', bad), String(bad)).toBeNull();
  });
  it('a market with no pack allows only exempt besides its official rate', () => {
    expect(allowedTaxRatesFor('ES')).toEqual({ official: 21, rates: [0], range: null });
    expect(normalizeTaxPct('ES', 0)).toBe(0);
    expect(normalizeTaxPct('ES', 10)).toBeNull();
  });
  it('editable markets (US, CA, BR): any number inside TAX_LIMITS', () => {
    expect(TAX_LIMITS).toMatchObject({ min: 0, max: 50 });
    for (const code of ['US', 'CA', 'BR']) {
      expect(allowedTaxRatesFor(code).range, code).toEqual({ min: 0, max: 50 });
      for (const ok of [0, 6.5, 50, 12]) expect(normalizeTaxPct(code, ok), `${code} ${ok}`).toBe(ok);
      for (const bad of [51, -0.5, 999, 'x', null]) expect(normalizeTaxPct(code, bad), `${code} ${bad}`).toBeNull();
    }
    expect(normalizeTaxPct('US', 8.126)).toBe(8.13); // two decimals, like TAX_LIMITS
  });
  it('an unknown or hostile code allows nothing', () => {
    for (const code of ['ZZ', 'constructor', '', null, undefined, 5, 'cl']) {
      expect(normalizeTaxPct(code, 0), String(code)).toBeNull();
      expect(allowedTaxRatesFor(code).rates, String(code)).toEqual([]);
    }
  });
});

describe('normalizeDraft keeps what the pack allows', () => {
  const norm = (code, tax) => normalizeDraft({ ...newDraft(code), finance: { tax } }, code).finance.tax;
  it('CL and IT keep 0 (exempt); IT keeps 10; everything else goes back to null (official)', () => {
    expect(norm('CL', 0)).toBe(0);
    expect(norm('IT', 0)).toBe(0);
    expect(norm('IT', 10)).toBe(10);
    expect(norm('IT', 4)).toBe(4);
    for (const [code, tax] of [['CL', 10], ['CL', 15], ['CL', 99], ['IT', 15], ['IT', 22], ['ES', 6.5], ['CL', 'x'], ['CL', null], ['CL', undefined]]) expect(norm(code, tax), `${code} ${tax}`).toBeNull();
  });
  it('the editable markets keep their number (0-50), refuse the rest', () => {
    expect(norm('US', 6.5)).toBe(6.5);
    expect(norm('US', 0)).toBe(0);
    expect(norm('BR', 17)).toBe(17);
    expect(norm('US', 999)).toBeNull();
  });
});

describe('taxRateFor: an explicit 0 is a real rate', () => {
  it('finance.tax === 0 gives 0 even with a capsule sealed at 19 % / 22 %', () => {
    expect(taxRateFor(REGIONS.CL, { tax: 0 }, 0.19)).toBe(0);
    expect(taxRateFor(REGIONS.IT, { tax: 0 }, 0.22)).toBe(0);
    expect(taxRateFor(REGIONS.US, { tax: 0 }, 0.08)).toBe(0);
  });
  it('an allowed reduced rate wins over the capsule; only null / refused values use the fallback, then the official rate', () => {
    expect(taxRateFor(REGIONS.IT, { tax: 10 }, 0.22)).toBe(0.1);
    expect(taxRateFor(REGIONS.IT, { tax: null }, 0.22)).toBe(0.22);
    expect(taxRateFor(REGIONS.IT, { tax: 15 }, 0.2)).toBe(0.2); // not allowed: the project's own rate stays
    expect(taxRateFor(REGIONS.IT, {}, null)).toBe(0.22);
    expect(taxRateFor(REGIONS.CL, undefined, undefined)).toBe(0.19);
    expect(taxRateFor(REGIONS.CL, { tax: 5 })).toBe(0.19);
    expect(taxRateFor(REGIONS.CL, { tax: null }, 0.25)).toBe(0.25);
    expect(taxRateFor(REGIONS.CL, { tax: null }, 7)).toBe(0.19); // a broken capsule value never gets through
    expect(taxRateFor(REGIONS.US, { tax: 6.5 })).toBeCloseTo(0.065, 10);
  });
  it('pricing.js exports that same function', () => {
    expect(pricingTaxRateFor).toBe(taxRateFor);
  });
});

describe('buildQuote closes to the cent: subtotal + tax = total', () => {
  const cases = [['CL', null], ['CL', 0], ['IT', null], ['IT', 10], ['IT', 0]];
  for (const [code, tax] of cases) {
    for (const capsuleRate of [null, code === 'CL' ? 0.19 : 0.22]) {
      it(`${code} tax ${tax === null ? 'official' : `${tax} %`}${capsuleRate === null ? '' : ` (capsule ${capsuleRate * 100} %)`}`, () => {
        const region = getRegion(code);
        const q = quoteOf(proj(code, { tax, capsuleRate }));
        const expected = tax === null ? (capsuleRate ?? region.taxRate) : tax / 100;
        expect(q.taxRate).toBeCloseTo(expected, 10);
        expect(q.subtotal).toBeGreaterThan(0);
        expect(cents(q.subtotal, region) + cents(q.tax, region)).toBe(cents(q.total, region));
        expect(q.total).toBe(roundMoney(q.subtotal + q.tax, region));
        expect(q.tax).toBe(roundMoney(q.subtotal * q.taxRate, region));
        if (region.digits === 0) for (const n of [q.subtotal, q.tax, q.total]) expect(Number.isInteger(n)).toBe(true);
        if (tax === 0) {
          expect(q.tax).toBe(0);
          expect(q.total).toBe(q.subtotal);
        }
      });
    }
  }
});

describe('one effective rate: the engine, the tax reserve and the Copilot', () => {
  const pay = (amount) => [{ id: 'p1', at: NOW - 86_400_000, amount, method: 'transfer', note: '' }];

  it('projectTaxRate reads the capsule like the engine, even when the country rate changed since', () => {
    const p = proj('CL', { capsuleRate: 0.22, payments: pay(122) }); // sealed at 22 %, Chile is 19 % today
    expect(projectTaxRate(p)).toBe(0.22);
    expect(projectTaxRate(p)).toBe(quoteOf(p).taxRate);
    expect(projectTaxReserve(p)).toBe(22); // 122 x 0.22 / 1.22
    const free = proj('CL', { payments: pay(119) });
    expect(projectTaxRate(free)).toBe(0.19);
    expect(projectTaxReserve(free)).toBe(19);
  });
  it('exempt: rate 0 and no reserve, whatever the capsule says; reduced: its own rate', () => {
    const exempt = proj('CL', { tax: 0, capsuleRate: 0.19, payments: pay(119000) });
    expect(projectTaxRate(exempt)).toBe(0);
    expect(projectTaxReserve(exempt)).toBe(0);
    const reduced = proj('IT', { tax: 10, capsuleRate: 0.22, payments: pay(110) });
    expect(projectTaxRate(reduced)).toBe(0.1);
    expect(projectTaxReserve(reduced)).toBe(10);
    for (const p of [exempt, reduced]) expect(projectTaxRate(p)).toBe(quoteOf(p).taxRate);
  });
  it('no region -> 0 (never NaN)', () => {
    expect(projectTaxRate({})).toBe(0);
    expect(projectTaxRate(null)).toBe(0);
    expect(projectTaxReserve({ payments: pay(100) })).toBe(0);
  });

  const budgetOf = (p) => {
    const text = buildCopilotContext({ projects: [p], active: p, view: 'project', now: NOW });
    return JSON.parse(text.slice(CONTEXT_OPEN.length, text.length - CONTEXT_CLOSE.length)).openProject;
  };
  it('the Copilot sees the rate APPLIED to the project next to the official one of the country', () => {
    const official = budgetOf(proj('CL'));
    expect(official.market.taxRate).toBe(0.19);
    expect(official.budget).toMatchObject({ appliedTaxRate: 0.19, appliedTaxPct: 19, taxExempt: false });

    const exempt = budgetOf(proj('CL', { tax: 0, capsuleRate: 0.19 }));
    expect(exempt.market.taxRate).toBe(0.19); // the country is still 19 %...
    expect(exempt.budget).toMatchObject({ appliedTaxRate: 0, appliedTaxPct: 0, taxExempt: true, tax: 0 }); // ...this job is exempt
    expect(exempt.budget.total).toBe(exempt.budget.subtotal);

    const reduced = budgetOf(proj('IT', { tax: 10 }));
    expect(reduced.market.taxRate).toBe(0.22);
    expect(reduced.budget).toMatchObject({ appliedTaxRate: 0.1, appliedTaxPct: 10, taxExempt: false });

    const sealed = budgetOf(proj('IT', { capsuleRate: 0.21 }));
    expect(sealed.budget).toMatchObject({ appliedTaxRate: 0.21, appliedTaxPct: 21, taxExempt: false });
  });
  it('without a valid quote there is no applied rate to invent', () => {
    const empty = newProject({ regionCode: 'CL', name: 'Vacía', now: NOW });
    expect(typeof budgetOf(empty).budget).toBe('string');
  });
});

describe('client budget: value without tax -> tax -> total with tax (or exempt note and total without tax)', () => {
  const LANGS = [['es', 'CL'], ['en', 'GB'], ['pt', 'PT'], ['fr', 'FR'], ['it', 'IT'], ['de', 'DE']];

  function setup(lang, code, { tax = null, profit = 10, contingency = 5, rented = false } = {}) {
    const d = newDraft(code);
    d.partidas[0].dims = { ...d.partidas[0].dims, length: 6, width: 4 };
    d.finance = { ...d.finance, contingency, profit, tax };
    const result = computeAll(d, NOW, rented ? { timeline: { startDate: '2026-11-10', endDate: '2026-11-24' } } : {});
    const i = makeI18n(lang, code);
    const base = { draft: d, result, company: { name: 'Obra SA', taxId: '', phone: '', email: '', city: '' }, region: i.region, t: i.t, num: i.num, unit: i.unit, date: i.date };
    return { d, result, i, base, money: pdfMoneyFormatter(i.region, i.locale) };
  }
  const pdfOf = async ({ base, money }) => raw(await renderClientPdf(buildClientModel(base), { money }));

  for (const [lang, code] of LANGS) {
    it(`${lang} (${code}) with tax: net subtotal, then the tax line, then the total with tax, in the quote's own figures`, async () => {
      const s = setup(lang, code);
      const q = s.result.quote;
      const m = buildClientModel(s.base);
      const name = getRegion(code).taxName;
      expect(m.taxExempt).toBe(false);
      expect(m.subtotalLabel).toBe(s.i.t('com.subtotalExTax', { name }));
      expect(m.taxLabel).toBe(s.i.t('com.taxLine', { name, rate: s.i.num(q.taxRate * 100) }));
      expect(m.totalLabel).toBe(s.i.t('com.totalInclTax', { name }));
      expect([m.subtotal, m.tax, m.total]).toEqual([q.subtotal, q.tax, q.total]);
      expect(m.total).toBeGreaterThan(m.subtotal);
      for (const key of ['com.subtotalExTax', 'com.totalInclTax']) {
        expect(DICT[lang][key], `${lang} ${key}`).toBeTruthy();
        expect(s.i.t(key, { name })).toContain(name);
      }
      // the visible chapters add up to the net subtotal; no Imprevistos / Utilidad anywhere
      const sum = m.chapters.reduce((a, c) => a + c.amount, 0);
      expect(cents(sum, s.base.region)).toBe(cents(q.subtotal, s.base.region));
      for (const key of ['fin.contingencyLine', 'fin.profitLine']) expect(JSON.stringify(m).toLowerCase()).not.toContain(DICT[lang][key].toLowerCase());

      const pdf = await pdfOf(s);
      const at = (label) => pdf.indexOf(esc(label));
      expect(at(m.subtotalLabel), 'subtotal printed').toBeGreaterThan(0);
      expect(at(m.taxLabel), 'tax printed').toBeGreaterThan(at(m.subtotalLabel));
      expect(at(m.totalLabel), 'total printed').toBeGreaterThan(at(m.taxLabel));
      expect(at(s.i.t('com.chapters'))).toBeLessThan(at(m.subtotalLabel)); // the items come first
      for (const key of ['fin.contingencyLine', 'fin.profitLine']) expect(pdf.toLowerCase()).not.toContain(esc(DICT[lang][key]).toLowerCase());
      const text = clientSummaryText(m, s.money, 'CUBRAX').split('\n');
      const line = (label) => text.findIndex((l) => l.startsWith(`${label}:`));
      expect(line(m.subtotalLabel)).toBeGreaterThan(0);
      expect(line(m.taxLabel)).toBe(line(m.subtotalLabel) + 1);
      expect(line(m.totalLabel)).toBe(line(m.taxLabel) + 1);
    });

    it(`${lang} (${code}) exempt (0 %): net value, the exempt note (never "${getRegion(code).taxName} 0%"), total without tax`, async () => {
      const s = setup(lang, code, { tax: 0 });
      const q = s.result.quote;
      const m = buildClientModel(s.base);
      const name = getRegion(code).taxName;
      expect(q.taxRate).toBe(0);
      expect(m.taxExempt).toBe(true);
      expect(m.subtotalLabel).toBe(s.i.t('com.subtotalExTax', { name }));
      expect(m.taxLabel).toBe(s.i.t('com.taxExempt', { name }));
      expect(m.totalLabel).toBe(s.i.t('com.totalExTax', { name }));
      expect(m.total).toBe(m.subtotal);
      expect([m.subtotal, m.total]).toEqual([q.subtotal, q.subtotal]);
      for (const key of ['com.taxExempt', 'com.totalExTax']) expect(DICT[lang][key], `${lang} ${key}`).toBeTruthy();
      const zero = s.i.t('com.taxLine', { name, rate: '0' });

      const pdf = await pdfOf(s);
      const at = (label) => pdf.indexOf(esc(label));
      expect(pdf).not.toContain(esc(zero));
      expect(JSON.stringify(m)).not.toContain(zero);
      expect(at(m.taxLabel), 'exempt note printed').toBeGreaterThan(at(m.subtotalLabel));
      expect(at(m.totalLabel)).toBeGreaterThan(at(m.taxLabel));
      expect(pdf.slice(at(m.taxLabel), at(m.totalLabel)), 'the note carries no amount').not.toContain(esc(s.money(0)));
      const text = clientSummaryText(m, s.money, 'CUBRAX');
      expect(text).not.toContain(zero);
      expect(text).toContain(m.taxLabel);
      expect(text.indexOf(m.subtotalLabel)).toBeLessThan(text.indexOf(m.taxLabel));
      expect(text.indexOf(m.taxLabel)).toBeLessThan(text.indexOf(m.totalLabel));
    });
  }

  it('the chapters still add up to the net subtotal with rented machinery, and the reduced Italian rate prints its own percentage', async () => {
    const s = setup('it', 'IT', { tax: 10, rented: true });
    const q = s.result.quote;
    expect(q.machinery).toBeGreaterThan(0);
    const m = buildClientModel(s.base);
    expect(cents(m.chapters.reduce((a, c) => a + c.amount, 0), s.base.region)).toBe(cents(q.subtotal, s.base.region));
    expect(m.taxLabel).toBe(s.i.t('com.taxLine', { name: 'IVA', rate: s.i.num(10) }));
    expect(cents(m.subtotal + m.tax, s.base.region)).toBe(cents(m.total, s.base.region));
    expect(await pdfOf(s)).toContain(esc(m.taxLabel));
  });
});
