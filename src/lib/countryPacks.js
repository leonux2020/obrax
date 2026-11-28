// COUNTRY PACKS (initial, declarative, NOT wired into the app yet).
//
// A pack adds what regions.js does not carry: reduced tax rates, local commercial formats and trade vocabulary. Currency, decimals, locale
// and the standard tax are NOT repeated here: getCountryPack() reads them from REGIONS, so they can never drift from the engine.
//
// Everything below is REFERENCE DATA. Nothing in the engine (calc / pricing / capsule / fx) reads it: quotes, sealed projects and
// the FX table behave exactly as before. Rates must be confirmed with a tax advisor before an engine ever applies them.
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
