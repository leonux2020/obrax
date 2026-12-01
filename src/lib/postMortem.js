// Numbers of the "Dashboard Post-Mortem" of a FINISHED project (read-only). Pure: no React, no storage.
//
//   Balance:  Presupuestado (the quote's total)  vs  Cobrado en Caja (payments)  and  Utilidad real
//             Utilidad real = Cobrado - Gastos reales, where Gastos reales = expenses (receipts, rentals...) + cash advanced to workers.
//             Margen = Utilidad real / Cobrado (null while nothing was collected).
//   Utilidad NETA: what is left once the tax collected (it belongs to the tax office) is set aside: the SAME reserve the ledger keeps (projectTaxReserve).
//             netCollected = Cobrado - Reserva de IVA;  netProfit = Utilidad real - Reserva de IVA;  netMargin = netProfit / netCollected (0 while nothing net was collected).
//   Tiempos:  Días estimados (the plan: the dates the contractor typed)  vs  Días reales según la bitácora
//             (first to last logbook day, both included). Without logbook entries: from the start date to the closing day.

import { LEDGER_LIMITS, cashSummary, dayOf, expensesTotal, projectTaxReserve, toAmount } from './ledger.js';
import { dayDiff, parseDay } from './projects.js';

const cents = (n) => Math.round(n * 100) / 100;
const spanDays = (from, to) => {
  const a = parseDay(from);
  const b = parseDay(to);
  return a && b ? Math.max(1, dayDiff(a, b) + 1) : null;
};

/** Decimals of the money of a currency code ('CLP' 0, 'EUR' 2) - or the number of decimals itself. Unknown code: 2. */
const moneyDigits = (currency) => {
  if (typeof currency === 'number') return Number.isInteger(currency) && currency >= 0 && currency <= 4 ? currency : 2;
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
  } catch {
    return 2;
  }
};

/**
 * A shelf price WITH tax -> the NET price (gross / (1 + taxPct / 100)), rounded to the money of the currency (CLP no decimals, EUR 2).
 * Pure. A tax <= 0 / junk leaves the price as it is; a gross that is not a positive number is 0 (nothing to convert).
 */
export function stripTaxFromGross(gross, taxPct, currency = 'EUR') {
  const g = typeof gross === 'number' && Number.isFinite(gross) && gross > 0 ? gross : 0;
  const pct = typeof taxPct === 'number' && Number.isFinite(taxPct) && taxPct > 0 ? taxPct : 0;
  if (!g || !pct) return g;
  const f = 10 ** moneyDigits(currency);
  return Math.round((g / (1 + pct / 100)) * f) / f;
}

/** Planned duration in days: the dates the contractor typed (both ends count), else null. */
export function estimatedDays(project, result, timeline = null) {
  const t = timeline ?? { startDate: project.startDate, endDate: project.endDate };
  return spanDays(t.startDate, t.endDate);
}

/** Real duration in days and where it comes from ('log' | 'dates'), or null when it cannot be told. */
export function actualDays(project) {
  const logDays = (project.logbook ?? []).filter((e) => e.at > 0).map((e) => dayOf(e.at)).sort();
  if (logDays.length) return { days: spanDays(logDays[0], logDays[logDays.length - 1]), source: 'log' };
  const end = project.closedAt > 0 ? dayOf(project.closedAt) : '';
  const start = project.startDate || (project.createdAt > 0 ? dayOf(project.createdAt) : '');
  const days = spanDays(start, end);
  return days ? { days, source: 'dates' } : { days: null, source: 'none' };
}

/**
 * @param project  a stored project (payments, advances, expenses, logbook...)
 * @param total    the quote's total with tax (null / 0 when the quote is incomplete)
 * @param result   computeAll() result (for the schedule), optional
 */
export function postMortem(project, { total = 0, result = null, timeline = null } = {}) {
  const budget = Number.isFinite(total) && total > 0 ? cents(total) : 0;
  const cash = cashSummary(budget, project.payments);
  const expenses = expensesTotal(project.expenses);
  const advances = cents((project.advances ?? []).reduce((s, a) => s + toAmount(a?.amount), 0));
  const spent = cents(expenses + advances);
  const profit = cents(cash.paid - spent);
  const taxReserve = projectTaxReserve(project);
  const netCollected = cents(cash.paid - taxReserve);
  const netProfit = cents(profit - taxReserve);
  const estimated = estimatedDays(project, result, timeline);
  const actual = actualDays(project);
  return {
    budget,
    collected: cash.paid,
    pending: cash.pending,
    collectedPct: cash.pct,
    overpaid: cash.overpaid,
    expenses,
    advances,
    spent,
    profit,
    margin: cash.paid > 0 ? (profit / cash.paid) * 100 : null,
    taxReserve,
    netCollected,
    netProfit,
    netMargin: netCollected > 0 ? (netProfit / netCollected) * 100 : 0,
    days: {
      estimated,
      actual: actual.days,
      source: actual.source,
      delta: estimated !== null && actual.days !== null ? actual.days - estimated : null,
    },
    logbookCount: (project.logbook ?? []).length,
    limit: LEDGER_LIMITS.logbook,
  };
}
