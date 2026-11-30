// Safe actions of the Copilot: the PURE, offline engine behind "anota en la bitácora…", "agrega un gasto…", "recuérdame…".
// 0 UI, 0 network, 0 AI, no clock, no randomness: the caller passes `now`, and every record is built with the REAL constructors of the ledger
// (normalizeLogbook / normalizeExpenses / withProjectContext) so what is written here is exactly what the app would have written by hand.
//   resolveTargetProject  - which project does a spoken / written name mean? (never a guess: unique, ambiguous or not found)
//   extractProposedAction - the <CUBRAX_ACTION>{...}</CUBRAX_ACTION> block a model may add to its reply, validated against a white list
//   parseDirectVoiceAction - clear commands in es / it / en, parsed without AI; anything doubtful is null
//   applyCopilotAction / revertCopilotAction - immutable apply + exact undo through a small JSON token
import { EXPENSE_CATEGORIES, LEDGER_LIMITS, dayOf, normalizeExpenses, normalizeLogbook, withProjectContext } from './ledger.js';
import { parseDay } from './projects.js';
import { sanitizeText } from './sanitize.js';

/** The only things an action may do. Deleting a project (or anything else) is not on the list, by design. */
export const ACTION_TYPES = Object.freeze(['add_log', 'add_expense', 'add_reminder', 'remove_reminder']);
const REMINDER_LIMIT = 200;
const ID_RE = /^[a-z0-9]{4,24}$/;
const REMINDER_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

const arr = (v) => (Array.isArray(v) ? v : []);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const clean = (v, max) => sanitizeText(v, max).trim();
const validNow = (n) => Number.isFinite(n) && n > 0;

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
/** "25000", "25.000", "1.250,50", "1,250.50", "25.50" -> a number; anything else (or <= 0, or absurd) -> null. */
function parseAmount(v) {
  let n = null;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string') {
    const s = v.replace(/[\s$€£]/g, '');
    const grouped = s.match(/^(\d{1,3}(?:[.,]\d{3})+)(?:[.,](\d{1,2}))?$/);
    const plain = s.match(/^(\d+)(?:[.,](\d{1,2}))?$/);
    const m = grouped || plain;
    if (m) n = Number(`${m[1].replace(/[.,]/g, '')}${m[2] ? `.${m[2]}` : ''}`);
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
};

/** The action with only its known fields, or null (unknown type, missing text, amount <= 0…). */
function validateAction(raw) {
  if (!isObj(raw) || typeof raw.type !== 'string' || !ACTION_TYPES.includes(raw.type)) return null;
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
const AMOUNT_RE = re(`^\\s*(?:(?:de|di|of|por|for|con)\\s+)?[$€£]?\\s*(\\d[\\d.,]*)(?:\\s*(?:${CURRENCY}))?(?=\\s|$)\\s*(.*)$`);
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

function parseExpense(s, ctx) {
  const lead = s.match(EXPENSE_RE);
  const amountPart = lead ? lead[1].match(AMOUNT_RE) : null;
  const amount = amountPart ? parseAmount(amountPart[1]) : null;
  const rest = amountPart ? amountPart[2].replace(CONNECTOR_RE, '').trim() : '';
  if (amount === null || !rest) return null;
  const found = trailingProject(rest, ctx);
  if (found?.abort) return null;
  const project = found ? found.project : activeOf(ctx).project;
  const description = clean(found ? found.description : rest, 120);
  return project && description ? { type: 'add_expense', projectId: project.id, amount, description } : null;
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

/**
 * A clear command (es / it / en) -> an action, or null. Never guesses an amount, never deletes a project, and a project name that is
 * unknown or ambiguous makes the whole command null (the caller can then ask).
 */
export function parseDirectVoiceAction(text, options) {
  const o = isObj(options) ? options : {};
  const s = typeof text === 'string' ? text.normalize('NFC').trim() : '';
  if (!s || s.length > 600) return null;
  const ctx = { projects: arr(o.projects), active: o.activeProjectId, now: o.now, reminders: arr(o.reminders) };
  return parseRemoveReminder(s, ctx) || parseReminder(s, ctx) || parseExpense(s, ctx) || parseLog(s, ctx);
}

// ---- 6. apply + undo ------------------------------------------------------------------------------------------------------
const TOKEN_V = 1;

const SAID = {
  es: {
    log: (n) => `Anotado en la bitácora de ${n}.`,
    expense: (n, a, d) => `Gasto de ${a} registrado en ${n}: ${d}.`,
    reminder: (t, d) => `Recordatorio creado: ${t}${d ? ` (${d})` : ''}.`,
    removed: (t) => `Recordatorio eliminado: ${t}.`,
    undone: 'Acción deshecha.',
  },
  it: {
    log: (n) => `Annotato nel diario di ${n}.`,
    expense: (n, a, d) => `Spesa di ${a} registrata in ${n}: ${d}.`,
    reminder: (t, d) => `Promemoria creato: ${t}${d ? ` (${d})` : ''}.`,
    removed: (t) => `Promemoria eliminato: ${t}.`,
    undone: 'Azione annullata.',
  },
  en: {
    log: (n) => `Added to the logbook of ${n}.`,
    expense: (n, a, d) => `Expense of ${a} recorded in ${n}: ${d}.`,
    reminder: (t, d) => `Reminder created: ${t}${d ? ` (${d})` : ''}.`,
    removed: (t) => `Reminder removed: ${t}.`,
    undone: 'Action undone.',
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

const APPLIERS = { add_log: applyLog, add_expense: applyExpense, add_reminder: applyAddReminder, remove_reminder: applyRemoveReminder };

/**
 * Applies a (validated again) action to { projects, reminders } WITHOUT touching them: returns { ok, projects, reminders, undoToken, summary }.
 * When it refuses ({ ok: false, reason }) the very same arrays come back. reason: invalid_action | invalid_now | not_found | ambiguous | limit.
 */
export function applyCopilotAction(state, action, options) {
  const o = isObj(options) ? options : {};
  const st = { projects: arr(state?.projects), reminders: arr(state?.reminders) };
  const valid = validateAction(action);
  if (!valid) return fail(st, 'invalid_action');
  if (!validNow(o.now)) return fail(st, 'invalid_now');
  return APPLIERS[valid.type](st, valid, o, o.now);
}

/** Undo of an added record: out goes exactly that record; the project's stamp goes back only if nobody touched it since. */
function revertRecord(listKey, idKey) {
  return (st, token) => {
    const project = projectsOf(st.projects).find((p) => p.id === token.projectId);
    const list = arr(project?.[listKey]);
    if (!list.some((e) => e?.id === token[idKey])) return fail(st, 'not_found');
    const next = { ...project, [listKey]: list.filter((e) => e?.id !== token[idKey]) };
    if (project.updatedAt === token.appliedUpdatedAt) {
      if (token.hadStamp) next.updatedAt = token.prevUpdatedAt;
      else delete next.updatedAt;
    }
    return done(replaceProject(st.projects, project.id, next), st.reminders, null, '');
  };
}

const REVERTERS = {
  add_log: revertRecord('logbook', 'entryId'),
  add_expense: revertRecord('expenses', 'expenseId'),
  add_reminder: (st, token) => {
    if (!st.reminders.some((r) => r?.id === token.reminderId)) return fail(st, 'not_found');
    return done(st.projects, st.reminders.filter((r) => r?.id !== token.reminderId), null, '');
  },
  remove_reminder: (st, token) => {
    const back = token.reminder;
    if (!isObj(back) || st.reminders.some((r) => r?.id === back.id)) return fail(st, 'not_found');
    const at = Math.min(Math.max(Number(token.index) || 0, 0), st.reminders.length);
    return done(st.projects, [...st.reminders.slice(0, at), back, ...st.reminders.slice(at)], null, '');
  },
};

/** Puts the state back the way it was before `applyCopilotAction` ({ ok, projects, reminders, undoToken: null, summary }). */
export function revertCopilotAction(state, undoToken, options) {
  const st = { projects: arr(state?.projects), reminders: arr(state?.reminders) };
  const known = isObj(undoToken) && undoToken.v === TOKEN_V && typeof undoToken.kind === 'string' && Object.prototype.hasOwnProperty.call(REVERTERS, undoToken.kind);
  if (!known) return fail(st, 'invalid_token');
  const out = REVERTERS[undoToken.kind](st, undoToken);
  return out.ok ? { ...out, summary: sayOf(isObj(options) ? options.lang : '').undone } : out;
}
