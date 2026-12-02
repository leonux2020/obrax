import { useI18n } from '../lib/i18n.jsx';
import { FREE_PROJECT_LIMIT, setSimulatedPro } from '../lib/pro.js';
import { usePro } from '../lib/usePro.js';
import { Button } from './ui.jsx';
import BottomSheet from './BottomSheet.jsx';
import HelmetIcon from './HelmetIcon.jsx';

// What the Annual Pass adds to the ONE free job (which already has every function open). Drive backup is FREE (a switch in Ajustes), so it is not listed.
const BENEFITS = [
  { id: 'projects', icon: 'M12 12c-2.2-2.7-4.5-3.3-6-2.2-1.6 1.2-1.4 4 .2 5.2 1.6 1.2 3.8.5 5.8-3zm0 0c2.2-2.7 4.5-3.3 6-2.2 1.6 1.2 1.4 4-.2 5.2-1.6 1.2-3.8.5-5.8-3z' },
  { id: 'history', icon: 'M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 8v4l3 2' },
  { id: 'accounting', icon: 'M4 20V10M10 20V4M16 20v-8M22 20H2' },
  { id: 'brand', icon: 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h5' },
];

/**
 * PRO screen (freemium, Option B): a full-height pure-black sheet with ONE Annual Pass, what it adds, an honest note and a "Subscribe" button that is
 * intentionally inactive until the payment gateway is connected. "Volver" always leaves it. Pure OLED: no borders, no dividers, space instead of lines.
 * `feature` ('projects' | 'promo') says which locked function opened it: a short reason is shown and the matching benefit is highlighted.
 * The optional AI functions (receipt reading) are open for everybody and run on the user's own Gemini key: the screen says so instead of promising them.
 */
export default function ProPaywall({ feature = 'promo', onClose }) {
  const { t } = useI18n();
  const pro = usePro();

  return (
    <BottomSheet fullscreen title={t('pro.title')} subtitle={t('pro.subtitle')} onClose={onClose}>
      <div data-testid="pro-paywall" className="mx-auto max-w-lg pb-4">
        <div className="mb-5 mt-1 flex items-center gap-2 text-slate-300">
          <HelmetIcon size={32} />
          <span className="rounded-md bg-white/5 px-1.5 text-xs font-medium">PRO</span>
        </div>

        {pro && (
          <p role="status" data-testid="pro-active-note" className="mb-4 rounded-xl bg-white/5 px-4 py-3 text-sm font-medium text-slate-300">
            {t('pro.active')}
          </p>
        )}

        {feature !== 'promo' && !pro && (
          <p role="status" data-testid="pro-reason" className="mb-4 rounded-xl bg-white/5 px-4 py-3 text-sm font-light text-slate-300">
            {t(`pro.locked.${feature}`, { n: FREE_PROJECT_LIMIT })}
          </p>
        )}

        <h3 className="mb-3 text-xs font-medium uppercase text-neutral-400">{t('pro.benefits')}</h3>
        <ul className="mb-8 space-y-5" data-testid="pro-benefits">
          {BENEFITS.map((b) => (
            <li key={b.id} data-active={feature === b.id ? 'true' : undefined} className="flex items-start gap-3">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={feature === b.id ? '#e2e8f0' : '#94a3b8'} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="mt-0.5 shrink-0">
                <path d={b.icon} />
              </svg>
              <div>
                <p className={`font-medium ${feature === b.id ? 'text-neutral-100' : 'text-neutral-200'}`}>{t(`pro.b.${b.id}`)}</p>
                <p className="mt-0.5 text-sm font-light text-neutral-400">{t(`pro.b.${b.id}.desc`)}</p>
              </div>
            </li>
          ))}
        </ul>

        {/* ONE pass: nothing to compare, nothing to choose */}
        <div data-testid="pro-plan-annual" className="flex min-h-[88px] w-full items-center justify-between gap-3 rounded-2xl bg-white/5 px-5 py-4">
          <span className="text-lg font-medium text-neutral-200">{t('pro.plan.annual')}</span>
          <span className="shrink-0 text-right text-xl font-medium tabular-nums text-slate-300">{t('pro.price.annual')}</span>
        </div>

        <p className="mt-4 text-center text-sm font-light text-neutral-400" data-testid="pro-byok">
          {t('pro.byok')}
        </p>
        <p className="mt-3 text-center text-sm font-light text-neutral-300" data-testid="pro-note">
          {t('pro.note')}
        </p>
      </div>

      {/* thumb zone: inactive subscribe + an always-available way out */}
      <div className="sticky bottom-0 -mx-5 mt-2 bg-black px-5 pb-1 pt-3">
        <div className="mx-auto flex max-w-lg flex-col gap-2">
          <Button disabled aria-disabled="true" data-testid="pro-subscribe" className="w-full">
            {t('pro.subscribe')}
          </Button>
          {import.meta.env.DEV && (
            // Development only (dead code in production builds): lets the PRO flows be tried on localhost.
            // Turning PRO on is immediate for the whole app (usePro) and closes this screen.
            <Button
              variant="ghost"
              className="w-full text-slate-300"
              data-testid={pro ? 'pro-dev-deactivate' : 'pro-dev-activate'}
              onClick={() => {
                setSimulatedPro(!pro);
                if (!pro) onClose();
              }}
            >
              {t(pro ? 'pro.devDeactivate' : 'pro.devActivate')}
            </Button>
          )}
          <Button variant="ghost" onClick={onClose} data-testid="pro-back" className="w-full">
            {t('pro.back')}
          </Button>
        </div>
      </div>
    </BottomSheet>
  );
}
