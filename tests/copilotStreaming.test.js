// @vitest-environment happy-dom
// Lote 10B: progressive (SSE) answers of the Copilot. Transport (gemini.js): `onChunk(accumulatedText)` switches the call to :streamGenerateContent?alt=sse and reads the
// stream; without it, or when the answer is plain JSON, everything works as before. Wiring (copilot.js) and the panel (AgentChat): one assistant bubble that grows
// while the words arrive and is consolidated at the end; a local answer never streams.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { GEMINI_BASE } from '../src/lib/geminiRequests.js';
import { InvoiceError, candidateText, geminiGenerate } from '../src/lib/gemini.js';
import { createGeminiCopilot, chatText } from '../src/lib/copilot.js';
import { buildCopilotContext } from '../src/lib/copilotContext.js';
import AgentChat from '../src/components/AgentChat.jsx';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { DICT } from '../src/lib/dict.js';
import { newProject } from '../src/lib/projects.js';
import { geminiReply, seedKey, TEST_KEY } from './helpers/gemini.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const enc = new TextEncoder();
const evt = (text, extra = {}) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }], ...extra })}\r\n\r\n`;
const bytes = (s) => enc.encode(s);

/** An SSE answer: `chunks` (strings / Uint8Array) are the network reads; `fail` ends the stream with an error after them instead of closing it. */
const sse = (chunks, { fail = null, status = 200, type = 'text/event-stream; charset=utf-8' } = {}) => {
  let i = 0;
  const body = new ReadableStream({
    pull(c) {
      if (i < chunks.length) {
        const ch = chunks[i++];
        c.enqueue(typeof ch === 'string' ? bytes(ch) : ch);
      } else if (fail) c.error(fail); // (queued chunks are dropped by an error, so the cut comes on a later pull)
      else c.close();
    },
  });
  return { ok: true, status, headers: { get: (k) => (k.toLowerCase() === 'content-type' ? type : null) }, body, json: async () => { throw new Error('not json'); } };
};
/** A hand-made reader, to see exactly what the transport does with it (cancel / release). `reads` = results in order; a function = a read that waits. */
const fakeStream = (reads) => {
  const reader = {
    read: vi.fn(() => {
      const next = reads.shift();
      return typeof next === 'function' ? next(reader) : next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? { done: true });
    }),
    cancel: vi.fn(async () => {
      reader.onCancel?.();
    }),
  };
  return { reader, res: { ok: true, status: 200, headers: { get: () => 'text/event-stream' }, body: { getReader: () => reader }, json: async () => { throw new Error('not json'); } } };
};
const val = (s) => ({ done: false, value: bytes(s) });
/** a read that waits until the reader is cancelled (a stalled connection), then reports the end like a real stream does */
const stall = (reader) => new Promise((resolve) => { reader.onCancel = () => resolve({ done: true }); });

const run = (fetchImpl, o = {}) => geminiGenerate({ bodyFor: () => ({ q: 1 }), key: TEST_KEY, fetchImpl, models: ['m1', 'm2'], ...o });

describe('gemini.js transport: SSE with onChunk', () => {
  it('multi-packet stream: accumulated text in order, an event cut in two reads, a multi-byte letter cut in two, comments / blank lines / [DONE] ignored', async () => {
    const full = bytes(evt('¡Ñandú'));
    const cut = full.indexOf(0xc3) + 1; // splits the two bytes of "Ñ"
    const second = evt(' y más gasto');
    const calls = [];
    const fetchImpl = vi.fn(async (url, init) => (calls.push({ url, init }), sse([': keep-alive\n\n', full.slice(0, cut), full.slice(cut), second.slice(0, 60), second.slice(60), '\n', 'data: [DONE]\n\n'])));
    const seen = [];
    const payload = await run(fetchImpl, { onChunk: (t) => seen.push(t) });
    expect(seen).toEqual(['¡Ñandú', '¡Ñandú y más gasto']);
    expect(candidateText(payload)).toBe('¡Ñandú y más gasto'); // resolves the complete text, in the shape of a normal answer
    expect(chatText(payload)).toBe('¡Ñandú y más gasto');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${GEMINI_BASE}/m1:streamGenerateContent?alt=sse`);
    expect(calls[0].init.headers['x-goog-api-key']).toBe(TEST_KEY); // same headers, same key as the JSON call
    expect(calls[0].init.headers['content-type']).toBe('application/json');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(calls[0].init.body)).toEqual({ q: 1 });
  });

  it('events with no new text are skipped; junk lines, other fields and bad JSON never break the stream; the last line without a newline counts', async () => {
    const fetchImpl = async () => sse(['event: message\n', 'id: 7\n', 'data: {not json}\n\n', evt(''), evt('A'), 'data: {"candidates":[{"finishReason":"STOP"}]}\n\n', evt('B').trimEnd()]);
    const seen = [];
    const payload = await run(fetchImpl, { onChunk: (t) => seen.push(t) });
    expect(seen).toEqual(['A', 'AB']);
    expect(candidateText(payload)).toBe('AB');
  });

  it('a blocked prompt arrives in the stream: the payload keeps promptFeedback so the caller can say "unreadable"', async () => {
    const payload = await run(async () => sse([`data: ${JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } })}\n\n`]), { onChunk: () => {} });
    expect(payload.promptFeedback.blockReason).toBe('SAFETY');
    expect(candidateText(payload)).toBe('');
  });

  it('closes the reader when the stream ends well', async () => {
    const { reader, res } = fakeStream([val(evt('Hola')), { done: true }]);
    await run(async () => res, { onChunk: () => {} });
    expect(reader.cancel).toHaveBeenCalledTimes(1);
  });
});

describe('gemini.js transport: fallback, 100 % backwards compatible', () => {
  it('without onChunk: the JSON endpoint and the very same flow as always (a stream-looking answer is not even touched)', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => (calls.push(String(url)), geminiReply('Hola'));
    const payload = await run(fetchImpl);
    expect(calls).toEqual([`${GEMINI_BASE}/m1:generateContent`]);
    expect(candidateText(payload)).toBe('Hola');
    for (const notAFunction of [undefined, null, 'x', 5, {}, true]) {
      const urls = [];
      await run(async (u) => (urls.push(String(u)), geminiReply('x')), { onChunk: notAFunction });
      expect(urls[0]).toMatch(/:generateContent$/);
    }
  });

  it('onChunk + application/json (a mock, a proxy, a server without SSE): the JSON is read, onChunk gets the full text once, the same text resolves', async () => {
    const seen = [];
    const payload = await run(async () => geminiReply('Respuesta completa'), { onChunk: (t) => seen.push(t) });
    expect(seen).toEqual(['Respuesta completa']);
    expect(candidateText(payload)).toBe('Respuesta completa');
    // a JSON answer that does have a body reader: it is still read as JSON (the content type decides)
    const seen2 = [];
    const json = { candidates: [{ content: { parts: [{ text: 'uno ' }, { text: 'dos' }] } }] };
    const res = { ok: true, status: 200, headers: { get: () => 'application/json' }, body: { getReader: () => { throw new Error('must not be used'); } }, json: async () => json };
    expect(await run(async () => res, { onChunk: (t) => seen2.push(t) })).toBe(json);
    expect(seen2).toEqual(['uno dos']);
  });

  it('text/event-stream without a readable body falls back to JSON; an empty answer never calls onChunk', async () => {
    const seen = [];
    const res = { ok: true, status: 200, headers: { get: () => 'text/event-stream' }, body: null, json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }) };
    await run(async () => res, { onChunk: (t) => seen.push(t) });
    expect(seen).toEqual(['ok']);
    const none = [];
    await run(async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) }), { onChunk: (t) => none.push(t) });
    expect(none).toEqual([]);
  });

  it('HTTP errors are mapped exactly as in the JSON call (bad key, quota with its wait, trouble on both models)', async () => {
    const fail = (status) => async () => ({ ok: false, status, headers: { get: () => null }, json: async () => ({ error: { message: '' } }) });
    await expect(run(fail(401), { onChunk: () => {} })).rejects.toMatchObject({ code: 'bad_key' });
    await expect(run(fail(429), { onChunk: () => {} })).rejects.toMatchObject({ code: 'rate_limited' });
    const calls = [];
    await expect(run(async (u) => (calls.push(String(u)), fail(503)()), { onChunk: () => {} })).rejects.toMatchObject({ code: 'upstream' });
    expect(calls).toEqual([`${GEMINI_BASE}/m1:streamGenerateContent?alt=sse`, `${GEMINI_BASE}/m2:streamGenerateContent?alt=sse`]); // the model fallback still works
    await expect(run(async () => { throw new TypeError('offline'); }, { onChunk: () => {} })).rejects.toMatchObject({ code: 'network' });
  });
});

describe('gemini.js transport: clean endings', () => {
  it('a stream cut mid-flight: the words already shown stay, the call rejects with a typed error, the reader is released, nothing hangs', async () => {
    const seen = [];
    const err = run(async () => sse([evt('Hola')], { fail: new TypeError('connection lost') }), { onChunk: (t) => seen.push(t) });
    await expect(err).rejects.toMatchObject({ code: 'network' });
    expect(seen).toEqual(['Hola']);
    expect(await err.catch((e) => e)).toBeInstanceOf(InvoiceError);
    const { reader, res } = fakeStream([val(evt('Hola')), new TypeError('boom')]);
    await expect(run(async () => res, { onChunk: () => {} })).rejects.toMatchObject({ code: 'network' });
    expect(reader.cancel).toHaveBeenCalledTimes(1);
  });

  it('cut BEFORE any word: the next model gets its chance (the user saw nothing yet); cut AFTER words: no restart, so the text never jumps back', async () => {
    const urls = [];
    let n = 0;
    const flaky = async (u) => (urls.push(String(u)), ++n === 1 ? sse([], { fail: new TypeError('x') }) : sse([evt('Segunda')]));
    const seen = [];
    expect(candidateText(await run(flaky, { onChunk: (t) => seen.push(t) }))).toBe('Segunda');
    expect(urls).toHaveLength(2);
    expect(seen).toEqual(['Segunda']);

    const after = [];
    const midway = vi.fn(async () => sse([evt('Hola')], { fail: new TypeError('x') }));
    await expect(run(midway, { onChunk: (t) => after.push(t) })).rejects.toMatchObject({ code: 'network' });
    expect(midway).toHaveBeenCalledTimes(1);
  });

  it('aborting the signal while the stream is open: rejects "cancelled" and cancels the reader', async () => {
    const ctl = new AbortController();
    const { reader, res } = fakeStream([val(evt('Hola')), stall]);
    const seen = [];
    const p = run(async () => res, { signal: ctl.signal, onChunk: (t) => seen.push(t) });
    await vi.waitFor(() => expect(seen).toEqual(['Hola']));
    ctl.abort();
    await expect(p).rejects.toMatchObject({ code: 'cancelled' });
    expect(reader.cancel).toHaveBeenCalled();
  });

  it('a stalled stream ends with the deadline of the call (timeout) and releases the reader', async () => {
    const { reader, res } = fakeStream([stall]);
    await expect(run(async () => res, { onChunk: () => {}, deadline: Date.now() + 40 })).rejects.toMatchObject({ code: 'timeout' });
    expect(reader.cancel).toHaveBeenCalled();
  });
});

describe('copilot.js: onChunk travels only with questions that go to the network', () => {
  beforeEach(() => seedKey());
  const NOW = Date.UTC(2026, 10, 11, 12);
  const job = () => ({ ...newProject({ regionCode: 'CL', name: 'Casa Norte', startDate: '2026-11-01', endDate: '2026-12-01', now: NOW }), expenses: [{ id: 'e1', at: NOW - 1000, supplier: 'S', description: 'Cemento', category: 'material', amount: 3000 }] });
  const agent = (fetchImpl, o = {}) => createGeminiCopilot({ fetchImpl, getContext: () => buildCopilotContext({ projects: [job()], active: job(), view: 'project', now: NOW }), getLocalScope: () => ({ project: job(), budget: 10000 }), now: () => NOW, ...o });

  it('a network question streams: progressive text in order, the full answer is returned', async () => {
    const urls = [];
    const fetchImpl = async (u) => (urls.push(String(u)), sse([evt('El mortero '), evt('1:3 sirve').slice(0, 30), evt('1:3 sirve').slice(30)]));
    const seen = [];
    const answer = await agent(fetchImpl)('¿Qué dosificación de mortero uso?', { lang: 'es', onChunk: (t) => seen.push(t) });
    expect(seen).toEqual(['El mortero ', 'El mortero 1:3 sirve']);
    expect(answer).toBe('El mortero 1:3 sirve');
    expect(urls[0]).toContain(':streamGenerateContent?alt=sse');
  });

  it('a local answer (source local) stays instant: no request, no stream, onChunk is never called', async () => {
    const fetchImpl = vi.fn();
    const onChunk = vi.fn();
    expect(await agent(fetchImpl)('¿Cuánto llevo gastado?', { lang: 'es', onChunk })).toMatch(/3\.000/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onChunk).not.toHaveBeenCalled();
  });

  it('without onChunk the agent is exactly the old one (JSON endpoint, same answer)', async () => {
    const urls = [];
    const answer = await agent(async (u) => (urls.push(String(u)), geminiReply('Listo.')))('¿Qué dosificación de mortero uso?', { lang: 'es' });
    expect(answer).toBe('Listo.');
    expect(urls[0]).toMatch(/:generateContent$/);
  });

  it('a JSON answer with onChunk still works; a listener that throws never breaks the answer', async () => {
    const seen = [];
    expect(await agent(async () => geminiReply('Todo bien.'))('¿Qué dosificación de mortero uso?', { onChunk: (t) => seen.push(t) })).toBe('Todo bien.');
    expect(seen).toEqual(['Todo bien.']);
    const boom = () => { throw new Error('ui exploded'); };
    expect(await agent(async () => sse([evt('Hola'), evt(' otra')]))('¿Qué dosificación de mortero uso?', { onChunk: boom })).toBe('Hola otra');
  });

  it('a blocked stream is "unreadable" and a missing key sends nothing', async () => {
    await expect(agent(async () => sse([`data: ${JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } })}\n\n`]))('¿Qué dosificación de mortero uso?', { onChunk: () => {} })).rejects.toMatchObject({ code: 'unreadable' });
    seedKey(null);
    const fetchImpl = vi.fn();
    await expect(agent(fetchImpl)('¿Qué dosificación de mortero uso?', { onChunk: () => {} })).rejects.toMatchObject({ code: 'no_key' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('AgentChat: one bubble that grows and is consolidated', () => {
  let host;
  let root;
  const flush = (ms = 0) => act(async () => new Promise((r) => setTimeout(r, ms)));
  const q = (id) => host.querySelector(`[data-testid="${id}"]`);
  const agentBubbles = () => [...host.querySelectorAll('[data-role="agent"]')];
  const allBubbles = () => [...host.querySelectorAll('[data-testid^="agent-msg-"]')];
  const draw = (reply) => act(async () => root.render(React.createElement(I18nProvider, { lang: 'es', regionCode: 'CL' }, React.createElement(AgentChat, { reply }))));
  const send = async (text) => {
    const input = q('agent-input');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, text);
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
    await act(async () => q('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await flush();
  };
  /** an agent whose words and ending the test releases by hand */
  const manual = () => {
    const c = { opts: null };
    c.reply = (text, opts) => new Promise((resolve, reject) => { c.opts = opts; c.finish = resolve; c.fail = reject; });
    return c;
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

  it('the partial text appears in ONE assistant bubble (the dots go away), grows chunk by chunk and the final answer replaces it without a second bubble', async () => {
    const c = manual();
    await draw(c.reply);
    await send('¿Qué hago con la grieta?');
    expect(q('agent-thinking')).not.toBeNull(); // waiting for the first words
    expect(typeof c.opts.onChunk).toBe('function');
    await act(async () => c.opts.onChunk('Revisa'));
    expect(q('agent-thinking')).toBeNull();
    expect(agentBubbles().map((b) => b.textContent)).toEqual(['Revisa']);
    await act(async () => c.opts.onChunk('Revisa el ancho'));
    expect(agentBubbles().map((b) => b.textContent)).toEqual(['Revisa el ancho']);
    const id = agentBubbles()[0].getAttribute('data-testid');
    await act(async () => c.finish('Revisa el ancho de la grieta.'));
    await flush();
    expect(agentBubbles().map((b) => b.textContent)).toEqual(['Revisa el ancho de la grieta.']);
    expect(agentBubbles()[0].getAttribute('data-testid')).toBe(id); // the very same bubble
    expect(allBubbles()).toHaveLength(2); // the question and ONE answer
    expect(q('agent-thinking')).toBeNull();
  });

  it('the consolidated answer is part of the conversation that travels with the next question (once)', async () => {
    const asked = [];
    let n = 0;
    const reply = async (text, o) => {
      asked.push(JSON.parse(JSON.stringify(o.history)));
      o.onChunk(`r${++n}`);
      return `respuesta ${n}`;
    };
    await draw(reply);
    await send('uno');
    await send('dos');
    expect(asked[1].map((m) => [m.role, m.text])).toEqual([['user', 'uno'], ['agent', 'respuesta 1']]);
    expect(agentBubbles().map((b) => b.textContent)).toEqual(['respuesta 1', 'respuesta 2']);
  });

  it('a failure after some words turns that same bubble into the quiet sentence (no duplicate, not part of the history)', async () => {
    const c = manual();
    await draw(c.reply);
    await send('pregunta');
    await act(async () => c.opts.onChunk('Medio dicho'));
    await act(async () => c.fail(new InvoiceError('network')));
    await flush();
    expect(agentBubbles().map((b) => b.textContent)).toEqual([DICT.es['studio.chat.err.network']]);
    expect(q('agent-thinking')).toBeNull();
  });

  it('an answer that arrives without any chunk (local, JSON, echo) is one instant bubble, as before', async () => {
    await draw(async () => 'Gastado: $3.000');
    await send('¿Cuánto llevo gastado?');
    expect(agentBubbles().map((b) => b.textContent)).toEqual(['Gastado: $3.000']);
    expect(allBubbles()).toHaveLength(2);
  });

  it('a failure with no words at all is the quiet sentence in one bubble', async () => {
    await draw(async () => { throw new InvoiceError('no_key'); });
    await send('hola');
    expect(agentBubbles().map((b) => b.textContent)).toEqual([DICT.es['studio.chat.err.no_key']]);
  });

  it('closing the panel aborts the request in flight; words that arrive afterwards are ignored', async () => {
    const c = manual();
    await draw(c.reply);
    await send('pregunta');
    const { signal, onChunk } = c.opts;
    expect(signal.aborted).toBe(false);
    act(() => root.unmount());
    expect(signal.aborted).toBe(true);
    expect(() => onChunk('tarde')).not.toThrow();
    root = createRoot(host); // (the afterEach unmounts it)
  });

  it('END TO END: the real agent over an SSE stream, with the event cut in two reads, grows ONE bubble; a local metric answers at once without the network', async () => {
    seedKey();
    const NOW = Date.now();
    const project = { ...newProject({ regionCode: 'CL', name: 'Casa Norte', startDate: '2026-11-01', endDate: '2026-12-01', now: NOW }), expenses: [{ id: 'e1', at: NOW - 1000, supplier: 'S', description: 'Cemento', category: 'material', amount: 3000 }] };
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      const e = evt('Usa 1:3');
      return sse([evt('Mezcla '), e.slice(0, 25), e.slice(25), evt('. Listo.').trimEnd()]);
    };
    const reply = createGeminiCopilot({ fetchImpl, getContext: () => 'DATA', getLocalScope: () => ({ project, budget: 10000 }) });
    await draw(reply);
    await send('¿Qué dosificación de mortero uso?');
    await flush(20);
    expect(agentBubbles().map((b) => b.textContent)).toEqual(['Mezcla Usa 1:3. Listo.']);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(':streamGenerateContent?alt=sse');
    await send('¿Cuánto llevo gastado?');
    expect(agentBubbles()).toHaveLength(2);
    expect(agentBubbles()[1].textContent).toMatch(/3\.000/);
    expect(calls).toHaveLength(1); // the metric never touched the network
    expect(allBubbles()).toHaveLength(4);
  });
});
