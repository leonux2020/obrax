// @vitest-environment happy-dom
// Sprint 19, Lote 19B: clarity and an honest commercial model. Five surgical points, tested against the REAL modules and components:
//   1. ExportSheet says WHY the PDFs are disabled (no valid partida with measures);
//   2. Squadra opened from a job brings the user back to that job when the sheet closes (App: returnToProjectId);
//   3. "Cerrar obra" at the foot of an open job (ConfirmSheet, the standard closedAt) + the cash block shows "Disponible tras reserva IVA";
//   4. Option B: 1 free job with EVERY function open, ONE annual pass in an OLED-pure paywall, no false promise, discreet CUBRAX footer in the free client PDF;
//   5. the three cold-start tests wait for the lazy chunk (timeouts only, no assertion touched).
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { I18nProvider, makeI18n } from '../src/lib/i18n.jsx';
import ProjectWorkspace from '../src/components/ProjectWorkspace.jsx';
import ExportSheet from '../src/components/workspace/ExportSheet.jsx';
import ProPaywall from '../src/components/ProPaywall.jsx';
import ToastHost from '../src/components/workspace/ToastHost.jsx';
import { DICT } from '../src/lib/dict.js';
import { FREE_PROJECT_LIMIT, PRO_QA_OPEN, projectLimitReached, setSimulatedPro } from '../src/lib/pro.js';
import { projectLiquidity, projectTaxReserve } from '../src/lib/ledger.js';
import { buildManualExpense } from '../src/lib/workspaceModel.js';
import { buildClientModel } from '../src/lib/reports.js';
import { computeAll } from '../src/lib/engine.js';
import { newDraft } from '../src/lib/draft.js';
import { pdfMoneyFormatter, pdfSafe, renderClientPdf } from '../src/lib/pdf.js';
import { newProject, toDayString } from '../src/lib/projects.js';
import { clearGeminiKey } from '../src/lib/geminiKey.js';
import { clearDriveToken } from '../src/lib/driveToken.js';
import { resetToasts } from '../src/lib/notify.js';
import { resetRegistry } from '../src/lib/priceRegistry.js';
import { CLIENT, createHost, createProjectViaDraft, click as appClick, flush as appFlush, q as appQ } from './helpers/appHarness.js';
import { q, click, flush } from './helpers/appHarness.js';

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
    React.createElement(ProjectWorkspace, { project, setProject, setDraft, photos: [null, null, null, null], setPhotos: () => {}, company: project.company, onBack: () => {}, onEdit: () => {}, onPro: () => { spy.pro = (spy.pro || 0) + 1; }, ...spy.props }),
    React.createElement(ToastHost)
  );
}
const mount = async (initial, props = {}) => {
  spy.props = props;
  await act(async () => root.render(React.createElement(I18nProvider, { lang: 'es', regionCode: 'CL' }, React.createElement(Harness, { initial }))));
  await flush();
};

beforeEach(() => {
  localStorage.clear();
  clearGeminiKey();
  resetToasts();
  resetRegistry();
  setSimulatedPro(false); // the REAL free plan: the test runner never opens the paywall by itself
  spy = {};
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearGeminiKey();
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('1. ExportSheet explains why the PDFs are off', () => {
  const sheet = (props) =>
    act(async () => root.render(React.createElement(I18nProvider, { lang: 'es', regionCode: 'CL' }, React.createElement(ExportSheet, { onExport: async () => 'shared', onClose: () => {}, ...props }))));

  it('without a valid partida: both PDF buttons are disabled AND a readable line says what to do', async () => {
    await sheet({ canPdf: false });
    expect(q('export-client').disabled).toBe(true);
    expect(q('export-tech').disabled).toBe(true);
    const why = q('export-reason');
    expect(why).not.toBeNull();
    expect(why.textContent).toBe('Ingresa las medidas de al menos una partida para generar el presupuesto');
    expect(why.getAttribute('role')).toBe('status');
    expect(why.className).not.toMatch(/text-\[1[01]px\]|\bborder\b|text-white|font-bold|tracking-wide/);
    expect(why.className).toMatch(/text-(sm|base)/); // legible: never an extra-small whisper
  });

  it('with a valid quote the line is gone and the buttons work', async () => {
    await sheet({ canPdf: true });
    expect(q('export-reason')).toBeNull();
    expect(q('export-client').disabled).toBe(false);
  });

  it('in the real workspace: a job with no measures opens the sheet with the reason', async () => {
    await mount(base());
    await click(q('ws-export'));
    expect(q('export-reason')).not.toBeNull();
    expect(q('export-client').disabled).toBe(true);
  });

  it('the sentence exists in the 6 languages (and differs from Spanish where the language does)', () => {
    for (const l of LANGS) expect(typeof DICT[l]['ws.export.needMeasures'], l).toBe('string');
    for (const l of ['en', 'pt', 'fr', 'it', 'de']) expect(DICT[l]['ws.export.needMeasures'], l).not.toBe(DICT.es['ws.export.needMeasures']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('2. Squadra closes -> back to the same job (App)', () => {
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
  const escape = () => act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });

  it('job -> Equipo -> "Gestionar en Squadra" -> close Squadra: the SAME job is open again (and Ajustes is gone)', async () => {
    await act(async () => root.unmount());
    root = createRoot(host);
    app = createHost(App);
    await app.mount();
    expect(await createProjectViaDraft('Obra Norte', 'Santiago')).toBe(true);
    const title = appQ('project-workspace').textContent;
    expect(title).toContain('Obra Norte');
    await appClick(appQ('ws-crew'));
    await appClick(appQ('crew-manage-squadra'));
    await until('squadra');
    expect(appQ('project-workspace')).toBeNull(); // the 18C contract: the job is NOT on screen while Ajustes / Squadra are
    expect(appQ('squadra')).not.toBeNull();
    await escape();
    await until('project-workspace');
    expect(appQ('squadra')).toBeNull();
    expect(appQ('settings-view')).toBeNull();
    expect(appQ('project-workspace')).not.toBeNull();
    expect(appQ('project-workspace').textContent).toContain('Obra Norte');
  });

  it('Squadra opened from Ajustes on its own: closing it stays in Ajustes (nothing to return to)', async () => {
    await act(async () => root.unmount());
    root = createRoot(host);
    app = createHost(App);
    await app.mount();
    expect(await createProjectViaDraft('Obra Sur', 'Santiago')).toBe(true);
    await act(async () => { window.history.back(); }); // leave the job (device Back)
    await appFlush(60);
    await appClick(appQ('nav-settings'));
    await until('settings-view');
    await appClick(appQ('settings-squadra'));
    await until('squadra');
    await escape();
    await appFlush(60);
    expect(appQ('squadra')).toBeNull();
    expect(appQ('settings-view')).not.toBeNull();
    expect(appQ('project-workspace')).toBeNull();
  });

  it('the code: App keeps the id in state and SettingsView only reports the close; the 18C literals are intact', () => {
    const app2 = read('src/App.jsx');
    expect(app2).toMatch(/\[returnToProjectId, setReturnToProjectId\] = useState\(null\)/);
    expect(app2).toMatch(/onOpenSquadra=\{/);
    expect(app2).toContain('const showNav = projects === null || (!active && !draftProject);');
    expect(app2).not.toMatch(/SquadraSheet/);
    const settings = read('src/components/SettingsView.jsx');
    expect(settings).toMatch(/onSquadraClosed/);
    expect(settings).toMatch(/import SquadraSheet from '\.\/squadra\/SquadraSheet\.jsx'/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('3. "Cerrar obra" at the foot + the cash after the tax reserve', () => {
  it('an open job has a 44 px "Cerrar obra"; it asks through ConfirmSheet and only then closes (closedAt)', async () => {
    await mount(base());
    const btn = q('ws-close-project');
    expect(btn).not.toBeNull();
    expect(btn.textContent).toBe('Cerrar obra');
    expect(btn.className).toContain('min-h-[44px]');
    expect(btn.className).not.toMatch(/\bborder\b|text-white|font-bold|font-semibold|tracking-wide|text-\[1[01]px\]/);
    await click(btn);
    expect(q('confirm-sheet')).not.toBeNull();
    expect(q('confirm-sheet-message').textContent.length).toBeGreaterThan(10);
    expect(spy.project.closedAt).toBe(0); // nothing closed yet
    await click(q('confirm-sheet-cancel'));
    expect(q('confirm-sheet')).toBeNull();
    expect(spy.project.closedAt).toBe(0);
    await click(btn);
    const before = Date.now();
    await click(q('confirm-sheet-ok'));
    expect(spy.project.closedAt).toBeGreaterThanOrEqual(before);
  });

  it('a draft (simulation) and a job that is already closed offer no "Cerrar obra"', async () => {
    await mount(base({ closedAt: Date.now() - 1000 }));
    expect(q('ws-close-project')).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    await mount(base(), { sandbox: { onSave: () => {}, onDiscard: () => {}, onKeep: () => {}, leaveAsk: false } });
    expect(q('ws-close-project')).toBeNull();
  });

  it('one close, no second copy of the logic: the workspace never uses window.confirm and the closure keeps an existing closedAt', () => {
    const src = read('src/components/ProjectWorkspace.jsx');
    expect(src).not.toMatch(/window\.confirm|\bconfirm\(/);
    expect(src).toMatch(/closedAt: p\.closedAt \|\| Date\.now\(\)/);
  });

  const withMoney = () => {
    const expense = buildManualExpense({ amount: 11900, description: 'Cemento' }, { currency: 'CLP', now: Date.now() });
    return base({ payments: [{ id: 'p1', amount: 119000, at: Date.now() }], expenses: [expense] });
  };

  it('Cobros shows "Disponible tras reserva IVA" = liquidity - tax reserve (receipt tax is NOT subtracted) next to the reserve', async () => {
    const p = withMoney();
    expect(projectTaxReserve(p)).toBe(19000); // 119.000 collected at 19 % hold 19.000 of tax
    expect(projectLiquidity(p)).toBe(107100); // 119.000 - 11.900
    await mount(p);
    await click(q('ws-cash'));
    const reserve = q('cash-tax-reserve');
    const available = q('cash-available');
    expect(reserve.getAttribute('data-value')).toBe('19000');
    expect(available.getAttribute('data-value')).toBe(String(107100 - 19000));
    expect(available.textContent).toMatch(/88\.100/);
    expect(q('cash-available-label').textContent).toBe('Disponible tras reserva IVA');
    expect(reserve.textContent).toMatch(/19\.000/);
    expect(q('cash-panel').textContent).not.toMatch(/liquidez|liquidity/i); // no technical word
  });

  it('without money there is no empty figure; the helper words exist in 6 languages', async () => {
    await mount(base());
    await click(q('ws-cash'));
    expect(q('cash-available')).toBeNull();
    for (const key of ['ws.cash.available', 'ws.cash.taxReserve', 'ws.cash.availableHint', 'ws.close.btn', 'ws.close.ask', 'ws.close.confirm']) {
      for (const l of LANGS) expect(typeof DICT[l][key], `${l} ${key}`).toBe('string');
    }
    expect(DICT.es['ws.cash.available']).toBe('Disponible tras reserva IVA');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('4a. Option B: 1 free job, every function open', () => {
  it('the free plan is ONE job in total; the QA switch stays on for the pilot', () => {
    expect(FREE_PROJECT_LIMIT).toBe(1);
    expect(projectLimitReached(0, false)).toBe(false);
    expect(projectLimitReached(1, false)).toBe(true); // closed ones count too: no endless free history
    expect(projectLimitReached(5, true)).toBe(false);
    expect(PRO_QA_OPEN).toBe(true);
    expect(read('src/lib/pro.js')).toMatch(/export const PRO_QA_OPEN = true;/);
  });

  it('"Boleta IA" has no PRO lock: without PRO the dock opens the key request (BYOK), never the paywall', async () => {
    await mount(base());
    await click(q('dock-scan'));
    expect(spy.pro || 0).toBe(0);
    expect(q('gemini-key-sheet')).not.toBeNull();
    expect(read('src/components/ProjectWorkspace.jsx')).not.toMatch(/onPro\('ai'\)|useAiAccess/);
  });
});

describe('4b. The paywall: ONE annual pass, OLED pure, nothing false', () => {
  const wall = async (feature = 'projects') => {
    await act(async () => root.render(React.createElement(I18nProvider, { lang: 'es', regionCode: 'CL' }, React.createElement(ProPaywall, { feature, onClose: () => {} }))));
    await flush();
  };

  it('a single plan (Pase Anual), the real benefits, a disabled button with the honest launch note, and the BYOK clarification', async () => {
    await wall('projects');
    expect(q('pro-plan-annual')).not.toBeNull();
    expect(document.querySelectorAll('[data-testid^="pro-plan-"]')).toHaveLength(1);
    expect(q('pro-plan-annual').textContent).toContain('Pase Anual');
    expect(q('pro-plan-annual').textContent).toMatch(/\$39\.99/);
    expect(q('pro-paywall').textContent).not.toMatch(/3\.33|Mensual|2 años|Más popular|Ahorra/);
    const items = [...q('pro-benefits').querySelectorAll('li')].map((li) => li.textContent);
    expect(items).toHaveLength(4);
    expect(items.join('|')).toMatch(/Obras ilimitadas/);
    expect(items.join('|')).toMatch(/Historial completo/);
    expect(items.join('|')).toMatch(/Contabilidad global/);
    expect(items.join('|')).toMatch(/sin marca CUBRAX/);
    expect(q('pro-subscribe').disabled).toBe(true);
    expect(q('pro-note').textContent).toContain('ningún cobro');
    expect(q('pro-byok').textContent).toMatch(/Gemini/);
    expect(q('pro-reason').textContent).toContain('1 obra'); // the reason follows FREE_PROJECT_LIMIT
    expect(q('pro-paywall').querySelector('[data-active="true"]').textContent).toContain('Obras ilimitadas');
  });

  it('OLED pure: no border, no divide-y, no font-semibold, no grey fills in the component', () => {
    const src = read('src/components/ProPaywall.jsx');
    expect(src).not.toMatch(/\bborder\b|border-|divide-y|font-semibold|font-bold|text-white|tracking-wide|text-\[1[01]px\]/);
    expect(src).not.toMatch(/bg-(neutral|gray|zinc|slate|stone)-\d/);
    expect(src).toContain('bg-black');
    expect(src).not.toMatch(/PLANS|3\.33|perMonth/);
  });

  it('six languages: the pass strings exist, the false promise is gone, the old plans are gone', () => {
    const need = ['pro.plan.annual', 'pro.price.annual', 'pro.b.projects', 'pro.b.history', 'pro.b.accounting', 'pro.b.brand', 'pro.byok', 'pro.note', 'pro.locked.projects', 'pdf.madeWith'];
    for (const l of LANGS) {
      for (const k of need) expect(DICT[l][k], `${l}:${k}`).toBeTruthy();
      for (const k of ['pro.plan.monthly', 'pro.plan.yearly', 'pro.plan.biennial', 'pro.price.monthly', 'pro.price.yearly', 'pro.price.biennial', 'pro.permonth', 'pro.plan.save', 'pro.plan.popular', 'pro.plan.flex', 'pro.plans', 'pro.b.ai', 'pro.b.ai.desc', 'pro.locked.ai']) {
        expect(DICT[l][k], `${l}:${k} must be gone`).toBeUndefined();
      }
      const all = Object.entries(DICT[l]).filter(([k]) => k.startsWith('pro.')).map(([, v]) => v).join(' ');
      expect(all, l).not.toMatch(/se cargan solos|fill in by themselves|3\.33/i);
      expect(DICT[l]['pro.byok'], l).toMatch(/Gemini/);
      expect(DICT[l]['pro.locked.projects'], l).toContain('{n}');
    }
    for (const l of ['en', 'pt', 'fr', 'it', 'de']) expect(DICT[l]['pro.b.history'], l).not.toBe(DICT.es['pro.b.history']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('4c. The free client PDF carries a discreet CUBRAX footer; PRO is 100 % clean', () => {
  // the page streams are Flate-compressed in this (browser-like) environment: inflate every one so the drawn text can be searched
  const pdfText = (doc) => {
    const raw = Buffer.from(doc.output('arraybuffer'));
    const all = raw.toString('latin1');
    const parts = [all];
    for (const m of all.matchAll(/stream\r?\n/g)) {
      const start = m.index + m[0].length;
      const end = all.indexOf('endstream', start);
      if (end < 0) continue;
      try {
        parts.push(inflateSync(raw.subarray(start, end)).toString('latin1'));
      } catch {
        /* not a Flate stream (fonts / images): skipped */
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
  const mark = (lang) => pdfSafe(DICT[lang]['pdf.madeWith']).replace(/[()\\]/g, '\\$&');

  for (const [lang, code] of MARKETS) {
    it(`${lang}: free -> the footer says "${DICT[lang]['pdf.madeWith'] ?? '…'}" ; PRO -> nothing`, async () => {
      const s = setup(lang, code);
      setSimulatedPro(false);
      const credit = pdfSafe(s.model.footer).replace(/[()\\]/g, '\\$&'); // "Generado con CUBRAX": the free plan's credit in the left footer
      const free = pdfText(await renderClientPdf(s.model, { money: s.money }));
      expect(free).toContain(mark(lang));
      expect(free).toContain(credit);
      setSimulatedPro(true);
      const clean = pdfText(await renderClientPdf(s.model, { money: s.money }));
      expect(clean).not.toContain(mark(lang));
      for (const other of LANGS) expect(clean, other).not.toContain(mark(other)); // no brand line of any language
      expect(clean).not.toContain(credit); // PRO: no CUBRAX credit anywhere in the footer
    });
  }

  it('the legend stays (the non-tax note is not displaced) and the mark is 7 pt grey, drawn by its own method (footers() keeps its contract)', async () => {
    const s = setup('es', 'CL');
    setSimulatedPro(false);
    const free = pdfText(await renderClientPdf(s.model, { money: s.money }));
    expect(free).toContain('no tributario');
    const src = read('src/lib/pdf.js');
    expect(src).toMatch(/footers\(leftText, nonTaxNote = ''\)/);
    expect(src).toMatch(/brandMark\(/);
    expect(src).toMatch(/isPro\(\)/);
    // the technical PDF / logbook never carry it
    expect(src).not.toMatch(/renderTechPdf[\s\S]{0,4000}brandMark/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------
describe('5. cold-start stability: only the waits of the three lazy tests grew', () => {
  it('each of the three files waits for the lazy chunk with a cold-start timeout, with no skip', () => {
    for (const f of ['tests/phase11-2.test.js', 'tests/settings-view.test.js', 'tests/silentSyncApp.test.js']) {
      const src = read(f);
      expect(src, f).toMatch(/COLD/);
      expect(src, f).not.toMatch(/\.skip\(|\bxit\(|\bxdescribe\(|it\.todo/);
    }
  });
});
