// @vitest-environment happy-dom
// Micro-lote de precisión del Copiloto: (1) the weather answers say REAL temperatures (7 saved days, up to 16 online) and remember the last job named in the chat;
// (2) the portfolio context carries the place of each active job; (3) everyday ways to register the client / its phone, and a block of Gemini without projectId inherits the open job;
// (4) hands-free "confirmo" / "cancela" in the chat, 0 network, 0 Gemini.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import AgentChat from '../src/components/AgentChat.jsx';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { CONSTRUCTION_GUARDRAIL, createGeminiCopilot, detectCopilotIntent, tryLocalCopilotAnswer } from '../src/lib/copilot.js';
import { applyCopilotAction, extractProposedAction, parseDirectVoiceAction, revertCopilotAction } from '../src/lib/copilotActions.js';
import { buildCopilotContext } from '../src/lib/copilotContext.js';
import { newProject } from '../src/lib/projects.js';
import { geocodePlace, weatherPlace } from '../src/lib/weather.js';
import { isGemini, geminiFetch, geminiReply, seedKey } from './helpers/gemini.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const NOW = new Date(2026, 10, 11, 12, 0, 0).getTime(); // Wednesday 2026-11-11

// ---- fixtures ------------------------------------------------------------------------------------------------------------------------------------
const DATES16 = Array.from({ length: 16 }, (_, i) => {
  const d = new Date(2026, 10, 11 + i);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
});
const BASE = { weather_code: 3, temperature_2m_max: 22, temperature_2m_min: 12, precipitation_sum: 0, precipitation_probability_max: 0, wind_speed_10m_max: 10 };
const dailyOf = (count, over = {}) => {
  const dates = DATES16.slice(0, count);
  const day = (i) => ({ ...BASE, ...(over[i] || {}) });
  return { time: dates, ...Object.fromEntries(Object.keys(BASE).map((k) => [k, dates.map((_, i) => day(i)[k])])) };
};
const json = (body, ok = true) => Promise.resolve({ ok, json: () => Promise.resolve(body) });
const memory = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};
/** A fake Open-Meteo (forecast by day index, the same for 7 and 16 days) that records every request. */
const wxApi = (over = {}) => {
  const calls = { geocode: 0, forecast: [], gemini: 0 };
  const fn = vi.fn((url) => {
    const u = String(url);
    if (isGemini(u)) {
      calls.gemini += 1;
      return json({}, false);
    }
    if (u.startsWith('https://geocoding-api.open-meteo.com/')) {
      calls.geocode += 1;
      return json({ results: [{ latitude: -36.9, longitude: -73.0 }] });
    }
    const days = Number(new URL(u).searchParams.get('forecast_days'));
    calls.forecast.push(days);
    return json({ current: { temperature_2m: 18, weather_code: 0, wind_speed_10m: 10, is_day: 1 }, daily: dailyOf(days, over) });
  });
  fn.calls = calls;
  return fn;
};
// today 9 / 21; the week: lowest 7 (day 5), highest 28 (day 3); days 7 to 13 reach 4 / 31
const TEMPS = { 0: { temperature_2m_min: 9, temperature_2m_max: 21 }, 3: { temperature_2m_max: 28 }, 5: { temperature_2m_min: 7 }, 9: { temperature_2m_min: 4, temperature_2m_max: 31 } };
const mk = (name, extra = {}) => ({ ...newProject({ regionCode: 'CL', name, client: 'Cliente', cityOrRegion: 'Chiguayante', startDate: '2026-11-01', endDate: '2027-01-01', now: NOW }), ...extra });
const QUINCHO = mk('Quincho');
const DANY = mk('Dany', { cityOrRegion: 'Concepción' });

// ---- 1. weather: real temperatures, 7 -> 16 days, memory of the job -------------------------------------------------------------------------------
describe('weather intent: temperature words (es / it / en)', () => {
  it('temperatures, degrees, highs and lows, heat and cold are weather questions; "next N days" alone is not', () => {
    const es = ['muéstrame las temperaturas', 'cuáles son las temperaturas durante los próximos 14 días', 'cuántos grados hace', 'cuál es la máxima de hoy', 'hace calor', 'hará frío mañana', '¿cómo está el tiempo para el proyecto Quincho?'];
    const it = ['quali sono le temperature', 'quanti gradi ci sono', 'che caldo fa', 'farà freddo domani', 'temperature dei prossimi 14 giorni'];
    const en = ['show me the temperatures', 'what are the temperatures for the next 14 days', 'how many degrees', 'how hot will it be', 'how cold is it'];
    for (const q of es) expect(detectCopilotIntent(q), q).toMatchObject({ intent: 'weather', lang: 'es' });
    for (const q of it) expect(detectCopilotIntent(q), q).toMatchObject({ intent: 'weather', lang: 'it' });
    for (const q of en) expect(detectCopilotIntent(q), q).toMatchObject({ intent: 'weather', lang: 'en' });
  });
  it('a plain "next N days" is not enough (money and materials also have a horizon); reminders keep their own intent', () => {
    for (const q of ['cuánto cemento necesito para los próximos 14 días', 'cuánto gastaré en los próximos 10 días', 'compra mínima de cemento', 'next 7 days of work']) expect(detectCopilotIntent(q)?.intent, q).not.toBe('weather');
    expect(detectCopilotIntent('qué tengo pendiente los próximos 7 días')?.intent).toBe('reminders');
  });
});

describe('real temperatures, spoken: today low / high and the range of the days asked', () => {
  let storage;
  beforeEach(() => {
    seedKey(null);
    storage = memory();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  });
  afterEach(() => {
    delete globalThis.fetch;
    delete navigator.onLine;
  });
  const agent = (api, scope = {}) => createGeminiCopilot({ fetchImpl: api, getLocalScope: () => ({ project: null, projects: [QUINCHO, DANY], weatherStorage: storage, ...scope }), now: () => NOW });
  const Q1 = 'Cómo está el tiempo para el proyecto Quincho';
  const Q2 = 'cuáles son las temperaturas durante los próximos 14 días';
  const WEEK = 'En Quincho, hoy mínima de 9 y máxima de 21 grados; en los próximos 7 días, entre 7 y 28 grados.';
  const TWO_WEEKS = 'En Quincho, hoy mínima de 9 y máxima de 21 grados; en los próximos 14 días, entre 4 y 31 grados.';

  it('portfolio view: "cómo está el tiempo para el proyecto Quincho" gives the figures, never just "tranquilo"', async () => {
    const api = wxApi(TEMPS);
    const out = await agent(api)(Q1, { lang: 'es' });
    expect(out).toBe(WEEK);
    expect(out).not.toMatch(/tranquilo/);
    expect(api.calls.forecast).toEqual([7]); // one refresh of the card
    expect(api.calls.gemini).toBe(0);
  });
  it('right after, with no name: the last job of the chat is remembered, the 16 days are asked (no Gemini) and the 14-day range is spoken', async () => {
    const api = wxApi(TEMPS);
    const ask = agent(api);
    const first = await ask(Q1, { lang: 'es' });
    const history = [{ role: 'user', text: Q1 }, { role: 'agent', text: first }];
    const out = await ask(Q2, { lang: 'es', history });
    expect(out).toBe(TWO_WEEKS);
    expect(api.calls.forecast).toEqual([7, 16]);
    expect(api.calls.gemini).toBe(0);
  });
  it('the memory is the MOST RECENT job named, and the answer of the agent counts too', async () => {
    await (async () => {
      const api = wxApi(TEMPS);
      const history = [{ role: 'user', text: 'cómo va Quincho' }, { role: 'agent', text: 'Bien.' }, { role: 'user', text: 'y el clima en Dany' }, { role: 'agent', text: 'Ok.' }];
      const out = await agent(api)(Q2, { lang: 'es', history });
      expect(out).toMatch(/^En Dany, hoy mínima de 9/);
    })();
    const viaAgentText = await agent(wxApi(TEMPS))(Q2, { lang: 'es', history: [{ role: 'agent', text: 'En Quincho, hoy mínima de 9 y máxima de 21 grados.' }] });
    expect(viaAgentText).toMatch(/^En Quincho, /);
  });
  it('with the job open, no memory is needed; a name in the question wins over the history', async () => {
    const api = wxApi(TEMPS);
    const open = await agent(api, { project: QUINCHO })('muéstrame las temperaturas', { lang: 'es', history: [{ role: 'user', text: 'clima de Dany' }] });
    expect(open).toBe(WEEK);
    const named = await agent(wxApi(TEMPS))('temperaturas del proyecto Dany', { lang: 'es', history: [{ role: 'user', text: 'clima de Quincho' }] });
    expect(named).toMatch(/^En Dany, /);
  });
  it('several jobs, nothing in the history and no name: it never guesses a job (the honest weather sentence, local, no Gemini)', async () => {
    const api = wxApi(TEMPS);
    const out = await agent(api, { weatherStorage: memory() })('muéstrame las temperaturas', { lang: 'es', history: [] });
    expect(typeof out).toBe('string');
    expect(out).not.toMatch(/Quincho|Dany/);
    expect(api.calls.gemini).toBe(0);
  });
  it('7 days from the cache cost 0 requests; 14 days online: one request of 16 days, answered from it again 3 h later (0 more)', async () => {
    const api = wxApi(TEMPS);
    const ask = agent(api, { project: QUINCHO });
    await ask('temperaturas de hoy', { lang: 'es' });
    expect(api.calls.forecast).toEqual([7]);
    await ask('temperaturas de esta semana', { lang: 'es' });
    expect(api.calls.forecast).toEqual([7]);
    expect(await ask('temperaturas de los próximos 14 días', { lang: 'es' })).toBe(TWO_WEEKS);
    expect(await ask('temperaturas de los próximos 14 días', { lang: 'es' })).toBe(TWO_WEEKS);
    expect(api.calls.forecast).toEqual([7, 16]);
  });
  it('more than 16 days says 16 (the longest forecast there is); fewer than 7 reads only those days', async () => {
    const ask = agent(wxApi(TEMPS), { project: QUINCHO });
    expect(await ask('temperaturas de los próximos 30 días', { lang: 'es' })).toMatch(/en los próximos 16 días, entre 4 y 31 grados\.$/);
    expect(await ask('temperaturas de hoy y los próximos 3 días', { lang: 'es' })).toBe('En Quincho, hoy mínima de 9 y máxima de 21 grados; en los próximos 3 días, entre 9 y 22 grados.');
  });
  it('OFFLINE with the saved week: the 7 days are given and it says the network was missing for the extra days; nothing is fetched', async () => {
    const api = wxApi(TEMPS);
    await agent(api, { project: QUINCHO })('temperaturas de hoy', { lang: 'es' }); // saves the week while online
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const down = vi.fn(() => { throw new Error('NETWORK'); });
    const out = await agent(down, { project: QUINCHO })(Q2, { lang: 'es' });
    expect(out).toBe(`${WEEK} Sin conexión no pude ver más allá de los 7 días guardados.`);
    expect(down).not.toHaveBeenCalled();
  });
  it('online but the 16-day request fails: the saved week and the same honest note, never Gemini', async () => {
    const api = wxApi(TEMPS);
    await agent(api, { project: QUINCHO })('temperaturas de hoy', { lang: 'es' });
    const broken = vi.fn((url) => (String(url).includes('forecast_days=16') ? Promise.reject(new Error('down')) : api(url)));
    const out = await agent(broken, { project: QUINCHO })(Q2, { lang: 'es' });
    expect(out).toBe(`${WEEK} Sin conexión no pude ver más allá de los 7 días guardados.`);
  });
  it('nothing saved and offline: the honest "no connection to download the forecast of that job" sentence (no invented figures)', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const out = await agent(vi.fn(), { project: QUINCHO, weatherStorage: memory() })(Q2, { lang: 'es' });
    expect(out).toBe('No pude descargar el pronóstico de Quincho: falta conexión o el servicio del clima no responde. Inténtalo de nuevo con internet.');
  });
  it('a risky forecast keeps its warning as it was; asking for the temperatures adds the figures after it', async () => {
    const hot = { ...TEMPS, 3: { temperature_2m_max: 38 } };
    const api = wxApi(hot);
    const ask = agent(api, { project: QUINCHO });
    expect(await ask('cómo viene el clima', { lang: 'es' })).toBe('Ojo con calor extremo el sábado en Quincho.');
    expect(await ask('temperaturas de esta semana', { lang: 'es' })).toBe('Ojo con calor extremo el sábado en Quincho. Hoy mínima de 9 y máxima de 21 grados; en los próximos 7 días, entre 7 y 38 grados.'); // the job is said ONCE (it used to repeat "en Quincho. En Quincho")
  });
  it('it / en speak their own sentence', async () => {
    const ask = agent(wxApi(TEMPS), { project: QUINCHO });
    expect(await ask('quali sono le temperature', { lang: 'es' })).toBe('A Quincho, oggi minima di 9 e massima di 21 gradi; nei prossimi 7 giorni, tra 7 e 28 gradi.');
    expect(await ask('what are the temperatures', { lang: 'es' })).toBe('At Quincho, today the low is 9 and the high 21 degrees; over the next 7 days, between 7 and 28 degrees.');
  });
  it('the sync shortcut (tryLocalCopilotAnswer) never fetches: with 14 days asked it answers the saved week and leaves the rest to the agent', async () => {
    const api = wxApi(TEMPS);
    await agent(api, { project: QUINCHO })('temperaturas de hoy', { lang: 'es' });
    const sync = tryLocalCopilotAnswer(Q2, { project: QUINCHO, projects: [QUINCHO], now: NOW, lang: 'es', weatherStorage: storage });
    expect(sync).toMatchObject({ handled: true, source: 'local', pending: { type: 'temps', projectId: QUINCHO.id } });
    expect(sync.text.startsWith(WEEK)).toBe(true);
  });
  it('concise: the answer is one or two sentences, no list, no table', async () => {
    const out = await agent(wxApi(TEMPS), { project: QUINCHO })(Q2, { lang: 'es' });
    expect(out.split('\n')).toHaveLength(1);
    expect(out.length).toBeLessThan(160);
  });
});

// ---- 2. portfolio context: the place of every active job -------------------------------------------------------------------------------------------
describe('buildCopilotContext: the portfolio carries the place of the active jobs', () => {
  const parse = (text) => JSON.parse(text.replace(/^<CUBRAX_DATA>\n/, '').replace(/\n<\/CUBRAX_DATA>$/, ''));
  it('each active job says its city (cityOrRegion, or the label of its saved point); a closed one and one without place add nothing', () => {
    const labelled = mk('Casa Mar', { cityOrRegion: '', location: { lat: -36.9, lng: -73, label: 'Hualpén' } });
    const closed = mk('Casa Vieja', { cityOrRegion: 'Talcahuano', closedAt: NOW });
    const nowhere = mk('Casa Nada', { cityOrRegion: '' });
    const data = parse(buildCopilotContext({ projects: [QUINCHO, labelled, closed, nowhere], active: null, view: 'projects', now: NOW }));
    const by = Object.fromEntries(data.portfolio.map((p) => [p.name, p]));
    expect(by.Quincho.city).toBe('Chiguayante');
    expect(by['Casa Mar'].city).toBe('Hualpén');
    expect(by['Casa Vieja']).not.toHaveProperty('city');
    expect(by['Casa Nada']).not.toHaveProperty('city');
  });
  it('the open job keeps its own city, and the whole block is still data (no angle brackets)', () => {
    const text = buildCopilotContext({ projects: [QUINCHO], active: QUINCHO, view: 'project', now: NOW });
    expect(parse(text).openProject.city).toBe('Chiguayante');
    expect(text.slice(13, -14)).not.toMatch(/[<>]/);
  });
});

// ---- 3. client / phone: synonyms, white list, inheritance ------------------------------------------------------------------------------------------
describe('parseDirectVoiceAction: everyday ways to register the client and its phone (es / it / en)', () => {
  const ctx = { projects: [DANY, QUINCHO], activeProjectId: DANY.id, now: NOW };
  const client = (value) => ({ type: 'update_project_field', projectId: DANY.id, field: 'client', value });
  const phone = (value) => ({ type: 'update_project_field', projectId: DANY.id, field: 'clientPhone', value });
  it('the client: registra / pon / asigna / guarda, "el cliente es / se llama", it and en', () => {
    for (const q of ['registra el nombre del cliente como Daniel', 'registra al cliente como Daniel', 'pon al cliente como Daniel', 'asigna al cliente como Daniel', 'guarda al cliente como Daniel', 'por favor, registra el cliente como Daniel', 'el cliente es Daniel', 'el cliente se llama Daniel', 'mi cliente se llama Daniel', 'registra il cliente come Daniel', 'imposta il cliente come Daniel', 'il cliente si chiama Daniel', 'set client to Daniel', 'set the client to Daniel', 'register the client as Daniel', 'the client is Daniel', 'the client is called Daniel', 'save the client as Daniel']) {
      expect(parseDirectVoiceAction(q, ctx), q).toEqual(client('Daniel'));
    }
    expect(parseDirectVoiceAction('el cliente se llama Daniel Pérez.', ctx)).toEqual(client('Daniel Pérez'));
  });
  it('the phone of the client, sanitized like projects.js does', () => {
    for (const q of ['registra el teléfono del cliente +56 9 1234 5678', 'guarda el teléfono del cliente como +56 9 1234 5678', 'el teléfono del cliente es +56 9 1234 5678', 'registra il telefono del cliente +56 9 1234 5678', 'set the client phone to +56 9 1234 5678', 'the client phone is +56 9 1234 5678', 'registra el celular del cliente +56 9 1234 5678']) {
      expect(parseDirectVoiceAction(q, ctx), q).toEqual(phone('+56 9 1234 5678'));
    }
    expect(parseDirectVoiceAction('registra el teléfono del cliente 9.1234.5678 ext', ctx)).toEqual(phone('912345678')); // letters and dots go, digits stay
  });
  it('a remark is not a name; a phone needs digits; without an open job nothing is proposed; a named job in the command is not taken for the open one', () => {
    for (const q of ['el cliente es muy exigente', 'the client is not happy', 'il cliente è molto esigente', 'el cliente es el 5', 'registra el teléfono del cliente abc', 'registra el teléfono del cliente 12']) expect(parseDirectVoiceAction(q, ctx), q).toBeNull();
    expect(parseDirectVoiceAction('registra el nombre del cliente como Daniel', { ...ctx, activeProjectId: null })).toBeNull();
    expect(parseDirectVoiceAction('registra el nombre del cliente como Daniel', { ...ctx, activeProjectId: 'nope1234' })).toBeNull();
  });
  it('the old commands keep working', () => {
    expect(parseDirectVoiceAction('cambia el cliente a Pedro', ctx)).toEqual(client('Pedro'));
    expect(parseDirectVoiceAction('anota en la bitácora que llegó el cemento', ctx)).toMatchObject({ type: 'add_log' });
    expect(parseDirectVoiceAction('registra gasto de 5000 en clavos', ctx)).toMatchObject({ type: 'add_expense', amount: 5000 });
  });
  it('clientPhone is on the white list: a valid number passes (sanitized), junk is dropped, nothing else is added to the list', () => {
    const block = (o) => `<CUBRAX_ACTION>${JSON.stringify(o)}</CUBRAX_ACTION>`;
    expect(extractProposedAction(block({ type: 'update_project_field', field: 'clientPhone', value: 'tel +56 9 1234 5678' })).action).toEqual({ type: 'update_project_field', field: 'clientPhone', value: '+56 9 1234 5678' });
    expect(extractProposedAction(block({ type: 'update_project_field', field: 'clientPhone', value: 'llámalo' })).action).toBeNull();
    expect(extractProposedAction(block({ type: 'update_project_field', field: 'clientPhone', value: '12' })).action).toBeNull();
    expect(extractProposedAction(block({ type: 'update_project_field', field: 'budget', value: '5' })).action).toBeNull();
  });
  it('applying writes draft.project.clientPhone and Deshacer takes it away again (the key was not there before)', () => {
    const state = { projects: [DANY], reminders: [] };
    const out = applyCopilotAction(state, phone('+56 9 1234 5678'), { now: NOW, lang: 'es' });
    expect(out.ok).toBe(true);
    expect(out.projects[0].draft.project.clientPhone).toBe('+56 9 1234 5678');
    expect(out.summary).toBe('Listo: el teléfono del cliente de Dany ahora es «+56 9 1234 5678».');
    const back = revertCopilotAction({ projects: out.projects, reminders: [] }, out.undoToken, {});
    expect(back.ok).toBe(true);
    expect('clientPhone' in back.projects[0].draft.project).toBe(false);
    const again = applyCopilotAction({ projects: out.projects, reminders: [] }, phone('+56 9 1234 5678'), { now: NOW });
    expect(again.ok).toBe(false); // same value: nothing to change
  });
  it('the client of the command is applied and undone like before', () => {
    const out = applyCopilotAction({ projects: [DANY], reminders: [] }, client('Daniel'), { now: NOW, lang: 'es' });
    expect(out.projects[0].draft.project.client).toBe('Daniel');
    expect(out.summary).toBe('Listo: el cliente de Dany ahora es «Daniel».');
  });
  it('the agent proposes it on the device at once: card data with the whole line, 0 network, no key needed', async () => {
    seedKey(null);
    const fetchImpl = vi.fn();
    const ask = createGeminiCopilot({ fetchImpl, getActionScope: () => ({ projects: [DANY, QUINCHO], reminders: [], activeProjectId: DANY.id }), now: () => NOW });
    const t0 = Date.now();
    const out = await ask('registra el nombre del cliente como Daniel', { lang: 'es' });
    expect(Date.now() - t0).toBeLessThan(100);
    expect(out).toMatchObject({ source: 'local', proposedAction: client('Daniel'), preview: { project: 'Dany' } });
    expect(out.preview.summary).toContain('Daniel');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('weather from the portfolio view: the literal Quincho question never reaches Gemini (compound, future, " Chiguayante", IT market, empty cache, offline)', () => {
  const LITERAL = 'cómo será el tiempo para quincho y cuáles son las temperaturas en los próximos 14 días.';
  const FIGURES = 'En Quincho, hoy mínima de 9 y máxima de 21 grados; en los próximos 14 días, entre 4 y 31 grados.';
  const SPACED = { ...QUINCHO, cityOrRegion: ' Chiguayante ', draft: { ...QUINCHO.draft, regionCode: 'IT' } }; // the place has spaces and the market is Italy
  let storage;
  beforeEach(() => {
    seedKey(); // a key IS saved: Gemini could answer, so it is the weather engine that must keep the question
    storage = memory();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  });
  afterEach(() => {
    delete globalThis.fetch;
    delete navigator.onLine;
  });
  const agent = (api, scope = {}) => createGeminiCopilot({ fetchImpl: api, getLocalScope: () => ({ project: null, projects: [SPACED, DANY], weatherStorage: storage, ...scope }), now: () => NOW });
  /** Open-Meteo that only knows "Chiguayante" WITHOUT a country filter (a search with countryCode=IT has 0 results, like the real API). */
  const chileApi = (over = TEMPS) => {
    const base = wxApi(over);
    const searches = [];
    const fn = vi.fn((url) => {
      const u = String(url);
      if (u.startsWith('https://geocoding-api.open-meteo.com/')) {
        const q = new URL(u).searchParams;
        searches.push({ name: q.get('name'), countryCode: q.get('countryCode') });
        return q.get('countryCode') ? json({ generationtime_ms: 0.4 }) : base(url);
      }
      return base(url);
    });
    fn.calls = base.calls;
    fn.searches = searches;
    return fn;
  };

  it('the literal sentence (with and without accents, present / future) is a weather question for the weather engine', () => {
    for (const q of [LITERAL, 'como sera el tiempo para quincho y cuales son las temperaturas en los proximos 14 dias', 'cómo es el tiempo para quincho y cuáles son las temperaturas en los próximos 14 días', 'cómo estará el tiempo en quincho y qué temperaturas habrá los próximos 14 días']) {
      expect(detectCopilotIntent(q), q).toMatchObject({ intent: 'weather', lang: 'es' });
    }
  });
  it('no cache, IT market, " Chiguayante ": it geocodes "Chiguayante" (retrying without the country), asks 16 days and says the REAL temperatures; Gemini is never called', async () => {
    const api = chileApi();
    const out = await agent(api)(LITERAL, { lang: 'es' });
    expect(out).toBe(FIGURES);
    expect(api.calls.gemini).toBe(0);
    expect(api.calls.forecast).toContain(16);
    expect(api.searches[0]).toEqual({ name: 'Chiguayante', countryCode: 'IT' });
    expect(api.searches.some((x) => x.name === 'Chiguayante' && !x.countryCode)).toBe(true);
    expect(api.searches.every((x) => x.name === 'Chiguayante')).toBe(true); // trimmed, always
    expect(out).not.toMatch(/falta registrar|sin conexi[oó]n/i);
  });
  it('a clean "Chiguayante" and the spaced " Chiguayante " are the same place (one cache key)', async () => {
    const a = chileApi();
    await agent(a)(LITERAL, { lang: 'es' });
    const b = chileApi();
    const out = await agent(b, { projects: [{ ...SPACED, cityOrRegion: 'Chiguayante' }, DANY] })(LITERAL, { lang: 'es' });
    expect(out).toBe(FIGURES);
    expect(b.calls.geocode).toBe(0); // the first run already resolved and cached the place
    expect(b.calls.forecast).toEqual([]); // and the 16 days too (3 h)
  });
  it('the same sentence works with the job that has the place only in `location` (GPS): no geocoding at all', async () => {
    const api = chileApi();
    const out = await agent(api, { projects: [{ ...SPACED, cityOrRegion: '', location: { lat: -36.9, lng: -73.0 } }, DANY] })(LITERAL, { lang: 'es' });
    expect(out).toBe(FIGURES);
    expect(api.calls.geocode).toBe(0);
    expect(api.calls.gemini).toBe(0);
  });
  it('offline and nothing saved: ONE honest local sentence about the missing connection; no request, no Gemini, never "falta registrar la ubicación"', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const api = chileApi();
    const out = await agent(api)(LITERAL, { lang: 'es' });
    expect(api).not.toHaveBeenCalled();
    expect(out).toMatch(/conexi[oó]n/i);
    expect(out).toMatch(/Quincho|Chiguayante/);
    expect(out).not.toMatch(/falta registrar|ubicaci[oó]n/i);
  });
  it('the network is up but the place cannot be found / the API is down: honest local sentence, still no Gemini', async () => {
    const down = vi.fn((url) => (isGemini(String(url)) ? json({}, false) : Promise.reject(new Error('net'))));
    const out = await agent(down)(LITERAL, { lang: 'es' });
    expect(typeof out).toBe('string');
    expect(out).toMatch(/Quincho|Chiguayante/);
    expect(out).not.toMatch(/falta registrar/i);
    expect([...down.mock.calls].some(([u]) => isGemini(String(u)))).toBe(false);
  });
  it('the job has a place: even a question the weather engine does not finish stays local (no Gemini) in the same situations', async () => {
    for (const q of ['qué temperaturas habrá en quincho los próximos 14 días', 'pronóstico de quincho para las próximas dos semanas', 'what will the weather be at quincho and the temperatures for the next 14 days']) {
      const api = chileApi();
      await agent(api)(q, { lang: 'es' });
      expect(api.calls.gemini, q).toBe(0);
    }
  });
  it('geocodePlace itself: trimmed names and the country filter dropped when it finds nothing (the unit that backs it)', async () => {
    const api = chileApi();
    const hit = await geocodePlace(weatherPlace(SPACED, 'IT'), { fetchImpl: api });
    expect(hit).toEqual({ lat: -36.9, lng: -73.0 });
    expect(weatherPlace({ cityOrRegion: '  Chiguayante  ' }, 'IT')).toEqual(weatherPlace({ cityOrRegion: 'Chiguayante' }, 'IT'));
  });
});

describe('dictation (STT): the conjugations people really say are commands too (es / it / en)', () => {
  const ctx = { projects: [DANY, QUINCHO], activeProjectId: DANY.id, now: NOW };
  const field = (f, value) => ({ type: 'update_project_field', projectId: DANY.id, field: f, value });
  const each = (list, expected) => {
    for (const q of list) expect(parseDirectVoiceAction(q, ctx), q).toEqual(expected);
  };
  it('the client, in every verb form: imperative, 1st person, infinitive, clitic (with or without the accent)', () => {
    each(
      [
        'registro el nombre del cliente como Daniel.',
        'registrar el nombre del cliente como Daniel',
        'regístrame el cliente como Daniel',
        'registrame el cliente como Daniel',
        'regístrale al cliente como Daniel',
        'pongo el cliente como Daniel',
        'ponle al cliente Daniel',
        'poner al cliente como Daniel',
        'guardo al cliente como Daniel',
        'guardar el cliente como Daniel',
        'anoto el cliente como Daniel',
        'agrego el cliente como Daniel',
        'asigno al cliente como Daniel',
        'asígname el cliente como Daniel',
        'cambio el cliente a Daniel',
        'cámbiame el cliente a Daniel',
        'actualizo el cliente a Daniel.',
        'registro il cliente come Daniel',
        'registrare il cliente come Daniel',
        'metto il cliente come Daniel',
        'salvo il cliente come Daniel',
        'assegno il cliente come Daniel',
        'imposto il cliente come Daniel',
        'aggiorno il cliente a Daniel',
        'cambio il cliente in Daniel',
        'registering the client as Daniel',
        'setting the client to Daniel',
        'putting the client as Daniel',
        'put the client as Daniel',
        'saving the client as Daniel',
        'changing the client to Daniel',
        'updating the client to Daniel',
        'assigning the client as Daniel',
      ],
      field('client', 'Daniel'),
    );
    each(['registro il cliente come Marco', 'registro il cliente come Marco.'], field('client', 'Marco'));
  });
  it('the phone and the city, same forms; the value comes back clean (no final dot)', () => {
    each(['guardo el teléfono del cliente +56912345678', 'anoto el teléfono del cliente +56912345678.', 'pongo el teléfono del cliente +56912345678', 'registro el teléfono del cliente +56912345678', 'registro il telefono del cliente +56912345678', 'salvo il telefono del cliente +56912345678', 'saving the client phone as +56912345678', 'setting the client phone to +56912345678'], field('clientPhone', '+56912345678'));
    each(['anoto la ciudad como Chiguayante', 'registro la ciudad como Chiguayante.', 'pongo la ciudad en Chiguayante', 'ponle la ciudad como Chiguayante', 'guardo la ciudad como Chiguayante', 'cambio la ciudad a Chiguayante.', 'registro la città come Chiguayante', 'imposto la città in Chiguayante', 'setting the city to Chiguayante', 'saving the city as Chiguayante'], field('cityOrRegion', 'Chiguayante'));
  });
  it('rename: renombro / cambio el nombre / rinomino / renaming (the final dot never stays in the name)', () => {
    const rename = { type: 'rename_project', projectId: DANY.id, name: 'Casa Nueva' };
    each(['renombro Dany a Casa Nueva', 'renombro Dany a Casa Nueva.', 'renombrar Dany a Casa Nueva', 'cambio el nombre de Dany a Casa Nueva.', 'cámbiame el nombre de Dany a Casa Nueva', 'rinomino Dany in Casa Nueva', 'cambio il nome di Dany in Casa Nueva', 'renaming Dany to Casa Nueva', 'changing the name of Dany to Casa Nueva', 'updating the name of Dany to Casa Nueva'], rename);
  });
  it('an abbreviation keeps its dots; a sentence dot does not', () => {
    expect(parseDirectVoiceAction('registro el cliente como Constructora Sur S.A.', ctx)).toEqual(field('client', 'Constructora Sur S.A.'));
    expect(parseDirectVoiceAction('registro el cliente como Constructora Sur.', ctx)).toEqual(field('client', 'Constructora Sur'));
  });
  it('questions and half sentences are NEVER a command', () => {
    for (const q of ['¿quién es el cliente?', 'quién es el cliente', '¿falta registrar el cliente?', 'falta registrar el cliente', 'se me olvidó registrar el cliente', '¿registro el cliente como Daniel?', 'registro el cliente como Daniel?', 'who is the client?', 'chi è il cliente?', 'is the client missing?', '¿cuál es el teléfono del cliente?', 'what is the client phone?', 'registrar el cliente', 'pongo el cliente', 'cambio de cliente', 'cambio la ciudad', 'anoto la ciudad', '¿cuándo cambio la ciudad a Valdivia?']) {
      expect(parseDirectVoiceAction(q, ctx), q).toBeNull();
    }
  });
  it('without an open job nothing is proposed, whatever the conjugation', () => {
    for (const q of ['registro el nombre del cliente como Daniel.', 'pongo el cliente como Daniel', 'anoto la ciudad como Chiguayante']) expect(parseDirectVoiceAction(q, { ...ctx, activeProjectId: null }), q).toBeNull();
  });
  it('the agent proposes them on the device in 0 ms: no key, no network', async () => {
    seedKey(null);
    for (const q of ['registro el nombre del cliente como Daniel.', 'pongo el cliente como Daniel', 'guardo al cliente como Daniel', 'registro il cliente come Daniel']) {
      const fetchImpl = vi.fn();
      const ask = createGeminiCopilot({ fetchImpl, getActionScope: () => ({ projects: [DANY, QUINCHO], reminders: [], activeProjectId: DANY.id }), now: () => NOW });
      const t0 = Date.now();
      const out = await ask(q, { lang: q.includes('il cliente') ? 'it' : 'es' });
      expect(Date.now() - t0, q).toBeLessThan(100);
      expect(out, q).toMatchObject({ source: 'local', proposedAction: field('client', 'Daniel') });
      expect(fetchImpl, q).not.toHaveBeenCalled();
    }
  });
  it('a complex order that does reach Gemini carries the action contract (blocks, fields incl. clientPhone, the dictation verbs)', async () => {
    seedKey();
    for (const word of ['<CUBRAX_ACTION>', 'update_project_field', 'client|cityOrRegion|clientPhone', 'registro/pongo/guardo/anoto/agrego/cambio', 'registra/metti/salva', 'register/set/save', 'nunca solo "falta registrar"']) expect(CONSTRUCTION_GUARDRAIL, word).toContain(word);
    const bodies = [];
    const fetchImpl = geminiFetch((url, init) => {
      bodies.push(String(init.body));
      return geminiReply('Listo, confirma.');
    });
    const ask = createGeminiCopilot({ fetchImpl, getActionScope: () => ({ projects: [DANY, QUINCHO], reminders: [], activeProjectId: DANY.id }), now: () => NOW });
    await ask('registro el teléfono del cliente y además cambio la ciudad a Valdivia', { lang: 'es' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('CUBRAX_ACTION');
    expect(bodies[0]).toContain('clientPhone');
    expect(bodies[0]).toContain('registro/pongo/guardo');
  });
});

describe('a block of Gemini without projectId inherits the open job instead of losing the card', () => {
  beforeEach(() => seedKey());
  afterEach(() => seedKey(null));
  const block = (o) => `Listo, confirma.\n<CUBRAX_ACTION>${JSON.stringify(o)}</CUBRAX_ACTION>`;
  const run = async (action, scope = {}) => {
    const fetchImpl = geminiFetch(() => geminiReply(block(action)));
    const ask = createGeminiCopilot({ fetchImpl, getActionScope: () => ({ projects: [DANY, QUINCHO], reminders: [], activeProjectId: DANY.id, ...scope }), now: () => NOW });
    return ask('actualiza los datos de esta obra', { lang: 'es' });
  };
  it('no projectId and no name: the open job id is written into the action (and the card names it)', async () => {
    const out = await run({ type: 'update_project_field', field: 'client', value: 'Daniel' });
    expect(out.proposedAction).toEqual({ type: 'update_project_field', projectId: DANY.id, field: 'client', value: 'Daniel' });
    expect(out.preview).toMatchObject({ project: 'Dany' });
  });
  it('the name sent in place of the id resolves to that job; a name that is not a job falls back to the open one', async () => {
    expect((await run({ type: 'add_log', projectId: 'Quincho', text: 'llegó el cemento' })).proposedAction).toMatchObject({ projectId: QUINCHO.id });
    expect((await run({ type: 'add_log', projectId: 'quincho', text: 'llegó el cemento' })).proposedAction).toMatchObject({ projectId: QUINCHO.id });
    expect((await run({ type: 'add_log', projectId: 'Dany', text: 'llegó el cemento' })).proposedAction).toMatchObject({ projectId: DANY.id });
    expect((await run({ type: 'add_log', projectId: 'obra actual', text: 'llegó el cemento' })).proposedAction).toMatchObject({ projectId: DANY.id });
    expect((await run({ type: 'add_expense', amount: 5000, description: 'clavos' })).proposedAction).toMatchObject({ projectId: DANY.id });
  });
  it('a real id, a resolvable targetName, a general reminder and a reminder id are left exactly as the model wrote them', async () => {
    expect((await run({ type: 'add_log', projectId: QUINCHO.id, text: 'x y z' })).proposedAction).toMatchObject({ projectId: QUINCHO.id });
    const named = (await run({ type: 'add_log', targetName: 'Quincho', text: 'x y z' })).proposedAction;
    expect(named.targetName).toBe('Quincho');
    expect(named).not.toHaveProperty('projectId');
    expect((await run({ type: 'add_reminder', text: 'Llamar al maestro' })).proposedAction).toEqual({ type: 'add_reminder', text: 'Llamar al maestro' });
    expect((await run({ type: 'remove_reminder', reminderId: 'r1' })).proposedAction).toEqual({ type: 'remove_reminder', reminderId: 'r1' });
  });
  it('without an open job nothing is invented', async () => {
    const out = await run({ type: 'add_log', text: 'x y z' }, { activeProjectId: null });
    expect(out.proposedAction).toEqual({ type: 'add_log', text: 'x y z' });
  });
});

// ---- 4. hands-free confirmation in the chat ---------------------------------------------------------------------------------------------------------
describe('AgentChat: "confirmo" / "cancela" run the buttons of the card on the device (0 network, 0 Gemini)', () => {
  let host;
  let root;
  let state;
  let fetchImpl;
  const onApplyAction = vi.fn();
  const onRevertAction = vi.fn();
  const t = (id) => host.querySelector(`[data-testid="${id}"]`);
  const settle = (ms = 0) => act(async () => new Promise((r) => setTimeout(r, ms)));
  const tap = async (el) => {
    await act(async () => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await settle();
  };
  const say = async (text) => {
    const input = t('agent-input');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, text);
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
    await act(async () => t('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await settle();
  };
  const cards = () => [...host.querySelectorAll('[data-testid="agent-action"]')];
  const bubbles = (role) => [...host.querySelectorAll(`[data-role="${role}"]`)].map((el) => el.textContent);
  const draw = (reply) => act(async () => root.render(h(I18nProvider, { lang: 'es', regionCode: 'CL' }, h(AgentChat, { reply, onApplyAction, onRevertAction }))));
  // the real agent: a clear command is proposed on the device
  const realAgent = () => {
    const ask = createGeminiCopilot({ fetchImpl, getActionScope: () => ({ projects: state.projects, reminders: [], activeProjectId: DANY.id }), now: () => NOW });
    return vi.fn((text, o) => ask(text, o));
  };
  beforeEach(() => {
    localStorage.clear();
    seedKey();
    fetchImpl = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    globalThis.fetch = fetchImpl;
    state = { projects: [DANY], reminders: [] };
    onApplyAction.mockReset();
    onRevertAction.mockReset();
    onApplyAction.mockImplementation((action, o) => {
      const out = applyCopilotAction(state, action, { now: NOW, ...o });
      if (out.ok) state = { projects: out.projects, reminders: out.reminders };
      return out;
    });
    onRevertAction.mockImplementation((token, o) => {
      const out = revertCopilotAction(state, token, o);
      if (out.ok) state = { projects: out.projects, reminders: out.reminders };
      return out;
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete globalThis.fetch;
    seedKey(null);
    localStorage.clear();
  });

  it('Dany: "registra el nombre del cliente como Daniel" shows the card at once; "confirmo" applies it on the device, says so and leaves Deshacer working', async () => {
    const reply = realAgent();
    await draw(reply);
    await say('registra el nombre del cliente como Daniel');
    expect(cards()).toHaveLength(1);
    expect(t('agent-action').dataset.state).toBe('pending');
    expect(t('agent-action').textContent).toContain('Daniel');
    expect(onApplyAction).not.toHaveBeenCalled();
    await say('confirmo');
    expect(onApplyAction).toHaveBeenCalledTimes(1);
    expect(onApplyAction.mock.calls[0][0]).toEqual({ type: 'update_project_field', projectId: DANY.id, field: 'client', value: 'Daniel' });
    expect(state.projects[0].draft.project.client).toBe('Daniel');
    expect(t('agent-action').dataset.state).toBe('applied');
    expect(bubbles('user')).toContain('confirmo'); // the words are in the conversation
    expect(bubbles('agent').at(-1)).toBe('Listo: el cliente de Dany ahora es «Daniel».');
    expect(reply).toHaveBeenCalledTimes(1); // "confirmo" never reached the agent
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(t('agent-action-undo')).not.toBeNull();
    await tap(t('agent-action-undo'));
    expect(onRevertAction).toHaveBeenCalledTimes(1);
    expect(state.projects[0].draft.project.client).toBe('Cliente');
    expect(t('agent-action').dataset.state).toBe('undone');
  });
  it('"cancela" runs Cancelar: nothing is applied, one short sentence, no agent call', async () => {
    const reply = realAgent();
    await draw(reply);
    await say('registra el nombre del cliente como Daniel');
    await say('cancela');
    expect(onApplyAction).not.toHaveBeenCalled();
    expect(state.projects[0].draft.project.client).toBe('Cliente');
    expect(t('agent-action').dataset.state).toBe('cancelled');
    expect(bubbles('agent').at(-1)).toBe('Cancelado');
    expect(reply).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('every clear confirmation and cancellation (es / it / en), with accents, case and punctuation', async () => {
    const reply = vi.fn(async () => ({ text: 'Propuesta lista.', source: 'local', proposedAction: { type: 'add_log', projectId: DANY.id, text: 'Nota de prueba' }, preview: { project: 'Dany' } }));
    await draw(reply);
    for (const yes of ['confirmo', 'Confirma', 'sí', 'Si.', 'dale', 'OK', 'de acuerdo', 'confermo', 'sì', 'yes', 'Confirm!']) {
      await say('anota en la bitácora algo');
      const before = onApplyAction.mock.calls.length;
      await say(yes);
      expect(onApplyAction.mock.calls.length, yes).toBe(before + 1);
    }
    for (const no of ['no', 'cancela', 'Cancelar', 'annulla', 'cancel', 'NO.']) {
      await say('anota en la bitácora algo');
      const before = onApplyAction.mock.calls.length;
      await say(no);
      expect(onApplyAction.mock.calls.length, no).toBe(before);
      expect(cards().at(-1).dataset.state, no).toBe('cancelled');
    }
    expect(reply.mock.calls.map(([x]) => x).every((x) => x === 'anota en la bitácora algo')).toBe(true); // the answers never travelled
  });
  it('without a PENDING card the words are an ordinary question (and an applied card cannot be applied twice)', async () => {
    const reply = vi.fn(async (text) => (text.startsWith('anota') ? { text: 'Propuesta lista.', source: 'local', proposedAction: { type: 'add_log', projectId: DANY.id, text: 'Nota' }, preview: { project: 'Dany' } } : 'Respuesta normal.'));
    await draw(reply);
    await say('sí');
    expect(reply).toHaveBeenCalledTimes(1);
    await say('anota en la bitácora algo');
    await say('confirmo');
    expect(onApplyAction).toHaveBeenCalledTimes(1);
    await say('confirmo');
    expect(onApplyAction).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls.map(([x]) => x)).toEqual(['sí', 'anota en la bitácora algo', 'confirmo']); // the second "confirmo" is a question again
    await say('no');
    expect(reply.mock.calls.map(([x]) => x).at(-1)).toBe('no');
  });
  it('another question while the card waits goes to the agent and the card stays pending; a phrase that is not a clear yes / no is not taken for one', async () => {
    const reply = vi.fn(async (text) => (text.startsWith('anota') ? { text: 'Propuesta lista.', source: 'local', proposedAction: { type: 'add_log', projectId: DANY.id, text: 'Nota' }, preview: { project: 'Dany' } } : 'Respuesta normal.'));
    await draw(reply);
    await say('anota en la bitácora algo');
    await say('cuánto llevo gastado');
    await say('no sé si confirmo todavía');
    await say('sí pero cambia el cliente');
    expect(onApplyAction).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(4);
    expect(cards()[0].dataset.state).toBe('pending');
  });
  it('only the LAST answer counts: an older pending card is not confirmed from afar', async () => {
    const reply = vi.fn(async (text) => (text.startsWith('anota') ? { text: 'Propuesta lista.', source: 'local', proposedAction: { type: 'add_log', projectId: DANY.id, text: 'Nota' }, preview: { project: 'Dany' } } : 'Respuesta normal.'));
    await draw(reply);
    await say('anota en la bitácora algo');
    await say('qué hora es');
    await say('confirmo');
    expect(onApplyAction).not.toHaveBeenCalled();
    expect(reply.mock.calls.map(([x]) => x)).toEqual(['anota en la bitácora algo', 'qué hora es', 'confirmo']);
  });
  it('a card that cannot be applied says so with the quiet failure sentence', async () => {
    const reply = vi.fn(async () => ({ text: 'Propuesta lista.', source: 'local', proposedAction: { type: 'add_log', projectId: DANY.id, text: 'Nota' }, preview: { project: 'Dany' } }));
    await draw(reply);
    await say('anota en la bitácora algo');
    onApplyAction.mockImplementationOnce(() => ({ ok: false }));
    await say('confirmo');
    expect(t('agent-action').dataset.state).toBe('failed');
    expect(bubbles('agent').at(-1)).toBe('No pude aplicarlo. Revisa la obra e inténtalo de nuevo.');
  });
});
