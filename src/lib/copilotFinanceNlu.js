// The finance brain of the Copilot. Three layers, ONE place for the language and the arithmetic of money questions:
//
//   1. parseFinanceQuery(question, { lang, now })  -> { isFinance, facet, period, scope, lang }       what is being asked (es / it / en), on accent-free text
//   2. computeFinanceSnapshot(project, { now, period, budget })                                       exact figures of ONE job (cents), straight from ledger.js / projectHealth.js
//      composeFinanceAnswer(parsed, ctx)                                                              the answer in 1-2 sentences ('' = this is not mine / nothing to say)
//      composeFinanceSummary(ctx)                                                                     the verified summary the agent says when there is no connection
//   3. formatFinanceForGrounding(ctx)                                                                 ONE compact <CUBRAX_FINANCE> block of verified figures for Gemini
//
// facet: 'complex' is the ANTI-HIJACK gate (cause, strategy, simulation, grouping, item detail or another domain mixed in: a fixed template must NOT answer it; Gemini does, with the
// grounding block). The deterministic facets are 'tax_summary', 'cash_box', 'available', 'receivables', 'advances', 'top_expense', 'spent'; 'budget', 'health' and 'pace' are only
// recognised (the older shortcut of copilot.js keeps answering them, word for word).
// Arithmetic is never redone here: tax = ledger.taxIncluded, cash = ledger.projectLiquidity, reserve = ledger.projectTaxReserve, the portfolio = ledger.globalBreakdown (BY CURRENCY: two
// currencies are never added together), the quote = copilotAudit.budgetOf, money = copilotAudit.formatMoney (CLP 0 decimals, EUR 2...). Every amount is a whole number of cents.

import { baseOf } from './fx.js';
import { advancesByWorker, cashSummary, dayOf, expensesByCategory, expensesTotal, globalBreakdown, globalTaxLabel, isActiveProject, projectLiquidity, projectMarket, projectTaxRate, projectTaxReserve, supplierTotals, taxIncluded } from './ledger.js';
import { budgetOf, formatMoney } from './copilotAudit.js';
import { computeBurnRate, computeProjectHealth } from './projectHealth.js';
import { getRegion } from './regions.js';

const LANGS = ['es', 'it', 'en'];
const isObject = (x) => x !== null && typeof x === 'object';
const arr = (v) => (Array.isArray(v) ? v : []);
const list = (v) => arr(v).filter(isObject);
const round2 = (n) => Math.round(n * 100) / 100;
const attempt = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback; // silent healing: a figure that cannot be computed is a gap, never a crash
  }
};
const langOf = (l) => (LANGS.includes(l) ? l : 'en'); // the three languages of the Copilot; anything else is answered in English
const fill = (s, params) => Object.entries(params).reduce((out, [k, v]) => out.split(`{${k}}`).join(String(v)), s);
const fold = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

/** Typed text -> one short line without control characters or angle brackets (it travels inside a prompt: it cannot open a tag or a new section). */
export const flat = (v, max = 60) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

// ---- expenses: the day of each one and the biggest ones ---------------------------------------------------------------------------------------------

/** YYYY-MM-DD of an expense: its printed date, else the day it was saved, else '' (undated: it never falls inside a period). */
export const expenseDay = (e) => (isObject(e) && typeof e.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date) ? e.date : Number(e?.at) > 0 ? dayOf(Number(e.at)) : '');

/**
 * The biggest expenses, by amount (`baseOf`: the frozen base amount of a foreign line wins), as `{ concept, amount, date }`. Only amounts > 0 count (a discount does not); a tie goes to the
 * newest day, then to the input order. Junk never throws. `concept` is the description, else the supplier ('' when neither).
 */
export function topExpenseRows(expenses, limit = 3) {
  const rows = [];
  arr(expenses).forEach((e, i) => {
    if (!isObject(e)) return;
    const cents = Math.round(baseOf(e) * 100);
    if (cents > 0) rows.push({ concept: flat(e.description) || flat(e.supplier), cents, date: expenseDay(e), i });
  });
  rows.sort((a, b) => b.cents - a.cents || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) || a.i - b.i);
  return rows.slice(0, Math.max(0, Math.floor(Number(limit)) || 0)).map((r) => ({ concept: r.concept, amount: r.cents / 100, date: r.date }));
}

// ---- layer 1: the calendar ---------------------------------------------------------------------------------------------------------------------------

const NUMBER_WORDS = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, quince: 15, veinte: 20, treinta: 30, due: 2, tre: 3, quattro: 4, cinque: 5, sei: 6, sette: 7, otto: 8, nove: 9, dieci: 10, quindici: 15, venti: 20, trenta: 30, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20, thirty: 30 };
const NUM = `(\\d{1,3}|${Object.keys(NUMBER_WORDS).join('|')})`;
const LAST_N = new RegExp(`\\b(?:ultim[oa]s|ultime|ultimi|past|last|scors[oie]|en los|en las|durante los|durante las|negli ultimi|nelle ultime)\\s+${NUM}\\s+(dias?|giorni|days?|semanas?|settimane|weeks?|meses|mesi|months?)\\b`);
// the order matters: the most specific phrase first ("semana pasada" before "la semana")
const PERIODS = [
  ['past_week', /\b(?:ultima semana|ultima settimana|past week)\b/],
  ['past_month', /\b(?:ultimo mes|ultimo mese|past month)\b/],
  ['last_week', /\b(?:semana pasada|semana anterior|pasada semana|settimana scorsa|scorsa settimana|last week|previous week)\b/],
  ['last_month', /\b(?:mes pasado|mes anterior|pasado mes|mese scorso|scorso mese|last month|previous month)\b/],
  ['yesterday', /\b(?:ayer|ieri|yesterday)\b/],
  ['this_week', /\b(?:esta semana|la semana actual|la semana|questa settimana|this week|current week)\b/],
  ['this_month', /\b(?:este mes|el mes actual|el mes|del mes|questo mese|this month|current month)\b/],
  ['today', /\b(?:hoy|oggi|today)\b/],
];

const at = (base, plusDays) => dayOf(new Date(base.getFullYear(), base.getMonth(), base.getDate() + plusDays).getTime());
/** The calendar days `{ kind, from, to }` of a period on the LOCAL calendar of `now` (weeks run Monday to Sunday, a month is the whole calendar month; "last N days" ends today, today included). */
function periodFor(kind, when, days) {
  const d = new Date(when);
  const monday = -((d.getDay() + 6) % 7);
  if (kind === 'today') return { kind, from: at(d, 0), to: at(d, 0) };
  if (kind === 'yesterday') return { kind, from: at(d, -1), to: at(d, -1) };
  if (kind === 'this_week') return { kind, from: at(d, monday), to: at(d, monday + 6) };
  if (kind === 'last_week') return { kind, from: at(d, monday - 7), to: at(d, monday - 1) };
  if (kind === 'this_month') return { kind, from: dayOf(new Date(d.getFullYear(), d.getMonth(), 1).getTime()), to: dayOf(new Date(d.getFullYear(), d.getMonth() + 1, 0).getTime()) };
  if (kind === 'last_month') return { kind, from: dayOf(new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime()), to: dayOf(new Date(d.getFullYear(), d.getMonth(), 0).getTime()) };
  return { kind: 'last_n_days', days, from: at(d, -(days - 1)), to: at(d, 0) };
}

/** The period of a folded text and the text without those words: `{ period, rest }`. */
function takePeriod(text, when) {
  const strip = (m) => `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`.replace(/\s+/g, ' ').trim();
  const n = LAST_N.exec(text);
  if (n) {
    const count = /^\d+$/.test(n[1]) ? Number(n[1]) : NUMBER_WORDS[n[1]];
    const unit = n[2];
    const days = count * (/^(?:semana|settiman|week)/.test(unit) ? 7 : /^(?:mes|mesi|month)/.test(unit) ? 30 : 1);
    if (days >= 1 && days <= 366) return { period: periodFor('last_n_days', when, days), rest: strip(n) };
  }
  for (const [kind, rx] of PERIODS) {
    const m = rx.exec(text);
    if (!m) continue;
    const days = kind === 'past_week' ? 7 : kind === 'past_month' ? 30 : 0;
    return { period: periodFor(days ? 'last_n_days' : kind, when, days), rest: strip(m) };
  }
  return { period: null, rest: text };
}

// ---- layer 1: the words of the site (es / it / en, on text without accents) -----------------------------------------------------------------------------

const FINANCE = /\b(?:desglos\w*|desgloc\w*|breakdown|gast\w*|spen[dt]\w*|spes[aeo]\w*|spese|expenses?|costos?|costs?|egresos?|boletas?|facturas?|invoices?|fatture|presupuest\w*|budget\w*|preventiv\w*|iva|igv|vat|impuestos?|taxes?|tax|imposta|tasse|cobr\w*|deben|deuda\w*|owed|owe|owes|receivables?|outstanding|crediti|incass\w*|devono|anticip\w*|adelant\w*|advances?|acconti?|saldo|disponible\w*|available|remanente|residuo|rimanent\w*|remaining|margen\w*|margin\w*|utilidad\w*|utile|ganancias?|beneficios?|rentabil\w*|profit\w*|descuentos?|rebajas?|sconto|scont\w+|discount\w*|plata|dinero|money|soldi|neto|bruto|net|gross|pagos?|pagad\w*|payments?|pagament\w*|paid)\b/;
const TAX = /\b(?:iva|igv|vat|impuestos?|taxes?|tax|imposta|tasse|neto|bruto|net|gross|exent\w*|esente|exempt\w*)\b/;
const ADV = /\b(?:anticipos?|adelantos?|adelant\w*|anticipi|anticipo|advances?|acconti?)\b/;
const CLIENT = /\b(?:clientes?|clients?|committente)\b/;
const REC = /\b(?:me deben|nos deben|me debe|me adeudan|por cobrar|falta(?:n)? (?:por )?cobrar|me falta cobrar|(?:cobros?|pagos?|estados? de pago) pendientes?|pendientes? de (?:cobro|cobrar|pago)|saldo (?:por|a) cobrar|cuentas? por cobrar|cobrad[oa]s?|cobros|cuanto (?:me )?(?:han )?pagad\w*|crediti|da incassare|incassat\w*|mi devono|devono|owed|owe me|owes me|receivables?|outstanding|unpaid|to collect|collected)\b/;
const CASH = /\b(?:caja(?: chica)?|fondo de caja|fondo caja|liquidez|liquidity|flujo de caja|saldo de caja|(?:plata|dinero|efectivo|cash) en (?:mano|caja)|a favor o en contra|cash(?: on hand| flow|flow)?|petty cash|cassa|fondo cassa|liquidita|in cassa|money in hand|(?:cuanta|cuanto) (?:plata|dinero) (?:tengo|hay)|quanti soldi ho|how much money do i have)\b/;
const BARE_CASH = /^(?:caja|cajas)$/;
const AVAIL = /\b(?:disponible\w*|available|remanente|residuo|rimanent\w*|remaining|presupuesto restante|budget left|saldo restante)\b/;
const BUDGET = /\b(?:presupuest\w*|budget\w*|saldo|preventiv\w*)\b/;
const LEFT = /\b(?:queda\w*|resta\w*|rimane\w*|rimangono|left|remain\w*|sobra\w*|falta\w* gastar)\b/;
const TOP_WORD = /\b(?:mayor|maximo|mas (?:grande|alto|alta|caro|cara|costoso|costosa)|biggest|largest|highest|greatest|most expensive|top|piu (?:grande|alta|alto|cara|costosa)|maggiore|massima)\b/;
const SPEND_WORD = /\b(?:gast\w*|compras?|spes[ae]|expenses?|costs?|costos?|purchases?|acquist\w*|spend\w*)\b/;
const SPENT = /\b(?:gast\w*|boletas?|facturas?|egresos?|spen[dt]\w*|spes[aeo]|spese|expenses?|invoices?|fatture)\b/;
const PACE = /\b(?:ritmo|burn|dias de presupuesto|alcanza (?:el )?presupuesto|cuantos dias.*(?:presupuesto|alcanza|dinero|plata)|how many days.*budget|days of budget|giorni di budget|quanti giorni.*budget)\b/;
const HEALTH = /\b(?:salud|health|salute|estado de (?:la |esta |este )?(?:obra|proyecto)|semaforo|urgencia|project status|stato (?:della|del) (?:cantiere|progetto))\b/;
const PORTFOLIO = /\b(?:cartera|portafolio|portfolio|todas las obras|todos los proyectos|todos mis proyectos|todas mis obras|tutti i (?:cantieri|progetti)|all (?:my )?(?:projects|jobs|sites)|every (?:project|job))\b/;

// ANTI-HIJACK: cause, strategy, simulation, margin, grouping, item detail, or another domain (weather, reminders, writing, photos...) mixed in
const COMPLEX_RX = [
  /\b(?:por que|porque|perche|why)\b/,
  /\bcomo (?:puedo |podria |debo |hago para )?(?:bajar|baja|reducir|reduzco|reduzca|ahorr\w*|recortar|recorto|mejorar|mejoro|optimiz\w*|aumentar|aumento|subir)\b/,
  /\b(?:come|how) (?:posso |possiamo |can i |do i |could i |should i |to )?(?:ridurre|abbassare|risparmiare|migliorare|reduce|lower|cut|save|improve|increase)\b/,
  /\b(?:conviene|convendria|vale la pena|should i|worth it|is it worth|what if|what happens if|que pasa si|que pasaria si|que ocurre si|cosa succede se|cosa succederebbe se)\b/,
  /\balcanz\w*\b.*\bpara\b|\b(?:enough|ci basta|basta per)\b/,
  /\bsi (?:doy|das|aplico|aplicas|hago|hacemos|subo|bajo|cobro|cambio|aumento|agrego|quito|pago|compro|descuento|rebajo|le doy)\b|\bse (?:do|applico|faccio|aumento|riduco|offro)\b|\bif i (?:give|apply|offer|raise|lower|cut|charge|change|add|remove|pay|buy)\b/,
  /\b(?:descuentos?|rebajas?|rebajar|recargo|bonificacion|sconto|scont\w+|ribasso|discount\w*|markdown|surcharge|markup|mark up)\b/,
  /\b(?:simul\w*|escenario|scenario|proyeccion\w*|projection)\b/,
  /\b(?:margen\w*|margin\w*|utilidad\w*|utile|ganancias?|beneficios?|rentabil\w*|redditiv\w*|guadagn\w*|profit\w*)\b/,
  /\b(?:por (?:categoria|rubro|proveedor\w*|partida|item|material\w*|trabajador\w*|obra|dia|semana|mes|tipo|concepto)|per (?:categoria|fornitore|voce|giorno|settimana|mese|tipo)|by (?:category|supplier|vendor|item|material|worker|day|week|month|type)|desglos\w*|desgloc\w*|breakdown|break down|clasific\w*|agrup\w*|ranking)\b/,
  /\ben que (?:gast\w*|se (?:me )?fue|invert\w*) mas\b|\ben que se (?:me )?fue\b|\bdonde (?:se me )?(?:fue|va|gaste|gasto)\b|\bdove ho speso\b|\bwhere (?:did|do) i (?:spend|spent)\b|\bwhat (?:did|do) i (?:spend|spent) (?:the )?most\b/,
  // an item, not the job: "gasté en cemento", "gasto de fierro", "how much did I spend on cement", "quanto ho speso per il cemento"
  /\b(?:gast\w*|spen[dt]\w*|spes[aeo])\s+(?:en|por|con|a|de|del|on|for|in|per|su)\s+(?:(?:el|la|los|las|lo|un|una|unos|unas|mi|mis|the|my|il|lo|i|gli|le|uno)\s+)?(?!(?:obra|proyecto|total|todo|toda|general|project|job|totale|cantiere|progetto|site|este|esta|ese|esa|mes|dia|dias|semana|ano|year|day|week|month|periodo|period|por|para|favor|que|dime|con|sin|del|los|las|una|uno|the|mis|and|per|tutto|ora|ahora|now|hoy|today)\b)[a-z]{3,}/,
  // another domain: weather, agenda, contacts, writing, photos
  /\b(?:clima|lluvi\w*|llover|llueve|pronostic\w*|temperatur\w*|meteo|weather|forecast|rain\w*|piogg\w*|piove|recordatori\w*|remind\w*|promemoria|bitacora|logbook|llama\w*|llamar|telefon\w*|contacto|correo|mensaje|email|redact\w*|escrib\w*|analiz\w*|resum\w*|explic\w*|compar\w*|recomien\w*|suger\w*|consej\w*|informe|que hago|que opinas|write|draft|analy[sz]e|explain|compare|summar\w*|scriv\w*|spieg\w*|riassun\w*|confront\w*|foto|imagen|image|photo)\b/,
];

/**
 * What a question about money is asking.
 * @returns {{ isFinance: boolean, facet: string|null, period: ({kind, from, to, days?}|null), scope: 'portfolio'|null, lang: 'es'|'it'|'en' }}
 */
export function parseFinanceQuery(question, { lang = 'es', now } = {}) {
  const language = langOf(lang);
  const none = { isFinance: false, facet: null, period: null, scope: null, lang: language };
  try {
    const text = fold(typeof question === 'string' ? question : '');
    if (!text) return none;
    const { period, rest: t } = takePeriod(text, Number.isFinite(now) ? now : Date.now());
    if (!(FINANCE.test(t) || CASH.test(t) || HEALTH.test(t) || PACE.test(t) || (TOP_WORD.test(t) && SPEND_WORD.test(t)))) return none;
    const base = { isFinance: true, period, scope: PORTFOLIO.test(text) ? 'portfolio' : null, lang: language };
    if (COMPLEX_RX.some((rx) => rx.test(t))) return { ...base, facet: 'complex' };

    const hits = {};
    hits.tax = TAX.test(t);
    hits.advances = ADV.test(t) && !CLIENT.test(t);
    hits.receivables = REC.test(t) || (ADV.test(t) && CLIENT.test(t));
    hits.pace = PACE.test(t);
    hits.available = !hits.pace && (AVAIL.test(t) || (BUDGET.test(t) && LEFT.test(t)));
    hits.cash_box = CASH.test(t) && !hits.available && !BARE_CASH.test(t); // a single word "¿Caja?" is as ambiguous as "¿Cuánto me queda?": it goes to Gemini (with the verified figures)
    hits.top_expense = TOP_WORD.test(t) && SPEND_WORD.test(t);
    hits.spent = !hits.top_expense && !hits.pace && SPENT.test(t);
    hits.health = HEALTH.test(t);
    hits.budget = BUDGET.test(t);

    // two of the new facets (or one of them next to spending / health) in the same question are not ONE template
    const fresh = ['tax', 'advances', 'receivables', 'available', 'cash_box'].filter((k) => hits[k]);
    const old = ['top_expense', 'spent', 'pace', 'health'].filter((k) => hits[k]);
    if (fresh.length > 1 || (fresh.length === 1 && old.length > 0)) return { ...base, facet: 'complex' };

    const order = [['tax', 'tax_summary'], ['advances', 'advances'], ['receivables', 'receivables'], ['pace', 'pace'], ['available', 'available'], ['cash_box', 'cash_box'], ['top_expense', 'top_expense'], ['spent', 'spent'], ['health', 'health'], ['budget', 'budget']];
    const found = order.find(([k]) => hits[k]);
    return { ...base, facet: found ? found[1] : null };
  } catch {
    return none;
  }
}

// ---- layer 2: the exact figures of ONE job -----------------------------------------------------------------------------------------------------------

const inPeriod = (e, period) => {
  const d = expenseDay(e);
  return d !== '' && d >= period.from && d <= period.to;
};

/** What was spent inside a period (and what cannot be placed in any period): `{ spent, count, undated, top }`. */
function spentIn(expenses, period) {
  const rows = list(expenses);
  const inside = rows.filter((e) => inPeriod(e, period));
  return { spent: expensesTotal(inside), count: inside.length, undated: rows.filter((e) => expenseDay(e) === '').length, top: topExpenseRows(inside, 1)[0] ?? null };
}

/** The tax figures of a quote total: the ledger's own `taxIncluded`, so the subtotal + tax always add up to the total. */
function quoteParts(project, total) {
  const rate = projectTaxRate(project);
  const tax = total === null ? null : taxIncluded(total, rate);
  return { rate, tax, subtotal: total === null ? null : round2(total - tax), appliedTaxPct: round2(rate * 100), taxExempt: rate === 0 };
}

/**
 * The verified figures of a job. `budget` is the quote total with tax when the caller already has it (else the project's own quote); `period` = `{ from, to }` of parseFinanceQuery.
 * null = the figure does not exist yet (no valid quote), never a made-up number.
 */
export function computeFinanceSnapshot(project, { now, period = null, budget = null } = {}) {
  const p = isObject(project) ? project : {};
  const when = Number.isFinite(now) ? now : Date.now();
  const expenses = list(p.expenses);
  const total = budgetOf(p, budget, when);
  const quote = quoteParts(p, total);
  const cash = cashSummary(total ?? 0, list(p.payments));
  const spent = expensesTotal(expenses);
  const region = getRegion(p.draft?.regionCode);
  const crew = advancesByWorker(list(p.crew), list(p.advances), list(p.discounts));
  const workers = crew.rows.filter((r) => r.total > 0 || r.discounted > 0).map((r) => ({ name: flat(r.worker?.name) || '—', advanced: r.total, discounted: r.discounted }));
  if (crew.looseTotal > 0) workers.push({ name: '', advanced: crew.looseTotal, discounted: crew.looseDiscounted });
  workers.sort((a, b) => b.advanced - a.advanced);
  const inside = period ? spentIn(expenses, period) : null;
  return {
    currency: region?.currency ?? '',
    taxName: region?.taxName ?? '',
    total,
    subtotal: quote.subtotal,
    tax: quote.tax,
    appliedTaxPct: quote.appliedTaxPct,
    taxExempt: quote.taxExempt,
    collected: cash.paid,
    pendingFromClient: total === null ? null : cash.pending,
    overpaid: total !== null && cash.overpaid ? round2(cash.paid - total) : 0,
    spent,
    advances: expensesTotal(list(p.advances)),
    cashOnHand: projectLiquidity(p),
    taxReserve: projectTaxReserve(p),
    budgetRemaining: total === null ? null : round2(total - spent),
    undatedCount: expenses.filter((e) => expenseDay(e) === '').length,
    period,
    periodSpent: inside ? inside.spent : null,
    periodCount: inside ? inside.count : 0,
    periodUndatedCount: inside ? inside.undated : 0,
    periodTopExpense: inside ? inside.top : null,
    byCategory: expensesByCategory(expenses),
    topSuppliers: supplierTotals(expenses).filter((s) => s.name),
    advancesByWorker: workers,
    burnRate: attempt(() => computeBurnRate(p, { budget: total, now: when }), { spent, spentPct: null, dailyBurn: null, daysToBudgetZero: null, pace: 'unknown' }),
    health: attempt(() => computeProjectHealth(p, { budget: total, now: when }), { score: null, status: 'unknown', factors: [] }),
  };
}

// ---- layer 2: the words of the answers ---------------------------------------------------------------------------------------------------------------

const plural = (n, one, many) => (n === 1 ? one : many);
const TEXT = {
  es: {
    when: { today: 'Hoy', yesterday: 'Ayer', this_week: 'Esta semana', last_week: 'La semana pasada', this_month: 'Este mes', last_month: 'El mes pasado', last_n_days: 'En los últimos {n} días' },
    of: { today: 'de hoy', yesterday: 'de ayer', this_week: 'de esta semana', last_week: 'de la semana pasada', this_month: 'de este mes', last_month: 'del mes pasado', last_n_days: 'de los últimos {n} días' },
    spentP: '{when} gastaste {amount}{count}.', records: ['registro', 'registros'], noSpend: 'No hay gastos registrados en ese período.',
    undated: ['Hay 1 gasto sin fecha que no entra en este cálculo.', 'Hay {n} gastos sin fecha que no entran en este cálculo.'],
    top: 'El mayor gasto {of} fue {what}.', noTop: 'No hubo gastos en ese período.',
    cash: 'Caja en mano: {cash} (cobrado {collected}, menos gastos {spent} y anticipos {advances}).', reserve: ' De lo cobrado, {reserve} es reserva de {tax}: apártalo, no es ganancia.', negative: ' Estás financiando la obra con tu dinero.',
    left: 'Presupuesto restante por gastar: {left}.', leftOver: 'Presupuesto restante por gastar: ya excedido en {over}.', leftNone: 'Presupuesto restante por gastar: sin presupuesto válido todavía (faltan medidas).', onHand: ' Caja en mano (disponible): {cash}.',
    tax: 'Subtotal sin {tax}: {sub}; {tax} {pct} %: {amount}; Total con {tax}: {total}.', taxExempt: 'Subtotal sin {tax}: {sub}; Exento de {tax} (0 %); Total con {tax}: {total}.', taxNone: 'Aún no hay presupuesto válido para calcular el {tax} (faltan medidas).', taxReserve: ' Reserva de {tax} sobre lo cobrado: {reserve}.',
    rec: 'Te falta cobrar {pending} de {total}; ya cobraste {collected}.', recFull: 'Ya cobraste el 100 % del presupuesto ({collected}).', recOver: 'El cliente pagó {over} de más: cobrado {collected} sobre un presupuesto de {total}.', recNone: 'Llevas cobrado {collected}; sin presupuesto válido no puedo calcular lo pendiente.',
    adv: 'Anticipos a la cuadrilla: {total}. Por trabajador: {list}.', advNone: 'No hay anticipos a la cuadrilla registrados.', more: ' y {n} más', loose: '(sin asignar)', genericTax: 'impuesto',
    pRec: 'Por cobrar, cada moneda por separado: {list}.', pRecNone: 'No hay cobros pendientes.', pCash: 'Caja en mano por moneda: {list}.', pCashTax: ' Reserva de {tax} a apartar: {list}.', pAvail: 'Caja en mano (disponible) por moneda: {list}.',
    pSpent: 'Gastado, cada moneda por separado: {list}.', pSpentP: '{when} gastaste, cada moneda por separado: {list}.', pAdv: 'Anticipos a la cuadrilla, cada moneda por separado: {list}.', pTax: 'Reserva de {tax} sobre lo cobrado, cada moneda por separado: {list}.', pTaxNone: 'Aún no hay reserva de {tax}: nada cobrado con impuesto.',
    unknown: ['{n} obra sin presupuesto válido no cuenta.', '{n} obras sin presupuesto válido no cuentan.'],
    off: 'Sin conexión no puedo consultar a la IA; esto es lo verificado en CUBRAX de {name}: presupuesto {total}; cobrado {collected}; gastado {spent}; anticipos {advances}; caja en mano {cash}; reserva de {tax} {reserve}.', offNoQuote: 'sin cifra válida todavía',
    offAll: 'Sin conexión no puedo consultar a la IA; esto es lo verificado en CUBRAX, cada moneda por separado: {list}.', offLine: '{code} cobrado {collected}, gastado {spent}, caja en mano {cash}, por cobrar {owed}',
  },
  it: {
    when: { today: 'Oggi', yesterday: 'Ieri', this_week: 'Questa settimana', last_week: 'La settimana scorsa', this_month: 'Questo mese', last_month: 'Il mese scorso', last_n_days: 'Negli ultimi {n} giorni' },
    of: { today: 'di oggi', yesterday: 'di ieri', this_week: 'di questa settimana', last_week: 'della settimana scorsa', this_month: 'di questo mese', last_month: 'del mese scorso', last_n_days: 'degli ultimi {n} giorni' },
    spentP: '{when} hai speso {amount}{count}.', records: ['registrazione', 'registrazioni'], noSpend: 'Non ci sono spese registrate in quel periodo.',
    undated: ["C'è 1 spesa senza data che non rientra in questo calcolo.", 'Ci sono {n} spese senza data che non rientrano in questo calcolo.'],
    top: 'La spesa maggiore {of} è {what}.', noTop: 'Nessuna spesa in quel periodo.',
    cash: 'Cassa in mano: {cash} (incassato {collected}, meno spese {spent} e anticipi {advances}).', reserve: ' Di quanto incassato, {reserve} è riserva di {tax}: mettila da parte, non è guadagno.', negative: ' Stai anticipando tu i soldi del cantiere.',
    left: 'Budget residuo da spendere: {left}.', leftOver: 'Budget residuo da spendere: già superato di {over}.', leftNone: 'Budget residuo da spendere: ancora nessun budget valido (mancano le misure).', onHand: ' Cassa disponibile (in mano): {cash}.',
    tax: 'Subtotale senza {tax}: {sub}; {tax} {pct} %: {amount}; Totale con {tax}: {total}.', taxExempt: 'Subtotale senza {tax}: {sub}; Esente da {tax} (0 %); Totale con {tax}: {total}.', taxNone: 'Non c’è ancora un budget valido per calcolare l’{tax} (mancano le misure).', taxReserve: ' Riserva di {tax} sull’incassato: {reserve}.',
    rec: 'Ti restano da incassare {pending} su {total}; hai già incassato {collected}.', recFull: 'Hai già incassato il 100 % del budget ({collected}).', recOver: 'Il cliente ha pagato {over} in più: incassato {collected} su un budget di {total}.', recNone: 'Incassato finora: {collected}; senza un budget valido non posso calcolare il residuo.',
    adv: 'Anticipi alla squadra: {total}. Per lavoratore: {list}.', advNone: 'Nessun anticipo alla squadra registrato.', more: ' e altri {n}', loose: '(non assegnato)', genericTax: 'imposta',
    pRec: 'Da incassare, ogni valuta a parte: {list}.', pRecNone: 'Nessun incasso in sospeso.', pCash: 'Cassa in mano per valuta: {list}.', pCashTax: ' Riserva di {tax} da mettere da parte: {list}.', pAvail: 'Cassa disponibile (in mano) per valuta: {list}.',
    pSpent: 'Speso, ogni valuta a parte: {list}.', pSpentP: '{when} hai speso, ogni valuta a parte: {list}.', pAdv: 'Anticipi alla squadra, ogni valuta a parte: {list}.', pTax: 'Riserva di {tax} sull’incassato, ogni valuta a parte: {list}.', pTaxNone: 'Ancora nessuna riserva di {tax}: niente incassato con imposta.',
    unknown: ['{n} cantiere senza budget valido non conta.', '{n} cantieri senza budget valido non contano.'],
    off: 'Senza connessione non posso consultare l’IA; ecco quanto verificato in CUBRAX per {name}: budget {total}; incassato {collected}; speso {spent}; anticipi {advances}; cassa in mano {cash}; riserva di {tax} {reserve}.', offNoQuote: 'ancora nessuna cifra valida',
    offAll: 'Senza connessione non posso consultare l’IA; ecco quanto verificato in CUBRAX, ogni valuta a parte: {list}.', offLine: '{code} incassato {collected}, speso {spent}, cassa in mano {cash}, da incassare {owed}',
  },
  en: {
    when: { today: 'Today', yesterday: 'Yesterday', this_week: 'This week', last_week: 'Last week', this_month: 'This month', last_month: 'Last month', last_n_days: 'In the last {n} days' },
    of: { today: 'of today', yesterday: 'of yesterday', this_week: 'of this week', last_week: 'of last week', this_month: 'of this month', last_month: 'of last month', last_n_days: 'of the last {n} days' },
    spentP: '{when} you spent {amount}{count}.', records: ['record', 'records'], noSpend: 'There are no expenses recorded in that period.',
    undated: ['There is 1 expense without a date that is not part of this calculation.', 'There are {n} expenses without a date that are not part of this calculation.'],
    top: 'The biggest expense {of} was {what}.', noTop: 'No expenses in that period.',
    cash: 'Cash on hand: {cash} (collected {collected}, minus expenses {spent} and advances {advances}).', reserve: ' Of what was collected, {reserve} is {tax} reserve: set it aside, it is not profit.', negative: " You're financing the job out of pocket.",
    left: 'Budget left to spend: {left}.', leftOver: 'Budget left to spend: already exceeded by {over}.', leftNone: 'Budget left to spend: no valid budget yet (measures missing).', onHand: ' Cash on hand (available): {cash}.',
    tax: 'Subtotal before {tax}: {sub}; {tax} {pct} %: {amount}; Total with {tax}: {total}.', taxExempt: 'Subtotal before {tax}: {sub}; {tax} exempt (0 %); Total with {tax}: {total}.', taxNone: 'There is no valid budget yet to calculate the {tax} (measures missing).', taxReserve: ' {tax} reserve on what was collected: {reserve}.',
    rec: 'You still have {pending} to collect out of {total}; you have already collected {collected}.', recFull: 'You have already collected 100 % of the budget ({collected}).', recOver: 'The client overpaid by {over}: collected {collected} on a budget of {total}.', recNone: 'Collected so far: {collected}; without a valid budget I cannot work out what is pending.',
    adv: 'Advances to the crew: {total}. By worker: {list}.', advNone: 'No advances to the crew recorded.', more: ' and {n} more', loose: '(unassigned)', genericTax: 'tax',
    pRec: 'Owed, each currency apart: {list}.', pRecNone: 'Nothing pending to collect.', pCash: 'Cash on hand by currency: {list}.', pCashTax: ' {tax} reserve to set aside: {list}.', pAvail: 'Cash on hand (available) by currency: {list}.',
    pSpent: 'Spent, each currency apart: {list}.', pSpentP: '{when} you spent, each currency apart: {list}.', pAdv: 'Advances to the crew, each currency apart: {list}.', pTax: '{tax} reserve on what was collected, each currency apart: {list}.', pTaxNone: 'No {tax} reserve yet: nothing collected with tax.',
    unknown: ['{n} job without a valid budget is not counted.', '{n} jobs without a valid budget are not counted.'],
    off: 'No connection, so I cannot ask the AI; this is what CUBRAX has verified for {name}: budget {total}; collected {collected}; spent {spent}; advances {advances}; cash on hand {cash}; {tax} reserve {reserve}.', offNoQuote: 'no valid figure yet',
    offAll: 'No connection, so I cannot ask the AI; this is what CUBRAX has verified, each currency apart: {list}.', offLine: '{code} collected {collected}, spent {spent}, cash on hand {cash}, owed {owed}',
  },
};

const nameOf = (p) => flat(p?.draft?.project?.name) || '';
const whenOf = (t, period, key = 'when') => fill(t[key][period.kind] ?? t[key].last_n_days, { n: period.days ?? '' });
const joinList = (items) => items.join('; ');

/** The budget of a job: its entry in `budgets` (a Map id -> total), else the explicit `budget` when the job is the one handed in, else its own quote. */
function budgetResolver({ project, budget = null, budgets = null, now }) {
  return (p) => {
    if (budgets && typeof budgets.has === 'function' && budgets.has(p.id)) return budgetOf(p, budgets.get(p.id), now);
    return budgetOf(p, isObject(project) && p.id === project.id ? budget : null, now);
  };
}

/** The currencies of a portfolio, each with its jobs: only the active ones (a closed job is not part of the money in play). */
function currencyGroups(projects) {
  const groups = new Map();
  for (const p of list(projects)) {
    if (!isActiveProject(p)) continue;
    const { currency } = projectMarket(p);
    if (!currency) continue;
    const g = groups.get(currency) ?? { currency, sample: p, jobs: [] };
    g.jobs.push(p);
    groups.set(currency, g);
  }
  return [...groups.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

/** Everything the portfolio views need: one row per currency with the ledger's own totals, plus how many jobs have no valid quote. */
function portfolioFigures(ctx) {
  const when = Number.isFinite(ctx.now) ? ctx.now : Date.now();
  const resolve = budgetResolver({ ...ctx, now: when });
  const groups = currencyGroups(ctx.projects);
  const jobs = groups.flatMap((g) => g.jobs);
  const budgets = new Map(jobs.map((p) => [p.id, resolve(p)]));
  const rows = globalBreakdown(jobs, budgets);
  const byCurrency = groups.map((g) => ({ ...g, ...(rows.find((r) => r.currency === g.currency) ?? { received: 0, spent: 0, advanced: 0, liquid: 0, tax: 0, receivable: 0 }) }));
  return { when, resolve, groups: byCurrency, active: jobs.length, unknown: jobs.filter((p) => budgets.get(p.id) === null).length };
}

const advancedSum = (jobs) => round2(jobs.reduce((s, p) => s + expensesTotal(list(p.advances)), 0));
const moneyIn = (g, n) => `${g.currency} ${formatMoney(g.sample, n)}`;

/** The portfolio answer of a facet: every currency apart, never added. '' when the facet has no portfolio form. */
function portfolioAnswer(parsed, ctx, t) {
  const fig = portfolioFigures(ctx);
  if (!fig.groups.length) return '';
  const tax = globalTaxLabel(fig.groups.flatMap((g) => g.jobs)) || t.genericTax;
  const say = (template, params) => fill(template, params);
  const rowsOf = (pick, { skipZero = true } = {}) => fig.groups.map((g) => [g, pick(g)]).filter(([, n]) => !skipZero || n !== 0).map(([g, n]) => moneyIn(g, n));
  const unknown = fig.unknown > 0 ? ` ${fill(plural(fig.unknown, t.unknown[0], t.unknown[1]), { n: fig.unknown })}` : '';
  switch (parsed.facet) {
    case 'receivables': {
      const rows = rowsOf((g) => g.receivable);
      return rows.length ? `${say(t.pRec, { list: joinList(rows) })}${unknown}` : `${t.pRecNone}${unknown}`;
    }
    case 'cash_box':
    case 'available': {
      const rows = rowsOf((g) => g.liquid, { skipZero: false });
      const reserve = rowsOf((g) => g.tax);
      return `${say(parsed.facet === 'cash_box' ? t.pCash : t.pAvail, { list: joinList(rows) })}${reserve.length ? say(t.pCashTax, { tax, list: joinList(reserve) }) : ''}`;
    }
    case 'spent': {
      if (!parsed.period) return say(t.pSpent, { list: joinList(rowsOf((g) => g.spent, { skipZero: false })) });
      const rows = rowsOf((g) => spentSum(g, parsed.period));
      return rows.length ? say(t.pSpentP, { when: whenOf(t, parsed.period), list: joinList(rows) }) : t.noSpend;
    }
    case 'advances': {
      const rows = rowsOf((g) => advancedSum(g.jobs));
      return rows.length ? say(t.pAdv, { list: joinList(rows) }) : t.advNone;
    }
    case 'tax_summary': {
      const rows = rowsOf((g) => g.tax);
      return rows.length ? say(t.pTax, { tax, list: joinList(rows) }) : say(t.pTaxNone, { tax });
    }
    default:
      return '';
  }
}

const spentSum = (g, period) => round2(g.jobs.reduce((s, p) => s + spentIn(p.expenses, period).spent, 0));

/** The list "Juan $200, Pedro $100 y 1 más" of the advances of a job. */
function advancesList(snap, project, t) {
  const rows = snap.advancesByWorker.map((w) => `${w.name || t.loose} ${formatMoney(project, w.advanced)}`);
  const shown = rows.slice(0, 3).join(', ');
  return rows.length > 3 ? `${shown}${fill(t.more, { n: rows.length - 3 })}` : shown;
}

/**
 * The answer of the DETERMINISTIC facets for ONE job (or, with no job, for the portfolio): 1-2 sentences, only what was asked. '' = not mine (the older shortcut or Gemini answers).
 * @param parsed  parseFinanceQuery(...)
 * @param ctx     { project (the job asked about, null = the portfolio), projects, lang, now, budget (quote total of `project`), budgets (Map id -> quote total), named (the job was not the open one: its name leads) }
 */
export function composeFinanceAnswer(parsed, ctx = {}) {
  try {
    if (!isObject(parsed) || parsed.isFinance !== true || !isObject(ctx)) return '';
    const t = TEXT[langOf(ctx.lang ?? parsed.lang)];
    const when = Number.isFinite(ctx.now) ? ctx.now : Date.now();
    const facet = parsed.facet;
    if (!['tax_summary', 'cash_box', 'available', 'receivables', 'advances', 'top_expense', 'spent'].includes(facet)) return '';
    const project = isObject(ctx.project) && isObject(ctx.project.draft) ? ctx.project : null;
    if (!project) {
      if (ctx.project !== null && ctx.project !== undefined) return ''; // something was handed in that is not a job: nothing to say
      return facet === 'top_expense' ? '' : portfolioAnswer(parsed, { ...ctx, now: when }, t);
    }
    if ((facet === 'spent' || facet === 'top_expense') && !parsed.period) return ''; // the accumulated figure is the older shortcut's
    const snap = computeFinanceSnapshot(project, { now: when, period: parsed.period, budget: budgetResolver({ ...ctx, now: when })(project) });
    const m = (n) => formatMoney(project, n);
    const tax = snap.taxName || t.genericTax;
    const undated = snap.periodUndatedCount > 0 ? ` ${fill(plural(snap.periodUndatedCount, t.undated[0], t.undated[1]), { n: snap.periodUndatedCount })}` : '';
    let said = '';
    if (facet === 'spent') {
      const count = snap.periodCount > 0 ? ` (${snap.periodCount} ${plural(snap.periodCount, t.records[0], t.records[1])})` : '';
      said = snap.periodCount === 0 && snap.periodSpent === 0 ? `${t.noSpend}${undated}` : `${fill(t.spentP, { when: whenOf(t, parsed.period), amount: m(snap.periodSpent), count })}${undated}`;
    } else if (facet === 'top_expense') {
      const top = snap.periodTopExpense;
      said = top ? fill(t.top, { of: whenOf(t, parsed.period, 'of'), what: `${[top.concept, m(top.amount)].filter(Boolean).join(', ')}${top.date ? ` (${top.date})` : ''}` }) : `${t.noTop}${undated}`;
    } else if (facet === 'cash_box') {
      said = fill(t.cash, { cash: m(snap.cashOnHand), collected: m(snap.collected), spent: m(snap.spent), advances: m(snap.advances) });
      if (snap.cashOnHand < 0) said += t.negative;
      if (snap.taxReserve > 0) said += fill(t.reserve, { reserve: m(snap.taxReserve), tax });
    } else if (facet === 'available') {
      const over = snap.budgetRemaining !== null && snap.budgetRemaining < 0;
      const left = snap.budgetRemaining === null ? t.leftNone : over ? fill(t.leftOver, { over: m(-snap.budgetRemaining) }) : fill(t.left, { left: m(snap.budgetRemaining) });
      said = `${left}${fill(t.onHand, { cash: m(snap.cashOnHand) })}`;
    } else if (facet === 'tax_summary') {
      if (snap.total === null) said = fill(t.taxNone, { tax });
      else if (snap.taxExempt) said = fill(t.taxExempt, { tax, sub: m(snap.subtotal), total: m(snap.total) });
      else said = fill(t.tax, { tax, sub: m(snap.subtotal), pct: snap.appliedTaxPct, amount: m(snap.tax), total: m(snap.total) });
      said += fill(t.taxReserve, { tax, reserve: m(snap.taxReserve) });
    } else if (facet === 'receivables') {
      if (snap.total === null) said = fill(t.recNone, { collected: m(snap.collected) });
      else if (snap.overpaid > 0) said = fill(t.recOver, { over: m(snap.overpaid), collected: m(snap.collected), total: m(snap.total) });
      else if (snap.pendingFromClient === 0) said = fill(t.recFull, { collected: m(snap.collected) });
      else said = fill(t.rec, { pending: m(snap.pendingFromClient), total: m(snap.total), collected: m(snap.collected) });
    } else if (facet === 'advances') {
      said = snap.advances > 0 ? fill(t.adv, { total: m(snap.advances), list: advancesList(snap, project, t) }) : t.advNone;
    }
    const name = ctx.named === true ? nameOf(project) : '';
    return name ? `${name}: ${said}` : said;
  } catch {
    return ''; // silent healing: a brain that fails is just not an answer
  }
}

/** The deterministic summary for when there is no connection: a job (its key figures) or the portfolio (each currency apart). '' when there is nothing to say. */
export function composeFinanceSummary(ctx = {}) {
  try {
    if (!isObject(ctx)) return '';
    const t = TEXT[langOf(ctx.lang)];
    const when = Number.isFinite(ctx.now) ? ctx.now : Date.now();
    const project = isObject(ctx.project) && isObject(ctx.project.draft) ? ctx.project : null;
    if (project) {
      const snap = computeFinanceSnapshot(project, { now: when, budget: budgetResolver({ ...ctx, now: when })(project) });
      const m = (n) => formatMoney(project, n);
      return fill(t.off, { name: nameOf(project) || '—', total: snap.total === null ? t.offNoQuote : m(snap.total), collected: m(snap.collected), spent: m(snap.spent), advances: m(snap.advances), cash: m(snap.cashOnHand), tax: snap.taxName || t.genericTax, reserve: m(snap.taxReserve) });
    }
    const fig = portfolioFigures({ ...ctx, project: null, now: when });
    if (!fig.groups.length) return '';
    const lines = fig.groups.map((g) => fill(t.offLine, { code: g.currency, collected: formatMoney(g.sample, g.received), spent: formatMoney(g.sample, g.spent), cash: formatMoney(g.sample, g.liquid), owed: formatMoney(g.sample, g.receivable) }));
    return fill(t.offAll, { list: lines.join('; ') });
  } catch {
    return '';
  }
}

// ---- layer 3: the block for Gemini -------------------------------------------------------------------------------------------------------------------

const CLOSE_TAG = '</CUBRAX_FINANCE>';
/** A JSON string that cannot close the tag or open another one: the angle brackets of typed text are escaped. */
const safeJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
const periodKinds = ['today', 'this_week', 'last_week', 'this_month', 'last_month'];
const periodKeys = { today: 'today', this_week: 'thisWeek', last_week: 'lastWeek', this_month: 'thisMonth', last_month: 'lastMonth' };

function jobBlock(project, ctx, parsed, when) {
  const resolve = budgetResolver({ ...ctx, now: when });
  const snap = computeFinanceSnapshot(project, { now: when, budget: resolve(project), period: parsed?.period ?? null });
  const spentBy = Object.fromEntries(periodKinds.map((k) => [periodKeys[k], spentIn(project.expenses, periodFor(k, when, 0)).spent]));
  const burn = snap.burnRate;
  return {
    name: nameOf(project) || '—',
    currency: snap.currency,
    budget: snap.total === null ? null : { subtotal: snap.subtotal, taxPct: snap.appliedTaxPct, taxExempt: snap.taxExempt, tax: snap.tax, total: snap.total },
    collected: snap.collected,
    pendingFromClient: snap.pendingFromClient,
    overpaid: snap.overpaid,
    spent: snap.spent,
    advances: snap.advances,
    cashOnHand: snap.cashOnHand,
    taxReserve: snap.taxReserve,
    budgetRemaining: snap.budgetRemaining,
    byCategory: snap.byCategory.slice(0, 6).map((c) => ({ category: c.category, total: c.total, count: c.count })),
    topSuppliers: snap.topSuppliers.slice(0, 5).map((s) => ({ name: flat(s.name), total: s.total, count: s.count })),
    spentByPeriod: spentBy,
    ...(snap.period ? { asked: { kind: snap.period.kind, from: snap.period.from, to: snap.period.to, spent: snap.periodSpent, count: snap.periodCount, undated: snap.periodUndatedCount, top: snap.periodTopExpense ? { concept: snap.periodTopExpense.concept, amount: snap.periodTopExpense.amount, date: snap.periodTopExpense.date } : null } } : {}),
    undatedExpenses: snap.undatedCount,
    advancesByWorker: snap.advancesByWorker.slice(0, 5).map((w) => ({ worker: w.name || '(sin asignar)', advanced: w.advanced, discounted: w.discounted })),
    burn: { spentPct: burn.spentPct, dailyBurn: burn.dailyBurn, daysToBudgetZero: burn.daysToBudgetZero, pace: burn.pace },
    health: { score: snap.health.score, status: snap.health.status, factors: snap.health.factors },
  };
}

/**
 * ONE compact block of VERIFIED figures for Gemini, only for the turn of a finance question: the job asked about (open, named or remembered) or, without one, the portfolio by currency.
 * Data, not orders; '' when there is nothing to say. @param ctx { parsed, project, projects, now, budget, budgets }
 */
export function formatFinanceForGrounding(ctx) {
  try {
    if (!isObject(ctx)) return '';
    const when = Number.isFinite(ctx.now) ? ctx.now : Date.now();
    const note = 'Cifras verificadas por CUBRAX: úsalas tal cual, no las recalcules; cada moneda va aparte y nunca se suman monedas distintas; null = dato que falta, no lo inventes.';
    const project = isObject(ctx.project) && isObject(ctx.project.draft) ? ctx.project : null;
    let body;
    if (project) {
      body = { scope: 'job', today: dayOf(when), job: jobBlock(project, ctx, ctx.parsed, when), note };
    } else {
      const fig = portfolioFigures({ ...ctx, project: null, now: when });
      if (!fig.groups.length) return '';
      body = {
        scope: 'portfolio',
        today: dayOf(when),
        portfolio: {
          byCurrency: fig.groups.map((g) => ({ currency: g.currency, received: g.received, spent: g.spent, advanced: g.advanced, cashOnHand: g.liquid, taxReserve: g.tax, receivable: g.receivable })),
          jobs: { active: fig.active, withoutValidBudget: fig.unknown },
        },
        note,
      };
    }
    return `<CUBRAX_FINANCE>${safeJson(body)}${CLOSE_TAG}`;
  } catch {
    return '';
  }
}
