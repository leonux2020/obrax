// @vitest-environment node
// Lote 12W-1: the weather engine, hardened. ONE request brings the current conditions AND 7 days; the city is geocoded in cascade (every
// segment of an address, then once more without the market's country); a reading that expired is served as `stale` for 48 h when the
// network fails; and `analyzeWeatherAlerts` turns it all into deterministic job / health alerts. Everything is offline-testable.
import { describe, it, expect, vi } from 'vitest';
import { CARD_WEATHER_KEY, FORECAST_DAYS, fetchCardWeather, parseForecastDays, readCardWeather } from '../src/lib/weatherService.js';
import { WEATHER_STALE_MS, WEATHER_TIMEOUT_MS, WEATHER_TTL_MS, analyzeWeatherAlerts, fetchWeather, geocodePlace, weatherPlace } from '../src/lib/weather.js';

const HOUR = 60 * 60 * 1000;
const memory = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m };
};
const json = (body, ok = true) => Promise.resolve({ ok, json: () => Promise.resolve(body) });
const GEO = 'https://geocoding-api.open-meteo.com/v1/search';
const FORECAST = 'https://api.open-meteo.com/v1/forecast';

/** n days of daily data starting 2026-11-30 (arrays, as Open-Meteo sends them). */
const daily = (n = 7, over = {}) => {
  const time = Array.from({ length: n }, (_, i) => (i === 0 ? '2026-11-30' : `2026-12-${String(i).padStart(2, '0')}`));
  return {
    time,
    weather_code: time.map(() => 3),
    temperature_2m_max: time.map((_, i) => 20 + i),
    temperature_2m_min: time.map((_, i) => 10 + i),
    precipitation_sum: time.map((_, i) => i),
    precipitation_probability_max: time.map((_, i) => i * 10),
    wind_speed_10m_max: time.map((_, i) => 15 + i),
    ...over,
  };
};

/** A fake Open-Meteo. `geoFor(name, countryCode)` -> a hit or null. */
const api = ({ temp = 24, code = 0, wind = 10, dailyData, geoFor } = {}) =>
  vi.fn((url) => {
    const u = new URL(String(url));
    if (String(url).startsWith(GEO)) {
      const hit = geoFor ? geoFor(u.searchParams.get('name'), u.searchParams.get('countryCode')) : { latitude: -33.45, longitude: -70.66 };
      return json(hit ? { results: [hit] } : {});
    }
    if (String(url).startsWith(FORECAST)) return json({ current: { temperature_2m: temp, weather_code: code, wind_speed_10m: wind, is_day: 1 }, ...(dailyData ? { daily: dailyData } : {}) });
    return json({}, false);
  });
const santiago = () => weatherPlace({ cityOrRegion: 'Santiago' }, 'CL');

describe('constants of the hardened engine', () => {
  it('3 h fresh, 48 h stale, 6 s network timeout, 7 forecast days', () => {
    expect(WEATHER_TTL_MS).toBe(3 * HOUR);
    expect(WEATHER_STALE_MS).toBe(48 * HOUR);
    expect(WEATHER_TIMEOUT_MS).toBe(6000);
    expect(FORECAST_DAYS).toBe(7);
  });
});

describe('7-day forecast in the SAME single request', () => {
  it('asks for current + daily + forecast_days=7 in ONE forecast call (a GPS place: exactly one request)', async () => {
    const fetchImpl = api({ dailyData: daily(7) });
    const gps = weatherPlace({ location: { lat: -33.45, lng: -70.66 } }, 'CL');
    const out = await fetchCardWeather(gps, { fetchImpl, storage: memory(), now: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const q = new URL(String(fetchImpl.mock.calls[0][0])).searchParams;
    expect(q.get('current')).toBe('temperature_2m,weather_code,wind_speed_10m,is_day');
    expect(q.get('daily')).toBe('weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max');
    expect(q.get('forecast_days')).toBe('7');
    expect(q.get('timezone')).toBe('auto');
    expect(out.days).toHaveLength(7);
  });

  it('normalizes each day: { date, code, sky, tMax, tMin, rainMm, rainProb, windMax }', async () => {
    const d = daily(7, { weather_code: [0, 2, 3, 61, 73, 95, 45] });
    const out = await fetchCardWeather(santiago(), { fetchImpl: api({ dailyData: d }), storage: memory(), now: 1 });
    expect(out.days[0]).toEqual({ date: '2026-11-30', code: 0, sky: 'clear', tMax: 20, tMin: 10, rainMm: 0, rainProb: 0, windMax: 15 });
    expect(out.days[3]).toEqual({ date: '2026-12-03', code: 61, sky: 'rain', tMax: 23, tMin: 13, rainMm: 3, rainProb: 30, windMax: 18 });
    expect(out.days.map((x) => x.sky)).toEqual(['clear', 'partly', 'cloud', 'rain', 'snow', 'storm', 'fog']);
  });

  it('keeps at most 7 days; fewer are fine; the cache remembers them (a fresh read has the days, no request)', async () => {
    const storage = memory();
    const long = await fetchCardWeather(santiago(), { fetchImpl: api({ dailyData: daily(10) }), storage, now: 1 });
    expect(long.days).toHaveLength(7);
    expect(parseForecastDays(daily(10))).toHaveLength(7); // the parser itself caps it (the stored copy is capped again on read)
    const fetchImpl = vi.fn();
    const again = await fetchCardWeather(santiago(), { fetchImpl, storage, now: 2 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(again).toMatchObject({ cached: true, stale: false });
    expect(again.days).toEqual(long.days);
    expect(readCardWeather(santiago(), { storage, now: 3 }).days).toEqual(long.days);
    expect((await fetchCardWeather(weatherPlace({ cityOrRegion: 'Roma' }, 'IT'), { fetchImpl: api({ dailyData: daily(3) }), storage, now: 1 })).days).toHaveLength(3);
  });

  it('backwards compatible: an answer WITHOUT `daily` (old mock) gives days: [] and the rest of the reading intact', async () => {
    const out = await fetchCardWeather(santiago(), { fetchImpl: api({ temp: 31, code: 3, wind: 42 }), storage: memory(), now: 1 });
    expect(out).toMatchObject({ temp: 31, sky: 'cloud', wind: 42, windAlert: true, cached: false, stale: false, days: [] });
    for (const bad of [null, 5, 'x', [], {}, { time: 'nope' }, { time: [] }]) expect(parseForecastDays(bad), String(bad)).toEqual([]);
  });

  it('garbage inside `daily` becomes null fields, never an exception; a day without a valid date is dropped', () => {
    const days = parseForecastDays({
      time: ['2026-11-30', 'mañana', '2026-12-02'],
      weather_code: ['x', 1, 99999],
      temperature_2m_max: [999, 20, null],
      temperature_2m_min: [-500, 5, undefined],
      precipitation_sum: [-3, 2, 'a'],
      precipitation_probability_max: [150, 40, NaN],
      wind_speed_10m_max: [Infinity, 9, 500],
    });
    expect(days).toHaveLength(2);
    expect(days[0]).toEqual({ date: '2026-11-30', code: null, sky: null, tMax: null, tMin: null, rainMm: null, rainProb: null, windMax: null });
    expect(days[1]).toEqual({ date: '2026-12-02', code: null, sky: null, tMax: null, tMin: null, rainMm: null, rainProb: null, windMax: null });
  });

  it('the current reading exposes its WMO code and its alerts (a heat wave today is a danger)', async () => {
    const out = await fetchCardWeather(santiago(), { fetchImpl: api({ temp: 38, code: 95 }), storage: memory(), now: 1 });
    expect(out.code).toBe(95);
    expect(out.alerts.level).toBe('danger');
    expect(out.alerts.alerts.map((a) => a.kind).sort()).toEqual(['heat', 'storm']);
  });
});

describe('cascade geocoding', () => {
  it('weatherPlace: street / number segments are ignored when there is a locality; the first locality names the place', () => {
    const p = weatherPlace({ cityOrRegion: 'Av. Prat 450, Concepción, Chile' }, 'CL');
    expect(p.names).toEqual(['Concepción', 'Chile']);
    expect(p).toMatchObject({ name: 'Concepción', country: 'CL', key: 'city:concepción|CL' });
    expect(weatherPlace({ cityOrRegion: 'Av. Prat 450, Concepción' }, 'CL').names).toEqual(['Concepción']);
    expect(weatherPlace({ cityOrRegion: 'Calle Larga 12, 4030, Valdivia' }, 'CL').names).toEqual(['Valdivia']);
    expect(weatherPlace({ cityOrRegion: 'Santiago, RM' }, 'CL')).toMatchObject({ name: 'Santiago', names: ['Santiago', 'RM'], key: 'city:santiago|CL' });
    expect(weatherPlace({ cityOrRegion: 'Av. Prat 450' }, 'CL').names).toEqual(['Av. Prat 450']); // only a street: it is all there is
    expect(weatherPlace({ cityOrRegion: '450, 12' }, 'CL').names).toEqual(['450', '12']);
    expect(weatherPlace({ cityOrRegion: ' , ,x, Ñuñoa ,, ' }, 'CL').names).toEqual(['Ñuñoa']); // empty and 1-letter pieces are noise
    expect(weatherPlace({ cityOrRegion: 'Temuco, Lota, Coronel, Arauco, Cañete' }, 'CL').names).toEqual(['Temuco', 'Lota', 'Coronel']); // never an avalanche of requests
    expect(weatherPlace({ cityOrRegion: ',' }, 'CL')).toBeNull();
    expect(weatherPlace({ cityOrRegion: 'Santiago' }, 'zzz')).toMatchObject({ country: '' });
  });

  it('"Av. Prat 450, Concepción" resolves through the locality (the street is never searched)', async () => {
    const geoFor = (name) => (name === 'Concepción' ? { latitude: -36.83, longitude: -73.05 } : null);
    const fetchImpl = api({ geoFor });
    const out = await fetchCardWeather(weatherPlace({ cityOrRegion: 'Av. Prat 450, Concepción' }, 'CL'), { fetchImpl, storage: memory(), now: 1 });
    expect(out).toMatchObject({ temp: 24 });
    const geoCalls = fetchImpl.mock.calls.map((c) => new URL(String(c[0]))).filter((u) => String(u).startsWith(GEO));
    expect(geoCalls.map((u) => u.searchParams.get('name'))).toEqual(['Concepción']);
    expect(new URL(String(fetchImpl.mock.calls.at(-1)[0])).searchParams.get('latitude')).toBe('-36.83');
  });

  it('a segment that fails passes the baton to the next one (with the market country first)', async () => {
    const geoFor = (name, cc) => (name === 'Concepción' && cc === 'CL' ? { latitude: -36.83, longitude: -73.05 } : null);
    const fetchImpl = api({ geoFor });
    const place = weatherPlace({ cityOrRegion: 'Fundo El Roble, Concepción' }, 'CL');
    expect(await fetchCardWeather(place, { fetchImpl, storage: memory(), now: 1 })).toMatchObject({ temp: 24 });
    const names = fetchImpl.mock.calls.map((c) => new URL(String(c[0]))).filter((u) => String(u).startsWith(GEO)).map((u) => [u.searchParams.get('name'), u.searchParams.get('countryCode')]);
    expect(names).toEqual([['Fundo El Roble', 'CL'], ['Concepción', 'CL']]);
  });

  it('a foreign city retries ONCE without countryCode before giving up', async () => {
    const geoFor = (name, cc) => (name === 'Lisboa' && !cc ? { latitude: 38.72, longitude: -9.14 } : null);
    const fetchImpl = api({ geoFor });
    const out = await fetchCardWeather(weatherPlace({ cityOrRegion: 'Lisboa' }, 'CL'), { fetchImpl, storage: memory(), now: 1 });
    expect(out).toMatchObject({ temp: 24 });
    const geo = fetchImpl.mock.calls.map((c) => new URL(String(c[0]))).filter((u) => String(u).startsWith(GEO));
    expect(geo.map((u) => u.searchParams.get('countryCode'))).toEqual(['CL', null]);
    expect(new URL(String(fetchImpl.mock.calls.at(-1)[0])).searchParams.get('longitude')).toBe('-9.14');
  });

  it('nothing found anywhere: null, bounded requests; a market without country skips the retry', async () => {
    const fetchImpl = api({ geoFor: () => null });
    expect(await fetchCardWeather(weatherPlace({ cityOrRegion: 'Zzzz' }, 'CL'), { fetchImpl, storage: memory(), now: 1 })).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2); // with country, then without: no more
    const noCountry = api({ geoFor: () => null });
    expect(await fetchCardWeather(weatherPlace({ cityOrRegion: 'Zzzz' }, ''), { fetchImpl: noCountry, storage: memory(), now: 1 })).toBeNull();
    expect(noCountry).toHaveBeenCalledTimes(1);
    expect(await geocodePlace(null, { fetchImpl: vi.fn() })).toBeNull();
    expect(await geocodePlace({ names: [] }, { fetchImpl: vi.fn() })).toBeNull();
    const absurd = api({ geoFor: () => ({ latitude: 999, longitude: 5 }) });
    expect(await geocodePlace(weatherPlace({ cityOrRegion: 'Lima' }, 'PE'), { fetchImpl: absurd })).toBeNull(); // not believable coordinates
  });

  it('the resolved coordinates are cached: after the TTL only the forecast is asked (and they survive a failed forecast)', async () => {
    const storage = memory();
    const place = weatherPlace({ cityOrRegion: 'Fundo El Roble, Concepción' }, 'CL');
    const geoFor = (name) => (name === 'Concepción' ? { latitude: -36.83, longitude: -73.05 } : null);
    await fetchCardWeather(place, { fetchImpl: api({ geoFor }), storage, now: 1 });
    const later = api({ geoFor });
    await fetchCardWeather(place, { fetchImpl: later, storage, now: 1 + WEATHER_TTL_MS + 1 });
    expect(later).toHaveBeenCalledTimes(1);
    expect(String(later.mock.calls[0][0]).startsWith(FORECAST)).toBe(true);

    const fresh = memory();
    const geoOnly = vi.fn((url) => (String(url).startsWith(GEO) ? json({ results: [{ latitude: 10.5, longitude: -66.9 }] }) : json({}, false)));
    const caracas = weatherPlace({ cityOrRegion: 'Caracas' }, 'VE');
    expect(await fetchCardWeather(caracas, { fetchImpl: geoOnly, storage: fresh, now: 5 })).toBeNull(); // the forecast failed...
    expect(JSON.parse(fresh.getItem(CARD_WEATHER_KEY))[caracas.key]).toMatchObject({ lat: 10.5, lng: -66.9 }); // ...but the place is remembered
    expect(readCardWeather(caracas, { storage: fresh, now: 6 })).toBeNull(); // and a coordinates-only record is NOT a reading
    const next = api();
    await fetchCardWeather(caracas, { fetchImpl: next, storage: fresh, now: 7 });
    expect(next).toHaveBeenCalledTimes(1); // no second geocoding
  });

  it('the header chip (fetchWeather) uses the same cascade', async () => {
    const geoFor = (name) => (name === 'Concepción' ? { latitude: -36.83, longitude: -73.05 } : null);
    const base = api({ geoFor, temp: 31 });
    const out = await fetchWeather(weatherPlace({ cityOrRegion: 'Fundo El Roble, Concepción' }, 'CL'), { fetchImpl: base, storage: memory(), now: 1 });
    expect(out).toMatchObject({ temp: 31, level: 'hot' });
    const foreign = api({ geoFor: (n, cc) => (!cc ? { latitude: 38.7, longitude: -9.1 } : null) });
    expect(await fetchWeather(weatherPlace({ cityOrRegion: 'Lisboa' }, 'CL'), { fetchImpl: foreign, storage: memory(), now: 1 })).toMatchObject({ cached: false });
  });
});

describe('stale fallback: 48 hours of degraded service', () => {
  const seeded = async (extra = {}) => {
    const storage = memory();
    await fetchCardWeather(santiago(), { fetchImpl: api({ temp: 27, code: 3, wind: 12, dailyData: daily(7) }), storage, now: 1000 });
    return { storage, ...extra };
  };
  const failures = {
    'network error': () => Promise.reject(new TypeError('Failed to fetch')),
    'HTTP error': () => json({}, false),
    'garbage': () => json({ current: { temperature_2m: 999 } }),
    'timeout': (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
  };

  it('fresh (< 3 h): the cache, no request, stale: false', async () => {
    const { storage } = await seeded();
    const fetchImpl = vi.fn();
    expect(await fetchCardWeather(santiago(), { fetchImpl, storage, now: 1000 + WEATHER_TTL_MS - 1 })).toMatchObject({ temp: 27, cached: true, stale: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  for (const [name, fetchImpl] of Object.entries(failures)) {
    it(`10 h old + ${name}: the saved reading comes back marked stale (never null)`, async () => {
      const { storage } = await seeded();
      const out = await fetchCardWeather(santiago(), { fetchImpl, storage, now: 1000 + 10 * HOUR, timeoutMs: 30 });
      expect(out).toMatchObject({ temp: 27, sky: 'cloud', cached: true, stale: true, at: 1000 });
      expect(out.days).toHaveLength(7);
    });
  }

  it('10 h old + offline (the browser says so): stale, with no request at all', async () => {
    const { storage } = await seeded();
    const fetchImpl = vi.fn();
    expect(await fetchCardWeather(santiago(), { fetchImpl, storage, now: 1000 + 10 * HOUR, online: false })).toMatchObject({ temp: 27, stale: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('a failed refresh does not erase the reading: it stays stale-available, and a good refresh makes it fresh again', async () => {
    const { storage } = await seeded();
    await fetchCardWeather(santiago(), { fetchImpl: failures['network error'], storage, now: 1000 + 10 * HOUR });
    expect(await fetchCardWeather(santiago(), { fetchImpl: failures['HTTP error'], storage, now: 1000 + 20 * HOUR })).toMatchObject({ temp: 27, stale: true });
    const back = await fetchCardWeather(santiago(), { fetchImpl: api({ temp: 15 }), storage, now: 1000 + 21 * HOUR });
    expect(back).toMatchObject({ temp: 15, cached: false, stale: false });
  });

  it('the limit: 48 h minus 1 ms is still served; 48 h and more is discarded (null)', async () => {
    const { storage } = await seeded();
    const down = failures['network error'];
    expect(await fetchCardWeather(santiago(), { fetchImpl: down, storage, now: 1000 + WEATHER_STALE_MS - 1 })).toMatchObject({ temp: 27, stale: true });
    expect(await fetchCardWeather(santiago(), { fetchImpl: down, storage, now: 1000 + WEATHER_STALE_MS })).toBeNull();
    expect(await fetchCardWeather(santiago(), { fetchImpl: down, storage, now: 1000 + 72 * HOUR, online: false })).toBeNull();
  });

  it('only for the same place; a clock that went backwards or a record without a temperature gives null', async () => {
    const { storage } = await seeded();
    const rome = weatherPlace({ cityOrRegion: 'Roma' }, 'IT');
    expect(await fetchCardWeather(rome, { fetchImpl: failures['network error'], storage, now: 1000 + 10 * HOUR })).toBeNull();
    expect(await fetchCardWeather(santiago(), { fetchImpl: failures['network error'], storage, now: 10 })).toBeNull(); // now < at
    const broken = memory();
    broken.setItem(CARD_WEATHER_KEY, JSON.stringify({ [santiago().key]: { at: 1000, temp: 'caliente' } }));
    expect(await fetchCardWeather(santiago(), { fetchImpl: failures['network error'], storage: broken, now: 1000 + 10 * HOUR })).toBeNull();
    const junk = memory();
    junk.setItem(CARD_WEATHER_KEY, '{nope');
    expect(await fetchCardWeather(santiago(), { fetchImpl: failures['network error'], storage: junk, now: 5 })).toBeNull();
  });

  it('the synchronous read stays FRESH-only (the first render never shows an old reading as if it were new)', async () => {
    const { storage } = await seeded();
    expect(readCardWeather(santiago(), { storage, now: 1000 + 10 * HOUR })).toBeNull();
  });
});

describe('analyzeWeatherAlerts: deterministic job and health alerts', () => {
  const day = (over = {}, i = 0) => ({ date: `2026-12-0${i + 1}`, code: 3, sky: 'cloud', tMax: 22, tMin: 12, rainMm: 0, rainProb: 0, windMax: 10, ...over });
  const week = (overs = {}) => Array.from({ length: 7 }, (_, i) => day(overs[i] || {}, i));
  const only = (w, kind) => analyzeWeatherAlerts(w).alerts.filter((a) => a.kind === kind);

  it('a calm week is ok; junk in, ok out (never an exception)', () => {
    expect(analyzeWeatherAlerts({ temp: 20, sky: 'clear', wind: 10, days: week() })).toEqual({ level: 'ok', alerts: [] });
    for (const bad of [undefined, null, 5, 'x', [], {}, { days: 'x' }, { days: [null, 3, 'a'] }, { temp: 'hot', wind: {}, days: [{ tMax: NaN, tMin: Infinity }] }]) {
      expect(analyzeWeatherAlerts(bad), String(bad)).toEqual({ level: 'ok', alerts: [] });
    }
  });

  it('heat: >= 33 warn, >= 36 danger (current reading and any day)', () => {
    expect(only({ temp: 32.9, days: [] }, 'heat')).toEqual([]);
    expect(only({ temp: 33, days: [] }, 'heat')[0]).toMatchObject({ kind: 'heat', severity: 'warn', value: 33, isToday: true, dayOffset: 0 });
    expect(only({ temp: 35.9, days: [] }, 'heat')[0].severity).toBe('warn');
    expect(only({ temp: 36, days: [] }, 'heat')[0].severity).toBe('danger');
    expect(only({ temp: 20, days: week({ 3: { tMax: 33 } }) }, 'heat')[0]).toMatchObject({ severity: 'warn', date: '2026-12-04', dayOffset: 3, isToday: false, value: 33 });
    expect(only({ temp: 20, days: week({ 6: { tMax: 40 } }) }, 'heat')[0]).toMatchObject({ severity: 'danger', dayOffset: 6, value: 40 });
  });

  it('storm: sky storm or WMO 95 / 96 / 99 is a danger; 80 / 94 are not', () => {
    expect(only({ temp: 20, sky: 'storm', days: [] }, 'storm')[0]).toMatchObject({ severity: 'danger', isToday: true });
    for (const code of [95, 96, 99]) expect(only({ temp: 20, days: week({ 2: { code, sky: null } }) }, 'storm')[0], String(code)).toMatchObject({ severity: 'danger', dayOffset: 2, value: code });
    expect(only({ temp: 20, code: 96, days: [] }, 'storm')).toHaveLength(1);
    expect(only({ temp: 20, days: week({ 2: { code: 80, sky: 'rain' }, 3: { code: 94, sky: null } }) }, 'storm')).toEqual([]);
  });

  it('snow: sky snow is a danger', () => {
    expect(only({ temp: 1, sky: 'snow', days: [] }, 'snow')[0]).toMatchObject({ severity: 'danger', isToday: true });
    expect(only({ temp: 5, days: week({ 5: { sky: 'snow', code: 73 } }) }, 'snow')[0]).toMatchObject({ severity: 'danger', dayOffset: 5, date: '2026-12-06' });
    expect(only({ temp: 5, days: week({ 1: { sky: 'rain' } }) }, 'snow')).toEqual([]);
  });

  it('frost: tMin <= 2 warn, <= 0 danger (the current temperature counts too)', () => {
    expect(only({ temp: 2.1, days: [] }, 'frost')).toEqual([]);
    expect(only({ temp: 2, days: [] }, 'frost')[0]).toMatchObject({ severity: 'warn', value: 2 });
    expect(only({ temp: 0, days: [] }, 'frost')[0]).toMatchObject({ severity: 'danger', value: 0 });
    expect(only({ temp: -4, days: [] }, 'frost')[0].severity).toBe('danger');
    expect(only({ temp: 15, days: week({ 4: { tMin: 1 } }) }, 'frost')[0]).toMatchObject({ severity: 'warn', dayOffset: 4, value: 1 });
    expect(only({ temp: 15, days: week({ 1: { tMin: -0.1 } }) }, 'frost')[0]).toMatchObject({ severity: 'danger', dayOffset: 1 });
  });

  it('wind: >= 45 warn, >= 60 danger (current wind and the day max)', () => {
    expect(only({ temp: 20, wind: 44.9, days: [] }, 'wind')).toEqual([]);
    expect(only({ temp: 20, wind: 45, days: [] }, 'wind')[0]).toMatchObject({ severity: 'warn', value: 45, isToday: true });
    expect(only({ temp: 20, wind: 60, days: [] }, 'wind')[0].severity).toBe('danger');
    expect(only({ temp: 20, days: week({ 2: { windMax: 59.9 } }) }, 'wind')[0]).toMatchObject({ severity: 'warn', dayOffset: 2 });
    expect(only({ temp: 20, days: week({ 2: { windMax: 75 } }) }, 'wind')[0]).toMatchObject({ severity: 'danger', value: 75 });
  });

  it('rain: >= 5 mm or >= 70 % warn, >= 15 mm danger (a day only; the current reading has no millimetres)', () => {
    expect(only({ temp: 20, days: week({ 1: { rainMm: 4.9, rainProb: 69 } }) }, 'rain')).toEqual([]);
    expect(only({ temp: 20, days: week({ 1: { rainMm: 5 } }) }, 'rain')[0]).toMatchObject({ severity: 'warn', value: 5, dayOffset: 1 });
    expect(only({ temp: 20, days: week({ 1: { rainMm: 1, rainProb: 70 } }) }, 'rain')[0]).toMatchObject({ severity: 'warn', value: 70 });
    expect(only({ temp: 20, days: week({ 4: { rainMm: 15 } }) }, 'rain')[0]).toMatchObject({ severity: 'danger', value: 15, dayOffset: 4 });
    expect(only({ temp: 20, days: week({ 4: { rainMm: 30, rainProb: 100 } }) }, 'rain')[0]).toMatchObject({ severity: 'danger', value: 30 });
    expect(only({ temp: 20, sky: 'rain', days: [] }, 'rain')).toEqual([]);
  });

  it('every alert carries { kind, severity, date, dayOffset, value, isToday }; only offset 0 is today', () => {
    const { alerts } = analyzeWeatherAlerts({ temp: 20, days: week({ 0: { tMax: 37 }, 2: { windMax: 50 } }) });
    for (const a of alerts) expect(Object.keys(a).sort()).toEqual(['date', 'dayOffset', 'isToday', 'kind', 'severity', 'value']);
    expect(alerts.find((a) => a.kind === 'heat')).toMatchObject({ date: '2026-12-01', dayOffset: 0, isToday: true });
    expect(alerts.find((a) => a.kind === 'wind')).toMatchObject({ date: '2026-12-03', dayOffset: 2, isToday: false });
  });

  it('dedupes by (kind, date) keeping the highest severity: the current reading and today are ONE alert', () => {
    const w = { temp: 34, days: week({ 0: { tMax: 37 } }) }; // now warn, today's max danger -> one danger
    const heat = only(w, 'heat');
    expect(heat).toHaveLength(1);
    expect(heat[0]).toMatchObject({ severity: 'danger', date: '2026-12-01', value: 37, isToday: true });
    const reverse = only({ temp: 38, days: week({ 0: { tMax: 34 } }) }, 'heat'); // now danger, today's max warn -> still one danger
    expect(reverse).toHaveLength(1);
    expect(reverse[0]).toMatchObject({ severity: 'danger', value: 38 });
    const twoDays = only({ temp: 20, days: week({ 1: { tMax: 34 }, 2: { tMax: 34 } }) }, 'heat');
    expect(twoDays.map((a) => a.date)).toEqual(['2026-12-02', '2026-12-03']); // different dates stay
  });

  it('orders danger before warn, then the nearest day first, then a fixed kind order; level is the worst', () => {
    const w = {
      temp: 20,
      days: week({
        0: { windMax: 50 }, // warn today
        1: { rainMm: 6 }, // warn tomorrow
        2: { tMax: 37, tMin: 0 }, // danger heat + danger frost, day 2
        5: { code: 95, sky: 'storm' }, // danger, day 5
        3: { sky: 'snow' }, // danger, day 3
      }),
    };
    const { level, alerts } = analyzeWeatherAlerts(w);
    expect(level).toBe('danger');
    expect(alerts.map((a) => `${a.severity}:${a.kind}@${a.dayOffset}`)).toEqual(['danger:heat@2', 'danger:frost@2', 'danger:snow@3', 'danger:storm@5', 'warn:wind@0', 'warn:rain@1']);
    expect(analyzeWeatherAlerts({ temp: 20, days: week({ 3: { rainProb: 80 } }) })).toMatchObject({ level: 'warn' });
    expect(analyzeWeatherAlerts({ temp: 20, wind: 50, days: [] }).alerts).toHaveLength(1);
  });

  it('is pure: it does not touch its input', () => {
    const w = { temp: 37, sky: 'storm', wind: 70, days: week({ 1: { tMin: -2 } }) };
    const copy = JSON.parse(JSON.stringify(w));
    analyzeWeatherAlerts(w);
    expect(w).toEqual(copy);
  });
});
