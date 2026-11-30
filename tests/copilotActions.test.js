// @vitest-environment node
// Lote 11A: the pure, offline engine of the Copilot's safe actions: find the target project by name, read an action proposed by the model or a direct voice command,
// apply it on the REAL schema of projects (logbook / expenses) + reminders without mutating anything, and undo it exactly.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ACTION_TYPES, applyCopilotAction, extractProposedAction, parseDirectVoiceAction, resolveTargetProject, revertCopilotAction } from '../src/lib/copilotActions.js';
import { LEDGER_LIMITS, dayOf, expensesTotal, normalizeExpenses, normalizeLogbook } from '../src/lib/ledger.js';
import { newProject } from '../src/lib/projects.js';

const NOW = new Date(2026, 10, 11, 12, 0, 0).getTime(); // 2026-11-11, local noon
const day = (offset) => {
  const d = new Date(NOW);
  d.setDate(d.getDate() + offset);
  return dayOf(d.getTime());
};
const mk = (name, extra = {}) => ({ ...newProject({ regionCode: 'CL', name, client: 'Cliente', now: NOW }), ...extra });
const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    Object.values(o).forEach(deepFreeze);
  }
  return o;
};
const silva = mk('Casa Silva');
const norte = mk('Casa Silva Norte');
const nunoa = mk('Edificio Ñuñoa');
const bodega = mk('Bodega Central');
const PROJECTS = [silva, norte, nunoa, bodega];
const REMINDERS = [
  { id: 'r1', text: 'Comprar clavos', dueDate: '', projectId: null, createdAt: 1, done: false },
  { id: 'r2', text: 'Llamar al maestro', dueDate: '2026-11-20', projectId: silva.id, createdAt: 2, done: false },
];
const src = readFileSync(resolve(process.cwd(), 'src/lib/copilotActions.js'), 'utf8');

describe('resolveTargetProject', () => {
  const r = (targetName, activeProjectId, projects = PROJECTS) => resolveTargetProject(projects, { targetName, activeProjectId });
  it('an exact name (no accents, any case) is the project, even when other names contain it', () => {
    expect(r('casa silva')).toEqual({ status: 'ok', project: silva });
    expect(r('CASA SILVA NORTE').project).toBe(norte);
    expect(r('  Casa   Silva  ').project).toBe(silva);
    expect(r('edificio nunoa').project).toBe(nunoa); // ñ / ñ
    expect(r('EDIFICIO ÑUÑOA').project).toBe(nunoa);
  });
  it('a part of the name that only one project has is that project', () => {
    expect(r('bodega')).toMatchObject({ status: 'ok', project: bodega });
    expect(r('ñuñoa').project).toBe(nunoa);
  });
  it('2+ matches are ambiguous (the candidates, never a guess); identical names too', () => {
    const a = r('silva');
    expect(a.status).toBe('ambiguous');
    expect(a.candidates).toEqual([silva, norte]);
    expect(r('casa').candidates).toHaveLength(2);
    const twin = mk('Casa Silva');
    const dup = r('casa silva', null, [silva, twin]);
    expect(dup.status).toBe('ambiguous');
    expect(dup.candidates).toEqual([silva, twin]);
  });
  it('unknown names are not_found', () => {
    expect(r('inexistente')).toEqual({ status: 'not_found' });
    expect(r('zzz', silva.id)).toEqual({ status: 'not_found' }); // a name that does not exist never falls back to the active one
  });
  it('without a name it is the active project; with none or a stale id, not_found', () => {
    for (const empty of ['', '   ', null, undefined]) expect(r(empty, bodega.id), String(empty)).toEqual({ status: 'ok', project: bodega });
    expect(r('', 'zzzzzz')).toEqual({ status: 'not_found' });
    expect(r('', null)).toEqual({ status: 'not_found' });
    expect(resolveTargetProject(PROJECTS, undefined)).toEqual({ status: 'not_found' });
    expect(resolveTargetProject(PROJECTS)).toEqual({ status: 'not_found' });
  });
  it('junk projects are ignored; the input is not touched', () => {
    for (const bad of [null, undefined, 'x', 5, {}]) expect(resolveTargetProject(bad, { targetName: 'casa' })).toEqual({ status: 'not_found' });
    expect(r('bodega', null, [null, 5, {}, { draft: null }, bodega]).project).toBe(bodega);
    const frozen = deepFreeze([mk('Casa Silva')]);
    expect(r('silva', null, frozen).status).toBe('ok');
  });
});

describe('extractProposedAction', () => {
  const block = (o) => `<CUBRAX_ACTION>${typeof o === 'string' ? o : JSON.stringify(o)}</CUBRAX_ACTION>`;
  it('takes a valid block out of the text: the action, validated, and the text without the block', () => {
    const { action, cleanText } = extractProposedAction(`Listo, lo anoto.\n${block({ type: 'add_log', targetName: 'Casa Silva', text: 'Faltaron 4 sacos' })}\n\n\n¿Algo más?`);
    expect(action).toEqual({ type: 'add_log', targetName: 'Casa Silva', text: 'Faltaron 4 sacos' });
    expect(cleanText).toBe('Listo, lo anoto.\n\n¿Algo más?');
    expect(cleanText).not.toMatch(/CUBRAX_ACTION/);
  });
  it('the four types of the white list', () => {
    expect(ACTION_TYPES).toEqual(['add_log', 'add_expense', 'add_reminder', 'remove_reminder']);
    expect(extractProposedAction(block({ type: 'add_expense', targetName: 'Bodega', amount: 25000, description: 'Cemento', category: 'material' })).action).toEqual({ type: 'add_expense', targetName: 'Bodega', amount: 25000, description: 'Cemento', category: 'material' });
    expect(extractProposedAction(block({ type: 'add_expense', amount: '25000', description: 'Cemento' })).action).toEqual({ type: 'add_expense', amount: 25000, description: 'Cemento' });
    expect(extractProposedAction(block({ type: 'add_reminder', text: 'Llamar', dueDate: '2026-12-01' })).action).toEqual({ type: 'add_reminder', text: 'Llamar', dueDate: '2026-12-01' });
    expect(extractProposedAction(block({ type: 'add_reminder', text: 'Llamar', projectId: silva.id })).action).toEqual({ type: 'add_reminder', text: 'Llamar', projectId: silva.id });
    expect(extractProposedAction(block({ type: 'remove_reminder', reminderId: 'r1' })).action).toEqual({ type: 'remove_reminder', reminderId: 'r1' });
  });
  it('unknown types, broken JSON, missing data and bad amounts are ignored: action null and a clean text', () => {
    const bad = [
      block({ type: 'delete_project', projectId: silva.id }),
      block({ type: 'drop_table' }),
      block('{not json'),
      block(''),
      block('[1,2]'),
      block('null'),
      block({ text: 'sin tipo' }),
      block({ type: 'add_log', text: '   ' }),
      block({ type: 'add_log' }),
      block({ type: 'add_expense', amount: 0, description: 'x' }),
      block({ type: 'add_expense', amount: -5, description: 'x' }),
      block({ type: 'add_expense', amount: 'abc', description: 'x' }),
      block({ type: 'add_expense', amount: 1e15, description: 'x' }),
      block({ type: 'add_expense', amount: 10, description: '  ' }),
      block({ type: 'add_reminder', text: '' }),
      block({ type: 'remove_reminder' }),
      block({ type: '__proto__' }),
      block({ type: 'constructor' }),
    ];
    for (const b of bad) {
      const out = extractProposedAction(`Texto antes. ${b} Texto después.`);
      expect(out.action, b).toBeNull();
      expect(out.cleanText, b).toBe('Texto antes. Texto después.');
    }
  });
  it('only known fields survive; a bad optional field is dropped, not guessed', () => {
    const { action } = extractProposedAction(block({ type: 'add_expense', amount: 10, description: 'x', evil: 'y', __proto__: { admin: true }, category: 'weird', supplier: 'S' }));
    expect(action).toEqual({ type: 'add_expense', amount: 10, description: 'x', supplier: 'S' });
    expect({}.admin).toBeUndefined();
    expect(extractProposedAction(block({ type: 'add_reminder', text: 'Llamar', dueDate: '2026-02-30' })).action).toEqual({ type: 'add_reminder', text: 'Llamar' });
  });
  it('no block, a block that never closes, several blocks, junk input', () => {
    expect(extractProposedAction('  Solo texto.  ')).toEqual({ action: null, cleanText: 'Solo texto.' });
    expect(extractProposedAction('Hola <CUBRAX_ACTION>{"type":"add_log"').cleanText).not.toMatch(/CUBRAX_ACTION/);
    expect(extractProposedAction('Hola <CUBRAX_ACTION>{"type":"add_log"').action).toBeNull();
    const two = extractProposedAction(`${block({ type: 'nope' })} A ${block({ type: 'add_log', text: 'uno' })} B ${block({ type: 'add_log', text: 'dos' })}`);
    expect(two.action).toEqual({ type: 'add_log', text: 'uno' }); // the first VALID one, every block is removed
    expect(two.cleanText).toBe('A B');
    for (const bad of [null, undefined, 5, {}, []]) expect(extractProposedAction(bad)).toEqual({ action: null, cleanText: '' });
  });
});

describe('parseDirectVoiceAction: clear commands only', () => {
  const p = (text, extra = {}) => parseDirectVoiceAction(text, { projects: PROJECTS, activeProjectId: null, now: NOW, reminders: REMINDERS, ...extra });

  it('add_log by name (es / it / en), keeping the words as spoken', () => {
    expect(p('anota en bitácora de Casa Silva que faltaron 4 sacos')).toEqual({ type: 'add_log', projectId: silva.id, text: 'faltaron 4 sacos' });
    expect(p('Anota en la bitácora de Casa Silva Norte: llegó el Cemento')).toEqual({ type: 'add_log', projectId: norte.id, text: 'llegó el Cemento' });
    expect(p('annota nel diario di Casa Silva che sono mancati 4 sacchi')).toEqual({ type: 'add_log', projectId: silva.id, text: 'sono mancati 4 sacchi' });
    expect(p('add a note to the logbook of Edificio Ñuñoa that 4 bags are missing')).toEqual({ type: 'add_log', projectId: nunoa.id, text: '4 bags are missing' });
  });
  it('add_log on the active project when no name is said; none active = null', () => {
    expect(p('anota en la bitácora que llegó el cemento', { activeProjectId: bodega.id })).toEqual({ type: 'add_log', projectId: bodega.id, text: 'llegó el cemento' });
    expect(p('anota en bitácora: lluvia toda la mañana', { activeProjectId: bodega.id }).text).toBe('lluvia toda la mañana');
    expect(p('anota en la bitácora que llegó el cemento')).toBeNull();
  });
  it('a name that is unknown or ambiguous never turns into a guess', () => {
    expect(p('anota en bitácora de Casa Inexistente que faltan sacos', { activeProjectId: bodega.id })).toBeNull();
    expect(p('anota en bitácora de Silva que faltan sacos', { activeProjectId: bodega.id })).toBeNull();
    expect(p('anota en bitácora de bodega que faltan sacos').projectId).toBe(bodega.id); // a unique part of the name is fine
    expect(p('anota en bitácora de Casa Silva que ')).toBeNull(); // nothing to write
  });

  it('add_expense: amount > 0 and a description, on a named or the active project', () => {
    expect(p('agrega gasto de 25000 en cemento en Casa Silva')).toEqual({ type: 'add_expense', projectId: silva.id, amount: 25000, description: 'cemento' });
    expect(p('agrega un gasto de 25.000 pesos en cemento', { activeProjectId: bodega.id })).toEqual({ type: 'add_expense', projectId: bodega.id, amount: 25000, description: 'cemento' });
    expect(p('registra gasto de 1.250,50 en clavos de Edificio Ñuñoa')).toEqual({ type: 'add_expense', projectId: nunoa.id, amount: 1250.5, description: 'clavos' });
    expect(p('agrega gasto de 25.50 en pegamento', { activeProjectId: bodega.id }).amount).toBe(25.5);
    expect(p('aggiungi una spesa di 80 euro per cemento in Casa Silva')).toEqual({ type: 'add_expense', projectId: silva.id, amount: 80, description: 'cemento' });
    expect(p('add an expense of 40 dollars for nails in Casa Silva Norte')).toEqual({ type: 'add_expense', projectId: norte.id, amount: 40, description: 'nails' });
    expect(p('agrega gasto de 25000 en cemento en bodega').projectId).toBe(bodega.id); // a unique part of the name
  });
  it('add_expense never guesses an amount or a target', () => {
    for (const text of ['agrega gasto de 0 en cemento', 'agrega gasto en cemento', 'agrega gasto de 25000', 'agrega gasto de muchos pesos en cemento', 'agrega gasto de -500 en cemento']) expect(p(text, { activeProjectId: bodega.id }), text).toBeNull();
    expect(p('agrega gasto de 25000 en cemento')).toBeNull(); // no project at all
    expect(p('agrega gasto de 25000 en cemento en la obra Inexistente', { activeProjectId: bodega.id })).toBeNull();
    expect(p('agrega gasto de 25000 en cemento en Silva', { activeProjectId: bodega.id })).toBeNull(); // looks like a project, ambiguous
    const plain = p('agrega gasto de 25000 en cemento en sacos', { activeProjectId: bodega.id }); // "en sacos" is no project: part of the description
    expect(plain).toEqual({ type: 'add_expense', projectId: bodega.id, amount: 25000, description: 'cemento en sacos' });
  });

  it('add_reminder: general by default, or on a project; with an optional due date', () => {
    expect(p('recuérdame comprar clavos mañana')).toEqual({ type: 'add_reminder', projectId: null, text: 'comprar clavos', dueDate: day(1) });
    expect(p('recordatorio: llamar al maestro')).toEqual({ type: 'add_reminder', projectId: null, text: 'llamar al maestro' });
    expect(p('agrega recordatorio en Casa Silva: pedir cemento para mañana')).toEqual({ type: 'add_reminder', projectId: silva.id, text: 'pedir cemento', dueDate: day(1) });
    expect(p('recuérdame pasado mañana revisar el techo')).toEqual({ type: 'add_reminder', projectId: null, text: 'revisar el techo', dueDate: day(2) }); // the date may lead or end
    expect(p('recuérdame llevar la llave pasado mañana')).toEqual({ type: 'add_reminder', projectId: null, text: 'llevar la llave', dueDate: day(2) });
    expect(p('recuérdame llamar hoy').dueDate).toBe(day(0));
    expect(p('recuérdame llevar la llave 2026-12-01').dueDate).toBe('2026-12-01');
    expect(p('recuérdame llevar la llave 2026-02-30')).toEqual({ type: 'add_reminder', projectId: null, text: 'llevar la llave 2026-02-30' }); // not a real day: stays text
    expect(p('ricordami di chiamare il capo domani')).toEqual({ type: 'add_reminder', projectId: null, text: 'chiamare il capo', dueDate: day(1) });
    expect(p('remind me to call the foreman tomorrow')).toEqual({ type: 'add_reminder', projectId: null, text: 'call the foreman', dueDate: day(1) });
    expect(p('recuérdame comprar clavos', { activeProjectId: bodega.id }).projectId).toBeNull(); // general unless a project is NAMED
  });
  it('add_reminder without text, or on an unknown / ambiguous project, is null', () => {
    for (const text of ['recuérdame', 'recordatorio:', 'recuérdame mañana', 'agrega recordatorio en Casa Inexistente: pedir cemento', 'agrega recordatorio en Silva: pedir cemento']) expect(p(text), text).toBeNull();
  });

  it('remove_reminder only when exactly ONE reminder matches', () => {
    expect(p('borra el recordatorio de comprar clavos')).toEqual({ type: 'remove_reminder', reminderId: 'r1' });
    expect(p('elimina recordatorio llamar')).toEqual({ type: 'remove_reminder', reminderId: 'r2' });
    expect(p('remove the reminder maestro')).toEqual({ type: 'remove_reminder', reminderId: 'r2' });
    const dup = [...REMINDERS, { id: 'r3', text: 'Comprar cemento', dueDate: '', projectId: null, createdAt: 3, done: false }];
    for (const [text, reminders] of [['borra el recordatorio comprar', dup], ['borra el recordatorio', REMINDERS], ['borra el recordatorio de volar a marte', REMINDERS], ['borra el recordatorio de comprar clavos', []]]) expect(p(text, { reminders }), text).toBeNull();
  });
  it('NEVER deletes projects, and unknown commands are null', () => {
    for (const text of ['borra el proyecto Casa Silva', 'elimina la obra Casa Silva', 'delete the project Casa Silva', 'elimina el cantiere Casa Silva', 'hola', '¿cuánto llevo gastado?', 'anota', 'agrega gasto', '']) expect(p(text, { activeProjectId: silva.id }), text).toBeNull();
    for (const bad of [null, undefined, 42, {}, []]) expect(p(bad)).toBeNull();
    expect(parseDirectVoiceAction('anota en bitácora que x')).toBeNull(); // no options at all
    expect(parseDirectVoiceAction('anota en bitácora que x', null)).toBeNull();
  });
  it('pure: the same command and state give the same result and nothing is changed', () => {
    const projects = deepFreeze([mk('Casa Silva')]);
    const reminders = deepFreeze([{ id: 'r1', text: 'Comprar clavos', dueDate: '', projectId: null, createdAt: 1, done: false }]);
    const a = parseDirectVoiceAction('agrega gasto de 25000 en cemento en Casa Silva', { projects, now: NOW, reminders });
    expect(parseDirectVoiceAction('agrega gasto de 25000 en cemento en Casa Silva', { projects, now: NOW, reminders })).toEqual(a);
    expect(a.projectId).toBe(projects[0].id);
  });
});

describe('applyCopilotAction + revertCopilotAction', () => {
  const state = () => ({ projects: PROJECTS, reminders: REMINDERS });
  const run = (action, extra = {}, st = state()) => applyCopilotAction(st, action, { now: NOW, ...extra });

  it('add_log: a normalized entry at the top of THAT project, the rest untouched (same references), input not mutated', () => {
    const withOld = mk('Casa Silva', { logbook: [{ id: 'old1', at: 5, text: 'Anterior' }] });
    const st = deepFreeze({ projects: [withOld, norte, bodega], reminders: REMINDERS });
    const out = applyCopilotAction(st, { type: 'add_log', projectId: withOld.id, text: 'Faltaron 4 sacos' }, { now: NOW });
    expect(out.ok).toBe(true);
    const [p0, p1, p2] = out.projects;
    expect(p0.logbook.map((e) => e.text)).toEqual(['Faltaron 4 sacos', 'Anterior']); // newest first, like the logbook screen
    expect(p0.logbook[0]).toMatchObject({ at: NOW, text: 'Faltaron 4 sacos' });
    expect(p0.logbook[0].id).toMatch(/^[a-z0-9]{4,24}$/);
    expect(normalizeLogbook([p0.logbook[0]])[0]).toEqual(p0.logbook[0]); // valid for the real schema
    expect(p0.updatedAt).toBe(NOW);
    expect(p1).toBe(norte);
    expect(p2).toBe(bodega);
    expect(out.reminders).toBe(REMINDERS);
    expect(out.summary).toMatch(/Casa Silva/);
    expect(out.summary).toMatch(/bit[aá]cora/i);
    expect(out.undoToken).toBeTruthy();
    expect(withOld.logbook).toHaveLength(1);
  });

  it('add_expense: the real expense record (normalizeExpenses + withProjectContext), on top, counted by the ledger', () => {
    const out = run({ type: 'add_expense', projectId: silva.id, amount: 25000, description: 'Cemento' });
    expect(out.ok).toBe(true);
    const e = out.projects[0].expenses[0];
    expect(e).toMatchObject({ amount: 25000, description: 'Cemento', category: 'other', at: NOW, projectId: silva.id, currency: 'CLP', date: dayOf(NOW) });
    expect(e.id).toMatch(/^[a-z0-9]{4,24}$/);
    expect(normalizeExpenses([e])[0]).toEqual(e); // valid for the real schema
    expect(expensesTotal(out.projects[0].expenses)).toBe(25000);
    expect(out.projects[0].updatedAt).toBe(NOW);
    expect(out.summary).toMatch(/25\.?000/);
    expect(silva.expenses).toHaveLength(0);
    const cat = run({ type: 'add_expense', projectId: silva.id, amount: '1.250,50', description: 'Clavos', category: 'material', supplier: 'Ferretería' });
    expect(cat.projects[0].expenses[0]).toMatchObject({ amount: 1250.5, category: 'material', supplier: 'Ferretería' });
  });

  it('a project can be reached by name (resolved here), or by the active one', () => {
    expect(run({ type: 'add_log', targetName: 'Casa Silva Norte', text: 'x' }).projects[1].logbook).toHaveLength(1);
    expect(run({ type: 'add_log', text: 'x' }, { activeProjectId: bodega.id }).projects[3].logbook).toHaveLength(1);
    expect(run({ type: 'add_expense', amount: 5, description: 'y' }, { activeProjectId: nunoa.id }).projects[2].expenses).toHaveLength(1);
  });

  it('round trip: revert restores the EXACT previous state (log, expense)', () => {
    for (const action of [{ type: 'add_log', projectId: silva.id, text: 'Nota' }, { type: 'add_expense', projectId: bodega.id, amount: 10, description: 'Clavos' }]) {
      const st = deepFreeze(JSON.parse(JSON.stringify({ projects: PROJECTS, reminders: REMINDERS })));
      const out = applyCopilotAction(st, action, { now: NOW });
      expect(out.ok).toBe(true);
      expect(out.projects).not.toEqual(st.projects);
      const back = revertCopilotAction({ projects: out.projects, reminders: out.reminders }, out.undoToken);
      expect(back.ok).toBe(true);
      expect(back.projects).toStrictEqual(st.projects);
      expect(back.reminders).toStrictEqual(st.reminders);
    }
  });
  it('undo keeps what changed AFTER the action (only the added record goes away)', () => {
    const out = run({ type: 'add_log', projectId: silva.id, text: 'Nota' });
    const later = out.projects.map((p) => (p.id === bodega.id ? { ...p, cityOrRegion: 'Temuco' } : p));
    const edited = later.map((p) => (p.id === silva.id ? { ...p, logbook: [{ id: 'zz99', at: 9, text: 'Posterior' }, ...p.logbook], updatedAt: NOW + 5 } : p));
    const back = revertCopilotAction({ projects: edited, reminders: out.reminders }, out.undoToken);
    expect(back.ok).toBe(true);
    expect(back.projects[3].cityOrRegion).toBe('Temuco');
    expect(back.projects[0].logbook.map((e) => e.text)).toEqual(['Posterior']);
    expect(back.projects[0].updatedAt).toBe(NOW + 5); // someone else touched it later: that stamp stays
  });

  it('add_reminder: general or on a project, validated; revert removes it', () => {
    const g = run({ type: 'add_reminder', projectId: null, text: 'Comprar cemento', dueDate: '2026-11-20' });
    expect(g.ok).toBe(true);
    expect(g.projects).toBe(PROJECTS); // a general reminder touches no project
    expect(g.reminders).toHaveLength(3);
    expect(g.reminders[2]).toMatchObject({ text: 'Comprar cemento', dueDate: '2026-11-20', projectId: null, createdAt: NOW, done: false });
    expect(g.reminders[2].id).toMatch(/^[a-z0-9]{4,24}$/);
    const onProject = run({ type: 'add_reminder', targetName: 'bodega', text: 'Llamar' });
    expect(onProject.reminders[2]).toMatchObject({ projectId: bodega.id, dueDate: '' });
    const back = revertCopilotAction({ projects: g.projects, reminders: g.reminders }, g.undoToken);
    expect(back.reminders).toStrictEqual(REMINDERS);
  });
  it('remove_reminder: removes it; revert puts it back in the same place', () => {
    const out = run({ type: 'remove_reminder', reminderId: 'r1' });
    expect(out.ok).toBe(true);
    expect(out.reminders.map((r) => r.id)).toEqual(['r2']);
    const back = revertCopilotAction({ projects: out.projects, reminders: out.reminders }, out.undoToken);
    expect(back.reminders).toStrictEqual(REMINDERS);
    expect(run({ type: 'remove_reminder', reminderId: 'nope' })).toMatchObject({ ok: false, reason: 'not_found' });
  });

  it('refuses without changing anything: amounts <= 0, empty text, unknown types, unknown or ambiguous projects', () => {
    const cases = [
      [{ type: 'add_expense', projectId: silva.id, amount: 0, description: 'x' }, 'invalid_action'],
      [{ type: 'add_expense', projectId: silva.id, amount: -5, description: 'x' }, 'invalid_action'],
      [{ type: 'add_expense', projectId: silva.id, amount: NaN, description: 'x' }, 'invalid_action'],
      [{ type: 'add_expense', projectId: silva.id, amount: Infinity, description: 'x' }, 'invalid_action'],
      [{ type: 'add_expense', projectId: silva.id, amount: 10, description: '   ' }, 'invalid_action'],
      [{ type: 'add_log', projectId: silva.id, text: '   ' }, 'invalid_action'],
      [{ type: 'delete_project', projectId: silva.id }, 'invalid_action'],
      [{ type: 'add_log', projectId: 'zzzzzz', text: 'x' }, 'not_found'],
      [{ type: 'add_log', targetName: 'inexistente', text: 'x' }, 'not_found'],
      [{ type: 'add_log', text: 'x' }, 'not_found'], // no name, no active project
      [{ type: 'add_log', targetName: 'silva', text: 'x' }, 'ambiguous'],
      [{ type: 'add_reminder', targetName: 'inexistente', text: 'x' }, 'not_found'],
      [null, 'invalid_action'],
      ['add_log', 'invalid_action'],
    ];
    for (const [action, reason] of cases) {
      const st = state();
      const out = applyCopilotAction(st, action, { now: NOW });
      expect(out, JSON.stringify(action)).toMatchObject({ ok: false, reason, undoToken: null });
      expect(out.projects).toBe(st.projects);
      expect(out.reminders).toBe(st.reminders);
    }
    expect(applyCopilotAction(state(), { type: 'add_log', targetName: 'silva', text: 'x' }, { now: NOW }).candidates).toEqual([silva, norte]);
    expect(run({ type: 'add_log', projectId: silva.id, text: 'x' }, { now: undefined })).toMatchObject({ ok: false, reason: 'invalid_now' });
    expect(applyCopilotAction(state(), { type: 'add_log', projectId: silva.id, text: 'x' })).toMatchObject({ ok: false, reason: 'invalid_now' });
  });

  it('a project at the limit of its list refuses (it never silently drops an old record)', () => {
    const full = mk('Llena', { logbook: Array.from({ length: LEDGER_LIMITS.logbook }, (_, i) => ({ id: `n${String(i).padStart(4, '0')}`, at: i + 1, text: `n${i}` })) });
    const out = applyCopilotAction({ projects: [full], reminders: [] }, { type: 'add_log', projectId: full.id, text: 'x' }, { now: NOW });
    expect(out).toMatchObject({ ok: false, reason: 'limit' });
    expect(out.projects[0].logbook).toHaveLength(LEDGER_LIMITS.logbook);
  });

  it('deterministic: same input, same output (ids included); two actions in the same millisecond get different ids', () => {
    const a = run({ type: 'add_log', projectId: silva.id, text: 'Nota' });
    const b = run({ type: 'add_log', projectId: silva.id, text: 'Nota' });
    expect(b).toEqual(a);
    const second = applyCopilotAction({ projects: a.projects, reminders: a.reminders }, { type: 'add_log', projectId: silva.id, text: 'Otra' }, { now: NOW });
    const ids = second.projects[0].logbook.map((e) => e.id);
    expect(new Set(ids).size).toBe(2);
  });

  it('junk state is tolerated', () => {
    const out = applyCopilotAction({ projects: null, reminders: 'x' }, { type: 'add_reminder', projectId: null, text: 'Hola' }, { now: NOW });
    expect(out.ok).toBe(true);
    expect(out.reminders).toHaveLength(1);
    expect(applyCopilotAction(null, { type: 'add_reminder', projectId: null, text: 'Hola' }, { now: NOW }).ok).toBe(true);
  });

  it('revert refuses bad or spent tokens', () => {
    const out = run({ type: 'add_log', projectId: silva.id, text: 'Nota' });
    const st = { projects: out.projects, reminders: out.reminders };
    for (const bad of [null, undefined, {}, 'x', 5, { v: 1, kind: 'weird' }, { v: 9, kind: 'add_log', projectId: silva.id, entryId: 'x' }]) expect(revertCopilotAction(st, bad), String(JSON.stringify(bad))).toMatchObject({ ok: false });
    const back = revertCopilotAction(st, out.undoToken);
    expect(back.ok).toBe(true);
    expect(revertCopilotAction({ projects: back.projects, reminders: back.reminders }, out.undoToken)).toMatchObject({ ok: false, reason: 'not_found' }); // already undone
    expect(JSON.parse(JSON.stringify(out.undoToken))).toEqual(out.undoToken); // a plain, storable token
  });

  it('END TO END: a reply with <CUBRAX_ACTION> -> extract -> apply -> undo; and a voice command -> apply', () => {
    const reply = 'Anoto eso.<CUBRAX_ACTION>{"type":"add_log","targetName":"bodega central","text":"Llegó el cemento"}</CUBRAX_ACTION>';
    const { action, cleanText } = extractProposedAction(reply);
    expect(cleanText).toBe('Anoto eso.');
    const done = run(action);
    expect(done.projects[3].logbook[0].text).toBe('Llegó el cemento');
    expect(revertCopilotAction({ projects: done.projects, reminders: done.reminders }, done.undoToken).projects).toStrictEqual(PROJECTS);

    const voice = parseDirectVoiceAction('agrega gasto de 25000 en cemento en Casa Silva', { projects: PROJECTS, now: NOW });
    const spent = run(voice);
    expect(expensesTotal(spent.projects[0].expenses)).toBe(25000);
  });

  it('it speaks the language of the request in its summary (es / it / en)', () => {
    expect(run({ type: 'add_log', projectId: silva.id, text: 'x' }, { lang: 'it' }).summary).toMatch(/diario/i);
    expect(run({ type: 'add_log', projectId: silva.id, text: 'x' }, { lang: 'en' }).summary).toMatch(/log/i);
  });
});

describe('purity of the module (source)', () => {
  it('no clock, randomness, network, storage or UI', () => {
    for (const forbidden of [/Date\.now/, /Math\.random/, /new Date\(\)/, /fetch\(/, /localStorage/, /sessionStorage/, /indexedDB/, /window\./, /document\./, /from 'react/, /from '\.\.\/components/, /gemini/i]) expect(src, String(forbidden)).not.toMatch(forbidden);
  });
  it('reuses the real constructors of the ledger instead of inventing records', () => {
    expect(src).toMatch(/import \{[^}]*normalizeExpenses[^}]*\} from '\.\/ledger\.js'/);
    expect(src).toMatch(/normalizeLogbook/);
    expect(src).toMatch(/withProjectContext/);
    expect(src).toMatch(/LEDGER_LIMITS/);
  });
});
