// @vitest-environment happy-dom
// Lote 13B: the Copilot can also EDIT and REMOVE one thing at a time (rename a job, change its client / city, remove ONE expense or ONE logbook note, complete a reminder).
// Same contract as the actions of 11A/11B: the agent only PROPOSES, nothing changes until Confirmar, the engine is pure and immutable, and Deshacer restores the exact previous state
// (a removed expense / note comes back in its ORIGINAL position). A whole project is never deleted, a list is never emptied, anything ambiguous is refused without touching data.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import AgentChat from '../src/components/AgentChat.jsx';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { ACTION_TYPES, EDIT_ACTION_TYPES, applyCopilotAction, describeAction, extractProposedAction, parseDirectVoiceAction, revertCopilotAction } from '../src/lib/copilotActions.js';
import { CONSTRUCTION_GUARDRAIL, createGeminiCopilot, normalizeReply } from '../src/lib/copilot.js';
import { expensesTotal, normalizeExpenses, normalizeLogbook } from '../src/lib/ledger.js';
import { newProject, normalizeProject } from '../src/lib/projects.js';
import { geminiFetch, geminiReply, seedKey } from './helpers/gemini.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const NOW = new Date(2026, 10, 11, 12, 0, 0).getTime();
const read = (rel) => readFileSync(resolve(process.cwd(), rel), 'utf8');
const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    Object.values(o).forEach(deepFreeze);
  }
  return o;
};
const clone = (o) => JSON.parse(JSON.stringify(o));
const exp = (id, at, description, amount, extra = {}) => ({ id, at, supplier: '', description, amount, category: 'material', ...extra });
const note = (id, at, text, extra = {}) => ({ id, at, text, ...extra });

// the real schema: newProject + the real constructors of the ledger. Newest first, like the screens add them.
const EXPENSES = normalizeExpenses([
  exp('e5aa', NOW - 1000, 'Fierro 12 mm', 90000),
  exp('e4aa', NOW - 2000, 'Arena', 15000),
  exp('e3aa', NOW - 3000, 'Cemento', 25000),
  exp('e2aa', NOW - 4000, 'Cemento', 40000),
  exp('e1aa', NOW - 5000, 'Pintura látex', 30000),
]);
const LOGS = normalizeLogbook([
  note('l4aa', NOW - 1000, 'Llegó el cemento'),
  note('l3aa', NOW - 2000, 'Lluvia por la tarde'),
  note('l2aa', NOW - 3000, 'Visita del inspector'),
  note('l1aa', NOW - 4000, 'Foto de la fundación', { photo: true }),
]);
const LOCATION = { lat: -33.45, lng: -70.66, label: 'Santiago' };
const mk = (name, extra = {}) => ({ ...newProject({ regionCode: 'CL', name, client: 'Cliente', cityOrRegion: 'Santiago', location: LOCATION, now: NOW }), ...extra });
const base = mk('Casa Silva');
const silva = { ...base, expenses: EXPENSES.map((e) => ({ ...e, projectId: base.id })), logbook: LOGS, updatedAt: 777 };
const bodega = mk('Bodega Central');
const nunoa = mk('Edificio Ñuñoa');
const tBase = mk('Torre Alta');
const torre = { ...tBase, expenses: normalizeExpenses([exp('t1aa', NOW - 10, 'Tubos', 5000)]).map((e) => ({ ...e, projectId: tBase.id })), logbook: normalizeLogbook([note('tl1a', NOW - 10, 'Solo una nota')]) };
const PROJECTS = [silva, bodega, nunoa, torre];
const REMINDERS = [
  { id: 'r1', text: 'Comprar clavos', dueDate: '', projectId: null, createdAt: 1, done: false },
  { id: 'r2', text: 'Llamar al maestro', dueDate: '2026-11-20', projectId: silva.id, createdAt: 2, done: false },
  { id: 'r5', text: 'Pagar al maestro', dueDate: '', projectId: silva.id, createdAt: 3, done: false },
  { id: 'r3', text: 'Chiamare elettricista', dueDate: '', projectId: null, createdAt: 4, done: false },
  { id: 'r4', text: 'Call the electrician', dueDate: '', projectId: null, createdAt: 5, done: false },
  { id: 'r6', text: 'Revisar techo', dueDate: '', projectId: null, createdAt: 6, done: true },
];
const STATE = { projects: PROJECTS, reminders: REMINDERS };
const block = (o) => `<CUBRAX_ACTION>${typeof o === 'string' ? o : JSON.stringify(o)}</CUBRAX_ACTION>`;
const apply = (action, state = STATE, o = {}) => applyCopilotAction(state, action, { now: NOW + 5000, activeProjectId: silva.id, lang: 'es', ...o });
const byId = (state, id) => state.projects.find((p) => p.id === id);
const parse = (text, extra = {}) => parseDirectVoiceAction(text, { projects: PROJECTS, activeProjectId: silva.id, reminders: REMINDERS, now: NOW, ...extra });
/** apply -> JSON round-trip of the token -> revert: the state must be EXACTLY the one we started with. */
const roundTrip = (action, state = STATE) => {
  const frozen = deepFreeze(clone(state));
  const out = apply(action, frozen);
  expect(out.ok, JSON.stringify(out)).toBe(true);
  const back = revertCopilotAction(clone({ projects: out.projects, reminders: out.reminders }), JSON.parse(JSON.stringify(out.undoToken)), { lang: 'es' });
  expect(back.ok, JSON.stringify(back)).toBe(true);
  expect({ projects: back.projects, reminders: back.reminders }).toStrictEqual(clone(state));
  return out;
};
const refused = (action, reason, state = STATE) => {
  const frozen = deepFreeze(clone(state));
  const out = apply(action, frozen);
  expect(out.ok, JSON.stringify(action)).toBe(false);
  expect(out.reason).toBe(reason);
  expect(out.projects).toBe(frozen.projects); // the very same arrays: nothing was touched
  expect(out.reminders).toBe(frozen.reminders);
  expect(out.undoToken).toBeNull();
  return out;
};

// ---- 1. the white list ---------------------------------------------------------------------------------------------------------------------------
describe('the white list: 5 new types, nothing destructive beyond ONE record', () => {
  it('the 4 original types stay as they were; the 5 new ones are listed apart', () => {
    expect(ACTION_TYPES).toEqual(['add_log', 'add_expense', 'add_reminder', 'remove_reminder']);
    expect(EDIT_ACTION_TYPES).toEqual(['rename_project', 'update_project_field', 'remove_expense', 'remove_log', 'complete_reminder']);
    for (const bad of ['delete_project', 'remove_project', 'clear_expenses', 'remove_all_expenses', 'clear_logbook', 'delete_all']) {
      expect(EDIT_ACTION_TYPES).not.toContain(bad);
      expect(extractProposedAction(block({ type: bad, projectId: silva.id })).action, bad).toBeNull();
    }
  });

  it('valid blocks keep ONLY their known fields', () => {
    const ok = (o) => extractProposedAction(block(o)).action;
    expect(ok({ type: 'rename_project', targetName: 'Casa Silva', name: '  Casa Norte ', secret: 1 })).toEqual({ type: 'rename_project', targetName: 'Casa Silva', name: 'Casa Norte' });
    expect(ok({ type: 'update_project_field', projectId: silva.id, field: 'client', value: 'Pedro Gómez' })).toEqual({ type: 'update_project_field', projectId: silva.id, field: 'client', value: 'Pedro Gómez' });
    expect(ok({ type: 'update_project_field', field: 'cityOrRegion', value: 'Valdivia' })).toEqual({ type: 'update_project_field', field: 'cityOrRegion', value: 'Valdivia' });
    expect(ok({ type: 'remove_expense', targetName: 'Casa Silva', expenseId: 'e3aa' })).toEqual({ type: 'remove_expense', targetName: 'Casa Silva', expenseId: 'e3aa' });
    expect(ok({ type: 'remove_expense', last: true })).toEqual({ type: 'remove_expense', last: true });
    expect(ok({ type: 'remove_expense', match: 'arena', amount: '15.000' })).toEqual({ type: 'remove_expense', match: 'arena', amount: 15000 });
    expect(ok({ type: 'remove_log', last: true, targetName: 'Casa Silva' })).toEqual({ type: 'remove_log', targetName: 'Casa Silva', last: true });
    expect(ok({ type: 'remove_log', match: 'lluvia' })).toEqual({ type: 'remove_log', match: 'lluvia' });
    expect(ok({ type: 'remove_log', entryId: 'l3aa' })).toEqual({ type: 'remove_log', entryId: 'l3aa' });
    expect(ok({ type: 'complete_reminder', reminderId: 'r2' })).toEqual({ type: 'complete_reminder', reminderId: 'r2' });
  });

  it('invalid payloads are ignored: bad fields, empty names, no selector, "all", bad ids, prototype tricks', () => {
    const bad = [
      { type: 'rename_project', name: '   ' },
      { type: 'rename_project' },
      { type: 'rename_project', name: '<>' },
      { type: 'update_project_field', field: 'budget', value: 5000000 },
      { type: 'update_project_field', field: 'id', value: 'abc123' },
      { type: 'update_project_field', field: 'draft', value: 'x' },
      { type: 'update_project_field', field: 'location', value: 'x' },
      { type: 'update_project_field', field: '__proto__', value: 'x' },
      { type: 'update_project_field', field: 'constructor', value: 'x' },
      { type: 'update_project_field', field: 'client', value: '  ' },
      { type: 'update_project_field', field: 'client' },
      { type: 'update_project_field', value: 'sin campo' },
      { type: 'remove_expense' },
      { type: 'remove_expense', all: true },
      { type: 'remove_expense', last: false },
      { type: 'remove_expense', expenseId: '../x' },
      { type: 'remove_expense', expenseId: 5 },
      { type: 'remove_expense', match: '   ' },
      { type: 'remove_log' },
      { type: 'remove_log', all: true },
      { type: 'remove_log', entryId: 'x' },
      { type: 'complete_reminder' },
      { type: 'complete_reminder', reminderId: '' },
      { type: 'complete_reminder', reminderId: 'a b' },
    ];
    for (const o of bad) expect(extractProposedAction(`Hola ${block(o)} fin`).action, JSON.stringify(o)).toBeNull();
    expect(extractProposedAction(`Hola ${block({ type: 'delete_project', projectId: silva.id })} fin`).cleanText).toBe('Hola fin');
  });

  it('the engine re-validates: an invalid action never reaches a project', () => {
    refused({ type: 'delete_project', projectId: silva.id }, 'invalid_action');
    refused({ type: 'update_project_field', projectId: silva.id, field: 'budget', value: 100 }, 'invalid_action');
    refused({ type: 'remove_expense', projectId: silva.id }, 'invalid_action');
    refused({ type: 'rename_project', projectId: silva.id, name: '' }, 'invalid_action');
    expect(apply({ type: 'rename_project', projectId: silva.id, name: 'X' }, STATE, { now: 0 })).toMatchObject({ ok: false, reason: 'invalid_now' });
  });
});

// ---- 2. rename_project -------------------------------------------------------------------------------------------------------------------------
describe('rename_project', () => {
  it('renames the named job (or the open one) on the real draft, immutably; Deshacer restores everything', () => {
    const frozen = deepFreeze(clone(STATE));
    const out = apply({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' }, frozen);
    expect(out.ok).toBe(true);
    expect(byId(out, silva.id).draft.project.name).toBe('Casa Norte');
    expect(byId(out, silva.id).draft.project.client).toBe('Cliente');
    expect(byId(out, silva.id).updatedAt).toBe(NOW + 5000);
    expect(byId(out, bodega.id)).toBe(byId(frozen, bodega.id)); // the other jobs are the very same objects
    expect(out.projects).toHaveLength(4);
    expect(out.summary).toMatch(/Casa Silva.*Casa Norte/);
    expect(normalizeProject(byId(out, silva.id)).draft.project.name).toBe('Casa Norte'); // it survives the real normalizer
    expect(apply({ type: 'rename_project', targetName: 'bodega', name: 'Bodega Sur' }, frozen)).toMatchObject({ ok: true });
    expect(byId(apply({ type: 'rename_project', name: 'Casa Norte' }, frozen), silva.id).draft.project.name).toBe('Casa Norte'); // the open job
    roundTrip({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' });
    roundTrip({ type: 'rename_project', targetName: 'bodega central', name: 'Bodega Sur' });
  });

  it('refuses a name that is only the same, or already used by another job; unknown / ambiguous / unnamed targets', () => {
    refused({ type: 'rename_project', projectId: silva.id, name: 'Casa Silva' }, 'no_change');
    refused({ type: 'rename_project', projectId: silva.id, name: 'bodega  central' }, 'duplicate');
    refused({ type: 'rename_project', projectId: 'zzzz99', name: 'X' }, 'not_found');
    refused({ type: 'rename_project', targetName: 'Inexistente', name: 'X' }, 'not_found');
    expect(apply({ type: 'rename_project', name: 'X' }, STATE, { activeProjectId: null })).toMatchObject({ ok: false, reason: 'not_found' }); // no name and no open job
    expect(apply({ type: 'rename_project', name: 'casa silva' }).ok).toBe(true); // only the case changes: that is a real change
  });

  it('the name is cleaned like the form does (max 60, no markup)', () => {
    const out = apply({ type: 'rename_project', projectId: silva.id, name: `<b>Casa</b> ${'x'.repeat(100)}` });
    const name = byId(out, silva.id).draft.project.name;
    expect(name.length).toBeLessThanOrEqual(60);
    expect(name).not.toMatch(/[<>]/);
  });

  it('Deshacer refuses (and changes nothing) when the name was edited again after the action', () => {
    const out = apply({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' });
    const edited = { projects: out.projects.map((p) => (p.id === silva.id ? { ...p, draft: { ...p.draft, project: { ...p.draft.project, name: 'Otro' } } } : p)), reminders: out.reminders };
    const back = revertCopilotAction(edited, out.undoToken, { lang: 'es' });
    expect(back).toMatchObject({ ok: false, reason: 'changed' });
    expect(back.projects).toBe(edited.projects);
  });
});

// ---- 3. update_project_field -----------------------------------------------------------------------------------------------------------------
describe('update_project_field: only fields that really exist and survive normalizeProject', () => {
  it('client lives in draft.project.client; the rest of the project is untouched; undo is exact', () => {
    const out = roundTrip({ type: 'update_project_field', projectId: silva.id, field: 'client', value: 'Pedro Gómez' });
    expect(byId(out, silva.id).draft.project.client).toBe('Pedro Gómez');
    expect(byId(out, silva.id).draft.project.name).toBe('Casa Silva');
    expect(byId(out, silva.id).cityOrRegion).toBe('Santiago');
    expect(byId(out, silva.id).location).toEqual(LOCATION);
    expect(normalizeProject(byId(out, silva.id)).draft.project.client).toBe('Pedro Gómez');
    expect(out.summary).toMatch(/Pedro Gómez/);
  });

  it('changing cityOrRegion clears `location` (like ProjectSheet) so no old coordinates linger; Deshacer brings the old place AND coordinates back', () => {
    const frozen = deepFreeze(clone(STATE));
    const out = apply({ type: 'update_project_field', projectId: silva.id, field: 'cityOrRegion', value: 'Valdivia' }, frozen);
    expect(out.ok).toBe(true);
    expect(byId(out, silva.id).cityOrRegion).toBe('Valdivia');
    expect(byId(out, silva.id).location).toBeNull();
    expect(normalizeProject(byId(out, silva.id)).cityOrRegion).toBe('Valdivia');
    expect(byId(frozen, silva.id).location).toEqual(LOCATION); // the input was not mutated
    const back = revertCopilotAction({ projects: out.projects, reminders: out.reminders }, out.undoToken, {});
    expect(byId(back, silva.id).cityOrRegion).toBe('Santiago');
    expect(byId(back, silva.id).location).toEqual(LOCATION);
    roundTrip({ type: 'update_project_field', targetName: 'casa silva', field: 'cityOrRegion', value: 'Valdivia' });
  });

  it('a project without location stays consistent too (null in, null out)', () => {
    const plain = { ...mk('Sin lugar'), location: null, cityOrRegion: '' };
    const state = { projects: [plain], reminders: [] };
    roundTrip({ type: 'update_project_field', projectId: plain.id, field: 'cityOrRegion', value: 'Temuco' }, state);
  });

  it('no budget field exists in the schema: it is refused, never invented', () => {
    for (const field of ['budget', 'presupuesto', 'total', 'startDate', 'id', 'closedAt', 'name']) {
      refused({ type: 'update_project_field', projectId: silva.id, field, value: '5000000' }, 'invalid_action');
    }
    expect(JSON.stringify(PROJECTS)).not.toMatch(/"budget"\s*:/);
  });

  it('refuses unchanged values, unknown targets, and cleans the value like the form', () => {
    refused({ type: 'update_project_field', projectId: silva.id, field: 'client', value: 'Cliente' }, 'no_change');
    refused({ type: 'update_project_field', projectId: silva.id, field: 'cityOrRegion', value: 'Santiago' }, 'no_change');
    refused({ type: 'update_project_field', projectId: 'zzzz99', field: 'client', value: 'X' }, 'not_found');
    const out = apply({ type: 'update_project_field', projectId: silva.id, field: 'client', value: `<i>Pedro</i> ${'y'.repeat(100)}` });
    expect(byId(out, silva.id).draft.project.client.length).toBeLessThanOrEqual(60);
    expect(byId(out, silva.id).draft.project.client).not.toMatch(/[<>]/);
  });
});

// ---- 4. remove_expense --------------------------------------------------------------------------------------------------------------------------
describe('remove_expense: exactly ONE expense, never a guess', () => {
  const ids = (state, p = silva) => byId(state, p.id).expenses.map((e) => e.id);
  it('by id, by a unique concept, by a unique amount, or the last one registered', () => {
    expect(ids(apply({ type: 'remove_expense', projectId: silva.id, expenseId: 'e3aa' }))).toEqual(['e5aa', 'e4aa', 'e2aa', 'e1aa']);
    expect(ids(apply({ type: 'remove_expense', match: 'arena' }))).toEqual(['e5aa', 'e3aa', 'e2aa', 'e1aa']);
    expect(ids(apply({ type: 'remove_expense', match: 'cemento', amount: 40000 }))).toEqual(['e5aa', 'e4aa', 'e3aa', 'e1aa']);
    expect(ids(apply({ type: 'remove_expense', amount: 90000 }))).toEqual(['e4aa', 'e3aa', 'e2aa', 'e1aa']);
    expect(ids(apply({ type: 'remove_expense', last: true }))).toEqual(['e4aa', 'e3aa', 'e2aa', 'e1aa']);
    expect(ids(apply({ type: 'remove_expense', last: true, match: 'cemento' }))).toEqual(['e5aa', 'e4aa', 'e2aa', 'e1aa']); // the newest cement
    expect(ids(apply({ type: 'remove_expense', targetName: 'torre alta', last: true }), torre)).toEqual([]);
  });

  it('"last" is the newest by date even when the list is not ordered', () => {
    const shuffled = { projects: [{ ...silva, expenses: [EXPENSES[2], EXPENSES[0], EXPENSES[4]].map((e) => ({ ...e, projectId: silva.id })) }], reminders: [] };
    const out = apply({ type: 'remove_expense', last: true }, shuffled);
    expect(out.projects[0].expenses.map((e) => e.id)).toEqual(['e3aa', 'e1aa']); // e5aa (the newest) went
  });

  it('removes one record: the total drops by exactly its amount, the other jobs are untouched, the stamp moves', () => {
    const before = expensesTotal(silva.expenses);
    const out = apply({ type: 'remove_expense', expenseId: 'e4aa' });
    expect(expensesTotal(byId(out, silva.id).expenses)).toBe(before - 15000);
    expect(byId(out, silva.id).expenses).toHaveLength(silva.expenses.length - 1);
    expect(byId(out, silva.id).updatedAt).toBe(NOW + 5000);
    expect(byId(out, bodega.id)).toBe(bodega);
    expect(out.summary).toMatch(/Arena/);
  });

  it('ambiguous (2+ matches), unknown, or empty: refused without deleting anything', () => {
    refused({ type: 'remove_expense', match: 'cemento' }, 'ambiguous');
    refused({ type: 'remove_expense', match: 'cemento', amount: 1 }, 'not_found');
    refused({ type: 'remove_expense', match: 'inexistente' }, 'not_found');
    refused({ type: 'remove_expense', expenseId: 'zzzz99' }, 'not_found');
    refused({ type: 'remove_expense', amount: 12345 }, 'not_found');
    refused({ type: 'remove_expense', targetName: 'bodega central', last: true }, 'not_found'); // nothing to remove there
    refused({ type: 'remove_expense', targetName: 'Inexistente', last: true }, 'not_found');
    const tie = { projects: [{ ...silva, expenses: [exp('ta11', NOW, 'A', 10), exp('tb11', NOW, 'B', 20)] }], reminders: [] };
    refused({ type: 'remove_expense', last: true }, 'ambiguous', tie); // two "last" at the very same instant
  });

  it('Deshacer puts the expense back in its ORIGINAL position (first, middle, last) and restores the project stamp', () => {
    for (const id of ['e5aa', 'e3aa', 'e1aa']) {
      const out = roundTrip({ type: 'remove_expense', expenseId: id });
      expect(byId(out, silva.id).expenses.some((e) => e.id === id)).toBe(false);
    }
    const out = apply({ type: 'remove_expense', expenseId: 'e3aa' });
    const back = revertCopilotAction({ projects: out.projects, reminders: out.reminders }, out.undoToken, {});
    expect(ids(back)).toEqual(['e5aa', 'e4aa', 'e3aa', 'e2aa', 'e1aa']);
    expect(byId(back, silva.id).updatedAt).toBe(777);
    expect(byId(back, silva.id).expenses[2]).toStrictEqual(silva.expenses[2]);
  });

  it('undo is safe: the list changed meanwhile (position clamped), the expense already back, the limit', () => {
    const out = apply({ type: 'remove_expense', expenseId: 'e1aa' }); // the last of 5
    const shorter = { projects: out.projects.map((p) => (p.id === silva.id ? { ...p, expenses: p.expenses.slice(0, 1) } : p)), reminders: out.reminders };
    expect(ids(revertCopilotAction(shorter, out.undoToken, {}))).toEqual(['e5aa', 'e1aa']);
    const twice = revertCopilotAction({ projects: out.projects, reminders: out.reminders }, out.undoToken, {});
    expect(revertCopilotAction({ projects: twice.projects, reminders: twice.reminders }, out.undoToken, {})).toMatchObject({ ok: false });
    expect(revertCopilotAction(STATE, { v: 1, kind: 'remove_expense', projectId: 'nope99', record: { id: 'x' }, index: 0 }, {})).toMatchObject({ ok: false });
  });

  it('the stamp is kept when somebody touched the project after the action', () => {
    const out = apply({ type: 'remove_expense', expenseId: 'e2aa' });
    const touched = { projects: out.projects.map((p) => (p.id === silva.id ? { ...p, updatedAt: NOW + 99999 } : p)), reminders: out.reminders };
    const back = revertCopilotAction(touched, out.undoToken, {});
    expect(byId(back, silva.id).updatedAt).toBe(NOW + 99999);
    expect(ids(back)).toEqual(['e5aa', 'e4aa', 'e3aa', 'e2aa', 'e1aa']);
  });
});

// ---- 5. remove_log -----------------------------------------------------------------------------------------------------------------------------------
describe('remove_log: exactly ONE note of the logbook', () => {
  const ids = (state, p = silva) => byId(state, p.id).logbook.map((e) => e.id);
  it('by id, by a unique text, or the last note', () => {
    expect(ids(apply({ type: 'remove_log', entryId: 'l3aa' }))).toEqual(['l4aa', 'l2aa', 'l1aa']);
    expect(ids(apply({ type: 'remove_log', match: 'inspector' }))).toEqual(['l4aa', 'l3aa', 'l1aa']);
    expect(ids(apply({ type: 'remove_log', last: true }))).toEqual(['l3aa', 'l2aa', 'l1aa']);
    expect(ids(apply({ type: 'remove_log', targetName: 'torre alta', last: true }), torre)).toEqual([]);
    expect(apply({ type: 'remove_log', last: true }).summary).toMatch(/Llegó el cemento/);
  });

  it('ambiguous / unknown / empty / unknown job: refused; a note with a photo is refused (its picture would be orphaned)', () => {
    const twin = { projects: [{ ...silva, logbook: normalizeLogbook([note('la11', NOW - 1, 'Revisar cemento'), note('lb11', NOW - 2, 'Cemento listo')]) }], reminders: [] };
    refused({ type: 'remove_log', match: 'cemento' }, 'ambiguous', twin);
    refused({ type: 'remove_log', match: 'inexistente' }, 'not_found');
    refused({ type: 'remove_log', entryId: 'zzzz99' }, 'not_found');
    refused({ type: 'remove_log', targetName: 'bodega central', last: true }, 'not_found');
    refused({ type: 'remove_log', targetName: 'Inexistente', last: true }, 'not_found');
    refused({ type: 'remove_log', match: 'fundación' }, 'has_photo');
    refused({ type: 'remove_log', entryId: 'l1aa' }, 'has_photo');
  });

  it('Deshacer reinserts the note in its ORIGINAL position, exactly', () => {
    for (const id of ['l4aa', 'l3aa', 'l2aa']) roundTrip({ type: 'remove_log', entryId: id });
    const out = apply({ type: 'remove_log', entryId: 'l3aa' });
    const back = revertCopilotAction({ projects: out.projects, reminders: out.reminders }, out.undoToken, {});
    expect(ids(back)).toEqual(['l4aa', 'l3aa', 'l2aa', 'l1aa']);
    expect(byId(back, silva.id).logbook[1]).toStrictEqual(silva.logbook[1]);
  });
});

// ---- 6. complete_reminder ----------------------------------------------------------------------------------------------------------------------
describe('complete_reminder', () => {
  it('marks ONE open reminder as done (it stays in the list); Deshacer reopens it exactly', () => {
    const frozen = deepFreeze(clone(STATE));
    const out = apply({ type: 'complete_reminder', reminderId: 'r2' }, frozen);
    expect(out.ok).toBe(true);
    expect(out.reminders.find((r) => r.id === 'r2')).toEqual({ ...REMINDERS[1], done: true });
    expect(out.reminders).toHaveLength(REMINDERS.length);
    expect(out.reminders.filter((r) => r.done).map((r) => r.id)).toEqual(['r2', 'r6']);
    expect(out.projects).toBe(frozen.projects);
    expect(out.summary).toMatch(/Llamar al maestro/);
    roundTrip({ type: 'complete_reminder', reminderId: 'r2' });
    roundTrip({ type: 'complete_reminder', reminderId: 'r1' });
  });

  it('unknown or already-done reminders are refused', () => {
    refused({ type: 'complete_reminder', reminderId: 'zz99' }, 'not_found');
    refused({ type: 'complete_reminder', reminderId: 'r6' }, 'not_found');
  });

  it('Deshacer refuses when the reminder is gone, and does not touch other reminders edited meanwhile', () => {
    const out = apply({ type: 'complete_reminder', reminderId: 'r2' });
    expect(revertCopilotAction({ projects: out.projects, reminders: out.reminders.filter((r) => r.id !== 'r2') }, out.undoToken, {})).toMatchObject({ ok: false, reason: 'not_found' });
    const edited = out.reminders.map((r) => (r.id === 'r1' ? { ...r, text: 'Comprar tornillos' } : r));
    const back = revertCopilotAction({ projects: out.projects, reminders: edited }, out.undoToken, {});
    expect(back.reminders.find((r) => r.id === 'r1').text).toBe('Comprar tornillos');
    expect(back.reminders.find((r) => r.id === 'r2').done).toBe(false);
  });
});

// ---- 7. never destructive beyond one record ------------------------------------------------------------------------------------------------
describe('nothing can delete a whole project or empty a list', () => {
  it('every remove action takes out exactly one record; the project list keeps its size', () => {
    for (const action of [{ type: 'remove_expense', last: true }, { type: 'remove_log', last: true }]) {
      const out = apply(action);
      expect(out.projects).toHaveLength(PROJECTS.length);
      const before = silva.expenses.length + silva.logbook.length;
      expect(byId(out, silva.id).expenses.length + byId(out, silva.id).logbook.length).toBe(before - 1);
    }
    const src = read('src/lib/copilotActions.js');
    expect(src).not.toMatch(/delete_project|remove_project|clear_(?:expenses|logbook)/);
  });
});

// ---- 8. the direct voice parser (es / it / en), offline --------------------------------------------------------------------------------------
describe('parseDirectVoiceAction: rename, field, remove expense / note, complete reminder', () => {
  it('rename (es / it / en), named or "this project"', () => {
    expect(parse('cambia el nombre de Casa Silva a Casa Norte')).toEqual({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' });
    expect(parse('renombra este proyecto a Obra Centro')).toEqual({ type: 'rename_project', projectId: silva.id, name: 'Obra Centro' });
    expect(parse('renombra la obra Bodega Central a Bodega Sur')).toEqual({ type: 'rename_project', projectId: bodega.id, name: 'Bodega Sur' });
    expect(parse('rinomina Casa Silva in Casa Norte')).toEqual({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' });
    expect(parse('rinomina questo cantiere in Obra Centro')).toEqual({ type: 'rename_project', projectId: silva.id, name: 'Obra Centro' });
    expect(parse('cambia il nome di Casa Silva in Casa Norte')).toEqual({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' });
    expect(parse('rename Casa Silva to Casa Norte')).toEqual({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' });
    expect(parse('rename this project to Central Works')).toEqual({ type: 'rename_project', projectId: silva.id, name: 'Central Works' });
    expect(parse('change the name of Casa Silva to Casa Norte')).toEqual({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' });
    expect(parse('Por favor, cambia el nombre de esta obra a Casa Norte')).toEqual({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' });
  });

  it('rename: unknown / ambiguous job, no new name, no open job -> null', () => {
    expect(parse('cambia el nombre de Casa Inexistente a Casa Norte')).toBeNull();
    expect(parse('cambia el nombre de Casa a Casa Norte', { projects: [silva, mk('Casa Verde')] })).toBeNull();
    expect(parse('renombra Casa Silva a')).toBeNull();
    expect(parse('renombra Casa Silva')).toBeNull();
    expect(parse('renombra este proyecto a Obra Centro', { activeProjectId: null })).toBeNull();
  });

  it('a project whose name has a connector word is still found ("Casa a la Playa")', () => {
    const playa = mk('Casa a la Playa');
    expect(parse('cambia el nombre de Casa a la Playa a Casa Mar', { projects: [silva, playa] })).toEqual({ type: 'rename_project', projectId: playa.id, name: 'Casa Mar' });
    // "Casa" alone already means that job (a partial name): the exact title of the second reading wins
    expect(parse('cambia el nombre de Casa a la Playa a Casa Mar', { projects: [bodega, playa] })).toEqual({ type: 'rename_project', projectId: playa.id, name: 'Casa Mar' });
    // two exact readings ("Casa" and "Casa a la Playa" both exist): never a guess
    expect(parse('cambia el nombre de Casa a la Playa a Casa Mar', { projects: [mk('Casa'), playa] })).toBeNull();
    // two partial readings of one job ("Torre" / "Torre a Alta" inside "Torre a Alta Sur") would give two different names: null
    expect(parse('cambia el nombre de Torre a Alta a Torre Sur', { projects: [mk('Torre a Alta Sur')] })).toBeNull();
  });

  it('real fields: client and city (es / it / en); the budget is not a field -> null', () => {
    expect(parse('cambia el cliente de Casa Silva a Pedro Gómez')).toEqual({ type: 'update_project_field', projectId: silva.id, field: 'client', value: 'Pedro Gómez' });
    expect(parse('cambia la ciudad de esta obra a Valdivia')).toEqual({ type: 'update_project_field', projectId: silva.id, field: 'cityOrRegion', value: 'Valdivia' });
    expect(parse('cambia el cliente a Pedro Gómez')).toEqual({ type: 'update_project_field', projectId: silva.id, field: 'client', value: 'Pedro Gómez' });
    expect(parse('cambia il cliente di Casa Silva in Pedro Gómez')).toEqual({ type: 'update_project_field', projectId: silva.id, field: 'client', value: 'Pedro Gómez' });
    expect(parse('cambia la città di questo cantiere in Valdivia')).toEqual({ type: 'update_project_field', projectId: silva.id, field: 'cityOrRegion', value: 'Valdivia' });
    expect(parse('change the client of Casa Silva to Pedro Gómez')).toEqual({ type: 'update_project_field', projectId: silva.id, field: 'client', value: 'Pedro Gómez' });
    expect(parse('change the city of this project to Valdivia')).toEqual({ type: 'update_project_field', projectId: silva.id, field: 'cityOrRegion', value: 'Valdivia' });
    expect(parse('cambia la ciudad de Bodega Central a Temuco')).toEqual({ type: 'update_project_field', projectId: bodega.id, field: 'cityOrRegion', value: 'Temuco' });
    for (const text of ['cambia el presupuesto de Casa Silva a 5000000', 'change the budget of Casa Silva to 5000000', 'cambia il budget di Casa Silva in 5000000', 'cambia el cliente de Casa Inexistente a Pedro', 'cambia el cliente de Casa Silva a']) expect(parse(text), text).toBeNull();
  });

  it('remove an expense: the last one, or one found by concept / amount in the open or a named job (es / it / en)', () => {
    expect(parse('quita el último gasto')).toEqual({ type: 'remove_expense', projectId: silva.id, expenseId: 'e5aa' });
    expect(parse('borra el gasto de arena en Casa Silva')).toEqual({ type: 'remove_expense', projectId: silva.id, expenseId: 'e4aa' });
    expect(parse('borra el gasto de arena')).toEqual({ type: 'remove_expense', projectId: silva.id, expenseId: 'e4aa' });
    expect(parse('elimina el gasto de 90.000')).toEqual({ type: 'remove_expense', projectId: silva.id, expenseId: 'e5aa' });
    expect(parse('borra el último gasto de Torre Alta')).toEqual({ type: 'remove_expense', projectId: torre.id, expenseId: 't1aa' });
    expect(parse('borra el último gasto de cemento')).toEqual({ type: 'remove_expense', projectId: silva.id, expenseId: 'e3aa' });
    expect(parse("rimuovi l'ultima spesa")).toEqual({ type: 'remove_expense', projectId: silva.id, expenseId: 'e5aa' });
    expect(parse('cancella la spesa di arena')).toEqual({ type: 'remove_expense', projectId: silva.id, expenseId: 'e4aa' });
    expect(parse('remove last expense')).toEqual({ type: 'remove_expense', projectId: silva.id, expenseId: 'e5aa' });
    expect(parse('delete the expense for pintura in Casa Silva')).toEqual({ type: 'remove_expense', projectId: silva.id, expenseId: 'e1aa' });
  });

  it('"de <word>" is a job only on an EXACT title: a concept that merely appears inside another job name stays a concept', () => {
    const arenal = mk('Arenal Norte');
    expect(parse('borra el gasto de arena', { projects: [silva, arenal] })).toEqual({ type: 'remove_expense', projectId: silva.id, expenseId: 'e4aa' });
    expect(parse('borra el gasto en arenal', { projects: [silva, arenal] })).toBeNull(); // "en <name>" is a place: Arenal Norte has no expenses
  });

  it('remove an expense: ambiguous, unknown, empty, or no selector at all -> null (nothing guessed)', () => {
    for (const text of ['borra el gasto de cemento en Casa Silva', 'borra el gasto de cemento', 'borra el gasto', 'quita los gastos', 'borra todos los gastos', 'borra el gasto de inexistente', 'quita el último gasto de Bodega Central', 'quita el último gasto en la obra Casa Inexistente', 'delete all expenses']) {
      expect(parse(text), text).toBeNull();
    }
    expect(parse('quita el último gasto', { activeProjectId: null })).toBeNull();
  });

  it('remove a logbook note (es / it / en); a note with a photo is not proposed', () => {
    expect(parse('elimina la última nota de bitácora')).toEqual({ type: 'remove_log', projectId: silva.id, entryId: 'l4aa' });
    expect(parse('borra la nota de bitácora que dice lluvia')).toEqual({ type: 'remove_log', projectId: silva.id, entryId: 'l3aa' });
    expect(parse('quita la última nota de Torre Alta')).toEqual({ type: 'remove_log', projectId: torre.id, entryId: 'tl1a' });
    expect(parse('elimina la nota del inspector')).toEqual({ type: 'remove_log', projectId: silva.id, entryId: 'l2aa' });
    expect(parse("rimuovi l'ultima nota del diario")).toEqual({ type: 'remove_log', projectId: silva.id, entryId: 'l4aa' });
    expect(parse('remove the last logbook note')).toEqual({ type: 'remove_log', projectId: silva.id, entryId: 'l4aa' });
    expect(parse('delete the last note in the logbook of Torre Alta')).toEqual({ type: 'remove_log', projectId: torre.id, entryId: 'tl1a' });
    for (const text of ['borra la nota de la fundación', 'borra todas las notas', 'vacía la bitácora', 'elimina la última nota de bitácora de Bodega Central', 'borra la nota']) expect(parse(text), text).toBeNull();
  });

  it('complete a reminder: explicit command (es / it / en) or a clear "ya llamé al…" that matches ONE open reminder', () => {
    expect(parse('marca como hecho el recordatorio de llamar al maestro')).toEqual({ type: 'complete_reminder', reminderId: 'r2' });
    expect(parse('marca el recordatorio de comprar clavos como hecho')).toEqual({ type: 'complete_reminder', reminderId: 'r1' });
    expect(parse('completa el recordatorio de clavos')).toEqual({ type: 'complete_reminder', reminderId: 'r1' });
    expect(parse('ya llamé al maestro')).toEqual({ type: 'complete_reminder', reminderId: 'r2' }); // the verb tells "Llamar" from "Pagar"
    expect(parse('ya pagué al maestro')).toEqual({ type: 'complete_reminder', reminderId: 'r5' });
    expect(parse('segna come fatto il promemoria di elettricista')).toEqual({ type: 'complete_reminder', reminderId: 'r3' });
    expect(parse("ho già chiamato l'elettricista")).toEqual({ type: 'complete_reminder', reminderId: 'r3' });
    expect(parse('mark the reminder about the electrician as done')).toEqual({ type: 'complete_reminder', reminderId: 'r4' });
    expect(parse('mark reminder electrician done')).toEqual({ type: 'complete_reminder', reminderId: 'r4' });
    expect(parse('I already called the electrician')).toEqual({ type: 'complete_reminder', reminderId: 'r4' });
  });

  it('complete a reminder: ambiguous, unknown, already done, or no verb match -> null', () => {
    for (const text of ['marca como hecho el recordatorio del maestro', 'marca como hecho el recordatorio de volar', 'marca como hecho el recordatorio de revisar techo', 'marca el recordatorio de clavos', 'marca como hecho el recordatorio', 'ya recogí el cemento', 'ya llamé', 'ya compré 25000 de cemento']) {
      expect(parse(text), text).toBeNull();
    }
  });

  it('commands that already existed keep their meaning; deleting a project is never parsed', () => {
    expect(parse('anota en la bitácora que llegó el cemento')).toMatchObject({ type: 'add_log' });
    expect(parse('agrega gasto de 25000 en cemento')).toMatchObject({ type: 'add_expense' });
    expect(parse('borra el recordatorio de comprar clavos')).toEqual({ type: 'remove_reminder', reminderId: 'r1' });
    for (const text of ['borra el proyecto Casa Silva', 'elimina la obra Casa Silva', 'delete the project Casa Silva', 'rimuovi il cantiere Casa Silva', 'borra todas las obras']) expect(parse(text), text).toBeNull();
  });

  it('is offline, instant and pure (no clock, no network)', () => {
    const frozen = deepFreeze(clone({ projects: PROJECTS, reminders: REMINDERS }));
    const t0 = performance.now();
    for (let i = 0; i < 50; i += 1) parseDirectVoiceAction('quita el último gasto', { projects: frozen.projects, activeProjectId: silva.id, reminders: frozen.reminders, now: NOW });
    expect(performance.now() - t0).toBeLessThan(500);
    const src = read('src/lib/copilotActions.js');
    for (const forbidden of [/Date\.now/, /Math\.random/, /new Date\(\)/, /fetch\(/, /localStorage/, /window\./, /document\./, /from 'react/, /gemini/i]) expect(src, String(forbidden)).not.toMatch(forbidden);
  });
});

// ---- 9. the summary of the card ------------------------------------------------------------------------------------------------------------------
describe('describeAction: a readable line per language (the confirmation card)', () => {
  const d = (action, lang) => describeAction(STATE, action, { activeProjectId: silva.id, lang });
  it('says what will happen, in the language asked, naming the real record', () => {
    expect(d({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' }, 'es')).toBe('Renombrar «Casa Silva» a «Casa Norte»');
    expect(d({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' }, 'en')).toBe('Rename “Casa Silva” to “Casa Norte”');
    expect(d({ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' }, 'it')).toBe('Rinomina «Casa Silva» in «Casa Norte»');
    expect(d({ type: 'update_project_field', projectId: silva.id, field: 'client', value: 'Pedro' }, 'es')).toBe('Cambiar el cliente de Casa Silva a «Pedro»');
    expect(d({ type: 'update_project_field', projectId: silva.id, field: 'cityOrRegion', value: 'Valdivia' }, 'es')).toBe('Cambiar la ciudad de Casa Silva a «Valdivia»');
    expect(d({ type: 'update_project_field', projectId: silva.id, field: 'cityOrRegion', value: 'Valdivia' }, 'en')).toBe('Change the city of Casa Silva to “Valdivia”');
    expect(d({ type: 'remove_expense', projectId: silva.id, expenseId: 'e4aa' }, 'es')).toMatch(/^Quitar el gasto de .*15\.000.*: Arena \(Casa Silva\)$/);
    expect(d({ type: 'remove_expense', projectId: silva.id, expenseId: 'e4aa' }, 'en')).toMatch(/^Remove the expense of .*15,000.*: Arena \(Casa Silva\)$/);
    expect(d({ type: 'remove_expense', last: true }, 'it')).toMatch(/^Rimuovi la spesa di .*: Fierro 12 mm \(Casa Silva\)$/);
    expect(d({ type: 'remove_log', projectId: silva.id, entryId: 'l3aa' }, 'es')).toBe('Quitar la nota de Casa Silva: «Lluvia por la tarde»');
    expect(d({ type: 'remove_log', last: true }, 'en')).toBe('Remove the note of Casa Silva: “Llegó el cemento”');
    expect(d({ type: 'complete_reminder', reminderId: 'r2' }, 'es')).toBe('Marcar como hecho: Llamar al maestro');
    expect(d({ type: 'complete_reminder', reminderId: 'r2' }, 'it')).toBe('Segna come fatto: Llamar al maestro');
  });
  it('never throws and never returns an empty line for an action it cannot resolve', () => {
    for (const action of [{ type: 'remove_expense', expenseId: 'zzzz99' }, { type: 'remove_log', match: 'nada' }, { type: 'complete_reminder', reminderId: 'zz99' }, { type: 'rename_project', projectId: 'zzzz99', name: 'X' }, { type: 'update_project_field', projectId: 'zzzz99', field: 'client', value: 'Y' }]) {
      const line = d(action, 'es');
      expect(typeof line, JSON.stringify(action)).toBe('string');
      expect(line.length).toBeGreaterThan(5);
    }
    expect(describeAction(null, { type: 'remove_expense', last: true }, null)).toEqual(expect.any(String));
  });
});

// ---- 10. the agent (copilot.js): local proposals and Gemini's block ----------------------------------------------------------------------------
describe('copilot.js: the edit actions end to end (proposal only, nothing applied by the agent)', () => {
  beforeEach(() => seedKey(null));
  afterEach(() => seedKey(null));
  const scope = () => ({ projects: PROJECTS, reminders: REMINDERS, activeProjectId: silva.id });
  const agent = (o = {}) => createGeminiCopilot({ fetchImpl: vi.fn(), getActionScope: scope, now: () => NOW, ...o });

  it('a clear command is proposed on the device in 0 ms of network, with the card summary, and nothing is mutated', async () => {
    const fetchImpl = vi.fn();
    const frozen = deepFreeze(clone(scope()));
    const ask = agent({ fetchImpl, getActionScope: () => frozen });
    const rename = await ask('cambia el nombre de Casa Silva a Casa Norte', { lang: 'es' });
    expect(rename).toMatchObject({ source: 'local', proposedAction: { type: 'rename_project', projectId: silva.id, name: 'Casa Norte' }, preview: { project: 'Casa Silva', summary: 'Renombrar «Casa Silva» a «Casa Norte»' } });
    const gone = await ask('remove last expense', { lang: 'en' });
    expect(gone.proposedAction).toEqual({ type: 'remove_expense', projectId: silva.id, expenseId: 'e5aa' });
    expect(gone.preview.summary).toMatch(/^Remove the expense of .*: Fierro 12 mm \(Casa Silva\)$/);
    expect(gone.text).toMatch(/Proposal/);
    const done = await ask('ya llamé al maestro', { lang: 'es' });
    expect(done.proposedAction).toEqual({ type: 'complete_reminder', reminderId: 'r2' });
    expect(done.preview.summary).toBe('Marcar como hecho: Llamar al maestro');
    const city = await ask('cambia la ciudad de esta obra a Valdivia', { lang: 'es' });
    expect(city.proposedAction).toMatchObject({ type: 'update_project_field', field: 'cityOrRegion', value: 'Valdivia' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(frozen.projects[0].expenses).toHaveLength(5);
  });

  it('ambiguous or destructive requests are NOT proposed: they go on to Gemini like any question', async () => {
    const ask = agent();
    for (const text of ['borra el gasto de cemento en Casa Silva', 'borra todos los gastos', 'borra el proyecto Casa Silva', 'cambia el presupuesto de Casa Silva a 5000000']) {
      await expect(ask(text, {}), text).rejects.toMatchObject({ code: 'no_key' });
    }
  });

  it('Gemini: every new type travels in <CUBRAX_ACTION>, is validated, hidden from the text and previewed', async () => {
    seedKey();
    const cases = [
      [{ type: 'rename_project', targetName: 'Casa Silva', name: 'Casa Norte' }, /Casa Silva.*Casa Norte/],
      [{ type: 'rename_project', name: 'Casa Norte' }, /Casa Silva.*Casa Norte/], // no name given: the open job
      [{ type: 'update_project_field', targetName: 'Casa Silva', field: 'client', value: 'Pedro Gómez' }, /Pedro Gómez/],
      [{ type: 'remove_expense', targetName: 'Casa Silva', match: 'arena' }, /Arena/],
      [{ type: 'remove_log', targetName: 'Casa Silva', last: true }, /Llegó el cemento/],
      [{ type: 'complete_reminder', reminderId: 'r5' }, /Pagar al maestro/],
    ];
    for (const [action, summary] of cases) {
      const calls = [];
      const fetchImpl = geminiFetch((url, init) => (calls.push(init), geminiReply(`Lo dejo listo; falta tu confirmación.\n${block(action)}`)));
      const out = await agent({ fetchImpl })('haz ese cambio que te dije', { lang: 'es' });
      expect(out.text, action.type).toBe('Lo dejo listo; falta tu confirmación.');
      expect(out.proposedAction, action.type).toMatchObject(action);
      expect(out.preview.summary, action.type).toMatch(summary);
      if (!action.targetName && action.type === 'rename_project') expect(out.preview.project).toBe('Casa Silva');
      expect(calls).toHaveLength(1);
    }
  });

  it('Gemini: forbidden or invalid blocks (delete_project, budget, empty name, no selector, "all") are ignored without an error', async () => {
    seedKey();
    for (const bad of [{ type: 'delete_project', targetName: 'Casa Silva' }, { type: 'update_project_field', targetName: 'Casa Silva', field: 'budget', value: 100 }, { type: 'rename_project', name: '  ' }, { type: 'remove_expense', targetName: 'Casa Silva' }, { type: 'remove_log', all: true }]) {
      const fetchImpl = geminiFetch(() => geminiReply(`Listo.\n${block(bad)}`));
      expect(await agent({ fetchImpl })('haz ese cambio', { lang: 'es' }), JSON.stringify(bad)).toBe('Listo.');
    }
  });

  it('normalizeReply keeps the summary of a valid edit proposal (a string only) and drops it with an invalid action', () => {
    const action = { type: 'remove_log', last: true };
    expect(normalizeReply({ text: 'ok', proposedAction: action, preview: { project: 'P', summary: 'Quitar la nota' } }).preview).toEqual({ project: 'P', summary: 'Quitar la nota' });
    expect(normalizeReply({ text: 'ok', proposedAction: action, preview: { summary: 5 } }).preview).toEqual({});
    expect(normalizeReply({ text: 'ok', proposedAction: { type: 'delete_project' }, preview: { summary: 'x' } })).toMatchObject({ proposedAction: null, preview: null });
    const stray = normalizeReply(`Hecho.\n${block({ type: 'remove_expense', last: true })}`);
    expect(stray.proposedAction).toEqual({ type: 'remove_expense', last: true });
  });

  it('the protocol lists the 5 new types, keeps the confirmation rule and the old line, and stays compact', () => {
    for (const type of EDIT_ACTION_TYPES) expect(CONSTRUCTION_GUARDRAIL, type).toContain(type);
    expect(CONSTRUCTION_GUARDRAIL).toContain('add_log|add_expense|add_reminder|remove_reminder|complete_reminder|rename_project|update_project_field|remove_expense|remove_log');
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/confirmaci[oó]n/i);
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/nunca afirmes/i);
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/client\|cityOrRegion/);
    expect(CONSTRUCTION_GUARDRAIL).not.toMatch(/delete_project/);
    expect(CONSTRUCTION_GUARDRAIL.split('\n').length).toBeLessThanOrEqual(4);
  });
});

// ---- 11. the card (AgentChat): summary, Confirmar, Deshacer ----------------------------------------------------------------------------------
describe('AgentChat: the confirmation card of the new types', () => {
  let host;
  let root;
  let state;
  const t = (id) => host.querySelector(`[data-testid="${id}"]`);
  const settle = (ms = 0) => act(async () => new Promise((r) => setTimeout(r, ms)));
  const tap = async (el) => {
    await act(async () => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await settle();
  };
  let n = 0;
  const run = async (action, preview, question = 'haz el cambio') => {
    const reply = async () => ({ text: 'Propuesta lista.', source: 'local', proposedAction: action, preview });
    const onApplyAction = (a, o) => {
      const out = applyCopilotAction(state, a, { now: NOW + 1, activeProjectId: silva.id, ...o });
      if (out.ok) state = { projects: out.projects, reminders: out.reminders };
      return out;
    };
    const onRevertAction = (token, o) => {
      const out = revertCopilotAction(state, token, o);
      if (out.ok) state = { projects: out.projects, reminders: out.reminders };
      return out;
    };
    await act(async () => root.render(h(I18nProvider, { lang: 'es', regionCode: 'CL' }, h(AgentChat, { key: (n += 1), reply, onApplyAction, onRevertAction }))));
    const input = t('agent-input');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, question);
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
    await act(async () => t('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await settle();
  };
  beforeEach(() => {
    localStorage.clear();
    state = clone(STATE);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  });

  it('shows the readable summary (never a raw id or the word "undefined"), nothing is applied until Confirmar, and Deshacer restores the exact state', async () => {
    const before = clone(state);
    const action = { type: 'remove_expense', projectId: silva.id, expenseId: 'e3aa' };
    await run(action, { project: 'Casa Silva', summary: describeAction(state, action, { lang: 'es' }) });
    const card = t('agent-action');
    expect(card.dataset.state).toBe('pending');
    expect(card.textContent).toContain('Quitar el gasto de');
    expect(card.textContent).toContain('Cemento');
    expect(card.textContent).not.toMatch(/undefined|e3aa/);
    expect(state).toStrictEqual(before); // proposing changes nothing
    await tap(t('agent-action-confirm'));
    expect(byId(state, silva.id).expenses.map((e) => e.id)).toEqual(['e5aa', 'e4aa', 'e2aa', 'e1aa']);
    expect(t('agent-action').dataset.state).toBe('applied');
    await tap(t('agent-action-undo'));
    expect(state).toStrictEqual(before);
    expect(t('agent-action').dataset.state).toBe('undone');
  });

  it('every new type draws a summary; with no summary it falls back to something safe (never "undefined")', async () => {
    const cases = [
      [{ type: 'rename_project', projectId: silva.id, name: 'Casa Norte' }, 'Casa Norte'],
      [{ type: 'update_project_field', projectId: silva.id, field: 'client', value: 'Pedro' }, 'Pedro'],
      [{ type: 'remove_log', projectId: silva.id, entryId: 'l3aa' }, 'Lluvia'],
      [{ type: 'complete_reminder', reminderId: 'r2' }, 'Llamar al maestro'],
    ];
    for (const [action, shown] of cases) {
      await run(action, { summary: describeAction(state, action, { lang: 'es' }) });
      expect(t('agent-action').textContent, action.type).toContain(shown);
      expect(t('agent-action').textContent, action.type).not.toMatch(/undefined/);
      await run(action, {}); // a preview without summary
      const text = [...host.querySelectorAll('[data-testid="agent-action"]')].pop().textContent;
      expect(text, action.type).not.toMatch(/undefined/);
      expect(text.length, action.type).toBeGreaterThan(3);
    }
  });

  it('the card keeps its design: only the summary is mapped by action.type (no new styles, no engine calls)', () => {
    const chat = read('src/components/AgentChat.jsx');
    expect(chat).toMatch(/EDIT_ACTION_TYPES/);
    expect(chat).not.toMatch(/applyCopilotAction|revertCopilotAction|localStorage/);
  });
});
