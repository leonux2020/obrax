import { useId, useMemo, useState } from 'react';
import { useI18n } from '../../lib/i18n.jsx';
import { dayOf, expensesTotal } from '../../lib/ledger.js';
import { sanitizeText } from '../../lib/sanitize.js';
import BottomSheet from '../BottomSheet.jsx';
import { DateInput, NumberField, TextField } from '../ui.jsx';
import Block from './Block.jsx';
import QueueList from './QueueList.jsx';
import ReceiptStack from './ReceiptStack.jsx';
import { ReceiptIcon } from './icons.jsx';

/**
 * The auditor's total, where the x used to be: everything the project spent, in the project's BASE currency (the frozen `amountBase` of every
 * foreign receipt, see fx.js). It follows the list live (a returned rental, a deleted line, a receipt just saved) because it is computed from it.
 */
function TotalAuditor({ expenses }) {
  const { t, money } = useI18n();
  const total = useMemo(() => expensesTotal(expenses), [expenses]);
  return (
    <div className="flex min-w-0 shrink-0 flex-col items-end justify-center pt-0.5 text-right" role="status" aria-live="polite" data-testid="expenses-total" data-total={total}>
      <span className="text-xs font-medium uppercase text-neutral-500">{t('rcpt.total')}</span>
      <span className={`max-w-[11rem] truncate text-xl font-medium leading-tight tabular-nums ${total < 0 ? 'text-brand-500' : 'text-neutral-200'}`} data-testid="expenses-total-amount">
        {money(total)}
      </span>
    </div>
  );
}

/**
 * The ONE manual expense form of the app (19A): an expense without a receipt, typed by hand, 100 % offline (no Gemini key, no network). Both entries open THIS sheet:
 * "+ Gasto" in the Gastos sheet and "Ingresar gasto sin boleta" in the receipt flow. The amount is typed on the app's own NumberPad (the OS keyboard never opens), the
 * concept and the shop are short optional texts and the day is today unless changed. `onSave({ amount, description, supplier, date })` hands over the raw input: the
 * owner builds the record through the ledger's own constructors (workspaceModel.buildManualExpense) and asks about a possible duplicate.
 */
export function ManualExpenseSheet({ onSave, onClose }) {
  const { t, region } = useI18n();
  const dateId = useId();
  const [amount, setAmount] = useState(null);
  const [what, setWhat] = useState('');
  const [supplier, setSupplier] = useState('');
  const [date, setDate] = useState(() => dayOf(Date.now()));
  const ready = typeof amount === 'number' && amount > 0;
  return (
    <BottomSheet title={t('exp.manual.title')} onClose={onClose} dock autoFocus={false}>
      <form
        className="mt-3 space-y-5 pb-2"
        data-testid="expense-manual"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) onSave({ amount, description: what, supplier, date });
        }}
      >
        <NumberField label={t('rcpt.amount')} unit={region.currency} decimals={region.digits} value={amount} onChange={setAmount} testId="expense-amount" />
        <TextField flat label={t('exp.manual.what')} value={what} maxLength={120} sanitize={(v) => sanitizeText(v, 120)} onChange={setWhat} testId="expense-desc" />
        <TextField flat label={t('ws.supplier.label')} optional={t('common.optional')} value={supplier} maxLength={60} sanitize={(v) => sanitizeText(v, 60)} onChange={setSupplier} testId="expense-supplier" />
        <div>
          <label htmlFor={dateId} className="label">
            {t('adv.date')}
          </label>
          <DateInput id={dateId} value={date} onChange={(e) => setDate(e.target.value)} data-testid="expense-date" />
        </div>
        <button
          type="submit"
          disabled={!ready}
          data-testid="expense-save"
          className="flex min-h-[56px] w-full items-center justify-center rounded-2xl bg-brand px-4 text-base font-semibold text-black transition active:scale-95 active:opacity-70 disabled:opacity-40"
        >
          {t('exp.manual.save')}
        </button>
      </form>
    </BottomSheet>
  );
}

/**
 * ZONE B, "Gastos y boletas": the receipt stack (expenses grouped by supplier), the receipts still waiting for a connection (deferred queue) and,
 * for rented tools, the return date with its one-tap "returned" switch and the hourglass when it falls due. The sheet has no x: the total of the
 * project sits in its corner and the sheet closes the native way (Back, swipe down, backdrop).
 */
export default function ExpensesBlock({ expenses, queued, receipts, onChange, open, onToggle, onAdd = null }) {
  const { t } = useI18n();
  return (
    <Block
      icon={<ReceiptIcon size={32} />}
      label={t('ws.menu.expenses')}
      id="expenses"
      title={t('ws.expenses')}
      open={open}
      onToggle={onToggle}
      testId="ws-expenses"
      headerAction={<TotalAuditor expenses={expenses} />}
    >
      {onAdd && (
        // "+ Gasto": an expense without a receipt, typed by hand (offline, no key). Only offered when `onAdd` is given: never on a closed job
        <button type="button" onClick={onAdd} data-testid="exp-add" className="mb-3 flex min-h-[44px] items-center rounded-full bg-white/5 px-5 text-sm font-light text-brand/90 transition active:scale-95 active:opacity-70">
          {t('exp.manual.add')}
        </button>
      )}
      <QueueList rows={queued} onRetry={receipts?.retry} onDiscard={receipts?.discard} onAccept={receipts?.accept} />
      {expenses.length === 0 && queued.length === 0 && <p className="text-sm text-neutral-400">{t('ws.noExpenses')}</p>}
      <ReceiptStack expenses={expenses} onChange={onChange} />
    </Block>
  );
}
