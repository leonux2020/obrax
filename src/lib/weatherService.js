// Environmental awareness of the Dashboard: temperature, sky and a CONDITIONAL wind warning for every project card.
//
// Passive by design (the same rules as lib/weather.js, which feeds the thermal chip of the project header):
//  - open-meteo.com, free, no key. The place is the saved GPS point or the city text (geocoded once, in cascade; the coordinates are cached).
//  - ONE forecast request brings the current conditions AND the next 7 days (`days`); `alerts` is analyzeWeatherAlerts of that reading.
//  - NOTHING here is awaited by the UI: the card renders first; a fresh reading is read synchronously from the cache, otherwise the fetch
//    runs in the background (2 at a time, so a Dashboard of 30 jobs never opens 30 sockets) and the badge fades in when it lands.
//  - Offline / API down / garbage / timeout -> null: the badge simply does not exist. Never an error, never a spinner.
//  - Readings live in ONE map in localStorage (a city appears on many cards), fresh for 3 hours, at most 40 places. When the network fails an
//    expired one younger than 48 h is served with `stale: true` instead of making the badge disappear.
//  - Privacy: only a city name or coordinates rounded to ~1 km leave the device.

import { isHidden, onForeground } from './foreground.js';
import { FORECAST_URL, WEATHER_STALE_MS, WEATHER_TIMEOUT_MS, WEATHER_TTL_MS, analyzeWeatherAlerts, geocodePlace, getJson, round, weatherLevel } from './weather.js';

export const WIND_ALERT_KMH = 30; // strictly above: a danger for work at height and for structures (scaffolds, formwork, crane loads)
export const CARD_WEATHER_KEY = 'cp.wxcards.v1';
export const CARD_WEATHER_MAX = 40;
export const FORECAST_DAYS = 7;
export const EXTENDED_DAYS = 16; // Open-Meteo's longest forecast: asked only on demand ("when is the next rain?"), never for the cards
export const EXTENDED_WEATHER_KEY = 'cp.wxext.v1'; // its own map: the 7-day cards never see (or pay for) the 16-day reading
const DAILY = 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max';
const MPH_REGIONS = new Set(['US', 'GB']); // the only markets that read wind in mph
const KMH_PER_MPH = 1.609344;

/** WMO weather code -> one of 'clear' | 'partly' | 'cloud' | 'fog' | 'rain' | 'snow' | 'storm' (null for an unknown code). */
export function skyOf(code) {
  if (typeof code !== 'number' || !Number.isFinite(code)) return null;
  if (code === 0 || code === 1) return 'clear';
  if (code === 2) return 'partly';
  if (code === 3) return 'cloud';
  if (code === 45 || code === 48) return 'fog';
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 95 && code <= 99) return 'storm';
  return null;
}

/** Is this wind (km/h) a risk worth showing? Only a believable number above the threshold. */
export const windAlert = (kmh) => typeof kmh === 'number' && Number.isFinite(kmh) && kmh <= 400 && kmh > WIND_ALERT_KMH;

/** The wind as the market reads it: { value, unit } in km/h, or mph for the US and the UK. */
export function windDisplay(kmh, regionCode = '') {
  const mph = MPH_REGIONS.has(String(regionCode).toUpperCase());
  return mph ? { value: Math.round(kmh / KMH_PER_MPH), unit: 'mph' } : { value: Math.round(kmh), unit: 'km/h' };
}

const believable = (n, lo, hi) => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;

const inRange = (n, lo, hi) => (believable(n, lo, hi) ? n : null);

/** Open-Meteo's `daily` (parallel arrays) -> up to `maxDays` (7 by default) `{ date, code, sky, tMax, tMin, rainMm, rainProb, windMax }`; [] when it is missing or garbage. */
export function parseForecastDays(daily, maxDays = FORECAST_DAYS) {
  const time = Array.isArray(daily?.time) ? daily.time : [];
  const at = (key, i) => (Array.isArray(daily[key]) ? daily[key][i] : undefined);
  const days = [];
  for (let i = 0; i < time.length && days.length < maxDays; i += 1) {
    if (typeof time[i] !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(time[i])) continue;
    const code = inRange(at('weather_code', i), 0, 99);
    days.push({
      date: time[i],
      code,
      sky: skyOf(code),
      tMax: inRange(at('temperature_2m_max', i), -90, 60),
      tMin: inRange(at('temperature_2m_min', i), -90, 60),
      rainMm: inRange(at('precipitation_sum', i), 0, 2000),
      rainProb: inRange(at('precipitation_probability_max', i), 0, 100),
      windMax: inRange(at('wind_speed_10m_max', i), 0, 400),
    });
  }
  return days;
}

/** A stored / fetched reading -> the shape the card uses, or null when it is not a believable one. */
function shape(raw, at, cached, stale = false) {
  if (!raw || weatherLevel(raw.temp) === null) return null;
  const wind = believable(raw.wind, 0, 400) ? raw.wind : null;
  const days = Array.isArray(raw.days) ? raw.days.filter((d) => d && typeof d === 'object').slice(0, FORECAST_DAYS) : [];
  const out = { temp: raw.temp, sky: skyOf(raw.code), code: believable(raw.code, 0, 99) ? raw.code : null, night: raw.day === 0, wind, windAlert: windAlert(wind), days, at, cached, stale };
  return { ...out, alerts: analyzeWeatherAlerts(out) };
}

// ---- cache ------------------------------------------------------------------------------------------------------------------------------
function readMap(storage, storageKey = CARD_WEATHER_KEY) {
  try {
    const v = JSON.parse(storage?.getItem(storageKey) || 'null');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function writeEntry(storage, key, entry, storageKey = CARD_WEATHER_KEY) {
  try {
    const map = readMap(storage, storageKey);
    map[key] = entry;
    const keys = Object.keys(map);
    if (keys.length > CARD_WEATHER_MAX) for (const k of keys.sort((a, b) => (map[a].at || 0) - (map[b].at || 0)).slice(0, keys.length - CARD_WEATHER_MAX)) delete map[k];
    storage?.setItem(storageKey, JSON.stringify(map));
  } catch {
    /* full or blocked storage: the reading is just not remembered */
  }
}

/** The FRESH reading of a place from the cache (synchronous, no network), or null. */
export function readCardWeather(place, { storage = globalThis.localStorage, now = Date.now() } = {}) {
  if (!place) return null;
  const e = readMap(storage)[place.key];
  if (!e || !Number.isFinite(e.at) || now - e.at < 0 || now - e.at >= WEATHER_TTL_MS) return null;
  return shape(e, e.at, true);
}

/** An EXPIRED reading that is still younger than 48 h (what the badge shows when the network fails), or null. */
function readStale(place, { storage, now }) {
  const e = readMap(storage)[place.key];
  if (!e || !Number.isFinite(e.at) || now - e.at < 0 || now - e.at >= WEATHER_STALE_MS) return null;
  return shape(e, e.at, true, now - e.at >= WEATHER_TTL_MS);
}

// ---- background fetching ---------------------------------------------------------------------------------------------------------------
const MAX_PARALLEL = 2;
let running = 0;
const waiting = [];
const inflight = new Map();

let resumeHooked = false;
function pump() {
  // Smart Sync: in the background nothing new leaves the device; the waiting lookups stay parked and the first return to the foreground wakes them softly
  if (isHidden()) {
    if (waiting.length && !resumeHooked && typeof document !== 'undefined') {
      resumeHooked = true;
      const off = onForeground(() => {
        off();
        resumeHooked = false;
        pump();
      });
    }
    return;
  }
  while (running < MAX_PARALLEL && waiting.length) {
    const job = waiting.shift();
    running += 1;
    job().finally(() => {
      running -= 1;
      pump();
    });
  }
}
const queued = (fn) =>
  new Promise((resolve) => {
    waiting.push(() => fn().then(resolve, () => resolve(null)));
    pump();
  });

async function load(place, { fetchImpl, storage, now, timeoutMs }) {
  const e = readMap(storage)[place.key];
  let { lat, lng } = place;
  let resolved = false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    if (e && Number.isFinite(e.lat) && Number.isFinite(e.lng)) ({ lat, lng } = e); // the city was already resolved: skip the geocoding call
    else {
      const hit = await geocodePlace(place, { fetchImpl, timeoutMs });
      if (!hit) return null;
      lat = round(hit.lat, 2);
      lng = round(hit.lng, 2);
      resolved = true;
    }
  }
  const q = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lng),
    current: 'temperature_2m,weather_code,wind_speed_10m,is_day',
    daily: DAILY,
    forecast_days: String(FORECAST_DAYS),
    wind_speed_unit: 'kmh',
    timezone: 'auto',
  });
  const data = await getJson(fetchImpl, `${FORECAST_URL}?${q}`, timeoutMs);
  const cur = data?.current;
  const reading = { temp: cur?.temperature_2m, code: cur?.weather_code, wind: cur?.wind_speed_10m, day: cur?.is_day, days: parseForecastDays(data?.daily) };
  const out = shape(reading, now, false);
  if (!out) {
    if (resolved) writeEntry(storage, place.key, { ...e, lat, lng }); // the forecast failed, but the place is worth remembering (an old reading, if any, stays)
    return null; // garbage answer: nothing is cached as a reading, nothing is shown
  }
  writeEntry(storage, place.key, { temp: reading.temp, code: reading.code, wind: reading.wind, day: reading.day, days: reading.days, at: now, lat, lng });
  return out;
}

/**
 * The conditions at a place: `{ temp, sky, code, night, wind, windAlert, days, alerts, at, cached, stale }` or null (hide the badge). `days` is the
 * 7-day forecast ([] when unknown), `stale` an expired reading served because the network failed (< 48 h). Never throws, never
 * waits for the caller: use it from an effect. A fresh cached reading answers without any request; the same place asked by many cards
 * shares ONE request.
 */
export function fetchCardWeather(place, { fetchImpl = globalThis.fetch, storage = globalThis.localStorage, now = Date.now(), timeoutMs = WEATHER_TIMEOUT_MS, online = true } = {}) {
  try {
    if (!place) return Promise.resolve(null);
    const hit = readCardWeather(place, { storage, now });
    if (hit) return Promise.resolve(hit);
    const stale = () => readStale(place, { storage, now }); // the network cannot refresh it: the old reading is better than nothing (up to 48 h)
    if (!online || typeof fetchImpl !== 'function') return Promise.resolve(stale());
    if (inflight.has(place.key)) return inflight.get(place.key);
    const job = queued(() => load(place, { fetchImpl, storage, now, timeoutMs }))
      .then((w) => w || stale())
      .finally(() => inflight.delete(place.key));
    inflight.set(place.key, job);
    return job;
  } catch {
    return Promise.resolve(null);
  }
}

// ---- on demand: up to 16 days -----------------------------------------------------------------------------------------------------------------
/**
 * The 16-day forecast of a place `{ days, at, cached }` (`days`: parseForecastDays with 16 days, today first) or null. ONE request on demand (the geocoding of the place is
 * reused from the card cache when it is there), 6 s timeout, kept for 3 h in its own map (`cp.wxext.v1`). Offline, a failure, garbage or a place without a name: null, never an error.
 */
export async function fetchExtendedWeather(place, { fetchImpl = globalThis.fetch, storage = globalThis.localStorage, now = Date.now(), timeoutMs = WEATHER_TIMEOUT_MS, online = true } = {}) {
  try {
    if (!place) return null;
    const e = readMap(storage, EXTENDED_WEATHER_KEY)[place.key];
    if (e && Number.isFinite(e.at) && now - e.at >= 0 && now - e.at < WEATHER_TTL_MS && Array.isArray(e.days) && e.days.length) return { days: e.days.slice(0, EXTENDED_DAYS), at: e.at, cached: true };
    if (!online || typeof fetchImpl !== 'function') return null;
    let { lat, lng } = place;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      const known = [readMap(storage, EXTENDED_WEATHER_KEY)[place.key], readMap(storage)[place.key]].find((x) => x && Number.isFinite(x.lat) && Number.isFinite(x.lng));
      if (known) ({ lat, lng } = known); // the city was already resolved by a card: skip the geocoding call
      else {
        const hit = await geocodePlace(place, { fetchImpl, timeoutMs });
        if (!hit) return null;
        lat = round(hit.lat, 2);
        lng = round(hit.lng, 2);
      }
    }
    const q = new URLSearchParams({ latitude: String(lat), longitude: String(lng), daily: DAILY, forecast_days: String(EXTENDED_DAYS), wind_speed_unit: 'kmh', timezone: 'auto' });
    const data = await getJson(fetchImpl, `${FORECAST_URL}?${q}`, timeoutMs);
    const days = parseForecastDays(data?.daily, EXTENDED_DAYS);
    if (!days.length) return null;
    writeEntry(storage, place.key, { days, at: now, lat, lng }, EXTENDED_WEATHER_KEY);
    return { days, at: now, cached: false };
  } catch {
    return null;
  }
}

/** ONE refresh of the card reading of several places (what a "how is the weather?" question does when nothing is saved): each place goes through fetchCardWeather (cache first, shared requests, 2 at a time). Resolves the readings (null where there is none); never throws. */
export function refreshCardWeathers(places, opts) {
  return Promise.all((Array.isArray(places) ? places : []).map((place) => fetchCardWeather(place, opts)));
}
