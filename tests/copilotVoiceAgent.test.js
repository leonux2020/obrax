// @vitest-environment happy-dom
// Lote 11C: (1) silent local comparison of the health of the projects (one short sentence), (2) `voiceMode`: Gemini answers in at most 2 short sentences to be listened to,
// (3) with Voice ON the chat sends the dictated question by itself when the recognition ends (never twice, never after a manual cancel, never with Voice OFF).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import AgentChat from '../src/components/AgentChat.jsx';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { CONSTRUCTION_GUARDRAIL, buildChatRequest, buildCopilotSystemPrompt, createGeminiCopilot, tryLocalCopilotAnswer } from '../src/lib/copilot.js';
import { saveVoicePrefs } from '../src/lib/copilotVoice.js';
import { computeProjectHealth } from '../src/lib/projectHealth.js';
import { newProject } from '../src/lib/projects.js';
import { geminiFetch, geminiReply, seedKey } from './helpers/gemini.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const NOW = new Date(2026, 10, 11, 12, 0, 0).getTime();
const mk = (name, extra = {}) => ({ ...newProject({ regionCode: 'CL', name, startDate: '2026-11-01', endDate: '2027-01-01', now: NOW }), ...extra });
const spend = (amount) => [{ id: 'e1ab', at: NOW - 1000, supplier: 'S', description: 'Cemento', category: 'material', amount }];
const ALFA = mk('Casa Alfa'); // no spending: 100
const BETA = mk('Casa Beta', { expenses: spend(5000) }); // spending with no payments: negative cash
const GAMA = mk('Casa Gama', { startDate: '2026-09-01', endDate: '2026-10-01', expenses: spend(5000) }); // negative cash + past its end date: the most urgent
const ALFA2 = mk('Casa Alfa Dos');
const score = (p) => computeProjectHealth(p, { now: NOW }).score;
const ask = (q, o = {}) => tryLocalCopilotAnswer(q, { project: null, projects: [ALFA, BETA, GAMA], now: NOW, lang: 'es', ...o });
const VOICE_LINE_OF = (text) => text.split('\n').find((l) => /^Modo voz:/.test(l)) ?? '';
const read = (rel) => readFileSync(resolve(process.cwd(), rel), 'utf8');

describe('the fixtures really differ in health (the engine is the judge, not this test)', () => {
  it('ALFA > BETA > GAMA, ALFA = ALFA2', () => {
    expect(score(ALFA)).toBeGreaterThan(score(BETA));
    expect(score(BETA)).toBeGreaterThan(score(GAMA));
    expect(score(ALFA)).toBe(score(ALFA2));
  });
});

describe('tryLocalCopilotAnswer: which project is healthiest / most urgent (one sentence, on the device)', () => {
  const oneSentence = (out) => {
    expect(out.handled).toBe(true);
    expect(out.source).toBe('local');
    expect(out.text).not.toContain('\n');
    expect(out.text.length).toBeLessThanOrEqual(170);
    expect((out.text.match(/[.!?](\s|$)/g) || []).length).toBe(1);
    return out.text;
  };

  it('best health, from the general menu (no open project): the winner first, why in a few words, no list of every project', () => {
    const text = oneSentence(ask('¿Cuál es el proyecto con mejor salud?'));
    expect(text.startsWith('Casa Alfa ')).toBe(true);
    expect(text).toMatch(/mejor salud/);
    expect(text).toContain(`al ${score(ALFA)} %`);
    expect(text).toMatch(/todavía sin gastos registrados/); // no spending yet: said like a person, never "con 0 % del presupuesto gastado"
    expect(text).not.toMatch(/0 %.*presupuesto|\/100/);
    expect(text).not.toContain('Casa Gama'); // never the whole table
    expect(oneSentence(ask('cuál obra está más saludable')).startsWith('Casa Alfa ')).toBe(true);
  });

  it('worst health / most urgent: the most urgent job first', () => {
    for (const q of ['peor salud', '¿qué obra es la más urgente?', '¿Cuál proyecto tiene la peor salud?']) {
      const text = oneSentence(ask(q));
      expect(text.startsWith('Casa Gama '), q).toBe(true);
      expect(text).toMatch(/urgente/);
      expect(text).toContain(`al ${score(GAMA)} %`);
    }
  });

  it('the percentage spent is the reason when the project has a budget', () => {
    const out = ask('¿Cuál es el proyecto con mejor salud?', { project: BETA, projects: [BETA, GAMA], budget: 10000 });
    expect(out.handled).toBe(true);
    expect(out.text).toMatch(/Casa Beta .* con el 50 % del presupuesto gastado\./);
    expect(out.text).not.toMatch(/\/100/);
  });

  it('answers in the language of the question: es / it / en', () => {
    const it = oneSentence(ask('qual è il cantiere con la migliore salute?'));
    expect(it.startsWith('Casa Alfa ')).toBe(true);
    expect(it).toMatch(/migliore salute/);
    expect(oneSentence(ask('quale cantiere è il più urgente?')).startsWith('Casa Gama ')).toBe(true);
    const en = oneSentence(ask('which is the healthiest project?'));
    expect(en.startsWith('Casa Alfa ')).toBe(true);
    expect(en).toMatch(/healthiest/);
    expect(en).toMatch(/at 100 % health, with no expenses recorded yet/);
    expect(it).toMatch(/al 100 %, ancora senza spese registrate/);
    const worst = oneSentence(ask('worst health project'));
    expect(worst.startsWith('Casa Gama ')).toBe(true);
    expect(worst).toMatch(/most urgent/);
  });

  it('a clear tie is said in one short sentence (the two jobs, the shared score)', () => {
    const tied = ask('¿Cuál es el proyecto con mejor salud?', { projects: [ALFA, ALFA2, GAMA] });
    const text = oneSentence(tied);
    expect(text).toMatch(/empate/i);
    expect(text).toContain('Casa Alfa');
    expect(text).toContain('Casa Alfa Dos');
    expect(text).toContain(`al ${score(ALFA)} %`);
    expect(oneSentence(ask('which is the healthiest project?', { projects: [ALFA, ALFA2], lang: 'en' }))).toMatch(/tie/i);
    expect(oneSentence(ask('qual è il cantiere con la migliore salute?', { projects: [ALFA, ALFA2] }))).toMatch(/Pareggio/);
  });

  it('only one open project: says so in one short sentence (the open one counts when `projects` is missing)', () => {
    expect(oneSentence(ask('¿Cuál es el proyecto con mejor salud?', { projects: [ALFA] }))).toMatch(/Solo hay una obra abierta: Casa Alfa/);
    expect(oneSentence(ask('which is the healthiest project?', { project: BETA, projects: undefined }))).toMatch(/only one open project: Casa Beta/);
    const closed = { ...GAMA, closedAt: NOW - 1000 };
    expect(oneSentence(ask('peor salud', { projects: [ALFA, closed] }))).toMatch(/Casa Alfa/); // a finished job is not compared
  });

  it('nothing to compare = not handled (it goes on as a normal question)', () => {
    expect(ask('¿Cuál es el proyecto con mejor salud?', { projects: [] }).handled).toBe(false);
    expect(ask('peor salud', { projects: undefined }).handled).toBe(false);
    expect(ask('peor salud', { projects: [{ ...GAMA, closedAt: NOW - 1 }] }).handled).toBe(false);
    expect(ask('peor salud', { projects: [null, 5, 'x'] }).handled).toBe(false);
  });

  it('the other shortcuts and bypasses are untouched', () => {
    expect(ask('¿Cuál es el proyecto con mejor salud?', { hasImage: true }).handled).toBe(false);
    expect(ask('¿Por qué la obra Casa Alfa tiene mejor salud?').handled).toBe(false); // "why" goes to Gemini
    expect(ask('Compara la salud de mis obras').handled).toBe(false);
    expect(ask('¿Cuánto me queda?', { project: ALFA }).handled).toBe(false);
    expect(ask('¿Cuánto me queda?').handled).toBe(false);
    const single = ask('¿cómo está la salud de la obra?', { project: BETA, projects: [ALFA, BETA, GAMA] });
    expect(single.text).toMatch(/^Salud de la obra: \d+ % \(/); // the open job's own health, as a percentage (never "80/100")
    expect(ask('¿cuánto llevo gastado?', { project: BETA, projects: [ALFA, BETA, GAMA] }).text).toMatch(/Gastado/);
  });

  it('the agent answers it on the device: a plain string, no key, no network, also without an open project', async () => {
    seedKey(null);
    const fetchImpl = vi.fn();
    const agent = createGeminiCopilot({ fetchImpl, getLocalScope: () => ({ project: null, projects: [ALFA, BETA, GAMA] }), now: () => NOW });
    const out = await agent('¿Cuál es el proyecto con mejor salud?', { lang: 'es' });
    expect(typeof out).toBe('string');
    expect(out.startsWith('Casa Alfa ')).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('it reuses the health engine (no formula of its own)', () => {
    const src = read('src/lib/copilot.js');
    expect(src).toMatch(/rankProjectsByUrgency/);
    expect(src).toMatch(/import \{[^}]*rankProjectsByUrgency[^}]*\} from '\.\/projectHealth\.js'/);
  });
});

describe('humane wording: no "X/100" anywhere, spending zero said like a person', () => {
  const NO_FRACTION = /\d\s*\/\s*100/;
  const questions = {
    best: ['¿Cuál es el proyecto con mejor salud?', 'qual è il cantiere con la migliore salute?', 'which is the healthiest project?'],
    worst: ['peor salud', 'quale cantiere è il più urgente?', 'worst health project'],
    own: ['¿cómo está la salud de la obra?', 'come sta la salute del cantiere?', 'how is the project health?'],
  };
  it('comparison and own health, in es / it / en, never contain a fraction over 100 (an engine score is a percentage)', () => {
    for (const group of Object.values(questions)) {
      for (const q of group) {
        const out = ask(q, { project: BETA, projects: [ALFA, BETA, GAMA] });
        expect(out.handled, q).toBe(true);
        expect(out.text, q).not.toMatch(NO_FRACTION);
        expect(out.text, q).toMatch(/\d+ %/);
      }
    }
  });
  it('the own health is about the job (obra / cantiere / project), in each language', () => {
    expect(ask('¿cómo está la salud de la obra?', { project: BETA }).text).toMatch(/^Salud de la obra: \d+ % \(/);
    expect(ask('come sta la salute del cantiere?', { project: BETA }).text).toMatch(/^Salute del cantiere: \d+ % \(/);
    expect(ask('how is the project health?', { project: BETA }).text).toMatch(/^Project health: \d+ % \(/);
  });
  it('zero spending: "todavía sin gastos registrados" / "ancora senza spese registrate" / "with no expenses recorded yet" (with or without a budget)', () => {
    expect(ask('mejor salud', { projects: [ALFA, BETA] }).text).toMatch(/, todavía sin gastos registrados\./);
    expect(ask('migliore salute', { projects: [ALFA, BETA] }).text).toMatch(/, ancora senza spese registrate\./);
    expect(ask('healthiest project', { projects: [ALFA, BETA] }).text).toMatch(/, with no expenses recorded yet\./);
    const withBudget = ask('mejor salud', { project: ALFA, projects: [ALFA, BETA], budget: 10000 }); // 0 % spent of a real budget
    expect(withBudget.text).toMatch(/todavía sin gastos registrados/);
    expect(withBudget.text).not.toMatch(/\b0 %/);
    expect(ask('peor salud', { projects: [ALFA, ALFA2] }).text).not.toMatch(/sin gastos/); // a tie says nothing about spending
  });
  it('a job that did spend keeps the percentage reason; one without a budget says how it stands against the next', () => {
    expect(ask('peor salud', { projects: [ALFA, BETA, GAMA] }).text).toMatch(/por debajo de Casa Beta/);
    expect(ask('which is the healthiest project?', { projects: [BETA, GAMA] }).text).toMatch(/ahead of Casa Gama/);
  });
});

describe('voiceMode: a short answer to be listened to (only in the request, only when it is on)', () => {
  const MARK = /m[aá]ximo 2 frases cortas/;
  beforeEach(() => seedKey());
  afterEach(() => seedKey(null));

  it('buildCopilotSystemPrompt: on adds the directive (silent maths, 2 short sentences, verdict first, no lists, detail only on request); off / absent adds nothing', () => {
    const on = buildCopilotSystemPrompt('<CUBRAX_DATA>{}</CUBRAX_DATA>', 'hola', { voiceMode: true }).at(-1).text;
    expect(on).toMatch(MARK);
    expect(on).toMatch(/en silencio/);
    expect(on).toMatch(/veredicto directo primero/);
    expect(on).toMatch(/sin listas/);
    expect(on).toMatch(/detalle solo si/);
    expect(on).toMatch(/colega de confianza/); // spoken, natural language
    expect(on).toMatch(/porcentajes en vez de fracciones/);
    expect(on).toMatch(/sin siglas ni símbolos técnicos/);
    expect(on).toContain('m²');
    expect(VOICE_LINE_OF(on).split('\n')).toHaveLength(1); // still ONE compact line
    expect(on).toContain(CONSTRUCTION_GUARDRAIL); // the rest of the prompt is still there
    const base = buildCopilotSystemPrompt('<CUBRAX_DATA>{}</CUBRAX_DATA>', 'hola');
    for (const off of [undefined, false, () => false, () => { throw new Error('boom'); }, 'yes', 1]) {
      expect(buildCopilotSystemPrompt('<CUBRAX_DATA>{}</CUBRAX_DATA>', 'hola', { voiceMode: off })).toEqual(base);
    }
    expect(base.at(-1).text).not.toMatch(MARK);
    expect(buildCopilotSystemPrompt('', 'hola', { voiceMode: () => true }).at(-1).text).toMatch(MARK); // a function is read at that moment
  });

  it('buildChatRequest carries it in the guarded and in the plain request, and only when on', () => {
    const text = (req) => req.systemInstruction.parts.map((p) => p.text).join('\n');
    expect(text(buildChatRequest({ question: 'hola', guard: true, voiceMode: true }))).toMatch(MARK);
    expect(text(buildChatRequest({ question: 'hola', guard: true, voiceMode: false }))).not.toMatch(MARK);
    expect(text(buildChatRequest({ question: 'hola', guard: true }))).not.toMatch(MARK);
    expect(text(buildChatRequest({ question: 'hola', voiceMode: true }))).toMatch(MARK);
    expect(text(buildChatRequest({ question: 'hola' }))).not.toMatch(MARK);
  });

  it('createGeminiCopilot: a boolean or a function read at EVERY question; the request to Gemini changes with it', async () => {
    const bodies = [];
    const fetchImpl = geminiFetch((url, init) => (bodies.push(JSON.stringify(JSON.parse(init.body).systemInstruction)), geminiReply('ok')));
    let voice = true;
    const live = createGeminiCopilot({ fetchImpl, getContext: () => 'D', voiceMode: () => voice });
    await live('¿Qué dosificación de mortero uso?', {});
    voice = false;
    await live('¿Qué dosificación de mortero uso?', {});
    expect(bodies[0]).toMatch(MARK);
    expect(bodies[1]).not.toMatch(MARK);
    await createGeminiCopilot({ fetchImpl, getContext: () => 'D', voiceMode: true })('hola', {});
    await createGeminiCopilot({ fetchImpl, getContext: () => 'D', voiceMode: false })('hola', {});
    await createGeminiCopilot({ fetchImpl, getContext: () => 'D' })('hola', {});
    await createGeminiCopilot({ fetchImpl, getContext: () => 'D', voiceMode: () => { throw new Error('boom'); } })('hola', {});
    expect(bodies[2]).toMatch(MARK);
    for (const b of bodies.slice(3)) expect(b).not.toMatch(MARK);
  });

  it('App.jsx: the voice preference feeds it, and the local scope also carries the projects without an open job', () => {
    const app = read('src/App.jsx');
    expect(app).toContain('voiceMode: () => loadVoicePrefs().voiceEnabled');
    expect(app).toMatch(/getLocalScope: \(\) => \(copilotScope\.current\?\.active \? \{ project: copilotScope\.current\.active, projects: copilotScope\.current\.projects, reminders: copilotScope\.current\.reminders \} : \{ project: null, projects: copilotScope\.current\?\.projects \?\? \[\], reminders: copilotScope\.current\?\.reminders \?\? \[\] \}\)/);
  });
});

describe('AgentChat: with Voice ON the dictated question is sent when the recognition ends', () => {
  let host;
  let root;
  let rec;
  let asked;
  const q = (id) => host.querySelector(`[data-testid="${id}"]`);
  const settle = (ms = 0) => act(async () => new Promise((r) => setTimeout(r, ms)));
  class FakeRec {
    constructor() {
      rec = this;
    }
    start() {
      this.onaudiostart?.();
    }
    stop() {
      this.onend?.();
    }
    abort() {}
    say(text) {
      this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] });
    }
  }
  const reply = async (text) => (asked.push(text), 'ok');
  const draw = (r = reply) => act(async () => root.render(React.createElement(I18nProvider, { lang: 'es', regionCode: 'CL' }, React.createElement(AgentChat, { reply: r }))));
  const tap = async (el) => {
    await act(async () => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await settle(5);
  };
  const type = async (text) => {
    const input = q('agent-input');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, text);
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
  };
  const speak = async (text) => {
    await tap(q('agent-mic'));
    await act(async () => rec.say(text));
  };
  const endNaturally = async () => {
    await act(async () => rec.onend?.());
    await settle(20);
  };
  beforeEach(() => {
    localStorage.clear();
    asked = [];
    window.SpeechRecognition = FakeRec;
    window.speechSynthesis = { speak: vi.fn(), cancel: vi.fn(), getVoices: vi.fn(() => []) };
    window.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete window.SpeechRecognition;
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;
    localStorage.clear();
  });
  const voice = (on) => saveVoicePrefs({ voiceEnabled: on, tone: 'friendly', accent: 'auto' });

  it('Voice ON: when the recognition ends with words, the question goes by itself, once, and the field is cleared', async () => {
    voice(true);
    await draw();
    await speak('cuánto he gastado esta semana');
    expect(asked).toEqual([]); // still listening: nothing yet
    await endNaturally();
    expect(asked).toEqual(['cuánto he gastado esta semana.']);
    expect(q('agent-input').value).toBe('');
    expect(host.querySelectorAll('[data-role="user"]')).toHaveLength(1);
    expect(host.querySelectorAll('[data-role="agent"]')).toHaveLength(1);
  });

  it('Voice ON: text typed before the dictation travels with it (what the field holds is what is sent)', async () => {
    voice(true);
    await draw();
    await type('Casa Norte:');
    await speak('qué falta');
    await endNaturally();
    expect(asked).toEqual(['Casa Norte: qué falta.']);
  });

  it('Voice OFF: the dictated text stays in the field for review, nothing is sent', async () => {
    voice(false);
    await draw();
    await speak('cuánto he gastado esta semana');
    await endNaturally();
    await settle(30);
    expect(asked).toEqual([]);
    expect(q('agent-input').value).toMatch(/cuánto he gastado esta semana/);
    expect(q('agent-send').disabled).toBe(false);
  });

  it('Voice ON: tapping the microphone again to cancel does NOT send (the words stay in the field)', async () => {
    voice(true);
    await draw();
    await speak('borra todo');
    await tap(q('agent-mic')); // manual stop = cancel
    await settle(30);
    expect(asked).toEqual([]);
    expect(q('agent-input').value).toMatch(/borra todo/);
    // the user can still review and send it by hand
    await act(async () => q('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await settle(20);
    expect(asked).toHaveLength(1);
  });

  it('Voice ON: silence (the recognition ends with no words) sends nothing, not even text that was already typed', async () => {
    voice(true);
    await draw();
    await type('texto que ya estaba');
    await tap(q('agent-mic'));
    await endNaturally(); // no `say`
    expect(asked).toEqual([]);
    expect(q('agent-input').value).toBe('texto que ya estaba');
  });

  it('closing the panel before the end does NOT send', async () => {
    voice(true);
    await draw();
    await speak('mensaje a medias');
    await act(async () => root.unmount());
    await settle(30);
    expect(asked).toEqual([]);
    root = createRoot(host); // (so afterEach has a root to unmount)
  });

  it('never twice for the same dictation, and each new dictation sends exactly once; turning Voice OFF in the middle respects the new choice', async () => {
    voice(true);
    await draw();
    await speak('primera pregunta');
    await endNaturally();
    await settle(40);
    expect(asked).toHaveLength(1);
    await act(async () => rec.onend?.()); // a late, repeated end event
    await draw(); // re-render
    await settle(40);
    expect(asked).toHaveLength(1);
    await speak('segunda pregunta');
    await endNaturally();
    expect(asked).toEqual(['primera pregunta.', 'segunda pregunta.']);
    await speak('tercera pregunta');
    await tap(q('agent-voice')); // Voice OFF while listening
    await endNaturally();
    await settle(30);
    expect(asked).toHaveLength(2);
    expect(q('agent-input').value).toMatch(/tercera pregunta/);
  });

  it('source: the chat reads the preference when the recognition ends (no new dictionary keys, no change to the streaming or the actions)', () => {
    const chat = read('src/components/AgentChat.jsx');
    expect(chat).toMatch(/prefsRef\.current\.voiceEnabled/);
    expect(chat).toMatch(/cancelled/);
  });
});
