// @vitest-environment happy-dom
// Lote 17D: (1) the rental pad of the machinery reads the REAL tax rate of the job (reduced / exempt too), (2) the heavy views are split out of the first bundle with
// React.lazy + Suspense (an OLED fallback, no white flash), and the PWA still precaches every generated chunk, so the app keeps working in airplane mode.
import fs from 'node:fs';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../src/lib/i18n.jsx';
import PartidaMachinery from '../src/components/workspace/PartidaMachinery.jsx';
import App, { resetBoot } from '../src/App.jsx';
import { newProject } from '../src/lib/projects.js';
import { computeAll } from '../src/lib/engine.js';
import { projectStore } from '../src/lib/projectStore.js';
import { click, createHost, flush, q } from './helpers/appHarness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const read = (f) => fs.readFileSync(f, 'utf8');
const NOW = Date.UTC(2026, 10, 10, 12);

// ---- 1. the machinery rental pad and the tax of the job -------------------------------------------------------------------------------------------------
describe('PartidaMachinery: the rental pad gets the tax rate of the job', () => {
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
  /** A job of a market with a 24 m² slab (it needs the mixer), its tax typed (null = official) */
  const job = (code, tax = null) => {
    const p = newProject({ regionCode: code, name: 'Casa', now: NOW });
    p.draft.partidas[0].dims = { ...p.draft.partidas[0].dims, length: 6, width: 4 };
    return { ...p.draft, finance: { ...p.draft.finance, tax } };
  };
  const openPad = async (draft, lang = 'es') => {
    const result = computeAll(draft, NOW);
    await act(async () => {
      root.render(h(I18nProvider, { lang, regionCode: draft.regionCode }, h(PartidaMachinery, { draft, result, index: 0, regionCode: draft.regionCode, locked: false, onBlocked: () => {}, setDraft: () => {} })));
    });
    await click(q('partida-machine-rate-0-mixer'));
    expect(q('rent-pad')).not.toBeNull();
    for (const d of '1190') await click(q(`pad-${d}`));
  };

  it('standard market rate (CL 19 %): the pad says "Neto" and offers "−19 %"', async () => {
    await openPad(job('CL'));
    expect(q('pad-note').textContent).toMatch(/Neto/);
    expect(q('pad-adjust').textContent).toContain('19');
  });
  it('a reduced 10 % job (IT) shows 10, never the 22 % of the market', async () => {
    await openPad(job('IT', 10), 'it');
    expect(q('pad-adjust').textContent).toContain('10');
    expect(q('pad-adjust').textContent).not.toContain('22');
  });
  it('an exempt job (0 %) hides "Quitar IVA" and the note', async () => {
    await openPad(job('CL', 0));
    expect(q('pad-adjust')).toBeNull();
    expect(q('pad-note')).toBeNull();
  });
  it('the source reads the rate through the shared padTaxPct (one rule, no copy)', () => {
    const src = read('src/components/workspace/PartidaMachinery.jsx');
    expect(src).toMatch(/import \{[^}]*\bpadTaxPct\b[^}]*\} from '\.\.\/\.\.\/lib\/workspaceModel\.js'/);
    expect(src).toMatch(/<SupplierPad[\s\S]*?taxPct=\{padTaxPct\(\{ draft \}\)\}/);
  });
});

// ---- 2. the heavy views are lazy ----------------------------------------------------------------------------------------------------------------------------
describe('App: heavy views are split out of the first bundle', () => {
  const app = read('src/App.jsx');
  const desktop = read('src/components/DesktopLayout.jsx');
  it.each([
    ['GlobalAccounting', './components/GlobalAccounting.jsx'],
    ['PostMortem', './components/PostMortem.jsx'],
    ['SettingsView', './components/SettingsView.jsx'],
  ])('%s is a lazy import and has no static one', (name, file) => {
    expect(app).toContain(`const load${name} = () => import('${file}');`);
    expect(app).toContain(`const ${name} = lazy(load${name});`);
    expect(app).not.toMatch(new RegExp(`^import ${name}\\b`, 'm'));
  });
  it('the Copilot (chat + its engine) is lazy: App never imports copilot*.js, copilotVoice or AgentChat statically', () => {
    expect(app).toContain('const AgentChat = lazy(loadAgentChat);');
    expect(app).toContain("import('./components/AgentChat.jsx')");
    for (const mod of ['copilot', 'copilotActions', 'copilotContext', 'copilotVoice']) expect(app, mod).not.toMatch(new RegExp(`^import [^\\n]* from '\\./lib/${mod}\\.js';`, 'm'));
    expect(app).not.toMatch(/^import [^\n]* from '\.\/components\/AgentChat\.jsx';/m);
    expect(desktop).toMatch(/const AgentChat = lazy\(\(\) => import\('\.\/AgentChat\.jsx'\)\);/);
    expect(desktop).not.toMatch(/^import AgentChat\b/m);
  });
  it('after the first paint the views are brought in the background (a tap never waits for a chunk), once, from an effect', () => {
    expect(app).toMatch(/const preloadViews = \(\) => \{[\s\S]*loadSettingsView, loadGlobalAccounting, loadAgentChat, loadPostMortem[\s\S]*\.catch\(\(\) => \{\}\)/);
    expect(app).toMatch(/useEffect\(\(\) => \{\s*preloadViews\(\);[^\n]*\n\s*\}, \[\]\);/);
  });
  it('every lazy view sits inside a Suspense with the OLED fallback (black, busy, no border, no white)', () => {
    expect(app).toContain('<Suspense');
    const fallback = app.match(/function LazyFallback\(\)[\s\S]*?\n}\n/)?.[0] ?? '';
    expect(fallback).toContain('bg-black');
    expect(fallback).toContain('aria-busy="true"');
    expect(fallback).not.toMatch(/\bborder\b|bg-white|bg-gray|animate-/);
    expect(desktop).toContain('<Suspense');
  });
  it('the context of the actions lives in its own tiny module (the chat can leave the first bundle) and the chat still exports it', () => {
    expect(app).toMatch(/import \{ CopilotActionsContext \} from '\.\/components\/copilotActionsContext\.js';/);
    expect(read('src/components/AgentChat.jsx')).toMatch(/export \{ CopilotActionsContext \}/);
    expect(read('src/components/copilotActionsContext.js')).toContain('createContext(null)');
  });
  it('the Copilot engine is built on the first question (dynamic imports), not at start', () => {
    expect(app).toContain("import('./lib/copilot.js')");
    expect(app).toContain("import('./lib/copilotContext.js')");
    expect(app).toContain("import('./lib/copilotVoice.js')");
    expect(app).toContain("import('./lib/copilotActions.js')");
  });
});

describe('PWA: every generated chunk is precached (airplane mode keeps working)', () => {
  it('the service worker plugin lists EVERY file of dist (walk), only skipping the worker itself, headers and maps', () => {
    const plugin = read('plugins/pwa-brand.js');
    expect(plugin).toContain('walk(outDir).filter((f) => !NEVER_PRECACHE.test(f))');
    const never = plugin.match(/const NEVER_PRECACHE = (\/.*\/);/)?.[1] ?? '';
    const re = new RegExp(never.slice(1, -1));
    for (const chunk of ['assets/index-abc123.js', 'assets/AgentChat-Xy12.js', 'assets/GlobalAccounting-9f8.js', 'assets/SettingsView-1a2.js']) expect(re.test(chunk), chunk).toBe(false);
    for (const skipped of ['sw.js', '_headers', 'assets/x.js.map']) expect(re.test(skipped), skipped).toBe(true);
  });
  it('Vite keeps the default content-hashed chunks under assets/ (no manual outDir tricks that would escape the walk)', () => {
    const cfg = read('vite.config.js');
    expect(cfg).not.toMatch(/outDir\s*:/);
    expect(cfg).not.toMatch(/chunkFileNames\s*:\s*['"`](?!assets\/)/);
  });
});

describe('App: the routes still work with lazy views (Suspense resolves, no white flash)', () => {
  let h2;
  const until = async (id, ms = 3000) => {
    const end = Date.now() + ms;
    while (!q(id) && Date.now() < end) await flush(20);
    return q(id);
  };
  beforeEach(async () => {
    localStorage.clear();
    localStorage.setItem('cp.settings.v1', JSON.stringify({ region: 'CL', lang: 'es' }));
    localStorage.setItem('cp.user.v1', JSON.stringify({ provider: 'local', name: 'Ana' }));
    localStorage.setItem('cp.company.v1', JSON.stringify({ name: 'Aurora' }));
    localStorage.setItem('cp.profile.v1', JSON.stringify({ onboarded: true, drive: false }));
    for (const p of await projectStore.load()) await projectStore.remove(p.id);
    resetBoot();
  });
  afterEach(() => {
    h2?.unmount();
    localStorage.clear();
  });
  it('Ajustes, Contabilidad and the Copilot screen load on demand and render', async () => {
    h2 = createHost(App);
    await h2.mount();
    await click(q('nav-settings'));
    expect(await until('settings-view')).not.toBeNull();
    await click(q('nav-accounting'));
    expect(await until('accounting')).not.toBeNull();
    await click(q('nav-copilot'));
    expect(await until('agent-chat')).not.toBeNull();
    expect(q('copilot-screen')).not.toBeNull();
    await click(q('nav-projects'));
    expect(q('settings-view')).toBeNull();
  });
});
