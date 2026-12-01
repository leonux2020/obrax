// @vitest-environment happy-dom
// The 3-layer weather brain of the Copilot: (1) copilotWeatherNlu.js (slots + local composition, pure); (2) the ABSTENTION gate: a question of judgement / mixed with money is never answered by a
// template; (3) GROUNDING on demand: for those, Gemini gets ONE compact block of the REAL forecast in that turn (the static guardrail does not grow).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CONSTRUCTION_GUARDRAIL, createGeminiCopilot, detectCopilotIntent } from '../src/lib/copilot.js';
import { composeWeatherAnswer, formatForecastForGrounding, parseWeatherQuery } from '../src/lib/copilotWeatherNlu.js';
import { newProject } from '../src/lib/projects.js';
import { geminiFetch, geminiReply, isGemini, seedKey } from './helpers/gemini.js';

const NOW = new Date(2026, 10, 11, 12, 0, 0).getTime(); // Wednesday 2026-11-11
const DATES = Array.from({ length: 16 }, (_, i) => {
  const d = new Date(2026, 10, 11 + i);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
});
const BASE = { weather_code: 3, temperature_2m_max: 22, temperature_2m_min: 12, precipitation_sum: 0, precipitation_probability_max: 0, wind_speed_10m_max: 10 };
// today 9 / 21; Sat 14 max 28; Sun 15 rain (min 14); Fri 20 4 / 31; Sat 21 17 / 32 (the only 32); Sun 22 rain; Mon 23 min 2
const OVER = {
  0: { temperature_2m_min: 9, temperature_2m_max: 21 },
  3: { temperature_2m_max: 28 },
  4: { temperature_2m_min: 14, weather_code: 61, precipitation_sum: 8, precipitation_probability_max: 90 },
  9: { temperature_2m_min: 4, temperature_2m_max: 31 },
  10: { temperature_2m_min: 17, temperature_2m_max: 32 },
  11: { weather_code: 61, precipitation_sum: 6, precipitation_probability_max: 80 },
  12: { temperature_2m_min: 2 },
};
const dailyOf = (count, over = OVER) => {
  const dates = DATES.slice(0, count);
  const day = (i) => ({ ...BASE, ...(over[i] || {}) });
  return { time: dates, ...Object.fromEntries(Object.keys(BASE).map((k) => [k, dates.map((_, i) => day(i)[k])])) };
};
/** The days as the engine hands them to the composer (the shape parseForecastDays makes). */
const DAYS = DATES.map((date, i) => {
  const d = { ...BASE, ...(OVER[i] || {}) };
  return { date, tMin: d.temperature_2m_min, tMax: d.temperature_2m_max, rainMm: d.precipitation_sum, rainProb: d.precipitation_probability_max, windMax: d.wind_speed_10m_max, sky: d.weather_code === 61 ? 'rain' : 'cloud' };
});

describe('parseWeatherQuery: the slots (es / it / en)', () => {
  const p = (q, o) => parseWeatherQuery(q, o);
  it('target_temp: a number of degrees + a "which day" word, with the integer', () => {
    for (const [q, lang] of [['Qué día habrá 32 grados.', 'es'], ['¿cuándo llega a 32°?', 'es'], ['en qué fecha hará 32', 'es'], ['che giorno ci saranno 32 gradi', 'it'], ['which day will be 32 degrees', 'en']]) {
      expect(p(q), q).toMatchObject({ isWeather: true, facet: 'target_temp', targetTemp: 32, lang });
    }
    expect(p('which day will be 32 degrees').windowDays).toBe(7);
  });
  it('extreme: hottest / coldest day with its polarity', () => {
    for (const q of ['Qué día hará más calor', 'cuál es el día más caluroso', 'che giorno farà più caldo', 'which day is the hottest', 'cuándo es la máxima más alta']) expect(p(q), q).toMatchObject({ facet: 'extreme', polarity: 'max' });
    for (const q of ['qué día hará más frío', 'el día más frío', 'che giorno farà più freddo', 'which day is the coldest', 'la mínima más baja']) expect(p(q), q).toMatchObject({ facet: 'extreme', polarity: 'min' });
  });
  it('specific_day: today / tomorrow / the day after / a weekday', () => {
    expect(p('cómo estará el domingo')).toMatchObject({ isWeather: true, facet: 'specific_day', day: { kind: 'weekday', n: 0 }, lang: 'es' });
    expect(p('temperaturas de mañana')).toMatchObject({ facet: 'specific_day', day: { kind: 'offset', n: 1 } });
    expect(p('el clima de pasado mañana')).toMatchObject({ facet: 'specific_day', day: { kind: 'offset', n: 2 } });
    expect(p('come sarà domenica')).toMatchObject({ facet: 'specific_day', day: { kind: 'weekday', n: 0 }, lang: 'it' });
    expect(p('che tempo farà domani')).toMatchObject({ facet: 'specific_day', day: { kind: 'offset', n: 1 }, lang: 'it' });
    expect(p('dopodomani meteo')).toMatchObject({ facet: 'specific_day', day: { kind: 'offset', n: 2 } });
    expect(p('how will sunday be')).toMatchObject({ facet: 'specific_day', day: { kind: 'weekday', n: 0 }, lang: 'en' });
    expect(p('weather today')).toMatchObject({ facet: 'specific_day', day: { kind: 'offset', n: 0 } });
    expect(p('weather on friday')).toMatchObject({ facet: 'specific_day', day: { kind: 'weekday', n: 5 } });
    expect(p('qué tiempo hará el viernes')).toMatchObject({ day: { kind: 'weekday', n: 5 } });
  });
  it('"y el domingo?" is a weather question only right after a weather turn; "esta mañana" is not tomorrow', () => {
    expect(p('y el domingo?').isWeather).toBe(false);
    expect(p('y el domingo?', { history: [{ role: 'user', text: 'cómo está el clima' }] })).toMatchObject({ isWeather: true, facet: 'specific_day' });
    expect(p('qué temperatura hay esta mañana').day).toBeNull();
  });
  it('rain_check: a plain question about rain', () => {
    for (const q of ['qué día llueve', 'cuándo va a llover', 'llueve esta semana', 'quando piove', 'when will it rain', 'will it rain this week']) expect(p(q), q).toMatchObject({ isWeather: true, facet: 'rain_check' });
  });
  it('summary: the general weather / temperatures; and anything that is not weather says so', () => {
    for (const q of ['cómo está el clima', 'cómo será el tiempo para quincho', 'muéstrame las temperaturas', 'quali sono le temperature', 'what is the weather', 'pronóstico de la semana']) expect(p(q), q).toMatchObject({ isWeather: true, facet: 'summary' });
    for (const q of ['cuánto cemento necesito', 'cuánto tiempo falta para entregar', 'cuánto gasté este mes', 'next 7 days of work', 'quando consegno il cantiere']) expect(p(q), q).toMatchObject({ isWeather: false, facet: null });
  });
  it('complex (ABSTENTION): advice on the work, or weather mixed with money / clients; never a template', () => {
    const q1 = ['¿Qué día de esta semana me conviene hormigonar en Quincho?', '¿Puedo trabajar con lluvia el domingo en Quincho y cuánto me deben?', 'me recomiendas pintar con este calor', 'puedo colar el lunes', 'por qué llueve tanto', 'qué día es mejor para echar la losa', 'conviene hormigonar si llueve mañana', 'cuánto gasto si llueve el domingo', 'avísale al cliente si hace frío', 'temperatura y pago pendiente', 'cuánto me deben si llueve el domingo'];
    const it = ['mi consigli di dipingere con questo caldo', 'quale giorno è meglio per gettare il calcestruzzo se piove', 'posso lavorare con la pioggia e quanto mi devono'];
    const en = ['should I pour concrete if it rains', 'best day to paint given the weather', 'can I work in the rain and who owes me money', 'why is it so rainy, check the client budget'];
    for (const q of [...q1, ...it, ...en]) expect(p(q), q).toMatchObject({ isWeather: true, facet: 'complex' });
  });
  it('"for the client" says who the forecast is for, not money: it stays a plain summary', () => {
    expect(p('pronóstico del proyecto Dany para el cliente')).toMatchObject({ facet: 'summary' });
    expect(p('weather forecast for the client')).toMatchObject({ facet: 'summary' });
    expect(p('pronóstico y cuánto debe pagar el cliente')).toMatchObject({ facet: 'complex' });
  });
  it('windowDays: asked (up to 16) or INHERITED from the recent history of the user', () => {
    expect(p('temperaturas de los próximos 14 días').windowDays).toBe(14);
    expect(p('temperaturas de los próximos 30 días').windowDays).toBe(16);
    expect(p('el clima de las próximas dos semanas').windowDays).toBe(14);
    expect(p('weather for the next 10 days').windowDays).toBe(10);
    expect(p('meteo dei prossimi 5 giorni').windowDays).toBe(5);
    expect(p('qué día habrá 32 grados').windowDays).toBe(7);
    const history = [{ role: 'user', text: 'cuáles son las temperaturas de los próximos 14 días en Quincho' }, { role: 'agent', text: 'En Quincho, hoy mínima de 9.' }];
    expect(p('Qué día habrá 32 grados.', { history }).windowDays).toBe(14);
    expect(p('Qué día llueve', { history }).windowDays).toBe(14);
    expect(p('Qué día habrá 32 grados.', { history }).targetTemp).toBe(32);
    expect(p('qué día habrá 32 grados', { history: [{ role: 'user', text: 'cuánto cemento para los próximos 14 días' }] }).windowDays).toBe(7); // not a weather turn
    expect(p('cuánto cemento necesito', { history }).windowDays).toBe(7); // not weather: nothing inherited
    expect(p('Qué día habrá 32 grados.', { history: [{ role: 'agent', text: 'próximos 14 días' }] }).windowDays).toBe(7); // only what the USER asked
  });
  it('wantsTemps: temperature words or an explicit window', () => {
    expect(p('cómo está el clima').wantsTemps).toBe(false);
    expect(p('muéstrame las temperaturas').wantsTemps).toBe(true);
    expect(p('el clima de los próximos 7 días').wantsTemps).toBe(true);
  });
  it('junk never throws', () => {
    for (const v of [null, undefined, 5, {}, '', '   ', [], 'x'.repeat(5000)]) expect(() => parseWeatherQuery(v, { history: [null, 5, { role: 'user' }] }), String(v).slice(0, 10)).not.toThrow();
    expect(parseWeatherQuery(undefined).isWeather).toBe(false);
  });
});

describe('composeWeatherAnswer: short, exact, spoken', () => {
  const at = (q, o = {}) => composeWeatherAnswer(parseWeatherQuery(q, o), { projectName: 'Quincho', days: DAYS, lang: o.lang ?? 'es', today: DATES[0], requestedWindow: parseWeatherQuery(q, o).windowDays });
  it('target_temp: the exact day with its min / max (any extreme that rounds to it)', () => {
    expect(at('qué día habrá 32 grados', { history: [{ role: 'user', text: 'temperaturas de los próximos 14 días' }] })).toBe('En Quincho, habrá 32 grados el sábado 21 (mínima de 17 y máxima de 32).');
    expect(at('which day will be 32 degrees', { lang: 'en', history: [{ role: 'user', text: 'temperatures for the next 14 days' }] })).toBe('At Quincho, it reaches 32 degrees on Saturday 21 (a low of 17 and a high of 32).');
    expect(at('che giorno ci saranno 31 gradi', { lang: 'it', history: [{ role: 'user', text: 'meteo dei prossimi 14 giorni' }] })).toBe('A Quincho, ci saranno 31 gradi venerdì 20 (minima di 4 e massima di 31).');
    expect(at('qué día habrá 4 grados', { history: [{ role: 'user', text: 'temperaturas de los próximos 14 días' }] })).toBe('En Quincho, habrá 4 grados el viernes 20 (mínima de 4 y máxima de 31).'); // the LOW rounds to it
  });
  it('target_temp inside the range of a day when no extreme matches; several days are listed (max 3)', () => {
    expect(at('qué día habrá 15 grados')).toBe('En Quincho, habrá 15 grados hoy (mínima de 9 y máxima de 21), mañana (mínima de 12 y máxima de 22) y el viernes 13 (mínima de 12 y máxima de 22).');
  });
  it('target_temp that no day reaches: honest, with the closest day', () => {
    expect(at('qué día habrá 40 grados', { history: [{ role: 'user', text: 'temperaturas de los próximos 14 días' }] })).toBe('En Quincho, ningún día de los próximos 14 días llega a 40 grados; el más cercano es el sábado 21, con mínima de 17 y máxima de 32.');
    expect(at('qué día habrá 0 grados')).toBe('En Quincho, ningún día de los próximos 7 días llega a 0 grados; el más cercano es hoy, con mínima de 9 y máxima de 21.');
  });
  it('extreme: the exact hottest / coldest day of the window', () => {
    const h = [{ role: 'user', text: 'temperaturas de los próximos 14 días' }];
    expect(at('qué día hará más calor', { history: h })).toBe('En Quincho, el día más caluroso será el sábado 21, con máxima de 32 grados.');
    expect(at('qué día hará más frío', { history: h })).toBe('En Quincho, el día más frío será el lunes 23, con mínima de 2 grados.');
    expect(at('qué día hará más calor')).toBe('En Quincho, el día más caluroso será el sábado 14, con máxima de 28 grados.'); // only the 7 days of the default window
    expect(at('che giorno farà più caldo', { lang: 'it' })).toBe('A Quincho, il giorno più caldo sarà sabato 14, con massima di 28 gradi.');
    expect(at('which day is the coldest', { lang: 'en' })).toBe('At Quincho, the coldest day will be today, with a low of 9 degrees.');
  });
  it('specific_day: only that day, with rain / wind when they apply', () => {
    expect(at('cómo estará el domingo')).toBe('En Quincho, el domingo 15: mínima de 14 y máxima de 22 grados, con lluvia.');
    expect(at('come sarà domenica', { lang: 'it' })).toBe('A Quincho, domenica 15: minima di 14 e massima di 22 gradi, con pioggia.');
    expect(at('how will sunday be', { lang: 'en' })).toBe('At Quincho, on Sunday 15: a low of 14 and a high of 22 degrees, with rain.');
    expect(at('temperaturas de hoy')).toBe('En Quincho, hoy: mínima de 9 y máxima de 21 grados.');
    expect(at('clima de mañana')).toBe('En Quincho, mañana: mínima de 12 y máxima de 22 grados.');
    expect(at('clima de pasado mañana')).toBe('En Quincho, el viernes 13: mínima de 12 y máxima de 22 grados.');
    const windy = DAYS.map((d, i) => (i === 1 ? { ...d, windMax: 60 } : d));
    expect(composeWeatherAnswer(parseWeatherQuery('clima de mañana'), { projectName: 'Quincho', days: windy, lang: 'es', today: DATES[0] })).toBe('En Quincho, mañana: mínima de 12 y máxima de 22 grados, con viento fuerte.');
    expect(composeWeatherAnswer(parseWeatherQuery('clima de mañana'), { projectName: 'Quincho', days: DAYS.slice(0, 1), lang: 'es', today: DATES[0] })).toBe('No tengo el pronóstico de ese día.');
  });
  it('rain_check: the days with rain in the window, or a clear "no rain"', () => {
    const h = [{ role: 'user', text: 'temperaturas de los próximos 14 días' }];
    expect(at('qué día llueve', { history: h })).toBe('En Quincho, se espera lluvia el domingo 15 y el domingo 22.');
    expect(at('qué día llueve')).toBe('En Quincho, se espera lluvia el domingo 15.');
    expect(at('when will it rain', { lang: 'en', history: h })).toBe('At Quincho, rain is expected on Sunday 15 and on Sunday 22.');
    const dry = DAYS.map((d) => ({ ...d, rainMm: 0, rainProb: 0, sky: 'cloud' }));
    expect(composeWeatherAnswer(parseWeatherQuery('llueve esta semana'), { projectName: 'Quincho', days: dry, lang: 'es', today: DATES[0] })).toBe('En Quincho, no se espera lluvia en los próximos 7 días.');
    expect(composeWeatherAnswer(parseWeatherQuery('quando piove'), { projectName: 'Quincho', days: dry, lang: 'it', today: DATES[0] })).toBe('A Quincho, non è prevista pioggia nei prossimi 7 giorni.');
  });
  it('a window longer than the days we have says so (never a made-up day)', () => {
    const out = composeWeatherAnswer(parseWeatherQuery('qué día habrá 40 grados', { history: [{ role: 'user', text: 'clima de los próximos 14 días' }] }), { projectName: 'Quincho', days: DAYS.slice(0, 7), lang: 'es', today: DATES[0] });
    expect(out).toMatch(/Solo pude ver los próximos 7 días\.$/);
  });
  it('summary keeps the figures of always, and NEVER repeats the name of the job after a warning', () => {
    const sum = (q, alerts = '') => composeWeatherAnswer(parseWeatherQuery(q), { projectName: 'Quincho', days: DAYS, alerts, lang: 'es', today: DATES[0] });
    expect(sum('muéstrame las temperaturas')).toBe('En Quincho, hoy mínima de 9 y máxima de 21 grados; en los próximos 7 días, entre 9 y 28 grados.');
    const warned = sum('muéstrame las temperaturas', 'Ojo con lluvia el domingo en Quincho.');
    expect(warned).toBe('Ojo con lluvia el domingo en Quincho. Hoy mínima de 9 y máxima de 21 grados; en los próximos 7 días, entre 9 y 28 grados.');
    expect(warned).not.toMatch(/Quincho\. En Quincho/);
    expect(sum('cómo está el clima', 'Ojo con lluvia el domingo en Quincho.')).toBe('Ojo con lluvia el domingo en Quincho.'); // warning only, as before
    expect(sum('cómo está el clima')).toBe('En Quincho, hoy mínima de 9 y máxima de 21 grados; en los próximos 7 días, entre 9 y 28 grados.');
  });
  it('never throws and says nothing without believable days', () => {
    for (const days of [undefined, null, [], [{}], [{ date: 'x', tMin: 1, tMax: 2 }], 'x', [{ date: DATES[0], tMin: null, tMax: 'a' }]]) {
      for (const q of ['qué día habrá 32 grados', 'qué día llueve', 'cómo estará el domingo', 'qué día hará más calor', 'muéstrame las temperaturas']) expect(composeWeatherAnswer(parseWeatherQuery(q), { projectName: 'Q', days, lang: 'es' }), q).toBe('');
    }
    expect(() => composeWeatherAnswer(undefined, undefined)).not.toThrow();
    expect(composeWeatherAnswer(parseWeatherQuery('clima'), { days: DAYS, lang: 'es', today: DATES[0] })).toBe('Hoy mínima de 9 y máxima de 21 grados; en los próximos 7 días, entre 9 y 28 grados.'); // no name: no head
  });
});

describe('formatForecastForGrounding: ONE compact block of real data', () => {
  it('<= 16 days: weekday, date, min/max, rain / wind only when relevant; markup of the name is neutralised', () => {
    const block = formatForecastForGrounding({ projectName: 'Quincho', place: 'Chiguayante', days: DAYS, windowDays: 14 });
    expect(block.startsWith('<CUBRAX_WEATHER>')).toBe(true);
    expect(block.endsWith('</CUBRAX_WEATHER>')).toBe(true);
    expect(block.split('\n')).toHaveLength(1);
    expect(block).toContain('de Quincho, Chiguayante, 14 días');
    expect(block).toContain('mié 11-11 9/21;');
    expect(block).toContain('dom 11-15 14/22 lluvia 8mm;');
    expect(block).toContain('sáb 11-21 17/32;');
    expect(block).not.toContain('11-25'); // day 15 (the 15th after today) is outside the 14 asked
    expect(block.length).toBeLessThan(700);
    expect(formatForecastForGrounding({ projectName: '<b>Q</b>', days: DAYS })).toContain('de b Q /b');
    expect(formatForecastForGrounding({ days: DAYS.map((d, i) => (i === 2 ? { ...d, windMax: 62 } : d)), windowDays: 3 })).toContain('viento 62km/h');
    expect(formatForecastForGrounding({ days: DAYS })).toContain('16 días');
    for (const days of [undefined, [], 'x', [{}]]) expect(formatForecastForGrounding({ projectName: 'Q', days })).toBe('');
  });
});

// ---- the agent: the portfolio view -------------------------------------------------------------------------------------------------------------------
const json = (body, ok = true) => Promise.resolve({ ok, json: () => Promise.resolve(body) });
const memory = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};
const wxApi = () => {
  const calls = { geocode: 0, forecast: [], gemini: 0, bodies: [] };
  const fn = vi.fn((url, init) => {
    const u = String(url);
    if (isGemini(u)) {
      calls.gemini += 1;
      calls.bodies.push(String(init?.body ?? ''));
      return geminiReply('Mejor el martes, con el cielo cubierto.');
    }
    if (u.startsWith('https://geocoding-api.open-meteo.com/')) {
      calls.geocode += 1;
      return json({ results: [{ latitude: -36.9, longitude: -73.0 }] });
    }
    const days = Number(new URL(u).searchParams.get('forecast_days'));
    calls.forecast.push(days);
    return json({ current: { temperature_2m: 18, weather_code: 0, wind_speed_10m: 10, is_day: 1 }, daily: dailyOf(days) });
  });
  fn.calls = calls;
  return fn;
};
const mk = (name, city) => ({ ...newProject({ regionCode: 'CL', name, client: 'Cliente', cityOrRegion: city, startDate: '2026-11-01', endDate: '2027-01-01', now: NOW }) });
const QUINCHO = mk('Quincho', 'Chiguayante');
const DANY = mk('Dany', 'Concepción');

describe('the agent, portfolio view: local answers that inherit the job and the window of the chat (0 Gemini)', () => {
  let storage;
  beforeEach(() => {
    seedKey();
    storage = memory();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  });
  afterEach(() => {
    delete navigator.onLine;
  });
  const agent = (api) => createGeminiCopilot({ fetchImpl: api, getLocalScope: () => ({ project: null, projects: [QUINCHO, DANY], weatherStorage: storage }), now: () => NOW });
  const Q14 = 'cuáles son las temperaturas de los próximos 14 días en quincho';
  const chat = async (api, ...asks) => {
    const ask = agent(api);
    const history = [];
    const outs = [];
    for (const [q, lang = 'es'] of asks) {
      const out = await ask(q, { lang, history: [...history] });
      outs.push(out);
      history.push({ role: 'user', text: q }, { role: 'agent', text: out });
    }
    return outs;
  };

  it('after "los próximos 14 días": "Qué día habrá 32 grados." answers the exact day (Quincho + the 14 days inherited), no Gemini', async () => {
    const api = wxApi();
    const [first, out] = await chat(api, [Q14], ['Qué día habrá 32 grados.']);
    expect(first).toBe('En Quincho, hoy mínima de 9 y máxima de 21 grados; en los próximos 14 días, entre 2 y 32 grados.');
    expect(out).toBe('En Quincho, habrá 32 grados el sábado 21 (mínima de 17 y máxima de 32).');
    expect(api.calls.gemini).toBe(0);
    expect(api.calls.forecast).toEqual([16]); // ONE download of 16 days: the second question is answered from it
  });
  it('"Qué día hará más calor", "Qué día llueve" and "Cómo estará el domingo" answer the exact day (es), after the 14-day question', async () => {
    const api = wxApi();
    const [, hot, rain, sunday] = await chat(api, [Q14], ['Qué día hará más calor'], ['Qué día llueve'], ['Cómo estará el domingo']);
    expect(hot).toBe('En Quincho, el día más caluroso será el sábado 21, con máxima de 32 grados.');
    expect(rain).toBe('En Quincho, se espera lluvia el domingo 15 y el domingo 22.');
    expect(sunday).toBe('En Quincho, el domingo 15: mínima de 14 y máxima de 22 grados, con lluvia.');
    expect(api.calls.gemini).toBe(0);
  });
  it('the same in it and en', async () => {
    const api = wxApi();
    const [it14, itDay, enHot, enRain, enDay] = await chat(api, ['meteo di quincho dei prossimi 14 giorni', 'it'], ['come sarà domenica', 'it'], ['which day is the hottest in quincho', 'en'], ['which day will it rain', 'en'], ['how will sunday be', 'en']);
    expect(it14).toMatch(/^A Quincho, /);
    expect(itDay).toBe('A Quincho, domenica 15: minima di 14 e massima di 22 gradi, con pioggia.');
    expect(enHot).toBe('At Quincho, the hottest day will be on Saturday 21, with a high of 32 degrees.');
    expect(enRain).toBe('At Quincho, rain is expected on Sunday 15 and on Sunday 22.');
    expect(enDay).toBe('At Quincho, on Sunday 15: a low of 14 and a high of 22 degrees, with rain.');
    expect(api.calls.gemini).toBe(0);
  });
  it('a warning + temperatures says the job ONCE', async () => {
    const [, out] = await chat(wxApi(), ['cómo está el clima de quincho'], ['muéstrame las temperaturas de quincho']);
    expect(out).toMatch(/^Ojo con .* en Quincho\. Hoy mínima de 9 y máxima de 21 grados; en los próximos 7 días, entre /);
    expect(out).not.toMatch(/Quincho\. En Quincho/);
  });
});

describe('abstention + grounding: judgement questions go to Gemini WITH the real forecast of the job', () => {
  let storage;
  beforeEach(() => {
    seedKey();
    storage = memory();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  });
  afterEach(() => {
    delete navigator.onLine;
  });
  const agent = (api) => createGeminiCopilot({ fetchImpl: api, getLocalScope: () => ({ project: null, projects: [QUINCHO, DANY], weatherStorage: storage }), getContext: () => 'DATOS', now: () => NOW });
  const QUESTIONS = ['¿Qué día de esta semana me conviene hormigonar en Quincho?', '¿Puedo trabajar con lluvia el domingo en Quincho y cuánto me deben?'];

  it('NOT a template: Gemini answers, and its request carries the compact real forecast of Quincho (7 days)', async () => {
    for (const q of QUESTIONS) {
      storage = memory();
      const api = wxApi();
      const out = await agent(api)(q, { lang: 'es' });
      expect(out, q).toBe('Mejor el martes, con el cielo cubierto.');
      expect(api.calls.gemini, q).toBe(1);
      const body = api.calls.bodies[0];
      expect(body, q).toContain('<CUBRAX_WEATHER>Pronóstico real (Open-Meteo) de Quincho, Chiguayante, 7 días');
      expect(body).toContain('mié 11-11 9/21;');
      expect(body).toContain('dom 11-15 14/22 lluvia 8mm;');
      expect(body).not.toContain('sáb 11-21'); // only the window asked (7 days)
      expect(body).toContain('DATOS'); // the usual context travels too
      expect(api.calls.forecast).toEqual([16]); // downloaded on demand (nothing was saved)
    }
  });
  it('the window of the chat is respected (14 days asked before) and a saved forecast is not downloaded again', async () => {
    const api = wxApi();
    const ask = agent(api);
    const history = [{ role: 'user', text: 'temperaturas de los próximos 14 días en quincho' }, { role: 'agent', text: 'En Quincho, hoy mínima de 9.' }];
    await ask('¿Me recomiendas hormigonar el sábado en Quincho?', { lang: 'es', history });
    expect(api.calls.bodies[0]).toContain('Chiguayante, 14 días');
    expect(api.calls.bodies[0]).toContain('sáb 11-21 17/32;');
    await ask('¿Qué día me conviene pintar en Quincho?', { lang: 'es', history });
    expect(api.calls.forecast).toEqual([16]); // the second one comes from the saved 16 days
  });
  it('the job is the open one, or the last one of the chat, when the question does not name it', async () => {
    const api = wxApi();
    await createGeminiCopilot({ fetchImpl: api, getLocalScope: () => ({ project: DANY, projects: [QUINCHO, DANY], weatherStorage: storage }), now: () => NOW })('¿Qué día me conviene hormigonar?', { lang: 'es' });
    expect(api.calls.bodies[0]).toContain('de Dany, Concepción');
    const api2 = wxApi();
    await agent(api2)('¿Qué día me conviene hormigonar?', { lang: 'es', history: [{ role: 'user', text: 'clima de quincho' }, { role: 'agent', text: 'En Quincho, hoy mínima de 9.' }] });
    expect(api2.calls.bodies[0]).toContain('de Quincho, Chiguayante');
  });
  it('no job to ground (several, none named): Gemini still answers, without a made-up forecast block', async () => {
    const api = wxApi();
    await agent(api)('¿Qué día me conviene hormigonar?', { lang: 'es' });
    expect(api.calls.gemini).toBe(1);
    expect(api.calls.bodies[0]).not.toContain('CUBRAX_WEATHER');
    expect(api.calls.forecast).toEqual([]);
  });
  it('a question that is not about judgement never carries the block (and costs no Gemini call)', async () => {
    const api = wxApi();
    await agent(api)('cómo estará el domingo en quincho', { lang: 'es' });
    expect(api.calls.gemini).toBe(0);
  });
  it('OFFLINE with a saved forecast: the concrete local summary, no Gemini, no request', async () => {
    const online = wxApi();
    await agent(online)('muéstrame las temperaturas de quincho', { lang: 'es' }); // saves the week
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const down = vi.fn(() => { throw new Error('NETWORK'); });
    const out = await agent(down)(QUESTIONS[0], { lang: 'es' });
    expect(out).toMatch(/^(?:Ojo con .* en Quincho\. Hoy|En Quincho, hoy) mínima de 9 y máxima de 21 grados; en los próximos 7 días, entre /);
    expect(down).not.toHaveBeenCalled();
  });
  it('OFFLINE with nothing saved: one honest local sentence (never Gemini)', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const down = vi.fn(() => { throw new Error('NETWORK'); });
    const out = await agent(down)(QUESTIONS[0], { lang: 'es' });
    expect(out).toMatch(/Quincho/);
    expect(out).toMatch(/conexi[oó]n/);
    expect(down).not.toHaveBeenCalled();
  });
  it('online but the download fails: Gemini still answers (without the block), never a crash', async () => {
    const calls = [];
    const api = vi.fn(geminiFetch((url, init) => { calls.push(String(init.body)); return geminiReply('Depende del terreno.'); }, () => Promise.reject(new Error('down'))));
    const out = await agent(api)(QUESTIONS[0], { lang: 'es' });
    expect(out).toBe('Depende del terreno.');
    expect(calls[0]).not.toContain('CUBRAX_WEATHER');
  });
  it('the static guardrail does not grow: the block is dynamic context only', () => {
    expect(CONSTRUCTION_GUARDRAIL).not.toContain('CUBRAX_WEATHER');
    expect(CONSTRUCTION_GUARDRAIL.trim().split(/\s+/).length).toBeLessThanOrEqual(180);
  });
});

describe('intent table + module hygiene', () => {
  it('the new ways of asking are weather intents (rain, wind, frost) and "qué día / cómo estará el domingo" too', () => {
    for (const q of ['qué día llueve', 'hay viento mañana', 'habrá helada', 'will it be windy', 'piove domani']) expect(detectCopilotIntent(q)?.intent, q).toBe('weather');
    for (const q of ['cuándo será la próxima lluvia', 'cuánto cemento necesito', 'cuánto tiempo falta']) expect(detectCopilotIntent(q)?.intent, q).not.toBe('weather');
  });
  it('the module is pure and compact: no imports, no JSX, no network, no clock', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/lib/copilotWeatherNlu.js'), 'utf8');
    expect(src).not.toMatch(/^\s*import\s/m);
    expect(src).not.toMatch(/fetch\(|Date\.now|new Date\(\)|localStorage|navigator|document\.|React|jsx/i);
    expect(src.split('\n').length).toBeLessThanOrEqual(225);
  });
  it('copilot.js only orchestrates: the weather words live in the module', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/lib/copilot.js'), 'utf8');
    expect(src).toContain("from './copilotWeatherNlu.js'");
    expect(src).not.toMatch(/const TEMPS_TEXT|function tempsSentence|function spanOf|const TEMP_WORDS|const SPAN_RE/);
  });
});
