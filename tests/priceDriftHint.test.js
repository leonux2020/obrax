// @vitest-environment happy-dom
// Lote 9B: the quote editor (the materials of every partida) shows, on a desktop only, a quiet hint when the unit price of a material is far from what the
// contractor REALLY paid before (priceMemory.js, built from the expenses of the stored projects of the SAME currency). Nothing is drawn on a phone, in the
// normal range or without history.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { I18nProvider } from '../src/lib/i18n.jsx';
import ProjectWorkspace from '../src/components/ProjectWorkspace.jsx';
import { setViewport, PHONE, DESKTOP } from './helpers/viewport.js';
import { newProject, toDayString } from '../src/lib/projects.js';
import { resetRegistry } from '../src/lib/priceRegistry.js';
import { seedKey } from './helpers/gemini.js';
import { P11 } from '../src/lib/dict_p11.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const NAME = 'Cemento 25 kg (saco)'; // what the app calls `cement_bag` in Spanish: the key the quote row looks up
const src = (rel) => readFileSync(resolve(process.cwd(), rel), 'utf8');
const day = (offset) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return toDayString(d);
};

/** The project being edited: Chile (CLP), the cement bag at `price` (a user override: the row shows exactly it). */
const quote = (price, regionCode = 'CL') => {
  const p = newProject({ regionCode, name: 'Casa Pérez', client: 'Ana', startDate: day(-5), endDate: day(20), location: { lat: -33.45, lng: -70.66, label: 'Providencia' } });
  p.draft.partidas[0].dims = { ...p.draft.partidas[0].dims, length: 6, width: 4 };
  p.draft.overrides = { cement_bag: price };
  return p;
};
/** A stored project of a market with purchases of cement (amount, date) typed the way the ledger stores them. */
const history = (regionCode, ...buys) => {
  const p = newProject({ regionCode, name: `Historial ${regionCode}` });
  p.expenses = buys.map(([amount, date], i) => ({ id: `e${i}`, at: Date.parse(`${date}T12:00:00Z`), date, supplier: 'Ferretería', description: NAME, amount, category: 'material', returnDate: '', returned: false }));
  return p;
};

let host;
let root;
const q = (id) => host.querySelector(`[data-testid="${id}"]`);
const hints = () => [...host.querySelectorAll('[data-testid^="price-drift-"]')];
const flush = (ms = 0) => act(async () => new Promise((r) => setTimeout(r, ms)));
const mount = async (project, projects) => {
  await act(async () => {
    root.render(
      React.createElement(
        I18nProvider,
        { lang: 'es', regionCode: project.draft.regionCode },
        React.createElement(ProjectWorkspace, { project, setProject: () => {}, setDraft: () => {}, photos: [null, null, null, null], setPhotos: () => {}, company: project.company, receipts: undefined, enqueueReceipt: async () => null, onBack: () => {}, onEdit: () => {}, onPro: () => {}, projects })
      )
    );
  });
  await flush();
};

beforeEach(() => {
  localStorage.clear();
  seedKey();
  resetRegistry();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  window.innerWidth = PHONE; // the suite default is a phone
  host.remove();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('quote editor: price drift hint (desktop only)', () => {
  it('desktop + a rise of 10 % or more over the real history: an amber note with the % and the historical price', async () => {
    await setViewport(DESKTOP);
    const clp = history('CL', [5000, '2026-03-01'], [5000, '2026-04-01']);
    await mount(quote(7000), [clp]);
    const hint = q('price-drift-cement_bag');
    expect(hint).not.toBeNull();
    expect(hint.getAttribute('data-status')).toBe('up');
    expect(hint.textContent).toContain('40'); // 7000 vs 5000 = +40 %
    expect(hint.textContent).toContain('5.000'); // the historical reference, in the project's money
    expect(q('materials-0').contains(hint)).toBe(true);
    expect(hints()).toHaveLength(1); // the other materials have no history: silence
  });

  it('exactly +10 % counts (the line itself is a rise)', async () => {
    await setViewport(DESKTOP);
    await mount(quote(5500), [history('CL', [5000, '2026-03-01'])]);
    expect(q('price-drift-cement_bag')?.getAttribute('data-status')).toBe('up');
  });

  it('desktop + a fall of 10 % or more: a discreet green/brand note with the % and the reference', async () => {
    await setViewport(DESKTOP);
    await mount(quote(4000), [history('CL', [5000, '2026-03-01'], [5000, '2026-04-01'])]);
    const hint = q('price-drift-cement_bag');
    expect(hint).not.toBeNull();
    expect(hint.getAttribute('data-status')).toBe('down');
    expect(hint.textContent).toContain('20'); // 4000 vs 5000 = -20 %
    expect(hint.textContent).toContain('5.000');
    expect(hint.className).not.toMatch(/amber/);
  });

  it('PHONE (< 1024 px): nothing is drawn, even with a big rise', async () => {
    await setViewport(PHONE);
    await mount(quote(7000), [history('CL', [5000, '2026-03-01'])]);
    expect(q('materials-0')).not.toBeNull(); // the rows are there...
    expect(hints()).toHaveLength(0); // ...without the hint
  });

  it('follows the window: appears when it grows to 1024 px and goes away when it shrinks', async () => {
    await setViewport(PHONE);
    await mount(quote(7000), [history('CL', [5000, '2026-03-01'])]);
    expect(hints()).toHaveLength(0);
    await setViewport(1024);
    expect(hints()).toHaveLength(1);
    await setViewport(1023);
    expect(hints()).toHaveLength(0);
  });

  it('normal range (within 10 %): silence, no empty container', async () => {
    await setViewport(DESKTOP);
    await mount(quote(5200), [history('CL', [5000, '2026-03-01'])]); // +4 %
    expect(hints()).toHaveLength(0);
    await mount(quote(4800), [history('CL', [5000, '2026-03-01'])]); // -4 %
    expect(hints()).toHaveLength(0);
  });

  it('no history (no projects, projects without expenses, junk): silence', async () => {
    await setViewport(DESKTOP);
    for (const projects of [undefined, [], [quote(1)], [null, 'x', {}]]) {
      await mount(quote(7000), projects);
      expect(hints()).toHaveLength(0);
    }
  });

  it('currency isolation: the history of another currency (EUR, MXN) is not used for a CLP project', async () => {
    await setViewport(DESKTOP);
    // only euros / pesos mexicanos paid: a CLP quote has no history at all
    await mount(quote(7000), [history('ES', [5, '2026-03-01']), history('MX', [90, '2026-03-02'])]);
    expect(hints()).toHaveLength(0);
    // and a CLP history is not polluted by them: the reference stays 5.000 (+40 %), not an average with 5 EUR / 90 MXN
    await mount(quote(7000), [history('ES', [5, '2026-03-01']), history('CL', [5000, '2026-03-05']), history('MX', [90, '2026-03-02'])]);
    const hint = q('price-drift-cement_bag');
    expect(hint?.getAttribute('data-status')).toBe('up');
    expect(hint.textContent).toContain('40');
    expect(hint.textContent).toContain('5.000');
  });

  it('currency isolation also works the other way: a EUR project reads only euros', async () => {
    await setViewport(DESKTOP);
    await mount(quote(8, 'ES'), [history('CL', [5000, '2026-03-01']), history('ES', [5, '2026-03-02'])]);
    const hint = q('price-drift-cement_bag');
    expect(hint?.getAttribute('data-status')).toBe('up'); // 8 vs 5 EUR = +60 %
    expect(hint.textContent).toContain('60');
  });
});

describe('wiring and tone (source)', () => {
  const list = src('src/components/workspace/PartidaList.jsx');
  it('PartidaList reuses the real helpers, filters by the project currency and gates on useIsDesktop', () => {
    expect(list).toMatch(/import \{[^}]*buildPriceMemory[^}]*detectPriceDrift[^}]*\} from '..\/..\/lib\/priceMemory\.js'/);
    expect(list).toMatch(/import \{ useIsDesktop \} from '..\/..\/lib\/useIsDesktop\.js'/);
    expect(list).toMatch(/projectMarket/);
    expect(list).toMatch(/buildPriceMemory\(projects, \{ currency/);
    expect(list).toMatch(/useIsDesktop\(\)/);
  });
  it('ProjectWorkspace hands `projects` down and App.jsx feeds it to the live workspace (19C: the draft workspace is gone)', () => {
    expect(src('src/components/ProjectWorkspace.jsx')).toMatch(/<PartidaList[^>]*projects=\{projects\}/);
    expect(src('src/App.jsx').match(/<ProjectWorkspace[\s\S]*?\/>/g).filter((b) => /projects=\{projects/.test(b)).length).toBeGreaterThanOrEqual(1);
  });
  it('the hint is quiet (no border, no gray background, no focus ring) and light', () => {
    const block = list.slice(list.indexOf('price-drift-'), list.indexOf('price-drift-') + 600);
    expect(block).toMatch(/font-light/);
    expect(block).not.toMatch(/border|bg-gray|bg-neutral|ring|outline/);
  });
});

describe('i18n: the two hint texts exist in the 6 languages with the same placeholders', () => {
  for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de']) {
    it(lang, () => {
      for (const k of ['price.drift.up', 'price.drift.down']) {
        expect(P11[lang][k], `${lang} ${k}`).toBeTruthy();
        expect(P11[lang][k]).toContain('{pct}');
        expect(P11[lang][k]).toContain('{ref}');
      }
    });
  }
});
