// @vitest-environment happy-dom
// Lote 14A, Cimiento Geo-First: (1) `clientPhone` optional in draft.project and the Copilot calls the client in one tap, (2) ONE place label for every
// screen / report, (3) the silent healing saves the point of a job ONCE (never over a newer edit).
import { describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { newProject, normalizeProject, projectPlaceLabel } from '../src/lib/projects.js';
import { collectDirectoryContacts, findContactForCall } from '../src/lib/copilotContacts.js';
import { HealLocationContext, applyHealedLocation, useGeoHealing } from '../src/lib/useGeoHealing.js';
import { tryLocalCopilotAnswer } from '../src/lib/copilot.js';
import { buildRenditionSheets } from '../src/lib/rendition.js';
import { makeI18n } from '../src/lib/i18n.jsx';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const read = (rel) => readFileSync(rel, 'utf8'); // vitest runs from the repo root

const withPhone = (p, clientPhone) => ({ ...p, draft: { ...p.draft, project: { ...p.draft.project, clientPhone } } });
const job = (over = {}, phone) => {
  const p = newProject({ regionCode: 'CL', name: 'Casa Silva', client: 'Ana Silva', ...over });
  return phone === undefined ? p : withPhone(p, phone);
};

describe('clientPhone in draft.project', () => {
  it('survives normalizeProject, trimmed', () => {
    const n = normalizeProject(job({}, '  +56 9 8765 4321  '));
    expect(n.draft.project.clientPhone).toBe('+56 9 8765 4321');
    expect(n.draft.project.client).toBe('Ana Silva');
  });
  it('reads as "" in a new job and in an old record without the field: the key is only there when there is a phone (old shapes compare equal)', () => {
    const phone = (p) => p.draft.project.clientPhone ?? '';
    expect(phone(normalizeProject(job()))).toBe('');
    expect(normalizeProject(job()).draft.project).toEqual({ name: 'Casa Silva', client: 'Ana Silva' });
    const same = job();
    expect(normalizeProject(same)).toEqual(same); // normalising a job without phone changes nothing (no sync loop in the merges)
    for (const empty of ['', '   ', null, undefined, 'abc', '<script>']) {
      expect(Object.hasOwn(normalizeProject(withPhone(job(), empty)).draft.project, 'clientPhone'), String(empty)).toBe(false);
    }
    expect(normalizeProject(withPhone(job(), 12345678)).draft.project.clientPhone).toBe('12345678');
    const once = normalizeProject(withPhone(job(), '+56 9 8765 4321'));
    expect(normalizeProject(once)).toEqual(once); // idempotent
  });
  it('keeps only the characters of a phone and a sane length (no markup)', () => {
    const v = normalizeProject(withPhone(job(), '<b>+56</b> 9 1234 5678 ' + '9'.repeat(80))).draft.project.clientPhone;
    expect(v.length).toBeLessThanOrEqual(32);
    expect(v).toMatch(/^[0-9+\-() ]*$/);
    expect(v).not.toMatch(/[<>a-z]/i);
  });
});

describe('"llama al cliente de Casa Silva" (findContactForCall)', () => {
  const norte = job({ name: 'Edificio Norte', client: 'Pedro Norte' });
  const call = (projects, q = 'cliente de Casa Silva') => findContactForCall(q, collectDirectoryContacts(projects, { workers: [] }), {});

  it('with a valid clientPhone: ok, a safe tel: href, also by the name of the client', () => {
    const projects = [job({}, '+56 9 8765 4321'), norte];
    const r = call(projects);
    expect(r.status).toBe('ok');
    expect(r.contact).toMatchObject({ kind: 'client', name: 'Ana Silva', href: 'tel:+56987654321', phone: '+56 9 8765 4321', projectName: 'Casa Silva' });
    const byName = call(projects, 'Ana Silva');
    expect(byName.status).toBe('ok');
    expect(byName.contact.href).toBe('tel:+56987654321');
  });
  it('without clientPhone (or an empty / short one) it is still "no_phone" and nothing is invented', () => {
    for (const phone of [undefined, '', '   ', '12-34']) {
      const r = call([job({}, phone), norte]);
      expect(r.status, String(phone)).toBe('no_phone');
      expect(r.contact.name).toBe('Ana Silva');
      expect(r.contact.href).toBeNull();
    }
  });
  it('an unsafe value never becomes a link (javascript:, markup)', () => {
    for (const evil of ['javascript:alert(1)', '<script>alert(1)</script>', 'tel:+56987654321', 'data:text/html,123456', '+56 9 8765 4321;rm']) {
      const r = call([job({}, evil), norte]);
      const href = r.contact?.href ?? null;
      expect(href === null || /^tel:\+?[0-9]{6,15}$/.test(href), evil).toBe(true);
      expect(href ?? '').not.toMatch(/javascript|<|script|;/i);
    }
    expect(call([job({}, 'javascript:alert(1)'), norte]).status).toBe('no_phone');
  });
  it('the Copilot answers locally: a card with the client\'s number; without a number, one clear sentence and no card', () => {
    const ask = (projects) => tryLocalCopilotAnswer('llama al cliente de Casa Silva', { project: projects[0], projects, workers: [], lang: 'es', now: Date.UTC(2026, 5, 1) });
    const ok = ask([normalizeProject(job({}, '+56 9 8765 4321'))]);
    expect(ok).toMatchObject({ handled: true, source: 'local', callTarget: { name: 'Ana Silva', href: 'tel:+56987654321' } });
    const none = ask([normalizeProject(job())]);
    expect(none).toMatchObject({ handled: true, text: 'No tengo un teléfono registrado para Ana Silva.' });
    expect(none.callTarget).toBeUndefined();
  });
  it('the phone of a client is not in the context sent to Gemini', () => {
    expect(read('src/lib/copilotContext.js')).not.toMatch(/clientPhone|\.phone\b/);
  });
});

describe('projectPlaceLabel: the one place of a job', () => {
  it('the name of the saved point first, then the city typed by hand, else ""', () => {
    expect(projectPlaceLabel({ location: { lat: -33.4, lng: -70.6, label: ' Providencia ' }, cityOrRegion: 'Santiago' })).toBe('Providencia');
    expect(projectPlaceLabel({ location: null, cityOrRegion: '  Valparaíso ' })).toBe('Valparaíso');
    expect(projectPlaceLabel({ location: { lat: -33.4, lng: -70.6, label: '' }, cityOrRegion: 'Maipú' })).toBe('Maipú');
  });
  it('"" with nothing to show (coordinates are data, never a label) and never throws', () => {
    expect(projectPlaceLabel({ location: { lat: -33.4, lng: -70.6, label: '' }, cityOrRegion: '' })).toBe('');
    for (const v of [null, undefined, {}, { cityOrRegion: 12 }, { location: { label: 5 } }, 'x']) expect(projectPlaceLabel(v)).toBe('');
  });
  it('the Excel / PDF report shows the city of a job without a point', () => {
    const p = normalizeProject(job({ cityOrRegion: 'Concepción' }));
    expect(p.location).toBeNull();
    const i18n = makeI18n('es', 'CL');
    const sheets = buildRenditionSheets([p], new Map([[p.id, 1000]]), { t: i18n.t, locale: 'es', currency: 'CLP' });
    const cells = JSON.stringify(sheets);
    expect(cells).toContain('Concepción');
  });
  it('the header, the card, the report and the post-mortem all read it', () => {
    for (const f of ['src/components/workspace/HeaderZone.jsx', 'src/components/ProjectCard.jsx', 'src/components/PostMortem.jsx', 'src/lib/rendition.js']) {
      expect(read(f), f).toContain('projectPlaceLabel');
    }
    expect(read('src/components/workspace/HeaderZone.jsx')).not.toContain('project.location?.label');
    expect(read('src/components/ProjectCard.jsx')).not.toContain('project.location?.label');
    expect(read('src/components/PostMortem.jsx')).not.toContain('locationLabel');
  });
  it('adds no import cycle: projects.js does not import the healing hook', () => {
    expect(read('src/lib/projects.js')).not.toContain('useGeoHealing');
    expect(read('src/lib/useGeoHealing.js')).not.toMatch(/from '\.\/(projects|copilot\w*)\.js'/);
  });
});

describe('applyHealedLocation: what the app is willing to save', () => {
  const handmade = (city = 'Maipú') => normalizeProject(job({ cityOrRegion: city }));
  const found = { lat: -33.51, lng: -70.76, label: 'Maipú' };

  it('saves a clean point (label = the city looked up) on a job that has a city and no point', () => {
    const next = applyHealedLocation(handmade(), found);
    expect(next.location).toEqual({ lat: -33.51, lng: -70.76, label: 'Maipú' });
  });
  it('does not touch the job when it already has a point, the city changed meanwhile, there is no city or the point is junk', () => {
    const p = handmade();
    expect(applyHealedLocation({ ...p, location: { lat: 1, lng: 2, label: 'X' } }, found).location.label).toBe('X');
    const edited = { ...p, cityOrRegion: 'Quilicura' };
    expect(applyHealedLocation(edited, found)).toBe(edited);
    const noCity = { ...p, cityOrRegion: '  ' };
    expect(applyHealedLocation(noCity, found)).toBe(noCity);
    expect(applyHealedLocation(p, { lat: 'x', lng: null, label: 'Maipú' })).toBe(p);
    expect(applyHealedLocation(p, { lat: 0, lng: 0, label: 'Maipú' })).toBe(p);
    expect(applyHealedLocation(null, found)).toBeNull();
  });
  it('a city that only differs in case / spaces is still the same city', () => {
    expect(applyHealedLocation(handmade('  maipú '), found).location.lat).toBe(-33.51);
  });
});

describe('useGeoHealing: onHealLocation once per job', () => {
  const places = [{ lat: -33.51, lng: -70.76, countryCode: 'CL' }];
  const flush = (ms = 0) => act(async () => new Promise((r) => setTimeout(r, ms)));

  function mount(props, wrap) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let last = null;
    const Probe = (p) => {
      last = useGeoHealing(p);
      return null;
    };
    const el = (p) => {
      const probe = React.createElement(Probe, p);
      return wrap ? React.createElement(HealLocationContext.Provider, { value: wrap }, probe) : probe;
    };
    act(() => root.render(el(props)));
    return { rerender: (p) => act(() => root.render(el(p))), out: () => last, unmount: () => act(() => root.unmount()) };
  }

  it('calls back ONCE with the clean point, and re-renders or a second look do not repeat it', async () => {
    const p = normalizeProject(job({ cityOrRegion: 'Maipú' }));
    const geocode = vi.fn(async () => places);
    const onHealLocation = vi.fn();
    const base = { enabled: true, geocode, project: p, directory: [], query: '', lang: 'es', pauseMs: 0, onHealLocation };
    const m = mount(base);
    await flush(5);
    expect(onHealLocation).toHaveBeenCalledTimes(1);
    expect(onHealLocation).toHaveBeenCalledWith(p.id, { lat: -33.51, lng: -70.76, label: 'Maipú' });
    expect(m.out().project.location).toMatchObject({ lat: -33.51, lng: -70.76 });
    m.rerender({ ...base, project: { ...p } });
    m.rerender({ ...base, query: 'a', project: { ...p, updatedAt: p.updatedAt + 1 } });
    await flush(5);
    expect(onHealLocation).toHaveBeenCalledTimes(1);
    expect(geocode).toHaveBeenCalledTimes(1);
    m.unmount();
  });
  it('does not call back when nothing was found (offline / no answer) nor for a job that has its point', async () => {
    const onHealLocation = vi.fn();
    const p = normalizeProject(job({ cityOrRegion: 'Maipú' }));
    const none = mount({ enabled: true, geocode: async () => [], project: p, directory: [], query: '', pauseMs: 0, onHealLocation });
    await flush(5);
    expect(onHealLocation).not.toHaveBeenCalled();
    none.unmount();
    const placed = normalizeProject(job({ cityOrRegion: 'Maipú', location: { lat: -33.5, lng: -70.7, label: 'Maipú' } }));
    const geocode = vi.fn(async () => places);
    const ok = mount({ enabled: true, geocode, project: placed, directory: [], query: '', pauseMs: 0, onHealLocation });
    await flush(5);
    expect(onHealLocation).not.toHaveBeenCalled();
    expect(geocode).not.toHaveBeenCalled();
    ok.unmount();
  });
  it('without the callback (as before) it still heals in memory and never throws; the callback may also come from the context; a failing callback is harmless', async () => {
    const p = normalizeProject(job({ cityOrRegion: 'Maipú' }));
    const plain = mount({ enabled: true, geocode: async () => places, project: p, directory: [], query: '', pauseMs: 0 });
    await flush(5);
    expect(plain.out().project.location).toMatchObject({ lat: -33.51 });
    plain.unmount();
    const viaContext = vi.fn(() => {
      throw new Error('storage full');
    });
    const ctx = mount({ enabled: true, geocode: async () => places, project: p, directory: [], query: '', pauseMs: 0 }, viaContext);
    await flush(5);
    expect(viaContext).toHaveBeenCalledTimes(1);
    expect(ctx.out().project.location).toMatchObject({ lat: -33.51 });
    ctx.unmount();
  });
  it('does not burn its one call when the city was edited while the lookup ran', async () => {
    const p = normalizeProject(job({ cityOrRegion: 'Maipú' }));
    const onHealLocation = vi.fn();
    let release;
    const geocode = vi.fn(() => new Promise((r) => (release = () => r(places))));
    const base = { enabled: true, geocode, project: p, directory: [], query: '', pauseMs: 0, onHealLocation };
    const m = mount(base);
    await flush(1);
    m.rerender({ ...base, project: { ...p, cityOrRegion: 'Quilicura' } }); // the user changed the city meanwhile
    await act(async () => release());
    await flush(5);
    expect(onHealLocation).not.toHaveBeenCalled();
    m.unmount();
  });
  it('App.jsx wires it: the context provider and the guarded save', () => {
    const app = read('src/App.jsx');
    expect(app).toContain('<HealLocationContext.Provider value={healLocation}>');
    expect(app).toContain('applyHealedLocation(p, location)');
  });
  it('App.jsx keeps clientPhone when the name / client are edited', () => {
    const app = read('src/App.jsx');
    expect(app).toContain('withClientPhone({ ...project.draft.project, name:');
    expect(app).toContain('withClientPhone({ ...draft.project, name:');
  });
});
