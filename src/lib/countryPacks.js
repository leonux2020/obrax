// COUNTRY PACKS (initial, declarative, NOT wired into the app yet).
//
// A pack adds what regions.js does not carry: reduced tax rates, local commercial formats and trade vocabulary. Currency, decimals, locale
// and the standard tax are NOT repeated here: getCountryPack() reads them from REGIONS, so they can never drift from the engine.
//
// Everything below is REFERENCE DATA, with ONE exception (15A): the tax rates a project may carry (`allowedTaxRatesFor` / `normalizeTaxPct`) and the
// rate that is finally applied (`taxRateFor`) are read from here by the draft, the engine, the ledger and the Copilot. Rates must be confirmed
// with a tax advisor.
//
//   formats[].system         'metric'     the local market sells by SI measure (litre, m x m board)
//                            'customary'  the local market sells by a non-metric unit (the Chilean gallon / tineta)
//   formats[].matchesEngine  true  = same numbers as src/lib/catalog.js / calc.js today (a test checks it)
//                            false = the local format differs from the engine's reference one: this is the gap a later batch closes

import { REGIONS, getRegion } from './regions.js';

const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    Object.values(o).forEach(deepFreeze);
  }
  return o;
};

const PACKS = deepFreeze({
  CL: {
    // Chile: one general IVA; no reduced rate is declared.
    taxReduced: [],
    formats: [
      { id: 'paint', system: 'customary', sale: 'gallon', size: 3.785, unit: 'l', bulk: { sale: 'bucket', size: 18.925 }, matchesEngine: true },
      { id: 'plate', system: 'metric', sale: 'sheet', dimsM: [1.22, 2.44], matchesEngine: true },
    ],
    glossary: { slab: 'radier', concrete: 'hormigón', purlin: 'costanera', paintBucket: 'tineta' },
  },
  IT: {
    // Italy: IVA 22 % standard. Reduced rates for building work are reference data (residential renovation, first-home construction).
    taxReduced: [
      { id: 'renovation', rate: 0.1, note: 'maintenance / renovation works on residential buildings' },
      { id: 'firstHome', rate: 0.04, note: 'construction of a first home' },
    ],
    formats: [
      { id: 'paint', system: 'metric', sale: 'litre', unit: 'l', matchesEngine: false },
      { id: 'plate', system: 'metric', sale: 'sheet', sizesM: [[1.2, 2.0], [1.2, 2.5], [1.2, 3.0]], matchesEngine: false },
    ],
    glossary: { slab: 'platea', concrete: 'calcestruzzo', purlin: 'arcareccio', paintBucket: 'secchio', plasterboard: 'cartongesso' },
  },
});

export const COUNTRY_PACK_CODES = Object.freeze(Object.keys(PACKS));

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** The tax typed in a project (percent): where the market has no single national rate it may be any number in these limits. */
export const TAX_LIMITS = Object.freeze({ min: 0, max: 50, decimals: 2 });

const pct = (rate) => Math.round(rate * 10000) / 100; // 0.1 -> 10, 0.22 -> 22: no float tails

// What the i18n layer already assumes when there is no region (src/lib/i18n.jsx): USD, 2 decimals.
const DEFAULT_PACK = deepFreeze({
  code: null,
  source: 'default',
  currency: 'USD',
  digits: 2,
  locale: null,
  tax: { name: '', standard: 0, reduced: [], reducedApplied: false },
  formats: [],
  glossary: {},
});

/**
 * Pure lookup. `source`: 'pack' (CL, IT) | 'region' (any other known country: REGIONS data, no extras) | 'default' (unknown or invalid input).
 * Only exact upper-case ISO codes match (the same rule as getRegion); inherited keys such as "constructor" never do. Never throws, never mutates.
 */
export function getCountryPack(regionCode) {
  if (typeof regionCode !== 'string' || !own(REGIONS, regionCode)) return DEFAULT_PACK;
  const region = getRegion(regionCode);
  const pack = own(PACKS, regionCode) ? PACKS[regionCode] : null;
  return deepFreeze({
    code: region.code,
    source: pack ? 'pack' : 'region',
    currency: region.currency,
    digits: region.digits,
    locale: region.locale,
    tax: { name: region.taxName, standard: region.taxRate, reduced: pack ? pack.taxReduced.map((r) => ({ ...r })) : [], reducedApplied: false },
    formats: pack ? pack.formats.map((f) => ({ ...f })) : [],
    glossary: pack ? { ...pack.glossary } : {},
  });
}

/**
 * The tax percentages a project of this market may carry in `finance.tax` (besides `null` = "the official rate / the rate sealed in its capsule"):
 *   rates  the exact values allowed: 0 (exempt, everywhere) + the reduced rates the pack declares (Italy: 10, 4)
 *   range  { min, max } for the markets with no single national rate (US, CA, BR): any number of TAX_LIMITS; null elsewhere
 *   official  the standard rate of the market in percent (null for an unknown code)
 * An unknown / invalid code allows nothing.
 */
export function allowedTaxRatesFor(regionCode) {
  if (typeof regionCode !== 'string' || !own(REGIONS, regionCode)) return { official: null, rates: [], range: null };
  const region = getRegion(regionCode);
  const official = pct(region.taxRate);
  if (region.taxEditable) return { official, rates: [], range: { min: TAX_LIMITS.min, max: TAX_LIMITS.max } };
  const reduced = getCountryPack(regionCode).tax.reduced.map((r) => pct(r.rate));
  return { official, rates: [...new Set([0, ...reduced.filter((r) => r !== official)])], range: null };
}

/** A tax percentage typed / stored in a project -> the same number when this market allows it (two decimals), else null (= the official rate). */
export function normalizeTaxPct(regionCode, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const { rates, range } = allowedTaxRatesFor(regionCode);
  if (range) {
    if (value < range.min || value > range.max) return null;
    const rounded = Math.round(value * 10 ** TAX_LIMITS.decimals) / 10 ** TAX_LIMITS.decimals;
    return rounded === 0 ? 0 : rounded;
  }
  return rates.includes(value) ? (value === 0 ? 0 : value) : null;
}

/**
 * THE tax rate applied to a project (a fraction: 0.19). An allowed explicit percentage of the project wins, `0` (exempt) included; otherwise
 * (null / not allowed) the rate the PROJECT carries in its capsule (`fallback`, snapshotted when the quote was built), and only without a
 * capsule the official rate of the market. The engine, the tax reserve of the ledger and the Copilot all read the rate through here.
 */
export function taxRateFor(region, finance, fallback = null) {
  const explicit = normalizeTaxPct(region?.code, finance?.tax);
  if (explicit !== null) return explicit / 100;
  return typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= 0 && fallback <= 1 ? fallback : region.taxRate;
}
