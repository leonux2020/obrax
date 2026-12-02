// Money and field records that live INSIDE a project (all pure, all validated on load):
//   payments  - what the client has paid (anticipos / abonos): the "Control de Caja" progress bar
//   advances  - cash advanced to workers ("adelantos"), discounted from the labour pool
//   expenses  - receipts read by the AI (or typed): the raw material of the "rendición de cuentas",
//               including rented tools / machinery with the day they must be returned
//   logbook   - dated notes of the site diary (bitácora)
//   location  - where the job is (coordinates of the phone when the user taps "ubicación actual")

import { sanitizeText } from './sanitize.js';
import { toCoord } from './geoDistance.js';
import { taxRateFor } from './countryPacks.js';
import { getRegion } from './regions.js';
import { FX_SOURCES, baseOf, isoOf, normalizeRate } from './fx.js';

export const LEDGER_LIMITS = Object.freeze({ payments: 200, advances: 200, discounts: 200, expenses: 500, logbook: 500, maxAmount: 1e12, noteChars: 80, logChars: 2000 });

export const EXPENSE_CATEGORIES = Object.freeze(['material', 'tool_rental', 'machinery_rental', 'labor', 'transport', 'food', 'other']);
// A job site has indirect costs too: `food` = food / per-diem for the crew (supermarket, restaurant), `transport` = fuel, tolls, freight.
export const RENTAL_CATEGORIES = Object.freeze(['tool_rental', 'machinery_rental']);

// Fiscal metadata of a receipt (corporate accounting / audit): closed vocabularies, translated by exp.doc.* / exp.pay.* keys.
export const DOCUMENT_TYPES = Object.freeze(['invoice', 'receipt', 'ticket', 'other']); // Factura, Boleta / Scontrino / Recibo, Ticket
export const PAYMENT_METHODS = Object.freeze(['cash', 'card', 'transfer', 'other']); // Efectivo, Tarjeta, Transferencia
// the tax id of the shop (RUT, NIT, Partita IVA, CNPJ...) and the folio: short codes, never free prose
// eslint-disable-next-line no-control-regex
const CODE_JUNK = /[\u0000-\u001f\u007f-\u009f<>`\\{}[\]$|^~]/g;
export const cleanFiscalCode = (v, max = 32) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(CODE_JUNK, '').replace(/\s+/g, ' ').trim().slice(0, max) : '');
export const oneOfOrEmpty = (v, list) => (typeof v === 'string' && list.includes(v.trim().toLowerCase()) ? v.trim().toLowerCase() : '');

const ID_RE = /^[a-z0-9]{4,24}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const newEntryId = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-6);

// ---- reading a number out of a text --------------------------------------------------------------------------------------------------------
// ONE pure parser for every amount that may arrive as TEXT (a restore from Drive, an old record, a form): "1.250,50" (EU / Latin), "1,250.50" (US), "12,5", "$1.250,50",
// "-407.250". With both separators the LAST one is the decimal and the other one groups thousands; a lone separator repeated groups thousands; a lone separator that
// appears once is a decimal, EXCEPT when exactly three digits follow a 1-3 digit head without a leading zero ("12.500" = 12500: money has at most 2 decimals).
// Anything that is not unambiguously a number is null: it is never guessed ("1.2.3", "abc", "5-").
const THOUSANDS = (parts) => /^\d{1,3}$/.test(parts[0]) && parts.slice(1).every((g) => /^\d{3}$/.test(g));

export function parseMoneyNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  let s = v.replace(/[\s\u00a0\u202f$€£]/g, '').replace(/\u2212/g, '-');
  const sign = s[0] === '-' ? -1 : 1;
  if (s[0] === '-' || s[0] === '+') s = s.slice(1);
  if (/^\d+(?:\.\d+)?e[-+]?\d+$/i.test(s)) {
    const sci = Number(s) * sign;
    return Number.isFinite(sci) ? sci : null;
  }
  if (!/^\d[\d.,]*$/.test(s)) return null;
  const dots = s.split('.').length - 1;
  const commas = s.split(',').length - 1;
  let whole = s;
  let frac = '';
  if (dots && commas) {
    const at = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
    const decimal = s[at];
    const head = s.slice(0, at);
    frac = s.slice(at + 1);
    if (head.includes(decimal) || !/^\d+$/.test(frac) || !THOUSANDS(head.split(decimal === '.' ? ',' : '.'))) return null;
    whole = head.replace(/[.,]/g, '');
  } else if (dots + commas > 1) {
    const parts = s.split(dots ? '.' : ',');
    if (!THOUSANDS(parts)) return null;
    whole = parts.join('');
  } else if (dots + commas === 1) {
    const [a, b] = s.split(dots ? '.' : ',');
    if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) return null;
    if (b.length === 3 && /^[1-9]\d{0,2}$/.test(a)) whole = a + b;
    else {
      whole = a;
      frac = b;
    }
  }
  const n = Number(frac ? `${whole}.${frac}` : whole) * sign;
  return Number.isFinite(n) ? n || 0 : null; // `|| 0`: "-0" is 0
}

const cents2 = (n) => Math.round(n * 100) / 100;
const amount = (v) => {
  const n = parseMoneyNumber(v);
  return n !== null && n > 0 && n <= LEDGER_LIMITS.maxAmount ? cents2(n) : null;
};
// a SIGNED amount: expenses may carry a negative line (a global discount of a receipt); 0 is not an amount
const signedAmount = (v) => {
  const n = parseMoneyNumber(v);
  return n !== null && n !== 0 && Math.abs(n) <= LEDGER_LIMITS.maxAmount ? cents2(n) : null;
};
// like `amount` but 0 is a real value (an exempt document has tax 0)
const amount0 = (v) => {
  const n = parseMoneyNumber(v);
  return n !== null && n >= 0 && n <= LEDGER_LIMITS.maxAmount ? cents2(n) : null;
};
const stamp = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const day = (v) => (typeof v === 'string' && DAY_RE.test(v) ? v : '');
const idOf = (v, used) => {
  let id = typeof v === 'string' && ID_RE.test(v) && !used.has(v) ? v : newEntryId();
  while (used.has(id)) id = newEntryId();
  used.add(id);
  return id;
};

function listOf(raw, max, one) {
  if (!Array.isArray(raw)) return [];
  const used = new Set();
  const out = [];
  for (const item of raw.slice(0, max)) {
    if (!item || typeof item !== 'object') continue;
    const clean = one(item, used);
    // `updatedAt`: when this record last changed (set by the app on every edit; the Drive merge keeps the newest). Older records have none.
    if (clean) out.push(Number(item.updatedAt) > 0 && Number.isFinite(Number(item.updatedAt)) ? { ...clean, updatedAt: Number(item.updatedAt) } : clean);
  }
  return out;
}

/** How the client paid (Contanti / Bonifico / Assegno): a closed list, picked with one tap instead of typed. */
export const CLIENT_PAYMENT_METHODS = Object.freeze(['cash', 'transfer', 'check']);

export const normalizePayments = (raw) =>
  listOf(raw, LEDGER_LIMITS.payments, (p, used) => {
    const a = amount(p.amount);
    if (a === null) return null;
    return {
      id: idOf(p.id, used),
      amount: a,
      at: stamp(p.at),
      note: sanitizeText(p.note, LEDGER_LIMITS.noteChars).trim(),
      ...(CLIENT_PAYMENT_METHODS.includes(p.method) ? { method: p.method } : {}), // older payments have none
      ...(p.photo === true ? { photo: true } : {}), // the cheque / slip photo lives in IndexedDB (paymentPhotos.js)
    };
  });

export const normalizeAdvances = (raw) =>
  listOf(raw, LEDGER_LIMITS.advances, (p, used) => {
    const a = amount(p.amount);
    const worker = sanitizeText(p.worker, 60).trim();
    // `workerId` links the advance to a person of the project's crew (older advances have none: they stay valid, just unassigned);
    // `worker` is the name at the moment it was given, so the rendición still reads well if that person is later renamed or removed
    return a === null || !worker ? null : { id: idOf(p.id, used), worker, amount: a, at: stamp(p.at), ...(typeof p.workerId === 'string' && ID_RE.test(p.workerId) ? { workerId: p.workerId } : {}) };
  });

/**
 * `project.discounts` (retentions): [{ id, worker, workerId?, amount, note, at }]. A DISCOUNT lowers what is owed to a worker (an absence, a lost
 * tool) but NO cash moves: it is a separate collection, so nothing that adds up the cash (liquidity, balances, rendición, margin) ever sees it.
 * The amount is positive and the note (the reason) is REQUIRED: a record without either is dropped.
 */
export const normalizeDiscounts = (raw) =>
  listOf(raw, LEDGER_LIMITS.discounts, (p, used) => {
    const a = amount(p.amount);
    const worker = sanitizeText(p.worker, 60).trim();
    const note = sanitizeText(p.note, LEDGER_LIMITS.noteChars).trim();
    return a === null || a < 0 || !worker || !note ? null : { id: idOf(p.id, used), worker, amount: a, note, at: stamp(p.at), ...(typeof p.workerId === 'string' && ID_RE.test(p.workerId) ? { workerId: p.workerId } : {}) };
  });

// ---- the crew: the people physically on the job ---------------------------------------------------------------------------
// "other" stays last; the order is the one of the select. IT labels: Multifunzione, Capocantiere, Manovale, Muratore, Carpentiere, Pittore,
// Piastrellista, Cartongessista, Elettricista, Idraulico, Fabbro, Saldatore, Serramentista, Giardiniere, Autista / Macchinista, Finiture, Altro.
export const WORKER_SPECIALTIES = Object.freeze(['multi', 'foreman', 'laborer', 'mason', 'carpenter', 'painter', 'tiler', 'drywaller', 'electrician', 'plumber', 'smith', 'welder', 'glazier', 'gardener', 'operator', 'finishing', 'other']);
export const CREW_LIMIT = 60;

/** Legacy crews: a plain string is a name; `nombre` / `worker_id` are old spellings of `name` / `ref`. Anything else passes through untouched. */
const legacyCrew = (raw) =>
  Array.isArray(raw)
    ? raw.map((w) => (typeof w === 'string' ? { name: w } : w && typeof w === 'object' ? { ...w, name: w.name ?? w.nombre, ref: w.ref ?? w.worker_id ?? w.workerId } : w))
    : raw;

/** `project.crew`: [{ id, name, specialty, notes, ref?, health? }]. A worker without a name is dropped; an unknown specialty becomes "multi". */
export const normalizeCrew = (raw) =>
  listOf(legacyCrew(raw), CREW_LIMIT, (w, used) => {
    const name = sanitizeText(w.name, 60).trim();
    if (!name) return null;
    return { id: idOf(w.id, used), name, specialty: WORKER_SPECIALTIES.includes(w.specialty) ? w.specialty : 'multi', notes: sanitizeText(w.notes, 120).trim(), ...(typeof w.ref === 'string' && ID_RE.test(w.ref) ? { ref: w.ref, ...(w.health === true ? { health: true } : {}) } : {}) }; // `ref`: the file of the global directory (workers.js) it was picked from; `health`: that file carried health notes when the person was added (safety net if the file is later deleted)
  });

export const PHASE_LIMIT = 40;
/** `project.phases` (the Cronograma): [{ id, name, startDate, endDate, done }]. Dates are ISO days or ''; an end before the start is dropped; the name may be empty (and keeps its spaces) while it is being typed. */
export const normalizePhases = (raw) =>
  listOf(raw, PHASE_LIMIT, (p, used) => {
    const startDate = day(p.startDate);
    const endDate = day(p.endDate);
    return { id: idOf(p.id, used), name: sanitizeText(p.name, 60), startDate, endDate: startDate && endDate && endDate < startDate ? '' : endDate, done: p.done === true };
  });

/**
 * Splits the advances by person: `rows` = every crew member with the advances given to them and their total; `loose` = the advances
 * that belong to nobody (legacy records, or a person removed later) with their total. Nothing is lost: Σ rows + loose = Σ advances.
 * The DISCOUNTS (retentions, no cash) are split the same way (`discounts` / `discounted` on each row, `looseDiscounts` / `looseDiscounted`).
 */
export function advancesByWorker(crew = [], advances = [], discounts = []) {
  const ids = new Set(arr(crew).map((w) => w.id));
  const rows = arr(crew).map((w) => {
    const list = arr(advances).filter((a) => a.workerId === w.id);
    const cuts = arr(discounts).filter((d) => d.workerId === w.id);
    return { worker: w, list, total: cents(sum(list)), discounts: cuts, discounted: cents(sum(cuts)) };
  });
  const loose = arr(advances).filter((a) => !ids.has(a.workerId));
  const looseDiscounts = arr(discounts).filter((d) => !ids.has(d.workerId));
  return { rows, loose, looseTotal: cents(sum(loose)), looseDiscounts, looseDiscounted: cents(sum(looseDiscounts)) };
}

const RECEIPT_ID_RE = /^[a-z0-9]{4,24}$/;

/**
 * The FX snapshot of an expense (see fx.js): { currencyOriginal, amountOriginal, exchangeRate, amountBase, fxSource, fxAt } or null.
 * The frozen `amountBase` is the truth: when it is missing it is computed ONCE from original x rate; `amount` is always forced to it.
 */
function fxSnapshot(p) {
  const currencyOriginal = isoOf(p.currencyOriginal);
  const amountOriginal = signedAmount(p.amountOriginal);
  const exchangeRate = normalizeRate(p.exchangeRate);
  if (!currencyOriginal || amountOriginal === null || exchangeRate === null) return null;
  const amountBase = signedAmount(p.amountBase) ?? signedAmount(amountOriginal * exchangeRate);
  if (amountBase === null) return null;
  const at = Number(p.fxAt);
  return { currencyOriginal, amountOriginal, exchangeRate, amountBase, fxSource: FX_SOURCES.includes(p.fxSource) ? p.fxSource : 'manual', ...(Number.isFinite(at) && at > 0 ? { fxAt: at } : {}) };
}

export const normalizeExpenses = (raw) =>
  listOf(raw, LEDGER_LIMITS.expenses, (p, used) => {
    const fx = fxSnapshot(p);
    const a = fx ? fx.amountBase : signedAmount(p.amount); // a foreign expense IS its frozen base value: a different `amount` cannot override it
    if (a === null) return null;
    const category = EXPENSE_CATEGORIES.includes(p.category) ? p.category : 'other';
    const rental = RENTAL_CATEGORIES.includes(category);
    return {
      id: idOf(p.id, used),
      at: stamp(p.at),
      supplier: sanitizeText(p.supplier, 60).trim(),
      description: sanitizeText(p.description, 120).trim(),
      amount: a,
      ...(fx || {}),
      category,
      // only rented tools / machinery have a day to give them back
      returnDate: rental ? day(p.returnDate) : '',
      returned: rental && p.returned === true,
      // transcription of the receipt line (all optional; older records have none): printed date, ISO currency, quantity, unit price
      ...(day(p.date) ? { date: day(p.date) } : {}),
      // the shop's branch / street address as printed on the receipt (optional; older records have none)
      ...(sanitizeText(p.sucursal, 80).trim() ? { sucursal: sanitizeText(p.sucursal, 80).trim() } : {}),
      ...(typeof p.currency === 'string' && /^[A-Za-z]{3}$/.test(p.currency.trim()) ? { currency: p.currency.trim().toUpperCase() } : {}),
      ...(amount(p.quantity) !== null ? { quantity: amount(p.quantity) } : {}),
      ...(amount(p.unitPrice) !== null ? { unitPrice: amount(p.unitPrice) } : {}),
      // fiscal metadata for audit (each present only when the receipt showed it): shop tax id, document type + folio, how it was paid,
      // and the NET / TAX share of THIS line (the document's net and tax prorated over its lines)
      ...(cleanFiscalCode(p.vendorTaxId, 24) ? { vendorTaxId: cleanFiscalCode(p.vendorTaxId, 24) } : {}),
      ...(oneOfOrEmpty(p.documentType, DOCUMENT_TYPES) ? { documentType: oneOfOrEmpty(p.documentType, DOCUMENT_TYPES) } : {}),
      ...(cleanFiscalCode(p.documentNumber, 32) ? { documentNumber: cleanFiscalCode(p.documentNumber, 32) } : {}),
      ...(oneOfOrEmpty(p.paymentMethod, PAYMENT_METHODS) ? { paymentMethod: oneOfOrEmpty(p.paymentMethod, PAYMENT_METHODS) } : {}),
      ...(amount0(p.netAmount) !== null ? { netAmount: amount0(p.netAmount) } : {}),
      ...(amount0(p.taxAmount) !== null ? { taxAmount: amount0(p.taxAmount) } : {}),
      // context: the project this expense belongs to (never orphan), where the job is, and which receipt document the line came from
      ...(typeof p.projectId === 'string' && ID_RE.test(p.projectId) ? { projectId: p.projectId } : {}),
      ...(sanitizeText(p.place, 80).trim() ? { place: sanitizeText(p.place, 80).trim() } : {}),
      ...(typeof p.docId === 'string' && ID_RE.test(p.docId) ? { docId: p.docId } : {}),
      // the photo of the receipt these lines came from (a Blob in IndexedDB, see receiptPhotos.js); several lines can share one
      ...(typeof p.receiptId === 'string' && RECEIPT_ID_RE.test(p.receiptId) ? { receiptId: p.receiptId } : {}),
    };
  });

/**
 * Every expense of a batch inherits the context of the project it is saved into: its `projectId` (always the project's own id,
 * whatever the line said), the project's currency when the receipt printed none, and the place of the job. No expense is ever orphan.
 */
export function withProjectContext(project, expenses) {
  const currency = getRegion(project?.draft?.regionCode)?.currency || '';
  const place = sanitizeText(project?.cityOrRegion || project?.location?.label || '', 80).trim();
  return (Array.isArray(expenses) ? expenses : []).map((e) => ({
    ...e,
    projectId: project.id,
    ...(e.currency || !currency ? {} : { currency }),
    ...(place ? { place } : {}),
  }));
}

export const normalizeLogbook = (raw) =>
  listOf(raw, LEDGER_LIMITS.logbook, (p, used) => {
    const text = sanitizeText(p.text, LEDGER_LIMITS.logChars).trim();
    return text ? { id: idOf(p.id, used), at: stamp(p.at), text, ...(p.photo === true ? { photo: true } : {}) } : null; // `photo`: a Blob in IndexedDB (notePhotos.js) belongs to this note
  });

/** { lat, lng, label } or null. Coordinates only: nothing is sent anywhere to name the place. */
export function normalizeLocation(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const lat = toCoord(obj.lat); // strings ("-33.45") are cast with parseFloat; null / '' are NOT 0
  const lng = toCoord(obj.lng ?? obj.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null; // 0,0 = an empty record, not a place
  const r = (n) => Math.round(n * 1e5) / 1e5;
  return { lat: r(lat), lng: r(lng), label: sanitizeText(obj.label, 80).trim() };
}

export const locationLabel = (loc) => (loc ? loc.label || `${loc.lat.toFixed(4)}, ${loc.lng.toFixed(4)}` : '');

// ---- derived numbers ------------------------------------------------------------------------------------------
/**
 * Type-safe money: a number that arrived as a string from Drive / a form ("100", "1250,50") must never concatenate ("100" + 20 = "10020") or
 * poison a total with NaN. Anything that is not a finite number counts as 0.
 */
export const toAmount = (v) => {
  const n = parseMoneyNumber(v);
  if (n !== null) return n;
  const lead = typeof v === 'string' ? v.match(/^[\s$€£]*[-+\u2212]?[\s$€£]*\d[\d.,]*(?![-+\u2212])/) : null; // "12abc" and "1.250,50 CLP" still count (the number in front)
  return lead ? parseMoneyNumber(lead[0]) ?? 0 : 0;
};
// every total adds the BASE value of a record (the frozen `amountBase` of a foreign expense; the plain `amount` of everything else)
const sum = (list) => (Array.isArray(list) ? list : []).reduce((s, x) => s + baseOf(x), 0);
const cents = (n) => Math.round(n * 100) / 100;

/** Cash control: what the client paid against the budget. `pct` is clamped to 0..100 for the bar. */
export function cashSummary(total, payments = []) {
  const budget = toAmount(total);
  const paid = cents(sum(payments));
  const pending = cents(Math.max(0, budget - paid));
  const pct = budget > 0 ? Math.min(100, Math.max(0, (paid / budget) * 100)) : 0;
  return { total: budget, paid, pending, pct, overpaid: budget > 0 && paid > budget + 0.005 };
}

/**
 * Labour pool (what the labour line of the quote allows) minus what is already settled with the workers: the cash advanced (`advanced`, which
 * DID leave the till) and the discounts (`discounted`, retentions: they lower what is still owed but no money moved, so they never touch the cash).
 */
export function laborPool(laborAmount, advances = [], discounts = []) {
  const advanced = cents(sum(advances));
  const discounted = cents(sum(discounts));
  const pool = toAmount(laborAmount);
  return { pool, advanced, discounted, available: cents(pool - advanced - discounted) };
}

/**
 * The GLOBAL LEDGER of one person of the company directory ("Historial financiero"): walks EVERY stored project, finds the crew members that were
 * picked from that file (`ref` = the directory id) and adds up the advances paid to them (and, apart, the discounts applied). Money of different
 * currencies is never mixed: one group per currency, each with its projects (biggest first) and its grand total.
 * -> [{ currency, regionCode, projects: [{ project, paid, discounted }], paid, discounted }]
 */
export function workerLedger(projects, directoryId) {
  const groups = new Map();
  if (typeof directoryId !== 'string' || !directoryId) return [];
  for (const project of arr(projects)) {
    const ids = new Set(arr(project.crew).filter((w) => w.ref === directoryId).map((w) => w.id));
    if (!ids.size) continue;
    const paid = cents(sum(arr(project.advances).filter((a) => ids.has(a.workerId))));
    const discounted = cents(sum(arr(project.discounts).filter((d) => ids.has(d.workerId))));
    if (paid === 0 && discounted === 0) continue;
    const { currency, regionCode } = projectMarket(project);
    const key = currency || regionCode;
    const g = groups.get(key) ?? { currency, regionCode, projects: [], paid: 0, discounted: 0 };
    g.projects.push({ project, paid, discounted });
    g.paid = cents(g.paid + paid);
    g.discounted = cents(g.discounted + discounted);
    groups.set(key, g);
  }
  const nameOf = (x) => String(x.project?.draft?.project?.name ?? '');
  for (const g of groups.values()) g.projects.sort((x, y) => y.paid - x.paid || nameOf(x).localeCompare(nameOf(y)));
  return [...groups.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

export const expensesTotal = (expenses = []) => cents(sum(expenses));

/**
 * REAL cash on hand of the job: what the client has paid (advances / payments) minus what has gone out of the pocket
 * (registered expenses + cash advanced to workers). Negative = the contractor is financing the job. Always a finite number.
 */
export function liquidity(payments = [], expenses = [], advances = []) {
  return cents(cents(sum(payments)) - cents(sum(expenses)) - cents(sum(advances)));
}

/** Day string (local calendar) of a timestamp. */
export function dayOf(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * The soft duplicate check, ONE for every channel (manual, voice, receipt): the expense of `list` booked the SAME DAY for the SAME amount (tolerance 0.005), or null.
 * `candidate` = { amount, date? , at? }: its day is `date` (YYYY-MM-DD) or, without one, the day of `at`. An existing expense counts on its printed `date` or, without
 * one, on the day it was registered (`at`). The shop, the text and the category are NOT compared (a dictated "cemento" and a scanned "Sodimac" are the same purchase),
 * and no clock is read here: the caller says which day it is. It only ever informs: the user decides (two purchases of the same price do happen).
 */
export function findSameDayExpense(list, candidate) {
  const amount = candidate && typeof candidate === 'object' ? candidate.amount : null;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null;
  const when = day(candidate.date) || (Number.isFinite(candidate.at) && candidate.at > 0 ? dayOf(candidate.at) : '');
  if (!when) return null;
  const hit = (Array.isArray(list) ? list : []).find((e) => {
    if (!e || typeof e !== 'object') return false;
    const eDay = day(e.date) || (Number.isFinite(e.at) && e.at > 0 ? dayOf(e.at) : '');
    return eDay === when && Math.abs(baseOf(e) - amount) <= 0.005;
  });
  return hit ?? null;
}

/** Rented tools / machinery not given back yet whose return day is today (or already past). */
export function rentalsDue(expenses = [], now = Date.now()) {
  const today = dayOf(now);
  return expenses.filter((e) => RENTAL_CATEGORIES.includes(e.category) && !e.returned && e.returnDate && e.returnDate <= today);
}

export const hasRentalDue = (project, now = Date.now()) => rentalsDue(project?.expenses, now).length > 0;

/**
 * Money spent per shop: [{ key, name, currency, total, count }], biggest first; the expenses with no supplier go together in ONE group
 * at the end (`name: ''`, the caller labels it). Shops are matched ignoring case / extra spaces ("sodimac " = "Sodimac"); a shop paid
 * in two currencies gives two groups (money of different currencies is never added). `currency: ''` = the project's own.
 */
export function supplierTotals(expenses = []) {
  const groups = new Map();
  for (const e of Array.isArray(expenses) ? expenses : []) {
    const name = typeof e?.supplier === 'string' ? e.supplier.trim().replace(/\s+/g, ' ') : '';
    const currency = typeof e?.currency === 'string' ? e.currency.toUpperCase() : '';
    const key = `${name.toLowerCase()}|${currency}`;
    const g = groups.get(key) || { key, name, currency, total: 0, count: 0 };
    g.total = Math.round((g.total + baseOf(e)) * 100) / 100;
    g.count += 1;
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => (a.name === '') - (b.name === '') || b.total - a.total || a.name.localeCompare(b.name));
}

/** The moment a receipt belongs to: the day printed on it (local noon) when there is one, else when it was registered. */
const receiptTime = (e) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof e?.date === 'string' ? e.date : '');
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12).getTime() : num(e?.at);
};

/**
 * "Receipt stack": the expenses grouped by supplier, each group carrying its own receipts: the same groups as supplierTotals (biggest
 * first, no-supplier last) plus `items`, newest receipt first. Every expense lands in exactly one group.
 */
export function groupExpensesBySupplier(expenses = []) {
  const list = Array.isArray(expenses) ? expenses.filter((e) => e && typeof e === 'object') : [];
  const keyOf = (e) => `${(typeof e.supplier === 'string' ? e.supplier.trim().replace(/\s+/g, ' ') : '').toLowerCase()}|${typeof e.currency === 'string' ? e.currency.toUpperCase() : ''}`;
  return supplierTotals(list).map((g) => ({ ...g, items: list.filter((e) => keyOf(e) === g.key).sort((a, b) => receiptTime(b) - receiptTime(a) || num(b.at) - num(a.at)) }));
}

/**
 * The "profitability x-ray" of ONE project (Audit mode): what was collected, what was spent, the cash advanced to the staff and the operating
 * margin = the REAL cash flow: collected - (expenses + advances), the same figure as `liquidity()` (so Contabilidad and the audit agree). The share of the budget already collected (null without a priced quote) and the `top`
 * suppliers by what went to them as a share of the TOTAL spent. Suppliers are merged by trimmed, case-insensitive name; receipts with no
 * supplier are not a supplier: they only appear (as one nameless line) when nothing else was named, so the spending never vanishes.
 */
export function profitability(project, budget = 0, top = 3) {
  const collected = cents(sum(arr(project?.payments)));
  const spent = cents(sum(arr(project?.expenses)));
  const advanced = cents(sum(arr(project?.advances)));
  const margin = cents(collected - (spent + advanced));
  const efficiency = num(budget) > 0 ? Math.max(0, (collected / num(budget)) * 100) : null;
  const shops = new Map();
  for (const e of arr(project?.expenses)) {
    const amount = baseOf(e);
    if (amount === 0) continue;
    const name = typeof e?.supplier === 'string' ? e.supplier.trim().replace(/\s+/g, ' ') : '';
    const key = name.toLowerCase();
    const shop = shops.get(key) ?? { key, name, total: 0 };
    shop.total = cents(shop.total + amount); // a discount line lowers ITS shop (net of discounts)
    shops.set(key, shop);
  }
  const all = [...shops.values()].filter((x) => x.total > 0).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const named = all.filter((x) => x.name);
  const pool = (named.length ? named : all).slice(0, Math.max(1, top));
  const suppliers = spent > 0 ? pool.map((x) => ({ ...x, share: (x.total / spent) * 100 })) : [];
  return { collected, spent, advanced, margin, efficiency, suppliers };
}

/** Expenses grouped by category: [{ category, total, count }], biggest first (the total of every line, any currency as the project's own). */
export function expensesByCategory(expenses = []) {
  const groups = new Map();
  for (const e of Array.isArray(expenses) ? expenses : []) {
    const category = EXPENSE_CATEGORIES.includes(e?.category) ? e.category : 'other';
    const g = groups.get(category) || { category, total: 0, count: 0 };
    g.total = Math.round((g.total + baseOf(e)) * 100) / 100;
    g.count += 1;
    groups.set(category, g);
  }
  return [...groups.values()].sort((a, b) => b.total - a.total || EXPENSE_CATEGORIES.indexOf(a.category) - EXPENSE_CATEGORIES.indexOf(b.category));
}

/**
 * A fund entry ("Adelanto / Caja chica": money handed to the site for expenses) as a stored payment, or null when the amount is not
 * a positive number. `date` is the 'YYYY-MM-DD' day the user picked (read at local noon so no time zone moves it); today when empty / odd.
 * It is a record of `project.payments` (same list the cash bar uses), so it is saved with the project in IndexedDB like everything else.
 */
export function newFundEntry({ amount: value, date = '', note = '' } = {}, now = Date.now()) {
  const when = DAY_RE.test(String(date)) ? new Date(`${date}T12:00:00`).getTime() : now;
  return normalizePayments([{ id: newEntryId(), amount: value, at: Number.isFinite(when) ? when : now, note }])[0] ?? null;
}

/** "29 oct 2026" for a printed receipt day ('YYYY-MM-DD'); '' when there is none / it is odd. Never throws. */
export function expenseDayLabel(value, locale = 'es') {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return '';
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return '';
  try {
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }).format(date);
  } catch {
    return new Intl.DateTimeFormat('es', { day: 'numeric', month: 'short', year: 'numeric' }).format(date);
  }
}

// ---- Contabilidad Global: pure aggregation over the projects already stored (no new data, no schema change) -------------------------
// Money of different currencies is NEVER added together: every aggregate is a list [{ currency, regionCode, amount }] with one
// line per currency (sorted by currency code), formatted by the caller with the money of that market.

const DAY_MS = 86_400_000;
const arr = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const total = (list) => cents(arr(list).reduce((s, x) => s + baseOf(x), 0));

/** A project that is still running (not finished / historical). */
export const isActiveProject = (project) => !(Number(project?.closedAt) > 0);

/** Currency and market of a project (its own country, not the app's). */
export const projectMarket = (project) => {
  const region = getRegion(project?.draft?.regionCode);
  return { currency: region ? region.currency : '', regionCode: region ? region.code : project?.draft?.regionCode || '' };
};

/** Real cash of ONE project: Σ client payments - Σ expenses - Σ worker advances. */
export const projectLiquidity = (project) => liquidity(arr(project?.payments), arr(project?.expenses), arr(project?.advances));

/** Tax rate applied to ONE project, THE one of its quote (0.19 = 19 %, 0 = exempt): its own percentage if it has one, else the rate sealed in its capsule, else the market's. */
export function projectTaxRate(project) {
  const region = getRegion(project?.draft?.regionCode);
  return region ? taxRateFor(region, project?.draft?.finance, project?.draft?.capsule?.tax?.rate ?? null) : 0;
}

/**
 * Tax contained in an amount that was collected WITH tax included (the quote total includes it): amount x rate / (1 + rate).
 * 119 collected at 19 % holds 19 of tax. Never negative, to the cent.
 */
export const taxIncluded = (amount, rate) => (num(amount) > 0 && num(rate) > 0 ? cents((num(amount) * num(rate)) / (1 + num(rate))) : 0);

/** Σ tax contained in what the client really paid on ONE project. */
export const projectTaxReserve = (project) => taxIncluded(total(project?.payments), projectTaxRate(project));

/** Pending to collect from the client on ONE project (budget with tax - payments), 0 when the quote is not valid yet. */
export const projectReceivable = (project, budget) => (num(budget) > 0 ? cents(Math.max(0, num(budget) - total(project?.payments))) : 0);

/** The most recent REAL interaction of a project: newest of logbook notes, expenses, client payments and worker advances. 0 if none. */
export function getLastProjectActivity(project) {
  let last = 0;
  for (const list of [project?.logbook, project?.expenses, project?.payments, project?.advances]) {
    for (const entry of arr(list)) if (num(entry.at) > last) last = num(entry.at);
  }
  return last;
}

/** Order key of the accounting list: last movement, or (while there is none) the creation / last edit of the project. */
export const activityKey = (project) => getLastProjectActivity(project) || num(project?.createdAt) || num(project?.updatedAt);

/** Whole calendar days between a moment and now (0 = today, 1 = yesterday...), or null without a moment. Never negative. */
export function daysAgo(ms, now = Date.now()) {
  if (!(num(ms) > 0)) return null;
  const a = new Date(num(ms));
  const b = new Date(now);
  const diff = Math.round((new Date(b.getFullYear(), b.getMonth(), b.getDate()) - new Date(a.getFullYear(), a.getMonth(), a.getDate())) / DAY_MS);
  return Math.max(0, diff);
}

/** Projects, most recent movement first (stable: the input order breaks ties). */
export const sortByActivity = (projects) =>
  arr(projects)
    .map((p, i) => ({ p, i, k: activityKey(p) }))
    .sort((a, b) => b.k - a.k || a.i - b.i)
    .map((x) => x.p);

/** Days since the last client payment (or since the project began while nothing was paid), or null. */
export const daysWithoutPayment = (project, now = Date.now()) => daysAgo(Math.max(0, ...arr(project?.payments).map((x) => num(x.at))) || num(project?.createdAt), now);

/** Collection warning: balance still pending and more than `limit` days without a payment. Returns the days, or 0 when all is well. */
export function collectionDelay(project, budget, now = Date.now(), limit = 15) {
  if (!isActiveProject(project) || !(projectReceivable(project, budget) > 0)) return 0;
  const days = daysWithoutPayment(project, now);
  return days !== null && days > limit ? days : 0;
}

/** Adds `valueOf(project)` of every ACTIVE project per currency -> [{ currency, regionCode, amount }]. Empty list when nothing to add. */
function perCurrency(projects, valueOf) {
  const lines = new Map();
  for (const p of arr(projects)) {
    if (!isActiveProject(p)) continue;
    const { currency, regionCode } = projectMarket(p);
    if (!currency) continue; // unknown market: there is no money to format
    const line = lines.get(currency) ?? { currency, regionCode, amount: 0 };
    line.amount = cents(line.amount + num(valueOf(p)));
    lines.set(currency, line);
  }
  return [...lines.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

/** Net cash available across the active projects (Σ payments - Σ expenses - Σ advances), per currency. */
export const globalLiquidity = (projects) => perCurrency(projects, projectLiquidity);

/** Tax shield: tax contained in the payments really collected, per currency (the amount to set aside for the tax office). */
export const globalTaxReserve = (projects) => perCurrency(projects, projectTaxReserve);

/** Pending to collect from clients (budget - payments), per currency. `budgets` is Map(projectId -> total with tax | null). */
export const globalReceivables = (projects, budgets) => perCurrency(projects, (p) => projectReceivable(p, budgets?.get?.(p.id)));

/** Active projects with a collection warning -> [{ id, days }] (`budgets` as in globalReceivables). */
export const lateCollections = (projects, budgets, now = Date.now(), limit = 15) =>
  arr(projects)
    .map((p) => ({ id: p.id, days: collectionDelay(p, budgets?.get?.(p.id), now, limit) }))
    .filter((x) => x.days > 0);

/**
 * "12 Mar – 28 Apr 2026": the project's dates (start - estimated end); only the start when there is no end; the creation date when
 * there are none. Returns { kind: 'range' | 'start' | 'created' | 'none', text }. Never throws on missing / odd dates.
 */
export function projectDateRange(project, locale = 'es') {
  const parse = (v) => {
    if (typeof v !== 'string' || !DAY_RE.test(v)) return null;
    const [y, m, d] = v.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? date : null;
  };
  let fmt;
  try {
    fmt = (date, opts) => new Intl.DateTimeFormat(locale, opts).format(date);
    fmt(new Date(), {});
  } catch {
    fmt = (date, opts) => new Intl.DateTimeFormat('es', opts).format(date);
  }
  const start = parse(project?.startDate);
  const end = parse(project?.endDate);
  const dm = { day: 'numeric', month: 'short' };
  const dmy = { ...dm, year: 'numeric' };
  if (start && end) {
    const sameYear = start.getFullYear() === end.getFullYear();
    return { kind: 'range', text: `${fmt(start, sameYear ? dm : dmy)} – ${fmt(end, dmy)}` };
  }
  if (start) return { kind: 'start', text: fmt(start, dmy) };
  if (end) return { kind: 'start', text: fmt(end, dmy) };
  const created = num(project?.createdAt);
  if (created > 0) return { kind: 'created', text: fmt(new Date(created), dmy) };
  return { kind: 'none', text: '' };
}

/** Per currency, over the ACTIVE projects, every figure of the breakdown sheet: received, spent, advanced, liquid, tax, receivable. */
export function globalBreakdown(projects, budgets) {
  const lines = new Map();
  for (const p of arr(projects)) {
    if (!isActiveProject(p)) continue;
    const { currency, regionCode } = projectMarket(p);
    if (!currency) continue;
    const line = lines.get(currency) ?? { currency, regionCode, received: 0, spent: 0, advanced: 0, liquid: 0, tax: 0, receivable: 0 };
    line.received = cents(line.received + total(p.payments));
    line.spent = cents(line.spent + total(p.expenses));
    line.advanced = cents(line.advanced + total(p.advances));
    line.liquid = cents(line.received - line.spent - line.advanced);
    line.tax = cents(line.tax + projectTaxReserve(p));
    line.receivable = cents(line.receivable + projectReceivable(p, budgets?.get?.(p.id)));
    lines.set(currency, line);
  }
  return [...lines.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

/**
 * Where the money of ALL the expenses went, per currency, over the ACTIVE projects, grouped by supplier (shops matched ignoring case / extra
 * spaces, the expenses with no supplier go together as `name: ''`): [{ currency, regionCode, total, segments: [{ key, name, total, pct }] }].
 * The `top` biggest suppliers get a segment of their own; every other one is folded into ONE last segment `{ key: '__others', name: '', others: true }`.
 * `pct` is the exact share (0-100) of the currency's expense total. Currencies are never mixed. Discount lines (negative) are netted into their shop.
 */
export function globalSupplierShares(projects, top = 4) {
  const lines = new Map();
  for (const p of arr(projects)) {
    if (!isActiveProject(p)) continue;
    const { currency, regionCode } = projectMarket(p);
    if (!currency) continue;
    const line = lines.get(currency) ?? { currency, regionCode, shops: new Map() };
    for (const e of arr(p.expenses)) {
      const amount = baseOf(e);
      if (amount === 0) continue; // a discount line (negative) lowers its shop
      const name = typeof e.supplier === 'string' ? e.supplier.trim().replace(/\s+/g, ' ') : '';
      const key = name.toLowerCase();
      const shop = line.shops.get(key) ?? { key, name, total: 0 };
      shop.total = cents(shop.total + amount);
      line.shops.set(key, shop);
    }
    lines.set(currency, line);
  }
  return [...lines.values()]
    .map(({ currency, regionCode, shops }) => {
      const all = [...shops.values()].filter((x) => x.total > 0).sort((a, b) => (a.name === '') - (b.name === '') || b.total - a.total || a.name.localeCompare(b.name));
      const sum = cents(all.reduce((s, x) => s + x.total, 0));
      const head = all.slice(0, Math.max(1, top));
      const rest = all.slice(head.length);
      const segments = head.map((x) => ({ ...x }));
      if (rest.length) segments.push({ key: '__others', name: '', others: true, total: cents(rest.reduce((s, x) => s + x.total, 0)) });
      return { currency, regionCode, total: sum, segments: segments.map((x) => ({ ...x, pct: sum > 0 ? (x.total / sum) * 100 : 0 })) };
    })
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

/** Active projects with a balance still to collect: [{ id, currency, regionCode, pending, late }] - late ones first, then by amount. */
export function receivableList(projects, budgets, now = Date.now(), limit = 15) {
  return arr(projects)
    .map((p) => ({ id: p.id, ...projectMarket(p), pending: isActiveProject(p) ? projectReceivable(p, budgets?.get?.(p.id)) : 0, late: collectionDelay(p, budgets?.get?.(p.id), now, limit) }))
    .filter((x) => x.pending > 0 && x.currency)
    .sort((a, b) => b.late - a.late || b.pending - a.pending);
}

/** Short name of the tax of the active projects ("IVA", "VAT"...): the common one, or '' when the markets use different names. */
export function globalTaxLabel(projects) {
  const names = new Set(arr(projects).filter(isActiveProject).map((p) => getRegion(p?.draft?.regionCode)?.taxName).filter(Boolean));
  return names.size === 1 ? [...names][0] : '';
}
