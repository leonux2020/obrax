// On-screen numeric pad state (pure). The app shows its OWN pad for prices instead of the OS keyboard: big keys under the
// thumb, no layout jump, no autocorrect, no decimal-comma surprises. The text is always machine format ("1234.5");
// the visible separator is applied by the component with the region's locale.

import { MAX_PRICE } from './pricing.js';

/** Start the pad on the current value. The first digit typed REPLACES it (`fresh`), like a calculator. */
export function padInit(value, decimals = 2) {
  const d = Math.max(0, Math.min(4, Math.round(decimals)));
  const text = typeof value === 'number' && Number.isFinite(value) && value > 0 ? String(Number(value.toFixed(d))) : '';
  return { text, decimals: d, fresh: text !== '' };
}

/** The text a digit would make, or null when the pad refuses it for its own shape (decimals full). The old 10-integer-digit rule is now the MAX_PRICE rule (1e9 has 10 digits, so an 11th always passes it). */
function digitText(state, digit) {
  const base = state.fresh ? '' : state.text;
  const [int, frac] = base.split('.');
  if (frac !== undefined) return frac.length >= state.decimals ? null : `${base}${digit}`;
  if (int === '0') return digit; // no leading zeros
  return `${base}${digit}`;
}

/**
 * That digit would take the number over MAX_PRICE: the pad refuses it (padReduce) and the component says so. Before 19A the pad let a 10-digit number like
 * 9.999.999.999 be typed and padValue() quietly turned it into "nothing to apply": the user saw a price on the display that was never applied.
 */
export function padCapped(state, action) {
  if (action?.type !== 'digit' || !/^\d$/.test(action.digit)) return false;
  const text = digitText(state, action.digit);
  return text !== null && Number(text) > MAX_PRICE;
}

export function padReduce(state, action) {
  const { text, decimals } = state;
  const base = state.fresh && (action.type === 'digit' || action.type === 'dot') ? '' : text;
  switch (action.type) {
    case 'digit': {
      if (!/^\d$/.test(action.digit)) return state;
      const next = digitText(state, action.digit);
      return next === null || Number(next) > MAX_PRICE ? { ...state, fresh: false } : { ...state, text: next, fresh: false };
    }
    case 'dot':
      if (decimals === 0 || base.includes('.')) return { ...state, text: base, fresh: false };
      return { ...state, text: `${base || '0'}.`, fresh: false };
    case 'back':
      return { ...state, text: text.slice(0, -1), fresh: false };
    case 'clear':
      return { ...state, text: '', fresh: false };
    default:
      return state;
  }
}

/** The typed value, or null while it is empty / zero / out of range (nothing is applied in that case). */
export function padValue(state) {
  const n = Number(state.text);
  return Number.isFinite(n) && n > 0 && n <= MAX_PRICE ? n : null;
}

/**
 * The pad is in a TRANSIENT ZERO: the user typed "0" (or "0.", "0.0"...) and has not typed a significant digit yet. It is a real, visible
 * state ("0" on the display, "0." after the point, a digit replaces it) but not an applicable amount: padValue() stays null, so a price
 * or a quantity never becomes 0 by accident while the user is still on the way to "0.5" or "7".
 */
export const padIsZero = (state) => /^0(\.0*)?$/.test(state.text);

/** Text to show in the display, with the region's decimal separator and thousands grouping on the integer part. */
export function padDisplay(state, locale = 'en') {
  if (!state.text) return '0';
  const [int, frac] = state.text.split('.');
  const parts = new Intl.NumberFormat(locale, { useGrouping: true }).formatToParts(1234567.5);
  const dec = parts.find((p) => p.type === 'decimal')?.value ?? '.';
  const shown = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Number(int || 0));
  return frac === undefined ? shown : `${shown}${dec}${frac}`;
}
