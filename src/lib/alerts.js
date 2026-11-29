import { collectionDelay, dayOf, expensesTotal, laborPool, projectReceivable, rentalsDue } from './ledger.js';
import { isClosed, projectClient, projectLevel, projectTitle } from './projects.js';
import { projectQuote } from './projectTotals.js';

/** Share of the budget already spent from which the overrun alert speaks: 85 % = almost used up (warning), 100 % = over budget (critical). */
export const OVERRUN = Object.freeze({ warn: 85, critical: 100 });

/** { pct (whole, rounded down), level } when the spending of the project reached the warning line of its budget, else null. Integer cents: no float surprises at exactly 85 / 100 %. */
function overrunOf(project, budget) {
  const limit = typeof budget === 'number' && Number.isFinite(budget) ? Math.round(budget * 100) : 0;
  const spent = Math.round(expensesTotal(project?.expenses) * 100);
  if (!(limit > 0) || !(spent > 0)) return null;
  if (spent * 100 < limit * OVERRUN.warn) return null;
  return { pct: Math.floor((spent * 100) / limit), level: spent >= limit ? 'critical' : 'warning' };
}

/** The cash advanced to the crew above the labour line of the quote, in money (0 = none). Silent when the quote is not valid yet (no labour known) or nothing was advanced. Integer cents. */
function advancesExcess(project, now) {
  if (!(Array.isArray(project?.advances) && project.advances.length)) return 0;
  const quote = projectQuote(project, now);
  if (!quote?.valid) return 0;
  const { pool, advanced } = laborPool(quote.quote.labor, project.advances);
  const diff = Math.round(advanced * 100) - Math.round(pool * 100);
  return diff > 0 ? diff / 100 : 0;
}

/**
 * Real exceptions of ONE project (exception-based UI: no exception, no alert). Everything is derived from data that already exists:
 *
 *   deadline  the delivery date has passed (traffic light red). The system never questions whether the work fits the typed dates:
 *             the contractor owns the schedule
 *   cobro     a balance is pending and more than 15 days went by without a client payment (ledger.collectionDelay)
 *   overrun   the real spending (ledger.expensesTotal) reached 85 % of the budget (level 'warning') or 100 % (level 'critical'); no budget or no spending: silence
 *   advances  the cash advanced to the crew (ledger.laborPool) is above what the quote earmarks for labour (quote.labor): level 'warning', the excess in the text.
 *             The data model has no per-worker wage or attendance, so the labour line of the quote is the official "earned"; retentions (discounts) are no cash and never count
 *   rental    a rented tool / machine is due back today (-> 'today') or already overdue (-> 'late'), not marked as returned
 *   receipt   a receipt photo of the deferred queue needs the user: 'review' (other currency) or 'failed' (unreadable)
 *
 * @param project  the stored project
 * @param t        i18n translate
 * @param opts     { now, budget (total with tax | null), fits (schedule fits the deadline | null), queue (queue rows of ANY project), money (n => text) }
 * @returns {{ id, kind: 'deadline'|'collection'|'overrun'|'advances'|'rental'|'receipt', level: string, text: string }[]}  most serious first
 */
export function projectAlerts(project, t, { now = Date.now(), budget = null, queue = [], money = (n) => String(n) } = {}) {
  const out = [];
  const name = projectTitle(project) || t('proj.untitled');

  if (!isClosed(project)) {
    if (projectLevel(project, now).level === 'red') out.push({ id: 'deadline', kind: 'deadline', level: 'late', text: t('ws.alert.deadlineLate', { name }) });
  }

  if (collectionDelay(project, budget, now) > 0) {
    out.push({ id: 'collection', kind: 'collection', level: 'late', text: t('ws.alert.collection', { name: projectClient(project) || name, amount: money(projectReceivable(project, budget)) }) });
  }

  const over = isClosed(project) ? null : overrunOf(project, budget);
  if (over) out.push({ id: 'overrun', kind: 'overrun', level: over.level, text: t(over.level === 'critical' ? 'ws.alert.overrun' : 'ws.alert.overrunNear', { name, pct: String(over.pct) }) });

  const excess = isClosed(project) ? 0 : advancesExcess(project, now);
  if (excess > 0) out.push({ id: 'advances', kind: 'advances', level: 'warning', text: t('ws.alert.advances', { name, amount: money(excess) }) });

  const today = dayOf(now);
  for (const e of rentalsDue(project?.expenses, now)) {
    const late = e.returnDate < today;
    out.push({ id: `rental-${e.id}`, kind: 'rental', level: late ? 'late' : 'today', text: t(late ? 'ws.alert.rentalLate' : 'ws.alert.rentalToday', { name: e.supplier || e.description || t('exp.fallback') }) });
  }

  for (const r of queue) {
    if (r.projectId !== project.id || (r.status !== 'review' && r.status !== 'failed')) continue;
    out.push({ id: `receipt-${r.id}`, kind: 'receipt', level: r.status, text: t(r.status === 'review' ? 'ws.alert.receiptReview' : 'ws.alert.receiptFailed') });
  }
  return out;
}
