// @vitest-environment node
// Project health 0-100 and burn rate: a pure, offline, deterministic engine (no UI, no network, no AI) built on the official ledger / projects / alerts rules.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { newProject } from '../src/lib/projects.js';
import { normalizeExpenses, normalizePayments } from '../src/lib/ledger.js';
import { computeBurnRate, computeProjectHealth, healthStatus, rankProjectsByUrgency, HEALTH } from '../src/lib/projectHealth.js';

const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime(); // 15 June 2026, local noon
const DAY = 86_400_000;
const exp = (amount, i = 0) => ({ id: `exp${String(i).padStart(5, '0')}`, amount, category: 'material', supplier: 'Sodimac', description: 'x', at: NOW - DAY });
const pay = (amount, i = 0) => ({ id: `pay${String(i).padStart(5, '0')}`, amount, at: NOW - DAY, note: 'Adelanto' });

/** A job running 1-30 June (29 days) unless told otherwise; created yesterday, so nothing is "forgotten" by the collection alert. */
const mk = ({ expenses = [], payments = [], start = '2026-06-01', end = '2026-06-30', closedAt = 0, name = 'Casa', id } = {}) => {
  const p = newProject({ regionCode: 'CL', name, startDate: start, endDate: end, now: NOW - DAY });
  return { ...p, ...(id ? { id } : {}), closedAt, expenses: normalizeExpenses(expenses.map(exp)), payments: normalizePayments(payments.map(pay)) };
};
const at = (day) => new Date(2026, 5, day, 12, 0, 0).getTime();
const burn = (p, budget, now = NOW) => computeBurnRate(p, { budget, now });

describe('computeBurnRate', () => {
  it('a job with no spending: zeros, an even pace and nothing to project', () => {
    const b = burn(mk(), 1000);
    expect(b).toMatchObject({ spent: 0, spentPct: 0, elapsedDays: 14, totalDays: 29, dailyBurn: 0, projectedTotal: 0, pace: 'ok', daysToBudgetZero: null });
    expect(b.elapsedPct).toBeCloseTo(48.28, 2);
  });

  it('a normal pace: percentages, daily burn, projection at the current rhythm and the days left before the money runs out', () => {
    const b = burn(mk({ expenses: [450] }), 1000);
    expect(b.spent).toBe(450);
    expect(b.spentPct).toBe(45);
    expect(b.dailyBurn).toBe(32.14); // 450 / 14 days
    expect(b.projectedTotal).toBe(932.14); // 450 / 14 x 29
    expect(b.daysToBudgetZero).toBe(17); // floor(550 / 32.14)
    expect(b.pace).toBe('ok');
  });

  it("'fast' = at least 25 % spent AND 15 points ahead of the calendar (the line itself counts)", () => {
    const p = (spent) => mk({ expenses: [spent], start: '2026-06-01', end: '2026-06-21' }); // 20 days; on the 11th: 10 days = 50 %
    expect(burn(p(6500), 10000, at(11)).pace).toBe('fast'); // 65 % - 50 % = exactly 15
    expect(burn(p(6499.99), 10000, at(11)).pace).toBe('ok'); // one cent short
    const early = (spent) => mk({ expenses: [spent], start: '2026-06-01', end: '2026-06-21' });
    expect(burn(early(2500), 10000, at(3)).pace).toBe('fast'); // 25 % spent, 10 % of the time: exactly 25 and +15
    expect(burn(early(2499.99), 10000, at(3)).pace).toBe('ok'); // under 25 %
    expect(burn(early(2500), 10000, at(4)).pace).toBe('ok'); // 15 % of the time: only +10
  });

  it('floating point never moves a line: 0.1 + 0.2 spent against a 0.3 budget is exactly 100 % (overrun)', () => {
    const b = burn(mk({ expenses: [0.1, 0.2] }), 0.3);
    expect(b.spent).toBe(0.3);
    expect(b.pace).toBe('overrun');
    expect(b.spentPct).toBe(100);
  });

  it("'overrun' = spent reached the budget; nothing is left, so 0 days", () => {
    expect(burn(mk({ expenses: [1000] }), 1000)).toMatchObject({ pace: 'overrun', daysToBudgetZero: 0 });
    const over = burn(mk({ expenses: [1500] }), 1000);
    expect(over).toMatchObject({ pace: 'overrun', spentPct: 150, daysToBudgetZero: 0 });
    expect(burn(mk({ expenses: [999.99] }), 1000).pace).not.toBe('overrun');
  });

  it("'unknown' without a valid budget (0, null, NaN, text, negative); the figures that need no budget still come out", () => {
    for (const budget of [0, null, undefined, NaN, Infinity, 'abc', -5]) {
      const b = burn(mk({ expenses: [300] }), budget);
      expect(b.pace, String(budget)).toBe('unknown');
      expect(b.spent).toBe(300);
      expect(b.spentPct).toBeNull();
      expect(b.daysToBudgetZero).toBeNull();
      expect(b.dailyBurn).toBe(21.43);
    }
  });

  it("'unknown' without usable dates: no percentages of time, no projection; an overrun is still an overrun", () => {
    for (const dates of [{ start: '', end: '' }, { start: '2026-06-01', end: '' }, { start: '2026-06-20', end: '2026-06-10' }, { start: 'x', end: 'y' }]) {
      const b = burn(mk({ expenses: [300], ...dates }), 1000);
      expect(b, JSON.stringify(dates)).toMatchObject({ pace: 'unknown', elapsedDays: 0, totalDays: 0, elapsedPct: null, dailyBurn: null, projectedTotal: null, daysToBudgetZero: null, spent: 300, spentPct: 30 });
    }
    expect(burn(mk({ expenses: [1200], start: '', end: '' }), 1000).pace).toBe('overrun');
  });

  it('a job that has not started: no elapsed days, no daily burn; spending before the start is "fast"', () => {
    const future = { start: '2026-06-20', end: '2026-07-20' };
    expect(burn(mk(future), 1000)).toMatchObject({ elapsedDays: 0, totalDays: 30, elapsedPct: 0, dailyBurn: null, projectedTotal: null, pace: 'ok', daysToBudgetZero: null });
    expect(burn(mk({ ...future, expenses: [300] }), 1000).pace).toBe('fast');
  });

  it('the first day (0 elapsed days) has no daily burn yet; a finished schedule caps at 100 % of the time', () => {
    expect(burn(mk({ expenses: [100] }), 1000, at(1))).toMatchObject({ elapsedDays: 0, dailyBurn: null, projectedTotal: null });
    const late = burn(mk({ expenses: [500] }), 1000, at(30) + 40 * DAY);
    expect(late).toMatchObject({ elapsedDays: 29, totalDays: 29, elapsedPct: 100 });
    expect(late.projectedTotal).toBe(500);
  });

  it('a closed job has no "days left": its figures are history', () => {
    const b = burn(mk({ expenses: [450], closedAt: NOW - DAY }), 1000);
    expect(b.daysToBudgetZero).toBeNull();
    expect(b.spent).toBe(450);
  });

  it('is pure: the same data and the same "now" give exactly the same answer and the project is not touched', () => {
    const p = Object.freeze(mk({ expenses: [450, 20] }));
    expect(burn(p, 1000)).toEqual(burn(p, 1000));
    expect(burn(p, 1000)).toEqual(burn(JSON.parse(JSON.stringify(p)), 1000));
  });

  it('junk input never throws', () => {
    for (const p of [null, undefined, {}, { expenses: 'x' }, { expenses: [null, { amount: 'a' }] }]) expect(() => computeBurnRate(p, { budget: 100, now: NOW })).not.toThrow();
    expect(computeBurnRate(null, { budget: 100, now: NOW }).pace).toBe('unknown');
    expect(() => computeBurnRate(mk())).not.toThrow(); // no options at all
  });
});

describe('healthStatus', () => {
  it('75+ healthy, 45-74 watch, below 45 critical', () => {
    expect([100, 75].map(healthStatus)).toEqual(['healthy', 'healthy']);
    expect([74, 45].map(healthStatus)).toEqual(['watch', 'watch']);
    expect([44, 0].map(healthStatus)).toEqual(['critical', 'critical']);
  });
});

describe('computeProjectHealth', () => {
  const health = (p, budget, extra = {}) => computeProjectHealth(p, { budget, now: NOW, ...extra });

  it('a quiet job in good shape: 100, healthy, no factors', () => {
    const h = health(mk({ expenses: [100], payments: [500] }), 1000);
    expect(h).toMatchObject({ score: 100, status: 'healthy', factors: [] });
    expect(h.burn.pace).toBe('ok');
  });

  it('over budget: the overrun factor and its penalty (the critical overrun alert is not counted twice)', () => {
    const h = health(mk({ expenses: [1200], payments: [2000] }), 1000);
    expect(h.factors).toContain('overrun');
    expect(h.factors).not.toContain('alerts');
    expect(h.score).toBe(100 - HEALTH.penalty.overrun);
    expect(h.burn.pace).toBe('overrun');
  });

  it('near the budget (the 85 % warning of the alert center) is one gentle "alerts" penalty, not an overrun', () => {
    const h = health(mk({ expenses: [900], payments: [2000] }), 1000, { alerts: undefined });
    expect(h.factors).toEqual(expect.arrayContaining(['alerts']));
    expect(h.factors).not.toContain('overrun');
    expect(h.score).toBe(100 - HEALTH.penalty.alert - HEALTH.penalty.fast); // 90 % spent at 48 % of the time is also a fast burn
  });

  it('fast burn: spending runs well ahead of the calendar', () => {
    const h = health(mk({ expenses: [1300], payments: [2000] }), 2000); // 65 % spent at 48 % of the time
    expect(h.burn.pace).toBe('fast');
    expect(h.factors).toEqual(['fast_burn']);
    expect(h.score).toBe(100 - HEALTH.penalty.fast);
  });

  it('negative cash: the contractor is financing the job (payments - expenses - advances < 0)', () => {
    const h = health(mk({ expenses: [100], payments: [] }), 1000);
    expect(h.factors).toContain('negative_cash');
    expect(h.score).toBeLessThan(100);
    const withAdvance = { ...mk({ expenses: [100], payments: [150] }), advances: [{ id: 'adv00001', worker: 'Juan', amount: 80, at: NOW - DAY }] };
    expect(health(withAdvance, 1000).factors).toContain('negative_cash'); // 150 - 100 - 80
    expect(health(mk({ expenses: [100], payments: [100] }), 1000).factors).not.toContain('negative_cash'); // exactly zero is not negative
  });

  it('overdue: the delivery date has passed on an open job', () => {
    const h = health(mk({ payments: [500], start: '2026-05-01', end: '2026-06-10' }), 1000);
    expect(h.factors).toContain('overdue');
    expect(h.factors).not.toContain('alerts'); // the deadline alert is the same fact
    expect(h.score).toBe(100 - HEALTH.penalty.overdue);
  });

  it('other alerts (collection, rentals, advances, receipts) are one small penalty each, capped; a given list replaces the computed one', () => {
    const one = health(mk({ payments: [500] }), 1000, { alerts: [{ id: 'a', kind: 'rental', level: 'late' }] });
    expect(one.factors).toEqual(['alerts']);
    expect(one.score).toBe(100 - HEALTH.penalty.alert);
    const many = health(mk({ payments: [500] }), 1000, { alerts: Array.from({ length: 9 }, (_, i) => ({ id: `a${i}`, kind: 'receipt', level: 'review' })) });
    expect(many.score).toBe(100 - HEALTH.penalty.alertCap);
    expect(health(mk({ payments: [500] }), 1000, { alerts: [] }).factors).toEqual([]);
    expect(health(mk({ payments: [500] }), 1000, { alerts: null }).score).toBe(100); // not a list: computed from the project
  });

  it('everything wrong at once stays an integer between 0 and 100, critical', () => {
    const h = health(mk({ expenses: [5000], payments: [], start: '2026-05-01', end: '2026-06-10' }), 1000, { alerts: Array.from({ length: 9 }, () => ({ kind: 'rental' })) });
    expect(h.factors).toEqual(expect.arrayContaining(['overrun', 'negative_cash', 'overdue', 'alerts']));
    expect(h.score).toBe(0);
    expect(h.status).toBe('critical');
    for (const x of [h, health(mk(), 1000), health(mk(), null), health(null, 1000)]) {
      expect(Number.isInteger(x.score)).toBe(true);
      expect(x.score).toBeGreaterThanOrEqual(0);
      expect(x.score).toBeLessThanOrEqual(100);
    }
  });

  it('statuses follow the score', () => {
    expect(health(mk({ expenses: [1200], payments: [2000] }), 1000).status).toBe('watch'); // 60
    expect(health(mk({ expenses: [1200], payments: [] }), 1000).status).toBe('critical'); // 40 - 20
  });

  it('no budget (0 / null): no budget factors, the rest still works', () => {
    for (const budget of [0, null, undefined]) {
      const h = health(mk({ expenses: [100], payments: [500] }), budget);
      expect(h.burn.pace).toBe('unknown');
      expect(h.factors).toEqual([]);
      expect(h.score).toBe(100);
    }
    expect(health(mk({ expenses: [100], payments: [] }), null).factors).toEqual(['negative_cash']);
  });

  it('a closed job: no false alarm of an active deadline or burn pace; real facts (money, overrun) still count', () => {
    const closed = mk({ closedAt: NOW - DAY, start: '2026-05-01', end: '2026-06-10', expenses: [100], payments: [500] });
    const h = health(closed, 1000);
    expect(h).toMatchObject({ score: 100, status: 'healthy', factors: [] });
    const overran = health(mk({ closedAt: NOW - DAY, start: '2026-05-01', end: '2026-06-10', expenses: [1500], payments: [2000] }), 1000);
    expect(overran.factors).toEqual(['overrun']);
    const fastClosed = health(mk({ closedAt: NOW - DAY, start: '2026-06-01', end: '2026-06-30', expenses: [1500], payments: [2000] }), 2000); // 75 % spent: the same figures would be "fast" on an open job
    expect(health(mk({ start: '2026-06-01', end: '2026-06-30', expenses: [1500], payments: [2000] }), 2000).factors).toContain('fast_burn');
    expect(fastClosed.factors).not.toContain('fast_burn');
    expect(fastClosed.burn.daysToBudgetZero).toBeNull();
  });

  it('a job that has not started is not overdue and has no pace problem', () => {
    const h = health(mk({ start: '2026-06-20', end: '2026-07-20', payments: [500] }), 1000);
    expect(h).toMatchObject({ score: 100, status: 'healthy', factors: [] });
  });

  it('is deterministic and pure with an injected now', () => {
    const p = Object.freeze(mk({ expenses: [700, 50], payments: [300] }));
    expect(health(p, 1500)).toEqual(health(p, 1500));
    expect(health(p, 1500)).toEqual(health(JSON.parse(JSON.stringify(p)), 1500));
  });

  it('junk input never throws', () => {
    for (const p of [null, undefined, {}, { expenses: 'x', payments: 5 }]) expect(() => computeProjectHealth(p, { budget: 100, now: NOW })).not.toThrow();
    expect(() => computeProjectHealth(mk())).not.toThrow();
  });
});

describe('rankProjectsByUrgency', () => {
  const a = mk({ id: 'aaaaaaaa', name: 'Sana', payments: [500], expenses: [100] });
  const b = mk({ id: 'bbbbbbbb', name: 'Sobrecosto', payments: [2000], expenses: [1200] });
  const c = mk({ id: 'cccccccc', name: 'Sin caja', payments: [], expenses: [100] });
  const closed = mk({ id: 'dddddddd', name: 'Cerrada', closedAt: NOW - DAY, expenses: [9000] });
  const budgets = new Map([['aaaaaaaa', 1000], ['bbbbbbbb', 1000], ['cccccccc', 1000], ['dddddddd', 1000]]);

  it('open jobs only, most urgent (lowest score) first, each with its health', () => {
    const ranked = rankProjectsByUrgency([a, closed, b, c], { now: NOW, budgets });
    expect(ranked.map((r) => r.project.id)).toEqual(['bbbbbbbb', 'cccccccc', 'aaaaaaaa']);
    expect(ranked.map((r) => r.health.score)).toEqual([...ranked.map((r) => r.health.score)].sort((x, y) => x - y));
    expect(ranked[0].health.factors).toContain('overrun');
    expect(ranked.some((r) => r.project.id === 'dddddddd')).toBe(false);
  });

  it('ties break by the nearest delivery date, then by id: the same input always gives the same order; the input is not reordered', () => {
    const x = mk({ id: 'xxxxxxxx', payments: [500], end: '2026-07-30' });
    const y = mk({ id: 'yyyyyyyy', payments: [500], end: '2026-06-30' });
    const z = mk({ id: 'zzzzzzzz', payments: [500], end: '2026-06-30' });
    const input = Object.freeze([z, x, y]);
    const ids = (list) => rankProjectsByUrgency(list, { now: NOW, budgets: new Map(list.map((p) => [p.id, 1000])) }).map((r) => r.project.id);
    expect(ids(input)).toEqual(['yyyyyyyy', 'zzzzzzzz', 'xxxxxxxx']);
    expect(ids([x, y, z])).toEqual(ids([z, y, x]));
    expect(input.map((p) => p.id)).toEqual(['zzzzzzzz', 'xxxxxxxx', 'yyyyyyyy']);
  });

  it('empty or junk lists give an empty list; a missing budget just means "unknown pace"', () => {
    expect(rankProjectsByUrgency([], { now: NOW })).toEqual([]);
    expect(rankProjectsByUrgency(null, { now: NOW })).toEqual([]);
    expect(rankProjectsByUrgency([null, a], { now: NOW, budgets: new Map() }).map((r) => r.project.id)).toEqual(['aaaaaaaa']);
  });
});

describe('no parallel formulas: the engine stands on the official ones', () => {
  const src = readFileSync(resolve(process.cwd(), 'src/lib/projectHealth.js'), 'utf8');
  it('uses expensesTotal, projectLiquidity, trafficLight, projectAlerts, isClosed and timeProgress from their own modules', () => {
    for (const [name, from] of [['expensesTotal', './ledger.js'], ['projectLiquidity', './ledger.js'], ['trafficLight', './projects.js'], ['isClosed', './projects.js'], ['projectAlerts', './alerts.js'], ['timeProgress', './workspaceModel.js']]) {
      expect(src, name).toMatch(new RegExp(`import \\{[^}]*\\b${name}\\b[^}]*\\} from '${from.replace('.', '\\.')}'`));
      expect(src, name).toContain(`${name}(`);
    }
  });
  it('has no UI, network, AI, clock or storage: pure', () => {
    expect(src).not.toMatch(/from '\.\.\/components|from 'react|fetch\(|localStorage|indexedDB|gemini|XMLHttpRequest|document\.|window\./i);
    expect((src.match(/Date\.now\(\)/g) || []).length).toBeLessThanOrEqual(1); // the clock is read in ONE place, only when the caller gave no `now`
    expect(src).not.toMatch(/86_?400_?000|DAY_MS/); // days come from timeProgress / trafficLight
  });
});
