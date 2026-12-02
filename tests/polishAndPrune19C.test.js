// @vitest-environment happy-dom
// Sprint 19, Lote 19C: the last P1 frictions + a surgical prune of the dead draft chain. Tested against the REAL modules and components:
//   1. "Cerrar obra" says, on the free plan only, that a closed job still counts toward the free-job limit;
//   2. ExportSheet says WHY the Bitácora PDF and the accounts Sheet are off (like the budget PDF);
//   3. the free client PDF carries exactly ONE CUBRAX mark (pdf.madeWith); PRO carries none;
//   4. one pure helper closes / reopens a job (setProjectClosed) and App has ONE project-limit guard;
//   5. the dead draft / sandbox chain and the unused helpers are gone from src/.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { I18nProvider, makeI18n } from '../src/lib/i18n.jsx';
import ProjectWorkspace from '../src/components/ProjectWorkspace.jsx';
import ExportSheet from '../src/components/workspace/ExportSheet.jsx';
import ToastHost from '../src/components/workspace/ToastHost.jsx';
import { DICT } from '../src/lib/dict.js';
import { FREE_PROJECT_LIMIT, setSimulatedPro } from '../src/lib/pro.js';
import { setProjectClosed } from '../src/lib/workspaceModel.js';
import { buildClientModel } from '../src/lib/reports.js';
import { computeAll } from '../src/lib/engine.js';
import { newDraft } from '../src/lib/draft.js';
import { pdfMoneyFormatter, renderClientPdf } from '../src/lib/pdf.js';
import { newProject, toDayString } from '../src/lib/projects.js';
import { clearGeminiKey } from '../src/lib/geminiKey.js';
import { resetToasts } from '../src/lib/notify.js';
import { resetRegistry } from '../src/lib/priceRegistry.js';
import { q, click, flush } from './helpers/appHarness.js';
import { setViewport, PHONE, DESKTOP } from './helpers/viewport.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const read = (rel) => readFileSync(resolve(process.cwd(), rel), 'utf8');
const LANGS = ['es', 'en', 'pt', 'fr', 'it', 'de'];
const day = (o) => {
  const d = new Date();
  d.setDate(d.getDate() + o);
  return toDayString(d);
};
const base = (extra = {}) => ({ ...newProject({ regionCode: 'CL', name: 'Casa Pérez', client: 'Ana', startDate: day(-5), endDate: day(20) }), ...extra });

let host;
let root;
let spy;
function Harness({ initial }) {
  const [project, set] = useState(initial);
  spy.project = project;
  const setProject = (u) => set((p) => (typeof u === 'function' ? u(p) : u));
  const setDraft = (u) => set((p) => ({ ...p, draft: typeof u === 'function' ? u(p.draft) : u }));
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(ProjectWorkspace, { project, setProject, setDraft, photos: [null, null, null, null], setPhotos: () => {}, company: project.company, onBack: () => {}, onEdit: () => {}, onPro: () => {} }),
    React.createElement(ToastHost)
  );
}
const mount = async (initial) => {
  await act(async () => root.render(React.createElement(I18nProvider, { lang: 'es', regionCode: 'CL' }, React.createElement(Harness, { initial }))));
  await flush();
};
const sheet = (props, lang = 'es') =>
  act(async () => root.render(React.createElement(I18nProvider, { lang, regionCode: 'CL' }, React.createElement(ExportSheet, { onExport: async () => 'shared', onClose: () => {}, canPdf: true, ...props }))));

beforeEach(() => {
  localStorage.clear();
  clearGeminiKey();
  resetToasts();
  resetRegistry();
  setSimulatedPro(false);
  spy = {};
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  window.innerWidth = PHONE; // the suite default (tests/setup/device-env.js)
  vi.restoreAllMocks();
  clearGeminiKey();
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('1. "Cerrar obra" tells the free plan that a closed job still counts', () => {
  it('free: the confirmation carries ONE extra readable line with the limit; the standard question stays', async () => {
    await mount(base());
    await click(q('ws-close-project'));
    const msg = q('confirm-sheet-message').textContent;
    expect(msg).toContain(DICT.es['ws.close.ask']);
    expect(msg).toContain(`límite de ${FREE_PROJECT_LIMIT} obra gratis`);
    expect(q('confirm-sheet-message').className).not.toMatch(/text-\[1[01]px\]|\bborder\b|text-white/);
  });

  it('Pro: the line is NOT shown (the limit does not apply)', async () => {
    setSimulatedPro(true);
    await mount(base());
    await click(q('ws-close-project'));
    const msg = q('confirm-sheet-message').textContent;
    expect(msg).toBe(DICT.es['ws.close.ask']);
    expect(msg).not.toMatch(/límite/);
  });

  it('the note exists in the 6 languages, carries {n}, and is really translated', () => {
    for (const l of LANGS) {
      const s = DICT[l]['ws.close.limitNote'];
      expect(typeof s, l).toBe('string');
      expect(s, l).toContain('{n}');
      if (l !== 'es') expect(s, l).not.toBe(DICT.es['ws.close.limitNote']);
    }
  });

  it('closing still works from the confirmation (closedAt stamped once)', async () => {
    await mount(base());
    await click(q('ws-close-project'));
    const before = Date.now();
    await click(q('confirm-sheet-ok'));
    expect(spy.project.closedAt).toBeGreaterThanOrEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('2. ExportSheet explains why the Bitácora PDF and the accounts Sheet are off', () => {
  it('no notes: the Bitácora button is disabled AND a readable line says what to do; with notes the line is gone', async () => {
    await sheet({ hasLogs: false });
    expect(q('export-logbook').disabled).toBe(true);
    const why = q('export-reason-logbook');
    expect(why).not.toBeNull();
    expect(why.textContent).toBe(DICT.es['ws.export.needLogs']);
    expect(why.getAttribute('role')).toBe('status');
    expect(why.className).toMatch(/text-(sm|base)/);
    expect(why.className).not.toMatch(/text-\[1[01]px\]|\bborder\b|text-white|font-bold|font-semibold|tracking-wide/);
    expect(q('export-reason')).toBeNull(); // the budget PDF is fine: its own reason is not shown
    await sheet({ hasLogs: true });
    expect(q('export-reason-logbook')).toBeNull();
    expect(q('export-logbook').disabled).toBe(false);
  });

  it('no way to deliver the Sheet (desktop): the accounts button is disabled AND explained; by default there is no line', async () => {
    await setViewport(DESKTOP);
    await sheet({ hasLogs: true, canSheet: false });
    expect(q('export-xlsx').disabled).toBe(true);
    const why = q('export-reason-xlsx');
    expect(why).not.toBeNull();
    expect(why.textContent).toBe(DICT.es['ws.export.needSheet']);
    expect(why.getAttribute('role')).toBe('status');
    expect(why.className).toMatch(/text-(sm|base)/);
    expect(why.className).not.toMatch(/text-\[1[01]px\]|\bborder\b|text-white|font-bold|font-semibold|tracking-wide/);
    await sheet({ hasLogs: true });
    expect(q('export-reason-xlsx')).toBeNull();
    expect(q('export-xlsx').disabled).toBe(false);
  });

  it('the budget-PDF reason is untouched', async () => {
    await sheet({ canPdf: false, hasLogs: true });
    expect(q('export-reason').textContent).toBe(DICT.es['ws.export.needMeasures']);
  });

  it('both reasons exist in the 6 languages, are short, and are really translated', () => {
    for (const k of ['ws.export.needLogs', 'ws.export.needSheet']) {
      for (const l of LANGS) {
        const s = DICT[l][k];
        expect(typeof s, `${l} ${k}`).toBe('string');
        expect(s.length, `${l} ${k}`).toBeGreaterThan(10);
        expect(s.length, `${l} ${k}`).toBeLessThan(110);
        if (l !== 'es') expect(s, `${l} ${k}`).not.toBe(DICT.es[k]);
      }
    }
  });

  it('every language renders the logbook reason in the sheet', async () => {
    for (const l of LANGS) {
      await sheet({ hasLogs: false }, l);
      expect(q('export-reason-logbook').textContent, l).toBe(DICT[l]['ws.export.needLogs']);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('3. Free client PDF: ONE CUBRAX mark; PRO: none', () => {
  // the page streams are Flate-compressed: inflate every one and search the DRAWN text only (the file's /Creator metadata is not a visible credit)
  const pageText = (doc) => {
    const raw = Buffer.from(doc.output('arraybuffer'));
    const all = raw.toString('latin1');
    const parts = [];
    for (const m of all.matchAll(/stream\r?\n/g)) {
      const start = m.index + m[0].length;
      const end = all.indexOf('endstream', start);
      if (end < 0) continue;
      try {
        parts.push(inflateSync(raw.subarray(start, end)).toString('latin1'));
      } catch {
        /* fonts / images: skipped */
      }
    }
    return parts.join('\n');
  };
  const MARKETS = [['es', 'CL'], ['it', 'IT'], ['en', 'US'], ['pt', 'BR'], ['fr', 'FR'], ['de', 'DE']];
  const setup = (lang, code) => {
    const d = newDraft(code);
    d.partidas[0].dims = { ...d.partidas[0].dims, length: 6, width: 4 };
    const i = makeI18n(lang, code);
    const result = computeAll(d, 1_700_000_000_000);
    const model = buildClientModel({ draft: d, result, company: { name: 'Obra SA', taxId: '', phone: '', email: '', city: '' }, region: i.region, t: i.t, num: i.num, unit: i.unit, date: i.date });
    return { model, money: pdfMoneyFormatter(i.region, i.locale) };
  };
  const count = (text, word) => text.split(word).length - 1;

  for (const [lang, code] of MARKETS) {
    it(`${lang}: free -> exactly 1 "CUBRAX" drawn (the madeWith mark) next to the non-tax note; PRO -> 0`, async () => {
      const s = setup(lang, code);
      setSimulatedPro(false);
      const free = pageText(await renderClientPdf(s.model, { money: s.money }));
      expect(count(free, 'CUBRAX'), 'free credits').toBe(1);
      expect(free).toContain('CUBRAX');
      setSimulatedPro(true);
      const clean = pageText(await renderClientPdf(s.model, { money: s.money }));
      expect(count(clean, 'CUBRAX'), 'pro credits').toBe(0);
    });
  }

  it('the legend is not displaced and the left footer is the company only (no second credit)', async () => {
    const s = setup('es', 'CL');
    const free = pageText(await renderClientPdf(s.model, { money: s.money }));
    expect(free).toContain('no tributario');
    expect(free).toContain('Obra SA');
    expect(free).not.toContain('Generado con CUBRAX');
    const src = read('src/lib/pdf.js');
    expect(src).not.toMatch(/const credit\b/);
    expect(src).toMatch(/footers\(leftText, nonTaxNote = ''\)/);
    expect(src).toMatch(/w\.brandMark\(brandLine\(model\)\)/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('4. one helper to close / reopen, one guard for the project limit', () => {
  it('setProjectClosed closes (stamp once), keeps an existing stamp, reopens to 0, and never throws on junk', () => {
    const open = { id: 'a', closedAt: 0, name: 'x' };
    expect(setProjectClosed(open, true, 500)).toEqual({ id: 'a', closedAt: 500, name: 'x' });
    const shut = { id: 'a', closedAt: 300 };
    expect(setProjectClosed(shut, true, 900)).toBe(shut); // already closed: same object, same stamp
    expect(setProjectClosed(shut, false, 900)).toEqual({ id: 'a', closedAt: 0 });
    expect(setProjectClosed(open, false, 900)).toBe(open); // already open: nothing to change
    expect(setProjectClosed({ id: 'a' }, true, 700).closedAt).toBe(700); // legacy job with no closedAt
    expect(setProjectClosed({ id: 'a', closedAt: Number.NaN }, true, 700).closedAt).toBe(700);
    expect(setProjectClosed({ id: 'a', closedAt: '' }, true, 700).closedAt).toBe(700);
    expect(setProjectClosed({ id: 'a', closedAt: null }, false, 700).closedAt).toBe(0);
    expect(setProjectClosed({ id: 'a', closedAt: 5 }, undefined, 700).closedAt).toBe(0); // falsy = reopen
    expect(typeof setProjectClosed({ id: 'a' }, true).closedAt).toBe('number'); // default clock
  });

  it('the three call sites use it; nobody else writes closedAt by hand', () => {
    expect(read('src/lib/workspaceModel.js')).toMatch(/export (const|function) setProjectClosed/);
    for (const f of ['src/App.jsx', 'src/components/ProjectWorkspace.jsx']) {
      const src = read(f);
      expect(src, f).toMatch(/setProjectClosed\(/);
      expect(src, f).not.toMatch(/closedAt: (0|p\.closedAt|fields\.closed|project\.closedAt)/);
    }
    expect(read('src/components/ProjectWorkspace.jsx')).toMatch(/import \{[^}]*setProjectClosed[^}]*\} from '\.\.\/lib\/workspaceModel\.js'/);
    expect(read('src/components/PostMortem.jsx')).not.toMatch(/closedAt: /); // PostMortem only asks; the app reopens through the helper
  });

  it('App: ONE guard (guardProjectLimit) behind new / create / extension; projectLimitReached is called once', () => {
    const src = read('src/App.jsx');
    expect(src).toMatch(/const guardProjectLimit = useCallback\(/);
    expect(src.match(/guardProjectLimit\(/g).length).toBeGreaterThanOrEqual(3);
    expect(src.match(/projectLimitReached\(/g).length).toBe(1);
    expect(src.match(/setPaywall\('projects'\)/g).length).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('5. the dead draft / sandbox chain and the unused helpers are gone', () => {
  const walk = (dir, out = []) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.(jsx?|css)$/.test(f)) out.push(p);
    }
    return out;
  };
  const files = walk(resolve(process.cwd(), 'src')).filter((f) => !/[\\/]dict[^\\/]*\.js$/.test(f));
  const live = (re) => files.filter((f) => re.test(readFileSync(f, 'utf8'))).map((f) => f.replace(process.cwd(), ''));

  it('DraftBar.jsx no longer exists', () => {
    expect(existsSync(resolve(process.cwd(), 'src/components/workspace/DraftBar.jsx'))).toBe(false);
  });

  it('no live reference to the draft chain in src/', () => {
    for (const w of ['DraftBar', 'DraftNameSheet', 'DraftLeaveSheet', 'startDraft', 'draftProject', 'discardDraft', 'leaveAsk', 'draftEpoch', 'applyDraftFields', 'sandbox', 'draftMode', 'editDraft'])
      expect(live(new RegExp(`\\b${w}\\b`)), w).toEqual([]);
  });

  it('no live reference to the pruned helpers', () => {
    for (const w of ['planInvoicePrices', 'overridesFromRows', 'isProFeature', 'PRO_FEATURES', 'ExpenseHead', 'SupplierTotals', 'useAiAccess'])
      expect(live(new RegExp(`\\b${w}\\b`)), w).toEqual([]);
    expect(read('src/components/ui.jsx')).not.toMatch(/export (function|const) (Slider|Badge)\b/);
  });

  it('what must stay, stays', () => {
    expect(read('src/components/ExpenseParts.jsx')).toMatch(/export (function|const) expenseTitle/);
    expect(read('src/lib/invoice.js')).toMatch(/InvoiceError/);
    expect(read('src/lib/invoice.js')).toMatch(/INVOICE_LIMITS/);
    expect(read('src/lib/invoice.js')).toMatch(/normalizeExtraction/);
    const pro = read('src/lib/pro.js');
    for (const w of ['PRO_QA_OPEN', 'qaProOpen', 'devAiBypass', 'aiAccess', 'subscribePro', 'setSimulatedPro']) expect(pro, w).toContain(w);
    const app = read('src/App.jsx');
    expect(app).toMatch(/onOpenSquadra=\{/);
    expect(app).toMatch(/\[returnToProjectId, setReturnToProjectId\] = useState\(null\)/);
    expect(app).toContain('const showNav = projects === null || !active;');
  });

  it('the dead flow words are gone from the six dictionaries; the live ones stay', () => {
    for (const l of LANGS) for (const k of ['ws.draft.simulate', 'ws.draft.save', 'ws.draft.namePh', 'ws.sim.label', 'ws.sim.stale']) expect(DICT[l][k], `${l} ${k}`).toBeUndefined();
    for (const l of LANGS) for (const k of ['ws.close.btn', 'ws.close.ask', 'ws.close.confirm', 'ws.export.needMeasures']) expect(typeof DICT[l][k], `${l} ${k}`).toBe('string');
  });
});
