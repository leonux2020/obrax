// @vitest-environment happy-dom
// Dashboard, desktop only (>= 1024 px): "Salud de obra" lists the open jobs from the most urgent (lowest score) with their score, status colour and spending pace.
// The engine is lib/projectHealth.js (rankProjectsByUrgency); the panel only draws it. Absent on a phone and when there is nothing to show.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../src/lib/i18n.jsx';
import Dashboard from '../src/components/Dashboard.jsx';
import { newProject, toDayString } from '../src/lib/projects.js';
import { normalizeExpenses, normalizePayments } from '../src/lib/ledger.js';
import { projectTotal } from '../src/lib/projectTotals.js';
import { DICT } from '../src/lib/dict.js';
import { setViewport, PHONE, DESKTOP } from './helpers/viewport.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const day = (n) => toDayString(new Date(Date.now() + n * 86_400_000));
const read = (rel) => readFileSync(resolve(process.cwd(), rel), 'utf8');

let host;
let root;
const q = (id) => host.querySelector(`[data-testid="${id}"]`);
const qa = (id) => [...host.querySelectorAll(`[data-testid="${id}"]`)];
const click = (el) => act(async () => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const mount = (projects, { tab = 'active', onOpen = () => {}, lang = 'es' } = {}) =>
  act(async () => {
    root.render(h(I18nProvider, { lang, regionCode: 'CL' }, h(Dashboard, { projects, tab, onTab: () => {}, onNew: () => {}, onOpen, onPro: () => {}, receiptRows: [] })));
  });

const exp = (amount, i = 0) => ({ id: `exp${String(i).padStart(5, '0')}`, amount, category: 'material', supplier: 'Sodimac', description: 'x', at: Date.now() - 1000 });
const rent = (i) => ({ id: `rent${String(i).padStart(4, '0')}`, amount: 1, category: 'tool_rental', supplier: 'Alquiler', description: 'Taladro', returnDate: day(-2), returned: false, at: Date.now() - 1000 });
const pay = (amount) => ({ id: 'pay00001', amount, at: Date.now() - 1000, note: 'Adelanto' });
const job = (id, name, { start = -10, end = 20, expenses = [], payments = [], closedAt = 0, measured = false } = {}) => {
  const p = newProject({ regionCode: 'CL', name, startDate: day(start), endDate: day(end), now: Date.now() - 1000 });
  if (measured) p.draft.partidas[0].dims = { ...p.draft.partidas[0].dims, length: 6, width: 4 };
  return { ...p, id, closedAt, expenses: normalizeExpenses(expenses), payments: normalizePayments(payments.map(pay)) };
};

// score 100 (nothing wrong) / 55 (late + the contractor finances it) / 40 (late + finances it + three rentals overdue)
const sana = () => job('aaaaaaaa', 'Obra Sana', { payments: [500] });
const atrasada = () => job('bbbbbbbb', 'Obra Atrasada', { end: -5, expenses: [exp(100)] });
const critica = () => job('cccccccc', 'Obra Crítica', { end: -5, expenses: [exp(100), rent(1), rent(2), rent(3)] });

beforeEach(() => {
  window.innerWidth = DESKTOP;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  window.innerWidth = PHONE;
  host.remove();
  vi.restoreAllMocks();
});

describe('Salud de obra panel', () => {
  it('desktop: the open jobs from the most urgent (lowest score) with name, score and status', async () => {
    await mount([sana(), atrasada(), critica()]);
    expect(q('health-panel')).not.toBeNull();
    const rows = qa('health-row');
    expect(rows.map((r) => r.dataset.projectId)).toEqual(['cccccccc', 'bbbbbbbb', 'aaaaaaaa']);
    expect(rows.map((r) => r.querySelector('[data-testid="health-score"]').textContent)).toEqual(['40', '55', '100']);
    expect(rows.map((r) => r.dataset.status)).toEqual(['critical', 'watch', 'healthy']);
    expect(rows.map((r) => r.querySelector('[data-testid="health-name"]').textContent)).toEqual(['Obra Crítica', 'Obra Atrasada', 'Obra Sana']);
    expect(q('health-panel').textContent).toContain(DICT.es['health.title']);
  });

  it('each status has its own soft colour, and the state also has a word for screen readers (never colour alone)', async () => {
    await mount([sana(), atrasada(), critica()]);
    const [crit, watch, ok] = qa('health-row').map((r) => r.querySelector('[data-testid="health-score"]'));
    expect(crit.className).toMatch(/text-red-400\/90/);
    expect(watch.className).toMatch(/text-amber-400\/90/);
    expect(ok.className).toMatch(/text-brand\/90/);
    const [r1, r2, r3] = qa('health-row');
    expect(r1.getAttribute('aria-label')).toContain(DICT.es['health.status.critical']);
    expect(r2.getAttribute('aria-label')).toContain(DICT.es['health.status.watch']);
    expect(r3.getAttribute('aria-label')).toContain(DICT.es['health.status.healthy']);
    expect(r1.getAttribute('aria-label')).toContain('Obra Crítica');
    expect(r1.getAttribute('aria-label')).toContain('40');
  });

  it('phone (< 1024 px): no panel at all', async () => {
    window.innerWidth = PHONE;
    await mount([sana(), atrasada(), critica()]);
    expect(q('health-panel')).toBeNull();
    expect(qa('health-row')).toHaveLength(0);
    expect(host.textContent).not.toContain(DICT.es['health.title']);
    expect(qa('project-card').length).toBeGreaterThan(0); // the normal list is untouched
  });

  it('follows the window live: the edge is exactly 1024 px', async () => {
    window.innerWidth = 1023;
    await mount([sana(), critica()]);
    expect(q('health-panel')).toBeNull();
    await setViewport(1024);
    expect(q('health-panel')).not.toBeNull();
    await setViewport(PHONE);
    expect(q('health-panel')).toBeNull();
  });

  it('clicking a job opens THAT project with the existing handler', async () => {
    const onOpen = vi.fn();
    await mount([sana(), atrasada(), critica()], { onOpen });
    await click(qa('health-row')[1]);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith('bbbbbbbb');
    await click(qa('health-row')[0]);
    expect(onOpen).toHaveBeenLastCalledWith('cccccccc');
  });

  it('every row is a real touch target with physical feedback', async () => {
    await mount([sana(), critica()]);
    for (const r of qa('health-row')) {
      expect(r.tagName).toBe('BUTTON');
      expect(r.className).toMatch(/min-h-\[(4[8-9]|[5-9]\d)px\]/);
      expect(r.className).toContain('active:scale-95');
      expect(r.className).toContain('active:opacity-70');
    }
  });

  it('silence: no open jobs (none, only finished, or the Historial tab) means no panel and no empty container', async () => {
    await mount([]);
    expect(q('health-panel')).toBeNull();
    await mount([job('dddddddd', 'Cerrada', { closedAt: Date.now() - 1000 })]);
    expect(q('health-panel')).toBeNull();
    expect(host.querySelectorAll('section').length).toBe(0);
    await mount([sana(), job('dddddddd', 'Cerrada', { closedAt: Date.now() - 1000 })], { tab: 'history' });
    expect(q('health-panel')).toBeNull();
  });

  it('a finished job never appears in the panel', async () => {
    await mount([sana(), job('dddddddd', 'Cerrada', { closedAt: Date.now() - 1000, expenses: [exp(99_999_999)] })]);
    expect(qa('health-row').map((r) => r.dataset.projectId)).toEqual(['aaaaaaaa']);
  });

  it('a quiet job shows no pace line at all', async () => {
    await mount([sana()]);
    expect(qa('health-pace')).toHaveLength(0);
  });

  it('pace: "budget used up" when the spending reached the budget', async () => {
    const p = job('eeeeeeee', 'Obra Gastada', { measured: true, payments: [1] });
    const total = projectTotal(p, Date.now());
    expect(total).toBeGreaterThan(0);
    await mount([{ ...p, expenses: normalizeExpenses([exp(total + 1)]) }]);
    const row = qa('health-row')[0];
    expect(row.querySelector('[data-testid="health-pace"]').textContent).toBe(DICT.es['health.pace.overrun']);
    expect(row.dataset.status).not.toBe('healthy');
  });

  it('pace: "spending ahead of the schedule" + the days the budget lasts when it runs out before the job ends', async () => {
    const p = job('ffffffff', 'Obra Rápida', { measured: true, start: -2, end: 18, payments: [1] }); // 10 % of the time gone
    const total = projectTotal(p, Date.now());
    await mount([{ ...p, expenses: normalizeExpenses([exp(Math.round(total * 0.6 * 100) / 100)]) }]); // 60 % of the money gone
    const text = qa('health-pace')[0].textContent;
    expect(text).toContain(DICT.es['health.pace.fast']);
    expect(text).toContain(DICT.es['health.pace.days'].replace('{n}', '1'));
  });

  it('pace: only the days left when the rhythm is normal but the money would not reach the end; silent when it does', async () => {
    const tight = job('gggggggg', 'Obra Justa', { measured: true, start: -8, end: 12, payments: [1] }); // 40 % of the time gone
    const total = projectTotal(tight, Date.now());
    await mount([{ ...tight, expenses: normalizeExpenses([exp(Math.round(total * 0.45 * 100) / 100)]) }]); // 45 % spent: 9 days left, 12 to go
    const text = qa('health-pace')[0].textContent;
    expect(text).toBe(DICT.es['health.pace.days'].replace('{n}', '9'));
    const fine = job('hhhhhhhh', 'Obra Holgada', { measured: true, start: -8, end: 12, payments: [1] });
    await mount([{ ...fine, expenses: normalizeExpenses([exp(Math.round(projectTotal(fine, Date.now()) * 0.2 * 100) / 100)]) }]); // 20 %: lasts far beyond the end
    expect(qa('health-pace')).toHaveLength(0);
  });

  it('the panel does not touch the normal list, the tabs or the pills', async () => {
    await mount([sana(), atrasada(), critica()]);
    expect(qa('project-card')).toHaveLength(3);
    expect(q('tab-active')).not.toBeNull();
    expect(q('dash-pills')).not.toBeNull();
  });
});

describe('quiet, OLED, reused', () => {
  it('the panel has no borders, dividers, grey fills, wide tracking or heavy type; every control has feedback', () => {
    const src = read('src/components/DesktopHealthPanel.jsx');
    expect(src).not.toMatch(/(?<![\w-])border(?![\w-])|border-\w|divide-|<hr|ring-|outline|bg-gray|bg-neutral|bg-zinc|tracking-|font-(semibold|bold|extrabold)|text-\[\d+px\]/);
    expect(src).toContain('active:scale-95');
    expect(src).toContain('active:opacity-70');
  });
  it('the engine is lib/projectHealth.js and the desktop rule is the app one (useIsDesktop); no formula of its own', () => {
    const panel = read('src/components/DesktopHealthPanel.jsx');
    expect(panel).toMatch(/import \{[^}]*rankProjectsByUrgency[^}]*\} from '\.\.\/lib\/projectHealth\.js'/);
    expect(panel).not.toMatch(/expensesTotal|projectLiquidity|trafficLight|1024|matchMedia|innerWidth/);
    const dash = read('src/components/Dashboard.jsx');
    expect(dash).toMatch(/import \{ useIsDesktop \} from '\.\.\/lib\/useIsDesktop\.js'/);
    expect(dash).toContain('DesktopHealthPanel');
    expect(dash).not.toMatch(/1024|matchMedia|innerWidth/);
  });
  it('the texts exist in the 6 languages, differ from Spanish and keep {n}', () => {
    const keys = ['health.title', 'health.status.healthy', 'health.status.watch', 'health.status.critical', 'health.pace.overrun', 'health.pace.fast', 'health.pace.days'];
    for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de'])
      for (const k of keys) {
        const s = DICT[lang][k];
        expect(typeof s, `${lang}:${k}`).toBe('string');
        expect(s.length, `${lang}:${k}`).toBeGreaterThan(0);
        if (lang !== 'es') expect(s, `${lang}:${k}`).not.toBe(DICT.es[k]);
      }
    for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de']) expect(DICT[lang]['health.pace.days'], lang).toContain('{n}');
  });
});
