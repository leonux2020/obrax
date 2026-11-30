// @vitest-environment happy-dom
// Lote 11B: the safe actions of the Copilot, end to end. A clear command (or a <CUBRAX_ACTION> block of Gemini) becomes a PROPOSAL with a one-tap card; nothing is written until
// "Confirmar"; "Deshacer" restores the exact previous state; "Cancelar" touches nothing; the reminders live in localStorage (`cubrax.reminders`).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import App from '../src/App.jsx';
import AgentChat, { CopilotActionsContext } from '../src/components/AgentChat.jsx';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { applyCopilotAction, revertCopilotAction } from '../src/lib/copilotActions.js';
import { CONSTRUCTION_GUARDRAIL, buildCopilotSystemPrompt, createGeminiCopilot, hideActionTag, normalizeReply } from '../src/lib/copilot.js';
import { saveVoicePrefs } from '../src/lib/copilotVoice.js';
import { DICT } from '../src/lib/dict.js';
import { newProject } from '../src/lib/projects.js';
import { projectStore } from '../src/lib/projectStore.js';
import { q, flush, click, createHost, createProjectViaDraft } from './helpers/appHarness.js';
import { geminiFetch, geminiReply, seedKey } from './helpers/gemini.js';
import { setViewport, DESKTOP, PHONE } from './helpers/viewport.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const NOW = new Date(2026, 10, 11, 12, 0, 0).getTime();
const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    Object.values(o).forEach(deepFreeze);
  }
  return o;
};
const mk = (name) => newProject({ regionCode: 'CL', name, client: 'Cliente', now: NOW });
const silva = mk('Casa Silva');
const norte = mk('Casa Silva Norte');
const read = (rel) => readFileSync(resolve(process.cwd(), rel), 'utf8');
const enc = new TextEncoder();
const evt = (text) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\r\n\r\n`;
const sse = (chunks) => {
  let i = 0;
  const body = new ReadableStream({ pull: (c) => (i < chunks.length ? c.enqueue(enc.encode(chunks[i++])) : c.close()) });
  return { ok: true, status: 200, headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : null) }, body, json: async () => { throw new Error('not json'); } };
};
const BLOCK = (o) => `<CUBRAX_ACTION>${JSON.stringify(o)}</CUBRAX_ACTION>`;

// ---- 1. the agent: local proposals and Gemini's block --------------------------------------------------------------------------------------------
describe('copilot.js: proposals (never applied by the agent)', () => {
  beforeEach(() => seedKey(null));
  afterEach(() => seedKey(null));
  const scope = (extra = {}) => ({ projects: [silva, norte], reminders: [], activeProjectId: silva.id, ...extra });
  const agent = (o = {}) => createGeminiCopilot({ fetchImpl: vi.fn(), getActionScope: () => scope(), now: () => NOW, ...o });

  it('a clear command is proposed on the device: instantly, without key or network, and nothing is mutated', async () => {
    const fetchImpl = vi.fn();
    const frozen = deepFreeze(scope());
    const ask = agent({ fetchImpl, getActionScope: () => frozen });
    const out = await ask('anota en la bitácora de Casa Silva Norte que faltaron 4 sacos', { lang: 'es' });
    expect(out).toMatchObject({ source: 'local', proposedAction: { type: 'add_log', projectId: norte.id, text: 'faltaron 4 sacos' }, preview: { project: 'Casa Silva Norte' } });
    expect(typeof out.text).toBe('string');
    expect(out.text.length).toBeGreaterThan(5);
    expect(out.text).not.toMatch(/[<>]/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(frozen.projects[1].logbook).toHaveLength(0);
  });

  it('expense and reminder commands; the active project is the default for log / expense, a reminder is general', async () => {
    const ask = agent();
    const spent = await ask('agrega gasto de 25000 en cemento', { lang: 'es' });
    expect(spent.proposedAction).toEqual({ type: 'add_expense', projectId: silva.id, amount: 25000, description: 'cemento' });
    expect(spent.preview).toMatchObject({ project: 'Casa Silva' });
    expect(spent.preview.amount).toContain('25.000');
    const rem = await agent({ getActionScope: () => scope({ activeProjectId: null }) })('recuérdame comprar clavos mañana', { lang: 'es' });
    expect(rem.proposedAction).toMatchObject({ type: 'add_reminder', projectId: null, text: 'comprar clavos' });
    expect(rem.proposedAction.dueDate).toMatch(/^2026-11-12$/);
    const drop = await agent({ getActionScope: () => scope({ reminders: [{ id: 'r1', text: 'Comprar clavos', dueDate: '', projectId: null, createdAt: 1, done: false }] }) })('borra el recordatorio de comprar clavos', {});
    expect(drop.proposedAction).toEqual({ type: 'remove_reminder', reminderId: 'r1' });
    expect(drop.preview.reminder).toBe('Comprar clavos');
  });

  it('the text of the proposal speaks the language of the question', async () => {
    const ask = agent();
    expect((await ask('annota nel diario di Casa Silva che sono mancati 4 sacchi', { lang: 'es' })).text).toMatch(/Proposta/);
    expect((await ask('remind me to call the foreman tomorrow', { lang: 'es' })).text).toMatch(/Proposal/);
    expect((await ask('anota en la bitácora que llegó el cemento', { lang: 'en' })).text).toMatch(/Propuesta/);
  });

  it('with the scope of the open job only (getLocalScope) it works too; without any scope nothing is proposed', async () => {
    const viaLocal = createGeminiCopilot({ fetchImpl: vi.fn(), getLocalScope: () => ({ project: silva, projects: [silva] }), now: () => NOW });
    expect((await viaLocal('anota en la bitácora que llegó el cemento', {})).proposedAction).toMatchObject({ type: 'add_log', projectId: silva.id });
    const none = createGeminiCopilot({ fetchImpl: vi.fn(), now: () => NOW });
    await expect(none('anota en la bitácora que llegó el cemento', {})).rejects.toMatchObject({ code: 'no_key' }); // goes on to Gemini (and has no key)
    const broken = createGeminiCopilot({ fetchImpl: vi.fn(), getActionScope: () => { throw new Error('boom'); }, now: () => NOW });
    await expect(broken('anota en la bitácora que llegó el cemento', {})).rejects.toMatchObject({ code: 'no_key' });
  });

  it('unknown, ambiguous or incomplete commands are NOT proposed: they go on to Gemini like any question', async () => {
    const ask = agent();
    for (const text of ['anota en la bitácora de Silva que faltan sacos', 'anota en la bitácora de Casa Inexistente que faltan sacos', 'agrega gasto de 0 en cemento', 'agrega gasto en cemento', 'borra el proyecto Casa Silva']) {
      await expect(ask(text, {}), text).rejects.toMatchObject({ code: 'no_key' });
    }
  });

  it('the direct metrics keep answering as a plain string', async () => {
    const withSpend = { ...silva, expenses: [{ id: 'e1ab', at: NOW - 1000, supplier: 'S', description: 'Cemento', category: 'material', amount: 3000 }] };
    const ask = createGeminiCopilot({ fetchImpl: vi.fn(), getLocalScope: () => ({ project: withSpend, projects: [withSpend], budget: 10000 }), now: () => NOW });
    const out = await ask('¿cuánto llevo gastado?', { lang: 'es' });
    expect(typeof out).toBe('string');
    expect(out).toMatch(/Gastado/);
  });

  it('Gemini: a valid <CUBRAX_ACTION> is hidden from the text and attached as the proposal (the system prompt asks for it)', async () => {
    seedKey();
    const calls = [];
    const block = BLOCK({ type: 'add_expense', targetName: 'Casa Silva', amount: 25000, description: 'Cemento' });
    const fetchImpl = geminiFetch((url, init) => (calls.push(JSON.parse(init.body)), geminiReply(`Lo dejo listo; falta tu confirmación.\n${block}`)));
    const out = await agent({ fetchImpl })('registra el cemento que compré hoy', { lang: 'es' });
    expect(out.text).toBe('Lo dejo listo; falta tu confirmación.');
    expect(out.text).not.toMatch(/CUBRAX_ACTION/);
    expect(out.proposedAction).toEqual({ type: 'add_expense', targetName: 'Casa Silva', amount: 25000, description: 'Cemento' });
    expect(out.preview).toMatchObject({ project: 'Casa Silva' });
    const system = calls[0].systemInstruction.parts.map((p) => p.text).join('\n');
    expect(system).toContain('<CUBRAX_ACTION>');
    expect(system).toContain('add_log|add_expense|add_reminder|remove_reminder');
  });

  it('Gemini: an invalid block (bad JSON, unknown type, amount 0) is ignored without an error; a reply that is ONLY an invalid block is unreadable', async () => {
    seedKey();
    for (const bad of ['{not json', JSON.stringify({ type: 'delete_project' }), JSON.stringify({ type: 'add_expense', amount: 0, description: 'x' })]) {
      const fetchImpl = geminiFetch(() => geminiReply(`Listo.\n<CUBRAX_ACTION>${bad}</CUBRAX_ACTION>`));
      expect(await agent({ fetchImpl })('registra el cemento', {}), bad).toBe('Listo.');
    }
    const onlyBad = geminiFetch(() => geminiReply('<CUBRAX_ACTION>{oops</CUBRAX_ACTION>'));
    await expect(agent({ fetchImpl: onlyBad })('registra el cemento', {})).rejects.toMatchObject({ code: 'unreadable' });
  });

  it('Gemini: a reply that is ONLY a valid block still gets a short sentence', async () => {
    seedKey();
    const fetchImpl = geminiFetch(() => geminiReply(BLOCK({ type: 'add_reminder', text: 'Llamar al maestro' })));
    const out = await agent({ fetchImpl })('avísame cuando llegue el cemento al maestro', { lang: 'es' }); // an event, not a date: not a local command (12A), so it goes to Gemini
    expect(out.proposedAction).toEqual({ type: 'add_reminder', text: 'Llamar al maestro' });
    expect(out.text).toMatch(/Propuesta/);
  });

  it('Gemini over SSE: the tag never reaches onChunk (even cut in two reads); the final answer carries the proposal', async () => {
    seedKey();
    const fetchImpl = geminiFetch(() => sse([evt('Anoto: faltan sacos. <CUBRAX_AC'), evt('TION>{"type":"add_log","text":"faltan sacos"}</CUBRAX_ACTION>')]));
    const seen = [];
    const out = await agent({ fetchImpl })('anota eso por favor', { lang: 'es', onChunk: (p) => seen.push(p) });
    expect(seen.length).toBeGreaterThan(0);
    for (const partial of seen) expect(partial, partial).not.toMatch(/<\s*\/?\s*C?U?B?R?A?X?_?A?C?T?I?O?N?|CUBRAX/i);
    expect(seen.at(-1)).toBe('Anoto: faltan sacos.');
    expect(out).toMatchObject({ text: 'Anoto: faltan sacos.', proposedAction: { type: 'add_log', text: 'faltan sacos' } });
  });

  it('the guardrail carries the action protocol in a few compact lines (never claims it is saved)', () => {
    expect(CONSTRUCTION_GUARDRAIL).toContain('<CUBRAX_ACTION>');
    expect(CONSTRUCTION_GUARDRAIL).toContain('add_log|add_expense|add_reminder|remove_reminder');
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/confirmaci[oó]n/i);
    expect(CONSTRUCTION_GUARDRAIL).toMatch(/nunca afirmes/i);
    expect(CONSTRUCTION_GUARDRAIL.split('\n').length).toBeLessThanOrEqual(4);
    const parts = buildCopilotSystemPrompt('<CUBRAX_DATA>{}</CUBRAX_DATA>', 'anota algo');
    expect(parts.at(-1).text).toContain('<CUBRAX_ACTION>');
  });
});

describe('copilot.js: helpers of the reply', () => {
  it('normalizeReply: strings and proposals, junk is empty, a stray block is taken out', () => {
    expect(normalizeReply('  hola ')).toEqual({ text: 'hola', proposedAction: null, preview: null });
    const action = { type: 'add_log', text: 'x' };
    expect(normalizeReply({ text: ' Listo ', proposedAction: action, preview: { project: 'P' } })).toEqual({ text: 'Listo', proposedAction: action, preview: { project: 'P' } });
    expect(normalizeReply({ text: 'Listo', proposedAction: { type: 'delete_project' } }).proposedAction).toBeNull();
    for (const bad of [undefined, null, NaN, 42, {}, [], { text: 5 }]) expect(normalizeReply(bad).text, String(bad)).toBe('');
    const stray = normalizeReply(`Hecho.\n${BLOCK({ type: 'add_log', text: 'nota' })}`);
    expect(stray.text).toBe('Hecho.');
    expect(stray.proposedAction).toEqual({ type: 'add_log', text: 'nota' });
  });
  it('hideActionTag: complete, unfinished and half-written tags disappear; other text is untouched', () => {
    expect(hideActionTag('Hola mundo')).toBe('Hola mundo');
    expect(hideActionTag('Hola <b>x</b>')).toBe('Hola <b>x</b>');
    expect(hideActionTag('Hola \n')).toBe('Hola \n');
    expect(hideActionTag('Hola <CUBRAX_ACTION>{"type":"add')).toBe('Hola');
    expect(hideActionTag('Hola <CUBRAX_AC')).toBe('Hola');
    expect(hideActionTag('Hola <')).toBe('Hola');
    expect(hideActionTag(`Hola ${BLOCK({ type: 'add_log', text: 'x' })} chao`)).toBe('Hola chao');
  });
});

// ---- 2. the card in the chat ---------------------------------------------------------------------------------------------------------------------
describe('AgentChat: confirmation card, Confirmar / Cancelar / Deshacer', () => {
  let host;
  let root;
  let state;
  let spoken;
  const ACTION = { type: 'add_log', projectId: silva.id, text: 'Faltaron 4 sacos' };
  const proposal = (extra = {}) => ({ text: 'Propuesta lista.', source: 'local', proposedAction: ACTION, preview: { project: 'Casa Silva' }, ...extra });
  const onApplyAction = vi.fn();
  const onRevertAction = vi.fn();
  const t = (id) => host.querySelector(`[data-testid="${id}"]`);
  const draw = (reply, props = {}) => act(async () => root.render(h(I18nProvider, { lang: 'es', regionCode: 'CL' }, h(AgentChat, { reply, onApplyAction, onRevertAction, ...props }))));
  const settle = (ms = 0) => act(async () => new Promise((r) => setTimeout(r, ms)));
  const tap = async (el) => {
    await act(async () => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await settle();
  };
  const ask = async (text) => {
    const input = t('agent-input');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, text);
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
    await act(async () => t('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await settle();
  };
  beforeEach(() => {
    localStorage.clear();
    state = { projects: [silva], reminders: [] };
    spoken = [];
    window.speechSynthesis = { speak: vi.fn((u) => spoken.push(u.text)), cancel: vi.fn(), getVoices: vi.fn(() => []) };
    window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
    onApplyAction.mockReset();
    onRevertAction.mockReset();
    onApplyAction.mockImplementation((action, o) => {
      const out = applyCopilotAction(state, action, { now: NOW, ...o });
      if (out.ok) state = { projects: out.projects, reminders: out.reminders };
      return out;
    });
    onRevertAction.mockImplementation((token, o) => {
      const out = revertCopilotAction(state, token, o);
      if (out.ok) state = { projects: out.projects, reminders: out.reminders };
      return out;
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;
    localStorage.clear();
  });

  it('a proposal shows a sober card below the answer with a readable summary and two thumb-size buttons; NOTHING is applied yet', async () => {
    const before = JSON.stringify(state);
    await draw(async () => proposal());
    await ask('anota en la bitácora que faltaron 4 sacos');
    const card = t('agent-action');
    expect(card).not.toBeNull();
    expect(card.dataset.state).toBe('pending');
    expect(card.textContent).toContain('Casa Silva');
    expect(card.textContent).toContain('Faltaron 4 sacos');
    for (const id of ['agent-action-confirm', 'agent-action-cancel']) {
      expect(t(id).className).toMatch(/min-h-\[44px\]/);
      expect(t(id).className).toMatch(/active:scale-95/);
    }
    expect(t('agent-action-confirm').textContent).toBe(DICT.es['studio.chat.act.confirm']);
    expect(t('agent-action-cancel').textContent).toBe(DICT.es['studio.chat.act.cancel']);
    expect(t('agent-action-undo')).toBeNull();
    expect(onApplyAction).not.toHaveBeenCalled();
    expect(JSON.stringify(state)).toBe(before);
  });

  it('Confirmar applies it once, shows the confirmed state with Deshacer; Deshacer restores the EXACT previous state', async () => {
    const before = structuredClone(state);
    await draw(async () => proposal());
    await ask('anota en la bitácora que faltaron 4 sacos');
    await tap(t('agent-action-confirm'));
    expect(onApplyAction).toHaveBeenCalledTimes(1);
    expect(onApplyAction.mock.calls[0][0]).toEqual(ACTION);
    expect(state.projects[0].logbook.map((e) => e.text)).toEqual(['Faltaron 4 sacos']);
    expect(t('agent-action').dataset.state).toBe('applied');
    expect(t('agent-action-confirm')).toBeNull();
    expect(t('agent-action-cancel')).toBeNull();
    expect(t('agent-action-status').textContent).toBe(DICT.es['studio.chat.act.done']);
    expect(t('agent-action-undo').className).toMatch(/min-h-\[44px\]/);
    await tap(t('agent-action-undo'));
    expect(onRevertAction).toHaveBeenCalledTimes(1);
    expect(state).toStrictEqual(before);
    expect(t('agent-action').dataset.state).toBe('undone');
    expect(t('agent-action-undo')).toBeNull();
    expect(t('agent-action-status').textContent).toBe(DICT.es['studio.chat.act.undone']);
    expect(onApplyAction).toHaveBeenCalledTimes(1); // never re-applied
  });

  it('Cancelar discards the proposal and touches no data', async () => {
    const before = JSON.stringify(state);
    await draw(async () => proposal());
    await ask('anota en la bitácora que faltaron 4 sacos');
    await tap(t('agent-action-cancel'));
    expect(onApplyAction).not.toHaveBeenCalled();
    expect(onRevertAction).not.toHaveBeenCalled();
    expect(JSON.stringify(state)).toBe(before);
    expect(t('agent-action').dataset.state).toBe('cancelled');
    expect(t('agent-action-status').textContent).toBe(DICT.es['studio.chat.act.cancelled']);
    expect(t('agent-action-confirm')).toBeNull();
    expect(t('agent-action-undo')).toBeNull();
  });

  it('Voice ON reads a brief confirmation after Confirmar; Voice OFF stays silent', async () => {
    saveVoicePrefs({ voiceEnabled: true, tone: 'friendly', accent: 'auto' });
    await draw(async () => proposal());
    await ask('anota en la bitácora que faltaron 4 sacos');
    spoken.length = 0; // the proposal text itself is read when Voice is on: what counts is the confirmation
    await tap(t('agent-action-confirm'));
    expect(spoken.join(' ')).toMatch(/Casa Silva/);
    expect(spoken.join(' ')).toMatch(/bit[aá]cora/i);
    expect(spoken.join(' ')).not.toMatch(/CUBRAX|undoToken/);

    act(() => root.unmount());
    host.remove();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    saveVoicePrefs({ voiceEnabled: false, tone: 'friendly', accent: 'auto' });
    spoken.length = 0;
    state = { projects: [silva], reminders: [] };
    await draw(async () => proposal());
    await ask('anota en la bitácora que faltaron 4 sacos');
    await tap(t('agent-action-confirm'));
    expect(spoken).toHaveLength(0);
  });

  it('a failed apply says so quietly, offers no Deshacer and changes nothing', async () => {
    onApplyAction.mockImplementation(() => ({ ok: false, reason: 'not_found' }));
    const before = JSON.stringify(state);
    await draw(async () => proposal());
    await ask('anota en la bitácora que faltaron 4 sacos');
    await tap(t('agent-action-confirm'));
    expect(t('agent-action').dataset.state).toBe('failed');
    expect(t('agent-action-status').textContent).toBe(DICT.es['studio.chat.act.failed']);
    expect(t('agent-action-undo')).toBeNull();
    expect(JSON.stringify(state)).toBe(before);
  });

  it('the summary adapts to the kind of action (expense with amount, reminder with due date, remove)', async () => {
    const cases = [
      [{ type: 'add_expense', projectId: silva.id, amount: 25000, description: 'Cemento' }, { project: 'Casa Silva', amount: '$25.000' }, ['Casa Silva', '$25.000', 'Cemento']],
      [{ type: 'add_reminder', projectId: null, text: 'Comprar clavos', dueDate: '2026-12-01' }, {}, ['Comprar clavos', '2026-12-01']],
      [{ type: 'add_reminder', projectId: silva.id, text: 'Pedir cemento' }, { project: 'Casa Silva' }, ['Casa Silva', 'Pedir cemento']],
      [{ type: 'remove_reminder', reminderId: 'r1' }, { reminder: 'Comprar clavos' }, ['Comprar clavos']],
    ];
    for (const [action, preview, words] of cases) {
      await draw(async () => proposal({ proposedAction: action, preview }));
      await ask('x');
      for (const w of words) expect(t('agent-action').textContent, `${action.type}: ${w}`).toContain(w);
      await tap(t('agent-action-cancel'));
      act(() => root.unmount());
      host.remove();
      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);
    }
  });

  it('the handlers can also come from the context of the app (the desktop column has no props to pass them)', async () => {
    await act(async () => root.render(h(CopilotActionsContext.Provider, { value: { onApplyAction, onRevertAction } }, h(I18nProvider, { lang: 'es', regionCode: 'CL' }, h(AgentChat, { reply: async () => proposal() })))));
    await ask('anota');
    await tap(t('agent-action-confirm'));
    expect(onApplyAction).toHaveBeenCalledTimes(1);
    expect(state.projects[0].logbook).toHaveLength(1);
  });

  it('without handlers (a bare chat) there is no card: just the text; plain answers have none either', async () => {
    await draw(async () => proposal(), { onApplyAction: null, onRevertAction: null });
    await ask('anota');
    expect(t('agent-action')).toBeNull();
    expect(host.textContent).toContain('Propuesta lista.');
    await draw(async () => 'Solo texto.');
    await ask('hola');
    expect(t('agent-action')).toBeNull();
  });

  it('the raw <CUBRAX_ACTION> tag is never painted: not while it streams, not in the final bubble', async () => {
    let during = '';
    const streaming = async (text, { onChunk }) => {
      onChunk('Anoto. <CUBRAX_ACTION>{"type":"add_');
      await new Promise((r) => setTimeout(r, 20));
      during = host.textContent;
      return { text: 'Anoto.', proposedAction: ACTION, preview: { project: 'Casa Silva' } };
    };
    await draw(streaming);
    await ask('anota');
    await settle(40);
    expect(during).toContain('Anoto.');
    expect(during).not.toContain('CUBRAX_ACTION');
    expect(host.textContent).not.toContain('CUBRAX_ACTION');
    expect(t('agent-action')).not.toBeNull();
    // a custom agent that returns the tag inside a plain string: taken out, and the proposal is still offered
    await draw(async () => `Hecho.\n${BLOCK(ACTION)}`);
    await ask('anota otra');
    expect(host.textContent).not.toContain('CUBRAX_ACTION');
    expect(host.textContent).toContain('Hecho.');
    expect(t('agent-action')).not.toBeNull();
  });
});

// ---- 3. the app: scope, handlers and offline reminders ---------------------------------------------------------------------------------------
describe('App: the Copilot proposes, Confirmar writes, Deshacer restores; reminders persist in localStorage', () => {
  let host;
  const KEY = 'cubrax.reminders';
  const boot = async () => {
    host = createHost(App);
    await host.mount();
  };
  const ask = async (question) => {
    const input = q('agent-input');
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, question);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => q('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await flush(300);
  };
  const stored = () => JSON.parse(localStorage.getItem(KEY));
  const savedProject = async () => (await projectStore.load()).find((p) => p.draft?.project?.name === 'Casa Silva');
  const calls = [];
  beforeEach(async () => {
    calls.length = 0;
    localStorage.clear();
    localStorage.setItem('cp.settings.v1', JSON.stringify({ region: 'CL', lang: 'es' }));
    localStorage.setItem('cp.user.v1', JSON.stringify({ provider: 'local', name: 'Ana' }));
    localStorage.setItem('cp.company.v1', JSON.stringify({ name: 'Aurora' }));
    localStorage.setItem('cp.profile.v1', JSON.stringify({ onboarded: true }));
    for (const p of await projectStore.load()) await projectStore.remove(p.id);
    vi.stubGlobal('fetch', geminiFetch((url, init) => (calls.push(JSON.parse(init.body)), geminiReply('Respuesta normal.'))));
    seedKey(null);
    await setViewport(DESKTOP);
  });
  afterEach(async () => {
    host?.unmount();
    vi.unstubAllGlobals();
    localStorage.clear();
    seedKey(null);
    await setViewport(PHONE);
  });

  it('a log command: proposed with 0 network, nothing written until Confirmar, the project really changes, Deshacer removes it', async () => {
    await boot();
    expect(await createProjectViaDraft('Casa Silva')).toBe(true);
    await ask('anota en la bitácora que llegó el cemento');
    expect(calls).toHaveLength(0); // no key, no network
    expect(q('agent-action').dataset.state).toBe('pending');
    await flush(200);
    expect((await savedProject()).logbook).toHaveLength(0); // nothing written by merely proposing
    await click(q('agent-action-confirm'));
    await flush(400);
    expect((await savedProject()).logbook.map((e) => e.text)).toEqual(['llegó el cemento']);
    expect(q('agent-action-undo')).not.toBeNull();
    await click(q('agent-action-undo'));
    await flush(400);
    expect((await savedProject()).logbook).toHaveLength(0);
    expect(q('agent-action').dataset.state).toBe('undone');
  });

  it('a reminder: Confirmar saves it in localStorage (cubrax.reminders), Deshacer empties it, Cancelar leaves storage untouched', async () => {
    await boot();
    expect(localStorage.getItem(KEY)).toBeNull(); // nothing stored at boot
    await ask('recuérdame comprar clavos mañana');
    expect(calls).toHaveLength(0);
    expect(localStorage.getItem(KEY)).toBeNull(); // proposing writes nothing
    await click(q('agent-action-confirm'));
    expect(stored()).toHaveLength(1);
    expect(stored()[0]).toMatchObject({ text: 'comprar clavos', projectId: null, done: false });
    expect(stored()[0].dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await click(q('agent-action-undo'));
    expect(stored()).toEqual([]);
    await ask('recuérdame llamar al maestro');
    const raw = localStorage.getItem(KEY);
    await click([...document.querySelectorAll('[data-testid="agent-action-cancel"]')].pop());
    expect(localStorage.getItem(KEY)).toBe(raw);
  });

  it('reminders survive a restart; corrupt JSON and junk entries are ignored without breaking the app', async () => {
    const good = { id: 'ab12cd', text: 'Llamar al maestro', dueDate: '', projectId: null, createdAt: 5, done: false };
    localStorage.setItem(KEY, JSON.stringify([good, 5, null, { id: 'zz99', text: '   ' }, { text: 'sin id' }]));
    await boot();
    await ask('recuérdame comprar clavos');
    await click(q('agent-action-confirm'));
    expect(stored().map((r) => r.text)).toEqual(['Llamar al maestro', 'comprar clavos']); // the valid one is kept, the junk dropped
    host.unmount();
    await boot();
    await ask('borra el recordatorio de comprar clavos'); // read back from storage after the restart
    expect(q('agent-action')).not.toBeNull();
    await click(q('agent-action-confirm'));
    expect(stored().map((r) => r.text)).toEqual(['Llamar al maestro']);
    host.unmount();

    for (const corrupt of ['{broken', 'null', '"x"', '{"a":1}']) {
      localStorage.setItem(KEY, corrupt);
      await boot();
      expect(q('agent-chat')).not.toBeNull();
      await ask('recuérdame revisar el techo');
      await click(q('agent-action-confirm'));
      expect(stored().map((r) => r.text), corrupt).toEqual(['revisar el techo']);
      host.unmount();
    }
  });

  it('Gemini answers with a <CUBRAX_ACTION>: the tag is hidden, the card appears, Confirmar writes into the named project', async () => {
    seedKey();
    const block = BLOCK({ type: 'add_log', targetName: 'casa silva', text: 'Se detuvo la faena por lluvia' });
    vi.stubGlobal('fetch', geminiFetch((url, init) => (calls.push(JSON.parse(init.body)), geminiReply(`Lo anoto cuando confirmes.\n${block}`))));
    await boot();
    expect(await createProjectViaDraft('Casa Silva')).toBe(true);
    await ask('deja constancia de la lluvia de hoy');
    expect(calls).toHaveLength(1);
    expect(document.body.textContent).toContain('Lo anoto cuando confirmes.');
    expect(document.body.textContent).not.toContain('CUBRAX_ACTION');
    expect(q('agent-action').dataset.state).toBe('pending');
    await click(q('agent-action-confirm'));
    await flush(400);
    expect((await savedProject()).logbook.map((e) => e.text)).toEqual(['Se detuvo la faena por lluvia']);
  });

  it('Gemini with an invalid block: the text is shown, no card, no error', async () => {
    seedKey();
    vi.stubGlobal('fetch', geminiFetch(() => geminiReply('Listo.\n<CUBRAX_ACTION>{"type":"drop_everything"}</CUBRAX_ACTION>')));
    await boot();
    await ask('deja constancia de la lluvia de hoy');
    expect(document.body.textContent).toContain('Listo.');
    expect(document.body.textContent).not.toContain('CUBRAX_ACTION');
    expect(q('agent-action')).toBeNull();
  });

  it('wiring (source): reminders in localStorage, the real engine, the handlers given to every chat', () => {
    const app = read('src/App.jsx');
    expect(app).toContain("'cubrax.reminders'");
    expect(app).toMatch(/applyCopilotAction/);
    expect(app).toMatch(/revertCopilotAction/);
    expect(app).toContain('<CopilotActionsContext.Provider value={copilotActions}>'); // phone screen, phone overlay and the desktop column are all inside it
    expect(app).toMatch(/copilotActions = useMemo\(\(\) => \(\{ onApplyAction, onRevertAction \}\)/);
    expect(app).toMatch(/getActionScope: \(\) => \(\{ projects: [^\n]*reminders: [^\n]*activeProjectId: /);
    expect(read('src/components/AgentChat.jsx')).not.toMatch(/applyCopilotAction|revertCopilotAction|localStorage/); // the card only calls the handlers it is given
  });
});
