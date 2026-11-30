import { useEffect, useState } from 'react';
import { useI18n } from '../../lib/i18n.jsx';
import { alertLevelByDate, weatherLevel, weatherPlace, weekdayShort } from '../../lib/weather.js';
import { fetchCardWeather, readCardWeather } from '../../lib/weatherService.js';
import { isHidden, onForeground } from '../../lib/foreground.js';
import { RiskMark, SkyIcon, alertText } from '../WeatherBadge.jsx';

const Thermo = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0z" />
  </svg>
);

const TINT = { ok: 'text-neutral-300', warn: 'text-amber-300/90', danger: 'text-red-400/90' }; // only the days with an alert get a colour
const deg = (n) => (Number.isFinite(n) ? `${Math.round(n)}°` : '–');

/**
 * Passive weather of the project header: the temperature at the work site (grey while comfortable, amber above 30 °C / below 5 °C) and, when the
 * 7-day forecast is there, ONE tap (a 44 px target) unfolds a compact strip under the header: short weekday, sky icon and max / min of each day, the
 * days with an alert tinted amber / red, and — only when there is a risk — the 1-2 main warnings with what they affect on site. It reads the SAME
 * cache as the project cards (lib/weatherService.js: one request per place, fresh 3 h, saved data up to 48 h with `stale`), so it never asks twice
 * and it survives a bad signal. Without a forecast (old data) it is just the current condition; with no signal, no place or nothing saved it renders NOTHING.
 */
export default function WeatherChip({ project, regionCode = '', enabled = import.meta.env.MODE !== 'test', fetchImpl, storage, now }) {
  const { t, lang } = useI18n();
  const place = weatherPlace(project, regionCode);
  const key = place?.key || '';
  const cacheOpts = { ...(storage ? { storage } : {}), ...(now !== undefined ? { now } : {}) };
  const [wx, setWx] = useState(() => (enabled && place ? readCardWeather(place, cacheOpts) : null));
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!enabled || !place) {
      setWx(null);
      return undefined;
    }
    let alive = true;
    const run = () => {
      if (isHidden()) return; // background: no request; the return to the foreground asks again (the shared cache answers while it is fresh)
      const opts = { online: typeof navigator === 'undefined' || navigator.onLine !== false, ...cacheOpts };
      if (fetchImpl) opts.fetchImpl = fetchImpl;
      fetchCardWeather(place, opts).then((w) => alive && setWx(w));
    };
    run();
    const back = () => run(); // signal is back: try again (served from the cache while it is fresh)
    window.addEventListener('online', back);
    const offForeground = onForeground(run);
    return () => {
      alive = false;
      offForeground();
      window.removeEventListener('online', back);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key]);

  const level = wx ? weatherLevel(wx.temp) : null;
  if (!wx || !level) return null;
  const hot = level !== 'ok';
  const temp = Math.round(wx.temp);
  const days = Array.isArray(wx.days) ? wx.days.slice(0, 7) : [];
  const risk = wx.alerts?.level === 'warn' || wx.alerts?.level === 'danger' ? wx.alerts.level : null;
  const alerts = risk ? wx.alerts.alerts : [];
  const hint = t(`wx.${level}`, { temp });
  const foldable = days.length > 0; // no forecast: nothing to unfold, so it is not a button
  const shown = foldable && open;
  const Tag = foldable ? 'button' : 'span';
  const tagProps = foldable
    ? { type: 'button', onClick: () => setOpen((v) => !v), 'aria-expanded': shown ? 'true' : 'false', 'aria-controls': 'ws-forecast', 'aria-label': [hint, t('wx.week')].join(' · ') }
    : { role: 'img', 'aria-label': hint };
  const byDate = alertLevelByDate(alerts);
  return (
    <>
      <Tag
        {...tagProps}
        title={[hint, alerts[0] ? alertText(t, lang, alerts[0]) : '', wx.stale ? t('wx.stale') : ''].filter(Boolean).join(' · ')}
        data-testid="ws-weather"
        data-level={level}
        data-stale={wx.stale ? 'true' : undefined}
        className={`inline-flex shrink-0 items-center gap-1 text-xs font-medium tabular-nums ${hot ? 'text-orange-400' : 'text-neutral-400'} ${wx.stale ? 'opacity-70' : ''} ${
          foldable ? 'min-h-[44px] min-w-[44px] justify-center px-1 transition active:scale-95 active:opacity-70' : 'px-2 py-1'
        }`}
      >
        <Thermo />
        {temp}°
        {risk && <RiskMark level={risk} label={alertText(t, lang, alerts[0])} testId="ws-weather-signal" />}
      </Tag>
      {shown && (
        <div id="ws-forecast" data-testid="ws-forecast" data-alert={risk || 'ok'} className="absolute inset-x-0 top-full z-20 bg-black px-3 pb-3 pt-1">
          <p className="mb-2 text-xs font-light text-neutral-400">
            {t('wx.week')}
            {wx.stale && (
              <span data-testid="ws-forecast-stale" className="ml-2">
                {t('wx.stale')}
              </span>
            )}
          </p>
          <ul className="grid grid-cols-7 gap-1">
            {days.map((d, i) => {
              const lv = byDate[d.date] || 'ok';
              return (
                <li key={d.date || i} data-testid="ws-forecast-day" data-alert={lv} className={`flex flex-col items-center gap-1 text-xs tabular-nums ${TINT[lv]}`}>
                  <span data-testid="ws-forecast-label" className="font-medium">
                    {i === 0 ? t('wx.today') : weekdayShort(d.date, lang) || String(d.date || '').slice(5)}
                  </span>
                  <SkyIcon sky={d.sky} />
                  <span className="font-medium">{deg(d.tMax)}</span>
                  <span className="font-light opacity-70">{deg(d.tMin)}</span>
                </li>
              );
            })}
          </ul>
          {alerts.length > 0 && (
            <ul data-testid="ws-forecast-alert" className="mt-3 space-y-1">
              {alerts.slice(0, 2).map((a) => (
                <li key={`${a.kind}|${a.date}`} data-testid="ws-forecast-alert-item" data-level={a.severity} className={`text-sm font-light ${a.severity === 'danger' ? 'text-red-400/90' : 'text-amber-300/90'}`}>
                  {alertText(t, lang, a)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
