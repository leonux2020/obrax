// @vitest-environment happy-dom
// Lote 14B, creation "Geo-First": "+" opens a quick sheet (name + place; nothing else is asked), the place is required but offline-safe, the last place used is
// one tap away, the optional details (client, client phone, work type, model, dates, market) live in a closed accordion, and nothing is written until "Crear".
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import App, { resetBoot } from '../src/App.jsx';
import ProjectSheet from '../src/components/ProjectSheet.jsx';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { DICT } from '../src/lib/dict.js';
import { FREE_PROJECT_LIMIT } from '../src/lib/pro.js';
import { newProject } from '../src/lib/projects.js';
import { projectStore } from '../src/lib/projectStore.js';
import { resetToasts } from '../src/lib/notify.js';
import { q, flush, click, createHost, deviceBack } from './helpers/appHarness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const setNative = async (el, value) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const SANTIAGO = { lat: -33.4489, lng: -70.6693, label: 'Santiago' };

// ---- the sheet on its own --------------------------------------------------------------------------------------------------------------------
describe('ProjectSheet new-form (Geo-First)', () => {
  let host;
  let root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const mount = (props = {}) =>
    act(async () => {
      root.render(h(I18nProvider, { lang: 'es', regionCode: 'CL' }, h(ProjectSheet, { onSave: () => {}, onClose: () => {}, requirePlace: true, searchDelay: 20, ...props })));
    });
  const save = () => click(q('project-save'));
  const dates = () => [...q('new-form').querySelectorAll('input[type="date"]')];

  it('shows just two fields (name with focus, place) and a closed accordion; the details are not in view', async () => {
    await mount();
    expect(q('new-form')).not.toBeNull();
    expect(document.activeElement).toBe(q('project-name'));
    expect(q('project-city')).not.toBeNull();
    const toggle = q('project-more-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe('+ Cliente, faena y fechas');
    expect(toggle.className).toContain('min-h-[44px]');
    expect(q('project-more').hidden).toBe(true);
    expect(q('project-market').closest('[data-testid="project-more"]')).toBe(q('project-more')); // the market is no longer in the main view
    expect(q('new-form').className).toContain('space-y-8');
  });

  it('cannot be created without a name, nor without a place (a short notice says what is missing); a place is the city OR a picked point', async () => {
    const onSave = vi.fn();
    await mount({ onSave });
    expect(q('project-save').disabled).toBe(true);
    expect(q('project-place-required')).toBeNull(); // nothing nags before the user starts
    await setNative(q('project-name'), 'Casa Silva');
    expect(q('project-save').disabled).toBe(true);
    expect(q('project-place-required').textContent).toBe('Indica la ciudad de la obra para crearla.');
    await save();
    await act(async () => q('new-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(onSave).not.toHaveBeenCalled();
    await setNative(q('project-city'), '   ');
    expect(q('project-save').disabled).toBe(true);
    await setNative(q('project-city'), 'Maipú');
    expect(q('project-save').disabled).toBe(false);
    expect(q('project-place-required')).toBeNull();
    await setNative(q('project-name'), '  ');
    expect(q('project-save').disabled).toBe(true);
  });

  it('OFFLINE: a hand-typed city (no suggestion picked, the search failing) creates the job, with no point yet', async () => {
    const onSave = vi.fn();
    const search = vi.fn(async () => {
      throw new Error('offline');
    });
    await mount({ onSave, search });
    await setNative(q('project-name'), 'Casa Silva');
    await setNative(q('project-city'), 'Concepción');
    await flush(60);
    expect(q('project-city-results')).toBeNull();
    await save();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0]).toMatchObject({ name: 'Casa Silva', cityOrRegion: 'Concepción', location: null });
  });

  it('the last place is ONE tap away (44 px): city + point copied at once, no network, no search; shown only when there is one', async () => {
    await mount();
    expect(q('project-city-last')).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(host);
    const onSave = vi.fn();
    const search = vi.fn(async () => []);
    const reverse = vi.fn();
    const locate = vi.fn();
    await mount({ onSave, search, reverse, locate, lastPlace: { cityOrRegion: 'Santiago', location: SANTIAGO } });
    const chip = q('project-city-last');
    expect(chip.className).toContain('min-h-[44px]');
    expect(chip.className).toContain('active:scale-95');
    expect(chip.textContent).toContain('Santiago');
    expect(chip.getAttribute('aria-label')).toBe('Usar la última localidad: Santiago');
    expect(chip.className).not.toMatch(/\bborder|bg-neutral|bg-gray/);
    await setNative(q('project-name'), 'Casa Norte');
    await click(chip);
    expect(q('project-city').value).toBe('Santiago');
    expect(q('project-save').disabled).toBe(false);
    await flush(60);
    expect(search).not.toHaveBeenCalled();
    expect(reverse).not.toHaveBeenCalled();
    expect(locate).not.toHaveBeenCalled();
    await save();
    expect(onSave.mock.calls[0][0]).toMatchObject({ name: 'Casa Norte', cityOrRegion: 'Santiago', location: SANTIAGO });
  });

  it('the chip carries the market of that place, and a point without a label gets the city as label', async () => {
    const onSave = vi.fn();
    await mount({ onSave, lastPlace: { cityOrRegion: 'Roma', regionCode: 'IT', location: { lat: 41.9, lng: 12.5, label: '' } }, detectRegion: () => 'CL' });
    await setNative(q('project-name'), 'Casa Roma');
    await click(q('project-city-last'));
    await save();
    expect(onSave.mock.calls[0][0]).toMatchObject({ regionCode: 'IT', cityOrRegion: 'Roma', location: { lat: 41.9, lng: 12.5, label: 'Roma' } });
  });

  it('the accordion opens on tap and holds client, client phone (tel), model, work type, dates and market; all of it reaches the payload', async () => {
    const onSave = vi.fn();
    await mount({ onSave });
    await click(q('project-more-toggle'));
    expect(q('project-more-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(q('project-more').hidden).toBe(false);
    const panel = q('project-more');
    for (const id of ['project-client', 'project-client-phone', 'budget-model', 'project-market']) expect(panel.contains(q(id)), id).toBe(true);
    expect(q('project-client-phone').type).toBe('tel');
    expect(q('project-client-phone').className).toContain('border-b');
    expect(dates()).toHaveLength(2);
    expect(dates()[0].value).toMatch(/^\d{4}-\d{2}-\d{2}$/); // starts today
    expect(dates()[1].value).toBe('');
    expect(q('work-type-block')).toBeNull(); // the type waits for the model (as before)
    await click(q('budget-detailed'));
    await click(q('worktype-remodel'));
    await setNative(q('project-name'), 'Casa Silva');
    await setNative(q('project-city'), 'Maipú');
    await setNative(q('project-client'), 'Ana Silva');
    await setNative(q('project-client-phone'), '+56 9 8765 4321');
    await setNative(dates()[0], '2026-12-01');
    await setNative(dates()[1], '2026-12-20');
    await save();
    expect(onSave.mock.calls[0][0]).toMatchObject({
      name: 'Casa Silva',
      cityOrRegion: 'Maipú',
      client: 'Ana Silva',
      clientPhone: '+56 9 8765 4321',
      budgetModel: 'detailed',
      workType: 'remodel',
      startDate: '2026-12-01',
      endDate: '2026-12-20',
    });
  });

  it('the phone field only keeps what a phone has; the dates keep their start <= end rule', async () => {
    const onSave = vi.fn();
    await mount({ onSave });
    await click(q('project-more-toggle'));
    await setNative(q('project-name'), 'Casa');
    await setNative(q('project-city'), 'Maipú');
    await setNative(q('project-client-phone'), 'javascript:alert(1) +56<b>9</b>');
    expect(q('project-client-phone').value).toMatch(/^[0-9+\-() ]*$/);
    await setNative(dates()[0], '2026-12-10');
    await setNative(dates()[1], '2026-12-01');
    expect(q('project-save').disabled).toBe(true);
    expect(q('new-form').querySelector('[role="alert"]')).not.toBeNull();
    await save();
    expect(onSave).not.toHaveBeenCalled();
    await setNative(dates()[1], '2026-12-11');
    await save();
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('without requirePlace (any other caller) the sheet saves as it always did', async () => {
    const onSave = vi.fn();
    await mount({ onSave, requirePlace: false });
    expect(q('project-save').disabled).toBe(false);
    await save();
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});

describe('ProjectSheet edit-form: the client phone', () => {
  let host;
  let root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  it('sits next to the client, shows the saved phone, and an empty field is sent as "" (to clear it)', async () => {
    const onSave = vi.fn();
    const p = newProject({ regionCode: 'CL', name: 'Casa Silva', client: 'Ana Silva', cityOrRegion: 'Maipú' });
    p.draft.project.clientPhone = '+56 9 8765 4321';
    await act(async () => {
      root.render(h(I18nProvider, { lang: 'es', regionCode: 'CL' }, h(ProjectSheet, { project: p, onSave, onClose: () => {}, onDelete: () => {} })));
    });
    const form = q('edit-form');
    const phone = q('project-client-phone');
    expect(phone.type).toBe('tel');
    expect(phone.value).toBe('+56 9 8765 4321');
    expect(q('project-more-toggle')).toBeNull(); // editing keeps its full layout
    const order = [...form.querySelectorAll('input')];
    expect(order.indexOf(phone)).toBe(order.indexOf(q('project-client')) + 1);
    await setNative(phone, '');
    await click(q('project-save'));
    expect(onSave.mock.calls[0][0]).toMatchObject({ clientPhone: '', client: 'Ana Silva' });
  });
});

// ---- the whole app ---------------------------------------------------------------------------------------------------------------------------
describe('"+" in the app: the sheet, nothing written until Crear', () => {
  let app;
  const stored = () => projectStore.load();
  beforeEach(async () => {
    localStorage.clear();
    resetToasts();
    localStorage.setItem('cp.settings.v1', JSON.stringify({ region: 'CL', lang: 'es' }));
    localStorage.setItem('cp.user.v1', JSON.stringify({ provider: 'local', name: 'Ana' }));
    localStorage.setItem('cp.company.v1', JSON.stringify({ name: 'Aurora' }));
    localStorage.setItem('cp.profile.v1', JSON.stringify({ onboarded: true }));
    for (const p of await projectStore.load()) await projectStore.remove(p.id);
  });
  afterEach(() => {
    app?.unmount();
    localStorage.clear();
  });
  const start = async () => {
    resetBoot(); // the stored jobs are read once per boot
    app = createHost(App);
    await app.mount();
    await flush(200); // the stored jobs load
  };
  const snapshot = () => JSON.stringify(Object.entries(localStorage).sort());

  it('opens the quick sheet (no workspace, no draft) and cancelling writes NOTHING: no project, no localStorage change', async () => {
    await start();
    const before = snapshot();
    await click(q('fab-new'));
    expect(q('new-form')).not.toBeNull();
    expect(q('project-workspace')).toBeNull();
    expect(q('draft-bar')).toBeNull();
    await setNative(q('project-name'), 'Casa Silva');
    await setNative(q('project-city'), 'Maipú');
    await click(q('project-more-toggle'));
    await setNative(q('project-client'), 'Ana');
    await deviceBack(); // closing the sheet from the device
    await flush(60);
    if (q('new-form')) await click(q('sheet-backdrop'));
    await flush(60);
    expect(q('new-form')).toBeNull();
    expect(await stored()).toHaveLength(0);
    expect(snapshot()).toBe(before);
    expect(q('fab-new')).not.toBeNull();
  });

  it('creates the whole job (place, client, phone, type, model, dates, market) and lands in its workspace, with the place already in the header', async () => {
    await start();
    await click(q('fab-new'));
    await click(q('project-more-toggle'));
    await setNative(q('project-name'), 'Casa Silva');
    await setNative(q('project-city'), 'Maipú');
    await setNative(q('project-client'), 'Ana Silva');
    await setNative(q('project-client-phone'), '+56 9 8765 4321');
    await click(q('budget-detailed'));
    await click(q('worktype-remodel'));
    await setNative(q('new-form').querySelectorAll('input[type="date"]')[0], '2026-12-01');
    await setNative(q('new-form').querySelectorAll('input[type="date"]')[1], '2026-12-20');
    await click(q('project-save'));
    await flush(400);
    expect(q('new-form')).toBeNull();
    expect(q('project-workspace')).not.toBeNull();
    expect(q('draft-bar')).toBeNull();
    expect(q('ws-title').textContent).toBe('Casa Silva');
    expect(q('ws-location').textContent).toBe('Maipú');
    expect(q('ws-zone-c')).not.toBeNull(); // a real job: the dock, no simulation
    const [saved] = await stored();
    expect(saved).toMatchObject({ cityOrRegion: 'Maipú', location: null, budgetModel: 'detailed', workType: 'remodel', startDate: '2026-12-01', endDate: '2026-12-20' });
    expect(saved.draft.project).toEqual({ name: 'Casa Silva', client: 'Ana Silva', clientPhone: '+56 9 8765 4321' });
    expect(saved.draft.regionCode).toBe('CL');
    expect(saved.draft.mode).toBe('project');
  });

  it('with just a name and a city the rest is a normal job: no phone key, today as start, market of the device', async () => {
    await start();
    await click(q('fab-new'));
    await setNative(q('project-name'), 'Casa Simple');
    await setNative(q('project-city'), 'Temuco');
    await click(q('project-save'));
    await flush(400);
    const [saved] = await stored();
    expect(saved.draft.project).toEqual({ name: 'Casa Simple', client: '' });
    expect(saved.startDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(saved.draft.regionCode).toBe('CL');
  });

  it('the chip offers the place of the latest job WITH its point: one tap and the new job is born with it (weather and radius from second 1)', async () => {
    localStorage.setItem('cp.pro.sim.v1', '1'); // 19B: the free plan is ONE job; this test is not about that limit, it needs several jobs (PRO on)
    const first = newProject({ regionCode: 'CL', name: 'Casa Vieja', cityOrRegion: 'Santiago', location: SANTIAGO });
    await projectStore.save(first);
    await start();
    await click(q('fab-new'));
    expect(q('project-city-last').textContent).toContain('Santiago');
    await setNative(q('project-name'), 'Casa Nueva');
    await click(q('project-city-last'));
    await click(q('project-save'));
    await flush(400);
    const created = (await stored()).find((p) => p.draft.project.name === 'Casa Nueva');
    expect(created.cityOrRegion).toBe('Santiago');
    expect(created.location).toEqual(SANTIAGO);
    expect(q('ws-location').textContent).toBe('Santiago');
  });

  it('no chip while no job has a place', async () => {
    await projectStore.save(newProject({ regionCode: 'CL', name: 'Sin lugar' }));
    await start();
    await click(q('fab-new'));
    expect(q('project-city-last')).toBeNull();
  });

  it('the free plan limit still opens the paywall instead of the sheet', async () => {
    for (let i = 1; i <= FREE_PROJECT_LIMIT; i += 1) await projectStore.save(newProject({ regionCode: 'CL', name: `Obra ${i}`, cityOrRegion: 'Santiago' }));
    await start();
    await click(q('fab-new'));
    expect(q('pro-paywall')).not.toBeNull();
    expect(q('new-form')).toBeNull();
  });

  it('editing the job adds, corrects and clears the client phone (the key leaves with it)', async () => {
    await projectStore.save(newProject({ regionCode: 'CL', name: 'Casa Silva', client: 'Ana Silva', cityOrRegion: 'Santiago' }));
    await start();
    await click(q('project-card'));
    await click(q('ws-edit'));
    await setNative(q('project-client-phone'), '+56 9 1111 2222');
    await click(q('project-save'));
    await flush(400);
    expect((await stored())[0].draft.project).toEqual({ name: 'Casa Silva', client: 'Ana Silva', clientPhone: '+56 9 1111 2222' });
    await click(q('ws-edit'));
    expect(q('project-client-phone').value).toBe('+56 9 1111 2222');
    await setNative(q('project-client-phone'), '+56 9 3333 4444');
    await click(q('project-save'));
    await flush(400);
    expect((await stored())[0].draft.project.clientPhone).toBe('+56 9 3333 4444');
    await click(q('ws-edit'));
    await setNative(q('project-client-phone'), '');
    await click(q('project-save'));
    await flush(400);
    expect((await stored())[0].draft.project).toEqual({ name: 'Casa Silva', client: 'Ana Silva' });
  });
});

describe('source and words', () => {
  const read = (f) => readFileSync(f, 'utf8');
  it('the sheet keeps the Zero-Stress contract: no field-input, no grey fill, no extra border in the new parts', () => {
    const src = read('src/components/ProjectSheet.jsx');
    expect(src).not.toContain('field-input');
    expect(src).not.toMatch(/\bbg-(?:neutral|gray|zinc|slate|stone)-/);
    expect(src).not.toMatch(/\bborder-(?!b\b)/);
  });
  it('the new words exist in the six languages and are really translated', () => {
    const keys = ['project.clientPhone', 'project.clientPhone.ph', 'newp.more', 'newp.lastPlace', 'newp.needPlace'];
    for (const k of keys) for (const l of ['es', 'en', 'pt', 'fr', 'it', 'de']) expect(DICT[l][k]?.length, `${l} ${k}`).toBeGreaterThan(5);
    for (const k of keys) for (const l of ['en', 'pt', 'fr', 'it', 'de']) expect(DICT[l][k], `${l} ${k}`).not.toBe(DICT.es[k]);
    for (const l of ['es', 'en', 'pt', 'fr', 'it', 'de']) expect(DICT[l]['newp.lastPlace']).toContain('{city}');
  });
});
