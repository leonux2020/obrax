// Health of a job (0-100) and its burn rate: a pure, deterministic engine that works from the device's own data only.
// Nothing here is a new rule: spending is ledger.expensesTotal, cash is ledger.projectLiquidity, time is workspaceModel.timeProgress and projects.trafficLight,
// the exceptions are alerts.projectAlerts. This module only combines them into one transparent number. All money is compared in whole cents and every
// percentage is rounded to 6 decimals before it is compared, so floating point never moves a line.

import { expensesTotal, projectLiquidity } from './ledger.js';
import { isClosed, trafficLight } from './projects.js';
import { projectAlerts } from './alerts.js';
import { projectTotal } from './projectTotals.js';
import { timeProgress } from './workspaceModel.js';

/** The fast-burn line (percent of the budget already spent / points ahead of the calendar), the penalties and the status thresholds: all in one place. */
export const HEALTH = Object.freeze({
  fast: Object.freeze({ spentPct: 25, aheadPts: 15 }),
  penalty: Object.freeze({ overrun: 40, fast: 20, negativeCash: 20, overdue: 25, alert: 5, alertCap: 15 }),
  status: Object.freeze({ healthy: 75, watch: 45 }),
});

const clock = (now) => (Number.isFinite(now) ? now : Date.now());
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const r2 = (x) => Math.round(x * 100) / 100;
const identity = (key) => key;

/** 'healthy' (>= 75), 'watch' (45-74) or 'critical' (< 45). */
export const healthStatus = (score) => (score >= HEALTH.status.healthy ? 'healthy' : score >= HEALTH.status.watch ? 'watch' : 'critical');

/**
 * How fast the money goes compared with the calendar.
 * @param project  the stored project (junk is tolerated)
 * @param opts     { budget (total with tax | null), now }
 * @returns {{ spent, spentPct, elapsedDays, totalDays, elapsedPct, dailyBurn, projectedTotal, daysToBudgetZero, pace }}
 *   spentPct / elapsedPct: percent (2 decimals) or null when there is no valid budget / no usable dates.
 *   dailyBurn: average spending per elapsed day (null before the first full day); projectedTotal: that rhythm over the whole schedule.
 *   daysToBudgetZero: whole days left at the current rhythm (0 = the budget is already gone; null = does not apply: no budget, no spending, no rhythm, finished job).
 *   pace: 'overrun' (spent >= budget) | 'fast' (>= 25 % spent AND 15 points ahead of the time elapsed) | 'ok' | 'unknown' (no valid budget or no usable dates).
 */
export function computeBurnRate(project, { budget = null, now } = {}) {
  const p = project && typeof project === 'object' ? project : {};
  const when = clock(now);
  const expenses = (Array.isArray(p.expenses) ? p.expenses : []).filter((e) => e && typeof e === 'object');
  const spentCents = Math.max(0, Math.round(expensesTotal(expenses) * 100));
  const spent = spentCents / 100;

  const limitCents = typeof budget === 'number' && Number.isFinite(budget) ? Math.round(budget * 100) : 0;
  const budgetOk = limitCents > 0;
  const rawSpentPct = budgetOk ? (spentCents * 100) / limitCents : null;

  const time = timeProgress(p, when);
  const datesOk = time.total > 0 && time.pct !== null;
  const elapsedDays = datesOk ? time.elapsed : 0;
  const totalDays = datesOk ? time.total : 0;
  const rhythm = datesOk && elapsedDays >= 1;

  let pace = 'unknown';
  if (budgetOk && spentCents >= limitCents) pace = 'overrun';
  else if (budgetOk && datesOk) pace = r6(rawSpentPct) >= HEALTH.fast.spentPct && r6(r6(rawSpentPct) - r6(time.pct)) >= HEALTH.fast.aheadPts ? 'fast' : 'ok';

  let daysToBudgetZero = null;
  if (!isClosed(p)) {
    if (pace === 'overrun') daysToBudgetZero = 0;
    else if (budgetOk && rhythm && spentCents > 0) daysToBudgetZero = Math.floor(((limitCents - spentCents) * elapsedDays) / spentCents);
  }

  return {
    spent,
    spentPct: budgetOk ? r2(rawSpentPct) : null,
    elapsedDays,
    totalDays,
    elapsedPct: datesOk ? r2(time.pct) : null,
    dailyBurn: rhythm ? Math.round(spentCents / elapsedDays) / 100 : null,
    projectedTotal: rhythm ? Math.round((spentCents * totalDays) / elapsedDays) / 100 : null,
    daysToBudgetZero,
    pace,
  };
}

/** The alerts of the alert center, as plain {kind, level} (their text is not needed here), or [] when the project cannot produce them. */
function alertsOf(project, budget, now) {
  try {
    return projectAlerts(project, identity, { now, budget: typeof budget === 'number' && Number.isFinite(budget) ? budget : null });
  } catch {
    return [];
  }
}

/**
 * Health of ONE job, 0-100: starts at 100 and every real problem takes a fixed, visible penalty (HEALTH.penalty):
 *   overrun       spent >= budget                                  -40
 *   fast_burn     the money runs well ahead of the calendar        -20   (open jobs only)
 *   negative_cash payments - expenses - advances < 0               -20
 *   overdue       the delivery date has passed                     -25   (open jobs only)
 *   alerts        every OTHER exception of the alert center         -5 each, at most -15 (the deadline and the critical overrun are the two factors above)
 * A finished job keeps only its facts (an overrun, negative cash, pending collection): it can never be late nor "burning fast".
 * @param opts { budget, now, alerts (a ready list of { kind, level }; otherwise projectAlerts computes it) }
 * @returns {{ score (integer 0-100), status: 'healthy'|'watch'|'critical', burn, factors: string[] }}
 */
export function computeProjectHealth(project, { budget = null, now, alerts } = {}) {
  const p = project && typeof project === 'object' ? project : {};
  const when = clock(now);
  const closed = isClosed(p);
  const burn = computeBurnRate(p, { budget, now: when });
  const list = Array.isArray(alerts) ? alerts : alertsOf(p, budget, when);

  const factors = [];
  let penalty = 0;
  const hit = (code, points) => {
    factors.push(code);
    penalty += points;
  };

  if (burn.pace === 'overrun') hit('overrun', HEALTH.penalty.overrun);
  else if (!closed && burn.pace === 'fast') hit('fast_burn', HEALTH.penalty.fast);
  if (projectLiquidity(p) < 0) hit('negative_cash', HEALTH.penalty.negativeCash);
  if (!closed && trafficLight(p.startDate, p.endDate, when).level === 'red') hit('overdue', HEALTH.penalty.overdue);
  const others = list.filter((a) => a && !(a.kind === 'deadline' || (a.kind === 'overrun' && a.level === 'critical')));
  if (others.length) hit('alerts', Math.min(HEALTH.penalty.alertCap, others.length * HEALTH.penalty.alert));

  const score = Math.min(100, Math.max(0, Math.round(100 - penalty)));
  return { score, status: healthStatus(score), burn, factors };
}

/** The budget of a project for the ranking: from `budgets` (a Map or object by project id, or a function), else the project's own quote total. null = unknown. */
function budgetFor(project, budgets, now) {
  if (budgets instanceof Map) return budgets.get(project.id) ?? null;
  if (typeof budgets === 'function') return budgets(project) ?? null;
  if (budgets && typeof budgets === 'object') return budgets[project.id] ?? null;
  try {
    return projectTotal(project, now);
  } catch {
    return null;
  }
}

/**
 * The open jobs, most urgent first: ascending health score; a tie goes to the nearest delivery date (no date last), then to the id, so the order is
 * always the same. The list is a new array (the input is not reordered); finished jobs are left out.
 * @param opts { now, budgets (Map | object | function: project id -> budget), alerts (ready list for every job, optional) }
 * @returns {{ project, health }[]}
 */
export function rankProjectsByUrgency(projects, { now, budgets, alerts } = {}) {
  const when = clock(now);
  return (Array.isArray(projects) ? projects : [])
    .filter((p) => p && typeof p === 'object' && !isClosed(p))
    .map((project) => ({ project, health: computeProjectHealth(project, { budget: budgetFor(project, budgets, when), now: when, alerts }) }))
    .sort((a, b) => {
      if (a.health.score !== b.health.score) return a.health.score - b.health.score;
      const ea = a.project.endDate || '9999-99-99';
      const eb = b.project.endDate || '9999-99-99';
      if (ea !== eb) return ea < eb ? -1 : 1;
      const ia = String(a.project.id ?? '');
      const ib = String(b.project.id ?? '');
      return ia < ib ? -1 : ia > ib ? 1 : 0;
    });
}
