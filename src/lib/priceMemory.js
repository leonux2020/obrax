// Price memory: what the contractor REALLY paid for each material, learned from the expenses already saved in the projects. A pure function of its inputs:
// the same projects always give the same index. Amounts are read with fx.baseOf (the value every total uses: the frozen base amount of a foreign line, else its
// amount) and days with ledger.dayOf; the rest is whole-cent arithmetic, so floating point never moves a comparison.
//
// Fields of an expense it reads (see ledger.normalizeExpenses): `description` (the concept), `amount` / `amountBase` (via baseOf), `quantity` (optional: turns the
// line total into a unit price), `date` (printed date, YYYY-MM-DD) and `at` (the moment it was saved: the day is used when there is no printed date).

import { baseOf } from './fx.js';
import { dayOf, projectMarket } from './ledger.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const isObject = (x) => x !== null && typeof x === 'object';
const squash = (text) => text.replace(/\s+/g, ' ').trim();

/** "Cemento", "cemento " and "  CEMENTO" -> "cemento": lower case, no accents (the ñ too), spaces collapsed. Anything that is not text or a number gives ''. */
export function normalizeMaterialKey(text) {
  const raw = typeof text === 'string' ? text : typeof text === 'number' && Number.isFinite(text) ? String(text) : '';
  return squash(raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '')).toLowerCase();
}

/** The price one record stands for, in whole cents: the unit price when the line has a valid quantity, else the line amount. 0 = not a valid record. */
function priceCents(expense) {
  const amount = baseOf(expense);
  if (!(amount > 0)) return 0;
  const quantity = Number(expense.quantity);
  return Math.round((amount * 100) / (Number.isFinite(quantity) && quantity > 0 ? quantity : 1));
}

/** YYYY-MM-DD of a record: its printed date, else the day it was saved, else ''. */
function dateOf(expense) {
  if (typeof expense.date === 'string' && DAY_RE.test(expense.date)) return expense.date;
  const at = Number(expense.at);
  return Number.isFinite(at) && at > 0 ? dayOf(at) : '';
}

const inCurrency = (project, currency) => {
  try {
    return projectMarket(project).currency === currency;
  } catch {
    return false;
  }
};

/**
 * The index of real prices by normalized material key.
 * @param projects  stored projects (junk is skipped)
 * @param opts      { currency: 'CLP' } keeps only the projects of that market, so prices of two currencies never mix (without it every project counts)
 * @returns {Map<string, { key, label, count, avgPrice, lastPrice, minPrice, maxPrice, lastDate: string|null, trendPct: number|null }>}
 *   keys in alphabetical order. Only expenses with an amount > 0 and a description count. `lastPrice` is the newest record (by date; a tie keeps the input
 *   order; undated records are the oldest), `label` its description tidied up, `trendPct` the change from the first to the last price (null with one record).
 */
export function buildPriceMemory(projects, { currency = '' } = {}) {
  const wanted = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  const groups = new Map();
  let seq = 0;
  for (const project of Array.isArray(projects) ? projects : []) {
    if (!isObject(project) || !Array.isArray(project.expenses)) continue;
    if (wanted && !inCurrency(project, wanted)) continue;
    for (const expense of project.expenses) {
      if (!isObject(expense) || typeof expense.description !== 'string') continue;
      const key = normalizeMaterialKey(expense.description);
      const cents = priceCents(expense);
      if (!key || cents <= 0) continue;
      const at = Number(expense.at);
      const record = { cents, date: dateOf(expense), at: Number.isFinite(at) ? at : 0, seq: seq++, label: squash(expense.description) };
      (groups.get(key) ?? groups.set(key, []).get(key)).push(record);
    }
  }

  const index = new Map();
  for (const key of [...groups.keys()].sort()) {
    const records = groups.get(key).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.at - b.at || a.seq - b.seq));
    const first = records[0];
    const last = records[records.length - 1];
    const prices = records.map((r) => r.cents);
    index.set(key, {
      key,
      label: last.label,
      count: records.length,
      avgPrice: Math.round(prices.reduce((s, c) => s + c, 0) / records.length) / 100,
      lastPrice: last.cents / 100,
      minPrice: Math.min(...prices) / 100,
      maxPrice: Math.max(...prices) / 100,
      lastDate: last.date || null,
      trendPct: records.length > 1 ? Math.round(((last.cents - first.cents) * 10000) / first.cents) / 100 : null,
    });
  }
  return index;
}

const entryOf = (memory, key) => {
  if (memory instanceof Map) return memory.get(key);
  return isObject(memory) && Object.prototype.hasOwnProperty.call(memory, key) ? memory[key] : undefined;
};

/**
 * Is today's price of a material far from what was really paid before?
 * @param name          the material as typed / read from a receipt (normalized to find it)
 * @param currentPrice  the price to check (> 0)
 * @param memory        the index of buildPriceMemory (a Map, or the same entries as a plain object)
 * @param opts          { thresholdPct = 10 (a bad value falls back to 10), reference = 'avg' | 'last' }
 * @returns {{ status: 'up'|'down'|'ok'|'unknown', diffPct, referencePrice, sampleCount }}
 *   `up` from +thresholdPct, `down` from -thresholdPct (the line itself counts); `diffPct` in percent with 2 decimals, computed in whole cents and basis
 *   points so the status and the number always agree. `unknown` (diffPct null) when the material has no history or the price is not a number > 0.
 */
export function detectPriceDrift(name, currentPrice, memory, { thresholdPct = 10, reference = 'avg' } = {}) {
  const entry = entryOf(memory, normalizeMaterialKey(name));
  const refPrice = isObject(entry) ? Number(reference === 'last' ? entry.lastPrice : entry.avgPrice) : NaN;
  const refCents = Math.round(refPrice * 100);
  if (!isObject(entry) || !(refCents > 0)) return { status: 'unknown', diffPct: null, referencePrice: null, sampleCount: 0 };
  const known = { referencePrice: refCents / 100, sampleCount: Number(entry.count) || 0 };

  if (typeof currentPrice !== 'number' || !(currentPrice > 0) || !Number.isFinite(currentPrice)) return { status: 'unknown', diffPct: null, ...known };
  const bp = Math.round(((Math.round(currentPrice * 100) - refCents) * 10000) / refCents); // 1 bp = 0.01 %
  const limit = Math.round((typeof thresholdPct === 'number' && Number.isFinite(thresholdPct) && thresholdPct > 0 ? thresholdPct : 10) * 100);
  return { status: bp >= limit ? 'up' : bp <= -limit ? 'down' : 'ok', diffPct: bp / 100, ...known };
}
