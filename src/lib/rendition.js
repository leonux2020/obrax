// Rendición de cuentas (accounting statement) as spreadsheet sheets: one project, or several consolidated.
// Pure: it receives the already-computed budget total of each project, so no pricing runs here.

import { cashSummary, expensesByCategory, expensesTotal, laborPool, locationLabel, supplierTotals } from './ledger.js';
import { projectClient, projectPlaceLabel, projectTitle } from './projects.js';
import { getRegion } from './regions.js';
import { fileStem, toValueSheets } from './sheetData.js';

const head = (v) => ({ v, head: true });
const money = (v, bold = false) => ({ v, money: true, bold });
const bold = (v) => ({ v, bold: true });

const when = (ms, locale) => (ms ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(ms)) : '');
// the date PRINTED on a receipt ('YYYY-MM-DD', no time zone: read at noon so no zone can move the day)
const whenDay = (iso, locale) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(`${iso}T12:00:00`)) : '');

/** Cash balance of one project: collected - expenses - advances to workers. */
export function projectBalance(project, budget) {
  const cash = cashSummary(budget ?? 0, project.payments);
  const spent = expensesTotal(project.expenses);
  const advanced = laborPool(0, project.advances).advanced;
  return { budget: budget ?? 0, paid: cash.paid, pending: cash.pending, spent, advanced, balance: Math.round((cash.paid - spent - advanced) * 100) / 100 };
}

/**
 * @param projects  projects to include (1 = individual rendición, several = consolidated)
 * @param totals    Map(projectId -> budget total with tax, or null when the quote is incomplete)
 * @param ctx       { t, locale, currency }
 * @returns [{ name, rows, widths }]
 */
export function buildRenditionSheets(projects, totals, { t, locale = 'es', currency = '' }) {
  const single = projects.length === 1;
  const withProject = (cells, p) => (single ? cells : [projectTitle(p) || t('proj.untitled'), ...cells]);
  const projCol = single ? [] : [head(t('xl.project'))];
  const widthsWith = (w) => (single ? w : [28, ...w]);

  // ---- summary ------------------------------------------------------------------------------------------
  const summary = [];
  if (single) {
    const p = projects[0];
    const b = projectBalance(p, totals.get(p.id));
    summary.push(
      [{ v: t('xl.title'), title: true }, t('doc.nonTax')], // the header row also says it is not a tax document
      [bold(t('xl.project')), projectTitle(p) || t('proj.untitled')],
      [bold(t('xl.client')), projectClient(p) || ''],
      [bold(t('xl.dates')), [p.startDate, p.endDate].filter(Boolean).join(' → ')],
      [bold(t('xl.location')), projectPlaceLabel(p) || locationLabel(p.location)], // the report keeps the coordinates when the job has neither a name nor a city
      [bold(t('xl.currency')), currency],
      [],
      [head(t('xl.concept')), head(t('xl.amount'))],
      [t('xl.budget'), money(b.budget)],
      [t('xl.paid'), money(b.paid)],
      [t('xl.pending'), money(b.pending)],
      [t('xl.expenses'), money(b.spent)],
      [t('xl.advances'), money(b.advanced)],
      [bold(t('xl.balance')), money(b.balance, true)]
    );
    // Hoja 1, financial summary of the rendición: the fund handed to the site (adelantos / caja chica) against what was spent, the balance
    // still to account for, and where the money went (by category and by shop). The detail of every receipt line is Hoja 2.
    const fund = cashSummary(0, p.payments).paid;
    summary.push(
      [],
      [head(t('xl.fundVs')), head(t('xl.amount'))],
      [t('xl.fund'), money(fund)],
      [t('xl.spentTotal'), money(b.spent)],
      [bold(t('xl.toRender')), money(Math.round((fund - b.spent) * 100) / 100, true)],
      [],
      [head(t('xl.byCategory')), head(t('xl.amount')), head(t('xl.share'))]
    );
    const pct = (v) => (b.spent > 0 ? new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(v / b.spent) : '');
    for (const g of expensesByCategory(p.expenses)) summary.push([t(`exp.cat.${g.category}`), money(g.total), pct(g.total)]);
    summary.push([bold(t('xl.total')), money(b.spent, true), b.spent > 0 ? pct(b.spent) : ''], [], [head(t('xl.bySupplier')), head(t('xl.amount')), head(t('xl.lines'))]);
    for (const g of supplierTotals(p.expenses)) summary.push([g.name || t('exp.noSupplier'), money(g.total), g.count]);
    summary.push([bold(t('xl.total')), money(b.spent, true), p.expenses.length]);
  } else {
    summary.push(
      [{ v: t('xl.titleGlobal'), title: true }, t('doc.nonTax')],
      [],
      [head(t('xl.project')), head(t('xl.client')), head(t('xl.currency')), head(t('xl.budget')), head(t('xl.paid')), head(t('xl.pending')), head(t('xl.expenses')), head(t('xl.advances')), head(t('xl.balance'))]
    );
    const sum = { budget: 0, paid: 0, pending: 0, spent: 0, advanced: 0, balance: 0 };
    for (const p of projects) {
      const b = projectBalance(p, totals.get(p.id));
      for (const k of Object.keys(sum)) sum[k] += b[k];
      summary.push([projectTitle(p) || t('proj.untitled'), projectClient(p) || '', getRegion(p.draft.regionCode)?.currency ?? '', money(b.budget), money(b.paid), money(b.pending), money(b.spent), money(b.advanced), money(b.balance)]);
    }
    // one grand total only when every project is in the same currency: summing different currencies is meaningless
    const currencies = new Set(projects.map((p) => getRegion(p.draft.regionCode)?.currency));
    if (currencies.size === 1) {
      summary.push([bold(t('xl.total')), '', [...currencies][0], money(sum.budget, true), money(sum.paid, true), money(sum.pending, true), money(sum.spent, true), money(sum.advanced, true), money(sum.balance, true)]);
    }
  }

  // ---- detail sheets ---------------------------------------------------------------------------------------
  const expenses = [[...projCol, head(t('xl.date')), head(t('xl.docType')), head(t('xl.docNumber')), head(t('xl.supplier')), head(t('xl.taxId')), head(t('xl.description')), head(t('xl.category')), head(t('xl.quantity')), head(t('xl.unitPrice')), head(t('xl.net')), head(t('xl.tax')), head(t('xl.grossTotal')), head(t('xl.currency')), head(t('xl.payment')), head(t('xl.returnDate')), head(t('xl.returned'))]];
  const payments = [[...projCol, head(t('xl.date')), head(t('xl.note')), head(t('xl.amount'))]];
  const advances = [[...projCol, head(t('xl.date')), head(t('xl.worker')), head(t('xl.amount'))]];
  const logbook = [[...projCol, head(t('xl.date')), head(t('xl.entry'))]];
  for (const p of projects) {
    for (const e of p.expenses) {
      // one row per receipt line, in the order of a financial statement: date, document type + folio, shop + tax id, product, category,
      // quantity, unit price, net, tax, total paid, currency, payment method (+ rental return). Net / tax are this line's share of the document's.
      const cur = e.currency || getRegion(p.draft.regionCode)?.currency || currency;
      expenses.push(
        withProject(
          [
            whenDay(e.date, locale) || when(e.at, locale),
            e.documentType ? t(`exp.doc.${e.documentType}`) : '',
            e.documentNumber ?? '',
            // the branch travels with the shop ("Sodimac - Via Roma 123"): the column layout of the sheet does not change
            e.sucursal ? [e.supplier, e.sucursal].filter(Boolean).join(' - ') : e.supplier,
            e.vendorTaxId ?? '',
            e.description,
            t(`exp.cat.${e.category}`),
            e.quantity ?? '',
            e.unitPrice ? money(e.unitPrice) : '',
            e.netAmount !== undefined ? money(e.netAmount) : '',
            e.taxAmount !== undefined ? money(e.taxAmount) : '',
            money(e.amount),
            cur,
            e.paymentMethod ? t(`exp.pay.${e.paymentMethod}`) : '',
            e.returnDate,
            e.returnDate ? t(e.returned ? 'common.yes' : 'common.no') : '',
          ],
          p
        )
      );
    }
    for (const x of p.payments) payments.push(withProject([when(x.at, locale), x.note, money(x.amount)], p));
    for (const x of p.advances) advances.push(withProject([when(x.at, locale), x.worker, money(x.amount)], p));
    for (const x of p.logbook) logbook.push(withProject([when(x.at, locale), x.text], p));
  }

  // 0-based columns that hold AMOUNTS (the visual design of the live Sheet gives them the currency format, sheetFormat.js). In a consolidated
  // rendición every tab starts with the project column, which shifts everything one place to the right.
  const at = (...cols) => cols.map((c) => (single ? c : c + 1));
  const cur = currency || '';
  return [
    { name: t('xl.sheet.summary'), rows: summary, widths: single ? [34, 28, 14] : [28, 22, 10, 16, 16, 16, 16, 16, 16], moneyCols: single ? [1] : [3, 4, 5, 6, 7, 8], currency: cur },
    { name: t('xl.sheet.expenses'), rows: expenses, widths: widthsWith([14, 16, 14, 24, 18, 36, 20, 10, 14, 14, 14, 14, 9, 16, 14, 10]), moneyCols: at(8, 9, 10, 11), currency: cur }, // unit price, net, tax, total paid
    { name: t('xl.sheet.payments'), rows: payments, widths: widthsWith([14, 36, 14]), moneyCols: at(2), currency: cur },
    { name: t('xl.sheet.advances'), rows: advances, widths: widthsWith([14, 26, 14]), moneyCols: at(2), currency: cur },
    { name: t('xl.sheet.logbook'), rows: logbook, widths: widthsWith([14, 80]) },
  ];
}

/**
 * The rendición as PURE VALUES (strings / finite numbers only; every style hint of the builders above is stripped): the exact payload of the
 * Google Sheets API and of the offline queue. [{ name, rows: (string|number)[][], widths }]
 */
export function buildRenditionData(projects, totals, ctx) {
  return toValueSheets(buildRenditionSheets(projects, totals, ctx));
}

/**
 * The consolidated rendición of several projects as pure values (it goes to Drive / the offline queue; it is never downloaded).
 * One grand total only when every project shares the currency.
 */
export function buildGlobalRenditionData(projects, totals, { t, locale = 'es' }) {
  const currencies = new Set(projects.map((p) => getRegion(p.draft.regionCode)?.currency));
  const first = getRegion(projects[0]?.draft.regionCode);
  return buildRenditionData(projects, totals, { t, locale, currency: currencies.size === 1 ? first?.currency ?? '' : '' });
}

/**
 * The title of the living spreadsheet of these projects (no date: the same job keeps ONE Sheet that is refreshed, never a new file per day).
 * "rendicion-Casa-Norte", or "rendicion-global" for a consolidated one.
 */
export function renditionTitle(projects, { t, global = false }) {
  const stem = !global && projects.length === 1 ? fileStem(projectTitle(projects[0]), 'obra') : fileStem(t('xl.file.global'), 'global');
  return `${fileStem(t('xl.file.prefix'), 'rendicion')}-${stem}`;
}
