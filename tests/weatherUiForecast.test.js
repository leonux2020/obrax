// @vitest-environment happy-dom
// Lote 12W-2: the weather UI on top of the 12W-1 engine. OUTSIDE (project card): the sky icon + temperature as always, plus a sober amber / red
// signal ONLY when the alerts say warn / danger (even if today is clear and the risk is days away), and a discreet "saved data" mark when the reading
// is stale. INSIDE (project header chip): ONE tap (>= 44 px) opens a compact 7-day strip (short localized weekday, sky icon, max / min, the days
// with an alert tinted) and, only when there is a risk, 1-2 concise actionable warnings. It shares the card's cache (no duplicate requests) and
// degrades to "just the current condition" when the forecast is missing. No JSX in a .test.js.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { DICT } from '../src/lib/dict.js';
import WeatherBadge from '../src/components/WeatherBadge.jsx';
import WeatherChip from '../src/components/workspace/WeatherChip.jsx';
import { WEATHER_TTL_MS, alertLevelByDate, analyzeWeatherAlerts, weekdayShort } from '../src/lib/weather.js';
import { q, flush, click } from './helpers/appHarness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const HOUR = 60 * 60 * 1000;
const memory = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m };
};
const json = (body, ok = true) => Promise.resolve({ ok, json: () => Promise.resolve(body) });

// ---- fixtures: a reading as weatherService hands it over ---------------------------------------------------------------------------------
const DATES = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']; // Mon .. Sun
const mkDay = (i, over = {}) => ({ date: DATES[i], code: 3, sky: 'cloud', tMax: 22, tMin: 12, rainMm: 0, rainProb: 0, windMax: 10, ...over });
const mkDays = (overs = {}) => DATES.map((_, i) => mkDay(i, overs[i]));
const reading = ({ days = mkDays(), temp = 22, sky = 'clear', wind = 10, stale = false } = {}) => {
  const base = { temp, sky, code: 0, night: false, wind, windAlert: wind > 30, days, at: 1, cached: false, stale };
  return { ...base, alerts: analyzeWeatherAlerts(base) };
};
const dailyOf = (days) => ({
  time: days.map((d) => d.date),
  weather_code: days.map((d) => d.code),
  temperature_2m_max: days.map((d) => d.tMax),
  temperature_2m_min: days.map((d) => d.tMin),
  precipitation_sum: days.map((d) => d.rainMm),
  precipitation_probability_max: days.map((d) => d.rainProb),
  wind_speed_10m_max: days.map((d) => d.windMax),
});
const api = ({ temp = 22, days, geo = true } = {}) =>
  vi.fn((url) => {
    if (String(url).startsWith('https://geocoding-api.open-meteo.com/v1/search')) return json(geo ? { results: [{ latitude: -33.45, longitude: -70.66 }] } : {});
    if (String(url).startsWith('https://api.open-meteo.com/v1/forecast')) return json({ current: { temperature_2m: temp, weather_code: 0, wind_speed_10m: 10, is_day: 1 }, ...(days ? { daily: dailyOf(days) } : {}) });
    return json({}, false);
  });

let host;
let root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const render = (node, lang = 'es') =>
  act(async () => {
    root.render(h(I18nProvider, { lang, regionCode: 'CL' }, node));
  });
const badge = (wx, lang) => render(h(WeatherBadge, { wx, regionCode: 'CL' }), lang);
let n = 0;
const chip = (props = {}, lang = 'es') => render(h(WeatherChip, { key: ++n, project: { cityOrRegion: 'Santiago' }, regionCode: 'CL', enabled: true, storage: memory(), now: 1, ...props }), lang);

describe('pure helper: weekdayShort (localized, no dependencies)', () => {
  it('a short capitalized weekday in the language of the app (2026-11-30 is a Monday)', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((i) => weekdayShort(DATES[i], 'es'))).toEqual(['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom']);
    expect([0, 1, 2, 3, 4, 5, 6].map((i) => weekdayShort(DATES[i], 'it'))).toEqual(['Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab', 'Dom']);
    expect([0, 1, 2, 3, 4, 5, 6].map((i) => weekdayShort(DATES[i], 'en'))).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    for (const lang of ['pt', 'fr', 'de']) expect(weekdayShort('2026-12-01', lang)).toMatch(/^[\p{L}]{2,3}$/u);
  });
  it('never throws: a bad date gives an empty label, a bad language falls back safely', () => {
    for (const bad of [undefined, null, 5, '', 'mañana', '2026-13-45', '2026-02-30', {}]) expect(weekdayShort(bad, 'es'), String(bad)).toBe('');
    for (const lang of [undefined, null, 5, 'xx', '??', {}]) expect(weekdayShort('2026-12-01', lang), String(lang)).toMatch(/^[\p{L}]{2,3}$/u);
  });
});

describe('pure helper: alertLevelByDate (what tints a day of the strip)', () => {
  it('the worst severity of each date; junk gives {}', () => {
    const { alerts } = analyzeWeatherAlerts({ temp: 20, days: mkDays({ 2: { windMax: 50, tMax: 38 }, 4: { windMax: 50 } }) }); // day 2: danger heat + warn wind
    expect(alertLevelByDate(alerts)).toEqual({ '2026-12-02': 'danger', '2026-12-04': 'warn' });
    expect(alertLevelByDate([{ date: 'd', severity: 'warn' }, { date: 'd', severity: 'danger' }, { date: 'd', severity: 'warn' }])).toEqual({ d: 'danger' });
    for (const bad of [undefined, null, 5, 'x', {}, [null, 3, {}]]) expect(alertLevelByDate(bad), String(bad)).toEqual({});
  });
});

describe('i18n: the weather UI speaks the six languages', () => {
  const kinds = ['heat', 'storm', 'snow', 'frost', 'wind', 'rain'];
  const keys = ['wx.today', 'wx.week', 'wx.stale', ...kinds.map((k) => `wx.alert.${k}`)];
  it('every key exists in es / en / pt / fr / it / de, never copies the Spanish text, and the alerts carry the {day}', () => {
    for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de']) {
      for (const k of keys) {
        expect(typeof DICT[lang][k], `${lang} ${k}`).toBe('string');
        if (lang !== 'es') expect(DICT[lang][k], `${lang} ${k}`).not.toBe(DICT.es[k]);
        if (k.startsWith('wx.alert.')) expect(DICT[lang][k], `${lang} ${k}`).toContain('{day}');
      }
    }
  });
});

describe('OUTSIDE: the project card badge', () => {
  it('level ok: sky icon + temperature and NOTHING else (no signal, no stale mark)', async () => {
    await badge(reading());
    expect(q('card-weather-temp').textContent).toBe('22°');
    expect(q('card-weather-alert')).toBeNull();
    expect(q('card-weather').dataset.alert).toBe('ok');
    expect(q('card-weather').dataset.stale).toBeUndefined();
    expect(q('card-weather').className).not.toMatch(/opacity/);
  });

  it('a warn 3 days away shows an AMBER signal although today is clear; the label names the day and the risk', async () => {
    await badge(reading({ days: mkDays({ 3: { windMax: 50 } }) }));
    const s = q('card-weather-alert');
    expect(s).not.toBeNull();
    expect(s.dataset.level).toBe('warn');
    expect(s.className).toMatch(/amber/);
    expect(s.className).not.toMatch(/red/);
    expect(s.getAttribute('aria-label')).toMatch(/Jue.*viento fuerte|viento fuerte/i);
    expect(s.getAttribute('aria-label')).toContain('Jue'); // 2026-12-03 is a Thursday
    expect(q('card-weather').title).toContain(s.getAttribute('aria-label'));
    expect(q('card-weather').dataset.alert).toBe('warn');
  });

  it('a danger TODAY shows a RED signal and says "Hoy"', async () => {
    await badge(reading({ temp: 38, days: mkDays({ 0: { tMax: 38 } }) }));
    const s = q('card-weather-alert');
    expect(s.dataset.level).toBe('danger');
    expect(s.className).toMatch(/red/);
    expect(s.className).not.toMatch(/amber/);
    expect(s.getAttribute('aria-label')).toMatch(/^Hoy: calor/i);
    expect(q('card-weather').dataset.alert).toBe('danger');
  });

  it('the most severe alert speaks (danger before warn), in the language of the app', async () => {
    const wx = reading({ days: mkDays({ 1: { windMax: 50 }, 4: { code: 95, sky: 'storm' } }) });
    await badge(wx, 'en');
    expect(q('card-weather-alert').getAttribute('aria-label')).toMatch(/^Fri: .*(thunder|storm)/i);
    await badge(wx, 'it');
    expect(q('card-weather-alert').getAttribute('aria-label')).toMatch(/^Ven: /);
  });

  it('stale (saved data, offline fallback): a discreet mark — dimmed, labelled, same layout', async () => {
    await badge(reading({ stale: true }));
    expect(q('card-weather').dataset.stale).toBe('true');
    expect(q('card-weather').className).toMatch(/opacity-/);
    expect(q('card-weather').title).toMatch(/guardad/i);
    expect(q('card-weather-temp').textContent).toBe('22°'); // the reading itself is intact
    await badge(reading({ stale: true, days: mkDays({ 2: { rainMm: 20 } }) }), 'en');
    expect(q('card-weather').title).toMatch(/saved/i);
    expect(q('card-weather-alert').dataset.level).toBe('danger'); // a stale reading can still warn
  });

  it('an old reading (no alerts, no days, no stale) renders exactly as before; null renders nothing', async () => {
    await badge({ temp: 24, sky: 'clear', night: false, wind: 8, windAlert: false, at: 1, cached: true });
    expect(q('card-weather-temp').textContent).toBe('24°');
    expect(q('card-weather-alert')).toBeNull();
    await badge(null);
    expect(q('card-weather')).toBeNull();
  });

  it('sober OLED: no borders, no grey backgrounds in the signal', async () => {
    await badge(reading({ stale: true, days: mkDays({ 0: { tMax: 40 } }) }));
    expect(q('card-weather').outerHTML.replace(/data-outline-icon/g, '')).not.toMatch(/border|bg-gray|bg-neutral|outline|ring-/);
  });
});

describe('INSIDE: the header chip and its 7-day strip', () => {
  const open = async () => {
    await click(q('ws-weather'));
  };
  const calm = () => api({ days: mkDays() });

  it('with a forecast the chip is ONE button of at least 44 x 44 px; its old contract (level, temperature, hint) is intact', async () => {
    await chip({ fetchImpl: api({ temp: 34, days: mkDays() }) });
    const c = q('ws-weather');
    expect(c.tagName).toBe('BUTTON');
    expect(c.className).toContain('min-h-[44px]');
    expect(c.className).toContain('min-w-[44px]');
    expect(c.getAttribute('aria-expanded')).toBe('false');
    expect(c.dataset.level).toBe('hot');
    expect(c.className).toContain('text-orange-400');
    expect(c.textContent).toContain('34°');
    expect(c.getAttribute('aria-label')).toContain('Hidrata');
    expect(q('ws-forecast')).toBeNull(); // closed: the phone is not crowded
  });

  it('one tap opens the strip: 7 days, "Hoy" then the localized weekdays, sky icon and max / min; a second tap closes it', async () => {
    await chip({ fetchImpl: calm() });
    await open();
    expect(q('ws-weather').getAttribute('aria-expanded')).toBe('true');
    const days = [...document.querySelectorAll('[data-testid="ws-forecast-day"]')];
    expect(days).toHaveLength(7);
    expect(days.map((d) => d.querySelector('[data-testid="ws-forecast-label"]').textContent)).toEqual(['Hoy', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom']);
    for (const d of days) expect(d.querySelector('svg[data-outline-icon="true"]')).not.toBeNull();
    expect(days[0].textContent).toContain('22°');
    expect(days[0].textContent).toContain('12°');
    expect(q('ws-forecast').textContent).toContain('7');
    await open();
    expect(q('ws-forecast')).toBeNull();
    expect(q('ws-weather').getAttribute('aria-expanded')).toBe('false');
  });

  it('the labels follow the language: it and en', async () => {
    await chip({ fetchImpl: calm() }, 'it');
    await open();
    expect([...document.querySelectorAll('[data-testid="ws-forecast-label"]')].map((e) => e.textContent)).toEqual(['Oggi', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab', 'Dom']);
    await chip({ fetchImpl: calm(), storage: memory() }, 'en');
    if (!q('ws-forecast')) await open();
    expect([...document.querySelectorAll('[data-testid="ws-forecast-label"]')].map((e) => e.textContent)).toEqual(['Today', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
  });

  it('calm week: NO alert banner (zero visual fatigue) and no tinted day', async () => {
    await chip({ fetchImpl: calm() });
    await open();
    expect(q('ws-forecast-alert')).toBeNull();
    expect(q('ws-forecast').dataset.alert).toBe('ok');
    expect([...document.querySelectorAll('[data-testid="ws-forecast-day"]')].every((d) => d.dataset.alert === 'ok')).toBe(true);
  });

  it('a risk: the days with an alert are tinted amber / red and ONE concise actionable warning appears below the strip', async () => {
    const days = mkDays({ 3: { windMax: 50 }, 5: { tMax: 38 } }); // Thursday wind (warn), Saturday heat (danger)
    await chip({ fetchImpl: api({ days }) });
    await open();
    const els = [...document.querySelectorAll('[data-testid="ws-forecast-day"]')];
    expect(els.map((d) => d.dataset.alert)).toEqual(['ok', 'ok', 'ok', 'warn', 'ok', 'danger', 'ok']);
    expect(els[3].className).toMatch(/amber/);
    expect(els[5].className).toMatch(/red/);
    expect(els[0].className).not.toMatch(/amber|red/);
    const banner = q('ws-forecast-alert');
    expect(banner).not.toBeNull();
    expect(q('ws-forecast').dataset.alert).toBe('danger');
    const lines = [...banner.querySelectorAll('[data-testid="ws-forecast-alert-item"]')];
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines.length).toBeLessThanOrEqual(2);
    expect(lines[0].textContent).toMatch(/^Sáb: calor extremo\. Hidrata/); // danger first, the day and the health impact
    expect(lines[0].dataset.level).toBe('danger');
    expect(lines[0].className).toMatch(/red/);
    expect(lines[1].textContent).toMatch(/^Jue: viento fuerte\. Pausa en altura/);
    expect(lines[1].className).toMatch(/amber/);
  });

  it('never more than 2 warnings, whatever the week brings; each risk names what it affects', async () => {
    const days = mkDays({ 0: { rainMm: 20 }, 1: { code: 95, sky: 'storm' }, 2: { tMin: -3, sky: 'snow', code: 73 }, 4: { windMax: 80 } });
    await chip({ fetchImpl: api({ days }) });
    await open();
    expect(document.querySelectorAll('[data-testid="ws-forecast-alert-item"]').length).toBe(2);
    expect(q('ws-forecast-alert').textContent).toMatch(/Hoy: lluvia/); // the nearest danger first
  });

  it('every kind of risk has its sentence (es): heat, storm, snow, frost, wind, rain', async () => {
    const cases = {
      heat: [{ tMax: 37 }, /calor extremo.*(Hidrata|fraguado)/i],
      storm: [{ code: 96, sky: 'storm' }, /tormenta.*altura/i],
      snow: [{ sky: 'snow', code: 73 }, /nieve/i],
      frost: [{ tMin: 1 }, /helada.*(curado|hormig)/i],
      wind: [{ windMax: 70 }, /viento.*(altura|andamio)/i],
      rain: [{ rainMm: 8 }, /lluvia.*(hormig|pintura|excav)/i],
    };
    for (const [kind, [over, re]] of Object.entries(cases)) {
      await chip({ fetchImpl: api({ days: mkDays({ 2: over }) }), storage: memory() });
      if (!q('ws-forecast')) await open();
      expect(q('ws-forecast-alert')?.textContent ?? '', kind).toMatch(re);
    }
  });

  it('the chip itself carries a sober signal when there is a risk (even with a mild temperature now), none when calm', async () => {
    await chip({ fetchImpl: api({ days: mkDays({ 4: { windMax: 80 } }) }) });
    expect(q('ws-weather').dataset.level).toBe('ok'); // 22 °C now
    expect(q('ws-weather-signal').dataset.level).toBe('danger');
    expect(q('ws-weather-signal').className).toMatch(/red/);
    await chip({ fetchImpl: calm(), storage: memory() });
    expect(q('ws-weather-signal')).toBeNull();
  });

  it('days: [] (old data / no forecast) degrades cleanly: only the current condition, not a button, nothing to open, no errors', async () => {
    await chip({ fetchImpl: api({ temp: 27 }) });
    const c = q('ws-weather');
    expect(c.tagName).not.toBe('BUTTON');
    expect(c.textContent).toContain('27°');
    expect(c.getAttribute('aria-expanded')).toBeNull();
    expect(c.dataset.level).toBe('ok');
    await click(c);
    expect(q('ws-forecast')).toBeNull();
    expect(q('ws-weather-signal')).toBeNull();
  });

  it('stale inside the job: after 3 h with no network the saved forecast still opens, marked as saved data', async () => {
    const storage = memory();
    await chip({ fetchImpl: api({ days: mkDays({ 3: { windMax: 50 } }) }), storage, now: 1 });
    expect(q('ws-weather')).not.toBeNull();
    await chip({ fetchImpl: () => Promise.reject(new TypeError('Failed to fetch')), storage, now: 1 + 10 * HOUR });
    expect(q('ws-weather')).not.toBeNull(); // the badge did not disappear
    expect(q('ws-weather').dataset.stale).toBe('true');
    await open();
    expect(document.querySelectorAll('[data-testid="ws-forecast-day"]')).toHaveLength(7);
    expect(q('ws-forecast-stale').textContent).toMatch(/guardad/i);
    expect(q('ws-forecast-alert')).not.toBeNull();
  });

  it('is invisible when the API fails with nothing saved, with no place, or disabled (as before)', async () => {
    await chip({ fetchImpl: () => Promise.reject(new Error('offline')) });
    expect(q('ws-weather')).toBeNull();
    expect(host.textContent).toBe('');
    await chip({ fetchImpl: api({ days: mkDays() }), project: { cityOrRegion: '' } });
    expect(q('ws-weather')).toBeNull();
    await chip({ fetchImpl: api({ days: mkDays() }), enabled: false });
    expect(q('ws-weather')).toBeNull();
  });

  it('ONE shared cache with the card: a second chip on the same place makes NO new request; the fresh TTL is still 3 h', async () => {
    const storage = memory();
    const fetchImpl = api({ days: mkDays() });
    await chip({ fetchImpl, storage, now: 1 });
    const calls = fetchImpl.mock.calls.length;
    expect(calls).toBe(2); // geocoding + ONE forecast (with the 7 days inside)
    await chip({ fetchImpl, storage, now: 2 });
    expect(fetchImpl.mock.calls.length).toBe(calls);
    expect(q('ws-weather').dataset.stale).toBeUndefined();
    await chip({ fetchImpl, storage, now: WEATHER_TTL_MS + 5 });
    expect(fetchImpl.mock.calls.length).toBe(calls + 1); // expired: only the forecast again (coordinates remembered)
  });
});

describe('wiring (source guards)', () => {
  const read = (f) => readFileSync(f, 'utf8');
  it('the chip reads the card service (shared cache + stale), keeps the background pause, and the header mounts it unchanged', () => {
    const src = read('src/components/workspace/WeatherChip.jsx');
    expect(src).toContain("from '../../lib/weatherService.js'");
    expect(src).not.toMatch(/\bfetchWeather\b/);
    expect(src).toMatch(/isHidden\(\)\) return/);
    expect(src).toContain('onForeground(run)');
    expect(read('src/components/workspace/HeaderZone.jsx')).toContain('<WeatherChip project={project} regionCode={region.code} />');
  });
  it('the badge reuses SkyIcon and the engine alerts (no second analyzer)', () => {
    const src = read('src/components/WeatherBadge.jsx');
    expect(src).toMatch(/alerts\?\.level|alerts\?\./);
    expect(src).not.toMatch(/analyzeWeatherAlerts\(/);
    expect(read('src/components/workspace/WeatherChip.jsx')).toContain("from '../WeatherBadge.jsx'");
  });
});
