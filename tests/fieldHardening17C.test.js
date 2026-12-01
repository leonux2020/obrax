// @vitest-environment happy-dom
// Lote 17C: (1) the price pad gets the REAL tax rate of the job, (2) the voice confirmation says WHAT / HOW MUCH / WHERE and cancels naturally but never on a
// contaminated answer, (3) short Spanish finance phrases on an Italian UI answer in Spanish, (4) changing the currency of a job that holds money asks first.
import fs from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import AgentChat from '../src/components/AgentChat.jsx';
import ProjectSheet from '../src/components/ProjectSheet.jsx';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { detectQuestionLang, tryLocalFinanceAnswer } from '../src/lib/copilot.js';
import { spokenProposal, voiceVerdict } from '../src/lib/copilotActions.js';
import { normalizeExpenses, normalizePayments } from '../src/lib/ledger.js';
import { newProject } from '../src/lib/projects.js';
import { marketChangeNeedsConfirm, padTaxPct, projectHasMonetaryData } from '../src/lib/workspaceModel.js';
import { DICT } from '../src/lib/dict.js';
import { VOICE_PREFS_KEY } from '../src/lib/copilotVoice.js';
import { click, q } from './helpers/appHarness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const NOW = Date.UTC(2026, 10, 10, 12);
const mk = (code, extra = {}, tax = null) => {
  const p = newProject({ regionCode: code, mode: 'project', name: 'Quincho', now: NOW });
  return { ...p, ...extra, draft: { ...p.draft, finance: { ...p.draft.finance, tax } } };
};

// ---- 1. the real tax rate reaches the price pad -------------------------------------------------------------------------------------------------------
describe('padTaxPct: the rate the "Quitar IVA" button reads is the one of THE JOB', () => {
  it('standard 19 % (CL) and 22 % (IT), a reduced 10 % (IT) and an exempt job (0)', () => {
    expect(padTaxPct(mk('CL'))).toBe(19);
    expect(padTaxPct(mk('IT'))).toBe(22);
    expect(padTaxPct(mk('IT', {}, 10))).toBe(10);
    expect(padTaxPct(mk('CL', {}, 0))).toBe(0);
    expect(padTaxPct(mk('IT', {}, 0))).toBe(0);
  });
  it('clean numbers (never 19.000000000000004) and safe on junk', () => {
    expect(Number.isInteger(padTaxPct(mk('CL')))).toBe(true);
    expect(padTaxPct(null)).toBe(0);
    expect(padTaxPct({})).toBe(0);
  });
  it('a rate with float noise is cleaned (0.07 -> 7, not 7.000000000000001)', () => {
    const p = mk('CL');
    expect(padTaxPct({ ...p, draft: { ...p.draft, capsule: { v: 1, tax: { rate: 0.07, at: 1 }, prices: {}, rents: {} } } })).toBe(7);
  });
  it('the capsule rate sealed in the quote wins over the market (same rule as the ledger)', () => {
    const p = mk('CL');
    expect(padTaxPct({ ...p, draft: { ...p.draft, capsule: { v: 1, tax: { rate: 0.1, at: 1 }, prices: {}, rents: {} } } })).toBe(10);
  });
  it('ProjectWorkspace hands it to the SupplierPad of the materials', () => {
    const src = fs.readFileSync('src/components/ProjectWorkspace.jsx', 'utf8');
    expect(src).toMatch(/<SupplierPad[\s\S]*?taxPct=\{padTaxPct\(project\)\}/);
  });
});

// ---- 2. voiceVerdict + the spoken proposal ------------------------------------------------------------------------------------------------------------
describe('voiceVerdict: clear yes / no and natural cancellations, never on a contaminated answer', () => {
  it.each([
    ['sí', 'yes'], ['Si.', 'yes'], ['confirmo', 'yes'], ['Confirma', 'yes'], ['dale', 'yes'], ['OK', 'yes'], ['de acuerdo', 'yes'], ['confermo', 'yes'], ['sì', 'yes'], ['yes', 'yes'], ['Confirm!', 'yes'],
    ['no', 'no'], ['NO.', 'no'], ['cancela', 'no'], ['Cancelar', 'no'], ['annulla', 'no'], ['cancel', 'no'],
    ['no gracias', 'no'], ['No, gracias.', 'no'], ['mejor no', 'no'], ['déjalo', 'no'], ['¡Déjalo!', 'no'], ['déjalo así', 'no'], ['olvídalo', 'no'], ['Olvídalo.', 'no'],
    ['lascia perdere', 'no'], ['meglio di no', 'no'], ['no grazie', 'no'], ['never mind', 'no'], ['Never mind.', 'no'], ['forget it', 'no'],
  ])('%s -> %s', (text, verdict) => expect(voiceVerdict(text)).toBe(verdict));
  it.each([
    '12000 sí', 'sí 5000', 'no 5000', 'sí, 5000 pesos', 'no gracias 5000', '5000', 'sí 1.250,50', 'confirmo 3', 'yes 20',
  ])('digits next to a yes / no never decide: %s -> null', (text) => expect(voiceVerdict(text)).toBeNull());
  it.each([
    '', '   ', 'hola', 'sí pero cambia el monto', 'sí no', 'no sé', 'mejor sí', 'déjalo para mañana por favor', 'olvídalo todo', 'nunca', 'gracias', 'cuánto gasté', 'sí sí sí sí', 'never', 'forget', 'lascia',
  ])('anything else is an ordinary question: "%s" -> null', (text) => expect(voiceVerdict(text)).toBeNull());
  it('junk input never throws', () => {
    for (const bad of [null, undefined, 5, {}, []]) expect(voiceVerdict(bad)).toBeNull();
  });
});

describe('spokenProposal: what, how much and where, in the language asked', () => {
  const expense = { action: { type: 'add_expense', projectId: 'p1', amount: 12000, description: 'cemento' }, preview: { project: 'Quincho', amount: '$12.000' } };
  it('an expense names the job, the amount and the concept, then asks', () => {
    expect(spokenProposal({ ...expense, lang: 'es' })).toBe('Propuesta en Quincho: registrar gasto de $12.000 en cemento. ¿Confirmas?');
    expect(spokenProposal({ ...expense, lang: 'it' })).toBe('Proposta in Quincho: registrare una spesa di $12.000 per cemento. Confermi?');
    expect(spokenProposal({ ...expense, lang: 'en' })).toBe('Proposal in Quincho: log an expense of $12.000 for cemento. Confirm?');
  });
  it('without a formatted amount the plain number is said; without a job name the phrase has no "en"', () => {
    expect(spokenProposal({ action: expense.action, preview: { project: 'Quincho' }, lang: 'es' })).toContain('12000');
    expect(spokenProposal({ action: expense.action, preview: {}, lang: 'es' })).toBe('Propuesta: registrar gasto de 12000 en cemento. ¿Confirmas?');
  });
  it('an edit says the field and the value (the app already wrote the line) and does not repeat the job', () => {
    const edit = { action: { type: 'update_project_field', projectId: 'p1', field: 'client', value: 'Daniel' }, preview: { project: 'Dany', summary: 'Cambiar el cliente de Dany a «Daniel»' } };
    const said = spokenProposal({ ...edit, lang: 'es' });
    expect(said).toBe('Propuesta: cambiar el cliente de Dany a Daniel. ¿Confirmas?');
    expect(said.match(/Dany/g)).toHaveLength(1);
    const noName = spokenProposal({ action: edit.action, preview: { project: 'Dany', summary: 'Cambiar cliente a «Daniel»' }, lang: 'es' });
    expect(noName).toBe('Propuesta en Dany: cambiar cliente a Daniel. ¿Confirmas?');
  });
  it('a logbook note and a reminder', () => {
    expect(spokenProposal({ action: { type: 'add_log', projectId: 'p1', text: 'Llegó el cemento' }, preview: { project: 'Dany' }, lang: 'es' })).toBe('Propuesta en Dany: anotar en la bitácora: Llegó el cemento. ¿Confirmas?');
    expect(spokenProposal({ action: { type: 'add_reminder', text: 'Llamar al eléctrico', dueDate: '2026-11-12' }, preview: {}, lang: 'es' })).toContain('Llamar al eléctrico');
    expect(spokenProposal({ action: { type: 'remove_reminder', reminderId: 'r1' }, preview: { reminder: 'Llamar' }, lang: 'en' })).toBe('Proposal: remove the reminder: Llamar. Confirm?');
  });
  it('junk never throws and an unknown language speaks Spanish... or the app language of the card', () => {
    expect(spokenProposal(null)).toBe('');
    expect(spokenProposal({})).toBe('');
    expect(spokenProposal({ action: { type: 'weird' }, preview: {}, lang: 'es' })).toBe('');
    expect(spokenProposal({ ...expense, lang: 'xx' })).toMatch(/^Propuesta en Quincho/);
  });
});

describe('AgentChat: the voice announces the proposal and a contaminated answer decides nothing', () => {
  let host;
  let root;
  let synth;
  let spoken;
  const onApplyAction = vi.fn(() => ({ ok: true, summary: 'Listo.', undoToken: 't' }));
  const proposalReply = () =>
    vi.fn(async (text) =>
      text.startsWith('registra')
        ? { text: 'Propuesta lista.', source: 'local', proposedAction: { type: 'add_expense', projectId: 'p1', amount: 12000, description: 'cemento' }, preview: { project: 'Quincho', amount: '$12.000' } }
        : 'Respuesta normal.'
    );
  const draw = (reply) => act(async () => root.render(h(I18nProvider, { lang: 'es', regionCode: 'CL' }, h(AgentChat, { reply, onApplyAction, onRevertAction: () => ({ ok: true }) }))));
  const say = async (text) => {
    const input = q('agent-input');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, text);
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
    await act(async () => q('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
  };
  const cards = () => [...host.querySelectorAll('[data-testid="agent-action"]')];
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(VOICE_PREFS_KEY, JSON.stringify({ voiceEnabled: true, tone: 'friendly', accent: 'auto' }));
    spoken = [];
    synth = { speak: vi.fn((u) => spoken.push(u)), cancel: vi.fn(), getVoices: vi.fn(() => []) };
    window.speechSynthesis = synth;
    window.SpeechSynthesisUtterance = class {
      constructor(text) {
        this.text = text;
      }
    };
    onApplyAction.mockClear();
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

  it('the proposal is READ with the job and the data, not the blind "Propuesta lista"', async () => {
    await draw(proposalReply());
    await say('registra un gasto de 12 mil en cemento');
    expect(spoken).toHaveLength(1);
    expect(spoken[0].text).toMatch(/Quincho/);
    expect(spoken[0].text).toMatch(/cemento/);
    expect(spoken[0].text).toMatch(/doce mil pesos/); // "$12.000" in the mouth of the voice
    expect(spoken[0].text).toMatch(/Confirmas/);
    expect(spoken[0].text).not.toMatch(/Propuesta lista/);
  });
  it('"no gracias", "mejor no", "déjalo", "olvídalo" cancel the card on the device', async () => {
    const reply = proposalReply();
    await draw(reply);
    for (const no of ['no gracias', 'mejor no', 'déjalo', 'déjalo así', 'olvídalo']) {
      await say('registra un gasto de 12 mil en cemento');
      await say(no);
      expect(cards().at(-1).dataset.state, no).toBe('cancelled');
    }
    expect(onApplyAction).not.toHaveBeenCalled();
    expect(reply.mock.calls.map(([x]) => x).every((x) => x.startsWith('registra'))).toBe(true); // the cancellations never travelled
  });
  it('"12000 sí", "sí 5000", "no 5000" neither approve nor cancel: the card waits and the words go on as a question', async () => {
    const reply = proposalReply();
    await draw(reply);
    for (const dirty of ['12000 sí', 'sí 5000', 'no 5000']) {
      await say('registra un gasto de 12 mil en cemento');
      await say(dirty);
      expect(cards().at(-1).dataset.state, dirty).toBe('pending');
      expect(reply.mock.calls.at(-1)[0], dirty).toBe(dirty); // it travelled as an ordinary question
    }
    expect(onApplyAction).not.toHaveBeenCalled();
    await say('registra un gasto de 12 mil en cemento');
    await say('sí');
    expect(onApplyAction).toHaveBeenCalledTimes(1); // a clean "sí" still confirms
  });
});

// ---- 3. short Spanish finance phrases on an Italian UI ----------------------------------------------------------------------------------------------------
describe('detectQuestionLang: unmistakable short Spanish finance phrases win over an Italian UI', () => {
  it.each(['caja chica', 'disponible', 'anticipos', 'por cobrar', 'cobrado', 'cobrar', 'reserva de iva', 'Caja chica?', '¿cuánto tengo disponible?'])('%s (UI it) -> es', (q) => {
    expect(detectQuestionLang(q, 'it')).toBe('es');
    expect(detectQuestionLang(q, 'en')).toBe('es');
  });
  it('the existing detection is intact: Italian and English stay what they were, a tie still takes the UI language', () => {
    expect(detectQuestionLang('quanto ho speso finora', 'es')).toBe('it');
    expect(detectQuestionLang('how much have I spent', 'es')).toBe('en');
    expect(detectQuestionLang('cuánto he gastado', 'it')).toBe('es');
    expect(detectQuestionLang('cassa', 'es')).toBe('es');
    expect(detectQuestionLang('cassa', 'it')).toBe('it');
    expect(detectQuestionLang('', 'it')).toBe('it');
    expect(detectQuestionLang('xyz', 'zz')).toBe('en');
  });
  it('the local finance answer is composed in Spanish for those phrases even with the UI in Italian', () => {
    const p = {
      ...mk('CL'),
      payments: normalizePayments([{ id: 'pay1', amount: 119000, at: NOW }]),
      expenses: normalizeExpenses([{ id: 'exp1', amount: 70000, at: NOW, description: 'Cemento' }]),
      advances: [{ id: 'adv1', amount: 3000, at: NOW, workerId: 'w1' }],
    };
    for (const question of ['caja chica', 'anticipos', 'por cobrar', 'reserva de iva']) {
      const it = tryLocalFinanceAnswer(question, { lang: 'it', project: p, projects: [p], now: NOW, budget: 200000 });
      const es = tryLocalFinanceAnswer(question, { lang: 'es', project: p, projects: [p], now: NOW, budget: 200000 });
      expect(it.handled, question).toBe(true);
      expect(it.text, question).toBe(es.text);
    }
    expect(tryLocalFinanceAnswer('caja chica', { lang: 'it', project: p, projects: [p], now: NOW }).text).toMatch(/^Caja en mano/);
  });
});

// ---- 4. changing the currency of a job that holds money -----------------------------------------------------------------------------------------------------
describe('projectHasMonetaryData / marketChangeNeedsConfirm (pure)', () => {
  it('a new, empty job has none; expenses, payments, advances, typed prices or a typed tax make it true', () => {
    expect(projectHasMonetaryData(mk('CL'))).toBe(false);
    expect(projectHasMonetaryData(null)).toBe(false);
    expect(projectHasMonetaryData({})).toBe(false);
    expect(projectHasMonetaryData(mk('CL', { payments: [{ id: 'a', amount: 1, at: 1 }] }))).toBe(true);
    expect(projectHasMonetaryData(mk('CL', { expenses: [{ id: 'e', amount: 1, at: 1 }] }))).toBe(true);
    expect(projectHasMonetaryData(mk('CL', { advances: [{ id: 'v', amount: 1, at: 1 }] }))).toBe(true);
    const priced = mk('CL');
    expect(projectHasMonetaryData({ ...priced, draft: { ...priced.draft, overrides: { cement: 5000 } } })).toBe(true);
    expect(projectHasMonetaryData(mk('CL', {}, 10))).toBe(true);
    expect(projectHasMonetaryData(mk('CL', {}, 0))).toBe(true); // an exempt job was typed by hand too
  });
  it('a budget total > 0 (when the caller has it) counts as well', () => {
    expect(projectHasMonetaryData(mk('CL'), { budget: 200000 })).toBe(true);
    expect(projectHasMonetaryData(mk('CL'), { budget: 0 })).toBe(false);
    expect(projectHasMonetaryData(mk('CL'), { budget: NaN })).toBe(false);
  });
  it('only a change of CURRENCY of a job with money needs the confirmation', () => {
    const withMoney = mk('CL', { expenses: [{ id: 'e', amount: 1, at: 1 }] });
    expect(marketChangeNeedsConfirm(withMoney, 'IT')).toBe(true); // CLP -> EUR
    expect(marketChangeNeedsConfirm(withMoney, 'CL')).toBe(false); // same market
    expect(marketChangeNeedsConfirm(mk('ES', { expenses: [{ id: 'e', amount: 1, at: 1 }] }), 'IT')).toBe(false); // EUR -> EUR
    expect(marketChangeNeedsConfirm(mk('CL'), 'IT')).toBe(false); // nothing to lose
    expect(marketChangeNeedsConfirm(withMoney, 'ZZ')).toBe(false); // unknown market: nothing changes
    expect(marketChangeNeedsConfirm(withMoney, null)).toBe(false);
    expect(marketChangeNeedsConfirm(null, 'IT')).toBe(false);
  });
});

describe('ProjectSheet: a currency change on a job with money is confirmed first; an empty one changes at once', () => {
  let host;
  let root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });
  const open = (props) => act(async () => root.render(h(I18nProvider, { lang: 'es', regionCode: 'CL' }, h(ProjectSheet, { onSave: () => {}, onClose: () => {}, onDelete: () => {}, ...props }))));
  const changeTo = async (code) => {
    await click(q('project-market').querySelector('input[role="combobox"]'));
    await click(document.querySelector(`[role="option"][id$="-opt-${code}"]`));
  };
  const withMoney = () => mk('CL', { expenses: [{ id: 'e', amount: 5000, at: 1 }] });

  it('CL -> IT with money: the confirmation shows (no conversion warning, 44 px buttons, no border); Guardar does NOT save yet', async () => {
    const saved = [];
    await open({ project: withMoney(), onSave: (f) => saved.push(f) });
    expect(q('project-market-confirm')).toBeNull(); // nothing changed yet
    await changeTo('IT');
    const box = q('project-market-confirm');
    expect(box).not.toBeNull();
    expect(box.textContent).toContain('CLP');
    expect(box.textContent).toContain('EUR');
    expect(box.textContent).toMatch(/NO se convierten/);
    for (const id of ['project-market-confirm-yes', 'project-market-confirm-no']) {
      expect(q(id).className).toContain('min-h-[44px]');
      expect(q(id).className).not.toMatch(/\bborder\b|bg-gray|ring|outline|tracking-wide/);
    }
    await click(q('project-save'));
    expect(saved).toHaveLength(0);
    expect(q('project-market-confirm')).not.toBeNull();
  });
  it('"Confirmar cambio" lets the save go through with the new market', async () => {
    const saved = [];
    await open({ project: withMoney(), onSave: (f) => saved.push(f) });
    await changeTo('IT');
    await click(q('project-market-confirm-yes'));
    expect(q('project-market-confirm')).toBeNull();
    await click(q('project-save'));
    expect(saved).toHaveLength(1);
    expect(saved[0].regionCode).toBe('IT');
  });
  it('"Cancelar" puts the market back: nothing changes and Guardar sends the original one', async () => {
    const saved = [];
    await open({ project: withMoney(), onSave: (f) => saved.push(f) });
    await changeTo('IT');
    await click(q('project-market-confirm-no'));
    expect(q('project-market-confirm')).toBeNull();
    expect(q('project-market-hint').textContent).toContain('CLP');
    await click(q('project-save'));
    expect(saved[0].regionCode).toBe('CL');
  });
  it('a confirmation is for THAT country: choosing another one asks again', async () => {
    const saved = [];
    await open({ project: withMoney(), onSave: (f) => saved.push(f) });
    await changeTo('IT');
    await click(q('project-market-confirm-yes'));
    await changeTo('BR');
    expect(q('project-market-confirm')).not.toBeNull();
    await click(q('project-save'));
    expect(saved).toHaveLength(0);
  });
  it('an EMPTY job changes at once in one tap (no confirmation), and so does a same-currency change', async () => {
    const saved = [];
    await open({ project: mk('CL'), onSave: (f) => saved.push(f) });
    await changeTo('IT');
    expect(q('project-market-confirm')).toBeNull();
    await click(q('project-save'));
    expect(saved[0].regionCode).toBe('IT');
    act(() => root.unmount());
    root = createRoot(host);
    const eur = [];
    await open({ project: mk('ES', { payments: [{ id: 'p', amount: 1, at: 1 }] }), onSave: (f) => eur.push(f) });
    await changeTo('IT');
    expect(q('project-market-confirm')).toBeNull();
    await click(q('project-save'));
    expect(eur[0].regionCode).toBe('IT');
  });
  it('a NEW project (no stored money) never asks', async () => {
    await open({ project: undefined });
    await changeTo('BR');
    expect(q('project-market-confirm')).toBeNull();
  });
});

describe('i18n of the new keys', () => {
  it('exist in the 6 languages and are really translated (the amount warning keeps {from} / {to})', () => {
    for (const key of ['ws.market.confirm', 'ws.market.confirmYes']) {
      const es = DICT.es[key];
      expect(es, key).toBeTruthy();
      for (const lang of ['en', 'pt', 'fr', 'it', 'de']) {
        expect(DICT[lang][key], `${lang}.${key}`).toBeTruthy();
        expect(DICT[lang][key], `${lang}.${key} translated`).not.toBe(es);
      }
    }
    for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de']) {
      expect(DICT[lang]['ws.market.confirm']).toContain('{from}');
      expect(DICT[lang]['ws.market.confirm']).toContain('{to}');
    }
  });
});
