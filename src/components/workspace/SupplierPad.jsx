import { useMemo, useRef, useState } from 'react';
import { useI18n } from '../../lib/i18n.jsx';
import { SUPPLIER_RADIUS_KM, getCurrentCoords, haversineKm, normalizeCoords } from '../../lib/geoDistance.js';
import { clearUserPrice, saveUserPrice } from '../../lib/priceFeed.js';
import { savedMaterial, savedRent } from '../../lib/priceBook.js';
import { pushToast } from '../../lib/notify.js';
import { stripTaxFromGross } from '../../lib/postMortem.js';
import { getRegion } from '../../lib/regions.js';
import { suggestSuppliers } from '../../lib/suppliers.js';
import { usePriceBook, useSuppliers } from '../../lib/usePrices.js';
import NumberPad from './NumberPad.jsx';
import SupplierBar from './SupplierBar.jsx';

/**
 * A price numpad that also says WHERE the price comes from ("Radar de Mercado"). It is the NumberPad plus the supplier tags;
 * every typed value goes to the user's price book through saveUserPrice (and `onApply`, e.g. this project's own price).
 *
 *   - No supplier chosen: exactly the old behaviour (the user's standard price on this device).
 *   - Supplier chosen: the price is saved WITH its name and place. The place is the project's coordinates at once (no waiting)
 *     and, if the phone gives a GPS fix (permission granted, within the project's radius), the fix replaces them a moment
 *     later. Denied / no GPS: the project's coordinates stay, nothing is asked again and nothing blocks.
 *
 * Double-tax shield: a price typed here is NET (the quote adds the tax once). When the job has tax (`taxPct` > 0; by default the market's official rate, pass the
 * project's own rate - 0 when exempt - to be exact) the pad says "Neto (sin IVA)" and offers a one-tap "Quitar IVA" that turns a shelf price into its net.
 *
 * Mount it with a `key` per target: the supplier choice lives as long as the pad is open.
 */
export default function SupplierPad({ regionCode, kind, itemId, projectLocation = null, taxPct = null, initialSupplier = '', onApply = null, foot = '', onReset = null, projectManual = false, onUseReference = null, onClose, ...pad }) {
  const { t } = useI18n();
  const market = getRegion(regionCode);
  const rate = typeof taxPct === 'number' && Number.isFinite(taxPct) ? taxPct : Math.round((market?.taxRate ?? 0) * 10000) / 100; // 0.19 -> 19
  const entries = useSuppliers(regionCode);
  const book = usePriceBook(regionCode);
  const [name, setName] = useState(initialSupplier);
  const nameRef = useRef(initialSupplier);
  const lastRef = useRef(null); // last number typed in this session
  const usedRef = useRef(normalizeCoords(projectLocation)); // coordinates the price is saved at
  const gpsRef = useRef(false);
  const project = normalizeCoords(projectLocation);
  const suggestions = useMemo(() => suggestSuppliers({ regionCode, entries }), [regionCode, entries]);

  const persist = (n, replaces) => {
    if (!nameRef.current) {
      saveUserPrice(regionCode, kind, itemId, n, { near: project });
      return;
    }
    saveUserPrice(regionCode, kind, itemId, n, { supplier: { name: nameRef.current, ...(usedRef.current || {}), ...(replaces ? { replaces } : {}) } });
  };

  const locate = () => {
    if (gpsRef.current) return;
    gpsRef.current = true;
    getCurrentCoords().then((fix) => {
      if (!fix || (project && haversineKm(project, fix) > SUPPLIER_RADIUS_KM)) return; // a fix far from the job is not where the job's supplier is
      const before = usedRef.current;
      usedRef.current = fix;
      if (nameRef.current && lastRef.current > 0) persist(lastRef.current, before && (before.lat !== fix.lat || before.lng !== fix.lng) ? before : null);
    });
  };

  const change = (n) => {
    lastRef.current = n;
    onApply?.(n);
    persist(n);
    if (nameRef.current) locate();
  };
  const choose = (next) => {
    nameRef.current = next;
    setName(next);
    if (next) locate();
    if (lastRef.current > 0) persist(lastRef.current); // the number already typed is now that supplier's
  };

  // "Usar precio de referencia": offered while a MANUAL price is active (this project's own, or the user's own price in his book)
  const manual = projectManual || (kind === 'rent' ? savedRent(book, regionCode, itemId) : savedMaterial(book, regionCode, itemId)) > 0;
  const useReference = () => {
    lastRef.current = null;
    onUseReference?.(); // the project forgets its price and what its capsule froze for it...
    clearUserPrice(regionCode, kind, itemId); // ...and the user's book (memory + IndexedDB) forgets it too: nothing left to bring the old number back
    pushToast({ key: 'ws.pad.refDone', tone: 'ok' });
    onClose();
  };

  return (
    <NumberPad
      {...pad}
      foot={name ? t('ws.supplier.saveAt', { name }) : foot}
      note={rate > 0 ? t('ws.pad.net') : ''}
      adjust={rate > 0 ? { label: t('ws.pad.stripTax', { pct: String(rate) }), apply: (v) => stripTaxFromGross(v, rate, market?.currency ?? pad.decimals) } : null}
      top={
        <>
          <SupplierBar suggestions={suggestions} value={name} onSelect={choose} onAdd={choose} />
          {manual && onUseReference && (
            <button type="button" onClick={useReference} data-testid="pad-use-reference" className="mb-1 ml-auto flex min-h-[44px] items-center rounded-full bg-white/5 px-4 text-sm font-light text-brand/90 transition active:scale-95 active:opacity-70">
              {t('ws.pad.useRef')}
            </button>
          )}
        </>
      }
      onChange={change}
      onReset={() => {
        lastRef.current = null;
        onApply?.(null);
        persist(null);
        onReset?.();
      }}
      onClose={onClose}
    />
  );
}
