// @vitest-environment happy-dom
// Lote 12C: "llama a…" resolved on the device. The contacts come from the REAL schema (the company directory of workers.js, linked to the jobs by `project.crew[].ref`;
// the clients of the jobs are plain names: the schema has NO phone for them), the phone becomes a safe `tel:` link, and the chat shows ONE big tap card. Nothing dials by itself,
// nothing goes to the network, and `copilot.js` / `copilotAudit.js` no longer import each other.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import AgentChat from '../src/components/AgentChat.jsx';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { collectDirectoryContacts, findContactForCall, sanitizeTelHref } from '../src/lib/copilotContacts.js';
import { createGeminiCopilot, detectCopilotIntent, formatMoney, budgetOf, normalizeReply, tryLocalCopilotAnswer } from '../src/lib/copilot.js';
import { newProject } from '../src/lib/projects.js';
import { normalizeWorker } from '../src/lib/workers.js';
import { seedKey } from './helpers/gemini.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const NOW = new Date(2026, 10, 11, 12, 0, 0).getTime();
const read = (rel) => readFileSync(resolve(process.cwd(), rel), 'utf8');

// ---- fixtures: the real shapes ----------------------------------------------------------------------------------------------------------------
const worker = (o) => normalizeWorker(o, NOW);
const mario = worker({ id: 'wmario01', name: 'Mario Rojas', apodo: 'El Flaco', specialties: ['plumber'], phone: '+56 9 1234 5678' });
const pedro = worker({ id: 'wpedro01', name: 'Pedro Soto', specialties: ['electrician'], phone: '(02) 2345-6789' });
const juanA = worker({ id: 'wjuana01', name: 'Juan Pérez', specialties: ['mason'], phone: '+56 9 1111 2222' });
const juanB = worker({ id: 'wjuanb01', name: 'Juan Díaz', specialties: ['painter'], phone: '+56 9 3333 4444' });
const luis = worker({ id: 'wluis001', name: 'Luis Mora', specialties: ['carpenter'], phone: '' }); // no phone
const bad = worker({ id: 'wbad0001', name: 'Ana Vera', specialties: ['tiler'], phone: '12-34' }); // fewer than 6 digits
const DIRECTORY = [mario, pedro, juanA, juanB, luis, bad];

const job = (name, client, crew = []) => ({ ...newProject({ regionCode: 'CL', name, client, now: NOW }), crew });
const crewOf = (w, specialty, extra = {}) => ({ id: `c-${w.id}`, name: w.name, specialty, notes: '', ref: w.id, ...extra });
const silva = job('Casa Silva', 'Carmen Silva', [crewOf(mario, 'plumber'), crewOf(juanA, 'mason')]);
const norte = job('Edificio Norte', 'Hugo Norte', [crewOf(pedro, 'electrician'), crewOf(juanB, 'painter'), { id: 'c-free', name: 'Rodolfo Sin Ficha', specialty: 'laborer', notes: '' }]);
const PROJECTS = [silva, norte];
const ids = (list) => list.map((c) => c.name);

// ---- 1. sanitizeTelHref ------------------------------------------------------------------------------------------------------------------------
describe('sanitizeTelHref', () => {
  it('keeps the leading + and the digits only', () => {
    expect(sanitizeTelHref('+56 9 1234 5678')).toBe('tel:+56912345678');
    expect(sanitizeTelHref('(02) 2345-6789')).toBe('tel:0223456789');
    expect(sanitizeTelHref('  912345678 ')).toBe('tel:912345678');
    expect(sanitizeTelHref('+39 333 123 4567')).toBe('tel:+393331234567');
  });
  it('rejects anything that is not a plain phone number (javascript:, markup, letters, a + in the middle)', () => {
    for (const evil of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'tel:+56912345678', '+56912345678<script>', '+56 9123 abcd 5678', '56+912345678', 'data:text/html,123456', '123456;rm -rf', '+56912345678"onmouseover="x', '+56\n912345678;']) {
      expect(sanitizeTelHref(evil), evil).toBeNull();
    }
  });
  it('rejects phones with fewer than 6 digits, empty values and non strings (never throws)', () => {
    for (const v of ['12345', '+1 23 45', '', '   ', null, undefined, 123456789, {}, [], NaN]) expect(sanitizeTelHref(v), String(v)).toBeNull();
    expect(sanitizeTelHref('123456')).toBe('tel:123456');
    expect(sanitizeTelHref('1'.repeat(40))).toBeNull(); // not a phone number
  });
  it('whatever comes out only holds [0-9+] after "tel:"', () => {
    for (const v of ['+56 9 1234 5678', '(02) 2345-6789', '+1 (415) 555-0100']) expect(sanitizeTelHref(v)).toMatch(/^tel:\+?[0-9]{6,15}$/);
  });
});

// ---- 2. extraction from the real schema -------------------------------------------------------------------------------------------------------
describe('collectDirectoryContacts', () => {
  const all = collectDirectoryContacts(PROJECTS, { activeProjectId: silva.id, workers: DIRECTORY });
  const byName = (n) => all.find((c) => c.name === n);

  it('reads the phones of the directory workers, linked to their jobs by crew.ref, with a safe href', () => {
    expect(byName('Mario Rojas')).toMatchObject({ kind: 'worker', phone: '+56 9 1234 5678', href: 'tel:+56912345678', projectName: 'Casa Silva' });
    expect(byName('Pedro Soto')).toMatchObject({ href: 'tel:0223456789', projectName: 'Edificio Norte' });
  });
  it('a phone with fewer than 6 digits is no phone; a worker without phone stays (to say "no phone")', () => {
    expect(byName('Ana Vera')).toMatchObject({ phone: '', href: null }); // in the directory, in no job: still a contact
    expect(byName('Luis Mora')).toMatchObject({ phone: '', href: null });
    const direct = collectDirectoryContacts([], { workers: DIRECTORY });
    expect(direct.find((c) => c.name === 'Mario Rojas')).toMatchObject({ href: 'tel:+56912345678', projectName: '' });
  });
  it('the clients of the jobs are contacts WITHOUT phone (the schema has none): the field is never invented', () => {
    expect(byName('Carmen Silva')).toMatchObject({ kind: 'client', phone: '', href: null, projectName: 'Casa Silva' });
    expect(byName('Hugo Norte').roles).toContain('client');
  });
  it('a crew member without a directory file is a contact without phone; the same person twice is one contact', () => {
    expect(byName('Rodolfo Sin Ficha')).toMatchObject({ href: null, projectName: 'Edificio Norte' });
    const twice = collectDirectoryContacts([silva, { ...norte, crew: [crewOf(mario, 'plumber')] }], { workers: DIRECTORY });
    expect(twice.filter((c) => c.name === 'Mario Rojas')).toHaveLength(1);
  });
  it('is pure and tolerant: junk in, no throw, nothing mutated', () => {
    const frozen = JSON.stringify(PROJECTS);
    expect(() => collectDirectoryContacts(null, null)).not.toThrow();
    expect(collectDirectoryContacts([null, 7, {}, { draft: null, crew: 'x' }], { workers: [null, {}, 'x'] })).toEqual([]);
    collectDirectoryContacts(PROJECTS, { activeProjectId: 'nope', workers: DIRECTORY });
    expect(JSON.stringify(PROJECTS)).toBe(frozen);
  });
});

// ---- 3. resolution --------------------------------------------------------------------------------------------------------------------------------
describe('findContactForCall', () => {
  const contacts = collectDirectoryContacts(PROJECTS, { activeProjectId: silva.id, workers: DIRECTORY });
  const find = (q, o = { activeProjectId: silva.id }) => findContactForCall(q, contacts, o);

  it('one person with phone: ok (no accents, no case; by name, nickname or trade)', () => {
    expect(find('MARIO')).toMatchObject({ status: 'ok', contact: { name: 'Mario Rojas' } });
    expect(find('el flaco')).toMatchObject({ status: 'ok', contact: { name: 'Mario Rojas' } });
    expect(find('pérez')).toMatchObject({ status: 'ok', contact: { name: 'Juan Pérez' } });
    expect(find('el gasfiter')).toMatchObject({ status: 'ok', contact: { name: 'Mario Rojas' } });
    expect(find('el electrico')).toMatchObject({ status: 'ok', contact: { name: 'Pedro Soto' } });
  });
  it('homonyms: ambiguous, at most 3 candidates', () => {
    const r = find('Juan');
    expect(r.status).toBe('ambiguous');
    expect(ids(r.candidates).sort()).toEqual(['Juan Díaz', 'Juan Pérez']);
    const many = Array.from({ length: 6 }, (_, i) => worker({ id: `wsam0${i}00`, name: `Sam Num${i}`, phone: `+56 9 5555 000${i}` }));
    const r2 = findContactForCall('sam', collectDirectoryContacts([], { workers: many }), {});
    expect(r2.status).toBe('ambiguous');
    expect(r2.candidates).toHaveLength(3);
  });
  it('the ACTIVE job wins the tie of a role ("el electricista" / "el cliente") and so does the project named in the question', () => {
    const two = [worker({ id: 'welec001', name: 'Elena Volt', specialties: ['electrician'], phone: '+56 9 7777 0001' }), worker({ id: 'welec002', name: 'Efrain Amp', specialties: ['electrician'], phone: '+56 9 7777 0002' })];
    const a = job('Obra A', 'Cliente A', [crewOf(two[0], 'electrician')]);
    const b = job('Obra B', 'Cliente B', [crewOf(two[1], 'electrician')]);
    const cs = collectDirectoryContacts([a, b], { activeProjectId: b.id, workers: two });
    expect(findContactForCall('el electricista', cs, { activeProjectId: b.id })).toMatchObject({ status: 'ok', contact: { name: 'Efrain Amp' } });
    expect(findContactForCall('el electricista', cs, { activeProjectId: a.id })).toMatchObject({ status: 'ok', contact: { name: 'Elena Volt' } });
    expect(findContactForCall('el electricista de Obra A', cs, { activeProjectId: b.id })).toMatchObject({ status: 'ok', contact: { name: 'Elena Volt' } });
    expect(findContactForCall('el electricista', cs, {}).status).toBe('ambiguous'); // no active job, nothing to break the tie
  });
  it('a person without usable phone: no_phone (with the contact); the client of the job too', () => {
    expect(find('Luis')).toMatchObject({ status: 'no_phone', contact: { name: 'Luis Mora' } });
    expect(findContactForCall('ana', collectDirectoryContacts([], { workers: DIRECTORY }), {})).toMatchObject({ status: 'no_phone', contact: { name: 'Ana Vera' } });
    expect(find('el cliente de Casa Silva')).toMatchObject({ status: 'no_phone', contact: { name: 'Carmen Silva' } });
    expect(find('el cliente')).toMatchObject({ status: 'no_phone', contact: { name: 'Carmen Silva' } }); // the active job's client
  });
  it('nobody matches (or nothing was said): not_found', () => {
    expect(find('Zacarias')).toEqual({ status: 'not_found' });
    expect(find('')).toEqual({ status: 'not_found' });
    expect(find('   ')).toEqual({ status: 'not_found' });
    expect(find(null)).toEqual({ status: 'not_found' });
    expect(findContactForCall('mario', [], {})).toEqual({ status: 'not_found' });
    expect(findContactForCall('mario', null, null)).toEqual({ status: 'not_found' });
  });
});

// ---- 4. the 'call' intent on the device ----------------------------------------------------------------------------------------------------
describe("copilot.js: the 'call' intent", () => {
  const ask = (q, o = {}) => tryLocalCopilotAnswer(q, { project: silva, projects: PROJECTS, workers: DIRECTORY, lang: 'es', now: NOW, ...o });

  it('es / it / en synonyms are the call intent (and a write command is not)', () => {
    for (const q of ['llama a Mario', 'llamar al gasfiter', 'telefonazo a Mario', 'marca a Mario', 'comunícame con Mario', 'Llámame al flaco']) expect(detectCopilotIntent(q)?.intent, q).toBe('call');
    for (const q of ['chiama Mario', 'telefona a Mario', 'Chiama il gasfiter']) expect(detectCopilotIntent(q)?.intent, q).toBe('call');
    for (const q of ['call Mario', 'dial Mario', 'please call the plumber']) expect(detectCopilotIntent(q)?.intent, q).toBe('call');
    expect(detectCopilotIntent('anota que llamé a Mario')).toBeNull();
    expect(detectCopilotIntent('cuánto gasté')).toBeNull();
  });
  it('"llama a Mario": local, one short vocal sentence + callTarget with the safe tel: href', () => {
    const r = ask('llama a Mario');
    expect(r).toMatchObject({ handled: true, source: 'local', callTarget: { name: 'Mario Rojas', role: 'plumber', phone: '+56 9 1234 5678', href: 'tel:+56912345678', projectName: 'Casa Silva' } });
    expect(r.text).toBe('Encontré a Mario Rojas. Toca el botón para llamar.');
    expect(r.callCandidates).toBeUndefined();
  });
  it('"call Juan" / "chiama Mario": the language of the question is the one of the answer', () => {
    const en = ask('call Juan', { lang: 'es' });
    expect(en.source).toBe('local');
    expect(en.text).toMatch(/Several contacts match.*Juan/);
    expect(en.callCandidates).toHaveLength(2);
    expect(en.callCandidates.every((c) => /^tel:\+?\d{6,15}$/.test(c.href))).toBe(true);
    expect(en.callTarget).toBeUndefined();
    const italian = ask('chiama Mario', { lang: 'es' });
    expect(italian.text).toBe('Ho trovato Mario Rojas. Tocca il pulsante per chiamare.');
    expect(italian.callTarget.href).toBe('tel:+56912345678');
  });
  it('"llama al cliente de Casa Silva": the client has no phone in the schema -> one clear sentence, no number invented', () => {
    const r = ask('llama al cliente de Casa Silva');
    expect(r).toMatchObject({ handled: true, source: 'local', text: 'No tengo un teléfono registrado para Carmen Silva.' });
    expect(r.callTarget).toBeUndefined();
    expect(r.callCandidates).toBeUndefined();
    expect(r.text).not.toMatch(/\d{5,}/);
  });
  it('not found and "who?": one sentence, no card', () => {
    expect(ask('llama a Zacarias')).toMatchObject({ handled: true, text: 'No encontré a nadie con ese nombre en tus contactos.' });
    expect(ask('call Zacarias').text).toBe('I could not find anyone by that name in your contacts.');
    expect(ask('llama').text).toBe('¿A quién quieres llamar?');
    expect(ask('llama a Zacarias').callTarget).toBeUndefined();
  });
  it('works without an open job (general menu) and without any directory (never throws)', () => {
    expect(ask('llama a Mario', { project: null }).callTarget.name).toBe('Mario Rojas');
    expect(ask('llama a Mario', { project: null, projects: [], workers: [] }).text).toBe('No encontré a nadie con ese nombre en tus contactos.');
  });
  it('the words "cliente" or "pagos" in a call do not send the question to Gemini (it is answered here)', () => {
    expect(ask('llama al electricista de Edificio Norte', { project: null })).toMatchObject({ handled: true, callTarget: { name: 'Pedro Soto' } });
  });
});

describe('createGeminiCopilot: a call never touches the network', () => {
  beforeEach(() => seedKey('AIzaFAKEKEY'));
  afterEach(() => seedKey(null));

  it('answers locally, returns the card data and sends nothing (not even the phone) to Gemini', async () => {
    const fetchImpl = vi.fn();
    const getContext = vi.fn(() => 'CONTEXT');
    const agent = createGeminiCopilot({ fetchImpl, getContext, now: () => NOW, getLocalScope: () => ({ project: silva, projects: PROJECTS, workers: DIRECTORY }) });
    const out = await agent('llama a Mario', { lang: 'es' });
    expect(out).toMatchObject({ source: 'local', callTarget: { href: 'tel:+56912345678' } });
    expect(typeof out.text).toBe('string');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(getContext).not.toHaveBeenCalled();
  });
  it('also from the action scope only (no open job)', async () => {
    const fetchImpl = vi.fn();
    const agent = createGeminiCopilot({ fetchImpl, now: () => NOW, getActionScope: () => ({ projects: PROJECTS, reminders: [], activeProjectId: norte.id, workers: DIRECTORY }) });
    const out = await agent('call my electrician');
    expect(out.callTarget.name).toBe('Pedro Soto');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('the context that does travel to Gemini never holds a phone of the directory', () => {
    const src = read('src/lib/copilotContext.js');
    expect(src).not.toMatch(/\.phone\b|emergencyPhone|copilotContacts/);
  });
});

describe('normalizeReply keeps the call data together with the proposal, and only when valid', () => {
  const target = { name: 'Mario Rojas', role: 'plumber', phone: '+56 9 1234 5678', href: 'tel:+56912345678', projectName: 'Casa Silva' };
  it('keeps a valid callTarget / callCandidates; the shape of the plain replies does not change', () => {
    expect(normalizeReply({ text: 'Listo.', source: 'local', callTarget: target })).toEqual({ text: 'Listo.', proposedAction: null, preview: null, callTarget: target });
    const r = normalizeReply({ text: 'Cuál.', callCandidates: [target, { ...target, name: 'Otro' }, { ...target, name: 'Tercero' }, { ...target, name: 'Cuarto' }] });
    expect(r.callCandidates).toHaveLength(3);
    expect(normalizeReply({ text: 'Hola' })).toEqual({ text: 'Hola', proposedAction: null, preview: null });
    expect(normalizeReply('Hola')).toEqual({ text: 'Hola', proposedAction: null, preview: null });
  });
  it('an unsafe href is re-checked and dropped (the card is never built from a javascript: link)', () => {
    expect(normalizeReply({ text: 'x', callTarget: { ...target, href: 'javascript:alert(1)', phone: 'javascript:alert(1)' } })).toEqual({ text: 'x', proposedAction: null, preview: null });
    const r = normalizeReply({ text: 'x', callCandidates: [{ ...target, href: 'javascript:alert(1)', phone: 'x' }, target] });
    expect(r.callCandidates).toHaveLength(1);
    expect(r.callCandidates[0].href).toBe('tel:+56912345678');
    expect(normalizeReply({ text: 'x', callTarget: { name: 'A', href: 'tel:123' } }).callTarget).toBeUndefined();
  });
});

// ---- 5. the card in the chat -----------------------------------------------------------------------------------------------------------------------
describe('AgentChat: the one-tap tel: card', () => {
  let host;
  let root;
  const target = { name: 'Mario Rojas', role: 'plumber', phone: '+56 9 1234 5678', href: 'tel:+56912345678', projectName: 'Casa Silva' };
  const t = (id) => host.querySelector(`[data-testid="${id}"]`);
  const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));
  const ask = async (reply, text = 'llama a Mario') => {
    await act(async () => root.render(h(I18nProvider, { lang: 'es', regionCode: 'CL' }, h(AgentChat, { reply }))));
    const input = t('agent-input');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, text);
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
    await act(async () => t('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await settle();
  };
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('a callTarget draws ONE big link (>= 56 px) with the safe tel: href, the name, the role / job and the number; nothing dials by itself', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    await ask(async () => ({ text: 'Encontré a Mario Rojas. Toca el botón para llamar.', source: 'local', callTarget: target }));
    const a = t('agent-call-link');
    expect(a.tagName).toBe('A');
    expect(a.getAttribute('href')).toBe('tel:+56912345678');
    expect(a.className).toMatch(/min-h-\[56px\]/);
    expect(a.className).toMatch(/active:scale-95/);
    expect(a.textContent).toContain('Mario Rojas');
    expect(a.textContent).toContain('+56 9 1234 5678');
    expect(a.textContent).toContain('Casa Silva');
    expect(host.querySelectorAll('a[href^="tel:"]')).toHaveLength(1);
    expect(host.textContent).toContain('Encontré a Mario Rojas.');
    expect(open).not.toHaveBeenCalled(); // no window.open, no location change: the person taps
    expect(window.location.href).not.toMatch(/^tel:/);
    open.mockRestore();
  });
  it('callCandidates draw a compact tel: button (>= 44 px) per candidate, at most 3', async () => {
    const cands = ['Uno', 'Dos', 'Tres', 'Cuatro'].map((n, i) => ({ ...target, name: `Juan ${n}`, phone: `+56 9 111${i} 2222`, href: `tel:+569111${i}2222` }));
    await ask(async () => ({ text: 'Hay varios.', source: 'local', callCandidates: cands }));
    const links = [...host.querySelectorAll('[data-testid="agent-call-candidate"]')];
    expect(links).toHaveLength(3);
    for (const a of links) {
      expect(a.getAttribute('href')).toMatch(/^tel:\+?[0-9]{6,15}$/);
      expect(a.className).toMatch(/min-h-\[44px\]/);
    }
    expect(links[0].textContent).toContain('Juan Uno');
    expect(t('agent-call-link')).toBeNull();
  });
  it('a plain answer has no call card; an unsafe href never reaches the DOM', async () => {
    await ask(async () => 'Solo texto.');
    expect(t('agent-call')).toBeNull();
    await ask(async () => ({ text: 'x', callTarget: { ...target, href: 'javascript:alert(1)', phone: 'javascript:alert(1)' } }), 'otra');
    expect(host.querySelector('a[href^="javascript"]')).toBeNull();
    expect(t('agent-call-link')).toBeNull();
  });
  it('is quiet and OLED: no border, no gray background, no focus ring on the card', async () => {
    await ask(async () => ({ text: 'ok', callTarget: target }));
    const html = t('agent-call').outerHTML;
    expect(html).not.toMatch(/\bborder(-\w+)?\b|\bbg-(gray|neutral|slate|zinc)-|\bring-|\bdivide-/);
  });
  it('the chat keeps the source of the labels in the 6 languages', () => {
    const src = read('src/lib/dict_p11.js');
    expect((src.match(/"studio\.chat\.call\.to"/g) || []).length).toBe(6);
    expect((src.match(/"studio\.chat\.call\.client"/g) || []).length).toBe(6);
  });
});

// ---- 6. no import cycle ---------------------------------------------------------------------------------------------------------------------------
describe('no import cycle between copilot.js and copilotAudit.js', () => {
  const importsOf = (file) => {
    const src = read(file);
    // `import x from './a.js'`, `export { x } from './a.js'` and the bare `import './a.js'`
    return [...src.matchAll(/(?:^|;)[ \t]*(?:import|export)\b[^;'"]*?['"](\.[^'"]+)['"]/gm)].map((m) => resolve(dirname(resolve(process.cwd(), file)), m[1])).map((p) => (p.endsWith('.js') || p.endsWith('.jsx') ? p : `${p}.js`));
  };
  const reaches = (from, target, seen = new Set()) => {
    for (const dep of importsOf(from)) {
      if (dep === resolve(process.cwd(), target)) return true;
      if (seen.has(dep) || !existsSync(dep)) continue;
      seen.add(dep);
      if (reaches(dep.replace(`${process.cwd()}/`, ''), target, seen)) return true;
    }
    return false;
  };
  it('copilotAudit.js (and the contacts module) cannot reach copilot.js through any import', () => {
    expect(reaches('src/lib/copilotAudit.js', 'src/lib/copilot.js')).toBe(false);
    expect(reaches('src/lib/copilotContacts.js', 'src/lib/copilot.js')).toBe(false);
    expect(reaches('src/lib/copilot.js', 'src/lib/copilotAudit.js')).toBe(true); // the one direction that remains
  });
  it('the helpers that the auditor needed are still exported by copilot.js (nothing was lost)', async () => {
    const audit = await import('../src/lib/copilotAudit.js');
    const p = job('X', 'C');
    expect(typeof formatMoney).toBe('function');
    expect(formatMoney(p, 1500)).toBe(audit.formatMoney(p, 1500));
    expect(budgetOf(p, 5000, NOW)).toBe(5000);
    expect(audit.budgetOf(p, 5000, NOW)).toBe(5000);
  });
});
