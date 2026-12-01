// @vitest-environment happy-dom
// Lote 13A: (1) figures in natural words for the speaker (numberToSpokenWords + money / thousands in cleanTextForSpeech) and a smoother punctuation; (2) the 7-day forecast stays
// the default while `parseForecastDays(daily, maxDays)` and `fetchExtendedWeather` (16 days, on demand, own cache `cp.wxext.v1`) exist; (3) "when is the next rain?" is answered from the
// 7 cached days (0 ms, 0 fetch) and only when it is not there the agent looks up to 16 days — before Gemini, which is never called; offline it says so; (4) fluent local phrasing.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanTextForSpeech, numberToSpokenWords } from '../src/lib/copilotVoice.js';
import { COPILOT_SYSTEM_PROMPT, buildCopilotSystemPrompt, createGeminiCopilot, detectCopilotIntent, tryLocalCopilotAnswer } from '../src/lib/copilot.js';
import { findNextWeatherEvent, weatherPlace } from '../src/lib/weather.js';
import { CARD_WEATHER_KEY, EXTENDED_WEATHER_KEY, fetchCardWeather, fetchExtendedWeather, parseForecastDays, readCardWeather } from '../src/lib/weatherService.js';
import { newProject } from '../src/lib/projects.js';
import { isGemini, seedKey } from './helpers/gemini.js';

const read = (rel) => readFileSync(resolve(process.cwd(), rel), 'utf8');
const NOW = new Date(2026, 10, 11, 12, 0, 0).getTime(); // Wednesday 2026-11-11
const HOUR = 60 * 60 * 1000;

// ---- 1. numbers in words ------------------------------------------------------------------------------------------------------------------------
describe('numberToSpokenWords', () => {
  it('es: the real cases (cien / ciento, mil, un millón, apócope, y)', () => {
    const es = (n) => numberToSpokenWords(n, 'es');
    expect([0, 1, 15, 21, 31, 100, 101, 200, 999].map(es)).toEqual(['cero', 'uno', 'quince', 'veintiuno', 'treinta y uno', 'cien', 'ciento uno', 'doscientos', 'novecientos noventa y nueve']);
    expect([1000, 1500, 2000, 21000, 100000, 200000, 1000000, 2000000, 1200343].map(es)).toEqual([
      'mil', 'mil quinientos', 'dos mil', 'veintiún mil', 'cien mil', 'doscientos mil', 'un millón', 'dos millones', 'un millón doscientos mil trescientos cuarenta y tres',
    ]);
    expect(es(999_999_999)).toBe('novecientos noventa y nueve millones novecientos noventa y nueve mil novecientos noventa y nueve');
    expect(numberToSpokenWords(1500)).toBe('mil quinientos'); // es by default
  });
  it('it: one written word below the millions (millecinquecento, centottanta, ventitré)', () => {
    const it_ = (n) => numberToSpokenWords(n, 'it');
    expect([0, 3, 23, 28, 100, 101, 180, 1000, 1500, 21000, 1000000, 1200343].map(it_)).toEqual([
      'zero', 'tre', 'ventitré', 'ventotto', 'cento', 'centouno', 'centottanta', 'mille', 'millecinquecento', 'ventunomila', 'un milione', 'un milione duecentomilatrecentoquarantatré',
    ]);
    expect(it_(2500000)).toBe('due milioni cinquecentomila');
  });
  it('en: hundreds, thousands, millions and hyphens', () => {
    const en = (n) => numberToSpokenWords(n, 'en');
    expect([0, 100, 101, 1000, 1500, 21000, 1200343].map(en)).toEqual([
      'zero', 'one hundred', 'one hundred one', 'one thousand', 'one thousand five hundred', 'twenty-one thousand', 'one million two hundred thousand three hundred forty-three',
    ]);
  });
  it("anything that is not an integer in 0..999 999 999 (or a language it has) is '' and never throws", () => {
    for (const v of [-1, 1.5, '5', NaN, Infinity, 1e9, null, undefined, {}, []]) expect(numberToSpokenWords(v, 'es'), String(v)).toBe('');
    for (const lang of ['fr', 'de', 'pt', null, 5, {}]) expect(numberToSpokenWords(5, lang), String(lang)).toBe('');
  });
});

// ---- 2. money and thousands in cleanTextForSpeech ------------------------------------------------------------------------------------------------
describe('cleanTextForSpeech: money in words', () => {
  const es = (t) => cleanTextForSpeech(t, 'es');
  it('es: "$", "€" and codes, before or after the figure, with cents', () => {
    expect(es('$1.200.343')).toBe('un millón doscientos mil trescientos cuarenta y tres pesos');
    expect(es('$ 450.000')).toBe('cuatrocientos cincuenta mil pesos');
    expect(es('CLP 50.000')).toBe('cincuenta mil pesos');
    expect(es('50000 CLP')).toBe('cincuenta mil pesos');
    expect(es('€1.500')).toBe('mil quinientos euros');
    expect(es('€1.500,50')).toBe('mil quinientos euros con cincuenta centavos');
    expect(es('1.500 EUR')).toBe('mil quinientos euros');
    expect(es('USD 250')).toBe('doscientos cincuenta dólares');
    expect(es('€1')).toBe('un euro');
    expect(es('$21')).toBe('veintiún pesos');
    expect(es('€1.000.000')).toBe('un millón de euros');
    expect(es('1.500 €')).toBe('mil quinientos euros');
    expect(es('3,5 EUR')).toBe('tres euros con cincuenta centavos'); // one separator + 1-2 digits is a decimal
    expect(es('$12,05')).toBe('doce pesos con cinco centavos');
  });
  it('it and en: the same amounts in their language', () => {
    const it_ = (t) => cleanTextForSpeech(t, 'it');
    expect(it_('€1.500')).toBe('millecinquecento euro');
    expect(it_('€1.500,50')).toBe('millecinquecento euro e cinquanta centesimi');
    expect(it_('CLP 50.000')).toBe('cinquantamila pesos');
    expect(it_('USD 250')).toBe('duecentocinquanta dollari');
    expect(it_('€1.000.000')).toBe('un milione di euro');
    const en = (t) => cleanTextForSpeech(t, 'en');
    expect(en('€1.500')).toBe('one thousand five hundred euros');
    expect(en('$1,500.50')).toBe('one thousand five hundred dollars and fifty cents');
    expect(en('USD 250')).toBe('two hundred fifty dollars');
    expect(en('50000 CLP')).toBe('fifty thousand pesos');
  });
  it('inside a sentence, with the units and the end of the sentence intact', () => {
    expect(es('La losa cuesta $3.000. Quedan €1.500,50 de saldo')).toBe('La losa cuesta tres mil pesos. Quedan mil quinientos euros con cincuenta centavos de saldo');
    expect(es('20 m² por 50000 CLP')).toBe('20 metros cuadrados por cincuenta mil pesos');
  });
  it('"$" is ambiguous in Italian and stays as typed; without a language nothing changes (legacy)', () => {
    expect(cleanTextForSpeech('**Speso:** $3.000', 'it')).toBe('Speso: $3.000');
    expect(cleanTextForSpeech('Gastado: $3.000')).toBe('Gastado: $3.000');
    expect(cleanTextForSpeech('50000 CLP y 30 EUR', 'fr')).toBe('50000 CLP y 30 EUR'); // fr has no spoken words: untouched
  });
  it('dates, versions, decimals, percentages and hours are NOT money (nor thousands)', () => {
    for (const t of ['12/05/2026', '12.05.2026', 'Entrega 10/100/2026', '85%', 'Avance 85 %', 'versión 2.5.1', 'Usa 3,5 sacos', 'Hora 12:30', 'Humedad 1.200 %', 'un 12,5 % más']) {
      expect(cleanTextForSpeech(t, 'es'), t).toBe(t);
    }
    expect(cleanTextForSpeech('Salud 100/100 en 5 m²', 'es')).toBe('Salud 100% en 5 metros cuadrados');
  });
  it('out of range or malformed amounts are left alone (never a wrong figure)', () => {
    expect(es('$9.999.999.999')).toBe('$9.999.999.999');
    expect(es('€1.500,500')).toBe('€1.500,500');
    expect(es('$')).toBe('$');
    for (const bad of [null, undefined, 5, {}]) expect(cleanTextForSpeech(bad, 'es')).toBe('');
  });
});

describe('cleanTextForSpeech: thousands outside money and smoother punctuation', () => {
  it('thousand separators are read as a number, in the notation of the language', () => {
    expect(cleanTextForSpeech('Hay 1.200 sacos', 'es')).toBe('Hay mil doscientos sacos');
    expect(cleanTextForSpeech('Losa de 1.200 m²', 'es')).toBe('Losa de mil doscientos metros cuadrados');
    expect(cleanTextForSpeech('Servono 12.500 mattoni', 'it')).toBe('Servono dodicimilacinquecento mattoni');
    expect(cleanTextForSpeech('We need 1,200 bags', 'en')).toBe('We need one thousand two hundred bags');
    expect(cleanTextForSpeech('Hay 1.200 sacos', 'xx')).toBe('Hay 1.200 sacos');
  });
  it('a phrase + colon + figure becomes a comma; one-word labels, links and times keep theirs', () => {
    expect(cleanTextForSpeech('Salud de la obra: 80 %', 'es')).toBe('Salud de la obra, 80 %');
    expect(cleanTextForSpeech('Project health: 80 %', 'en')).toBe('Project health, 80 %');
    expect(cleanTextForSpeech('Resumen. Total del mes: 5 sacos', 'es')).toBe('Resumen. Total del mes, 5 sacos');
    expect(cleanTextForSpeech('Gastado: 5 sacos', 'es')).toBe('Gastado: 5 sacos');
    expect(cleanTextForSpeech('Mira https://x.cl/a ahora', 'es')).toBe('Mira https://x.cl/a ahora');
    expect(cleanTextForSpeech('Salud de la obra: 80 %', undefined)).toBe('Salud de la obra: 80 %'); // legacy
  });
  it('long dashes and middle dots become a comma; many line breaks become one clean pause', () => {
    expect(cleanTextForSpeech('Casa Silva — llueve mañana', 'es')).toBe('Casa Silva, llueve mañana');
    expect(cleanTextForSpeech('Grúa · hoy · listo', 'es')).toBe('Grúa, hoy, listo');
    expect(cleanTextForSpeech('Primero\n\n\n\nSegundo', 'es')).toBe('Primero. Segundo');
    expect(cleanTextForSpeech('Casa Silva —\nllueve', 'es')).toBe('Casa Silva, llueve');
  });
  it('adds no dependency: copilotVoice.js still imports only copilot.js', () => {
    expect([...read('src/lib/copilotVoice.js').matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1])).toEqual(['./copilot.js']);
  });
});

// ---- 3. weather: fixtures --------------------------------------------------------------------------------------------------------------------------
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
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), raw: m };
};
/** A fake Open-Meteo: `over` = the forecast by day index (the same for 7 and 16 days); every request is recorded. */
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
      return json({ results: [{ latitude: -33.45, longitude: -70.66 }] });
    }
    const days = Number(new URL(u).searchParams.get('forecast_days'));
    calls.forecast.push(days);
    return json({ current: { temperature_2m: 22, weather_code: 0, wind_speed_10m: 10, is_day: 1 }, daily: dailyOf(days, over) });
  });
  fn.calls = calls;
  return fn;
};
const mk = (name, extra = {}) => ({ ...newProject({ regionCode: 'CL', name, cityOrRegion: 'Santiago', startDate: '2026-11-01', endDate: '2027-01-01', now: NOW }), ...extra });
const SILVA = mk('Casa Silva');
const TEMUCO = mk('Casa Temuco', { cityOrRegion: 'Temuco' });
const PLACE = weatherPlace(SILVA, 'CL');
const seedCards = (storage, over = {}) => fetchCardWeather(PLACE, { fetchImpl: wxApi(over), storage, now: NOW });
const RAIN = { weather_code: 61, precipitation_sum: 8, precipitation_probability_max: 90 };

// ---- 4. weather.js / weatherService.js ------------------------------------------------------------------------------------------------------------
describe('findNextWeatherEvent (pure, offline)', () => {
  const days = (over = {}, n = 16) => parseForecastDays(dailyOf(n, over), n);
  it('rain: a rainy / stormy sky, >= 2 mm or >= 50 %; the first day wins and it says where it is', () => {
    expect(findNextWeatherEvent(days({ 3: RAIN, 5: RAIN }), 'rain')).toEqual({ kind: 'rain', date: DATES16[3], dayOffset: 3 });
    expect(findNextWeatherEvent(days({ 2: { weather_code: 80 } }), 'rain')).toMatchObject({ dayOffset: 2 }); // sky rain
    expect(findNextWeatherEvent(days({ 1: { weather_code: 95 } }), 'rain')).toMatchObject({ dayOffset: 1 }); // sky storm
    expect(findNextWeatherEvent(days({ 4: { precipitation_sum: 2 } }), 'rain')).toMatchObject({ dayOffset: 4 });
    expect(findNextWeatherEvent(days({ 4: { precipitation_sum: 1.9 } }), 'rain')).toBeNull();
    expect(findNextWeatherEvent(days({ 6: { precipitation_probability_max: 50 } }), 'rain')).toMatchObject({ dayOffset: 6 });
    expect(findNextWeatherEvent(days({ 6: { precipitation_probability_max: 49 } }), 'rain')).toBeNull();
    expect(findNextWeatherEvent(days(), 'rain')).toBeNull();
  });
  it('storm, snow, frost, heat and wind use the very thresholds of analyzeWeatherAlerts', () => {
    expect(findNextWeatherEvent(days({ 2: { weather_code: 96 } }), 'storm')).toMatchObject({ kind: 'storm', dayOffset: 2 });
    expect(findNextWeatherEvent(days({ 3: { weather_code: 73 } }), 'snow')).toMatchObject({ dayOffset: 3 });
    expect(findNextWeatherEvent(days({ 4: { temperature_2m_min: 2 } }), 'frost')).toMatchObject({ dayOffset: 4 });
    expect(findNextWeatherEvent(days({ 4: { temperature_2m_min: 3 } }), 'frost')).toBeNull();
    expect(findNextWeatherEvent(days({ 5: { temperature_2m_max: 33 } }), 'heat')).toMatchObject({ dayOffset: 5 });
    expect(findNextWeatherEvent(days({ 5: { temperature_2m_max: 32 } }), 'heat')).toBeNull();
    expect(findNextWeatherEvent(days({ 9: { wind_speed_10m_max: 45 } }), 'wind')).toMatchObject({ dayOffset: 9, date: DATES16[9] });
    expect(findNextWeatherEvent(days({ 9: { wind_speed_10m_max: 44 } }), 'wind')).toBeNull();
  });
  it('an unknown kind and junk are null, never a throw', () => {
    for (const kind of ['fog', '', null, undefined, 5, 'toString', '__proto__']) expect(findNextWeatherEvent(days({ 0: RAIN }), kind), String(kind)).toBeNull();
    for (const d of [null, undefined, 'x', 5, {}, [null, 5, 'x'], [{}]]) expect(findNextWeatherEvent(d, 'rain'), String(d)).toBeNull();
  });
});

describe('parseForecastDays(daily, maxDays) and fetchExtendedWeather', () => {
  it('7 days by default (nothing changes for the cards); more only when asked', () => {
    expect(parseForecastDays(dailyOf(16))).toHaveLength(7);
    expect(parseForecastDays(dailyOf(16), 16)).toHaveLength(16);
    expect(parseForecastDays(dailyOf(16), 10)).toHaveLength(10);
    expect(parseForecastDays(dailyOf(5), 16)).toHaveLength(5);
    for (const bad of [null, 5, 'x', [], {}]) expect(parseForecastDays(bad, 16)).toEqual([]);
  });
  it('asks Open-Meteo for 16 days ONCE, caches 3 h in cp.wxext.v1 and never touches the cards cache', async () => {
    const storage = memory();
    const api = wxApi({ 9: RAIN });
    const first = await fetchExtendedWeather(PLACE, { fetchImpl: api, storage, now: NOW });
    expect(first).toMatchObject({ cached: false, at: NOW });
    expect(first.days).toHaveLength(16);
    expect(api.calls.forecast).toEqual([16]);
    expect(api.calls.geocode).toBe(1);
    expect(storage.getItem(CARD_WEATHER_KEY)).toBeNull(); // the 7-day cards are untouched
    expect(Object.keys(JSON.parse(storage.getItem(EXTENDED_WEATHER_KEY)))).toEqual([PLACE.key]);
    const again = await fetchExtendedWeather(PLACE, { fetchImpl: api, storage, now: NOW + 2 * HOUR });
    expect(again).toMatchObject({ cached: true });
    expect(again.days).toHaveLength(16);
    expect(api.calls.forecast).toEqual([16]); // no new request
    const later = await fetchExtendedWeather(PLACE, { fetchImpl: api, storage, now: NOW + 3 * HOUR + 1 });
    expect(later.cached).toBe(false);
    expect(api.calls.forecast).toEqual([16, 16]);
    expect(api.calls.geocode).toBe(1); // the place was already resolved
  });
  it('reuses the coordinates a card already resolved (no geocoding) and a saved GPS point needs none', async () => {
    const storage = memory();
    await seedCards(storage);
    const api = wxApi();
    expect((await fetchExtendedWeather(PLACE, { fetchImpl: api, storage, now: NOW })).days).toHaveLength(16);
    expect(api.calls.geocode).toBe(0);
    const gps = weatherPlace({ location: { lat: -33.45, lng: -70.66 } }, 'CL');
    const api2 = wxApi();
    expect((await fetchExtendedWeather(gps, { fetchImpl: api2, storage: memory(), now: NOW })).days).toHaveLength(16);
    expect(api2.calls.geocode).toBe(0);
  });
  it('the 7-day card reading and the 16-day one are independent (the card still has 7 days)', async () => {
    const storage = memory();
    await fetchExtendedWeather(PLACE, { fetchImpl: wxApi(), storage, now: NOW });
    expect(readCardWeather(PLACE, { storage, now: NOW })).toBeNull(); // nothing leaked into the cards
    await seedCards(storage);
    expect(readCardWeather(PLACE, { storage, now: NOW }).days).toHaveLength(7);
  });
  it('offline, a failure, a timeout or garbage: null, cleanly', async () => {
    const api = wxApi();
    expect(await fetchExtendedWeather(PLACE, { fetchImpl: api, storage: memory(), now: NOW, online: false })).toBeNull();
    expect(api).not.toHaveBeenCalled();
    expect(await fetchExtendedWeather(PLACE, { fetchImpl: vi.fn(() => { throw new Error('NETWORK'); }), storage: memory(), now: NOW })).toBeNull();
    expect(await fetchExtendedWeather(PLACE, { fetchImpl: vi.fn(() => Promise.reject(new Error('down'))), storage: memory(), now: NOW })).toBeNull();
    expect(await fetchExtendedWeather(PLACE, { fetchImpl: vi.fn(() => json({ daily: 'junk' })), storage: memory(), now: NOW })).toBeNull();
    expect(await fetchExtendedWeather(PLACE, { fetchImpl: vi.fn(() => json({}, false)), storage: memory(), now: NOW })).toBeNull();
    expect(await fetchExtendedWeather(PLACE, { fetchImpl: vi.fn(() => new Promise(() => {})), storage: memory(), now: NOW, timeoutMs: 20 })).toBeNull();
    expect(await fetchExtendedWeather(null, { fetchImpl: api })).toBeNull();
    expect(await fetchExtendedWeather(PLACE, { fetchImpl: null, storage: memory(), now: NOW })).toBeNull();
    expect(await fetchExtendedWeather(PLACE, { fetchImpl: wxApi(), storage: { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('full'); } }, now: NOW })).toMatchObject({ cached: false });
  });
});

// ---- 5. the question, on the device and in the agent ----------------------------------------------------------------------------------------------
describe("the 'nextwx' intent", () => {
  it('es / it / en: "when / next" + the phenomenon (and nothing else)', () => {
    for (const q of ['¿cuándo será la próxima lluvia en Casa Silva?', 'cuándo llueve en Casa Silva', 'próxima tormenta', 'cuándo hay heladas', 'cuándo viene el calor', 'próximo viento fuerte']) expect(detectCopilotIntent(q)?.intent, q).toBe('nextwx');
    for (const q of ['quando piove', 'prossima pioggia a Casa Silva', 'quando arriva il temporale']) expect(detectCopilotIntent(q)).toMatchObject({ intent: 'nextwx', lang: 'it' });
    for (const q of ['next rain', 'when will it rain at Casa Silva', 'when is the next storm', 'when will it snow']) expect(detectCopilotIntent(q)).toMatchObject({ intent: 'nextwx', lang: 'en' });
    expect(detectCopilotIntent('cómo viene el clima')?.intent).toBe('weather'); // the 7-day status: its own weather-only intent (never mixed with the alerts)
    for (const q of ['cuándo llegó el cemento', 'anota que mañana llueve', 'cuánto gasté', 'hola']) expect(detectCopilotIntent(q), q).toBeNull();
  });
});

describe('next rain: 7 cached days first (0 ms, 0 fetch), then up to 16 days, before Gemini', () => {
  let storage;
  beforeEach(() => {
    seedKey(null); // no Gemini key at all: nothing here may need it
    storage = memory();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  });
  afterEach(() => {
    delete globalThis.fetch;
    delete navigator.onLine;
  });
  const scopeOf = (o = {}) => ({ project: SILVA, projects: [SILVA], weatherStorage: storage, ...o });
  const agent = (api, o = {}) => createGeminiCopilot({ fetchImpl: api, getLocalScope: () => scopeOf(o.scope), now: () => NOW, ...o.agent });
  const Q = '¿cuándo será la próxima lluvia en Casa Silva?';

  it('rain inside the cached 7 days: answered at once, from the cache, with the exact day and 0 fetch', async () => {
    await seedCards(storage, { 3: RAIN });
    const api = wxApi({ 3: RAIN });
    const t0 = Date.now();
    const out = await agent(api)(Q, { lang: 'es' });
    expect(out).toBe('El pronóstico marca lluvia el sábado en Casa Silva.'); // Saturday 14
    expect(Date.now() - t0).toBeLessThan(100);
    expect(api).not.toHaveBeenCalled();
    const sync = tryLocalCopilotAnswer(Q, { ...scopeOf(), now: NOW, lang: 'es' });
    expect(sync).toEqual({ handled: true, source: 'local', text: 'El pronóstico marca lluvia el sábado en Casa Silva.' }); // no pending: nothing more to look up
  });
  it('today and tomorrow are said as such; the other phenomena speak their own word; it / en answer in their language', async () => {
    await seedCards(storage, { 0: RAIN, 1: { weather_code: 95 }, 2: { temperature_2m_min: 1 }, 4: { wind_speed_10m_max: 50 } });
    const ask = (q, lang = 'es') => tryLocalCopilotAnswer(q, { ...scopeOf(), now: NOW, lang }).text;
    expect(ask('cuándo llueve en Casa Silva')).toBe('El pronóstico marca lluvia hoy en Casa Silva.');
    expect(ask('próxima tormenta')).toBe('El pronóstico marca tormenta eléctrica mañana en Casa Silva.');
    expect(ask('cuándo hay heladas')).toBe('El pronóstico marca heladas el viernes en Casa Silva.');
    expect(ask('próximo viento fuerte')).toBe('El pronóstico marca viento fuerte el domingo en Casa Silva.');
    expect(ask('quando piove a Casa Silva', 'es')).toBe('Le previsioni indicano pioggia oggi a Casa Silva.');
    expect(ask('next rain', 'es')).toBe('The forecast shows rain today at Casa Silva.');
  });
  it('NOT in the 7 days: the agent asks for 16 days (one request, no Gemini) and says the exact date', async () => {
    await seedCards(storage); // a calm week
    const api = wxApi({ 9: RAIN }); // Friday 20
    const out = await agent(api)(Q, { lang: 'es' });
    expect(out).toBe('El pronóstico marca lluvia el 20 de noviembre en Casa Silva.');
    expect(api.calls.forecast).toEqual([16]);
    expect(api.calls.geocode).toBe(0);
    expect(api.calls.gemini).toBe(0);
    expect(JSON.parse(storage.getItem(CARD_WEATHER_KEY))[PLACE.key].days).toHaveLength(7); // the card keeps its 7 days
    // the second question is answered from the 16-day cache: no new request
    expect(await agent(api)('cuándo llueve en Casa Silva', { lang: 'es' })).toBe('El pronóstico marca lluvia el 20 de noviembre en Casa Silva.');
    expect(api.calls.forecast).toEqual([16]);
  });
  it('not even in 16 days: it says so, with the number of days', async () => {
    await seedCards(storage);
    const api = wxApi();
    expect(await agent(api)(Q, { lang: 'es' })).toBe('No se ve lluvia en los próximos 16 días en Casa Silva.');
    expect(await agent(api)('quando piove a Casa Silva', { lang: 'es' })).toBe('Non si vede pioggia nei prossimi 16 giorni a Casa Silva.');
    expect(await agent(api)('when will it rain at Casa Silva', { lang: 'es' })).toBe('No rain is showing in the next 16 days at Casa Silva.');
    expect(api.calls.forecast).toEqual([16]);
  });
  it('no saved forecast at all: the 16-day lookup answers directly (a day within the first week too)', async () => {
    const api = wxApi({ 2: RAIN });
    expect(await agent(api)(Q, { lang: 'es' })).toBe('El pronóstico marca lluvia el viernes en Casa Silva.');
    expect(api.calls.forecast).toEqual([16]);
    expect(api.calls.gemini).toBe(0);
  });
  it('OFFLINE with a saved week and no rain in it: it says it checked the 7 saved days and cannot look further', async () => {
    await seedCards(storage);
    const down = vi.fn(() => { throw new Error('NETWORK'); });
    expect(await agent(down)(Q, { lang: 'es' })).toBe('No veo lluvia en los 7 días guardados de Casa Silva, y sin conexión no puedo mirar más allá.');
    expect(await agent(down)('quando piove a Casa Silva', { lang: 'es' })).toBe('Non vedo pioggia nei 7 giorni salvati per Casa Silva e senza connessione non posso guardare oltre.');
    expect(await agent(down)('next rain', { lang: 'es' })).toBe("I don't see rain in the 7 saved days for Casa Silva, and I'm offline so I can't look further.");
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const api = wxApi({ 9: RAIN });
    expect(await agent(api)(Q, { lang: 'es' })).toBe('No veo lluvia en los 7 días guardados de Casa Silva, y sin conexión no puedo mirar más allá.');
    expect(api).not.toHaveBeenCalled(); // the device says it is offline: no request is even tried
  });
  it('OFFLINE and nothing saved: the honest "not saved yet" sentence (never an invented forecast)', async () => {
    const down = vi.fn(() => { throw new Error('NETWORK'); });
    expect(await agent(down)(Q, { lang: 'es' })).toBe('Todavía no tengo el clima guardado; ábrelo con conexión para verlo.');
  });
  it('the sync answer (tryLocalCopilotAnswer) never fetches: it says what it has and leaves the rest to the agent', async () => {
    await seedCards(storage);
    const api = wxApi();
    globalThis.fetch = api;
    const sync = tryLocalCopilotAnswer(Q, { ...scopeOf(), now: NOW, lang: 'es' });
    expect(sync).toMatchObject({ handled: true, source: 'local', text: 'No veo lluvia en los 7 días guardados de Casa Silva, y sin conexión no puedo mirar más allá.', pending: { type: 'extended', kind: 'rain', projectId: SILVA.id } });
    expect(api).not.toHaveBeenCalled();
  });
  it('which job? with several jobs and none open or named it asks; a named job wins over the open one', async () => {
    const asked = tryLocalCopilotAnswer('cuándo llueve', { project: null, projects: [SILVA, TEMUCO], now: NOW, lang: 'es', weatherStorage: storage });
    expect(asked).toEqual({ handled: true, source: 'local', text: 'Dime de qué obra quieres saber el clima.' });
    await fetchCardWeather(weatherPlace(TEMUCO, 'CL'), { fetchImpl: wxApi({ 1: RAIN }), storage, now: NOW });
    const named = tryLocalCopilotAnswer('cuándo llueve en Casa Temuco', { project: SILVA, projects: [SILVA, TEMUCO], now: NOW, lang: 'es', weatherStorage: storage });
    expect(named.text).toBe('El pronóstico marca lluvia mañana en Casa Temuco.');
  });
  it('junk and a missing scope never throw', async () => {
    for (const o of [{ project: null, projects: [] }, { project: 'x', projects: 5 }, { project: {}, projects: [null] }]) {
      expect(() => tryLocalCopilotAnswer(Q, { ...o, now: NOW, weatherStorage: storage })).not.toThrow();
    }
    const out = await createGeminiCopilot({ fetchImpl: wxApi(), now: () => NOW, getLocalScope: () => null, getActionScope: () => null })(Q, { lang: 'es' }).catch((e) => e.code);
    expect(out).toBe('no_key'); // without a scope it is not a local question: it goes on to Gemini (no key here)
  });
  it('7-day status ("cómo está el tiempo en Casa Silva"): the cache first; with nothing saved and a network it refreshes ONCE through fetchCardWeather', async () => {
    const api = wxApi({ 3: { temperature_2m_max: 38 } });
    const out = await agent(api)('cómo está el tiempo en Casa Silva', { lang: 'es' });
    expect(out).toBe('Ojo con calor extremo el sábado en Casa Silva.');
    expect(api.calls.forecast).toEqual([7]); // the card reading: 7 days
    expect(api.calls.gemini).toBe(0);
    const again = await agent(api)('clima esta semana', { lang: 'es' });
    expect(again).toBe('Ojo con calor extremo el sábado en Casa Silva.');
    expect(api.calls.forecast).toEqual([7]); // from the cache now: 0 requests
    const calm = memory();
    const api2 = wxApi();
    expect(await agent(api2, { scope: { weatherStorage: calm } })('clima esta semana', { lang: 'es' })).toBe('En Casa Silva, hoy mínima de 12 y máxima de 22 grados; en los próximos 7 días, entre 12 y 22 grados.'); // 14D: a calm week speaks its temperatures
    expect(api2.calls.forecast).toEqual([7]);
  });
  it('7-day status offline with nothing saved: the honest sentence, no loop of retries', async () => {
    const down = vi.fn(() => { throw new Error('NETWORK'); });
    expect(await agent(down)('cómo está el tiempo en Casa Silva', { lang: 'es' })).toBe('Todavía no tengo el clima guardado; ábrelo con conexión para verlo.');
    expect(down.mock.calls.length).toBeLessThanOrEqual(2); // one geocoding try + one forecast try at most, once
  });
  it('a cached 7-day status costs 0 requests', async () => {
    await seedCards(storage, { 2: RAIN });
    const api = wxApi();
    expect(await agent(api)('cómo está el tiempo en Casa Silva', { lang: 'es' })).toMatch(/^Ojo con lluvia el viernes en Casa Silva/);
    expect(api).not.toHaveBeenCalled();
  });
});

// ---- 5b. strict weather routing: a weather question is ONLY about the weather ---------------------------------------------------------------------------
describe("the 'weather' intent: every way to ask (es / it / en; present, future, conditional)", () => {
  it('es / it / en: the phrasings of the field map to the weather intent, in the language they were said in', () => {
    const es = ['¿cómo sería el tiempo para el proyecto Dany?', '¿cómo estará el clima en Dany?', 'qué tiempo hará en la obra Dany', 'cómo viene el clima', 'pronóstico del proyecto Dany', 'cómo vendrá el tiempo mañana', 'cómo está el tiempo en Dany', 'clima de la obra Dany'];
    const it = ['che tempo farà a Dany', 'come sarà il meteo', 'come sarebbe il tempo per il cantiere Dany', 'previsioni per il progetto Dany', 'meteo del cantiere Dany'];
    const en = ['what will the weather be at Dany', 'what would the weather be like for the project Dany', 'weather forecast for Dany', 'how is the weather', 'how will the weather be at the job Dany'];
    for (const q of es) expect(detectCopilotIntent(q), q).toEqual({ intent: 'weather', lang: 'es' });
    for (const q of it) expect(detectCopilotIntent(q), q).toEqual({ intent: 'weather', lang: 'it' });
    for (const q of en) expect(detectCopilotIntent(q), q).toEqual({ intent: 'weather', lang: 'en' });
  });
  it('other uses of "tiempo" are NOT weather, and the general alerts keep their own intent', () => {
    for (const q of ['cuánto tiempo falta para terminar el proyecto Dany', 'tiempo de entrega del proyecto', 'cuánto tiempo llevo en esta obra', 'qué tiempo tarda el hormigón']) expect(detectCopilotIntent(q)?.intent, q).not.toBe('weather');
    for (const q of ['¿qué alertas hay?', '¿hay algún problema?', 'novedades críticas', 'any alerts', 'allerte']) expect(detectCopilotIntent(q)?.intent, q).toBe('alerts');
  });
});

describe('a weather question never carries budget, payments, expenses or health (with or without a forecast, a place or a network)', () => {
  const MONEY = /presupuest|pagos?\b|pagad|gastad|gasto|salud|saldo|cobr|caja|budget|payments?|spent|health|balance|preventiv|pagament|speso|salute/i;
  const hot = { 3: { temperature_2m_max: 38 } };
  let storage;
  beforeEach(() => {
    seedKey(null); // no Gemini key: reaching Gemini would throw no_key, and that is a failure of the routing
    storage = memory();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  });
  afterEach(() => {
    delete globalThis.fetch;
    delete navigator.onLine;
  });
  // a job with money moving (so a leak would be visible): a quote, expenses and an advance
  const rich = (name, extra = {}) => mk(name, { expenses: [{ id: 'e1', concept: 'Cemento', amount: 90000, date: '2026-11-05' }], advances: [{ id: 'a1', amount: 30000, date: '2026-11-04' }], ...extra });
  const DANY = rich('Dany');
  const NOPLACE = rich('Dany', { cityOrRegion: '' });
  const agent = (api, scope) => createGeminiCopilot({ fetchImpl: api, getLocalScope: () => ({ project: DANY, projects: [DANY, SILVA], weatherStorage: storage, budget: 100000, ...scope }), now: () => NOW });
  const QUESTIONS = ['¿cómo sería el tiempo para el proyecto Dany?', '¿cómo estará el clima en Dany?', 'pronóstico del proyecto Dany'];

  it('with a saved forecast: the weather of that job only, 0 requests, Gemini never called — open job or not', async () => {
    await seedCards(storage, hot); // Santiago: the place of Dany
    for (const scope of [{}, { project: null }, { project: SILVA }]) {
      for (const q of QUESTIONS) {
        const api = wxApi();
        const out = await agent(api, scope)(q, { lang: 'es' });
        expect(out, `${q} ${JSON.stringify(Object.keys(scope))}`).toBe('Ojo con calor extremo el sábado en Dany.');
        expect(out).not.toMatch(MONEY);
        expect(api).not.toHaveBeenCalled();
      }
    }
  });
  it('a calm forecast is one sentence of temperatures, about the weather only', async () => {
    await seedCards(storage);
    const out = await agent(wxApi())('¿cómo sería el tiempo para el proyecto Dany?', { lang: 'es' });
    expect(out).toBe('En Dany, hoy mínima de 12 y máxima de 22 grados; en los próximos 7 días, entre 12 y 22 grados.'); // 14D: figures, still only weather
    expect(out).not.toMatch(MONEY);
  });
  it('online with nothing saved: ONE refresh of the forecast, then the weather answer (never the figures of the job)', async () => {
    const api = wxApi(hot);
    for (const q of QUESTIONS) {
      const out = await agent(api, { weatherStorage: memory() })(q, { lang: 'es' });
      expect(out, q).toBe('Ojo con calor extremo el sábado en Dany.');
      expect(out).not.toMatch(MONEY);
    }
    expect(api.calls.gemini).toBe(0);
  });
  it('offline (no network, nothing saved): one honest sentence about the missing weather — no Gemini, no figures', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const down = vi.fn(() => { throw new Error('NETWORK'); });
    for (const q of QUESTIONS) {
      const out = await agent(down, { weatherStorage: memory() })(q, { lang: 'es' });
      expect(out, q).toBe('Todavía no tengo el clima guardado; ábrelo con conexión para verlo.');
      expect(out).not.toMatch(MONEY);
    }
    expect(down).not.toHaveBeenCalled();
    const sync = tryLocalCopilotAnswer(QUESTIONS[0], { project: DANY, projects: [DANY], now: NOW, lang: 'es', weatherStorage: memory(), budget: 100000 });
    expect(sync.text).not.toMatch(MONEY);
    expect(sync.text.split('\n')).toHaveLength(1);
  });
  it('a failing network with nothing saved keeps that one sentence too (never falls to Gemini)', async () => {
    const down = vi.fn(() => { throw new Error('NETWORK'); });
    const out = await agent(down, { weatherStorage: memory() })(QUESTIONS[0], { lang: 'es' });
    expect(out).toBe('Todavía no tengo el clima guardado; ábrelo con conexión para verlo.');
  });
  it('the job has no place (no location, no city): ONE sentence about the missing place, no request at all, no figures', async () => {
    const api = wxApi(hot);
    for (const q of QUESTIONS) {
      const out = await agent(api, { project: NOPLACE, projects: [NOPLACE, SILVA], weatherStorage: memory() })(q, { lang: 'es' });
      expect(out, q).toBe('No tengo la ubicación de Dany; añade la ciudad para ver el clima.');
      expect(out).not.toMatch(MONEY);
    }
    expect(api).not.toHaveBeenCalled();
    const named = await agent(api, { project: SILVA, projects: [NOPLACE, SILVA], weatherStorage: memory() })('¿cómo sería el tiempo para el proyecto Dany?', { lang: 'es' });
    expect(named).toBe('No tengo la ubicación de Dany; añade la ciudad para ver el clima.'); // the NAMED job, not the open one
    expect(await agent(api, { project: NOPLACE, projects: [NOPLACE], weatherStorage: memory() })('how will the weather be at Dany', { lang: 'en' })).toBe('I don\'t have a location for Dany; add the city to see the weather.');
    expect(await agent(api, { project: NOPLACE, projects: [NOPLACE], weatherStorage: memory() })('che tempo farà a Dany', { lang: 'it' })).toBe('Non ho la posizione di Dany; aggiungi la città per vedere il meteo.');
    expect(api).not.toHaveBeenCalled();
  });
  it('a job that does not exist: one sentence, not the weather of another job and not Gemini', async () => {
    await seedCards(storage, hot);
    const out = await agent(wxApi())('¿cómo sería el tiempo para el proyecto Pedro?', { lang: 'es' });
    expect(out).toBe('No encuentro la obra «Pedro».');
    expect(out).not.toMatch(MONEY);
  });
  it('only the weather words of the question decide: a client / money word in the name does not send it to the figures', async () => {
    await seedCards(storage, hot);
    const out = await agent(wxApi())('pronóstico del proyecto Dany para el cliente', { lang: 'es' });
    expect(out).toBe('Ojo con calor extremo el sábado en Dany.');
  });
  it('it / en answer in their language, in the future and the conditional', async () => {
    await seedCards(storage, hot);
    const ask = (q, lang) => tryLocalCopilotAnswer(q, { project: null, projects: [DANY], now: NOW, lang, weatherStorage: storage, budget: 100000 }).text;
    expect(ask('che tempo farà a Dany', 'it')).toBe('Attenzione: caldo estremo sabato a Dany.');
    expect(ask('come sarebbe il meteo per il progetto Dany', 'it')).toBe('Attenzione: caldo estremo sabato a Dany.');
    expect(ask('what will the weather be at Dany', 'en')).toBe('Watch out for extreme heat on Saturday at Dany.');
    expect(ask('what would the weather be like for the project Dany', 'en')).toBe('Watch out for extreme heat on Saturday at Dany.');
    expect(ask('weather forecast for Dany', 'en')).not.toMatch(MONEY);
  });
  it('without an open job and with only the action scope the weather question is still local (never Gemini)', async () => {
    await seedCards(storage, hot);
    const out = await createGeminiCopilot({ fetchImpl: wxApi(), getLocalScope: () => null, getActionScope: () => ({ projects: [DANY], reminders: [], activeProjectId: '', weatherStorage: storage }), now: () => NOW })(QUESTIONS[0], { lang: 'es' });
    expect(out).toBe('Ojo con calor extremo el sábado en Dany.');
  });
  it('the general alerts keep working: budget + weather + overdue, as before', () => {
    const over = rich('Dany', { expenses: [{ id: 'e1', concept: 'Cemento', amount: 150000, date: '2026-11-05' }] });
    const out = tryLocalCopilotAnswer('¿qué alertas hay?', { project: over, projects: [over], now: NOW, lang: 'es', weatherStorage: memory(), budget: 100000 });
    expect(out.handled).toBe(true);
    expect(out.text).toMatch(/Dany/);
    expect(tryLocalCopilotAnswer('¿hay algún problema?', { project: null, projects: [DANY], now: NOW, lang: 'es', weatherStorage: memory() }).handled).toBe(true);
  });
});

describe('the strict-focus directive travels in the system prompt', () => {
  it('buildCopilotSystemPrompt: answer exactly what was asked; no budget / payments / balance / status summaries unless asked', () => {
    for (const q of ['¿cómo sería el tiempo para el proyecto Dany?', 'cuánto cemento necesito para 20 m2', '']) {
      const text = buildCopilotSystemPrompt('<CUBRAX_DATA>{}</CUBRAX_DATA>', q).map((p) => p.text).join('\n');
      expect(text, q).toMatch(/Responde SOLO lo que se pregunta/);
      expect(text, q).toMatch(/presupuesto, pagos, saldo ni (el )?estado del proyecto/);
    }
  });
  it('and the base prompt no longer pushes a financial summary into every answer', () => {
    expect(COPILOT_SYSTEM_PROMPT).not.toMatch(/^- Muestra de dónde sale el número clave.*Prioriza margen/m);
    expect(COPILOT_SYSTEM_PROMPT).toMatch(/Si te piden (un )?an[aá]lisis financiero/);
  });
});

// ---- 6. fluent local phrasing -----------------------------------------------------------------------------------------------------------------------
describe('local answers: less telegraphic, still every figure and every locked label', () => {
  const spent = [{ id: 'e1ab', at: NOW - 1000, supplier: 'S', description: 'Cemento', category: 'material', amount: 3000 }];
  const job = mk('Casa Silva', { expenses: spent });
  const ask = (q, o = {}) => tryLocalCopilotAnswer(q, { project: job, projects: [job], budget: 10000, now: NOW, lang: 'es', ...o });
  const first = (r) => r.text.split('\n')[0];

  it('spent and budget read like a sentence', () => {
    expect(first(ask('¿Cuánto llevo gastado?'))).toMatch(/^Gastado: .*3\.000, el 30 % del presupuesto$/);
    expect(first(ask('how much have I spent so far?'))).toMatch(/^Spent: .*3,000.*, 30 % of the budget$|^Spent: .*3\.000.*, 30 % of the budget$/);
    expect(first(ask('quanto ho speso finora?'))).toMatch(/^Speso: .*3\.000.*, il 30 % del budget$/);
    expect(first(ask('¿Cuánto presupuesto queda?'))).toMatch(/^Presupuesto de .*10\.000.*; te quedan .*7\.000.*\.$/);
    expect(first(ask('¿Cuánto presupuesto me queda?', { budget: 2000 }))).toMatch(/^Presupuesto de .*2\.000.*, excedido en .*1\.000.*\.$/);
  });
  it('the pace speaks in words: no "/día", no "~", no middle dot', () => {
    const r = ask('¿Cuál es mi ritmo de gasto?');
    expect(first(r)).toMatch(/^Ritmo de gasto: unos .*al día; el presupuesto alcanza para unos \d+ días\.$/);
    expect(r.text).not.toMatch(/[·~]|\/día/);
    expect(first(ask('ritmo de gasto', { budget: 2000 }))).toMatch(/agotado/i);
    expect(first(ask('ritmo di spesa'))).toMatch(/^Ritmo: circa .* al giorno; il budget basta per circa \d+ giorni\.$/);
    expect(first(ask('what is my burn rate?'))).toMatch(/^Spending pace: about .* a day; the budget lasts about \d+ days\.$/);
  });
  it('the locked labels stay (health / top) and the health factors no longer use a middle dot', () => {
    expect(first(ask('¿Cómo está la salud de esta obra?'))).toMatch(/^Salud de la obra: \d+ % \(/);
    expect(ask('¿Cuál es el gasto más grande?').text.split('\n')[0]).toMatch(/^Mayor gasto: Cemento, .*3\.000.*, /);
    for (const q of ['¿Cuánto llevo gastado y cómo está la salud de la obra?', '¿Cuál es mi ritmo de gasto?', 'estado de la obra', '¿Cuánto presupuesto queda?']) expect(ask(q).text, q).not.toMatch(/·/);
  });
  it('spoken, a local answer has no digit-by-digit figures: "Salud de la obra, 30 %" and money in words', () => {
    const t = cleanTextForSpeech(first(ask('¿Cuánto presupuesto queda?')), 'es');
    expect(t).toMatch(/^Presupuesto de diez mil pesos; te quedan siete mil pesos\.$/);
    expect(cleanTextForSpeech(first(ask('¿Cómo está la salud de esta obra?')), 'es')).toMatch(/^Salud de la obra, \d+ % \(/);
  });
});
