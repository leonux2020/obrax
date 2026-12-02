// @vitest-environment happy-dom
// CUBRAX Studio, phase 2 step 1: responsive switch (phone <1024 / desktop >=1024), three-column layout, Copilot mock chat, OLED markup.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import App from '../src/App.jsx';
import DesktopLayout from '../src/components/DesktopLayout.jsx';
import AgentChat from '../src/components/AgentChat.jsx';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { DESKTOP_MIN_WIDTH, isDesktopWidth } from '../src/lib/useIsDesktop.js';
import { COPILOT_LIMITS, cleanReply, createEchoCopilot } from '../src/lib/copilot.js';
import { newProject } from '../src/lib/projects.js';
import { projectStore } from '../src/lib/projectStore.js';
import { DICT } from '../src/lib/dict.js';
import { q, flush, click, createHost, createProjectViaDraft } from './helpers/appHarness.js';
import { setViewport, PHONE, DESKTOP } from './helpers/viewport.js';
import { geminiFetch, geminiReply, seedKey, TEST_KEY } from './helpers/gemini.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
const wrap = (el) => h(I18nProvider, { lang: 'es', regionCode: 'CL' }, el);
const echoChat = () => h(AgentChat, { reply: createEchoCopilot({ delayMs: 0 }) });
const read = (f) => readFileSync(`src/${f}`, 'utf8');
const setNative = async (el, value) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('the rule: from 1024 px it is a desktop', () => {
  it('isDesktopWidth: 1023 no, 1024 yes, garbage never', () => {
    expect(DESKTOP_MIN_WIDTH).toBe(1024);
    expect(isDesktopWidth(1023)).toBe(false);
    expect(isDesktopWidth(1024)).toBe(true);
    expect(isDesktopWidth(1920)).toBe(true);
    for (const bad of [NaN, undefined, null, '1280', 0, -5, Infinity, {}]) expect(isDesktopWidth(bad)).toBe(false);
  });
});

describe('the echo agent contract', () => {
  const t = (k) => ({ 'studio.chat.echo': 'Analizando...' })[k];
  it('answers "Analizando... <text>" and nothing leaves the device (a pure local function)', async () => {
    const echo = createEchoCopilot({ delayMs: 0 });
    expect(await echo('losa de 20 m2', { t })).toBe('Analizando... losa de 20 m2');
  });
  it('cleanReply keeps strings, trims and bounds them; anything else is an empty answer', () => {
    expect(cleanReply('  hola ')).toBe('hola');
    expect(cleanReply('x'.repeat(COPILOT_LIMITS.replyChars + 50))).toHaveLength(COPILOT_LIMITS.replyChars);
    for (const bad of [undefined, null, NaN, 42, {}, []]) expect(cleanReply(bad)).toBe('');
  });
});

describe('AgentChat', () => {
  let host;
  let root;
  const draw = async (el) => act(async () => root.render(wrap(el)));
  const scoped = (id) => host.querySelector(`[data-testid="${id}"]`);
  const send = async (text) => {
    await setNative(scoped('agent-input'), text);
    await act(async () => {
      scoped('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush(10);
  };
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('shows one quiet privacy notice (what goes to Gemini) that stays visible and is not part of the conversation', async () => {
    await draw(echoChat());
    const note = scoped('agent-privacy');
    expect(note).not.toBeNull();
    expect(note.textContent).toBe(DICT.es['studio.chat.privacy']);
    expect(host.querySelector('[role="log"]').contains(note)).toBe(false);
    await setNative(scoped('agent-input'), 'hola');
    await act(async () => scoped('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await flush(10);
    expect(scoped('agent-privacy')).not.toBeNull(); // still there after the first message
    expect(host.querySelectorAll('[data-role]').length).toBe(2); // and it is not a bubble
  });

  it('shows which job is in context: its name, or "Todos los proyectos" when none is open (6 languages)', async () => {
    await draw(h(AgentChat, { reply: createEchoCopilot({ delayMs: 0 }), scope: 'Casa Norte' }));
    expect(scoped('agent-scope').textContent).toBe('Casa Norte');
    expect(host.querySelector('[role="log"]').contains(scoped('agent-scope'))).toBe(false);
    for (const empty of [undefined, null, '', '   ', 42]) {
      await draw(h(AgentChat, { reply: createEchoCopilot({ delayMs: 0 }), scope: empty }));
      expect(scoped('agent-scope').textContent, String(empty)).toBe(DICT.es['studio.chat.scope.all']);
    }
    expect(DICT.es['studio.chat.scope.all']).toBe('Todos los proyectos');
    for (const lang of ['en', 'pt', 'it', 'fr', 'de']) expect(DICT[lang]['studio.chat.scope.all'], lang).toBeTruthy();
  });

  describe('camera (one compressed photo with the question)', () => {
    const JPG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//AAAA';
    const file = () => new File(['x'], 'foto.jpg', { type: 'image/jpeg' });
    const pick = async (f = file()) => {
      const input = scoped('agent-photo-input');
      Object.defineProperty(input, 'files', { value: [f], configurable: true });
      await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
      await flush(10);
    };
    const submit = async () => {
      await act(async () => scoped('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
      await flush(10);
    };
    const mount = async (over = {}) => {
      const seen = { compress: [], asked: [] };
      const compress = async (f, now, env) => (seen.compress.push({ f, env }), { dataUrl: JPG, width: 10, height: 8 });
      await draw(h(AgentChat, { reply: async (text, o) => (seen.asked.push({ text, ...o, history: JSON.parse(JSON.stringify(o.history)) }), 'ok'), compress, ...over }));
      return seen;
    };

    it('a 48 px camera button next to the microphone opens a hidden image input (camera first)', async () => {
      await mount();
      const btn = scoped('agent-camera');
      expect(btn.className).toMatch(/\bh-12 w-12\b/);
      expect(btn.className).toMatch(/active:scale-95/);
      expect(btn.getAttribute('aria-label')).toBe(DICT.es['photo.camera']);
      const input = scoped('agent-photo-input');
      expect(input.type).toBe('file');
      expect(input.getAttribute('accept')).toBe('image/*');
      expect(input.getAttribute('capture')).toBe('environment');
      expect(input.className).toContain('hidden');
    });

    it('picking a photo compresses it with the shared compressor (no date stamp), shows a small preview and lets you remove it', async () => {
      const seen = await mount();
      expect(scoped('agent-photo-thumb')).toBeNull();
      expect(scoped('agent-send').disabled).toBe(true);
      await pick();
      expect(seen.compress).toHaveLength(1);
      expect(seen.compress[0].env).toMatchObject({ stamp: false });
      expect(scoped('agent-photo-thumb').getAttribute('src')).toBe(JPG);
      expect(scoped('agent-send').disabled).toBe(false); // a photo alone can be sent
      const rm = scoped('agent-photo-remove');
      expect(rm.getAttribute('aria-label')).toBe(DICT.es['photo.delete']);
      expect(rm.className).toMatch(/active:scale-95/);
      await click(rm);
      expect(scoped('agent-photo-thumb')).toBeNull();
      expect(scoped('agent-send').disabled).toBe(true);
      expect(scoped('agent-photo-input').value).toBe('');
    });

    it('sending hands the photo to the agent, clears it, and the conversation keeps no base64', async () => {
      const seen = await mount();
      await pick();
      await setNative(scoped('agent-input'), '¿Qué ves?');
      await submit();
      expect(seen.asked).toHaveLength(1);
      expect(seen.asked[0]).toMatchObject({ text: '¿Qué ves?', image: JPG });
      expect(scoped('agent-photo-thumb')).toBeNull(); // cleared after sending
      expect(scoped('agent-input').value).toBe('');
      const mine = host.querySelector('[data-role="user"]');
      expect(mine.textContent).toContain('¿Qué ves?');
      expect(mine.textContent).toContain(DICT.es['studio.chat.photo.sent']);
      expect(host.innerHTML).not.toContain('base64');
      await setNative(scoped('agent-input'), '¿Es grave?');
      await submit();
      expect(seen.asked[1].image).toBeUndefined(); // the photo did not stay for the next question
      expect(JSON.stringify(seen.asked[1].history)).not.toContain('base64');
      expect(seen.asked[1].history.map((m) => m.text)).toEqual(['¿Qué ves?', 'ok']);
    });

    it('a photo with no text is sent on its own', async () => {
      const seen = await mount();
      await pick();
      await submit();
      expect(seen.asked).toHaveLength(1);
      expect(seen.asked[0]).toMatchObject({ text: '', image: JPG });
      expect(host.querySelector('[data-role="user"]').textContent).toBe(DICT.es['studio.chat.photo.sent']);
    });

    it('a file that cannot be read is one quiet sentence; the chat keeps working', async () => {
      const { PhotoError } = await import('../src/lib/photos.js');
      await mount({ compress: async () => { throw new PhotoError('decode'); } });
      await pick();
      expect(scoped('agent-photo-issue').textContent).toBe(DICT.es['photo.err.decode']);
      expect(scoped('agent-photo-thumb')).toBeNull();
      expect(scoped('agent-input')).not.toBeNull();
    });

    it('it reuses the photo pipeline of the app: no canvas / compressor of its own in the chat', () => {
      const src = read('components/AgentChat.jsx');
      expect(src).toMatch(/import \{[^}]*compressImage[^}]*\} from '..\/lib\/photos\.js'/);
      expect(src).not.toMatch(/createElement\('canvas'\)|toDataURL|getContext\(/);
    });
  });

  describe('microphone (dictation of the question)', () => {
    class FakeRec {
      constructor() { FakeRec.last = this; }
      start() { this.onaudiostart?.(); }
      stop() { this.onend?.(); }
      abort() {}
      say(text) { this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] }); }
    }
    afterEach(() => { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; FakeRec.last = null; });

    it('no SpeechRecognition: no microphone, the chat works as always', async () => {
      delete window.SpeechRecognition; delete window.webkitSpeechRecognition;
      await draw(echoChat());
      expect(scoped('agent-mic')).toBeNull();
      expect(scoped('agent-input')).not.toBeNull();
      expect(scoped('agent-send')).not.toBeNull();
    });

    it('with support: a 48 px button that dictates into the field in the active language and NEVER sends by itself', async () => {
      window.SpeechRecognition = FakeRec;
      const asked = [];
      await draw(h(AgentChat, { reply: async (q) => { asked.push(q); return 'ok'; } }));
      const mic = scoped('agent-mic');
      expect(mic).not.toBeNull();
      expect(mic.className).toMatch(/\bh-12 w-12\b/);
      expect(mic.getAttribute('aria-label')).toBe(DICT.es['log.dictate']);
      expect(mic.getAttribute('aria-pressed')).toBe('false');
      await setNative(scoped('agent-input'), 'Hola');
      await click(mic);
      expect(FakeRec.last.lang).toBe('es-CL'); // Spanish, with the market's own locale (speechLocale)
      expect(mic.getAttribute('aria-pressed')).toBe('true');
      expect(mic.getAttribute('aria-label')).toBe(DICT.es['log.dictate.stop']);
      await act(async () => FakeRec.last.say('cuánto gasté esta semana'));
      expect(scoped('agent-input').value).toBe('Hola cuánto gasté esta semana');
      expect(scoped('agent-send').disabled).toBe(true); // nothing is sent while listening
      await click(mic); // stop
      expect(mic.getAttribute('aria-pressed')).toBe('false');
      expect(asked).toEqual([]); // reviewed by the user first
      expect(scoped('agent-input').value).toMatch(/^Hola cuánto gasté esta semana/);
      expect(scoped('agent-send').disabled).toBe(false);
      await act(async () => scoped('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
      await flush(10);
      expect(asked).toHaveLength(1);
      expect(scoped('agent-input').value).toBe('');
    });

    it('a denied microphone is one quiet sentence, not an error screen', async () => {
      window.SpeechRecognition = FakeRec;
      await draw(echoChat());
      await click(scoped('agent-mic'));
      await act(async () => FakeRec.last.onerror?.({ error: 'not-allowed' }));
      expect(scoped('agent-mic-issue').textContent).toBe(DICT.es['log.dictateDenied']);
      expect(scoped('agent-chat')).not.toBeNull();
    });
  });

  it('starts clean: an invitation, no messages, the send button waits for text', async () => {
    await draw(echoChat());
    expect(scoped('agent-empty')).not.toBeNull();
    expect(scoped('agent-send').disabled).toBe(true);
    await setNative(scoped('agent-input'), '   ');
    expect(scoped('agent-send').disabled).toBe(true); // blank is nothing
  });

  it('a question shows on the right, the echo "Analizando..." answers on the left, the input is cleared', async () => {
    await draw(echoChat());
    await send('  ¿Cuánto cemento?  ');
    const msgs = [...host.querySelectorAll('[data-role]')];
    expect(msgs.map((m) => m.dataset.role)).toEqual(['user', 'agent']);
    expect(msgs[0].textContent).toBe('¿Cuánto cemento?');
    expect(msgs[1].textContent).toBe('Analizando... ¿Cuánto cemento?');
    expect(scoped('agent-input').value).toBe('');
    expect(scoped('agent-empty')).toBeNull();
    expect(scoped('agent-thinking')).toBeNull();
  });

  it('shows the typing dots while the agent works, and accepts one question at a time', async () => {
    let finish;
    const slow = () => new Promise((resolve) => (finish = resolve));
    await draw(h(AgentChat, { reply: slow }));
    await send('uno');
    expect(scoped('agent-thinking')).not.toBeNull();
    expect(scoped('agent-send').disabled).toBe(true);
    await send('dos'); // ignored while thinking
    expect(host.querySelectorAll('[data-role="user"]')).toHaveLength(1);
    await act(async () => finish('respuesta'));
    expect(scoped('agent-thinking')).toBeNull();
    expect(host.querySelectorAll('[data-role="agent"]')[0].textContent).toBe('respuesta');
  });

  it('a failing or empty agent never breaks the panel: a quiet apology', async () => {
    await draw(h(AgentChat, { reply: async () => { throw new Error('boom'); } }));
    await send('hola');
    expect(host.querySelector('[data-role="agent"]').textContent).toBe(DICT.es['studio.chat.error']);
    await draw(h(AgentChat, { reply: async () => null }));
    await send('otra');
    expect(scoped('agent-thinking')).toBeNull();
  });

  it('each failure of the agent has its own quiet sentence, is flagged and does NOT travel as part of the conversation', async () => {
    const seen = [];
    let n = 0;
    const codes = ['no_key', 'bad_key', 'rate_limited', 'timeout'];
    const reply = async (text, { history, signal }) => {
      seen.push({ text, history, aborted: signal?.aborted });
      if (n < codes.length) throw Object.assign(new Error('x'), { code: codes[n++] });
      return 'respuesta real';
    };
    await draw(h(AgentChat, { reply }));
    for (const text of ['uno', 'dos', 'tres', 'cuatro']) await send(text);
    const agents = [...host.querySelectorAll('[data-role="agent"]')].map((el) => el.textContent);
    expect(agents).toEqual(['no_key', 'bad_key', 'rate_limited', 'network'].map((k) => DICT.es[`studio.chat.err.${k}`]));
    await send('cinco');
    expect([...host.querySelectorAll('[data-role="agent"]')].pop().textContent).toBe('respuesta real');
    // the apologies are in the panel, but the next question carries only real turns (here: the 4 user questions, no agent answers)
    const last = seen.at(-1);
    expect(last.history.filter((m) => m.error)).toHaveLength(0);
    expect(last.history.every((m) => m.role === 'user')).toBe(true);
    expect(seen.every((s) => s.aborted === false)).toBe(true);
  });

  it('closing the panel cancels the question in flight and nothing is painted afterwards', async () => {
    let signal;
    let release;
    await draw(h(AgentChat, { reply: (text, ctx) => { signal = ctx.signal; return new Promise((r) => { release = r; }); } }));
    await send('hola');
    expect(signal.aborted).toBe(false);
    await act(async () => root.unmount());
    expect(signal.aborted).toBe(true);
    release('tarde');
    root = createRoot(host); // (afterEach unmounts it)
  });

  it('long input is bounded and HTML is only text', async () => {
    await draw(echoChat());
    await setNative(scoped('agent-input'), 'a'.repeat(COPILOT_LIMITS.inputChars + 200));
    expect(scoped('agent-input').value.length).toBeLessThanOrEqual(COPILOT_LIMITS.inputChars);
    await setNative(scoped('agent-input'), '<img src=x onerror=alert(1)>');
    await act(async () => scoped('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await flush(10);
    expect(host.querySelector('img')).toBeNull();
  });
});

describe('DesktopLayout (three columns)', () => {
  let host;
  let root;
  const calls = [];
  const mk = (name, client) => {
    const p = newProject({ regionCode: 'CL', name, client });
    return p;
  };
  const projects = [mk('Casa Norte', 'Ana'), mk('Bodega Sur', '')];
  const draw = async (props = {}, child = h('p', { 'data-testid': 'child' }, 'hoy')) =>
    act(async () =>
      root.render(
        wrap(
          h(
            DesktopLayout,
            {
              projects,
              tab: 'projects',
              onProjects: () => calls.push('projects'),
              onAccounting: () => calls.push('accounting'),
              onSettings: () => calls.push('settings'),
              onOpenProject: (id) => calls.push(`open:${id}`),
              onNew: () => calls.push('new'),
              ...props,
            },
            child
          )
        )
      )
    );
  beforeEach(() => {
    calls.length = 0;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('three columns: a 250 px menu, a fluid centre holding the screen, a 300 px copilot', async () => {
    await draw();
    expect(q('desktop-sidebar').className).toContain('w-[250px]');
    expect(q('desktop-center').contains(q('child'))).toBe(true);
    expect(q('desktop-center').className).toContain('flex-1');
    expect(q('desktop-copilot').className).toContain('w-[300px]');
    expect(q('desktop-copilot').contains(q('agent-chat'))).toBe(true);
    expect(q('desktop-center').className).toContain('translateZ(0)'); // fixed sheets / dock stay inside the work panel
  });

  it('the menu lists the active projects (closed ones are History) and calls back with the right action', async () => {
    const closed = { ...mk('Cerrada', ''), closedAt: Date.now() };
    await draw({ projects: [...projects, closed] });
    expect(q('side-projects-list').querySelectorAll('li')).toHaveLength(2);
    expect(q('side-projects-list').textContent).not.toContain('Cerrada');
    await click(q(`side-project-${projects[0].id}`));
    await click(q('side-accounting'));
    await click(q('side-settings'));
    await click(q('side-projects'));
    await click(q('side-new'));
    expect(calls).toEqual([`open:${projects[0].id}`, 'accounting', 'settings', 'projects', 'new']);
  });

  it('empty / garbage project lists heal to a quiet message, never a crash', async () => {
    for (const bad of [[], null, undefined, [null, undefined]]) {
      await draw({ projects: bad });
      expect(q('side-empty')).not.toBeNull();
    }
  });

  it('marks where you are (aria-current) and a project without a name still has a label', async () => {
    await draw({ tab: 'accounting' });
    expect(q('side-accounting').getAttribute('aria-current')).toBe('page');
    expect(q('side-projects').getAttribute('aria-current')).toBeNull();
    await draw({ openId: projects[1].id });
    expect(q(`side-project-${projects[1].id}`).getAttribute('aria-current')).toBe('page');
    expect(q('side-projects').getAttribute('aria-current')).toBeNull();
    await draw({ projects: [{ ...mk('', ''), name: '' }] });
    expect(q('side-projects-list').textContent.trim().length).toBeGreaterThan(0);
  });

  it('locked (a draft is open): the menu waits', async () => {
    await draw({ locked: true });
    for (const id of ['side-projects', 'side-accounting', 'side-settings', 'side-new', `side-project-${projects[0].id}`]) expect(q(id).disabled, id).toBe(true);
  });

  it('the copilot folds to a rail and unfolds KEEPING the conversation', async () => {
    await draw();
    await setNative(q('agent-input'), 'hola');
    await act(async () => q('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await flush(600); // the echo's human pause
    expect(host.querySelectorAll('[data-role]')).toHaveLength(2);
    await click(q('copilot-toggle'));
    expect(q('desktop-copilot').dataset.open).toBe('false');
    expect(q('desktop-copilot').className).toContain('w-14');
    expect(q('copilot-toggle').getAttribute('aria-expanded')).toBe('false');
    await click(q('copilot-toggle'));
    expect(q('desktop-copilot').dataset.open).toBe('true');
    expect(host.querySelectorAll('[data-role]')).toHaveLength(2);
  });

  it('the banner (offline / update) sits on top of the work panel', async () => {
    await draw({ banner: h('p', { 'data-testid': 'banner' }, 'sin conexión') });
    expect(q('desktop-center').contains(q('banner'))).toBe(true);
  });
});

describe('App: phone interface under 1024 px, CUBRAX Studio from 1024 px, live', () => {
  let h;
  beforeEach(async () => {
    localStorage.clear();
    localStorage.setItem('cp.settings.v1', JSON.stringify({ region: 'CL', lang: 'es' }));
    localStorage.setItem('cp.user.v1', JSON.stringify({ provider: 'local', name: 'Ana' }));
    localStorage.setItem('cp.company.v1', JSON.stringify({ name: 'Aurora' }));
    localStorage.setItem('cp.profile.v1', JSON.stringify({ onboarded: true }));
    for (const p of await projectStore.load()) await projectStore.remove(p.id);
    await setViewport(PHONE);
    h = createHost(App);
    await h.mount();
  });
  afterEach(async () => {
    h?.unmount();
    vi.unstubAllGlobals();
    localStorage.clear();
    await setViewport(PHONE);
  });

  it('phone: bottom tab bar, no desktop frame', () => {
    expect(q('nav-projects')).not.toBeNull();
    expect(q('desktop-layout')).toBeNull();
    expect(q('agent-chat')).toBeNull();
  });

  it('desktop: the chat header names the open job; on the phone tab it is the whole portfolio', async () => {
    await click(q('nav-copilot'));
    expect(q('agent-scope').textContent).toBe('Todos los proyectos');
    await setViewport(DESKTOP);
    expect(q('agent-scope').textContent).toBe('Todos los proyectos');
    expect(await createProjectViaDraft('Casa Norte')).toBe(true);
    expect(q('agent-scope').textContent).toBe('Casa Norte');
  });

  it('phone: the bottom bar has a Copiloto tab (icon + one word, >= 48 px) that opens the SAME chat with its privacy notice, and the other tabs still work', async () => {
    const tabBtn = q('nav-copilot');
    expect(tabBtn).not.toBeNull();
    expect(tabBtn.textContent.trim()).toBe('Copiloto');
    expect(tabBtn.querySelector('svg')).not.toBeNull();
    expect(tabBtn.className).toMatch(/min-h-\[(5[6-9]|[6-9]\d)px\]/); // 56 px: above the 48 px of one-hand comfort
    expect(q('agent-chat')).toBeNull(); // nothing mounted until it is opened
    await click(tabBtn);
    expect(tabBtn.getAttribute('aria-current')).toBe('page');
    expect(document.querySelectorAll('[data-testid="agent-chat"]')).toHaveLength(1);
    expect(q('agent-privacy').textContent).toBe(DICT.es['studio.chat.privacy']);
    expect(q('desktop-layout')).toBeNull();
    expect(q('nav-copilot')).not.toBeNull(); // the bar stays: one tap to leave
    expect(q('fab-new')).toBeNull(); // no floating button over the chat
    await click(q('nav-accounting'));
    expect(q('agent-chat')).toBeNull();
    expect(q('accounting')).not.toBeNull();
    await click(q('nav-settings'));
    expect(q('settings-view')).not.toBeNull();
    await click(q('nav-projects'));
    expect(q('fab-new')).not.toBeNull();
    expect(q('agent-chat')).toBeNull();
  });

  it('the phone chat is comfortable for a thumb: input and send button of 48 px', async () => {
    await click(q('nav-copilot'));
    expect(q('agent-input').className).toContain('min-h-[48px]');
    expect(q('agent-send').className).toMatch(/\bh-12 w-12\b/);
  });

  it('desktop: no Copiloto tab and ONE chat only (the right column), also when the window grows while the Copiloto tab is open', async () => {
    await click(q('nav-copilot'));
    await setViewport(DESKTOP);
    expect(q('nav-copilot')).toBeNull();
    expect(document.querySelectorAll('[data-testid="agent-chat"]')).toHaveLength(1);
    expect(q('desktop-copilot').contains(q('agent-chat'))).toBe(true);
    expect(q('desktop-center').contains(q('agent-chat'))).toBe(false);
    expect(q('fab-new')).not.toBeNull(); // the centre shows the projects, not a second chat
    expect(q('side-projects').getAttribute('aria-current')).toBe('page');
    await setViewport(PHONE);
    expect(document.querySelectorAll('[data-testid="agent-chat"]')).toHaveLength(1);
  });

  it('crossing 1024 px swaps the bottom bar for the three columns, and back, without losing the screen', async () => {
    await setViewport(1023);
    expect(q('desktop-layout')).toBeNull();
    await setViewport(1024);
    expect(q('desktop-layout')).not.toBeNull();
    expect(q('nav-projects')).toBeNull(); // no bottom bar on the desktop
    expect(q('fab-new')).not.toBeNull(); // the list is the same screen, in the centre
    expect(q('desktop-center').contains(q('fab-new'))).toBe(true);
    await setViewport(DESKTOP);
    expect(q('desktop-layout')).not.toBeNull();
    await setViewport(PHONE);
    expect(q('desktop-layout')).toBeNull();
    expect(q('nav-projects')).not.toBeNull();
  });

  it('desktop: the menu navigates (accounting, settings, projects) and a saved project opens from the side list', async () => {
    await setViewport(DESKTOP);
    await click(q('side-accounting'));
    expect(q('side-accounting').getAttribute('aria-current')).toBe('page');
    await click(q('side-settings'));
    expect(q('side-settings').getAttribute('aria-current')).toBe('page');
    await click(q('side-projects'));
    expect(q('side-projects').getAttribute('aria-current')).toBe('page');
    expect(await createProjectViaDraft('Casa Norte')).toBe(true);
    // back to the list: the new project is in the side menu and opens the workspace in the centre
    await act(async () => window.history.back());
    await flush(60);
    const item = q('side-projects-list')?.querySelector('button');
    expect(item).toBeTruthy();
    await click(item);
    expect(q('project-workspace')).not.toBeNull();
    expect(q('desktop-center').contains(q('project-workspace'))).toBe(true);
    expect(item.isConnected ? item.getAttribute('aria-current') : 'page').toBe('page');
  });

  it('desktop: a new job (its quick sheet) locks the side menu until it is created or left', async () => {
    await setViewport(DESKTOP);
    await click(q('side-new'));
    expect(q('new-form')).not.toBeNull();
    expect(q('side-settings').disabled).toBe(true);
    expect(q('side-new').disabled).toBe(true);
  });

  const ask = async (question) => {
    await setNative(q('agent-input'), question);
    await act(async () => q('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await flush(700);
    return [...document.querySelectorAll('[data-role="agent"]')].pop()?.textContent;
  };

  it('phone, inside a project: the dock has a Copiloto button next to the others; it opens the SAME chat on THAT job and closing returns to the very same workspace', async () => {
    expect(await createProjectViaDraft('Casa Norte')).toBe(true);
    const ws = q('project-workspace');
    expect(ws).not.toBeNull();
    for (const id of ['log', 'camera', 'scan']) expect(q(`dock-${id}`), id).not.toBeNull(); // nothing was taken away
    expect(q('dock-export')).toBeNull(); // Exportar moved under the six circles
    expect(q('ws-menu').contains(q('ws-export'))).toBe(true);
    expect([...q('ws-zone-c').querySelectorAll('button')]).toHaveLength(4); // phone: Bitácora, Cámara, Boleta, Copiloto
    expect(q('ws-zone-c').querySelector('ul').className).toContain('grid-cols-4');
    const btn = q('dock-copilot');
    expect(btn).not.toBeNull();
    expect(btn.textContent.trim()).toBe('Copiloto');
    expect(btn.querySelector('svg')).not.toBeNull();
    expect(btn.className).toMatch(/min-h-\[(4[8-9]|[5-9]\d)px\]/);
    expect(q('agent-chat')).toBeNull();
    await click(btn);
    expect(document.querySelectorAll('[data-testid="agent-chat"]')).toHaveLength(1);
    expect(q('agent-scope').textContent).toBe('Casa Norte'); // the job in context, not the whole portfolio
    expect(q('agent-privacy')).not.toBeNull();
    expect(q('project-workspace')).toBe(ws); // the project stays mounted underneath: nothing is lost
    expect(q('agent-close').getAttribute('aria-label')).toBe(DICT.es['common.back']);
    expect(q('agent-close').className).toMatch(/\bh-12 w-12\b/);
    await click(q('agent-close'));
    expect(q('agent-chat')).toBeNull();
    expect(q('project-workspace')).toBe(ws); // the very same node: same project, same state, same scroll
    expect(q('dock-copilot')).not.toBeNull();
  });

  it('phone, inside a project: the device back button closes the Copiloto first and leaves the project open', async () => {
    expect(await createProjectViaDraft('Casa Norte')).toBe(true);
    await click(q('dock-copilot'));
    expect(q('agent-chat')).not.toBeNull();
    await act(async () => window.history.back());
    await flush(60);
    expect(q('agent-chat')).toBeNull();
    expect(q('project-workspace')).not.toBeNull(); // still inside the job
  });

  it('phone, inside a project: the question reaches Gemini with THAT project as openProject', async () => {
    const calls = [];
    vi.stubGlobal('fetch', geminiFetch((url, init) => (calls.push(JSON.parse(init.body)), geminiReply('Caja: 0.'))));
    seedKey();
    expect(await createProjectViaDraft('Casa Norte')).toBe(true);
    await click(q('dock-copilot'));
    expect(await ask('¿Caja?')).toBe('Caja: 0.');
    const system = calls[0].systemInstruction.parts.map((p) => p.text).join('\n');
    expect(system).toContain('"openProject"');
    expect(system).toContain('Casa Norte');
  });

  it('desktop, inside a project: no Copiloto button in the dock and ONE chat only (the right column)', async () => {
    await setViewport(DESKTOP);
    expect(await createProjectViaDraft('Casa Norte')).toBe(true);
    expect(q('dock-log')).not.toBeNull();
    expect(q('dock-copilot')).toBeNull();
    expect(document.querySelectorAll('[data-testid="agent-chat"]')).toHaveLength(1);
    expect(q('desktop-copilot').contains(q('agent-chat'))).toBe(true);
    expect(q('agent-close')).toBeNull(); // the column has nothing to go back to
  });

  it('the copilot inside the app, without a Gemini key: a quiet sentence that points to Settings, and nothing leaves the device', async () => {
    const seen = [];
    vi.stubGlobal('fetch', geminiFetch((url, init) => (seen.push(init), geminiReply('x'))));
    await setViewport(DESKTOP);
    expect(await ask('plazos')).toBe(DICT.es['studio.chat.err.no_key']);
    expect(seen).toHaveLength(0);
  });

  it('the copilot inside the app: Gemini with the user key + the data of the open project as hidden system context', async () => {
    const calls = [];
    vi.stubGlobal('fetch', geminiFetch((url, init) => (calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) }), geminiReply('El saldo es 1.000.'))));
    seedKey();
    await setViewport(DESKTOP);
    expect(await createProjectViaDraft('Casa Norte')).toBe(true);
    expect(q('project-workspace')).not.toBeNull();
    expect(await ask('¿Cuánto me queda?')).toBe('El saldo es 1.000.');
    expect(calls).toHaveLength(1);
    const { body } = calls[0];
    const system = body.systemInstruction.parts.map((p) => p.text).join('\n');
    expect(system).toContain('Eres el analista financiero y técnico de CUBRAX. Tu trabajo es responder de forma concisa, profesional y analítica.');
    expect(system).toContain('Casa Norte'); // the open project is injected as context
    expect(body.contents.at(-1)).toEqual({ role: 'user', parts: [{ text: '¿Cuánto me queda?' }] });
    expect(JSON.stringify(body)).not.toContain(TEST_KEY); // the key never travels inside the conversation
    expect(calls[0].url).toContain('generativelanguage.googleapis.com'); // straight to Google, with the user's own key
    expect(document.body.textContent).not.toContain(TEST_KEY); // the key is never painted
  });
});

describe('Zero-Stress markup and languages', () => {
  const files = ['components/DesktopLayout.jsx', 'components/AgentChat.jsx'];
  // the only greys allowed: DesktopLayout's anthracite floor (neutral-900) and its neutral-800 floating cards (asked for by name, desktop only)
  const markup = (f) => read(f).replace(/data-outline-icon/g, '').replace(/bg-neutral-(?:900|800)(?![\w/-])/g, f.endsWith('DesktopLayout.jsx') ? '' : '$&');
  it('desktop ergonomics: anthracite floor, three floating cards with a soft shadow, high-contrast text; the phone keeps pure black', () => {
    const layout = read('components/DesktopLayout.jsx');
    expect(layout).toMatch(/studio-surface[^"]*bg-neutral-900/); // the floor
    expect(layout.match(/rounded-2xl bg-neutral-800/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(layout.match(/bg-neutral-800[^"`]*shadow-md/g)?.length).toBe(3); // sidebar, centre, copilot: all floating cards
    expect(layout).not.toMatch(/bg-black(?![\w/-])/); // no pure black inside the desktop frame
    expect(layout).not.toMatch(/text-neutral-(500|600|700)/); // the secondary text stays above AA on the anthracite
    // the remap of the screens drawn inside lives in a class only DesktopLayout carries: the phone is never under it
    const css = read('index.css');
    expect(css).toMatch(/\.studio-surface \.bg-black\s*\{\s*background-color:\s*#262626/);
    for (const f of ['App.jsx', 'components/BottomNav.jsx', 'components/Header.jsx']) expect(read(f), f).not.toContain('studio-surface');
    expect(read('App.jsx')).toContain('<DesktopLayout');
    expect(read('index.css')).toMatch(/html,\s*body,\s*#root\s*\{[^}]*#000000/); // the base layers stay OLED black
  });
  it('no borders, outlines, grey/neutral fills, tracking-wide, tiny or heavy type', () => {
    for (const f of files) {
      const src = markup(f);
      expect(src, f).not.toMatch(/\bborder(-|\b)/);
      expect(src, f).not.toMatch(/\boutline\b|divide-|<hr|ring-/);
      expect(src, f).not.toMatch(/\bbg-(gray|zinc|slate|stone|neutral)-/);
      expect(src, f).not.toMatch(/tracking-wide|font-semibold|font-bold|text-\[(\d|1[01])px\]|text-(xxs|2xs)/);
      expect(src, f).toContain('bg-white/');
    }
  });
  it('every interactive control gives physical feedback', () => {
    for (const f of files) {
      const src = read(f);
      // each <button ...> element: from its opening tag to its className
      for (const part of src.split('<button').slice(1)) {
        const cls = part.slice(part.indexOf('className'), part.indexOf('className') + 400);
        expect(cls, f).toMatch(/active:scale-95|navClass/);
        expect(cls, f).toMatch(/active:opacity-70|navClass/);
      }
    }
    expect(read('components/DesktopLayout.jsx')).toContain('active:scale-95 active:opacity-70');
  });
  it('BottomNav: the Copiloto tab is optional (3 tabs without onCopilot, 4 with it) and reuses the existing one-word label in the 6 languages', () => {
    const nav = read('components/BottomNav.jsx');
    expect(nav).toContain('onCopilot');
    expect(nav).toContain("t('studio.copilot')");
    expect(nav).toMatch(/grid-cols-4/);
    expect(nav).toMatch(/grid-cols-3/);
    for (const lang of ['es', 'en', 'pt', 'it', 'fr', 'de']) expect(DICT[lang]['studio.copilot'], lang).toMatch(/^\S+$/); // one word
  });
  it('the chat and copilot modules own no key, no URL and no raw request: the only way out is the shared Gemini transport with the user key', () => {
    for (const f of ['components/AgentChat.jsx', 'lib/copilot.js', 'lib/copilotContext.js']) expect(read(f), f).not.toMatch(/fetch\(|XMLHttpRequest|AIza|generativelanguage|apiKey/i);
  });
  it('the privacy notice is short, honest in the 6 languages (names Gemini, says the attached photos go too, asks for human verification) and no longer claims "no photos"', () => {
    const es = DICT.es['studio.chat.privacy'];
    // 18A: the chat CAN send a photo the user attaches (copilot.js inlineData): the old "sin fotos" claim was false
    expect(es).toBe('Con tu clave personal de Gemini, tus consultas, los datos de tus obras y las fotos que adjuntes voluntariamente viajan directo a Google AI, sin servidor intermedio (nunca firmas ni teléfonos). Verifica las respuestas de la IA antes de usarlas en presupuestos o pagos.');
    for (const lang of ['es', 'en', 'pt', 'it', 'fr', 'de']) {
      const txt = DICT[lang]['studio.chat.privacy'];
      expect(typeof txt, lang).toBe('string');
      expect(txt, lang).toContain('Gemini');
      expect(txt.length, lang).toBeLessThanOrEqual(420);
      expect(txt, lang).not.toMatch(/sin fotos|senza foto|no photos|sem fotos|sans photos|keine Fotos|ohne Fotos/i);
      if (lang !== 'es') expect(txt, lang).not.toBe(es);
    }
  });
  it('studio.* texts exist in the 6 languages with the same keys', () => {
    const keys = Object.keys(DICT.es).filter((k) => k.startsWith('studio.'));
    expect(keys.length).toBeGreaterThanOrEqual(12);
    for (const lang of ['en', 'pt', 'it', 'fr', 'de']) {
      for (const k of keys) expect(DICT[lang]?.[k], `${lang}:${k}`).toBeTruthy();
    }
  });
});
