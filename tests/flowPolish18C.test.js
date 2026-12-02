// @vitest-environment happy-dom
// Lote 18C, surgical flow polish:
//   1. ProjectSheet: a typed city without coordinates says what is not activated; editing shows the job's tax read-only (taxRateFor).
//   2. A new job with no partidas gets ONE clear call to add the first one (never automatic, never a loop).
//   3. CrewBlock: "Gestionar en Squadra" (callback up to App -> Ajustes -> Squadra) when the directory is empty / the search finds nobody. No SquadraSheet in the initial bundle.
//   4. Bitácora: "+ Nota" in the block opens the SAME composer as the dock; BottomNav / Dock never show the Copiloto twice.
import fs from 'node:fs';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../src/lib/i18n.jsx';
import ProjectSheet from '../src/components/ProjectSheet.jsx';
import ProjectWorkspace from '../src/components/ProjectWorkspace.jsx';
import ToastHost from '../src/components/workspace/ToastHost.jsx';
import { newProject } from '../src/lib/projects.js';
import { freezeQuote } from '../src/lib/signature.js';
import { saveWorkers } from '../src/lib/workers.js';
import { resetRegistry } from '../src/lib/priceRegistry.js';
import { resetSupplierCache, setPriceFeedEnabled } from '../src/lib/priceFeed.js';
import { resetToasts } from '../src/lib/notify.js';
import { supplierStore } from '../src/lib/supplierStore.js';
import { clearDriveToken } from '../src/lib/driveToken.js';
import { DICT } from '../src/lib/dict.js';
import { CLIENT, createHost, createProjectViaDraft, click as appClick, flush as appFlush, q as appQ } from './helpers/appHarness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const read = (f) => fs.readFileSync(f, 'utf8');
const LANGS = ['es', 'en', 'pt', 'fr', 'it', 'de'];
const SANTIAGO = { lat: -33.4489, lng: -70.6693, label: 'Santiago' };

const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const flush = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const click = async (el) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
};
const setNative = async (el, value) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

let host;
let root;
beforeEach(() => {
  localStorage.clear();
  resetRegistry();
  resetSupplierCache();
  resetToasts();
  setPriceFeedEnabled(false);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

// ---- 1. ProjectSheet --------------------------------------------------------------------------------------------------------------------------------------
describe('ProjectSheet: honest about the place and about the tax', () => {
  const mount = (props = {}, lang = 'es', regionCode = 'CL') =>
    act(async () => {
      root.render(h(I18nProvider, { lang, regionCode }, h(ProjectSheet, { onSave: () => {}, onClose: () => {}, onDelete: () => {}, requirePlace: true, searchDelay: 20, ...props })));
    });
  const withCoords = (over = {}) => {
    const p = newProject({ regionCode: 'CL', name: 'Casa', location: SANTIAGO, ...over });
    return { ...p, cityOrRegion: 'Santiago' };
  };

  it('a city typed by hand, with no point, says that weather and distance filters are not active; the place stays required', async () => {
    await mount();
    expect(q('project-city-nocoords')).toBeNull(); // nothing typed: nothing to say
    await setNative(q('project-name'), 'Casa');
    await setNative(q('project-city'), 'Santiago');
    const note = q('project-city-nocoords');
    expect(note.textContent).toBe(DICT.es['newp.cityNoCoords']);
    expect(note.getAttribute('role')).toBe('status');
    expect(note.className).not.toMatch(/\bborder\b|text-white|font-bold|tracking-wide|text-\[1[01]px\]/);
    expect(q('project-save').disabled).toBe(false); // a typed city still creates the job (offline-safe)
    await setNative(q('project-city'), '');
    expect(q('project-city-nocoords')).toBeNull();
    expect(q('project-save').disabled).toBe(true); // the place is still mandatory
  });

  it('the note goes away the moment the point exists (the GPS target) and does not exist for a job that already has one', async () => {
    const locate = async () => ({ lat: -33.4489, lng: -70.6693 });
    const reverse = async () => 'Santiago';
    await mount({ locate, reverse });
    await setNative(q('project-city'), 'Sant');
    expect(q('project-city-nocoords')).not.toBeNull();
    await click(q('project-city-locate'));
    await flush(40);
    expect(q('project-city').value).toBe('Santiago');
    expect(q('project-city-nocoords')).toBeNull();
    await act(async () => root.render(h('div')));
    await mount({ project: withCoords() });
    expect(q('project-city-nocoords')).toBeNull();
    // editing a job whose city has no point (legacy / typed): the same note
    const legacy = withCoords();
    await act(async () => root.render(h('div')));
    await mount({ project: { ...legacy, location: null } });
    expect(q('project-city-nocoords')).not.toBeNull();
  });

  it('editing shows the REAL tax of the job, read only: "IVA 19 %", "Sin IVA 0 %", a typed rate, and where it is changed', async () => {
    await mount({ project: withCoords() });
    const tax = q('project-tax-readonly');
    expect(tax.textContent).toBe(DICT.es['edit.taxReadonly'].replace('{tax}', 'IVA 19 %'));
    expect(tax.textContent).toContain('Finanzas');
    expect(tax.querySelector('input, button, select')).toBeNull(); // nothing to edit here (FinanceBlock owns it)
    const exempt = withCoords();
    await mount({ project: { ...exempt, draft: { ...exempt.draft, finance: { ...exempt.draft.finance, tax: 0 } } } });
    expect(q('project-tax-readonly').textContent).toContain('Sin IVA 0 %');
    await mount({ project: withCoords() }, 'it', 'IT');
    expect(q('project-tax-readonly').textContent).toBe(DICT.it['edit.taxReadonly'].replace('{tax}', 'IVA 19 %')); // the project's own market (CL), whatever the UI language
    await act(async () => root.render(h('div')));
    await mount({ requirePlace: true });
    expect(q('project-tax-readonly')).toBeNull(); // a NEW job has no tax to show yet
  });

  it('the tax goes through the shared rule (taxRateFor), not a copy', () => {
    const src = read('src/components/ProjectSheet.jsx');
    expect(src).toMatch(/projectTaxRate\(project\)/);
    expect(src).not.toMatch(/window\.confirm/);
  });
});

// ---- the workspace harness ------------------------------------------------------------------------------------------------------------------------------------
let spy;
function Harness({ initial, extra = {} }) {
  const [project, set] = useState(initial);
  const setProject = (u) => set((p) => (typeof u === 'function' ? u(p) : u));
  const setDraft = (u) => set((p) => ({ ...p, draft: typeof u === 'function' ? u(p.draft) : u }));
  spy.project = project;
  return h(
    I18nProvider,
    { lang: 'es', regionCode: project.draft.regionCode },
    h(ProjectWorkspace, { project, setProject, setDraft, photos: [null, null, null, null], setPhotos: () => {}, company: project.company, receipts: null, enqueueReceipt: async () => {}, onBack: () => {}, onEdit: () => {}, onPro: () => {}, ...extra }),
    h(ToastHost)
  );
}
const mount = async (initial, extra) => {
  spy = {};
  await act(async () => {
    root.render(h(Harness, { initial, extra }));
  });
  await flush();
};
const job = (over = {}) => {
  const p = newProject({ regionCode: 'CL', name: 'Casa Pérez', client: 'Ana', location: { ...SANTIAGO } });
  p.draft.partidas = [];
  return { ...p, ...over };
};

// ---- 2. the first partida ------------------------------------------------------------------------------------------------------------------------------------------
describe('a new job with no partidas leads straight to the first one', () => {
  beforeEach(async () => {
    await supplierStore.clear();
  });
  it('one clear 44 px call under the guide; a tap adds + opens the first partida and the call is gone (no loop)', async () => {
    await mount(job());
    expect(q('ws-guide').dataset.step).toBe('add_partida');
    const cta = q('ws-first-partida');
    expect(cta.textContent).toBe(DICT.es['ws.guide.addNow']);
    expect(cta.className).toContain('min-h-[44px]');
    expect(cta.className).not.toMatch(/\bborder\b|text-white|font-bold|tracking-wide|text-\[1[01]px\]/);
    await click(cta);
    expect(spy.project.draft.partidas).toHaveLength(1);
    expect(q('ws-first-partida')).toBeNull();
    expect(q('partida-0').open).toBe(true); // the measures are right there
  });
  it('NOTHING is created by itself: leaving the user free (and deleting every partida later brings back the call, not an automatic partida)', async () => {
    await mount(job());
    await flush(80);
    expect(spy.project.draft.partidas).toHaveLength(0);
    await click(q('ws-first-partida'));
    expect(spy.project.draft.partidas).toHaveLength(1);
    await act(async () => root.render(h('div')));
    await mount({ ...spy.project, draft: { ...spy.project.draft, partidas: [] } }); // all deleted again
    await flush(80);
    expect(spy.project.draft.partidas).toHaveLength(0); // no auto-add loop
    expect(q('ws-first-partida')).not.toBeNull();
  });
  it('no call for a closed job, a locked quote, a draft (simulation) or a job that already has a partida', async () => {
    await mount(job({ closedAt: Date.now() }));
    expect(q('ws-first-partida')).toBeNull();
    await act(async () => root.render(h('div')));
    const p = job();
    await mount({ ...p, draft: freezeQuote(p.draft, { pricedAt: Date.now(), total: 0, now: Date.now() }) });
    expect(q('ws-first-partida')).toBeNull();
    await act(async () => root.render(h('div')));
    await mount(job(), { sandbox: { onSave: () => {}, onDiscard: () => {}, onKeep: () => {}, leaveAsk: false } });
    expect(q('ws-first-partida')).toBeNull();
    await act(async () => root.render(h('div')));
    await mount(newProject({ regionCode: 'CL', name: 'Con partida', location: { ...SANTIAGO } }));
    expect(q('ws-first-partida')).toBeNull();
  });
});

// ---- 3. Squadra from the crew sheet --------------------------------------------------------------------------------------------------------------------
describe('CrewBlock: "Gestionar en Squadra" without creating anybody in the job', () => {
  const openCrew = async (extra) => {
    await mount(newProject({ regionCode: 'CL', name: 'Casa', location: { ...SANTIAGO } }), extra);
    await click(q('ws-crew'));
  };
  it('empty directory: the discreet 44 px button calls onOpenSquadra once', async () => {
    const onOpenSquadra = vi.fn();
    await openCrew({ onOpenSquadra });
    const btn = q('crew-manage-squadra');
    expect(btn.textContent).toBe('Gestionar en Squadra');
    expect(btn.className).toContain('min-h-[44px]');
    expect(btn.className).not.toMatch(/\bborder\b|text-white|font-bold|tracking-wide|text-\[1[01]px\]/);
    await click(btn);
    expect(onOpenSquadra).toHaveBeenCalledTimes(1);
  });
  it('a directory with people shows no button until a search finds nobody', async () => {
    saveWorkers([{ id: 'wk000001', name: 'Ana Ruiz', specialties: ['mason'], rating: 4 }]);
    const onOpenSquadra = vi.fn();
    await openCrew({ onOpenSquadra });
    expect(q('crew-manage-squadra')).toBeNull();
    await setNative(q('crew-search'), 'zzzzqq');
    expect(q('crew-manage-squadra')).not.toBeNull();
    await setNative(q('crew-search'), 'Ana');
    expect(q('crew-manage-squadra')).toBeNull(); // somebody matches
  });
  it('without the callback the sheet is exactly what it was (no button), and nobody can be created in the job', async () => {
    await openCrew({});
    expect(q('crew-manage-squadra')).toBeNull();
    expect(q('crew-name')).toBeNull();
    expect(q('worker-form')).toBeNull();
  });
  it('the initial bundle does not grow: no Squadra / Worker sheet in CrewBlock or ProjectWorkspace; Settings keeps it behind its lazy import', () => {
    for (const f of ['src/components/workspace/CrewBlock.jsx', 'src/components/ProjectWorkspace.jsx']) expect(read(f), f).not.toMatch(/SquadraSheet|WorkerSheet|squadra\/(Squadra|Worker)/);
    expect(read('src/components/workspace/CrewBlock.jsx')).not.toMatch(/onEdit|TextField/);
    const app = read('src/App.jsx');
    expect(app).toContain('const SettingsView = lazy(loadSettingsView);');
    expect(app).not.toMatch(/SquadraSheet/);
    expect(app).toMatch(/onOpenSquadra=\{/);
    expect(read('src/components/SettingsView.jsx')).toMatch(/import SquadraSheet from '\.\/squadra\/SquadraSheet\.jsx'/);
  });
});

// ---- 4. the logbook ------------------------------------------------------------------------------------------------------------------------------------------------
describe('Bitácora: "+ Nota" is the dock\'s composer, from the block', () => {
  it('the block has a 44 px "+ Nota"; it opens the SAME composer as dock-log and leaves the notes in view underneath', async () => {
    const p = newProject({ regionCode: 'CL', name: 'Casa', location: { ...SANTIAGO } });
    await mount(p);
    await click(q('dock-log'));
    expect(q('log-input')).not.toBeNull();
    const viaDock = q('log-input').tagName;
    await act(async () => root.render(h('div')));
    await mount(p);
    await click(q('ws-log'));
    const add = q('wlog-add');
    expect(add.textContent).toBe('+ Nota');
    expect(add.className).toContain('min-h-[44px]');
    expect(add.className).not.toMatch(/\bborder\b|text-white|font-bold|tracking-wide|text-\[1[01]px\]/);
    expect(q('log-input')).toBeNull();
    await click(add);
    expect(q('log-input').tagName).toBe(viaDock);
    expect(q('ws-log-sheet')).not.toBeNull(); // the notes stay behind it: saving returns to them
  });
  it('one logic: LogBlock only calls back, the workspace answers with the dock\'s own opener', () => {
    expect(read('src/components/workspace/LogBlock.jsx')).toMatch(/onCompose/);
    expect(read('src/components/ProjectWorkspace.jsx')).toMatch(/onCompose=\{\(\) => openDock\('log'\)\}/);
  });
  it('the new texts exist in the 6 languages (and differ from Spanish where the language does)', () => {
    for (const key of ['newp.cityNoCoords', 'edit.taxReadonly', 'ws.guide.addNow', 'ws.crew.manage', 'ws.log.add']) {
      for (const lang of LANGS) expect(typeof DICT[lang][key], `${lang} ${key}`).toBe('string');
      for (const lang of ['en', 'pt', 'fr', 'it', 'de']) expect(DICT[lang][key], `${lang} ${key}`).not.toBe(DICT.es[key]);
    }
    for (const lang of LANGS) expect(DICT[lang]['edit.taxReadonly'], lang).toContain('{tax}');
    expect(DICT.es['ws.crew.manage']).toBe('Gestionar en Squadra');
    expect(DICT.es['ws.log.add']).toBe('+ Nota');
  });
});

// ---- the whole app: Ajustes > Squadra from the job, and BottomNav vs Dock ----------------------------------------------------------------
describe('App: from the job to Squadra, and no double Copiloto on screen', () => {
  let App;
  let app;
  beforeAll(async () => {
    vi.stubEnv('VITE_GOOGLE_CLIENT_ID', CLIENT);
    App = (await import('../src/App.jsx')).default;
  });
  beforeEach(() => {
    sessionStorage.clear();
    clearDriveToken();
    window.history.replaceState(null, '');
    localStorage.setItem('cp.settings.v1', JSON.stringify({ region: 'CL', lang: 'es' }));
    localStorage.setItem('cp.user.v1', JSON.stringify({ provider: 'local', name: 'Ana', email: '' }));
    localStorage.setItem('cp.company.v1', JSON.stringify({ name: 'Aurora', proName: 'Ana Ruiz', phone: '', email: '' }));
    localStorage.setItem('cp.profile.v1', JSON.stringify({ onboarded: true, drive: false }));
  });
  afterEach(() => app?.unmount());
  const until = async (id, tries = 200) => {
    for (let i = 0; i < tries && !appQ(id); i += 1) await appFlush(25);
  };

  it('"Gestionar en Squadra" leaves the job, opens Ajustes and Squadra already open', async () => {
    await act(async () => root.unmount());
    root = createRoot(host); // the shared root is only needed by the other suites
    app = createHost(App);
    await app.mount();
    expect(await createProjectViaDraft('Obra Norte', 'Santiago')).toBe(true);
    expect(appQ('project-workspace')).not.toBeNull();
    // the phone: BottomNav is gone while the job is open, so the Copiloto exists ONCE (the dock's)
    expect(appQ('nav-copilot')).toBeNull();
    expect(appQ('dock-copilot')).not.toBeNull();
    await appClick(appQ('ws-crew'));
    await appClick(appQ('crew-manage-squadra'));
    await until('squadra');
    expect(appQ('project-workspace')).toBeNull();
    expect(appQ('settings-view')).not.toBeNull();
    expect(appQ('squadra')).not.toBeNull();
    expect(appQ('nav-copilot')).not.toBeNull(); // back on a top-level screen: the nav is the one with the Copiloto
    expect(appQ('dock-copilot')).toBeNull();
  });
  it('the Dock and the BottomNav stay exactly as they were (never both on screen, so nothing to remove)', () => {
    expect(read('src/App.jsx')).toMatch(/const showNav = projects === null \|\| \(!active && !draftProject\);/);
    expect(read('src/components/workspace/Dock.jsx')).toContain("['copilot', 'studio.copilot']");
  });
});
