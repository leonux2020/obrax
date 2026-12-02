// @vitest-environment happy-dom
// Lote 18B: online / AI prices and manual prices stay in sync AND visible.
//   1. "Actualizar precios" (repriceProject + usePriceStatus) in the project, manual prices untouched, locked quotes untouched.
//   2. "Usar precio de referencia" in the price pad: override + capsule entry + book.user (memory AND storage) are all cleared (no ghost price).
//   3. The machinery shows the same origin tag as the materials; sealProject never disguises a manual price as 'ref'.
import fs from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../src/lib/i18n.jsx';
import ProjectWorkspace from '../src/components/ProjectWorkspace.jsx';
import ToastHost from '../src/components/workspace/ToastHost.jsx';
import { newProject } from '../src/lib/projects.js';
import { computeAll } from '../src/lib/engine.js';
import { freezeQuote, freezeSignature } from '../src/lib/signature.js';
import { CATALOG } from '../src/lib/catalog.js';
import { getRegion } from '../src/lib/regions.js';
import { normalizeBook } from '../src/lib/priceBook.js';
import { applyNearby, normalizeSupplierEntry } from '../src/lib/suppliers.js';
import { currentBook, publish, publishSuppliers, resetRegistry } from '../src/lib/priceRegistry.js';
import { clearUserPrice, flushUserPrices, resetSupplierCache, saveUserPrice, setPriceFeedEnabled } from '../src/lib/priceFeed.js';
import { createPriceStore, memoryPriceBackend } from '../src/lib/priceStore.js';
import { priceStore } from '../src/lib/priceStore.js';
import { supplierStore } from '../src/lib/supplierStore.js';
import { releaseCapsuleItem, withCapsuleRent } from '../src/lib/capsule.js';
import { machineryRate } from '../src/lib/machinery.js';
import { marketBucket } from '../src/lib/pricing.js';
import { repriceProject, repricedCount, sealProject, sealSource } from '../src/lib/projectTotals.js';
import { priceOrigin, priceStatusLine, projectManualPrice, withPriceOverride, withReferencePrice } from '../src/lib/workspaceModel.js';
import { resetToasts } from '../src/lib/notify.js';
import { DICT } from '../src/lib/dict.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const read = (f) => fs.readFileSync(f, 'utf8');
const NOW = new Date(2026, 9, 22, 9, 0, 0).getTime();
const SANTIAGO = { lat: -33.4489, lng: -70.6693 };
const MAIPU = { lat: -33.511, lng: -70.758 };
const region = getRegion('CL');
const ref = (id) => CATALOG[id].usd * region.fx * region.priceFactor;
const aiBook = (k = 1.3) => normalizeBook({ region: 'CL', at: NOW, materials: Object.fromEntries(Object.keys(CATALOG).map((id) => [id, ref(id) * k])), rent: { mixer: 30 * region.fx * region.priceFactor * k } }, 'CL');
const mk = (extra = {}) => {
  const p = newProject({ regionCode: 'CL', name: 'Casa Pérez', client: 'Ana', location: { ...SANTIAGO, label: '' }, now: NOW });
  p.draft.partidas[0].dims = { ...p.draft.partidas[0].dims, length: 6, width: 4 };
  return { ...p, ...extra };
};
const live = (project) => {
  const book = applyNearby(currentBook('CL'), 'CL', [], project.location);
  return computeAll(project.draft, NOW, { book, chains: false });
};

beforeEach(() => {
  resetRegistry();
  resetSupplierCache();
  resetToasts();
});

// ---- 1. repriceProject --------------------------------------------------------------------------------------------------------------------------------------
describe('repriceProject: refreshes the referential prices, keeps the manual ones, respects the lock', () => {
  it('a book that arrived AFTER the quote was sealed is taken by "Actualizar precios"; a second tap finds everything up to date', () => {
    const p0 = sealProject(mk(), { now: NOW });
    const key = p0.draft.chainId;
    const before = p0.draft.capsule.prices[key].cement_bag.p;
    publish('CL', { book: aiBook(), state: 'fresh' });
    const p1 = repriceProject(p0, { now: NOW });
    expect(p1.draft.capsule.prices[key].cement_bag.p).not.toBe(before);
    expect(p1.draft.capsule.prices[key].cement_bag.s).toBe('ai');
    expect(repricedCount(p0, p1)).toBeGreaterThan(0);
    const p2 = repriceProject(p1, { now: NOW });
    expect(repricedCount(p1, p2)).toBe(0);
  });

  it('manual prices survive: draft.overrides is untouched and a rental typed in the project (u: true) keeps its rate', () => {
    let p0 = sealProject(mk(), { now: NOW });
    p0 = { ...p0, draft: withCapsuleRent({ ...p0.draft, overrides: { cement_bag: 777 } }, 'mixer', 99999, NOW) };
    publish('CL', { book: aiBook(), state: 'fresh' });
    const p1 = repriceProject(p0, { now: NOW });
    expect(p1.draft.overrides).toEqual({ cement_bag: 777 });
    expect(p1.draft.capsule.rents.mixer).toMatchObject({ p: 99999, u: true });
    expect(live(p1).prices.cement_bag).toMatchObject({ price: 777, source: 'manual' });
    expect(repricedCount(p0, p1)).toBeGreaterThan(0); // the rest DID move
  });

  it('a frozen or signed quote does not move (the SAME project comes back)', () => {
    const p0 = sealProject(mk(), { now: NOW });
    publish('CL', { book: aiBook(), state: 'fresh' });
    const frozen = { ...p0, draft: { ...p0.draft, frozen: { at: NOW, book: null } } };
    const signed = { ...p0, draft: { ...p0.draft, signature: { name: 'Ana', at: NOW } } };
    expect(repriceProject(frozen, { now: NOW })).toBe(frozen);
    expect(repriceProject(signed, { now: NOW })).toBe(signed);
  });
});

// ---- 2. the reset to the reference price ------------------------------------------------------------------------------------------------------------------
describe('"Usar precio de referencia": no ghost price in the project, the capsule or the book', () => {
  it('material: override + capsule entry + book.user (memory AND storage) go; the price falls to the next level', async () => {
    const store = createPriceStore(memoryPriceBackend());
    publish('CL', { book: aiBook(), state: 'fresh' });
    // the user typed 9999: the project takes it, the user's book keeps it and the capsule sealed it
    await saveUserPrice('CL', 'materials', 'cement_bag', 9999, { store, debounceMs: 0 });
    let p = { ...mk(), draft: withPriceOverride(mk().draft, 'cement_bag', 9999) };
    p = sealProject(p, { now: NOW });
    expect(p.draft.capsule.prices[p.draft.chainId].cement_bag).toMatchObject({ p: 9999, s: 'saved' });
    expect(currentBook('CL').user.materials.cement_bag).toBe(9999);
    expect(projectManualPrice(p.draft, 'materials', 'cement_bag')).toBe(true);

    p = { ...p, draft: withReferencePrice(p.draft, 'materials', 'cement_bag') };
    await clearUserPrice('CL', 'materials', 'cement_bag', { store, debounceMs: 0 });

    expect(p.draft.overrides.cement_bag).toBeUndefined();
    expect(p.draft.capsule?.prices?.[p.draft.chainId]?.cement_bag).toBeUndefined(); // the frozen 9999 would be the ghost
    expect(currentBook('CL').user?.materials?.cement_bag).toBeUndefined();
    expect((await store.load('CL')).user?.materials?.cement_bag).toBeUndefined(); // the IndexedDB copy too
    expect(currentBook('CL').materials.cement_bag).toBeGreaterThan(0); // the AI layer is NOT touched
    const used = live(p).prices.cement_bag;
    expect(used.source).toBe('ai');
    expect(used.price).not.toBe(9999);
    expect(projectManualPrice(p.draft, 'materials', 'cement_bag')).toBe(false);
  });

  it('with a supplier within 50 km the reset falls to HIS price (the hierarchy: supplier > AI > base), never back to the typed one', async () => {
    const store = createPriceStore(memoryPriceBackend());
    publish('CL', { book: aiBook(), state: 'fresh' });
    publishSuppliers('CL', [normalizeSupplierEntry({ region: 'CL', kind: 'materials', itemId: 'cement_bag', price: 7777, supplierName: 'Ferretería Don Pepe', ...MAIPU, at: 1000 })]);
    await saveUserPrice('CL', 'materials', 'cement_bag', 9999, { store, debounceMs: 0 });
    let p = { ...mk(), draft: withPriceOverride(mk().draft, 'cement_bag', 9999) };
    p = { ...p, draft: withReferencePrice(p.draft, 'materials', 'cement_bag') };
    await clearUserPrice('CL', 'materials', 'cement_bag', { store, debounceMs: 0 });
    const book = applyNearby(currentBook('CL'), 'CL', [normalizeSupplierEntry({ region: 'CL', kind: 'materials', itemId: 'cement_bag', price: 7777, supplierName: 'Ferretería Don Pepe', ...MAIPU, at: 1000 })], p.location);
    expect(computeAll(p.draft, NOW, { book, chains: false }).prices.cement_bag).toMatchObject({ price: 7777, source: 'saved' });
  });

  it('machinery: the typed rental (capsule u + book.user) goes and machineryRate falls back to the AI / base rate', async () => {
    const store = createPriceStore(memoryPriceBackend());
    publish('CL', { book: aiBook(), state: 'fresh' });
    await saveUserPrice('CL', 'rent', 'mixer', 88888, { store, debounceMs: 0 });
    let p = sealProject(mk(), { now: NOW });
    p = { ...p, draft: withCapsuleRent(p.draft, 'mixer', 88888, NOW) };
    expect(projectManualPrice(p.draft, 'rent', 'mixer')).toBe(true);
    expect(machineryRate('mixer', 'CL', marketBucket(NOW), currentBook('CL'), p.draft.capsule.rents)).toBe(88888);

    p = { ...p, draft: withReferencePrice(p.draft, 'rent', 'mixer') };
    await clearUserPrice('CL', 'rent', 'mixer', { store, debounceMs: 0 });

    expect(p.draft.capsule.rents.mixer).toBeUndefined();
    expect(currentBook('CL').user?.rent?.mixer).toBeUndefined();
    expect((await store.load('CL')).user?.rent?.mixer).toBeUndefined();
    const rate = machineryRate('mixer', 'CL', marketBucket(NOW), currentBook('CL'), p.draft.capsule.rents);
    expect(rate).not.toBe(88888);
    expect(rate).toBe(machineryRate('mixer', 'CL', marketBucket(NOW), { ...currentBook('CL'), user: undefined }, null)); // exactly the AI-level rate
    expect(projectManualPrice(p.draft, 'rent', 'mixer')).toBe(false);
  });

  it('a locked quote refuses the reset (the SAME draft); releaseCapsuleItem ignores unknown ids and keeps the neighbours', () => {
    const p = sealProject(mk(), { now: NOW });
    const frozen = { ...p.draft, frozen: { at: NOW, book: null } };
    expect(withReferencePrice(frozen, 'materials', 'cement_bag')).toBe(frozen);
    expect(releaseCapsuleItem(frozen, 'rent', 'mixer')).toBe(frozen);
    const key = p.draft.chainId;
    const d = releaseCapsuleItem(p.draft, 'materials', 'cement_bag');
    expect(d.capsule.prices[key].cement_bag).toBeUndefined();
    expect(Object.keys(d.capsule.prices[key]).length).toBe(Object.keys(p.draft.capsule.prices[key]).length - 1);
    expect(d.capsule.tax).toEqual(p.draft.capsule.tax);
    expect(releaseCapsuleItem(p.draft, 'materials', 'nope')).toEqual(p.draft);
    expect(releaseCapsuleItem({ ...p.draft, capsule: null }, 'rent', 'mixer').capsule).toBeNull();
  });

  it('clearUserPrice never asks for the supplier directory to forget anything (no `near`, no `supplier`)', () => {
    const src = read('src/lib/priceFeed.js');
    expect(src).toMatch(/export (async )?function clearUserPrice\(regionCode, kind, id, opts = \{\}\) \{\s*return saveUserPrice\(regionCode, kind, id, null, \{ \.\.\.opts, supplier: null, near: null \}\);/);
  });
});

// ---- 3. origin of the price, honest sealing ---------------------------------------------------------------------------------------------------------------
describe('sealProject keeps the real origin of a manual price', () => {
  it('sealSource: a manual entry is sealed as the user\'s own (saved), never as the market reference', () => {
    expect(sealSource('manual')).toBe('saved');
    expect(sealSource('saved')).toBe('saved');
    expect(sealSource('ai')).toBe('ai');
    expect(sealSource('ref')).toBe('ref');
    expect(priceOrigin(sealSource('manual'))).toBe('user');
    expect(read('src/lib/projectTotals.js')).not.toMatch(/=== 'manual' \? 'ref'/);
  });
  it('a price the user saved in his book is sealed as "saved" (origin "Tu precio"), not as "ref"', async () => {
    await saveUserPrice('CL', 'materials', 'cement_bag', 5555, { store: createPriceStore(memoryPriceBackend()), debounceMs: 0 });
    const p = sealProject(mk(), { now: NOW });
    const e = p.draft.capsule.prices[p.draft.chainId].cement_bag;
    expect(e).toMatchObject({ p: 5555, s: 'saved' });
    expect(priceOrigin(e.s)).toBe('user');
  });
});

// ---- 4. the screen ---------------------------------------------------------------------------------------------------------------------------------------------
let host;
let root;
let spy;
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const flush = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const click = async (el) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
};
const keys = async (s) => {
  for (const k of s) await click(q(`pad-${k}`));
};
function Harness({ initial }) {
  const [project, set] = useState(initial);
  const setProject = (u) => set((p) => (typeof u === 'function' ? u(p) : u));
  const setDraft = (u) => set((p) => ({ ...p, draft: typeof u === 'function' ? u(p.draft) : u }));
  spy.project = project;
  return React.createElement(
    I18nProvider,
    { lang: 'es', regionCode: project.draft.regionCode },
    React.createElement(ProjectWorkspace, { project, setProject, setDraft, photos: [null, null, null, null], setPhotos: () => {}, company: project.company, receipts: null, enqueueReceipt: async () => {}, onBack: () => {}, onEdit: () => {}, onPro: () => {} }),
    React.createElement(ToastHost)
  );
}
const mount = async (initial) => {
  spy = {};
  await act(async () => {
    root.render(React.createElement(Harness, { initial }));
  });
  await flush();
};

describe('ProjectWorkspace: price status + "Actualizar precios"', () => {
  beforeEach(async () => {
    localStorage.clear();
    await supplierStore.clear();
    await priceStore.clear?.();
    setPriceFeedEnabled(false);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await flushUserPrices();
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('shows the REAL state of the price feed (usePriceStatus) in one quiet line, with the existing prices.live.* texts', async () => {
    publish('CL', { book: aiBook(), state: 'fresh', at: NOW });
    await mount(mk());
    const line = q('price-status');
    expect(line.dataset.state).toBe('fresh');
    expect(line.textContent).toMatch(/^Precios de mercado \(estimación IA\): /);
    expect(line.className).not.toMatch(/\bborder\b|text-white|font-bold|tracking-wide|text-\[1[01]px\]/);
    await act(async () => publish('CL', { state: 'sim', at: 0, reason: 'no_key' }));
    expect(q('price-status').dataset.state).toBe('sim');
    expect(q('price-status').textContent).toBe(DICT.es['prices.live.noKey']);
  });

  it('the button (44 px) retakes the referential prices, persists them, keeps overrides + typed rentals and says how many moved', async () => {
    let p = sealProject(mk(), { now: Date.now() });
    p = { ...p, draft: withCapsuleRent({ ...p.draft, overrides: { cement_bag: 777 } }, 'mixer', 99999, Date.now()) };
    await mount(p);
    const btn = q('reprice-btn');
    expect(btn.className).toContain('min-h-[44px]');
    expect(btn.textContent).toBe('Actualizar precios');
    const before = spy.project.draft.capsule.prices[p.draft.chainId].sand.p;
    await act(async () => publish('CL', { book: aiBook(), state: 'fresh', at: Date.now() }));
    await click(q('reprice-btn'));
    expect(spy.project.draft.capsule.prices[p.draft.chainId].sand.p).not.toBe(before);
    expect(spy.project.draft.overrides).toEqual({ cement_bag: 777 });
    expect(spy.project.draft.capsule.rents.mixer).toMatchObject({ p: 99999, u: true });
    expect(q('toast').textContent).toMatch(/^\d+ precios actualizados$/);
    resetToasts();
    await click(q('reprice-btn'));
    expect(q('toast').textContent).toBe('Los precios ya están al día');
  });

  it('a locked (frozen / signed) or closed quote has no button, and the status line still tells the truth', async () => {
    const base = sealProject(mk(), { now: Date.now() });
    publish('CL', { book: aiBook(), state: 'fresh', at: NOW });
    await mount({ ...base, draft: freezeQuote(base.draft, { pricedAt: NOW, total: 0, now: NOW }) });
    expect(q('reprice-btn')).toBeNull();
    expect(q('price-status')).not.toBeNull();
    await act(async () => root.render(React.createElement('div')));
    await mount({ ...base, draft: freezeSignature(base.draft, { ...base.draft, signature: { name: 'Ana', total: 0, at: NOW } }, {}) });
    expect(q('reprice-btn')).toBeNull();
    await act(async () => root.render(React.createElement('div')));
    await mount({ ...base, closedAt: NOW });
    expect(q('reprice-btn')).toBeNull();
  });

  it('the pad offers "Usar precio de referencia" ONLY while a manual price is active; one tap clears project + book + storage and closes the pad', async () => {
    publish('CL', { book: aiBook(), state: 'fresh', at: NOW });
    await mount(mk());
    await click(q('partida-summary-0'));
    await click(q('price-cement_bag'));
    expect(q('pad-use-reference')).toBeNull(); // nothing manual yet
    await keys('6200');
    expect(spy.project.draft.overrides.cement_bag).toBe(6200);
    expect(currentBook('CL').user.materials.cement_bag).toBe(6200);
    const btn = q('pad-use-reference');
    expect(btn.textContent).toBe('Usar precio de referencia');
    expect(btn.className).toContain('min-h-[44px]');
    expect(btn.className).not.toMatch(/\bborder\b|text-white|font-bold|tracking-wide/);
    await click(btn);
    expect(q('price-numpad')).toBeNull();
    expect(spy.project.draft.overrides.cement_bag).toBeUndefined();
    expect(currentBook('CL').user?.materials?.cement_bag).toBeUndefined();
    await flushUserPrices();
    expect((await priceStore.load('CL')).user?.materials?.cement_bag).toBeUndefined();
    expect(q('price-cement_bag').dataset.origin).toBe('ai'); // back to the market
    expect(q('toast').textContent).toBe(DICT.es['ws.pad.refDone']);
  });

  it('machinery: the rate row carries the same origin tag as the materials ("Base" / "Tu precio"), and its pad can go back to the reference', async () => {
    await mount(mk());
    await click(q('partida-summary-0'));
    const tag = () => q('partida-machine-origin-0-mixer');
    expect(tag().textContent).toBe('Base');
    expect(tag().dataset.origin).toBe('base');
    await click(q('partida-machine-rate-0-mixer'));
    expect(q('pad-use-reference')).toBeNull();
    await keys('9999');
    expect(spy.project.draft.capsule.rents.mixer).toMatchObject({ p: 9999, u: true });
    await click(q('pad-done'));
    expect(tag().textContent).toBe('Tu precio');
    expect(tag().dataset.origin).toBe('user');
    await click(q('partida-machine-rate-0-mixer'));
    await click(q('pad-use-reference'));
    expect(spy.project.draft.capsule?.rents?.mixer).toBeUndefined();
    expect(currentBook('CL')?.user?.rent?.mixer).toBeUndefined();
    expect(tag().dataset.origin).toBe('base');
  });
});

describe('model + sources', () => {
  it('priceStatusLine maps the feed state to the existing prices.live.* keys (idle says nothing; no key says so)', () => {
    expect(priceStatusLine({ state: 'idle', at: 0, reason: '' })).toBeNull();
    expect(priceStatusLine({ state: 'loading', at: 0, reason: '' })).toEqual({ key: 'prices.live.updating', at: 0 });
    expect(priceStatusLine({ state: 'fresh', at: 5, reason: '' })).toEqual({ key: 'prices.live.fresh', at: 5 });
    expect(priceStatusLine({ state: 'cached', at: 5, reason: 'offline' })).toEqual({ key: 'prices.live.cached', at: 5 });
    expect(priceStatusLine({ state: 'sim', at: 0, reason: '' })).toEqual({ key: 'prices.live.sim', at: 0 });
    expect(priceStatusLine({ state: 'sim', at: 0, reason: 'no_key' })).toEqual({ key: 'prices.live.noKey', at: 0 });
    expect(priceStatusLine(null)).toBeNull();
  });
  it('the new texts exist in the 6 languages and differ from Spanish where the language does', () => {
    for (const key of ['ws.reprice.btn', 'ws.reprice.done', 'ws.reprice.same', 'ws.pad.useRef', 'ws.pad.refDone']) {
      for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de']) expect(typeof DICT[lang][key], `${lang} ${key}`).toBe('string');
      for (const lang of ['en', 'pt', 'fr', 'it', 'de']) expect(DICT[lang][key], `${lang} ${key}`).not.toBe(DICT.es[key]);
    }
    expect(DICT.es['ws.reprice.btn']).toBe('Actualizar precios');
    expect(DICT.es['ws.pad.useRef']).toBe('Usar precio de referencia');
    for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de']) expect(DICT[lang]['ws.reprice.done'], lang).toContain('{n}');
  });
  it('wiring: the workspace uses usePriceStatus + repriceProject; PartidaMachinery shares the origin mapping; no window.confirm; the pad literals stay', () => {
    const ws = read('src/components/ProjectWorkspace.jsx');
    expect(ws).toMatch(/usePriceStatus\(regionCode\)/);
    expect(ws).toMatch(/repriceProject\(/);
    expect(ws).not.toMatch(/window\.confirm/);
    const mach = read('src/components/workspace/PartidaMachinery.jsx');
    expect(mach).toMatch(/priceOrigin\(m\.source\)/);
    expect(mach).toMatch(/originColor\(/);
    expect(read('src/components/workspace/PartidaList.jsx')).toMatch(/originColor\(r\.origin\)/);
    expect(mach).toMatch(/taxPct=\{padTaxPct\(\{ draft \}\)\}/);
    const pad = read('src/components/workspace/SupplierPad.jsx');
    expect(pad).toContain("t('ws.pad.stripTax', { pct: String(rate) })");
    expect(pad).toContain("note={rate > 0 ? t('ws.pad.net') : ''}");
  });
});
