// Safe actions of the Copilot: the PURE, offline engine behind "anota en la bitácora…", "agrega un gasto…", "recuérdame…".
// 0 UI, 0 network, 0 AI, no clock, no randomness: the caller passes `now`, and every record is built with the REAL constructors of the ledger
// (normalizeLogbook / normalizeExpenses / withProjectContext) so what is written here is exactly what the app would have written by hand.
//   resolveTargetProject  - which project does a spoken / written name mean? (never a guess: unique, ambiguous or not found)
//   extractProposedAction - the <CUBRAX_ACTION>{...}</CUBRAX_ACTION> block a model may add to its reply, validated against a white list
//   parseDirectVoiceAction - clear commands in es / it / en, parsed without AI; anything doubtful is null
//   applyCopilotAction / revertCopilotAction - immutable apply + exact undo through a small JSON token
//   describeAction - the one readable line of a proposal (the confirmation card), in the language asked
// 13B: besides adding, an action may EDIT or REMOVE exactly ONE thing (rename a job, change its client / city, remove one expense or one logbook note, complete a reminder).
// Deleting a project, emptying a list, or touching any field outside a strict white list is not possible: those payloads are not valid actions.
import { EXPENSE_CATEGORIES, LEDGER_LIMITS, dayOf, normalizeExpenses, normalizeLogbook, parseMoneyNumber, withProjectContext } from './ledger.js';
import { cleanCityOrRegion, parseDay } from './projects.js';
import { sanitizePhone, sanitizeText } from './sanitize.js';

/** The only things an action may do. Deleting a project (or anything else) is not on the list, by design. */
export const ACTION_TYPES = Object.freeze(['add_log', 'add_expense', 'add_reminder', 'remove_reminder']);
/** 13B: edit / remove ONE record. Listed apart so the original four stay exactly as they were. */
export const EDIT_ACTION_TYPES = Object.freeze(['rename_project', 'update_project_field', 'remove_expense', 'remove_log', 'complete_reminder']);
/** The only project fields an action may change: both really exist in the schema and survive `normalizeProject` (client lives in draft.project.client). The budget is NOT a stored field. */
export const EDITABLE_FIELDS = Object.freeze(['client', 'clientPhone', 'cityOrRegion']);
const ALLOWED_TYPES = Object.freeze([...ACTION_TYPES, ...EDIT_ACTION_TYPES]);
const REMINDER_LIMIT = 200;
const ID_RE = /^[a-z0-9]{4,24}$/;
const REMINDER_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

const arr = (v) => (Array.isArray(v) ? v : []);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const clean = (v, max) => sanitizeText(v, max).trim();
const validNow = (n) => Number.isFinite(n) && n > 0;
/** A phone as projects / drafts keep it (sanitizePhone), or '' when it is not one (fewer than 5 digits is a number nobody can call). */
const validPhone = (v) => {
  const phone = sanitizePhone(v).trim();
  return phone.replace(/\D/g, '').length >= 5 ? phone : '';
};

/** Lower case, no accents (ñ -> n), single spaces: the way names are compared. */
const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
const titleOf = (p) => (typeof p?.draft?.project?.name === 'string' ? p.draft.project.name : '');
const nameOfProject = (p) => titleOf(p).trim() || '—';

// ---- 1. which project? ----------------------------------------------------------------------------------------
const projectsOf = (projects) => arr(projects).filter((p) => isObj(p) && typeof p.id === 'string' && p.id);

/** { status: 'ok', project } | { status: 'ambiguous', candidates } | { status: 'not_found' }. Without a name: the active project. */
export function resolveTargetProject(projects, options) {
  const o = isObj(options) ? options : {};
  const list = projectsOf(projects);
  const name = fold(o.targetName);
  if (!name) {
    const active = list.find((p) => p.id === o.activeProjectId);
    return active ? { status: 'ok', project: active } : { status: 'not_found' };
  }
  const named = list.map((p) => ({ p, t: fold(titleOf(p)) })).filter((x) => x.t);
  const exact = named.filter((x) => x.t === name);
  const hits = exact.length ? exact : named.filter((x) => x.t.includes(name));
  if (hits.length === 1) return { status: 'ok', project: hits[0].p };
  return hits.length ? { status: 'ambiguous', candidates: hits.map((x) => x.p) } : { status: 'not_found' };
}

// ---- 2. numbers and dates ---------------------------------------------------------------------------------------
// Spoken multipliers (es / it / en): "12 mil", "12 mila", "12 thousand", "12k" x 1.000; "1,5 millones", "1,5 milioni", "1.5 million" x 1.000.000.
// One source for the regexes that READ an amount out of a sentence and for the parser that gives it its value.
const MULTIPLIER_SRC = 'mill[oó]n(?:es)?|milion[ei]|millions?|thousand|mila|mil|k';
const MULTIPLIER_END = '(?![a-zà-ÿ\\d])'; // "mil" is a multiplier, "milimetros" / "milanesas" are words
const MILLIONS = /^(?:mill[oó]n(?:es)?|milion[ei]|millions?)$/i;

/**
 * "25000", "25.000", "1.250,50", "1,250.50", "25.50", "12 mil", "12,5 mil", "1,5 millones", "12k" -> a number; anything else (or <= 0, or absurd) -> null.
 * The plain figure is read by the ledger's own `parseMoneyNumber` (ONE rule: with both separators the last one is the decimal; a lone separator followed by exactly
 * three digits after a 1-3 digit head is a THOUSANDS group, so "12,555" and "12.500" are 12555 and 12500; any other lone separator is a decimal).
 * With a multiplier the figure in front is a quantity of thousands / millions, so a lone separator is always the decimal ("1.500 millones" is 1,5 millones, "12.500 mil" is 12.500: never a thousands-group guess).
 */
export function parseAmount(v) {
  let n = null;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string') {
    const m = v.replace(/[\s$€£]/g, '').match(new RegExp(`^(\\d[\\d.,]*?)(${MULTIPLIER_SRC})?$`, 'i'));
    if (m) {
      const scale = m[2] ? (MILLIONS.test(m[2]) ? 1e6 : 1e3) : 1;
      const base = m[2] && /^\d+[.,]\d+$/.test(m[1]) ? Number(m[1].replace(',', '.')) : parseMoneyNumber(m[1]);
      if (base !== null) n = base * scale;
    }
  }
  if (!Number.isFinite(n) || n <= 0 || n > LEDGER_LIMITS.maxAmount) return null;
  const cents = Math.round(n * 100) / 100;
  return cents > 0 ? cents : null;
}

const validDay = (v) => (typeof v === 'string' && parseDay(v) ? v : '');
const dayPlus = (now, n) => {
  const d = new Date(now);
  d.setDate(d.getDate() + n);
  return dayOf(d.getTime());
};

// ---- 3. validation of an action (shared by the model's block and by apply) -----------------------------------------
const optional = (key, value) => (value ? { [key]: value } : {});
const target = (r) => ({
  ...optional('projectId', typeof r.projectId === 'string' && ID_RE.test(r.projectId) ? r.projectId : ''),
  ...optional('targetName', clean(r.targetName, 60)),
});

const CLEANERS = {
  add_log: (r) => {
    const text = clean(r.text, LEDGER_LIMITS.logChars);
    return text ? { type: 'add_log', ...target(r), text } : null;
  },
  add_expense: (r) => {
    const amount = parseAmount(r.amount);
    const description = clean(r.description, 120);
    if (amount === null || !description) return null;
    return {
      type: 'add_expense',
      ...target(r),
      amount,
      description,
      ...optional('category', EXPENSE_CATEGORIES.includes(r.category) ? r.category : ''),
      ...optional('supplier', clean(r.supplier, 60)),
    };
  },
  add_reminder: (r) => {
    const text = clean(r.text, 200);
    return text ? { type: 'add_reminder', ...target(r), text, ...optional('dueDate', validDay(r.dueDate)) } : null;
  },
  remove_reminder: (r) => (typeof r.reminderId === 'string' && REMINDER_ID_RE.test(r.reminderId) ? { type: 'remove_reminder', reminderId: r.reminderId } : null),
  complete_reminder: (r) => (typeof r.reminderId === 'string' && REMINDER_ID_RE.test(r.reminderId) ? { type: 'complete_reminder', reminderId: r.reminderId } : null),
  rename_project: (r) => {
    const name = typeof r.name === 'string' ? clean(r.name, 60) : '';
    return name ? { type: 'rename_project', ...target(r), name } : null;
  },
  update_project_field: (r) => {
    if (typeof r.field !== 'string' || !EDITABLE_FIELDS.includes(r.field) || typeof r.value !== 'string') return null;
    const value = r.field === 'cityOrRegion' ? cleanCityOrRegion(r.value) : r.field === 'clientPhone' ? validPhone(r.value) : clean(r.value, 60);
    return value ? { type: 'update_project_field', ...target(r), field: r.field, value } : null;
  },
  remove_expense: (r) => {
    const sel = selectorOf(r, 'expenseId', true);
    return sel ? { type: 'remove_expense', ...target(r), ...sel } : null;
  },
  remove_log: (r) => {
    const sel = selectorOf(r, 'entryId', false);
    return sel ? { type: 'remove_log', ...target(r), ...sel } : null;
  },
};

const given = (v) => v !== undefined && v !== null;
/**
 * WHICH single record: by id, "the last one", a text it contains, (expenses) its amount. A selector that is present but unreadable invalidates the whole action
 * (a broken id must never quietly become "the last one"); no selector at all is invalid too: there is no "remove them all".
 */
function selectorOf(r, idKey, withAmount) {
  const out = {};
  if (given(r[idKey])) {
    if (typeof r[idKey] !== 'string' || !ID_RE.test(r[idKey])) return null;
    out[idKey] = r[idKey];
  }
  if (given(r.last) && typeof r.last !== 'boolean') return null;
  if (r.last === true) out.last = true;
  if (given(r.match)) {
    const match = typeof r.match === 'string' ? clean(r.match, 60) : '';
    if (!match) return null;
    out.match = match;
  }
  if (withAmount && given(r.amount)) {
    const amount = parseAmount(r.amount);
    if (amount === null) return null;
    out.amount = amount;
  }
  return Object.keys(out).length ? out : null;
}

/** The action with only its known fields, or null (unknown type, missing text, amount <= 0…). */
function validateAction(raw) {
  if (!isObj(raw) || typeof raw.type !== 'string' || !ALLOWED_TYPES.includes(raw.type)) return null;
  return CLEANERS[raw.type](raw);
}

// ---- 4. the block a model may add to its reply -------------------------------------------------------------------------
const BLOCK_RE = /<CUBRAX_ACTION>([\s\S]*?)<\/CUBRAX_ACTION>/gi;

function readBlock(json) {
  try {
    return validateAction(JSON.parse(json));
  } catch {
    return null;
  }
}

const tidy = (s) =>
  s
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

/** { action, cleanText }: the first VALID block becomes the action; every block (even an unfinished one) is removed from the text. */
export function extractProposedAction(replyText) {
  if (typeof replyText !== 'string') return { action: null, cleanText: '' };
  let action = null;
  const closed = replyText.replace(BLOCK_RE, (_, json) => {
    action = action || readBlock(json);
    return ' ';
  });
  return { action, cleanText: tidy(closed.replace(/<CUBRAX_ACTION>[\s\S]*$/i, '')) };
}

// ---- 5. direct voice commands (es / it / en) --------------------------------------------------------------------------------
const LEAD = '^\\s*(?:(?:por favor|please|per favore|oye|hey)[,\\s]+)?';
const ART = '(?:un|una|a|an|the|la|el|il|lo|nuevo|nueva|new|nuovo|nuova)';
const MARKER = /^(?:(?:la|el|il|the)\s+)?(?:obra|proyecto|project|cantiere|progetto)\s+/i;
const re = (src) => new RegExp(src, 'is');

const LOG_RE = re(`${LEAD}(?:anota|anotar|apunta|agrega|agregar|a[ñn]ade|registra|escribe|annota|aggiungi|scrivi|add|write|log|put|note)\\s+(?:(?:${ART}|en|in|nel|nella|to|al|alla|nota|note)\\s+){0,5}(?:bit[aá]cora|diario(?:\\s+di\\s+cantiere)?|logbook|log\\s*book|site\\s+log|journal)\\b(.*)$`);
const LOG_NAMED = re('^\\s*(?:de(?:\\s+la\\s+obra|\\s+el\\s+proyecto)?|del|di|of|for|from)\\s+(.+?)\\s*(?:\\bque\\b|\\bche\\b|\\bthat\\b|:|,)\\s*(.+)$');
const LOG_ACTIVE = re('^\\s*(?:\\bque\\b|\\bche\\b|\\bthat\\b|:|,)\\s*(.+)$');

const EXPENSE_RE = re(`${LEAD}(?:agrega|agregar|a[ñn]ade|registra|registrar|anota|anotar|carga|aggiungi|segna|add|log|record|register)\\s+(?:${ART}\\s+){0,3}(?:gasto|spesa|expense|cost)\\b(.*)$`);
const CURRENCY = 'pesos?|clp|usd|eur|euros?|d[oó]lares?|dollars?|soles|mxn|ars|brl|pen|cop|uyu';
const NUMBER_SRC = `\\d[\\d.,]*(?:\\s*(?:${MULTIPLIER_SRC})${MULTIPLIER_END})?`; // a figure and, if said, its multiplier: "12 mil", "1,5 millones", "12k"
const AMOUNT_RE = re(`^\\s*(?:(?:de|di|of|por|for|con)\\s+)?[$€£]?\\s*(${NUMBER_SRC})(?:\\s*(?:(?:de|di)\\s+)?(?:${CURRENCY}))?(?=\\s|$)\\s*(.*)$`);
const CONNECTOR_RE = /^(?:en|de|di|per|para|for|on|in|por|[:,])\s+/i;
const SEPARATOR_SRC = '\\s(?:en|de|del|di|a|in|on|at|para|per|for|of)\\s+';

// colloquial leads ("avísame…", "no me dejes olvidar…", "apunta pendiente…", "ricordami…", "don't let me forget…"): the rest is the reminder
const REMINDER_ASK_RE = re(`${LEAD}(?:recu[eé]rdame|rec[uú]erdame|av[ií]same|(?:ap[uú]ntame|an[oó]tame|apunta|anota|agrega|a[ñn]ade)\\s+(?:(?:un|una)\\s+)?(?:pendiente|tarea)|no\\s+me\\s+dejes\\s+olvidar(?:me)?|ricordami|avvisami|avvertimi|non\\s+farmi\\s+dimenticare|remind\\s+me|(?:don['’]?t|do\\s+not)\\s+let\\s+me\\s+forget)\\b(.*)$`);
// "tengo que… / I have to…": an obligation said aloud is a reminder too (but "tengo que saber cuánto gasté" is a question, not a task)
const REMINDER_MUST_RE = re(`${LEAD}(?:tengo\\s+que|i\\s+have\\s+to|i\\s+need\\s+to)\\b(.*)$`);
const REMINDER_INFO_RE = /^\s*(?:saber|conocer|entender|averiguar|know|understand|find\s+out|figure\s+out)\b/i;
// "avísame cuando llegue el cemento": an event, not a date; a reminder without a day would lie, so it is never proposed
const REMINDER_COND_RE = /^\s*(?:cuando|en\s+cuanto|apenas|si|quando|appena|se|when|once|if|as\s+soon\s+as)\s/i;
const REMINDER_ADD_RE = re(`${LEAD}(?:agrega|agregar|a[ñn]ade|crea|registra|anota|pon|aggiungi|add|create|set)\\s+(?:(?:${ART})\\s+){0,3}(?:recordatorio|promemoria|reminder)\\b(.*)$`);
const REMINDER_COLON_RE = re(`${LEAD}(?:recordatorio|promemoria|reminder)\\s*[:,-]\\s*(.*)$`);
const REMINDER_LEAD_RE = /^\s*(?:de\s+|di\s+|to\s+|que\s+|[:,-]\s*)/i;
const REMINDER_NAMED = re('^\\s*(?:en|de|in|on|for|para)\\s+(?:(?:la\\s+obra|el\\s+proyecto|il\\s+cantiere|il\\s+progetto|the\\s+project)\\s+)?(.+?)\\s*:\\s*(.+)$');
const REMINDER_DROP_RE = re(`${LEAD}(?:borra|borrar|elimina|eliminar|quita|quitar|remove|delete|cancella|rimuovi)\\s+(?:(?:el|la|un|una|the|il|lo|mi|my|ese|this)\\s+){0,2}(?:recordatorio|promemoria|reminder)\\b(.*)$`);

const PREP = '(?:para(?:\\s+el)?|per|for|on|by|el|il|entro|hasta)\\s+';
const DATE = 'pasado\\s+ma[ñn]ana|day\\s+after\\s+tomorrow|dopodomani|ma[ñn]ana|domani|tomorrow|hoy|oggi|today|\\d{4}-\\d{2}-\\d{2}';
const DATE_ONLY = re(`^(?:${PREP})?(?:${DATE})$`);
const DATE_END = re(`^(.*?)\\s+(?:${PREP})?(${DATE})$`);
const DATE_START = re(`^(?:${PREP})?(${DATE})\\s+(.+)$`);

const RELATIVE_DAYS = [
  [/^(?:pasado\s+ma[ñn]ana|day\s+after\s+tomorrow|dopodomani)$/i, 2],
  [/^(?:ma[ñn]ana|domani|tomorrow)$/i, 1],
  [/^(?:hoy|oggi|today)$/i, 0],
];

/** The day a date word means ('' = not a date we can trust; null = a relative word but no usable `now`). */
function dayOfWord(word, now) {
  if (/^\d{4}-/.test(word)) return validDay(word);
  const rel = RELATIVE_DAYS.find(([rx]) => rx.test(word.trim()));
  return rel && validNow(now) ? dayPlus(now, rel[1]) : null;
}

/** { text, dueDate? } from the body of a reminder (a date may lead or end it), or null when there is nothing to remind. */
function splitReminder(body, now) {
  const text = body.trim();
  if (!text || DATE_ONLY.test(text)) return null;
  const m = text.match(DATE_START);
  const e = m ? null : text.match(DATE_END);
  const word = m ? m[1] : e ? e[2] : '';
  if (!word) return { text: clean(text, 200) };
  const due = dayOfWord(word, now);
  if (due === null) return null;
  if (!due) return { text: clean(text, 200) }; // "2026-02-30" is not a day: it stays in the text
  return { text: clean(m ? m[2] : e[1], 200), dueDate: due };
}

const byName = (ctx, name) => resolveTargetProject(ctx.projects, { targetName: name });
const activeOf = (ctx) => resolveTargetProject(ctx.projects, { activeProjectId: ctx.active });

function parseLog(s, ctx) {
  const lead = s.match(LOG_RE);
  if (!lead) return null;
  const named = lead[1].match(LOG_NAMED);
  const active = named ? null : lead[1].match(LOG_ACTIVE);
  const r = named ? byName(ctx, named[1]) : active ? activeOf(ctx) : null;
  const text = clean(named ? named[2] : active ? active[1] : '', LEDGER_LIMITS.logChars);
  return r?.status === 'ok' && text ? { type: 'add_log', projectId: r.project.id, text } : null;
}

/** The project a trailing "… en Casa Silva" names: { project, description } | { abort } (named but unknown / ambiguous) | null (none). */
function trailingProject(desc, ctx) {
  const sep = new RegExp(SEPARATOR_SRC, 'gi');
  for (let m = sep.exec(desc); m; m = sep.exec(desc)) {
    const before = desc.slice(0, m.index).trim();
    let phrase = desc.slice(m.index + m[0].length);
    const marker = phrase.match(MARKER);
    if (marker) phrase = phrase.slice(marker[0].length);
    if (!before || fold(phrase).length < 3) continue;
    const r = byName(ctx, phrase);
    if (r.status === 'ok') return { project: r.project, description: before };
    if (r.status === 'ambiguous' || marker) return { abort: true };
  }
  return null;
}

// 19A: how a crew really dictates an expense: "anoto 15 mil de cemento", "registro 12 mil en arena", "gasté 5000 en clavos", "pagué 20 mil de flete", "compré 15 mil en fierro",
// "registra 5000 de cemento", "agrego un gasto de 8 mil", "I spent 5000 on nails", "ho speso 5000 per chiodi": a verb (1st person or imperative), the amount, a connector and
// what it was. The word "gasto" is optional. The figure straight after the verb must be followed by a connector (or by nothing, when the sentence itself says it is an expense):
// "anoto 3 bolsas de cemento" is a quantity, never a $3 expense, and "pagué 20 mil a Pedro" is a payment to a person: both are null.
const SPEND_VERBS = 'gast[eé]|pagu[eé]|compr[eé]|pago|compro|ho\\s+speso|ho\\s+pagato|ho\\s+comprato|spendo|i\\s+spent|i\\s+paid|i\\s+bought|spent|paid|bought';
const NOTE_VERBS = 'anoto|anota|anotar|registro|registra|registrar|agrego|agrega|agregar|a[ñn]ado|a[ñn]ade|annoto|annota|aggiungo|aggiungi|log|record|register|add';
const NATURAL_RE = re(`${LEAD}(?:(${SPEND_VERBS})|(?:${NOTE_VERBS}))\\s+(?:(?:${ART})\\s+){0,3}(?:(gasto|spesa|expense|cost)\\s+)?(.+)$`);
const FIRST_PERSON_NOTE = /^\s*(?:(?:por favor|please|per favore|oye|hey)[,\s]+)?(?:anoto|registro|agrego|a[ñn]ado|annoto|aggiungo)\s/i;
const DEFAULT_NAME = { es: 'Gasto', it: 'Spesa', en: 'Expense' };

// A SECOND amount of money inside the description ("12 mil en cemento y 8 mil en clavos"). Money = a multiplier ("8 mil", "2 millones"), a symbol or a currency word
// ("$4.500", "300 pesos"), or a plain figure that follows an "and" / a comma and is big (>= 1000) or introduces something ("y 800 en clavos"). A bare small figure
// ("2 camiones", "3 bolsas") is a quantity, a date is not an amount. Only DIFFERENT values count: "12 mil, o sea 12000" is one amount said twice.
const MONEY_TOKEN = new RegExp(`(?<![\\d.,])([$€£])?\\s?(\\d(?:[\\d.,]*\\d)?)(?:\\s*(${MULTIPLIER_SRC})${MULTIPLIER_END})?(?:\\s*(?:(?:de|di)\\s+)?(${CURRENCY})(?![a-zà-ÿ]))?`, 'gi');
const AND_BEFORE = /(?:^|\s)(?:y|e|and|plus|m[aá]s|\+)\s*$|[,;]\s*$/i;
const INTRODUCES = /^\s*(?:en|de|del|di|per|para|for|on|in|por|:)\s/i;
function otherAmounts(text, first) {
  const body = String(text).replace(/\d{4}-\d{2}-\d{2}/g, ' ');
  const found = [];
  for (const m of body.matchAll(MONEY_TOKEN)) {
    const value = parseAmount(m[3] ? `${m[2]}${m[3]}` : m[2]);
    if (value === null || Math.abs(value - first) <= 0.005 || found.includes(value)) continue;
    const joined = AND_BEFORE.test(body.slice(0, m.index)) && (value >= 1000 || INTRODUCES.test(body.slice(m.index + m[0].length)));
    if (m[1] || m[3] || m[4] || joined) found.push(value);
  }
  return found;
}

/**
 * The shared tail of every expense command: "<amount> <connector> <what> [en <job>]" -> add_expense, a { type: 'multi_amount', amounts } signal (2+ different amounts: NOTHING is
 * created, the caller asks for one expense at a time so no amount is swallowed into a description), or null. `natural` = the 19A phrases (strict about what follows the figure);
 * `nameless` lets the sentence name the expense itself ("agrego un gasto de 8 mil" -> "Gasto").
 */
function expenseFrom(body, ctx, { natural = false, nameless = false } = {}) {
  const amountPart = body.match(AMOUNT_RE);
  const amount = amountPart ? parseAmount(amountPart[1]) : null;
  if (amount === null) return null;
  const tail = amountPart[2].trim();
  if (natural && tail && !CONNECTOR_RE.test(`${tail} `)) return null;
  const rest = tail.replace(CONNECTOR_RE, '').trim();
  if (!rest && !nameless) return null;
  const others = otherAmounts(rest, amount);
  if (others.length) return { type: 'multi_amount', amounts: [amount, ...others] };
  const found = rest ? trailingProject(rest, ctx) : null;
  if (found?.abort) return null;
  const project = found ? found.project : activeOf(ctx).project;
  const description = clean(found ? found.description : rest, 120) || (nameless ? DEFAULT_NAME[ctx.lang] || DEFAULT_NAME.es : '');
  return project && description ? { type: 'add_expense', projectId: project.id, amount, description } : null;
}

function parseExpense(s, ctx) {
  const lead = s.match(EXPENSE_RE);
  if (lead) return expenseFrom(lead[1], ctx);
  const m = s.match(NATURAL_RE);
  if (!m) return null;
  // spend verbs ("gasté", "pagué", "compré"...) and a noun ("un gasto de…") say it is an expense by themselves; a bare "registro 12 mil" does not (what is it?)
  return expenseFrom(m[3], ctx, { natural: true, nameless: Boolean(m[1] || (m[2] && FIRST_PERSON_NOTE.test(s))) });
}

/** The "en Casa Silva: …" prefix of a reminder: { project, text } | { abort } | null. */
function reminderTarget(body, ctx, strict) {
  const m = body.match(REMINDER_NAMED);
  if (!m) return null;
  const marker = m[0].match(/(?:obra|proyecto|cantiere|progetto|project)\s/i);
  const r = byName(ctx, m[1]);
  if (r.status === 'ok') return { project: r.project, text: m[2] };
  return strict || marker || r.status === 'ambiguous' ? { abort: true } : null;
}

function parseReminder(s, ctx) {
  const must = s.match(REMINDER_MUST_RE);
  const ask = s.match(REMINDER_ASK_RE) || must;
  const add = ask ? null : s.match(REMINDER_ADD_RE) || s.match(REMINDER_COLON_RE);
  const body = ask ? ask[1] : add ? add[1] : null;
  if (body === null) return null;
  const to = reminderTarget(body, ctx, !ask);
  if (to?.abort) return null;
  const parts = splitReminder(to ? to.text : body.replace(REMINDER_LEAD_RE, ''), ctx.now);
  if (!parts || !parts.text) return null;
  if (!ask) return { type: 'add_reminder', projectId: to ? to.project.id : null, text: parts.text, ...optional('dueDate', parts.dueDate) };
  let text = parts.text.replace(REMINDER_LEAD_RE, '').trim(); // "avvisami domani di chiamare…": the date led, so the "di" is only now at the front
  if (!text || REMINDER_COND_RE.test(text) || (must && REMINDER_INFO_RE.test(text))) return null;
  let project = to ? to.project : null;
  if (!project) {
    const found = trailingProject(text, ctx); // "… en Casa Silva": an unknown or ambiguous job makes the whole command null
    if (found?.abort) return null;
    if (found) {
      project = found.project;
      text = clean(found.description, 200);
    }
  }
  return text ? { type: 'add_reminder', projectId: project ? project.id : null, text, ...optional('dueDate', parts.dueDate) } : null;
}

const STOP = new Set(['de', 'del', 'la', 'el', 'al', 'di', 'il', 'lo', 'the', 'of', 'to', 'que', 'dice']);
const tokens = (s) => fold(s).split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2 && !STOP.has(t));

function parseRemoveReminder(s, ctx) {
  const m = s.match(REMINDER_DROP_RE);
  const wanted = m ? tokens(m[1]) : [];
  if (!wanted.length) return null;
  const hits = ctx.reminders.filter((r) => isObj(r) && typeof r.id === 'string' && wanted.every((t) => fold(r.text).includes(t)));
  return hits.length === 1 ? { type: 'remove_reminder', reminderId: hits[0].id } : null;
}

// ---- 13B: edit / remove one thing -------------------------------------------------------------------------------------------------------------------
const QUOTES = /^["'«»“”‘’]+|["'«»“”‘’]+$/g;
const THIS_JOB = /^(?:(?:este|esta|el|la|questo|questa|il|the|this)\s+)*(?:proyecto|obra|project|progetto|cantiere)(?:\s+(?:actual|abierto|abierta|aperto|current|open))?$/i;
const NEW_VALUE_SEP = '\\s(?:a|al|in|to|como|as)\\s+';
const OF_LEAD = /^\s*(?:de|del|di|of|for)\s+/i;
const VALUE_LEAD = /^\s*(?:a|al|in|en|to|como|come|as)\s+(.+)$/i;

// 14E: the EDIT VERBS, once. Dictation (STT) gives the imperative, the 1st person, the infinitive and clitic forms ("regístrame", "cámbiale", "pongo", "ponle"), with
// or without the written accent. CHANGE_VERBS also rename; PUT_VERBS only register / set a value; RENAME_ONLY rename. Every parser of a field takes its verbs from here.
const CHANGE_VERBS = [
  'c[aá]mbi(?:a|o|ar|ame|ale|alo)|actualiz(?:a|o|ar)|actual[ií]z(?:ame|ale)|modific(?:a|o|ar|ame|ale)|m[oó]dific(?:ame|ale)', // es
  'cambi(?:a|o|are)|aggiorn(?:a|o|are)|modific(?:a|o|are)', // it
  'chang(?:e|ing)|updat(?:e|ing)|edit(?:ing)?', // en
].join('|');
const PUT_VERBS = [
  'reg[ií]str(?:a|o|ar|ame|alo|ale)|p[oó]n(?:er|go|le|me|lo|ga)?|gu[aá]rd(?:a|o|ar|ame|alo|ale)|as[ií]gn(?:a|o|ar|ame|ale|alo)|an[oó]t(?:a|o|ar|ame|ale|alo)|agr[eé]g(?:a|o|ar|ame|ale|alo)|define|establece', // es
  'registr(?:a|o|are)|mett(?:i|o|ere)|salv(?:a|o|are)|assegn(?:a|o|are)|impost(?:a|o|are)', // it
  'register(?:ing)?|set(?:ting)?|put(?:ting)?|sav(?:e|ing)|assign(?:ing)?|record|enter', // en
].join('|');
const RENAME_ONLY = 'renombr(?:a|o|ar|ale)|rinomin(?:a|o|are)|renam(?:e|ing)';
const EDIT_VERBS = `(?:${CHANGE_VERBS}|${PUT_VERBS})`;
/** A question is never a command ("¿registro el cliente como Daniel?", "¿quién es el cliente?"). */
const QUESTION = /^\s*¿|\?\s*$/;
/** A dictated value without its final sentence dot ("Daniel." -> "Daniel"); an abbreviation ("S.A.") keeps its dots. */
const endTrim = (v) => (/(?:\b\p{L}\.){2,}$/u.test(v) ? v : v.replace(/[.!]+$/, '').trim());

/** The job a phrase names ("Casa Silva", "la obra Casa Silva", "este proyecto"): { project } | { abort } (ambiguous / no open job) | null (not a job). */
function jobOf(phrase, ctx) {
  const text = phrase.trim();
  if (!text) return null;
  if (THIS_JOB.test(text)) {
    const a = activeOf(ctx);
    return a.status === 'ok' ? { project: a.project } : { abort: true };
  }
  const marker = MARKER.test(text);
  const r = byName(ctx, text.replace(MARKER, ''));
  if (r.status === 'ok') return { project: r.project, exact: fold(titleOf(r.project)) === fold(text.replace(MARKER, '')) };
  return r.status === 'ambiguous' || marker ? { abort: true } : null;
}

/** "<job> a <value>": every connector is tried (a name may contain "a"); ONE exact title wins, else the only known job; anything else is null. { project, value } or null. */
function jobAndValue(body, ctx) {
  const sep = new RegExp(NEW_VALUE_SEP, 'gi');
  const found = [];
  for (let m = sep.exec(body); m; m = sep.exec(body)) {
    const value = body.slice(m.index + m[0].length).trim().replace(QUOTES, '').trim();
    const job = value ? jobOf(body.slice(0, m.index), ctx) : null;
    if (job?.project) found.push({ project: job.project, value, exact: job.exact === true || THIS_JOB.test(body.slice(0, m.index).trim()) });
  }
  const exact = found.filter((f) => f.exact);
  if (exact.length) return exact.length === 1 ? exact[0] : null; // two exact readings ("Casa" + "la Playa a…" / "Casa a la Playa"): never a guess
  return found.length === 1 ? found[0] : null;
}

const RENAME_NAMED = re(`${LEAD}(?:${CHANGE_VERBS})\\s+(?:(?:el|la|il|the|lo)\\s+)?(?:nombre|nome|name)\\s+(.+)$`);
const RENAME_VERB = re(`${LEAD}(?:${RENAME_ONLY})\\s+(.+)$`);

function parseRename(s, ctx) {
  if (QUESTION.test(s)) return null;
  const named = s.match(RENAME_NAMED);
  const body = named ? named[1].replace(OF_LEAD, '') : (s.match(RENAME_VERB) || [])[1];
  const hit = body ? jobAndValue(body, ctx) : null;
  const name = hit ? clean(endTrim(hit.value), 60) : '';
  return name ? { type: 'rename_project', projectId: hit.project.id, name } : null;
}

const FIELD_RE = re(`${LEAD}${EDIT_VERBS}\\s+(?:(?:el|la|il|the|lo|my|mi)\\s+)?(cliente|client|customer|ciudad|city|citt[aà]|regi[oó]n|region|regione|ubicaci[oó]n)\\s+(.+)$`);
const CITY_WORD = /^(?:ciudad|city|citt[aà]|regi[oó]n|region|regione|ubicaci[oó]n)$/i;

function parseField(s, ctx) {
  if (QUESTION.test(s)) return null;
  const m = s.match(FIELD_RE);
  if (!m) return null;
  const field = CITY_WORD.test(m[1]) ? 'cityOrRegion' : 'client';
  const bare = m[2].match(VALUE_LEAD); // "cambia el cliente a Pedro": the open job
  const hit = bare ? { project: activeOf(ctx).project, value: endTrim(bare[1].trim().replace(QUOTES, '').trim()) } : OF_LEAD.test(m[2]) ? jobAndValue(m[2].replace(OF_LEAD, ''), ctx) : null;
  const value = hit?.project && hit.value ? (field === 'cityOrRegion' ? cleanCityOrRegion(hit.value) : clean(hit.value, 60)) : '';
  return value ? { type: 'update_project_field', projectId: hit.project.id, field, value } : null;
}

// 14D: everyday ways to register the client and the phone of the OPEN job: "registra el nombre del cliente como Daniel", "pon al cliente como…", "el cliente se llama…",
// "registra el teléfono del cliente…", "registra il cliente come…", "the client is…". A copula ("el cliente es…") needs a value that looks like a name.
const C_ART = '(?:(?:el|la|al|a\\s+la|il|lo|the|my|mi|su)\\s+)?';
const C_CLIENT = '(?:cliente|client|customer)\\b';
const C_NAME = `${C_ART}(?:(?:nombre|name|nome)\\s+(?:del|de\\s+la|de|of\\s+the|of|di)\\s+)?${C_CLIENT}(?:['’]s)?`;
const C_PHONE = `${C_ART}(?:(?:tel[eé]fono|celular|m[oó]vil|n[uú]mero|phone(?:\\s+number)?|telefono|cellulare|numero)\\s+(?:del|de\\s+la|de|di|of\\s+the|of)\\s+${C_CLIENT}|${C_CLIENT}(?:['’]s)?\\s+(?:phone(?:\\s+number)?|telefono|tel[eé]fono|number|n[uú]mero))`;
const C_VERB = EDIT_VERBS;
const C_LINK = '(?:(?:como|a|al|en|to|as|come|in|es|is|è|e)\\s+|[:=]\\s*)';
const C_VERB_RE = (who) => re(`${LEAD}${C_VERB}\\s+${who}\\s*(?:${C_LINK})?(?!\\s*(?:de|del|di|of)\\s)(.+)$`);
const C_COPULA_RE = (who) => re(`${LEAD}${who}\\s+(?:se\\s+llama|si\\s+chiama|is\\s+called|is\\s+named|(es|is|[eè]))\\s+(.+)$`);
const CLIENT_VERB_RE = C_VERB_RE(C_NAME);
const PHONE_VERB_RE = C_VERB_RE(C_PHONE);
const CLIENT_COPULA_RE = C_COPULA_RE(C_NAME);
const PHONE_COPULA_RE = C_COPULA_RE(C_PHONE);
const NOT_A_NAME = /^(?:muy|bastante|demasiado|un|una|unos|unas|el|la|los|las|mi|su|no|nunca|siempre|molto|troppo|non|sempre|uno|una|il|lo|i|gli|le|very|too|not|never|always|a|an|the|my|so|quite|really|still|just)\b/i;

/** The phrase after the verb -> a clean value, or ''. `kind` 'phone' keeps a number; a name must be short and have no digits. */
function clientValue(raw, kind) {
  const value = endTrim(String(raw ?? '').trim().replace(QUOTES, '').replace(/[?]+$/, '').trim());
  if (!value) return '';
  if (kind === 'phone') return validPhone(value);
  return /\d/.test(value) || value.split(/\s+/).length > 5 ? '' : clean(value, 60);
}

function parseClientRegister(s, ctx) {
  if (QUESTION.test(s)) return null;
  const tries = [
    [PHONE_VERB_RE, 'phone', false],
    [CLIENT_VERB_RE, 'name', false],
    [PHONE_COPULA_RE, 'phone', true],
    [CLIENT_COPULA_RE, 'name', true],
  ];
  for (const [rx, kind, copula] of tries) {
    const m = s.match(rx);
    if (!m) continue;
    const link = copula ? m[1] : '';
    const body = copula ? m[2] : m[1];
    if (copula && link && kind === 'name' && NOT_A_NAME.test(body.trim())) return null; // "el cliente es muy exigente" is a remark, not a name
    const value = clientValue(body, kind);
    const active = activeOf(ctx);
    return value && active.status === 'ok' ? { type: 'update_project_field', projectId: active.project.id, field: kind === 'phone' ? 'clientPhone' : 'client', value } : null;
  }
  return null;
}

// which ONE expense / note: the open job or "… en Casa Silva", "el último", a word it contains, (expenses) its amount. Anything unclear is null.
const DEL_VERB = '(?:quita|quitar|borra|borrar|elimina|eliminar|saca|sacar|rimuovi|rimuovere|cancella|cancellare|togli|togliere|remove|delete|erase|drop)';
const DEL_ART = "(?:(?:el|la|un|una|the|a|il|lo|mi|my|este|esta|ese|esa)\\s+|l['’]\\s*){0,2}";
const LAST_WORD = '(?:[uú]ltim[oa]|last|latest|most\\s+recent|m[aá]s\\s+reciente|pi[uù]\\s+recente)\\s+';
const EXPENSE_DEL = re(`${LEAD}${DEL_VERB}\\s+${DEL_ART}(${LAST_WORD})?(?:gasto|spesa|expense|cost)\\b(.*)$`);
const LOG_PREFIX = '(?:(?:bit[aá]cora|diario|logbook|log|journal|site\\s+log)\\s+)?';
const LOG_NOUN = '(?:nota|apunte|anotaci[oó]n|entrada|registro|note|entry|annotazione|voce)';
const LOG_BOOK = '(?:\\s+(?:de|del|di|of|in|en|nel|from)\\s+(?:(?:la|el|il|the)\\s+)?(?:bit[aá]cora|diario(?:\\s+di\\s+cantiere)?|logbook|log\\s*book|site\\s+log|journal))?';
const LOG_DEL = re(`${LEAD}${DEL_VERB}\\s+${DEL_ART}(${LAST_WORD})?${LOG_PREFIX}${LOG_NOUN}\\b${LOG_BOOK}(.*)$`);
const SAYS_LEAD = /^\s*(?:que\s+dice|que\s+menciona|che\s+dice|that\s+says|saying|about|sobre|dice)\s+(.+)$/i;
const SCOPE_LEAD = /^\s*(en|in|nel|nella|nello|at|on|de|del|della|di|of|from|for)\s+(.+)$/i;
const PLACE_PREP = /^(?:en|in|nel|nella|nello|at|on)$/i;
const AMOUNT_ONLY = re(`^[$€£]?\\s*(${NUMBER_SRC})(?:\\s*(?:(?:de|di)\\s+)?(?:${CURRENCY}))?$`);

/** "de cemento en Casa Silva" / "de Casa Silva" / "que dice lluvia" -> { project?, text } | { abort }. A bare "de <name>" is a job only on an EXACT title ("de cemento" is a word). */
function scopeAndText(rest, ctx) {
  const says = rest.match(SAYS_LEAD);
  const lead = says ? null : rest.match(SCOPE_LEAD);
  const body = (says ? says[1] : lead ? lead[2] : rest).trim();
  if (!body) return { text: '' };
  const found = trailingProject(body, ctx);
  if (found?.abort) return { abort: true };
  if (found) return { project: found.project, text: found.description };
  if (lead) {
    const marker = MARKER.test(body);
    const name = body.replace(MARKER, '');
    const r = byName(ctx, name);
    const strict = !PLACE_PREP.test(lead[1]) && !marker;
    if (r.status === 'ok' && (!strict || fold(titleOf(r.project)) === fold(name))) return { project: r.project, text: '' };
    if ((r.status === 'ambiguous' && !strict) || (marker && r.status !== 'ok')) return { abort: true };
  }
  return { text: body };
}

const textOfExpense = (e) => `${e.description ?? ''} ${e.supplier ?? ''}`;
const textOfLog = (e) => String(e.text ?? '');

/** The ONE record a selector means: { record, index } | { reason: 'not_found' | 'ambiguous' }. "last" is the newest by date; two at the same instant are ambiguous. */
function pickRecord(list, sel, textOf) {
  if (sel.id) {
    const index = list.findIndex((r) => isObj(r) && r.id === sel.id);
    return index < 0 ? { reason: 'not_found' } : { record: list[index], index };
  }
  let rows = list.map((record, index) => ({ record, index })).filter((x) => isObj(x.record));
  if (sel.match) {
    const want = tokens(sel.match);
    if (!want.length) return { reason: 'not_found' };
    rows = rows.filter((x) => want.every((t) => fold(textOf(x.record)).includes(t)));
  }
  if (sel.amount !== undefined) rows = rows.filter((x) => Number(x.record.amount) === sel.amount);
  if (!rows.length) return { reason: 'not_found' };
  if (sel.last) {
    const newest = Math.max(...rows.map((x) => Number(x.record.at) || 0));
    const top = rows.filter((x) => (Number(x.record.at) || 0) === newest);
    return top.length === 1 ? top[0] : { reason: 'ambiguous' };
  }
  return rows.length === 1 ? rows[0] : { reason: 'ambiguous' };
}

const REMOVAL = {
  expense: { type: 'remove_expense', listKey: 'expenses', idKey: 'expenseId', textOf: textOfExpense },
  log: { type: 'remove_log', listKey: 'logbook', idKey: 'entryId', textOf: textOfLog },
};

function parseRemoval(kind, m, ctx) {
  const rule = REMOVAL[kind];
  const sc = scopeAndText(m[2], ctx);
  const project = sc.abort ? null : sc.project || activeOf(ctx).project;
  if (!project) return null;
  const sel = m[1] ? { last: true } : {};
  const text = sc.text.trim();
  const amount = kind === 'expense' && text ? text.match(AMOUNT_ONLY) : null;
  if (amount) {
    sel.amount = parseAmount(amount[1]);
    if (sel.amount === null) return null;
  } else if (text) sel.match = text;
  if (!sel.last && sel.match === undefined && sel.amount === undefined) return null; // "borra el gasto": which one? never a guess
  const pick = pickRecord(arr(project[rule.listKey]), sel, rule.textOf);
  if (!pick.record || (kind === 'log' && pick.record.photo === true)) return null; // a note with a photo is never proposed: its picture would be orphaned
  return { type: rule.type, projectId: project.id, [rule.idKey]: pick.record.id };
}

const parseRemoveExpense = (s, ctx) => {
  const m = s.match(EXPENSE_DEL);
  return m ? parseRemoval('expense', m, ctx) : null;
};
const parseRemoveLog = (s, ctx) => {
  const m = s.match(LOG_DEL);
  return m ? parseRemoval('log', m, ctx) : null;
};

// completing a reminder: "marca como hecho el recordatorio de…" or a clear "ya llamé al eléctrico" that matches ONE open reminder (the verb tells "llamar" from "pagar")
const COMPLETE_RE = re(`${LEAD}(marca|marcar|da\\s+por|segna|segnare|mark|check\\s+off|tick\\s+off|completa|completar|completare|termina|terminar|concludi|complete|finish)\\b(.*)$`);
const COMPLETING_VERB = /^(?:completa|completar|completare|termina|terminar|concludi|complete|finish)$/i;
const REMINDER_NOUN = /\b(?:recordatorio|promemoria|reminder)\b/i;
const DONE_WORDS = /\b(?:hecho|hecha|listo|lista|completad[oa]|cumplid[oa]|terminad[oa]|fatto|fatta|completato|completata|done|completed|finished)\b/i;
const NOISE = new Set(['recordatorio', 'promemoria', 'reminder', 'hecho', 'hecha', 'listo', 'lista', 'completado', 'completada', 'cumplido', 'cumplida', 'terminado', 'terminada', 'fatto', 'fatta', 'completato', 'completata', 'done', 'completed', 'finished', 'como', 'come', 'as', 'por', 'mi', 'my', 'sobre', 'about', 'este', 'ese', 'this', 'su', 'on']);
const YA_RES = [
  new RegExp(`${LEAD}ya\\s+(\\p{L}+)\\s+(.+)$`, 'isu'),
  new RegExp(`${LEAD}(?:ho\\s+)?gi[aà]\\s+(\\p{L}+)\\s+(.+)$`, 'isu'),
  new RegExp(`${LEAD}i(?:['’]ve|\\s+have)?\\s+(?:already|just)\\s+(\\p{L}+)\\s+(.+)$`, 'isu'),
];
const openReminders = (ctx) => ctx.reminders.filter((r) => isObj(r) && typeof r.id === 'string' && r.done !== true && typeof r.text === 'string');
const completion = (hits) => (hits.length === 1 ? { type: 'complete_reminder', reminderId: hits[0].id } : null);

function parseCompleteReminder(s, ctx) {
  const m = s.match(COMPLETE_RE);
  if (m) {
    const body = m[2];
    if (!REMINDER_NOUN.test(body) || !(COMPLETING_VERB.test(m[1]) || DONE_WORDS.test(body))) return null;
    const wanted = tokens(body).filter((t) => !NOISE.has(t));
    return wanted.length ? completion(openReminders(ctx).filter((r) => wanted.every((t) => fold(r.text).includes(t)))) : null;
  }
  for (const ya of YA_RES) {
    const y = s.match(ya);
    if (!y) continue;
    const stem = fold(y[1]).slice(0, 3);
    const wanted = tokens(y[2]);
    if (stem.length < 3 || !wanted.length) return null;
    return completion(openReminders(ctx).filter((r) => wanted.every((t) => fold(r.text).includes(t)) && fold(r.text).split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(stem))));
  }
  return null;
}

/**
 * A clear command (es / it / en) -> an action, or null. Never guesses an amount, never deletes a project, and a project name that is
 * unknown or ambiguous makes the whole command null (the caller can then ask).
 */
export function parseDirectVoiceAction(text, options) {
  const o = isObj(options) ? options : {};
  const s = typeof text === 'string' ? text.normalize('NFC').trim() : '';
  if (!s || s.length > 600) return null;
  const ctx = { projects: arr(o.projects), active: o.activeProjectId, now: o.now, reminders: arr(o.reminders), lang: o.lang };
  return (
    parseRemoveReminder(s, ctx) ||
    parseCompleteReminder(s, ctx) ||
    parseRename(s, ctx) ||
    parseField(s, ctx) ||
    parseClientRegister(s, ctx) ||
    parseRemoveExpense(s, ctx) ||
    parseRemoveLog(s, ctx) ||
    parseReminder(s, ctx) ||
    parseExpense(s, ctx) ||
    parseLog(s, ctx)
  );
}

// ---- 6. apply + undo ------------------------------------------------------------------------------------------------------
const TOKEN_V = 1;

const FIELD_WORD = { es: { client: 'el cliente', clientPhone: 'el teléfono del cliente', cityOrRegion: 'la ciudad' }, it: { client: 'il cliente', clientPhone: 'il telefono del cliente', cityOrRegion: 'la città' }, en: { client: 'client', clientPhone: 'client phone', cityOrRegion: 'city' } };
const SAID = {
  es: {
    log: (n) => `Anotado en la bitácora de ${n}.`,
    expense: (n, a, d) => `Gasto de ${a} registrado en ${n}: ${d}.`,
    reminder: (t, d) => `Recordatorio creado: ${t}${d ? ` (${d})` : ''}.`,
    removed: (t) => `Recordatorio eliminado: ${t}.`,
    undone: 'Acción deshecha.',
    renamed: (a, b) => `Obra renombrada: «${a}» a «${b}».`,
    field: (n, f, v) => `Listo: ${FIELD_WORD.es[f]} de ${n} ahora es «${v}».`,
    expenseOut: (n, a, d) => `Gasto de ${a} quitado de ${n}: ${d}.`,
    logOut: (n, t) => `Nota quitada de la bitácora de ${n}: «${t}».`,
    completed: (t) => `Recordatorio completado: ${t}.`,
  },
  it: {
    log: (n) => `Annotato nel diario di ${n}.`,
    expense: (n, a, d) => `Spesa di ${a} registrata in ${n}: ${d}.`,
    reminder: (t, d) => `Promemoria creato: ${t}${d ? ` (${d})` : ''}.`,
    removed: (t) => `Promemoria eliminato: ${t}.`,
    undone: 'Azione annullata.',
    renamed: (a, b) => `Cantiere rinominato: «${a}» in «${b}».`,
    field: (n, f, v) => `Fatto: ${FIELD_WORD.it[f]} di ${n} ora è «${v}».`,
    expenseOut: (n, a, d) => `Spesa di ${a} rimossa da ${n}: ${d}.`,
    logOut: (n, t) => `Nota rimossa dal diario di ${n}: «${t}».`,
    completed: (t) => `Promemoria completato: ${t}.`,
  },
  en: {
    log: (n) => `Added to the logbook of ${n}.`,
    expense: (n, a, d) => `Expense of ${a} recorded in ${n}: ${d}.`,
    reminder: (t, d) => `Reminder created: ${t}${d ? ` (${d})` : ''}.`,
    removed: (t) => `Reminder removed: ${t}.`,
    undone: 'Action undone.',
    renamed: (a, b) => `Project renamed: “${a}” to “${b}”.`,
    field: (n, f, v) => `Done: the ${FIELD_WORD.en[f]} of ${n} is now “${v}”.`,
    expenseOut: (n, a, d) => `Expense of ${a} removed from ${n}: ${d}.`,
    logOut: (n, t) => `Note removed from the logbook of ${n}: “${t}”.`,
    completed: (t) => `Reminder completed: ${t}.`,
  },
};
const sayOf = (lang) => SAID[lang] || SAID.es;

function money(n, lang) {
  const [int, dec] = n.toFixed(2).split('.');
  const group = lang === 'en' ? ',' : '.';
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, group);
  return dec === '00' ? grouped : `${grouped}${lang === 'en' ? '.' : ','}${dec}`;
}

/** A deterministic id ([a-z0-9]{4,24}) from the clock the caller gave, never repeating one already in the list. */
function freshId(prefix, items, now) {
  const taken = new Set(items.map((x) => x?.id));
  const base = `${prefix}${Math.floor(now).toString(36)}`;
  let id = base;
  for (let n = 1; taken.has(id); n += 1) id = `${base}${n.toString(36)}`;
  return id;
}

const fail = (st, reason, extra = {}) => ({ ok: false, reason, projects: st.projects, reminders: st.reminders, undoToken: null, summary: '', ...extra });
const done = (projects, reminders, undoToken, summary) => ({ ok: true, projects, reminders, undoToken, summary });

/** The project an action points at: by id, or by name / active project. { project } | { reason, candidates? }. */
function projectFor(action, st, o) {
  if (action.projectId) {
    const project = projectsOf(st.projects).find((p) => p.id === action.projectId);
    return project ? { project } : { reason: 'not_found' };
  }
  const r = resolveTargetProject(st.projects, { targetName: action.targetName, activeProjectId: o.activeProjectId });
  if (r.status === 'ok') return { project: r.project };
  return r.status === 'ambiguous' ? { reason: 'ambiguous', candidates: r.candidates } : { reason: 'not_found' };
}

const touch = (project, now) => ({ ...project, updatedAt: now });
const replaceProject = (projects, id, next) => projects.map((p) => (p?.id === id ? next : p));

/** Adds one record at the top of a project's list (like the screens do) and builds the token that removes exactly that record. */
function addRecord({ st, project, listKey, idKey, record, now, summary }) {
  const list = arr(project[listKey]);
  if (list.length >= LEDGER_LIMITS[listKey]) return fail(st, 'limit');
  const next = { ...touch(project, now), [listKey]: [record, ...list] };
  const token = { v: TOKEN_V, kind: listKey === 'logbook' ? 'add_log' : 'add_expense', projectId: project.id, [idKey]: record.id, hadStamp: 'updatedAt' in project, prevUpdatedAt: project.updatedAt ?? null, appliedUpdatedAt: now };
  return done(replaceProject(st.projects, project.id, next), st.reminders, token, summary);
}

function applyLog(st, action, o, now) {
  const hit = projectFor(action, st, o);
  if (!hit.project) return fail(st, hit.reason, hit.candidates ? { candidates: hit.candidates } : {});
  const record = normalizeLogbook([{ id: freshId('l', arr(hit.project.logbook), now), at: now, text: action.text }])[0];
  if (!record) return fail(st, 'invalid_action');
  return addRecord({ st, project: hit.project, listKey: 'logbook', idKey: 'entryId', record, now, summary: sayOf(o.lang).log(nameOfProject(hit.project)) });
}

function applyExpense(st, action, o, now) {
  const hit = projectFor(action, st, o);
  if (!hit.project) return fail(st, hit.reason, hit.candidates ? { candidates: hit.candidates } : {});
  const raw = { id: freshId('e', arr(hit.project.expenses), now), at: now, date: dayOf(now), amount: action.amount, description: action.description, category: action.category, supplier: action.supplier };
  const record = normalizeExpenses(withProjectContext(hit.project, [raw]))[0];
  if (!record) return fail(st, 'invalid_action');
  const said = sayOf(o.lang).expense(nameOfProject(hit.project), money(record.amount, o.lang), record.description);
  return addRecord({ st, project: hit.project, listKey: 'expenses', idKey: 'expenseId', record, now, summary: said });
}

function applyAddReminder(st, action, o, now) {
  let projectId = null;
  if (action.projectId || action.targetName) {
    const hit = projectFor(action, st, {});
    if (!hit.project) return fail(st, hit.reason, hit.candidates ? { candidates: hit.candidates } : {});
    projectId = hit.project.id;
  }
  if (st.reminders.length >= REMINDER_LIMIT) return fail(st, 'limit');
  const reminder = { id: freshId('r', st.reminders, now), text: action.text, dueDate: action.dueDate || '', projectId, createdAt: now, done: false };
  const token = { v: TOKEN_V, kind: 'add_reminder', reminderId: reminder.id };
  return done(st.projects, [...st.reminders, reminder], token, sayOf(o.lang).reminder(reminder.text, reminder.dueDate));
}

function applyRemoveReminder(st, action, o) {
  const index = st.reminders.findIndex((r) => r?.id === action.reminderId);
  if (index < 0) return fail(st, 'not_found');
  const removed = st.reminders[index];
  const token = { v: TOKEN_V, kind: 'remove_reminder', reminder: JSON.parse(JSON.stringify(removed)), index };
  return done(st.projects, st.reminders.filter((_, i) => i !== index), token, sayOf(o.lang).removed(clean(removed.text, 200)));
}


// ---- 13B appliers: edit / remove ONE thing --------------------------------------------------------------------------------------------------------------
const unknown = (project) => !isObj(project?.draft?.project);
const FIELDS = {
  name: { read: (p) => p.draft.project.name, patch: (p, v) => ({ draft: { ...p.draft, project: { ...p.draft.project, name: v } } }), back: (p, v) => ({ ...p, draft: { ...p.draft, project: { ...p.draft.project, name: v } } }) },
  client: { read: (p) => p.draft.project.client, patch: (p, v) => ({ draft: { ...p.draft, project: { ...p.draft.project, client: v } } }), back: (p, v) => ({ ...p, draft: { ...p.draft, project: { ...p.draft.project, client: v } } }) },
  // 14A: the phone of the client is an optional key of draft.project (absent when empty); Deshacer takes it away again when there was none
  clientPhone: {
    read: (p) => (typeof p.draft.project.clientPhone === 'string' ? p.draft.project.clientPhone : ''),
    patch: (p, v) => ({ draft: { ...p.draft, project: { ...p.draft.project, clientPhone: v } } }),
    back: (p, v) => {
      const { clientPhone: _gone, ...rest } = p.draft.project;
      return { ...p, draft: { ...p.draft, project: v ? { ...rest, clientPhone: v } : rest } };
    },
  },
  // like ProjectSheet: typing a new place clears the coordinates (they belonged to the old one); Deshacer brings both back
  cityOrRegion: { read: (p) => (typeof p.cityOrRegion === 'string' ? p.cityOrRegion : ''), patch: (p, v) => ({ cityOrRegion: v, location: null }), back: (p, v) => ({ ...p, cityOrRegion: v }) },
};
const jsonCopy = (v) => JSON.parse(JSON.stringify(v));

/** The new stamp + the token that puts the value (and, for the city, the coordinates) back. */
function editField({ st, project, field, value, now, kind, summary }) {
  if (unknown(project)) return fail(st, 'invalid_action');
  const io = FIELDS[field];
  const prev = io.read(project);
  if (prev === value) return fail(st, 'no_change');
  const next = { ...touch(project, now), ...io.patch(project, value) };
  const token = { v: TOKEN_V, kind, projectId: project.id, field, prev, applied: value, hadLocation: 'location' in project, prevLocation: jsonCopy(project.location ?? null), hadStamp: 'updatedAt' in project, prevUpdatedAt: project.updatedAt ?? null, appliedUpdatedAt: now };
  return done(replaceProject(st.projects, project.id, next), st.reminders, token, summary(prev));
}

function applyRename(st, action, o, now) {
  const hit = projectFor(action, st, o);
  if (!hit.project) return fail(st, hit.reason, hit.candidates ? { candidates: hit.candidates } : {});
  const taken = projectsOf(st.projects).some((p) => p.id !== hit.project.id && fold(titleOf(p)) === fold(action.name));
  if (taken) return fail(st, 'duplicate');
  return editField({ st, project: hit.project, field: 'name', value: action.name, now, kind: 'rename_project', summary: (prev) => sayOf(o.lang).renamed(prev.trim() || '—', action.name) });
}

function applyField(st, action, o, now) {
  const hit = projectFor(action, st, o);
  if (!hit.project) return fail(st, hit.reason, hit.candidates ? { candidates: hit.candidates } : {});
  return editField({ st, project: hit.project, field: action.field, value: action.value, now, kind: 'update_project_field', summary: () => sayOf(o.lang).field(nameOfProject(hit.project), action.field, action.value) });
}

/** Undo of an edit: only while the value is still the one this action wrote (never over a newer edit of the user). */
function revertField(st, token) {
  const project = projectsOf(st.projects).find((p) => p.id === token.projectId);
  const io = Object.prototype.hasOwnProperty.call(FIELDS, token.field) ? FIELDS[token.field] : null;
  if (!project || !io || unknown(project) || typeof token.prev !== 'string') return fail(st, 'not_found');
  if (io.read(project) !== token.applied) return fail(st, 'changed');
  let next = io.back(project, token.prev);
  if (token.field === 'cityOrRegion') {
    if (token.hadLocation) next = { ...next, location: isObj(token.prevLocation) ? jsonCopy(token.prevLocation) : null };
    else delete next.location;
  }
  return done(replaceProject(st.projects, project.id, settleStamp(project, next, token)), st.reminders, null, '');
}

/** Removes ONE record chosen by the selector (never a guess) and builds the token that puts it back in the very same place. */
function applyRemoval(listKey) {
  const rule = listKey === 'expenses' ? REMOVAL.expense : REMOVAL.log;
  return (st, action, o, now) => {
    const hit = projectFor(action, st, o);
    if (!hit.project) return fail(st, hit.reason, hit.candidates ? { candidates: hit.candidates } : {});
    const project = hit.project;
    const sel = { id: action[rule.idKey], last: action.last === true, match: action.match, amount: action.amount };
    const pick = pickRecord(arr(project[listKey]), sel, rule.textOf);
    if (!pick.record) return fail(st, pick.reason);
    if (listKey === 'logbook' && pick.record.photo === true) return fail(st, 'has_photo');
    const list = arr(project[listKey]);
    const next = { ...touch(project, now), [listKey]: list.filter((_, i) => i !== pick.index) };
    const token = { v: TOKEN_V, kind: rule.type, projectId: project.id, record: jsonCopy(pick.record), index: pick.index, hadStamp: 'updatedAt' in project, prevUpdatedAt: project.updatedAt ?? null, appliedUpdatedAt: now };
    const n = nameOfProject(project);
    const said = listKey === 'expenses' ? sayOf(o.lang).expenseOut(n, money(Number(pick.record.amount), o.lang), clean(pick.record.description, 120)) : sayOf(o.lang).logOut(n, short(pick.record.text));
    return done(replaceProject(st.projects, project.id, next), st.reminders, token, said);
  };
}

/** Undo of a removal: the record goes back to its original position (clamped to the list that exists now), unless it is already there. */
function revertRemoval(listKey) {
  return (st, token) => {
    const project = projectsOf(st.projects).find((p) => p.id === token.projectId);
    const back = token.record;
    if (!project || !isObj(back) || typeof back.id !== 'string' || !ID_RE.test(back.id)) return fail(st, 'not_found');
    const list = arr(project[listKey]);
    if (list.some((e) => e?.id === back.id)) return fail(st, 'not_found');
    if (list.length >= LEDGER_LIMITS[listKey]) return fail(st, 'limit');
    const at = Math.min(Math.max(Number(token.index) || 0, 0), list.length);
    const next = { ...project, [listKey]: [...list.slice(0, at), jsonCopy(back), ...list.slice(at)] };
    return done(replaceProject(st.projects, project.id, settleStamp(project, next, token)), st.reminders, null, '');
  };
}

function applyComplete(st, action, o) {
  const index = st.reminders.findIndex((r) => isObj(r) && r.id === action.reminderId && r.done !== true);
  if (index < 0) return fail(st, 'not_found');
  const before = st.reminders[index];
  const token = { v: TOKEN_V, kind: 'complete_reminder', reminder: jsonCopy(before), index };
  return done(st.projects, st.reminders.map((r, i) => (i === index ? { ...r, done: true } : r)), token, sayOf(o.lang).completed(clean(before.text, 200)));
}

const short = (text) => {
  const t = clean(text, 400);
  return t.length > 60 ? `${t.slice(0, 59).trimEnd()}…` : t;
};

const APPLIERS = {
  add_log: applyLog,
  add_expense: applyExpense,
  add_reminder: applyAddReminder,
  remove_reminder: applyRemoveReminder,
  rename_project: applyRename,
  update_project_field: applyField,
  remove_expense: applyRemoval('expenses'),
  remove_log: applyRemoval('logbook'),
  complete_reminder: applyComplete,
};

/**
 * Applies a (validated again) action to { projects, reminders } WITHOUT touching them: returns { ok, projects, reminders, undoToken, summary }.
 * When it refuses ({ ok: false, reason }) the very same arrays come back. reason: invalid_action | invalid_now | not_found | ambiguous | limit | no_change | duplicate | has_photo.
 */
export function applyCopilotAction(state, action, options) {
  const o = isObj(options) ? options : {};
  const st = { projects: arr(state?.projects), reminders: arr(state?.reminders) };
  const valid = validateAction(action);
  if (!valid) return fail(st, 'invalid_action');
  if (!validNow(o.now)) return fail(st, 'invalid_now');
  return APPLIERS[valid.type](st, valid, o, o.now);
}

/** The project's stamp goes back to what it was, but only if nobody touched the project since the action. */
function settleStamp(project, next, token) {
  if (project.updatedAt !== token.appliedUpdatedAt) return next;
  if (token.hadStamp) return { ...next, updatedAt: token.prevUpdatedAt };
  const { updatedAt, ...rest } = next; // eslint-disable-line no-unused-vars
  return rest;
}

/** Undo of an added record: out goes exactly that record; the project's stamp goes back only if nobody touched it since. */
function revertRecord(listKey, idKey) {
  return (st, token) => {
    const project = projectsOf(st.projects).find((p) => p.id === token.projectId);
    const list = arr(project?.[listKey]);
    if (!list.some((e) => e?.id === token[idKey])) return fail(st, 'not_found');
    const next = { ...project, [listKey]: list.filter((e) => e?.id !== token[idKey]) };
    return done(replaceProject(st.projects, project.id, settleStamp(project, next, token)), st.reminders, null, '');
  };
}

const REVERTERS = {
  add_log: revertRecord('logbook', 'entryId'),
  add_expense: revertRecord('expenses', 'expenseId'),
  add_reminder: (st, token) => {
    if (!st.reminders.some((r) => r?.id === token.reminderId)) return fail(st, 'not_found');
    return done(st.projects, st.reminders.filter((r) => r?.id !== token.reminderId), null, '');
  },
  rename_project: revertField,
  update_project_field: revertField,
  remove_expense: revertRemoval('expenses'),
  remove_log: revertRemoval('logbook'),
  complete_reminder: (st, token) => {
    const back = token.reminder;
    const index = isObj(back) ? st.reminders.findIndex((r) => isObj(r) && r.id === back.id) : -1;
    if (index < 0) return fail(st, 'not_found');
    return done(st.projects, st.reminders.map((r, i) => (i === index ? jsonCopy(back) : r)), null, '');
  },
  remove_reminder: (st, token) => {
    const back = token.reminder;
    if (!isObj(back) || st.reminders.some((r) => r?.id === back.id)) return fail(st, 'not_found');
    const at = Math.min(Math.max(Number(token.index) || 0, 0), st.reminders.length);
    return done(st.projects, [...st.reminders.slice(0, at), back, ...st.reminders.slice(at)], null, '');
  },
};

/** Puts the state back the way it was before `applyCopilotAction` ({ ok, projects, reminders, undoToken: null, summary }). reason when it cannot: invalid_token | not_found | changed | limit. */
export function revertCopilotAction(state, undoToken, options) {
  const st = { projects: arr(state?.projects), reminders: arr(state?.reminders) };
  const known = isObj(undoToken) && undoToken.v === TOKEN_V && typeof undoToken.kind === 'string' && Object.prototype.hasOwnProperty.call(REVERTERS, undoToken.kind);
  if (!known) return fail(st, 'invalid_token');
  const out = REVERTERS[undoToken.kind](st, undoToken);
  return out.ok ? { ...out, summary: sayOf(isObj(options) ? options.lang : '').undone } : out;
}

// ---- 7. the one readable line of a proposal (what the confirmation card says) ---------------------------------------------------------------------------
const LINES = {
  es: {
    rename: (a, b) => `Renombrar «${a}» a «${b}»`,
    renameTo: (b) => `Renombrar la obra a «${b}»`,
    field: (f, n, v) => `Cambiar ${f} de ${n} a «${v}»`,
    fieldTo: (f, v) => `Cambiar ${f} a «${v}»`,
    expense: (n, a, d) => `Quitar el gasto de ${a}: ${d} (${n})`,
    expenseAny: 'Quitar un gasto',
    log: (n, t) => `Quitar la nota de ${n}: «${t}»`,
    logAny: 'Quitar una nota',
    complete: (t) => `Marcar como hecho: ${t}`,
    completeAny: 'Marcar un recordatorio como hecho',
  },
  it: {
    rename: (a, b) => `Rinomina «${a}» in «${b}»`,
    renameTo: (b) => `Rinomina il cantiere in «${b}»`,
    field: (f, n, v) => `Cambia ${f} di ${n} in «${v}»`,
    fieldTo: (f, v) => `Cambia ${f} in «${v}»`,
    expense: (n, a, d) => `Rimuovi la spesa di ${a}: ${d} (${n})`,
    expenseAny: 'Rimuovi una spesa',
    log: (n, t) => `Rimuovi la nota di ${n}: «${t}»`,
    logAny: 'Rimuovi una nota',
    complete: (t) => `Segna come fatto: ${t}`,
    completeAny: 'Segna un promemoria come fatto',
  },
  en: {
    rename: (a, b) => `Rename “${a}” to “${b}”`,
    renameTo: (b) => `Rename the project to “${b}”`,
    field: (f, n, v) => `Change the ${f} of ${n} to “${v}”`,
    fieldTo: (f, v) => `Change the ${f} to “${v}”`,
    expense: (n, a, d) => `Remove the expense of ${a}: ${d} (${n})`,
    expenseAny: 'Remove an expense',
    log: (n, t) => `Remove the note of ${n}: “${t}”`,
    logAny: 'Remove a note',
    complete: (t) => `Mark as done: ${t}`,
    completeAny: 'Mark a reminder as done',
  },
};

/**
 * One line that says what the action WILL do, naming the real record it resolved to (the expense, the note, the reminder), in the language asked (es / it / en).
 * Only for the 5 edit types: '' for any other action or an invalid one. An action that cannot be resolved still gets a safe, generic line. Never throws, never applies anything.
 */
export function describeAction(state, action, options) {
  try {
    const valid = validateAction(action);
    if (!valid || !EDIT_ACTION_TYPES.includes(valid.type)) return '';
    const o = isObj(options) ? options : {};
    const L = LINES[o.lang] || LINES.es;
    const word = FIELD_WORD[LINES[o.lang] ? o.lang : 'es'];
    const st = { projects: arr(state?.projects), reminders: arr(state?.reminders) };
    if (valid.type === 'complete_reminder') {
      const r = st.reminders.find((x) => isObj(x) && x.id === valid.reminderId && x.done !== true);
      return r ? L.complete(clean(r.text, 200)) : L.completeAny;
    }
    const hit = projectFor(valid, st, o);
    const name = hit.project ? nameOfProject(hit.project) : '';
    if (valid.type === 'rename_project') return name ? L.rename(name, valid.name) : L.renameTo(valid.name);
    if (valid.type === 'update_project_field') return name ? L.field(word[valid.field], name, valid.value) : L.fieldTo(word[valid.field], valid.value);
    if (!hit.project) return valid.type === 'remove_expense' ? L.expenseAny : L.logAny;
    const expense = valid.type === 'remove_expense';
    const rule = expense ? REMOVAL.expense : REMOVAL.log;
    const pick = pickRecord(arr(hit.project[rule.listKey]), { id: valid[rule.idKey], last: valid.last === true, match: valid.match, amount: valid.amount }, rule.textOf);
    if (!pick.record) return expense ? L.expenseAny : L.logAny;
    return expense ? L.expense(name, money(Number(pick.record.amount), o.lang), clean(pick.record.description, 120)) : L.log(name, short(pick.record.text));
  } catch {
    return '';
  }
}

// ---- 7. hands-free: the spoken proposal and the spoken yes / no ------------------------------------------------------------------------------
// Pure, so the chat only plays them. The voice never confirms blind: it says WHAT, HOW MUCH and WHERE, and a "yes" / "no" that comes mixed with digits decides nothing.
const YES_WORDS = new Set(['confirmo', 'confirma', 'confirmar', 'confermo', 'conferma', 'confirm', 'si', 'dale', 'ok', 'okay', 'yes', 'deacuerdo', 'vale', 'perfecto']);
const NO_WORDS = new Set(['no', 'cancela', 'cancelar', 'annulla', 'cancel']);
// natural ways to drop a card, said as a whole short phrase (accent-free, lower case)
const NO_PHRASES = new Set(['no gracias', 'mejor no', 'no mejor no', 'no mejor', 'mejor que no', 'dejalo', 'dejalo asi', 'olvidalo', 'lascia perdere', 'meglio di no', 'no grazie', 'never mind', 'forget it']);

/**
 * 'yes' | 'no' | null for what the user said while a card waits ("Sí.", "de acuerdo", "Cancelar!", "no gracias", "mejor no", "no, mejor no", "déjalo", "lascia perdere", "never mind").
 * A phrase with ANY digit ("12000 sí", "sí 5000", "no 5000") is null: an amount next to the answer may be a correction, never a blind yes or no. Mixed or longer phrases are null too.
 */
export function voiceVerdict(text) {
  const raw = typeof text === 'string' ? text : '';
  if (/\d/.test(raw)) return null;
  const words = raw
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/de acuerdo/g, 'deacuerdo')
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length || words.length > 3) return null;
  if (words.every((w) => YES_WORDS.has(w))) return 'yes';
  return words.every((w) => NO_WORDS.has(w)) || NO_PHRASES.has(words.join(' ')) ? 'no' : null;
}

const SPOKEN = {
  es: {
    head: (p) => (p ? `Propuesta en ${p}: ` : 'Propuesta: '),
    ask: '¿Confirmas?',
    expense: (a, d) => `registrar gasto de ${a} en ${d}`,
    log: (t) => `anotar en la bitácora: ${t}`,
    reminder: (t, due) => `crear recordatorio: ${t}${due ? ` (${due})` : ''}`,
    removeReminder: (t) => `quitar el recordatorio${t ? `: ${t}` : ''}`,
  },
  it: {
    head: (p) => (p ? `Proposta in ${p}: ` : 'Proposta: '),
    ask: 'Confermi?',
    expense: (a, d) => `registrare una spesa di ${a} per ${d}`,
    log: (t) => `annotare nel diario: ${t}`,
    reminder: (t, due) => `creare un promemoria: ${t}${due ? ` (${due})` : ''}`,
    removeReminder: (t) => `eliminare il promemoria${t ? `: ${t}` : ''}`,
  },
  en: {
    head: (p) => (p ? `Proposal in ${p}: ` : 'Proposal: '),
    ask: 'Confirm?',
    expense: (a, d) => `log an expense of ${a} for ${d}`,
    log: (t) => `add a logbook note: ${t}`,
    reminder: (t, due) => `create a reminder: ${t}${due ? ` (${due})` : ''}`,
    removeReminder: (t) => `remove the reminder${t ? `: ${t}` : ''}`,
  },
};
const lowerFirst = (s) => (s ? s[0].toLowerCase() + s.slice(1) : s);

/**
 * The ONE short sentence the voice reads for a proposal, in the language of the card: which action, which amount (if any) and which job, then the question.
 * "Propuesta en Quincho: registrar gasto de $12.000 en cemento. ¿Confirmas?". `preview` is the card's data ({ project, amount, summary, reminder }). '' when there is nothing to say.
 */
export function spokenProposal(proposal) {
  try {
    const { action, preview, lang } = isObj(proposal) ? proposal : {};
    const valid = isObj(action) ? validateAction(action) : null;
    if (!valid) return '';
    const L = SPOKEN[lang] || SPOKEN.es;
    const pv = isObj(preview) ? preview : {};
    const project = clean(pv.project, 60);
    let what = '';
    let head = project;
    if (EDIT_ACTION_TYPES.includes(valid.type)) {
      what = lowerFirst(clean(pv.summary, 200).replace(/[«»“”"]/g, ''));
      if (!what) what = [valid.name, valid.value].filter(Boolean).map(String).join(' ');
      if (project && what.toLowerCase().includes(project.toLowerCase())) head = ''; // the line already names the job
    } else if (valid.type === 'add_expense') what = L.expense(String(pv.amount ?? '').trim().slice(0, 40) || String(valid.amount), valid.description);
    else if (valid.type === 'add_log') what = L.log(valid.text);
    else if (valid.type === 'add_reminder') what = L.reminder(valid.text, valid.dueDate || '');
    else if (valid.type === 'remove_reminder') what = L.removeReminder(clean(pv.reminder, 80));
    return what ? `${L.head(head)}${what}. ${L.ask}` : '';
  } catch {
    return '';
  }
}
