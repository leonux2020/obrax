// @vitest-environment happy-dom
// "Nuevo proyecto" (Sprint 14B) opens the quick Geo-First sheet (name + place): nothing is in the database until "Crear proyecto", and cancelling writes nothing.
// (The old draft / simulation screen is no longer reachable from "+"; its bar and words keep their own source checks at the end of this file.)
import React, { act } from 'react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import App from '../src/App.jsx';
import { projectStore } from '../src/lib/projectStore.js';
import { FREE_PROJECT_LIMIT } from '../src/lib/pro.js';
import { DICT } from '../src/lib/dict.js';
import { resetToasts } from '../src/lib/notify.js';
import { q, flush, click, createHost, createProjectViaDraft, saveDraftAs, deviceBack } from './helpers/appHarness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let h;

const setNative = async (el, value) => {
  await act(async () => {
    const proto = Object.getPrototypeOf(el);
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const stored = async () => projectStore.load();

beforeEach(async () => {
  localStorage.clear();
  resetToasts();
  localStorage.setItem('cp.settings.v1', JSON.stringify({ region: 'CL', lang: 'es' }));
  localStorage.setItem('cp.user.v1', JSON.stringify({ provider: 'local', name: 'Ana' }));
  localStorage.setItem('cp.company.v1', JSON.stringify({ name: 'Aurora' }));
  localStorage.setItem('cp.profile.v1', JSON.stringify({ onboarded: true }));
  for (const p of await projectStore.load()) await projectStore.remove(p.id);
  h = createHost(App);
  await h.mount();
});
afterEach(() => {
  h?.unmount();
  localStorage.clear();
});

describe('the new-job sheet (it replaced the draft screen)', () => {
  it('"Nuevo proyecto" opens the quick sheet, not the project screen: name with focus and place, no draft bar, nothing stored', async () => {
    await click(q('fab-new'));
    expect(q('new-form')).not.toBeNull();
    expect(q('project-workspace')).toBeNull();
    expect(q('draft-bar')).toBeNull();
    expect(q('ws-draft-name')).toBeNull();
    expect(document.activeElement).toBe(q('project-name'));
    expect(q('project-name').value).toBe('');
    expect(q('project-city')).not.toBeNull();
    expect(await stored()).toHaveLength(0);
  });

  it('nothing is written while the sheet is open and typed into: the database stays empty until "Crear proyecto"', async () => {
    await click(q('fab-new'));
    await setNative(q('project-name'), 'Casa Norte');
    await setNative(q('project-city'), 'Maipú');
    await flush(400);
    expect(await stored()).toHaveLength(0);
  });

  it('"Crear proyecto" needs a name and a place; with both the project is stored and its workspace opens (dock, no simulation label)', async () => {
    await click(q('fab-new'));
    expect(q('project-save').disabled).toBe(true);
    await setNative(q('project-name'), 'Casa Sur');
    expect(q('project-save').disabled).toBe(true); // still no place
    await click(q('project-save'));
    expect(await stored()).toHaveLength(0);
    await setNative(q('project-city'), 'Temuco');
    await click(q('project-save'));
    await flush(400);
    expect(q('new-form')).toBeNull();
    expect(q('draft-bar')).toBeNull();
    expect(q('ws-sim-label')).toBeNull();
    expect(q('ws-title').textContent).toBe('Casa Sur');
    expect(q('ws-location').textContent).toBe('Temuco');
    expect(q('ws-zone-c')).not.toBeNull(); // the standard dock
    const [saved] = await stored();
    expect(saved.draft.project.name).toBe('Casa Sur');
    expect(saved.cityOrRegion).toBe('Temuco');
  });

  it('the created project shows in the Dashboard after leaving it', async () => {
    await createProjectViaDraft('Casa Este');
    expect((await stored()).map((p) => p.draft.project.name)).toEqual(['Casa Este']);
    await deviceBack();
    expect(q('project-workspace')).toBeNull();
    expect(h.host.querySelectorAll('[data-testid="project-card"]')).toHaveLength(1);
  });
});

describe('cancelling the sheet', () => {
  it('on an untouched sheet it closes silently: nothing was saved', async () => {
    await click(q('fab-new'));
    await deviceBack();
    expect(q('new-form')).toBeNull();
    expect(q('project-workspace')).toBeNull();
    expect(await stored()).toHaveLength(0);
    expect(q('fab-new')).not.toBeNull();
  });

  it('with data typed, closing it (device Back or the Cancel button) leaves NOTHING in the database, and a new sheet starts clean', async () => {
    await click(q('fab-new'));
    await setNative(q('project-name'), 'Casa Oeste');
    await setNative(q('project-city'), 'Maipú');
    await deviceBack();
    await flush(60);
    expect(q('new-form')).toBeNull();
    expect(await stored()).toHaveLength(0);
    expect(q('fab-new')).not.toBeNull();
    await click(q('fab-new'));
    expect(q('project-name').value).toBe('');
    expect(q('project-city').value).toBe('');
    await setNative(q('project-name'), 'Casa Oeste');
    await click([...q('new-form').querySelectorAll('button')].find((b) => b.textContent === 'Cancelar'));
    await flush(60);
    expect(q('new-form')).toBeNull();
    expect(await stored()).toHaveLength(0);
  });
});

describe('what did not change', () => {
  it('existing projects open exactly as before: the dock, the real figure, no draft bar, no simulation label', async () => {
    await createProjectViaDraft('Obra vieja');
    await deviceBack();
    await click(q('project-card'));
    expect(q('project-workspace')).not.toBeNull();
    expect(q('draft-bar')).toBeNull();
    expect(q('ws-sim-label')).toBeNull();
    expect(q('ws-draft-name')).toBeNull();
    expect(q('ws-title').textContent).toBe('Obra vieja');
    expect(q('ws-edit')).not.toBeNull();
    expect(q('ws-zone-c')).not.toBeNull(); // the standard dock
  });

  it('a second job is independent of the first one and of a cancelled sheet', async () => {
    localStorage.setItem('cp.pro.sim.v1', '1'); // 19B: the free plan is ONE job; this test is not about that limit, it needs several jobs (PRO on)
    await createProjectViaDraft('Uno');
    await deviceBack();
    await click(q('fab-new'));
    expect(q('project-name').value).toBe('');
    await deviceBack();
    await click(q('fab-new'));
    await saveDraftAs('Dos');
    expect((await stored()).map((p) => p.draft.project.name).sort()).toEqual(['Dos', 'Uno']);
  });

  it('the free plan limit still blocks the 4th project with the paywall (no sheet opens)', async () => {
    for (let i = 1; i <= FREE_PROJECT_LIMIT; i += 1) {
      expect(await createProjectViaDraft(`Obra ${i}`)).toBe(true);
      await deviceBack();
    }
    await click(q('fab-new'));
    expect(q('pro-paywall')).not.toBeNull();
    expect(q('new-form')).toBeNull();
    expect(q('draft-bar')).toBeNull();
  });
});

describe('source + words', () => {
  const read = (f) => readFileSync(f, 'utf8');
  it('the draft UI keeps the OLED contract: no borders / outlines / grey backgrounds in the new bar', () => {
    const src = read('src/components/workspace/DraftBar.jsx');
    expect(src).not.toMatch(/\bborder|outline-|bg-(neutral|gray|zinc|slate|stone)-\d/);
    expect(src).toContain('active:scale-95');
  });
  it('the draft words exist in the six languages and are really translated', () => {
    const keys = ['ws.draft.namePh', 'ws.sim.label', 'ws.sim.stale', 'ws.draft.simulate', 'ws.draft.save', 'ws.draft.nameTitle', 'ws.draft.nameSave', 'ws.draft.saved', 'ws.draft.leaveTitle', 'ws.draft.keep', 'ws.draft.discard'];
    for (const k of keys) for (const l of ['es', 'en', 'pt', 'fr', 'it', 'de']) expect(DICT[l][k]?.length, `${l} ${k}`).toBeGreaterThan(2);
    for (const k of ['ws.draft.simulate', 'ws.draft.save', 'ws.draft.discard']) expect(DICT.en[k]).not.toBe(DICT.es[k]);
  });
});
