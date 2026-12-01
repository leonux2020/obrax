// @vitest-environment happy-dom
// Lote 14C: (1) the `cash` circle says "Cobros" (money that comes IN from the client), never "Anticipos" (what goes OUT to the crew), in the 6 languages;
// (2) one quiet line of guidance on a freshly created job (add_partida -> plan_execution -> gone); (3) the Cronograma shows the dates of the job and the first
// phase starts with the start date of the job.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { DICT } from '../src/lib/dict.js';
import ProjectWorkspace, { nextProjectStep } from '../src/components/ProjectWorkspace.jsx';
import { phaseDefaults } from '../src/components/workspace/TimelineBlock.jsx';
import { newProject } from '../src/lib/projects.js';
import { resetRegistry } from '../src/lib/priceRegistry.js';
import { resetToasts } from '../src/lib/notify.js';
import { seedKey } from './helpers/gemini.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const LANGS = ['es', 'it', 'en', 'pt', 'fr', 'de'];
const CASH = { es: 'Cobros', it: 'Incassi', en: 'Payments', pt: 'Recebimentos', fr: 'Encaissements', de: 'Zahlungen' };
const ADVANCE_WORDS = /anticip|advance|acompte|adiantament|vorschuss|anzahlung/i; // the crew's money (and the old, clashing words)

const mk = (extra = {}) => ({
  ...newProject({ regionCode: 'CL', name: 'Casa Pérez', client: 'Ana', startDate: '2026-11-02', endDate: '2027-01-15', location: { lat: -33.45, lng: -70.66, label: 'Providencia' } }),
  ...extra,
});
const withPartidas = (p, list) => ({ ...p, draft: { ...p.draft, mode: 'project', partidas: list } }); // the detailed job: the door to add partidas is there
const noPartidas = (extra = {}) => withPartidas(mk(extra), []);
const onePartida = (extra = {}) => mk(extra); // newProject lands with its first partida

// ---- 1. the circle: Cobros, not Anticipos ----------------------------------------------------------------------------------------------------
describe('the cash circle says "Cobros" in the 6 languages', () => {
  it('menu label and sheet title name the money that comes IN from the client, in each language', () => {
    for (const lang of LANGS) {
      expect(DICT[lang]['ws.menu.cash'], lang).toBe(CASH[lang]);
      expect(DICT[lang]['ws.cash.title'].toLowerCase(), lang).toContain(CASH[lang].toLowerCase());
      expect(DICT[lang]['ws.menu.cash'], lang).not.toMatch(ADVANCE_WORDS);
      expect(DICT[lang]['ws.cash.title'], lang).not.toMatch(ADVANCE_WORDS);
    }
  });
  it('it is never the word the crew uses for the money handed to a worker, and "+ Anticipo" in Cuadrilla stays as it was', () => {
    for (const lang of LANGS) {
      expect(DICT[lang]['ws.menu.cash'], lang).not.toBe(DICT[lang]['ws.crew.advance']);
      expect(DICT[lang]['ws.menu.cash'], lang).not.toBe(DICT[lang]['ws.menu.crew']);
    }
    const advance = { es: 'Anticipo', it: 'Anticipo', en: 'Advance', pt: 'Adiantamento', fr: 'Acompte', de: 'Vorschuss' };
    for (const lang of LANGS) expect(DICT[lang]['ws.crew.advance'], lang).toBe(advance[lang]);
    expect(DICT.es['ws.crew.advanced']).toBe('Anticipos entregados');
  });
  it('the 6 languages of the new lines exist and are real text (guide x2 + the range label of the Cronograma)', () => {
    for (const lang of LANGS) {
      for (const key of ['ws.guide.add_partida', 'ws.guide.plan_execution', 'tl.range']) {
        expect(typeof DICT[lang][key], `${lang} ${key}`).toBe('string');
        expect(DICT[lang][key].trim().length, `${lang} ${key}`).toBeGreaterThan(3);
      }
      expect(DICT[lang]['ws.guide.add_partida'], lang).not.toBe(DICT[lang]['ws.guide.plan_execution']);
    }
  });
});

// ---- 2. the next step (pure) -----------------------------------------------------------------------------------------------------------------
describe('nextProjectStep(project): add_partida -> plan_execution -> null', () => {
  it('no partidas: add_partida', () => {
    expect(nextProjectStep(noPartidas())).toBe('add_partida');
  });
  it('with partidas and nothing else (no crew, phases, expenses or payments): plan_execution', () => {
    expect(nextProjectStep(onePartida())).toBe('plan_execution');
    expect(nextProjectStep({ ...onePartida(), crew: [], phases: [], expenses: [], payments: [] })).toBe('plan_execution');
  });
  it('any real activity ends it: crew, a phase, an expense or a payment', () => {
    const base = onePartida();
    expect(nextProjectStep({ ...base, crew: [{ id: 'w1', name: 'Ana' }] })).toBeNull();
    expect(nextProjectStep({ ...base, phases: [{ id: 'f1', name: 'Fase 1' }] })).toBeNull();
    expect(nextProjectStep({ ...base, expenses: [{ id: 'e1', amount: 5 }] })).toBeNull();
    expect(nextProjectStep({ ...base, payments: [{ id: 'p1', amount: 5 }] })).toBeNull();
  });
  it('a closed job never shows it; with no partidas either', () => {
    expect(nextProjectStep(onePartida({ closedAt: 1 }))).toBeNull();
    expect(nextProjectStep(noPartidas({ closedAt: 1 }))).toBeNull();
  });
  it('junk never throws and says nothing', () => {
    for (const bad of [null, undefined, 5, 'x', {}, { draft: null }, { draft: { partidas: 'x' } }, { draft: { partidas: [{}] }, crew: 'x', phases: null }]) expect(() => nextProjectStep(bad)).not.toThrow();
    expect(nextProjectStep(null)).toBeNull();
    expect(nextProjectStep({})).toBeNull();
    expect(nextProjectStep({ draft: { partidas: [{}] }, crew: 'x', phases: null, expenses: undefined, payments: 5 })).toBe('plan_execution');
  });
});

// ---- 3. the screen ---------------------------------------------------------------------------------------------------------------------------
let host;
let root;
let spy;
const q = (id) => host.querySelector(`[data-testid="${id}"]`);
const flush = (ms = 0) => act(async () => new Promise((r) => setTimeout(r, ms)));
const click = async (el) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
};
function Harness({ initial }) {
  const [project, set] = useState(initial);
  const setProject = (u) => set((p) => (typeof u === 'function' ? u(p) : u));
  const setDraft = (u) => set((p) => ({ ...p, draft: typeof u === 'function' ? u(p.draft) : u }));
  spy.project = project;
  spy.set = setProject;
  return React.createElement(ProjectWorkspace, { project, setProject, setDraft, photos: [null, null, null, null], setPhotos: () => {}, company: project.company, receipts: null, enqueueReceipt: async () => {}, onBack: () => {}, onEdit: () => {}, onPro: () => {} });
}
const mount = async (initial, lang = 'es') => {
  spy = {};
  await act(async () => {
    root.render(React.createElement(I18nProvider, { lang, regionCode: 'CL' }, React.createElement(Harness, { initial, key: `${lang}-${Math.random()}` })));
  });
  await flush();
};
beforeEach(() => {
  localStorage.clear();
  seedKey();
  resetRegistry();
  resetToasts();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('the cash circle on the screen', () => {
  it('shows "Cobros" in es and the sheet is titled with it; the crew keeps "Anticipo"', async () => {
    await mount(onePartida());
    expect(q('ws-cash').textContent).toContain('Cobros');
    expect(q('ws-cash').textContent).not.toContain('Anticipos');
    await click(q('ws-cash'));
    expect(q('ws-cash-sheet').closest('[role="dialog"]').textContent).toContain('Cobros del cliente');
  });
  it('every language draws its own word', async () => {
    for (const lang of LANGS) {
      await mount(onePartida(), lang);
      expect(q('ws-cash').textContent, lang).toContain(CASH[lang]);
    }
  });
});

describe('the serene guide of a fresh job', () => {
  it('no partidas: step 1, one quiet line; adding the first partida moves it to step 2; real activity makes it disappear', async () => {
    await mount(noPartidas());
    expect(q('ws-guide').dataset.step).toBe('add_partida');
    expect(q('ws-guide').textContent).toBe(DICT.es['ws.guide.add_partida']);
    await click(q('partida-add'));
    expect(spy.project.draft.partidas.length).toBeGreaterThan(0);
    expect(q('ws-guide').dataset.step).toBe('plan_execution');
    expect(q('ws-guide').textContent).toBe(DICT.es['ws.guide.plan_execution']);
    await act(async () => spy.set((p) => ({ ...p, expenses: [{ id: 'e1', concept: 'Cemento', amount: 1000, date: '2026-11-03' }, ...p.expenses] })));
    expect(q('ws-guide')).toBeNull();
  });
  it('each activity makes it disappear on its own: crew, phase, payment', async () => {
    for (const patch of [{ crew: [{ id: 'w1', name: 'Ana', specialty: null }] }, { phases: [{ id: 'f1', name: 'Fase 1', startDate: '', endDate: '', done: false }] }, { payments: [{ id: 'p1', amount: 10, at: 1 }] }]) {
      await mount(onePartida(patch));
      expect(q('ws-guide'), Object.keys(patch)[0]).toBeNull();
    }
    await mount(onePartida());
    expect(q('ws-guide').dataset.step).toBe('plan_execution');
  });
  it('a closed job shows no guide at all', async () => {
    await mount(noPartidas({ closedAt: 1 }));
    expect(q('ws-guide')).toBeNull();
  });
  it('it speaks the 6 languages', async () => {
    for (const lang of LANGS) {
      await mount(onePartida(), lang);
      expect(q('ws-guide').textContent, lang).toBe(DICT[lang]['ws.guide.plan_execution']);
    }
  });
  it('it is ONE quiet line outside the circles: no card, no border, no tiny type, and ws-menu keeps its 6 circles + Exportar', async () => {
    await mount(onePartida());
    const guide = q('ws-guide');
    expect(guide.tagName).toBe('P');
    expect(q('ws-menu').contains(guide)).toBe(false);
    expect(guide.className).not.toMatch(/border|bg-|rounded|shadow|text-\[1\d?px\]|tracking-/);
    expect(guide.className).toContain('text-neutral-400');
    expect(guide.children).toHaveLength(0);
    expect(q('ws-zone-a').contains(guide)).toBe(false);
    expect([...q('ws-menu').children].filter((el) => el.dataset.testid !== 'ws-export')).toHaveLength(6);
    expect(q('ws-menu').className).toContain('grid-cols-3');
    expect(q('ws-menu').className).toContain('gap-4');
    expect(host.querySelectorAll('[data-testid="ws-guide"]')).toHaveLength(1);
  });
});

describe('Cronograma: the dates of the job are there, and the first phase starts with them', () => {
  it('phaseDefaults: the first phase takes the start (and end) of the job, the next ones nothing; a locked or empty one takes nothing', () => {
    expect(phaseDefaults(mk())).toEqual({ startDate: '2026-11-02', endDate: '2027-01-15' });
    expect(phaseDefaults({ ...mk(), phases: [{ id: 'f1' }] })).toEqual({});
    expect(phaseDefaults({ ...mk(), startDate: '' })).toEqual({});
    expect(phaseDefaults({ ...mk(), startDate: '2026-11-02', endDate: '' })).toEqual({ startDate: '2026-11-02' });
    expect(phaseDefaults({ ...mk(), startDate: '2026-11-02', endDate: '2026-10-01' })).toEqual({ startDate: '2026-11-02' }); // an end before the start is never copied
    expect(phaseDefaults({ ...mk(), startDate: 'junk', endDate: 'x' })).toEqual({});
    expect(phaseDefaults(null)).toEqual({});
  });
  it('the sheet shows the range of the job (labelled) when the job has dates, nothing when it has none', async () => {
    await mount(mk());
    await click(q('ws-timeline'));
    expect(q('timeline-range-label').textContent).toBe(DICT.es['tl.range']);
    const span = q('timeline-span').textContent;
    expect(span).toContain('→');
    expect(span).toMatch(/2026/);
    expect(span).toMatch(/2027/);
    await mount(mk({ startDate: '', endDate: '' }));
    await click(q('ws-timeline'));
    expect(q('timeline-span')).toBeNull();
    expect(q('timeline-range-label')).toBeNull();
  });
  it('only the end date is enough to show the range', async () => {
    await mount(mk({ startDate: '' }));
    await click(q('ws-timeline'));
    expect(q('timeline-span').textContent).toMatch(/2027/);
  });
  it('the range label speaks the 6 languages', async () => {
    for (const lang of LANGS) {
      await mount(mk(), lang);
      await click(q('ws-timeline'));
      expect(q('timeline-range-label').textContent, lang).toBe(DICT[lang]['tl.range']);
    }
  });
  it('adding the FIRST phase opens it with the start of the job already there (editable); the dates of the job do not move; the second phase starts empty', async () => {
    await mount(mk());
    await click(q('ws-timeline'));
    await click(q('phase-add'));
    const first = spy.project.phases[0];
    expect(first.startDate).toBe('2026-11-02');
    expect(q(`phase-start-${first.id}`).value).toBe('2026-11-02');
    expect(spy.project.startDate).toBe('2026-11-02');
    expect(spy.project.endDate).toBe('2027-01-15'); // the end of the job survives the derived dates
    await click(q('phase-add'));
    const second = spy.project.phases.find((p) => p.id !== first.id);
    expect(second.startDate).toBe('');
  });
  it('a job without a start date adds its first phase with no date', async () => {
    await mount(mk({ startDate: '', endDate: '' }));
    await click(q('ws-timeline'));
    await click(q('phase-add'));
    expect(spy.project.phases[0].startDate).toBe('');
  });
});
