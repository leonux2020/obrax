// Passive thermal prevention for the header of a project: the temperature at the work site, from open-meteo.com (free, no key).
// The city of the project is turned into coordinates with open-meteo's geocoding API (a saved GPS point wins and needs no lookup).
//
//  - Health rule: above 30 °C -> 'hot' (hydrate, rotate the crew); below 5 °C -> 'cold' (cover up). Anything else is 'ok' (grey, no alarm).
//  - Offline-first: every request has a short timeout; no signal / API down / garbage answer -> null and the indicator simply does not exist
//    (never an error message). The last good reading is cached in localStorage for 3 hours (and served without any request while fresh);
//    the card service (weatherService.js) also serves it as `stale` for up to 48 h when the network fails.
//  - The place is geocoded in cascade (geocodePlace): every locality of an address, with the market's country first and once more without it.
//  - analyzeWeatherAlerts: pure, offline rules that turn a reading (now + 7 days) into job / health alerts.
//  - Privacy: only a city name or rounded coordinates leave the device; no identifiers.

export const WEATHER_HOT = 30; // strictly above
export const WEATHER_COLD = 5; // strictly below
export const WEATHER_TTL_MS = 3 * 60 * 60 * 1000;
export const WEATHER_STALE_MS = 48 * 60 * 60 * 1000; // an expired reading is still better than an empty badge for two days
export const WEATHER_TIMEOUT_MS = 6000;
export const WEATHER_CACHE_KEY = 'cp.weather.v1';
export const GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';
export const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

/** 'hot' | 'cold' | 'ok' for a temperature in °C (null when it is not a believable number). */
export function weatherLevel(temp) {
  if (typeof temp !== 'number' || !Number.isFinite(temp) || temp < -90 || temp > 60) return null;
  if (temp > WEATHER_HOT) return 'hot';
  if (temp < WEATHER_COLD) return 'cold';
  return 'ok';
}

export const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;

const MAX_NAMES = 3;
// a segment that is a street / a number, not a locality ("Av. Prat 450", "Calle Larga", "Ruta 5 Sur")
const STREETISH = /\d|^(?:av|avda|avenida|calle|cl|pasaje|psje|pje|camino|ruta|via|viale|rua|street|st|road|rd|avenue|ave|strasse|straße)\b\.?/i;

/**
 * What to look up for a project: a saved GPS point ({ lat, lng }), else the city text with the country of the market as a filter.
 * "Av. Prat 450, Concepción, Chile" -> names ['Concepción', 'Chile']: the pieces between commas, streets and numbers left out when there is
 * a locality (they are only used when there is nothing else), at most 3, `name` = the first. null when there is nothing to look up.
 */
export function weatherPlace(project, regionCode = '') {
  const loc = project?.location;
  if (loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lng)) {
    const lat = round(loc.lat, 2);
    const lng = round(loc.lng, 2);
    return { key: `gps:${lat},${lng}`, lat, lng };
  }
  const parts = String(project?.cityOrRegion || '')
    .split(',')
    .map((x) => x.trim().slice(0, 80))
    .filter((x, i, all) => x.length >= 2 && all.indexOf(x) === i);
  const places = parts.filter((x) => !STREETISH.test(x));
  const names = (places.length ? places : parts).slice(0, MAX_NAMES);
  if (!names.length) return null;
  const country = /^[A-Za-z]{2}$/.test(regionCode) ? regionCode.toUpperCase() : '';
  return { key: `city:${names[0].toLowerCase()}|${country}`, name: names[0], names, country };
}

function readCache(storage) {
  try {
    const v = JSON.parse(storage?.getItem(WEATHER_CACHE_KEY) || 'null');
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function writeCache(storage, entry) {
  try {
    storage?.setItem(WEATHER_CACHE_KEY, JSON.stringify(entry));
  } catch {
    /* full or blocked storage: the reading is just not remembered */
  }
}

/** GET json with a hard timeout; null on ANY failure (offline, abort, non-2xx, not json). */
export async function getJson(fetchImpl, url, timeoutMs) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => ctl?.abort(), timeoutMs);
  try {
    const res = await Promise.race([
      fetchImpl(url, { signal: ctl?.signal, credentials: 'omit', referrerPolicy: 'no-referrer' }),
      new Promise((_, reject) => ctl?.signal?.addEventListener('abort', () => reject(new Error('timeout')))),
    ]);
    if (!res || !res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const believableCoords = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

/**
 * City -> { lat, lng } (unrounded) or null. Cascade: every name of the place with the market's country, then (once) every name again without it,
 * so a job outside the active market still resolves. At most 2 x 3 requests, in order, stopping at the first believable hit.
 */
export async function geocodePlace(place, { fetchImpl, timeoutMs = WEATHER_TIMEOUT_MS } = {}) {
  const names = Array.isArray(place?.names) && place.names.length ? place.names : place?.name ? [place.name] : [];
  for (const country of place?.country ? [place.country, ''] : ['']) {
    for (const name of names) {
      const q = new URLSearchParams({ name, count: '1', format: 'json' });
      if (country) q.set('countryCode', country);
      const geo = await getJson(fetchImpl, `${GEOCODE_URL}?${q}`, timeoutMs);
      const hit = Array.isArray(geo?.results) ? geo.results[0] : null;
      if (believableCoords(hit?.latitude, hit?.longitude)) return { lat: hit.latitude, lng: hit.longitude };
    }
  }
  return null;
}

/**
 * The current weather at the project's place, or null (hide the indicator).
 * Resolves `{ temp, level, at, cached }`. Never throws.
 */
export async function fetchWeather(place, { fetchImpl = globalThis.fetch, storage = globalThis.localStorage, now = Date.now(), timeoutMs = WEATHER_TIMEOUT_MS, online = true } = {}) {
  try {
    if (!place) return null;
    const cache = readCache(storage);
    const same = cache && cache.key === place.key;
    if (same && Number.isFinite(cache.temp) && now - cache.at >= 0 && now - cache.at < WEATHER_TTL_MS) {
      return { temp: cache.temp, level: weatherLevel(cache.temp), at: cache.at, cached: true };
    }
    if (!online || typeof fetchImpl !== 'function') return null;

    let { lat, lng } = place;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      if (same && Number.isFinite(cache.lat) && Number.isFinite(cache.lng)) {
        ({ lat, lng } = cache); // the city was already resolved: skip the geocoding call
      } else {
        const hit = await geocodePlace(place, { fetchImpl, timeoutMs });
        if (!hit) return null;
        lat = round(hit.lat, 3);
        lng = round(hit.lng, 3);
      }
    }

    const q = new URLSearchParams({ latitude: String(lat), longitude: String(lng), current: 'temperature_2m', timezone: 'auto' });
    const data = await getJson(fetchImpl, `${FORECAST_URL}?${q}`, timeoutMs);
    const temp = data?.current?.temperature_2m;
    if (weatherLevel(temp) === null) return null; // also rejects null / strings / out-of-range garbage
    writeCache(storage, { key: place.key, at: now, temp, lat, lng });
    return { temp, level: weatherLevel(temp), at: now, cached: false };
  } catch {
    return null;
  }
}

// ---- alerts ---------------------------------------------------------------------------------------------------------------------------
const num = (n) => (Number.isFinite(n) ? n : null);
const isThunder = (x) => x.sky === 'storm' || x.code === 95 || x.code === 96 || x.code === 99;
const upTo = (v, danger, warn) => (num(v) === null ? null : v >= danger ? 'danger' : v >= warn ? 'warn' : null); // high is bad (heat, wind)
const downTo = (v, danger, warn) => (num(v) === null ? null : v <= danger ? 'danger' : v <= warn ? 'warn' : null); // low is bad (frost)

// kind -> [severity, value] for one day-shaped reading. The ORDER of the kinds is the tie-break of the sorted alerts.
const RULES = {
  heat: (x) => [upTo(x.tMax, 36, 33), x.tMax], // heat stroke, concrete that sets too fast
  storm: (x) => [isThunder(x) ? 'danger' : null, num(x.code)],
  snow: (x) => [x.sky === 'snow' ? 'danger' : null, num(x.code)],
  frost: (x) => [downTo(x.tMin, 0, 2), x.tMin], // curing of concrete / mortar, falls
  wind: (x) => [upTo(x.windMax, 60, 45), x.windMax], // work at height, scaffolds, roofing
  rain: (x) => {
    const mm = num(x.rainMm);
    if (mm !== null && mm >= 15) return ['danger', mm];
    if (mm !== null && mm >= 5) return ['warn', mm];
    return [num(x.rainProb) !== null && x.rainProb >= 70 ? 'warn' : null, x.rainProb]; // concrete, paint, excavation
  },
};
const KINDS = Object.keys(RULES);
const SEVERITY = { danger: 2, warn: 1 };

/**
 * A reading `{ temp, sky, code?, wind, days: [{ date, code, sky, tMax, tMin, rainMm, rainProb, windMax }] }` -> `{ level: 'ok' | 'warn' | 'danger', alerts }`.
 * The current conditions count as day 0 (merged with the first forecast day when they share its date). Each alert is
 * `{ kind, severity, date, dayOffset, value, isToday }`, one per (kind, date) with the highest severity, sorted danger first, then the nearest day,
 * then heat / storm / snow / frost / wind / rain. Pure and offline; anything that is not a believable number is ignored.
 */
export function analyzeWeatherAlerts(weather) {
  const w = weather && typeof weather === 'object' ? weather : {};
  const days = (Array.isArray(w.days) ? w.days : []).filter((d) => d && typeof d === 'object');
  const slots = [{ x: { sky: w.sky, code: w.code, tMax: w.temp, tMin: w.temp, windMax: w.wind }, date: days[0]?.date ?? null, dayOffset: 0 }];
  days.forEach((d, i) => slots.push({ x: d, date: d.date ?? null, dayOffset: i }));
  const found = new Map();
  for (const { x, date, dayOffset } of slots) {
    for (const kind of KINDS) {
      const [severity, value] = RULES[kind](x);
      if (!severity) continue;
      const id = `${kind}|${date}`;
      if (!found.has(id) || SEVERITY[severity] > SEVERITY[found.get(id).severity]) found.set(id, { kind, severity, date, dayOffset, value: num(value), isToday: dayOffset === 0 });
    }
  }
  const alerts = [...found.values()].sort((a, b) => SEVERITY[b.severity] - SEVERITY[a.severity] || a.dayOffset - b.dayOffset || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
  return { level: alerts.length ? alerts[0].severity : 'ok', alerts };
}

// "when is the next rain?": what counts as the phenomenon on one day. Everything but rain is the very rule of analyzeWeatherAlerts (any severity); rain is more
// sensitive than an alert (a question about the next rain wants the first wet day, not the first one that stops the work): rainy / stormy sky, >= 2 mm or >= 50 %.
const EVENT_TESTS = {
  rain: (x) => x.sky === 'rain' || x.sky === 'storm' || (num(x.rainMm) !== null && x.rainMm >= 2) || (num(x.rainProb) !== null && x.rainProb >= 50),
  ...Object.fromEntries(['storm', 'snow', 'frost', 'heat', 'wind'].map((kind) => [kind, (x) => RULES[kind](x)[0] !== null])),
};
export const WEATHER_EVENTS = Object.freeze(Object.keys(EVENT_TESTS));

/**
 * The FIRST day of a forecast (`days`: the `{ date, code, sky, tMax, tMin, rainMm, rainProb, windMax }` of parseForecastDays, today first) that has the phenomenon asked:
 * 'rain' | 'storm' | 'snow' | 'frost' | 'heat' | 'wind'. `{ kind, date, dayOffset }` (dayOffset = the position in the list) or null (not in that forecast, an unknown kind, junk).
 * Pure and offline.
 */
export function findNextWeatherEvent(days, kind) {
  const test = typeof kind === 'string' && Object.prototype.hasOwnProperty.call(EVENT_TESTS, kind) ? EVENT_TESTS[kind] : null;
  if (!test) return null;
  const list = Array.isArray(days) ? days : [];
  for (let i = 0; i < list.length; i += 1) {
    const d = list[i];
    if (d && typeof d === 'object' && test(d)) return { kind, date: typeof d.date === 'string' ? d.date : null, dayOffset: i };
  }
  return null;
}

/**
 * A short, capitalized weekday ("Lun", "Mon", "Mar") for a 'YYYY-MM-DD' date in the language of the app, with Intl (no dependencies).
 * '' for anything that is not a real calendar date; an unknown language falls back to English. Never throws. (The date is read as UTC: the
 * forecast days are already the calendar days of the job's place.)
 */
export function weekdayShort(date, lang = 'es') {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof date === 'string' ? date : '');
  if (!m) return '';
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const when = new Date(Date.UTC(y, mo - 1, d));
  if (when.getUTCFullYear() !== y || when.getUTCMonth() !== mo - 1 || when.getUTCDate() !== d) return '';
  for (const locale of [typeof lang === 'string' && lang ? lang : 'en', 'en']) {
    try {
      const name = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(when).replace(/[.\s]/g, '').slice(0, 3);
      if (name) return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
    } catch {
      /* an invalid language tag: try the fallback */
    }
  }
  return '';
}

/** The alerts of `analyzeWeatherAlerts` -> `{ [date]: 'warn' | 'danger' }` (the worst of each day), to tint the days of a strip. */
export function alertLevelByDate(alerts) {
  const out = {};
  for (const a of Array.isArray(alerts) ? alerts : []) if (a?.date && out[a.date] !== 'danger') out[a.date] = a.severity;
  return out;
}
