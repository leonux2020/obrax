// @vitest-environment happy-dom
// Zero Stress alerts: the project tray exists ONLY with real exceptions; the Dashboard has a bell (left of PRO) that opens the
// global Action Center ("Allarmi" / "Nessun allarme per oggi").
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { I18nProvider } from '../src/lib/i18n.jsx';
import AlertTray from '../src/components/workspace/AlertTray.jsx';
import Dashboard from '../src/components/Dashboard.jsx';
import { newProject, toDayString } from '../src/lib/projects.js';
import { projectAlerts } from '../src/lib/alerts.js';
import { projectQuote } from '../src/lib/projectTotals.js';
import { DICT } from '../src/lib/dict.js';
import { click, q, deviceBack } from './helpers/appHarness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const day = (n) => toDayString(new Date(Date.now() + n * 86400000));

describe('AlertTray', () => {
  let host;
  let root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });
  const render = (node, lang = 'es') =>
    act(async () => {
      root.render(h(I18nProvider, { lang, regionCode: 'CL' }, node));
    });

  it('renders null with no alerts (undefined, null or empty): absolute visual silence', async () => {
    for (const alerts of [undefined, null, []]) {
      await render(h(AlertTray, { alerts }));
      expect(host.innerHTML).toBe('');
    }
  });

  it('a critical alert (over budget) is a soft red row; a warning stays amber', async () => {
    await render(h(AlertTray, { alerts: [{ id: 'a', kind: 'overrun', level: 'critical', text: 'Sobrecosto' }, { id: 'b', kind: 'overrun', level: 'warning', text: 'Casi' }] }));
    const [crit, warn] = [...host.querySelectorAll('[data-testid="ws-alert"]')];
    expect(crit.className).toMatch(/red-400/);
    expect(crit.className).not.toMatch(/amber/);
    expect(warn.className).toMatch(/amber-500/);
  });

  it('renders one amber row per real alert and no hard-coded mock text exists any more', async () => {
    await render(h(AlertTray, { alerts: [{ id: 'a', text: 'Algo vence' }, { id: 'b', text: 'Otra cosa' }] }));
    expect([...host.querySelectorAll('[data-testid="ws-alert"]')].map((n) => n.textContent)).toEqual(['Algo vence', 'Otra cosa']);
    expect(readFileSync('src/components/workspace/AlertTray.jsx', 'utf8')).not.toMatch(/ESCAVATORE|MOCK/i);
  });
});

describe('projectAlerts', () => {
  const t = (key, p) => `${key}|${p?.name ?? ''}`;
  const proj = (expenses) => ({ ...newProject({ regionCode: 'CL', name: 'X' }), expenses });
  const rent = (id, returnDate, extra = {}) => ({ id, description: id, category: 'tool_rental', returnDate, returned: false, ...extra });

  it('only rentals due today or overdue and not returned; a future / returned / non-rental expense is silent', () => {
    const list = projectAlerts(proj([rent('hoy', day(0)), rent('tarde', day(-2)), rent('futuro', day(3)), rent('devuelto', day(0), { returned: true }), { id: 'x', category: 'materials', returnDate: day(-1) }]), t);
    expect(list.map((a) => [a.id, a.level])).toEqual([['rental-hoy', 'today'], ['rental-tarde', 'late']]);
    expect(list[0].text).toBe('ws.alert.rentalToday|hoy');
    expect(list[1].text).toBe('ws.alert.rentalLate|tarde');
    expect(projectAlerts(proj([]), t)).toEqual([]);
  });

  const tt = (key, p) => `${key}|${p?.name ?? ''}|${p?.amount ?? ''}`;
  const money = (n) => `$${n}`;

  it('late collection: balance pending and >15 days without a payment -> "client · amount"; silent without budget, paid or recent', () => {
    const old = { ...newProject({ regionCode: 'CL', name: 'Casa', client: 'Ana' }), createdAt: Date.now() - 30 * 86400000 };
    expect(projectAlerts(old, tt, { budget: 1000, money }).map((a) => [a.kind, a.text])).toEqual([['collection', 'ws.alert.collection|Ana|$1000']]);
    expect(projectAlerts({ ...old, client: undefined, draft: { ...old.draft, project: { name: 'Casa', client: '' } } }, tt, { budget: 1000, money })[0].text).toBe('ws.alert.collection|Casa|$1000'); // no client: the project name
    expect(projectAlerts(old, tt, { budget: null, money })).toEqual([]);
    expect(projectAlerts({ ...old, payments: [{ id: 'p', amount: 1000, at: Date.now() }] }, tt, { budget: 1000, money })).toEqual([]);
    expect(projectAlerts({ ...old, createdAt: Date.now() - 3 * 86400000 }, tt, { budget: 1000, money })).toEqual([]);
    expect(projectAlerts({ ...old, closedAt: Date.now() }, tt, { budget: 1000, money })).toEqual([]);
  });

  it('deadline: only an exceeded delivery date alerts; the system never questions whether the work fits the typed dates; a finished project is silent', () => {
    const over = newProject({ regionCode: 'CL', name: 'Torre', startDate: day(-20), endDate: day(-2) });
    expect(projectAlerts(over, tt).map((a) => [a.kind, a.level, a.text])).toEqual([['deadline', 'late', 'ws.alert.deadlineLate|Torre|']]);
    const tight = newProject({ regionCode: 'CL', name: 'Torre', startDate: day(-1), endDate: day(0) }); // a 1-day window for any job: not our business
    expect(projectAlerts(tight, tt)).toEqual([]);
    expect(projectAlerts(tight, tt, { fits: false })).toEqual([]); // the old "plazo insuficiente" signal no longer exists
    expect(projectAlerts({ ...over, closedAt: Date.now() }, tt)).toEqual([]);
  });

  it('receipts: only review / failed rows of THIS project; pending, sending and other projects stay silent', () => {
    const p = proj([]);
    const queue = [
      { id: 'a', projectId: p.id, status: 'review' },
      { id: 'b', projectId: p.id, status: 'failed' },
      { id: 'c', projectId: p.id, status: 'pending' },
      { id: 'd', projectId: p.id, status: 'sending' },
      { id: 'e', projectId: 'otro', status: 'failed' },
    ];
    expect(projectAlerts(p, tt, { queue }).map((a) => [a.id, a.kind, a.text])).toEqual([
      ['receipt-a', 'receipt', 'ws.alert.receiptReview||'],
      ['receipt-b', 'receipt', 'ws.alert.receiptFailed||'],
    ]);
  });
});

describe('projectAlerts: overrun (real spending vs the budget, 100% offline)', () => {
  const tp = (key, p) => `${key}|${p?.name ?? ''}|${p?.pct ?? ''}`;
  const spent = (amounts) => amounts.map((amount, i) => ({ id: `g${i}`, category: 'materials', amount, description: 'x' }));
  const job = (amounts, extra = {}) => ({ ...newProject({ regionCode: 'CL', name: 'Torre' }), expenses: spent(amounts), ...extra });
  const overrun = (project, budget) => projectAlerts(project, tp, { budget }).filter((x) => x.kind === 'overrun');

  it('no budget (0, null, undefined, NaN, negative) or no spending: silence', () => {
    for (const budget of [0, null, undefined, NaN, -1000, '1000']) expect(overrun(job([5000]), budget), String(budget)).toEqual([]);
    expect(overrun(job([]), 1000)).toEqual([]);
    expect(overrun(job([0]), 1000)).toEqual([]);
    expect(overrun({ ...job([]), expenses: undefined }, 1000)).toEqual([]);
  });

  it('80 % of the budget: no alert', () => {
    expect(overrun(job([800]), 1000)).toEqual([]);
    expect(overrun(job([849.99]), 1000)).toEqual([]);
  });

  it('85 % up to 99.99 %: a warning (almost used up)', () => {
    for (const [amount, pct] of [[850, 85], [999, 99], [999.99, 99]]) {
      const [x] = overrun(job([amount]), 1000);
      expect(x, String(amount)).toMatchObject({ id: 'overrun', kind: 'overrun', level: 'warning', text: `ws.alert.overrunNear|Torre|${pct}` });
    }
  });

  it('100 % and 120 %: critical (over budget)', () => {
    expect(overrun(job([1000]), 1000)[0]).toMatchObject({ kind: 'overrun', level: 'critical', text: 'ws.alert.overrun|Torre|100' });
    expect(overrun(job([1200]), 1000)[0]).toMatchObject({ level: 'critical', text: 'ws.alert.overrun|Torre|120' });
    expect(overrun(job([700, 500]), 1000)[0].level).toBe('critical'); // many receipts add up through the ledger's own total
  });

  it('one alert at most; a finished job is silent; the pure ledger total is what is compared (discounts lower it)', () => {
    expect(overrun(job([600, 600]), 1000)).toHaveLength(1);
    expect(overrun(job([1200], { closedAt: Date.now() }), 1000)).toEqual([]);
    expect(overrun(job([1200, -300]), 1000)[0]).toMatchObject({ level: 'warning', text: 'ws.alert.overrunNear|Torre|90' }); // 900 net = 90 %: warning, not critical
  });

  it('it is deterministic and offline: same input, same answer, and no network API is touched', () => {
    const p = job([900]);
    expect(overrun(p, 1000)).toEqual(overrun(p, 1000));
    const src = readFileSync('src/lib/alerts.js', 'utf8');
    expect(src).not.toMatch(/fetch\(|XMLHttpRequest|navigator\.onLine|gemini/i);
    expect(src).toMatch(/expensesTotal/); // the ledger's official total, no parallel formula
  });

  it('every language says it, with the name and the percentage', () => {
    for (const lang of ['es', 'en', 'pt', 'it', 'fr', 'de']) {
      for (const k of ['ws.alert.overrun', 'ws.alert.overrunNear']) {
        expect(DICT[lang][k], `${lang} ${k}`).toMatch(/\{name\}/);
        expect(DICT[lang][k], `${lang} ${k}`).toMatch(/\{pct\}/);
      }
    }
  });
});

describe('projectAlerts: advances above the labour budget (100% offline)', () => {
  // The data model has no per-worker wage or attendance: what the quote EARMARKS for labour (quote.labor, via ledger.laborPool) is the official figure.
  const tp = (key, p) => `${key}|${p?.name ?? ''}|${p?.amount ?? ''}`;
  const money = (n) => 'M' + n;
  const crew = [{ id: 'w1', name: 'Ana', specialty: 'multi', notes: '' }, { id: 'w2', name: 'Luis', specialty: 'multi', notes: '' }, { id: 'w3', name: 'Rosa', specialty: 'multi', notes: '' }];
  const adv = (workerId, amount, i = 0) => ({ id: `a${workerId}${i}`, workerId, amount, at: Date.now() });
  const base = () => {
    const p = newProject({ regionCode: 'CL', name: 'Torre' });
    p.draft.partidas[0].dims = { ...p.draft.partidas[0].dims, length: 6, width: 4 };
    return { ...p, crew };
  };
  const labor = projectQuote(base()).quote.labor;
  const run = (over = {}) => projectAlerts({ ...base(), ...over }, tp, { money }).filter((x) => x.kind === 'advances');

  it('the fixture has a real labour line (otherwise the cases below would prove nothing)', () => {
    expect(projectQuote(base()).valid).toBe(true);
    expect(labor).toBeGreaterThan(100);
  });

  it('no advances: silence', () => {
    expect(run()).toEqual([]);
    expect(run({ advances: [] })).toEqual([]);
    expect(run({ advances: undefined })).toEqual([]);
    expect(run({ advances: [adv('w1', 0)] })).toEqual([]);
  });

  it('advances EQUAL to the labour budget (to the cent) or below: silence', () => {
    expect(run({ advances: [adv('w1', labor)] })).toEqual([]);
    expect(run({ advances: [adv('w1', labor / 2, 1), adv('w2', labor / 2, 2)] })).toEqual([]);
    expect(run({ advances: [adv('w1', labor - 1)] })).toEqual([]);
    expect(run({ advances: [adv('w1', 0.1), adv('w2', 0.2), adv('w3', labor - 0.3)] })).toEqual([]); // 0.1 + 0.2 + x: no float noise
  });

  it('advances above it: one warning with the excess to the cent', () => {
    const list = run({ advances: [adv('w1', labor + 50.5)] });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'advances', kind: 'advances', level: 'warning', text: 'ws.alert.advances|Torre|M50.5' });
    expect(run({ advances: [adv('w1', labor + 0.01)] })).toHaveLength(1); // one cent over is over
  });

  it('several workers: what counts is the sum given to the crew (and loose legacy advances too); still ONE alert', () => {
    const list = run({ advances: [adv('w1', labor * 0.5, 1), adv('w2', labor * 0.4, 2), adv('w3', labor * 0.3, 3)] });
    expect(list).toHaveLength(1);
    expect(list[0].text).toMatch(/^ws\.alert\.advances\|Torre\|M\d/);
    expect(Math.abs(Number(list[0].text.split('|M')[1]) - labor * 0.2)).toBeLessThan(0.02); // 20 % over, give or take the cents of each advance
    expect(run({ advances: [adv('nobody', labor + 10)] })).toHaveLength(1);
  });

  it('a finished job is silent; a quote that is not valid yet (no labour known) never raises a false alarm', () => {
    expect(run({ advances: [adv('w1', labor * 3)], closedAt: Date.now() })).toEqual([]);
    const blank = newProject({ regionCode: 'CL', name: 'Vacío' });
    expect(projectAlerts({ ...blank, advances: [adv('w1', 99999)] }, tp, { money }).filter((x) => x.kind === 'advances')).toEqual([]);
  });

  it('discounts (retentions, no cash) never count as advances; the ledger functions are reused, offline and deterministic', () => {
    expect(run({ advances: [adv('w1', labor)], discounts: [{ id: 'd1', workerId: 'w1', amount: 500, reason: 'x', at: Date.now() }] })).toEqual([]);
    const src = readFileSync('src/lib/alerts.js', 'utf8');
    expect(src).toMatch(/laborPool/);
    expect(src).not.toMatch(/fetch\(|XMLHttpRequest|navigator\.onLine|gemini/i);
    const p = { ...base(), advances: [adv('w1', labor + 5)] };
    expect(projectAlerts(p, tp, { money })).toEqual(projectAlerts(p, tp, { money }));
  });

  it('every language says it, with the name and the amount', () => {
    for (const lang of ['es', 'en', 'pt', 'it', 'fr', 'de']) {
      expect(DICT[lang]['ws.alert.advances'], lang).toMatch(/\{name\}/);
      expect(DICT[lang]['ws.alert.advances'], lang).toMatch(/\{amount\}/);
    }
  });
});

describe('Dashboard bell + GlobalAlerts', () => {
  let host;
  let root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });
  const mount = (projects, lang = 'it', onOpen = () => {}, receiptRows = []) =>
    act(async () => {
      root.render(h(I18nProvider, { lang, regionCode: 'CL' }, h(Dashboard, { projects, tab: 'active', onTab: () => {}, onNew: () => {}, onOpen, onPro: () => {}, receiptRows })));
    });
  const withRental = () => ({ ...newProject({ regionCode: 'CL', name: 'Casa Pérez', startDate: day(-3), endDate: day(10) }), expenses: [{ id: 'e1', description: 'Taladro', category: 'tool_rental', returnDate: day(0), returned: false }] });

  it('the bell is an outline SVG (1.5 px) right before the PRO button in the header', async () => {
    await mount([]);
    const bell = q('dash-bell');
    const pro = q('pro-scan');
    expect(bell).not.toBeNull();
    expect(bell.nextElementSibling).toBe(pro); // just to the left of PRO (one thin bar)
    const svg = bell.querySelector('svg');
    expect(svg.getAttribute('stroke-width')).toBe('1.5');
    expect(svg.getAttribute('stroke')).toBe('currentColor');
    expect(svg.getAttribute('fill')).toBe('none');
    expect(bell.className).toContain('min-h-[44px]');
    expect(bell.className).toContain('min-w-[44px]'); // the invisible touch area still meets the 44 px minimum
    expect(bell.className).toMatch(/(^|\s)p-2(\s|$)/);
    expect(bell.className).toContain('bg-transparent');
    // floating: nothing that draws a box around the icon
    expect(bell.className).not.toMatch(/(^|\s)(border|ring|shadow|rounded)(-\S+)?(\s|$)/);
    expect(bell.className).not.toMatch(/(^|\s)bg-(?!transparent)/);
    expect(bell.className).toMatch(/active:(opacity-50|scale-95)/); // subtle tactile feedback
    expect(q('dash-bell-dot')).toBeNull(); // nothing to report: no dot
  });

  it('opens the Action Center: title "Allarmi", dim centred "Nessun allarme per oggi", and it closes', async () => {
    await mount([]);
    expect(q('global-alerts')).toBeNull();
    await click(q('dash-bell'));
    const view = q('global-alerts');
    expect(view).not.toBeNull();
    expect(view.closest('[role="dialog"]').querySelector('h2').textContent).toBe('Allarmi');
    const empty = q('global-alerts-empty');
    expect(empty.textContent).toBe('Nessun allarme per oggi');
    expect(empty.className).toContain('text-neutral-500');
    expect(empty.className).toContain('text-center');
    expect(q('global-alerts-close')).toBeNull(); // no x: a full-screen sheet closed by Back / swipe
    expect(q('global-alerts').closest('[role="dialog"]')).not.toBeNull();
    await deviceBack();
    expect(q('global-alerts')).toBeNull();
  });

  it('with a real rental due, the bell shows an amber dot and the centre lists it; tapping opens that project', async () => {
    const p = withRental();
    const opened = [];
    await mount([p], 'it', (id) => opened.push(id));
    expect(q('dash-bell-dot')).not.toBeNull();
    await click(q('dash-bell'));
    expect(q('global-alerts-empty')).toBeNull();
    const row = q('global-alert');
    expect(row.textContent).toContain('Casa Pérez');
    expect(row.textContent).toContain('Restituzione di Taladro: scade oggi');
    await click(row);
    expect(opened).toEqual([p.id]);
    expect(q('global-alerts')).toBeNull();
  });

  it('the global bell also lists an exceeded deadline and failed / review receipts (and the project is opened by tapping)', async () => {
    const late = newProject({ regionCode: 'CL', name: 'Torre Sur', startDate: day(-20), endDate: day(-2) });
    const other = newProject({ regionCode: 'CL', name: 'Casa Norte', startDate: day(-1), endDate: day(30) });
    const rows = [{ id: 'r1', projectId: other.id, status: 'failed' }, { id: 'r2', projectId: other.id, status: 'review' }, { id: 'r3', projectId: other.id, status: 'pending' }];
    await mount([late, other], 'es', () => {}, rows);
    expect(q('dash-bell-dot')).not.toBeNull();
    await click(q('dash-bell'));
    const items = [...document.querySelectorAll('[data-testid="global-alert"]')].map((n) => [n.dataset.kind, n.textContent]);
    expect(items.map((i) => i[0])).toEqual(['deadline', 'receipt', 'receipt']);
    expect(items[0][1]).toContain('Plazo excedido: Torre Sur');
    expect(items[1][1]).toContain('Boleta fallida');
    expect(items[2][1]).toContain('Boleta pendiente de revisión');
    expect(items[1][1]).toContain('Casa Norte');
  });

  it('an old project WITHOUT a valid budget raises no collection alert (an amount is never invented)', async () => {
    const { projectTotal } = await import('../src/lib/projectTotals.js');
    const base = newProject({ regionCode: 'CL', name: 'Casa', client: 'Ana', startDate: day(-30), endDate: day(30) });
    const p = { ...base, createdAt: Date.now() - 40 * 86400000 };
    expect(projectTotal(p)).toBeNull();
    await mount([p], 'es');
    expect(q('dash-bell-dot')).toBeNull();
  });

  it('the new keys exist in the six languages with the same placeholders', async () => {
    const { DICT: all } = await import('../src/lib/dict.js');
    for (const k of ['ws.alerts.title', 'ws.alerts.none', 'ws.alert.rentalToday', 'ws.alert.rentalLate', 'ws.alert.collection', 'ws.alert.deadlineLate', 'ws.alert.receiptReview', 'ws.alert.receiptFailed']) {
      for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de']) expect(all[lang][k], `${lang}:${k}`).toBeTruthy();
    }
    expect(DICT.es['ws.alert.deadlineShort']).toBeUndefined(); // the "plazo insuficiente" alert is gone for good
    expect(DICT.it['ws.alerts.title']).toBe('Allarmi');
    expect(DICT.it['ws.alerts.none']).toBe('Nessun allarme per oggi');
  });
});
