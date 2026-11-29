import { describe, it, expect } from 'vitest';
import { getCountryPack, COUNTRY_PACK_CODES } from '../src/lib/countryPacks.js';
import { REGIONS, getRegion } from '../src/lib/regions.js';
import { CATALOG } from '../src/lib/catalog.js';
import { DRYWALL } from '../src/lib/calc.js';
import { DICT } from '../src/lib/dict.js';
import { makeI18n } from '../src/lib/i18n.jsx';

describe('country packs: Chile', () => {
  const cl = getCountryPack('CL');
  it('money and tax come from REGIONS (no copy): CLP, 0 decimals, IVA 19 %', () => {
    expect([cl.code, cl.source, cl.currency, cl.digits, cl.locale]).toEqual(['CL', 'pack', 'CLP', 0, 'es-CL']);
    expect(cl.tax).toMatchObject({ name: 'IVA', standard: 0.19, reduced: [], reducedApplied: false });
  });
  it('local formats: paint in gallon / 5-gallon tineta and 1.22 x 2.44 boards, both equal to what the engine uses today', () => {
    const paint = cl.formats.find((f) => f.id === 'paint');
    const plate = cl.formats.find((f) => f.id === 'plate');
    expect(paint).toMatchObject({ system: 'customary', sale: 'gallon', matchesEngine: true });
    expect(paint.size).toBe(CATALOG.paint.size);
    expect(paint.bulk.size).toBe(CATALOG.paint_bucket.size);
    expect(plate).toMatchObject({ system: 'metric', matchesEngine: true });
    expect(plate.dimsM[0] * plate.dimsM[1]).toBeCloseTo(DRYWALL.plateArea, 10);
  });
  it('glossary terms are real words of the Spanish dictionary', () => {
    const es = Object.values(DICT.es).join('\n').toLowerCase();
    expect(cl.glossary).toMatchObject({ slab: 'radier', purlin: 'costanera', paintBucket: 'tineta' });
    for (const term of Object.values(cl.glossary)) expect(es, term).toContain(term);
  });
});

describe('country packs: Italy', () => {
  const it_ = getCountryPack('IT');
  it('money and tax come from REGIONS: EUR, 2 decimals, IVA 22 %', () => {
    expect([it_.code, it_.source, it_.currency, it_.digits, it_.locale]).toEqual(['IT', 'pack', 'EUR', 2, 'it-IT']);
    expect(it_.tax).toMatchObject({ name: 'IVA', standard: 0.22, reducedApplied: false });
  });
  it('declares reduced IVA rates as reference data (never applied by the engine yet)', () => {
    expect(it_.tax.reduced.map((r) => [r.id, r.rate])).toEqual([['renovation', 0.1], ['firstHome', 0.04]]);
    for (const r of it_.tax.reduced) expect(r.rate).toBeLessThan(it_.tax.standard);
  });
  it('local formats are metric and DIFFER from the engine reference (so the flag stays honest)', () => {
    const paint = it_.formats.find((f) => f.id === 'paint');
    const plate = it_.formats.find((f) => f.id === 'plate');
    expect(paint).toMatchObject({ system: 'metric', sale: 'litre', matchesEngine: false });
    expect(CATALOG.paint.sale).toBe('gallon');
    expect(plate.system).toBe('metric');
    expect(plate.sizesM.map(([w, h]) => w * h)).not.toContain(DRYWALL.plateArea);
    expect(plate.matchesEngine).toBe(false);
  });
  it('glossary terms are real words of the Italian dictionary', () => {
    const itDict = Object.values(DICT.it).join('\n').toLowerCase();
    expect(it_.glossary).toMatchObject({ slab: 'platea', concrete: 'calcestruzzo', purlin: 'arcareccio' });
    for (const term of Object.values(it_.glossary)) expect(itDict, term).toContain(term);
  });
});

describe('country packs: fallback and safety', () => {
  it('only CL and IT have a pack', () => {
    expect([...COUNTRY_PACK_CODES]).toEqual(['CL', 'IT']);
  });
  it('a known region without a pack falls back to its REGIONS data, with no formats or glossary', () => {
    const de = getCountryPack('DE');
    expect(de).toMatchObject({ code: 'DE', source: 'region', currency: 'EUR', digits: 2, tax: { name: 'MwSt', standard: 0.19, reduced: [] } });
    expect(de.formats).toEqual([]);
    expect(de.glossary).toEqual({});
  });
  it('unknown or invalid input falls back to the same neutral default the i18n layer uses (USD, 2 decimals)', () => {
    for (const bad of ['ZZ', 'it', ' IT', '', null, undefined, 42, {}, [], 'constructor', '__proto__']) {
      const p = getCountryPack(bad);
      expect(p, String(bad)).toMatchObject({ code: null, source: 'default', currency: 'USD', digits: 2, tax: { name: '', standard: 0, reduced: [] } });
    }
  });
  it('decimals always agree with REGIONS for every region', () => {
    for (const code of Object.keys(REGIONS)) expect(getCountryPack(code).digits, code).toBe(getRegion(code).digits);
  });
  it('is deterministic, returns frozen data and never mutates REGIONS', () => {
    const before = JSON.stringify(REGIONS);
    const a = getCountryPack('IT');
    expect(getCountryPack('IT')).toEqual(a);
    expect(Object.isFrozen(a) && Object.isFrozen(a.tax) && Object.isFrozen(a.formats)).toBe(true);
    expect(() => { a.tax.standard = 1; }).toThrow();
    expect(() => { getCountryPack('DE').tax.standard = 1; }).toThrow();
    getCountryPack('CL');
    getCountryPack('XX');
    expect(JSON.stringify(REGIONS)).toBe(before);
    expect(getRegion('IT').taxRate).toBe(0.22);
  });
});

describe('makeI18n exposes the pack of the active market (read-only)', () => {
  it('CL: pack of Chile, CLP, 0 decimals, in any UI language', () => {
    for (const lang of ['es', 'it']) {
      const i = makeI18n(lang, 'CL');
      expect(i.countryPack).toMatchObject({ code: 'CL', source: 'pack', currency: 'CLP', digits: 0 });
      expect(i.countryPack).toEqual(getCountryPack('CL'));
    }
  });
  it('IT: pack of Italy, EUR, 2 decimals, in any UI language', () => {
    for (const lang of ['it', 'es']) {
      const i = makeI18n(lang, 'IT');
      expect(i.countryPack).toMatchObject({ code: 'IT', source: 'pack', currency: 'EUR', digits: 2 });
      expect(i.countryPack).toEqual(getCountryPack('IT'));
    }
  });
  it('another supported country (DE) has no pack: source "region", consistent with i18n.region', () => {
    const i = makeI18n('de', 'DE');
    expect(i.countryPack.source).toBe('region');
    expect(i.countryPack).toMatchObject({ code: i.region.code, currency: i.region.currency, digits: i.region.digits, locale: i.region.locale });
    expect(i.countryPack.tax.standard).toBe(i.region.taxRate);
  });
  it('an invalid or missing market never throws and falls back to the neutral default', () => {
    for (const bad of ['ZZ', '', null, undefined, 42]) {
      const i = makeI18n('es', bad);
      expect(i.countryPack, String(bad)).toMatchObject({ code: null, source: 'default', currency: 'USD', digits: 2 });
      expect(i.region).toBeNull();
      expect(i.money(1234.5)).toBe(new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'USD' }).format(1234.5));
    }
  });
  it('every existing field keeps its type and result (money follows the market, not the pack)', () => {
    const cl = makeI18n('it', 'CL');
    for (const k of ['t', 'moneyIn', 'money', 'num', 'date', 'time', 'unit']) expect(typeof cl[k], k).toBe('function');
    expect(cl.lang).toBe('it');
    expect(cl.region.code).toBe('CL');
    expect(cl.moneyLocale).toBe('es-CL');
    expect(cl.money(1234)).toBe(new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(1234));
    expect(makeI18n('es', 'IT').money(1234.5)).toBe(new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' }).format(1234.5));
    expect(cl.t('common.next')).toBe(DICT.it['common.next']);
    expect(cl.unit('bag')).toBe(DICT.it['unit.bag']);
  });
  it('the exposed pack is frozen and building it never mutates REGIONS', () => {
    const before = JSON.stringify(REGIONS);
    const { countryPack } = makeI18n('it', 'IT');
    expect(Object.isFrozen(countryPack) && Object.isFrozen(countryPack.tax)).toBe(true);
    expect(() => { countryPack.currency = 'XXX'; }).toThrow();
    expect(() => { countryPack.tax.standard = 1; }).toThrow();
    expect(JSON.stringify(REGIONS)).toBe(before);
  });
});

describe('getRegion only accepts own properties of REGIONS', () => {
  const ORDER = 'US CA MX GT SV HN NI CR PA DO JM TT CO VE EC PE BO CL AR UY PY BR AT BE BG HR CZ DK EE FI FR DE GR HU IS IE IT LV LT LU NL NO PL PT RO SK SI ES SE CH GB UA';
  it('inherited Object.prototype keys are not regions', () => {
    for (const key of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf']) expect(getRegion(key), key).toBeNull();
  });
  it('invalid input still gives null and valid countries are untouched', () => {
    for (const bad of ['ZZ', 'it', '', null, undefined, 42, {}]) expect(getRegion(bad), String(bad)).toBeNull();
    expect(getRegion('CL')).toBe(REGIONS.CL);
    expect(getRegion('IT')).toBe(REGIONS.IT);
    expect(getRegion('CL')).toMatchObject({ code: 'CL', currency: 'CLP', digits: 0, taxRate: 0.19 });
    for (const code of Object.keys(REGIONS)) expect(getRegion(code), code).toBe(REGIONS[code]);
  });
  it('REGIONS keeps its original order and size (52 countries, America first)', () => {
    expect(Object.keys(REGIONS).join(' ')).toBe(ORDER);
  });
});
