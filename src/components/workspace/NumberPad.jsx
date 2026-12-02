import { useReducer, useRef, useState } from 'react';
import { useBackLayer } from '../../lib/backStack.js';
import { useI18n } from '../../lib/i18n.jsx';
import { useSheetSwipe } from '../../lib/useSheetSwipe.js';
import { padCapped, padDisplay, padInit, padIsZero, padReduce, padValue } from '../../lib/numpad.js';
import { MAX_PRICE } from '../../lib/pricing.js';

// the pad's own reducer plus one more step: `set` puts a computed value on the display (a digit typed after it starts a fresh number)
const padStep = (state, action) => (action.type === 'set' ? { ...padInit(action.value, state.decimals), fresh: true } : padReduce(state, action));

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'dot', '0', 'back'];

/**
 * The app's own numeric pad (the OS keyboard never opens): prices, daily rental rates, crew size, days, advances.
 * Every keystroke that makes a valid number calls `onChange(n)` at once, so the quote recalculates while the user types;
 * an empty / zero value applies nothing. `max` refuses a digit that would go over it. Big keys, bottom of the screen,
 * reachable with the thumb: keys are h-16 (64 px) and the "Confirm" button is a full-width 72 px block.
 *
 *   title / unit   header line and the small "per m³" caption     foot   the line under the display (where the number goes)
 *   top            optional node above the title (the supplier tags of the price pads)
 *   decimals       0 hides the decimal key                          onReset  optional "Restablecer" button
 *   note           optional quiet line under the title ("Neto (sin IVA)")
 *   adjust         optional { label, apply(value) -> number }: a discreet one-tap button (only while an amount is typed) that REPLACES the typed value
 *                  with apply(value) ("Quitar IVA": shelf price -> net). The new value is applied at once, like any typed one.
 *   onEmpty        optional: called when what is typed is not an amount (cleared, or a lone zero)
 */
export default function NumberPad({ title, unit = '', value, decimals = 2, max = null, foot = '', top = null, note = '', adjust = null, onChange, onEmpty = null, onReset = null, onClose, testId = 'price-numpad' }) {
  const { t, locale } = useI18n();
  useBackLayer(onClose); // the device's Back closes the pad only
  const dialog = useRef(null);
  const swipe = useSheetSwipe(dialog, onClose); // and so does a swipe down (it keeps what is typed, like Done)
  const [state, dispatch] = useReducer(padStep, undefined, () => padInit(value, decimals));
  const decimal = new Intl.NumberFormat(locale).formatToParts(1.5).find((p) => p.type === 'decimal')?.value ?? '.';

  const [capped, setCapped] = useState(false); // the last digit was refused because it would pass MAX_PRICE: said quietly under the display, never dropped in silence

  const press = (action) => {
    if (padCapped(state, action)) {
      setCapped(true);
      return;
    }
    const next = padReduce(state, action);
    if (next === state) return;
    setCapped(false);
    const v = padValue(next);
    if (max !== null && v !== null && v > max) return; // that digit would go over the limit: ignored
    dispatch(action);
    if (v !== null) onChange(v);
    else onEmpty?.(); // nothing applicable (empty / a lone zero): lets a caller that COMMITS on close know there is no amount
  };

  const typed = padValue(state);
  const adjusted = () => {
    const next = adjust && typed !== null ? adjust.apply(typed) : null;
    if (!(next > 0) || next === typed || (max !== null && next > max)) return;
    dispatch({ type: 'set', value: next });
    onChange(next);
  };

  const key = (k) => {
    const label = k === 'dot' ? decimal : k === 'back' ? '⌫' : k;
    const action = k === 'dot' ? { type: 'dot' } : k === 'back' ? { type: 'back' } : { type: 'digit', digit: k };
    return (
      <button
        key={k}
        type="button"
        onClick={() => press(action)}
        disabled={k === 'dot' && decimals === 0}
        aria-label={k === 'back' ? t('ws.pad.backspace') : label}
        data-testid={`pad-${k}`}
        className="flex h-16 min-w-16 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-3xl font-normal text-neutral-200 transition active:scale-95 active:bg-white/10 disabled:opacity-30"
      >
        {label}
      </button>
    );
  };

  return (
    <div className="no-print fixed inset-0 z-50 flex items-end justify-center" data-testid={testId}>
      <button type="button" tabIndex={-1} aria-hidden="true" className="absolute inset-0 cursor-default bg-black/60" onClick={onClose} />
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={title} data-swipe-close="true" {...swipe} className="sheet-slide relative w-full max-w-lg rounded-t-3xl border border-b-0 border-white/10 bg-black px-4 pt-4 [padding-bottom:max(1rem,env(safe-area-inset-bottom))]">
        {top}
        <div className="flex items-baseline justify-between gap-3">
          <p className="min-w-0 flex-1 truncate text-sm font-medium text-neutral-300">{title}</p>
          <p className="text-xs text-neutral-400">{unit}</p>
        </div>
        {note && (
          <p data-testid="pad-note" className="text-xs font-light text-neutral-400">
            {note}
          </p>
        )}
        {/* nothing typed yet: the "0" is a dim placeholder; the moment a key is pressed (even a "0") the number turns solid white = visible feedback */}
        <p
          data-testid="pad-display"
          data-value={state.text}
          data-empty={state.text === '' ? 'true' : undefined}
          data-zero={padIsZero(state) ? 'true' : undefined}
          className={`my-2 truncate text-right text-5xl font-medium tracking-tight tabular-nums ${state.text === '' ? 'text-neutral-500' : 'text-neutral-200'}`}
          aria-live="polite"
        >
          {padDisplay(state, locale)}
        </p>
        {capped ? (
          <p role="status" data-testid="pad-limit" className="mb-3 min-h-[1rem] text-right text-xs font-light text-[#e8c35f]/90">
            {t('ws.pad.max', { max: new Intl.NumberFormat(locale).format(MAX_PRICE) })}
          </p>
        ) : (
          <p className="mb-3 min-h-[1rem] text-right text-xs text-neutral-400">{foot}</p>
        )}
        {adjust && typed !== null && (
          <button type="button" onClick={adjusted} data-testid="pad-adjust" className="mb-2 ml-auto flex min-h-[44px] items-center rounded-full bg-white/5 px-4 text-sm font-normal text-brand/90 transition active:scale-95 active:opacity-70">
            {adjust.label}
          </button>
        )}
        <div className="grid grid-cols-3 gap-2">{KEYS.map(key)}</div>
        <div className={`mt-2 grid gap-2 ${onReset ? 'grid-cols-2' : 'grid-cols-1'}`}>
          {onReset && (
            <button type="button" onClick={onReset} data-testid="pad-reset" className="min-h-[72px] rounded-2xl border border-white/10 bg-white/5 px-3 text-sm font-medium text-neutral-300 active:bg-white/10">
              {t('ws.pad.reset')}
            </button>
          )}
          <button type="button" onClick={onClose} data-testid="pad-done" className="min-h-[72px] rounded-2xl bg-brand px-3 text-2xl font-medium text-black transition active:scale-[0.98] tracking-tight">
            {t('ws.pad.ok')}
          </button>
        </div>
      </div>
    </div>
  );
}
