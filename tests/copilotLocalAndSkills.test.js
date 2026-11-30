// Lote 10A: (1) the instant local answer of the Copilot (no network, no key, no Gemini) for the direct metrics of the open job; (2) the construction guardrail and
// the ONE micro-skill that travels with each question that does go to Gemini.
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { COPILOT_SYSTEM_PROMPT, CONSTRUCTION_GUARDRAIL, COPILOT_SKILLS, buildChatRequest, buildCopilotSystemPrompt, createGeminiCopilot, selectConstructionSkill, tryLocalCopilotAnswer } from '../src/lib/copilot.js';
import { buildCopilotContext } from '../src/lib/copilotContext.js';
import { computeBurnRate, computeProjectHealth } from '../src/lib/projectHealth.js';
import { expensesTotal } from '../src/lib/ledger.js';
import { newProject } from '../src/lib/projects.js';
import { geminiFetch, geminiReply, seedKey } from './helpers/gemini.js';

const NOW = Date.UTC(2026, 10, 11, 12);
const BUDGET = 10000;
const job = (over = {}) => ({
  ...newProject({ regionCode: 'CL', name: 'Casa Norte', client: 'Ana Pérez', startDate: '2026-11-01', endDate: '2026-12-01', now: NOW }),
  payments: [{ id: 'p1', at: NOW - 86_400_000, amount: 4000, method: 'transfer', note: 'anticipo' }],
  expenses: [
    { id: 'e1', at: NOW - 3_600_000, supplier: 'Ferretería Sur', description: 'Cemento', category: 'material', amount: 2500 },
    { id: 'e2', at: NOW - 7_200_000, supplier: 'Ferretería Sur', description: 'Arena', category: 'material', amount: 500 },
  ],
  ...over,
});
const ask = (q, extra = {}) => tryLocalCopilotAnswer(q, { project: job(), projects: [job()], budget: BUDGET, now: NOW, ...extra });
const lines = (r) => r.text.split('\n');
const src = readFileSync(resolve(process.cwd(), 'src/lib/copilot.js'), 'utf8');

describe('tryLocalCopilotAnswer: direct metrics of the open job, answered on the device', () => {
  it('spent so far: the ledger figure, formatted in the market money, in 3 lines, source local', () => {
    for (const q of ['¿Cuánto llevo gastado?', 'cuanto he gastado en total', 'Gasto acumulado de la obra']) {
      const r = ask(q);
      expect(r).toMatchObject({ handled: true, source: 'local' });
      expect(lines(r)).toHaveLength(3);
      expect(lines(r)[0]).toMatch(/3\.000/); // expensesTotal = 2500 + 500, CLP: thousands with a dot
      expect(lines(r)[0]).toMatch(/\$/);
      expect(lines(r)[0]).toMatch(/30 ?%/); // 3000 of 10000
    }
    expect(expensesTotal(job().expenses)).toBe(3000);
  });

  it('budget left: budget minus spent, first line; an overrun says so instead of a negative number', () => {
    const r = ask('¿Cuánto presupuesto queda?');
    expect(r.handled).toBe(true);
    expect(lines(r)[0]).toMatch(/10\.000/);
    expect(lines(r)[0]).toMatch(/7\.000/);
    const over = ask('¿Cuánto presupuesto me queda?', { budget: 2000 });
    expect(lines(over)[0]).toMatch(/1\.000/);
    expect(lines(over)[0]).not.toMatch(/-/);
    expect(lines(over)[0]).toMatch(/excedid/i);
  });

  it('health: the score and status of computeProjectHealth, not a recomputation', () => {
    const health = computeProjectHealth(job(), { budget: BUDGET, now: NOW });
    for (const q of ['¿Cómo está la salud de esta obra?', 'estado de la obra', 'urgencia del proyecto']) {
      const r = ask(q);
      expect(r).toMatchObject({ handled: true, source: 'local' });
      expect(lines(r)[0]).toContain(`${health.score}/100`);
      expect(lines(r).length).toBeGreaterThanOrEqual(3);
      expect(lines(r).length).toBeLessThanOrEqual(4);
    }
  });

  it('burn rate / days of budget: the figures of computeBurnRate', () => {
    const burn = computeBurnRate(job(), { budget: BUDGET, now: NOW });
    expect(burn.daysToBudgetZero).toBeGreaterThan(0);
    for (const q of ['¿Cuál es mi ritmo de gasto?', '¿Cuántos días de presupuesto me quedan?']) {
      const r = ask(q);
      expect(r.handled).toBe(true);
      expect(lines(r)[0]).toContain(String(burn.daysToBudgetZero));
      expect(lines(r)[0]).toMatch(/300/); // the daily burn
    }
    const gone = ask('ritmo de gasto', { budget: 2000 });
    expect(lines(gone)[0]).toMatch(/agotado/i);
  });

  it('several metrics in one question: up to 4 lines, the asked ones first', () => {
    const r = ask('¿Cuánto llevo gastado y cómo está la salud de la obra?');
    expect(r.handled).toBe(true);
    expect(lines(r)).toHaveLength(4);
    expect(lines(r)[0]).toMatch(/3\.000/);
    expect(lines(r)[1]).toMatch(/\/100/);
  });

  it('without a valid budget the answer says what is missing instead of inventing a figure', () => {
    const r = ask('¿Cuánto presupuesto queda?', { budget: null });
    expect(r.handled).toBe(true);
    expect(lines(r)[0]).toMatch(/falta|sin presupuesto/i);
    const spent = ask('¿Cuánto llevo gastado?', { budget: null });
    expect(lines(spent)[0]).toMatch(/3\.000/); // the spending needs no budget
    expect(lines(spent)[0]).not.toMatch(/NaN|undefined|null/);
  });

  it('answers in the language of the panel (es / en / it; the rest in English)', () => {
    expect(ask('how much have I spent so far?', { lang: 'en' }).text).toMatch(/Spent/);
    expect(ask('quanto ho speso finora?', { lang: 'it' }).text).toMatch(/Speso/);
    expect(ask('¿Cuánto llevo gastado?', { lang: 'es' }).text).toMatch(/Gastado/);
    expect(ask('how much have I spent so far?', { lang: 'de' }).text).toMatch(/Spent/);
  });

  it('BYPASS: a photo, open questions, other jobs, specific categories and anything long go on to Gemini', () => {
    const passes = [
      ['¿Cuánto llevo gastado?', { hasImage: true }],
      ['Analiza por qué se me fue el gasto', {}],
      ['Redacta un mensaje al cliente con el gasto acumulado', {}],
      ['¿Por qué estoy gastando tanto?', {}],
      ['Compara el gasto de todas las obras de la cartera', {}],
      ['¿Cuánto he gastado en cemento?', {}],
      ['¿Cuánto me falta por cobrar?', {}],
      ['¿Cuál es el margen de la obra?', {}],
      ['¿Cuánto me queda?', {}], // ambiguous (cash or budget?): not a direct metric
      ['hola', {}],
      ['¿Qué opinas del clima para hormigonar?', {}],
      [`¿Cuánto llevo gastado? ${'x'.repeat(200)}`, {}],
    ];
    for (const [q, extra] of passes) expect(ask(q, extra), q).toEqual({ handled: false });
  });

  it('BYPASS: no open job (or one that is not a project) and junk input never throw', () => {
    for (const project of [null, undefined, {}, 'x', 5, []]) expect(ask('¿Cuánto llevo gastado?', { project }), String(project)).toEqual({ handled: false });
    for (const q of [null, undefined, '', '   ', 42, {}, [], NaN]) expect(tryLocalCopilotAnswer(q, { project: job(), budget: BUDGET, now: NOW })).toEqual({ handled: false });
    expect(tryLocalCopilotAnswer('¿Cuánto llevo gastado?')).toEqual({ handled: false });
    expect(tryLocalCopilotAnswer('¿Cuánto llevo gastado?', null)).toEqual({ handled: false });
    for (const budget of [NaN, -5, 'x', Infinity]) expect(ask('¿Cuánto llevo gastado?', { budget }).text).not.toMatch(/NaN|Infinity|undefined/);
  });

  it('is pure: the project is not modified and the same input gives the same answer', () => {
    const p = Object.freeze({ ...job(), expenses: Object.freeze(job().expenses.map((e) => Object.freeze({ ...e }))) });
    const a = tryLocalCopilotAnswer('¿Cuánto llevo gastado?', { project: p, budget: BUDGET, now: NOW });
    expect(tryLocalCopilotAnswer('¿Cuánto llevo gastado?', { project: p, budget: BUDGET, now: NOW })).toEqual(a);
  });

  it('reuses the engines of the app instead of recalculating (source)', () => {
    expect(src).toMatch(/import \{[^}]*computeBurnRate[^}]*computeProjectHealth[^}]*\} from '\.\/projectHealth\.js'/);
    expect(src).toMatch(/import \{[^}]*expensesTotal[^}]*\} from '\.\/ledger\.js'/);
    expect(src).toMatch(/expensesTotal\(/);
    expect(src).toMatch(/computeProjectHealth\(/);
  });
});

describe('selectConstructionSkill: ONE micro-skill by keywords', () => {
  const pick = (q, o) => selectConstructionSkill(q, o);
  it('cubicacion', () => {
    for (const q of ['¿Cuántos m2 de pintura necesito?', 'volumen en m³ de hormigón', 'dosificación del mortero', 'cuánto cemento y ladrillo, con merma']) expect(pick(q), q).toBe('cubicacion');
  });
  it('finanzas', () => {
    for (const q of ['¿Cómo va el margen?', 'hay sobrecosto en el presupuesto', 'registra el adelanto y la boleta', 'precio y gasto de la caja']) expect(pick(q), q).toBe('finanzas');
  });
  it('terreno (keywords, or any photo)', () => {
    for (const q of ['profundidad de excavación segura', 'instalación eléctrica en altura', 'humedad y grieta en el muro', 'qué EPP uso']) expect(pick(q), q).toBe('terreno');
    expect(pick('¿Qué ves?', { hasImage: true })).toBe('terreno');
    expect(pick('', { hasImage: true })).toBe('terreno');
    expect(pick('presupuesto y precio', { hasImage: true })).toBe('terreno'); // the photo wins
  });
  it('logistica', () => {
    for (const q of ['tamaño de la cuadrilla', 'rendimiento diario', 'cronograma y plazo', 'cuándo hago la compra, hay sobrante']) expect(pick(q, {}), q).toBe('logistica');
  });
  it('accents and case do not matter; the best match wins; a tie goes to the first skill', () => {
    expect(pick('HORMIGON')).toBe('cubicacion');
    expect(pick('Excavacion')).toBe('terreno');
    expect(pick('presupuesto, margen y precio del cemento')).toBe('finanzas'); // 3 vs 1
    expect(pick('cemento y precio')).toBe('cubicacion'); // 1 vs 1: order of the skills
  });
  it('no keyword, junk or empty: no skill (the guardrail travels alone)', () => {
    for (const q of ['hola', '', '   ', null, undefined, 42, {}, 'dame un consejo']) expect(pick(q), String(q)).toBeNull();
    expect(pick()).toBeNull();
  });
  it('the 4 skills are short and distinct', () => {
    expect(Object.keys(COPILOT_SKILLS).sort()).toEqual(['cubicacion', 'finanzas', 'logistica', 'terreno']);
    for (const text of Object.values(COPILOT_SKILLS)) expect(text.split(/\s+/).length).toBeLessThanOrEqual(60);
    expect(new Set(Object.values(COPILOT_SKILLS)).size).toBe(4);
  });
});

describe('the guardrail and buildCopilotSystemPrompt', () => {
  const words = (s) => s.trim().split(/\s+/).length;
  it('the guardrail is short (~60 words), construction-only, Chile / Italy, one-line refusal that redirects to the job', () => {
    expect(words(CONSTRUCTION_GUARDRAIL)).toBeGreaterThanOrEqual(40);
    expect(words(CONSTRUCTION_GUARDRAIL)).toBeLessThanOrEqual(75);
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/construcci[oó]n/i);
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/cubicaci[oó]n/i);
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/Chile/);
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/Italia/);
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/ajen[oa]/i);
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/una (sola )?l[ií]nea/i);
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/obra/);
  });

  it('parts: the base prompt, the data, then the guardrail + exactly ONE skill', () => {
    const parts = buildCopilotSystemPrompt('<CUBRAX_DATA>{}</CUBRAX_DATA>', 'dosificación del mortero');
    expect(parts[0].text).toBe(COPILOT_SYSTEM_PROMPT);
    expect(parts[1].text).toBe('<CUBRAX_DATA>{}</CUBRAX_DATA>');
    expect(parts).toHaveLength(3);
    expect(parts[2].text).toContain(CONSTRUCTION_GUARDRAIL);
    expect(parts[2].text).toContain(COPILOT_SKILLS.cubicacion);
    expect(parts.map((p) => p.text).join('\n').match(/\[SKILL /g)).toHaveLength(1);
    for (const other of ['finanzas', 'terreno', 'logistica']) expect(parts[2].text).not.toContain(COPILOT_SKILLS[other]);
  });

  it('every topic injects its own skill and never two; a photo injects terreno; no match injects none', () => {
    const skillsIn = (parts) => Object.keys(COPILOT_SKILLS).filter((k) => parts.some((p) => p.text.includes(COPILOT_SKILLS[k])));
    expect(skillsIn(buildCopilotSystemPrompt('', 'precio del cemento y margen'))).toEqual(['finanzas']);
    expect(skillsIn(buildCopilotSystemPrompt('', 'tamaño de la cuadrilla'))).toEqual(['logistica']);
    expect(skillsIn(buildCopilotSystemPrompt('', 'revisa la grieta'))).toEqual(['terreno']);
    expect(skillsIn(buildCopilotSystemPrompt('', '¿Qué ves?', { hasImage: true }))).toEqual(['terreno']);
    const none = buildCopilotSystemPrompt('', 'hola');
    expect(skillsIn(none)).toEqual([]);
    expect(none.at(-1).text).toBe(CONSTRUCTION_GUARDRAIL);
    expect(none).toHaveLength(2); // no empty data part
  });

  it('buildChatRequest: unchanged by default, with `guard` it uses the guarded system (and a photo is detected)', () => {
    const plain = buildChatRequest({ question: 'dosificación del mortero', context: 'D' });
    expect(plain.systemInstruction.parts).toHaveLength(2);
    expect(plain.systemInstruction.parts[0].text).toBe(COPILOT_SYSTEM_PROMPT);
    const guarded = buildChatRequest({ question: 'dosificación del mortero', context: 'D', guard: true });
    expect(guarded.systemInstruction.parts).toHaveLength(3);
    expect(guarded.systemInstruction.parts[2].text).toContain(COPILOT_SKILLS.cubicacion);
    const photo = buildChatRequest({ question: '¿Qué ves?', context: 'D', guard: true, image: { mime: 'image/jpeg', data: 'AAAA' } });
    expect(photo.systemInstruction.parts[2].text).toContain(COPILOT_SKILLS.terreno);
  });
});

describe('createGeminiCopilot: the shortcut and the guarded request', () => {
  beforeEach(() => seedKey());
  const DATA_URL = 'data:image/jpeg;base64,AAAA';
  const agent = (opts = {}) => {
    const calls = [];
    const fetchImpl = geminiFetch((url, init) => {
      calls.push(JSON.parse(init.body));
      return geminiReply('respuesta de Gemini');
    });
    const getContext = () => buildCopilotContext({ projects: [job()], active: job(), view: 'project', now: NOW });
    const getLocalScope = () => ({ project: job(), projects: [job()], budget: BUDGET });
    return { calls, ask: createGeminiCopilot({ fetchImpl, getContext, getLocalScope, now: () => NOW, ...opts }) };
  };

  it('a direct metric is answered locally: no request, and no key is needed either', async () => {
    const { calls, ask } = agent();
    expect(await ask('¿Cuánto llevo gastado?', { lang: 'es' })).toMatch(/3\.000/);
    expect(await ask('¿Cómo está la salud de esta obra?', { lang: 'es' })).toMatch(/\/100/);
    seedKey(null);
    expect(await ask('¿Cuánto presupuesto queda?', { lang: 'es' })).toMatch(/7\.000/);
    expect(calls).toHaveLength(0);
  });

  it('an open question goes to Gemini with the guardrail and exactly one micro-skill', async () => {
    const { calls, ask } = agent();
    expect(await ask('¿Qué dosificación de mortero uso para el muro?', { lang: 'es' })).toBe('respuesta de Gemini');
    expect(calls).toHaveLength(1);
    const parts = calls[0].systemInstruction.parts;
    expect(parts[0].text).toBe(COPILOT_SYSTEM_PROMPT);
    expect(parts[1].text).toContain('Casa Norte');
    expect(parts.at(-1).text).toContain(CONSTRUCTION_GUARDRAIL);
    expect(JSON.stringify(calls[0]).match(/\[SKILL /g)).toHaveLength(1);
    expect(parts.at(-1).text).toContain(COPILOT_SKILLS.cubicacion);
  });

  it('a metric question WITH a photo is never shortcut: it goes to Gemini with the terreno skill', async () => {
    const { calls, ask } = agent();
    expect(await ask('¿Cuánto llevo gastado?', { lang: 'es', image: DATA_URL })).toBe('respuesta de Gemini');
    expect(calls).toHaveLength(1);
    expect(calls[0].systemInstruction.parts.at(-1).text).toContain(COPILOT_SKILLS.terreno);
  });

  it('a metric question with no open job goes to Gemini (the shortcut needs a job)', async () => {
    const { calls, ask } = agent({ getLocalScope: () => null });
    await ask('¿Cuánto llevo gastado?', { lang: 'es' });
    expect(calls).toHaveLength(1);
  });

  it('a scope that throws never breaks the question (silent healing: it goes to Gemini)', async () => {
    const { calls, ask } = agent({ getLocalScope: () => { throw new Error('boom'); } });
    expect(await ask('¿Cuánto llevo gastado?', { lang: 'es' })).toBe('respuesta de Gemini');
    expect(calls).toHaveLength(1);
  });

  it('App.jsx gives the agent the open job as its local scope (and nothing when there is none)', () => {
    const app = readFileSync(resolve(process.cwd(), 'src/App.jsx'), 'utf8');
    expect(app).toMatch(/createGeminiCopilot\(\{[^\n]*getLocalScope: \(\) => \(copilotScope\.current\?\.active \? \{ project: copilotScope\.current\.active/);
  });

  it('without `getLocalScope` the agent behaves exactly as before (no shortcut, same system parts)', async () => {
    const calls = [];
    const fetchImpl = geminiFetch((url, init) => {
      calls.push(JSON.parse(init.body));
      return geminiReply('ok');
    });
    const run = createGeminiCopilot({ fetchImpl, getContext: () => 'DATA' });
    await run('¿Cuánto llevo gastado?', {});
    expect(calls).toHaveLength(1);
    expect(calls[0].systemInstruction.parts[0].text).toBe(COPILOT_SYSTEM_PROMPT);
  });
});
