import { useState } from 'react';
import { useI18n } from '../../lib/i18n.jsx';
import { useIsDesktop } from '../../lib/useIsDesktop.js';
import BottomSheet from '../BottomSheet.jsx';
import { BookOpenIcon, CloudUploadIcon, FileCogIcon, FileSignatureIcon, TableIcon } from './icons.jsx';

// Two quiet groups, separated by space (no lines): PDFs to share (they work offline) and the cloud backup.
const SHARE = [
  ['client', FileSignatureIcon, 'ws.export.client', 'ws.export.clientHint'],
  ['tech', FileCogIcon, 'ws.export.tech', 'ws.export.techHint'],
  ['logbook', BookOpenIcon, 'ws.export.logbook', 'ws.export.logbookHint'],
];

// Hierarchy: ONLY the client PDF (the one that closes the deal) is highlighted; the rest stay neutral and secondary.
const CARD = 'flex min-h-[72px] w-full items-center gap-3 rounded-2xl border px-4 text-left transition active:scale-[0.99] disabled:opacity-40';
const NEUTRAL = 'border-white/10 active:border-white/40';
const PRIMARY = 'border-brand active:border-brand-light';
const HEADING = 'px-1 text-xs font-light text-neutral-400';

// why a button is off: one legible line (never an extra-small whisper), announced politely
const Reason = ({ id, text }) => (
  <p role="status" data-testid={id} className="mt-2 px-1 text-sm font-light text-neutral-300">
    {text}
  </p>
);

/**
 * Export bottom sheet. `onExport(kind)` resolves to 'shared' | 'downloaded' | 'cancelled' or throws.
 * `hasLogs`: the project has Bitácora notes (without them the Bitácora PDF is disabled, and a line says why; optional, so older callers still work).
 * `canSheet`: the caller can deliver the Rendición Sheet (default true; `false` disables "Rendición en Google Sheets" and says why).
 */
export default function ExportSheet({ onExport, onClose, canPdf, onSync = null, syncing = false, hasLogs = false, canSheet = true }) {
  const { t } = useI18n();
  const desktop = useIsDesktop(); // the app's own desktop rule: the accounts Sheet is a desktop option; the phone keeps the PDFs and the Drive sync
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(false);

  const run = async (kind) => {
    if (busy) return;
    setBusy(kind);
    setError(false);
    try {
      const outcome = await onExport(kind);
      if (outcome !== 'cancelled') onClose();
    } catch {
      setError(true);
    } finally {
      setBusy(null);
    }
  };

  // the Bitácora needs notes (not a complete quote); the Sheet needs the app's delivery (`canSheet`: a caller that has none disables it instead of failing)
  const off = (kind) => Boolean(busy) || (kind === 'logbook' ? !hasLogs : kind === 'xlsx' ? !canSheet : !canPdf);

  return (
    <BottomSheet title={t('ws.export.title')} onClose={onClose}>
      <div className="mt-3 space-y-6" data-testid="export-sheet">
        <section data-testid="export-group-share">
          <h3 className={HEADING}>{t('ws.export.groupShare')}</h3>
          {!canPdf && (
            // the two PDFs are off for a reason the user can fix: say it, so a disabled button never looks broken
            <Reason id="export-reason" text={t('ws.export.needMeasures')} />
          )}
          <ul className="mt-2 space-y-2">
            {SHARE.map(([kind, Icon, label, hint]) => (
              <li key={kind}>
                <button
                  type="button"
                  disabled={off(kind)}
                  onClick={() => run(kind)}
                  data-testid={`export-${kind}`}
                  data-primary={kind === 'client' ? 'true' : undefined}
                  className={`${CARD} ${kind === 'client' ? PRIMARY : NEUTRAL}`}
                >
                  <Icon size={28} className="text-neutral-400" />
                  <span className="min-w-0 flex-1">
                    <span className={`block text-base font-semibold ${kind === 'client' ? 'text-brand' : ''}`}>{busy === kind ? t('pdf.generating') : t(label)}</span>
                    <span className="block text-xs text-neutral-400">{t(hint)}</span>
                  </span>
                </button>
                {kind === 'logbook' && !hasLogs && <Reason id="export-reason-logbook" text={t('ws.export.needLogs')} />}
              </li>
            ))}
          </ul>
        </section>

        {(onSync || desktop) && ( // no empty heading: on a phone without Drive sync there is nothing to list
          <section data-testid="export-group-cloud">
            <h3 className={HEADING}>{t('ws.export.groupCloud')}</h3>
            <ul className="mt-2 space-y-2">
              {onSync && (
                <li>
                  <button
                    type="button"
                    disabled={syncing || Boolean(busy)}
                    onClick={() => {
                      onSync(); // runs in the background (a toast tells the progress): the sheet closes and the user keeps working
                      onClose();
                    }}
                    data-testid="export-drive"
                    className={`${CARD} ${NEUTRAL}`}
                  >
                    <CloudUploadIcon size={28} className="text-neutral-400" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-base font-semibold">{syncing ? t('dossier.syncing') : t('ws.export.drive')}</span>
                      <span className="block text-xs text-neutral-400">{t('ws.export.driveHint')}</span>
                    </span>
                  </button>
                </li>
              )}
              {desktop && (
                <li>
                  {/* secondary weight: the accounts sheet must not be mistaken for the full expediente sync above */}
                  <button type="button" disabled={off('xlsx')} onClick={() => run('xlsx')} data-testid="export-xlsx" className={`${CARD} ${NEUTRAL}`}>
                    <TableIcon size={28} className="text-neutral-400" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-base font-light text-neutral-300">{busy === 'xlsx' ? t('pdf.generating') : t('ws.export.xlsx')}</span>
                      <span className="block text-xs text-neutral-400">{t('ws.export.xlsxHint')}</span>
                    </span>
                  </button>
                  {!canSheet && <Reason id="export-reason-xlsx" text={t('ws.export.needSheet')} />}
                </li>
              )}
            </ul>
          </section>
        )}
      </div>
      {error && (
        <p role="alert" data-testid="export-error" className="mt-3 text-sm font-semibold text-red-400">
          {t('ws.export.error')}
        </p>
      )}
    </BottomSheet>
  );
}
