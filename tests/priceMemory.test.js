// @vitest-environment node
// Price memory: what the contractor REALLY paid, learned from the expenses already saved in the projects. Pure, offline, deterministic (no UI, no network, no AI).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { newProject } from '../src/lib/projects.js';
import { normalizeExpenses, dayOf } from '../src/lib/ledger.js';
import { normalizeMaterialKey, buildPriceMemory, detectPriceDrift } from '../src/lib/priceMemory.js';

const e = (description, amount, date, extra = {}) => ({ id: 'x', description, amount, ...(date ? { date } : {}), ...extra });
const proj = (expenses, extra = {}) => ({ id: 'p', expenses, ...extra });
const mem = (...lists) => buildPriceMemory(lists.map((l) => proj(l)));
const deepFreeze = (o) => {
  Object.values(o).forEach((v) => v && typeof v === 'object' && deepFreeze(v));
  return Object.freeze(o);
};

describe('normalizeMaterialKey', () => {
  it('lower case, no accents, collapsed spaces: the variants of one material share a key', () => {
    for (const v of ['Cemento', 'cemento ', '  CEMENTO\t', 'Cemento\u00a0', 'CEMENTO']) expect(normalizeMaterialKey(v), JSON.stringify(v)).toBe('cemento');
    expect(normalizeMaterialKey('Cemént')).toBe('cement');
    expect(normalizeMaterialKey('Árido   FINO ')).toBe('arido fino');
    expect(normalizeMaterialKey('Ladrillo\n fiscal')).toBe('ladrillo fiscal');
    expect(normalizeMaterialKey('Cemento Portland 25 kg')).toBe('cemento portland 25 kg');
  });
  it('junk gives an empty key, numbers are text', () => {
    for (const v of [null, undefined, '', '   ', {}, [], NaN, Infinity, true]) expect(normalizeMaterialKey(v), String(v)).toBe('');
    expect(normalizeMaterialKey(42)).toBe('42');
  });
  it('is idempotent', () => {
    const k = normalizeMaterialKey('  Árido   FINO ');
    expect(normalizeMaterialKey(k)).toBe(k);
  });
});

describe('buildPriceMemory', () => {
  it('no history: an empty index, never a throw', () => {
    for (const input of [[], null, undefined, 'x', [null, undefined, 3, {}], [proj([])], [proj(null)], [{ expenses: 'x' }]]) {
      const m = buildPriceMemory(input);
      expect(m.size, JSON.stringify(input)).toBe(0);
    }
  });

  it('ignores invalid expenses: amount <= 0, NaN, text without a number, no description', () => {
    const m = mem([
      e('cemento', 0),
      e('cemento', -50),
      e('cemento', NaN),
      e('cemento', 'abc'),
      e('cemento', null),
      e('cemento', undefined),
      e('', 100),
      e('   ', 100),
      e(undefined, 100),
      e(null, 100),
      null,
      undefined,
      'x',
      e('arena', 100),
    ]);
    expect([...m.keys()]).toEqual(['arena']);
    expect(m.get('arena').count).toBe(1);
  });

  it('one record: everything is that price; there is no trend yet', () => {
    const m = mem([e('Cemento', 4500, '2026-03-10')]);
    expect(m.get('cemento')).toEqual({ key: 'cemento', label: 'Cemento', count: 1, avgPrice: 4500, lastPrice: 4500, minPrice: 4500, maxPrice: 4500, lastDate: '2026-03-10', trendPct: null });
  });

  it('groups the variants of one material and keeps the label of the newest record, clean', () => {
    const m = mem([e('Cemento', 100, '2026-01-01'), e('cemento ', 110, '2026-02-01'), e('  CEMENTO   Portland', 999, '2026-02-15'), e('Árido fino', 20, '2026-01-05'), e('arido  FINO ', 22, '2026-03-05')]);
    expect([...m.keys()]).toEqual(['arido fino', 'cemento', 'cemento portland']);
    expect(m.get('cemento').count).toBe(2);
    expect(m.get('cemento').label).toBe('cemento'); // the newest of its group, trimmed
    expect(m.get('arido fino')).toMatchObject({ count: 2, label: 'arido FINO', lastPrice: 22 }); // accents and spaces do not split a material; spaces collapsed in the label
    expect(m.get('cemento portland').label).toBe('CEMENTO Portland');
  });

  it('several projects, any order: the history is read by date (printed date first, else the day it was saved) and "last" is the newest', () => {
    const jan = proj([e('Cemento', 100, '2026-01-10')]);
    const mar = proj([e('Cemento', 130, '2026-03-10')]);
    const feb = proj([{ id: 'y', description: 'cemento', amount: 110, at: new Date(2026, 1, 10, 12).getTime() }]); // no printed date: the day it was saved
    const m = buildPriceMemory([mar, jan, feb]);
    const c = m.get('cemento');
    expect(c).toMatchObject({ count: 3, lastPrice: 130, lastDate: '2026-03-10', minPrice: 100, maxPrice: 130, avgPrice: 113.33 });
    expect(c.trendPct).toBe(30); // from the first (100) to the last (130)
    expect(buildPriceMemory([jan, feb, mar]).get('cemento')).toEqual(c); // the input order does not matter
    expect(dayOf(feb.expenses[0].at)).toBe('2026-02-10');
  });

  it('a printed date wins over the saved day; ties keep the input order', () => {
    const m = mem([{ id: 'a', description: 'arena', amount: 10, date: '2026-01-01', at: new Date(2026, 5, 1).getTime() }, { id: 'b', description: 'arena', amount: 20, date: '2026-01-01', at: new Date(2026, 5, 1).getTime() }]);
    expect(m.get('arena').lastPrice).toBe(20);
    expect(m.get('arena').lastDate).toBe('2026-01-01');
  });

  it('records with no usable date count, but they are the oldest and give no lastDate when alone', () => {
    const m = mem([e('arena', 10), e('arena', 30, '2026-01-01')]);
    expect(m.get('arena')).toMatchObject({ count: 2, lastPrice: 30, lastDate: '2026-01-01' });
    expect(mem([e('arena', 10)]).get('arena').lastDate).toBeNull();
  });

  it('whole cents, no float noise: 0.1 and 0.2 average 0.15; three times 0.1 average exactly 0.1', () => {
    expect(mem([e('clavo', 0.1, '2026-01-01'), e('clavo', 0.2, '2026-01-02')]).get('clavo')).toMatchObject({ avgPrice: 0.15, minPrice: 0.1, maxPrice: 0.2, lastPrice: 0.2 });
    expect(mem([e('clavo', 0.1, '2026-01-01'), e('clavo', 0.1, '2026-01-02'), e('clavo', 0.1, '2026-01-03')]).get('clavo').avgPrice).toBe(0.1);
    expect(mem([e('x', 4.35, '2026-01-01')]).get('x').lastPrice).toBe(4.35); // 4.35 x 100 is 434.99999999999994 in floating point: it stays 4.35
  });

  it('a printed quantity turns the line total into a unit price; no quantity (or a bad one) means the amount is the price', () => {
    const m = mem([e('cemento', 500, '2026-01-01', { quantity: 10 }), e('cemento', 55, '2026-02-01'), e('cemento', 60, '2026-03-01', { quantity: 0 }), e('cemento', 70, '2026-04-01', { quantity: -2 }), e('cemento', 80, '2026-05-01', { quantity: 'x' }), e('cemento', 45, '2026-06-01', { quantity: 0.5 })]);
    const c = m.get('cemento');
    expect(c.minPrice).toBe(50); // 500 / 10
    expect(c.maxPrice).toBe(90); // 45 / 0.5
    expect(c.count).toBe(6);
  });

  it('a foreign-currency line counts by its frozen base amount (the same value every total uses)', () => {
    const m = mem([e('cemento', 1, '2026-01-01', { amountBase: 900 })]);
    expect(m.get('cemento').lastPrice).toBe(900);
  });

  it('reads the real stored shape: what normalizeExpenses keeps (description, amount, date, quantity)', () => {
    const stored = normalizeExpenses([
      { id: 'exp00001', amount: 4500, category: 'material', supplier: 'Sodimac', description: 'Cemento  Melón', date: '2026-04-02', quantity: 1, at: 1000 },
      { id: 'exp00002', amount: 9600, category: 'material', supplier: 'Sodimac', description: 'cemento melón', date: '2026-05-02', quantity: 2, at: 2000 },
      { id: 'exp00003', amount: 10, category: 'food', supplier: 'Kiosco', description: '', at: 3000 },
    ]);
    const m = buildPriceMemory([{ ...newProject({ regionCode: 'CL', name: 'Casa' }), expenses: stored }]);
    expect([...m.keys()]).toEqual(['cemento melon']);
    expect(m.get('cemento melon')).toMatchObject({ count: 2, minPrice: 4500, maxPrice: 4800, lastPrice: 4800, lastDate: '2026-05-02' });
  });

  it('currency option: only the projects of that market feed the memory (prices of two currencies never mix)', () => {
    const cl = { ...newProject({ regionCode: 'CL', name: 'Chile' }), expenses: [e('cemento', 4500, '2026-01-01')] };
    const mx = { ...newProject({ regionCode: 'MX', name: 'México' }), expenses: [e('cemento', 120, '2026-02-01')] };
    expect(buildPriceMemory([cl, mx]).get('cemento').count).toBe(2); // no option: all of them
    expect(buildPriceMemory([cl, mx], { currency: 'CLP' }).get('cemento')).toMatchObject({ count: 1, lastPrice: 4500 });
    expect(buildPriceMemory([cl, mx], { currency: 'mxn' }).get('cemento')).toMatchObject({ count: 1, lastPrice: 120 });
    expect(buildPriceMemory([cl, mx], { currency: 'EUR' }).size).toBe(0);
    expect(buildPriceMemory([proj([e('cemento', 1, '2026-01-01')])], { currency: 'CLP' }).size).toBe(0); // a project with no market cannot be placed
  });

  it('is deterministic and pure: same data, same index (keys sorted); the input is not touched', () => {
    const input = deepFreeze([proj([e('Zinc', 10, '2026-01-01'), e('Arena', 5, '2026-01-02')]), proj([e('Cemento', 7, '2026-01-03')])]);
    const a = buildPriceMemory(input);
    expect([...a.keys()]).toEqual(['arena', 'cemento', 'zinc']);
    expect([...buildPriceMemory(JSON.parse(JSON.stringify(input)))]).toEqual([...a]);
  });
});

describe('detectPriceDrift', () => {
  // cemento: 90, 100, 110 -> average 100, last 110
  const memory = mem([e('Cemento', 90, '2026-01-01'), e('Cemento', 100, '2026-02-01'), e('Cemento', 110, '2026-03-01')]);
  const drift = (price, opts) => detectPriceDrift('Cemento', price, memory, opts);

  it('unknown without history or without a valid price', () => {
    expect(detectPriceDrift('Cemento', 100, new Map())).toEqual({ status: 'unknown', diffPct: null, referencePrice: null, sampleCount: 0 });
    expect(detectPriceDrift('Ladrillo', 100, memory).status).toBe('unknown'); // never bought
    expect(detectPriceDrift('', 100, memory).status).toBe('unknown');
    expect(detectPriceDrift('Cemento', 100, null).status).toBe('unknown');
    expect(detectPriceDrift('Cemento', 100, undefined).status).toBe('unknown');
    for (const price of [0, -5, NaN, Infinity, null, undefined, 'abc', {}]) expect(drift(price).status, String(price)).toBe('unknown');
    expect(drift(0)).toMatchObject({ referencePrice: 100, sampleCount: 3 }); // the history is still reported
  });

  it('one single record is already a reference', () => {
    const one = mem([e('arena', 200, '2026-01-01')]);
    expect(detectPriceDrift('Arena', 230, one)).toEqual({ status: 'up', diffPct: 15, referencePrice: 200, sampleCount: 1 });
  });

  it('up from +10 % of the average (the line itself counts)', () => {
    expect(drift(110)).toEqual({ status: 'up', diffPct: 10, referencePrice: 100, sampleCount: 3 });
    expect(drift(109.99)).toMatchObject({ status: 'ok', diffPct: 9.99 });
    expect(drift(150)).toMatchObject({ status: 'up', diffPct: 50 });
  });

  it('down from -10 % (the line itself counts)', () => {
    expect(drift(90)).toEqual({ status: 'down', diffPct: -10, referencePrice: 100, sampleCount: 3 });
    expect(drift(90.01)).toMatchObject({ status: 'ok', diffPct: -9.99 });
    expect(drift(40)).toMatchObject({ status: 'down', diffPct: -60 });
  });

  it('a stable range is ok', () => {
    for (const price of [95, 100, 104.5]) expect(drift(price).status, String(price)).toBe('ok');
    expect(drift(100).diffPct).toBe(0);
  });

  it('exact in whole cents: +10 % of 3.00 is 3.30, not 3.3000000000000003', () => {
    const m = mem([e('clavo', 3, '2026-01-01')]);
    expect(detectPriceDrift('clavo', 3.3, m).status).toBe('up');
    expect(detectPriceDrift('clavo', 3.29, m).status).toBe('ok');
    expect(detectPriceDrift('clavo', 2.7, m).status).toBe('down');
    expect(detectPriceDrift('clavo', 2.71, m).status).toBe('ok');
  });

  it('thresholdPct is adjustable; a bad one falls back to 10', () => {
    expect(drift(106, { thresholdPct: 5 }).status).toBe('up');
    expect(drift(106, { thresholdPct: 7.5 }).status).toBe('ok');
    expect(drift(107.5, { thresholdPct: 7.5 }).status).toBe('up');
    for (const thresholdPct of [NaN, -3, 0, 'x', null]) expect(drift(109, { thresholdPct }).status, String(thresholdPct)).toBe('ok');
    expect(drift(110, { thresholdPct: NaN }).status).toBe('up');
  });

  it("'last' compares with the most recent price instead of the average", () => {
    expect(drift(110, { reference: 'last' })).toEqual({ status: 'ok', diffPct: 0, referencePrice: 110, sampleCount: 3 });
    expect(drift(130, { reference: 'last' }).status).toBe('up');
  });

  it('finds the material by its normalized name and accepts the memory as a plain object too', () => {
    for (const name of ['cemento', ' CEMENTO ', 'Cemento\u00a0']) expect(detectPriceDrift(name, 120, memory).status, name).toBe('up');
    expect(detectPriceDrift('Cemento', 120, Object.fromEntries(memory)).status).toBe('up');
  });

  it('is pure: the memory is not touched and the same question gives the same answer', () => {
    const frozen = deepFreeze(new Map([['cemento', { ...memory.get('cemento') }]]));
    expect(detectPriceDrift('cemento', 120, frozen)).toEqual(detectPriceDrift('cemento', 120, frozen));
  });
});

describe('stands on the existing helpers; pure', () => {
  const src = readFileSync(resolve(process.cwd(), 'src/lib/priceMemory.js'), 'utf8');
  it('reads amounts with fx.baseOf and days with ledger.dayOf (no second rule)', () => {
    expect(src).toMatch(/import \{[^}]*\bbaseOf\b[^}]*\} from '\.\/fx\.js'/);
    expect(src).toMatch(/import \{[^}]*\bdayOf\b[^}]*\} from '\.\/ledger\.js'/);
    expect(src).toContain('baseOf(');
    expect(src).toContain('dayOf(');
  });
  it('has no UI, network, AI, storage or clock', () => {
    expect(src).not.toMatch(/from '\.\.\/components|from 'react|fetch\(|localStorage|indexedDB|gemini|XMLHttpRequest|document\.|window\.|Date\.now|new Date\(\)/i);
  });
});
