// @vitest-environment happy-dom
// Lote 10D: hands-free voice of the Copilot (offline text-to-speech of the device, no library), the tone / accent preferences and their controls in AgentChat.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ACCENTS, cleanTextForSpeech, loadVoicePrefs, pickPreferredVoice, saveVoicePrefs, speakCopilotText, speechRecognitionLocale, stopCopilotSpeech, VOICE_PREFS_KEY } from '../src/lib/copilotVoice.js';
import { COPILOT_TONES, createGeminiCopilot } from '../src/lib/copilot.js';
import AgentChat from '../src/components/AgentChat.jsx';
import { I18nProvider } from '../src/lib/i18n.jsx';
import { InvoiceError } from '../src/lib/gemini.js';
import { P11 } from '../src/lib/dict_p11.js';
import { geminiFetch, geminiReply, seedKey } from './helpers/gemini.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = (rel) => readFileSync(resolve(process.cwd(), rel), 'utf8');

describe('cleanTextForSpeech', () => {
  it('removes markdown, tags and loose symbols; keeps the words, numbers and punctuation', () => {
    expect(cleanTextForSpeech('**Gastado:** $3.000 (30 %)')).toBe('Gastado: $3.000 (30 %)');
    expect(cleanTextForSpeech('# Título\n* uno\n* dos')).toBe('Título. uno. dos');
    expect(cleanTextForSpeech('Usa `kg` de _hormigón_')).toBe('Usa kg de hormigón'); // (11D: `m3` is now a unit spoken in words, see the phonetic block)
    expect(cleanTextForSpeech('Mira [el plano](https://x.cl/a?b=1) ahora')).toBe('Mira el plano ahora');
    expect(cleanTextForSpeech('a ~ b | c ^ d = e')).toBe('a b c d e');
  });
  it('drops <CUBRAX_...> tags (and the data inside a pair) and emojis', () => {
    expect(cleanTextForSpeech('Hola <CUBRAX_DATA>{"x":1}</CUBRAX_DATA> listo')).toBe('Hola listo');
    expect(cleanTextForSpeech('suelto </CUBRAX_TOP_EXPENSES> fin <CUBRAX_X>')).toBe('suelto fin');
    expect(cleanTextForSpeech('Listo ✅ 👷🏽‍♂️ obra 🚧 terminada')).toBe('Listo obra terminada');
  });
  it('line breaks become pauses, without doubling the punctuation', () => {
    expect(cleanTextForSpeech('Gastado: $3.000\nPresupuesto: $10.000.\nSalud: 80 %')).toBe('Gastado: $3.000. Presupuesto: $10.000. Salud: 80 %');
  });
  it('junk is silence, not a crash', () => {
    for (const bad of [null, undefined, 5, {}, [], NaN, '', '   ', '***', '###\n``']) expect(cleanTextForSpeech(bad), String(bad)).toBe('');
  });
});

describe('cleanTextForSpeech: phonetic safety net by language (no robotic readings)', () => {
  it('the criterion of the lot, in es / it / en', () => {
    expect(cleanTextForSpeech('Salud 100/100 en 20 m² por 50000 CLP', 'es')).toBe('Salud 100% en 20 metros cuadrados por cincuenta mil pesos');
    expect(cleanTextForSpeech('Salute 100/100 in 20 m² per 50000 CLP', 'it')).toBe('Salute 100% in 20 metri quadri per cinquantamila pesos');
    expect(cleanTextForSpeech('Health 100/100 in 20 m² for 50000 CLP', 'en')).toBe('Health 100% in 20 square meters for fifty thousand pesos');
  });
  it('without a language it is Spanish (backwards compatible); junk languages never throw', () => {
    expect(cleanTextForSpeech('Salud 80/100 en 5 m2')).toBe('Salud 80% en 5 metros cuadrados');
    for (const lang of [undefined, null, 5, {}, 'xx']) expect(() => cleanTextForSpeech('80/100 y 5 m²', lang), String(lang)).not.toThrow();
    expect(cleanTextForSpeech('80/100', 'xx')).toBe('80%'); // the fraction is language-neutral; words are only added for es / it / en
    expect(cleanTextForSpeech('5 m²', 'fr')).toBe('5 m²'); // no Spanish words in a French voice
  });
  it('fractions over 100: 1 to 3 digits, with or without spaces, before a full stop; dates, paths and other fractions are untouched', () => {
    expect(cleanTextForSpeech('Salud: 7/100. Listo', 'es')).toBe('Salud: 7%. Listo');
    expect(cleanTextForSpeech('Quedó en 45 / 100 hoy', 'es')).toBe('Quedó en 45% hoy');
    expect(cleanTextForSpeech('12/05/2026', 'es')).toBe('12/05/2026');
    expect(cleanTextForSpeech('Entrega 10/100/2026', 'es')).toBe('Entrega 10/100/2026');
    expect(cleanTextForSpeech('Ver /img/3/100/foto.png ahora', 'es')).toBe('Ver /img/3/100/foto.png ahora');
    expect(cleanTextForSpeech('versión 2.5/100.1 y 3/1000', 'es')).toBe('versión 2.5/100.1 y 3/1000');
    expect(cleanTextForSpeech('1/2 de saco y 3/4 de pulgada', 'es')).toBe('1/2 de saco y 3/4 de pulgada');
  });
  it('m² / m2 and m³ / m3 (glued to the number or not), in every language', () => {
    expect(cleanTextForSpeech('20m² y 3 m³ de hormigón', 'es')).toBe('20 metros cuadrados y 3 metros cúbicos de hormigón');
    expect(cleanTextForSpeech('Losa de 20 m2 con 3 m3', 'it')).toBe('Losa de 20 metri quadri con 3 metri cubi');
    expect(cleanTextForSpeech('Slab of 20 m2 with 3 m3', 'en')).toBe('Slab of 20 square meters with 3 cubic meters');
    expect(cleanTextForSpeech('el m² cuesta', 'es')).toBe('el metros cuadrados cuesta');
    expect(cleanTextForSpeech('item2 y team3 y m22', 'es')).toBe('item2 y team3 y m22'); // not inside other words
  });
  it('CLP and EUR (words only, whole words)', () => {
    expect(cleanTextForSpeech('50000 CLP y 30 EUR', 'es')).toBe('cincuenta mil pesos y treinta euros');
    expect(cleanTextForSpeech('50000 CLP y 30 EUR', 'en')).toBe('fifty thousand pesos y thirty euros');
    expect(cleanTextForSpeech('50000 CLP e 30 EUR', 'it')).toBe('cinquantamila pesos e trenta euro');
    expect(cleanTextForSpeech('la CLPX y EURO', 'es')).toBe('la CLPX y EURO');
  });
  it('>=, <=, ≈ and ~ before a number are spoken naturally (they used to be dropped or read as symbols)', () => {
    expect(cleanTextForSpeech('Necesitas >= 5 sacos, <= 8 días, ≈ 20 m², ~ 30 kg', 'es')).toBe('Necesitas al menos 5 sacos, como máximo 8 días, aproximadamente 20 metros cuadrados, aproximadamente 30 kg');
    expect(cleanTextForSpeech('Servono >=5 sacchi e ~30 kg, <=8 giorni', 'it')).toBe('Servono almeno 5 sacchi e circa 30 kg, al massimo 8 giorni');
    expect(cleanTextForSpeech('You need >= 5 bags, <= 8 days, ≈ 30 kg', 'en')).toBe('You need at least 5 bags, at most 8 days, approximately 30 kg');
    expect(cleanTextForSpeech('≥ 5 y ≤ 6', 'es')).toBe('al menos 5 y como máximo 6');
    expect(cleanTextForSpeech('a ~ b y c >= d', 'es')).toBe('a b y c d'); // not before a number: the old cleaning
  });
  it('it all happens in one place: the markdown / tag cleaning still works around it', () => {
    expect(cleanTextForSpeech('**Salud** 100/100\n- 20 m² <CUBRAX_X>{"a":1}</CUBRAX_X> ✅', 'es')).toBe('Salud 100%. 20 metros cuadrados');
  });
});

describe('speakCopilotText hands the effective language to the phonetic cleaning', () => {
  let spoken;
  beforeEach(() => {
    spoken = [];
    window.speechSynthesis = { speak: vi.fn((u) => spoken.push(u.text)), cancel: vi.fn(), getVoices: vi.fn(() => []) };
    window.SpeechSynthesisUtterance = class {
      constructor(text) {
        this.text = text;
      }
    };
  });
  afterEach(() => {
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;
  });
  it('the language when the accent is auto (or missing); the accent\'s language when one is chosen', () => {
    speakCopilotText('Salud 100/100 en 20 m²', { lang: 'es' });
    speakCopilotText('Salute 100/100 in 20 m²', { lang: 'it', accent: 'auto' });
    speakCopilotText('Health 100/100 in 20 m²', { lang: 'en', accent: 'auto' });
    speakCopilotText('Salud 100/100 en 20 m²', { lang: 'es', accent: 'es-CL' });
    speakCopilotText('Health 20 m²', { lang: 'es', accent: 'en-US' }); // the accent beats the panel's language
    speakCopilotText('Salute 20 m²', { lang: 'en', accent: 'it-IT' });
    expect(spoken).toEqual([
      'Salud 100% en 20 metros cuadrados',
      'Salute 100% in 20 metri quadri',
      'Health 100% in 20 square meters',
      'Salud 100% en 20 metros cuadrados',
      'Health 20 square meters',
      'Salute 20 metri quadri',
    ]);
  });
  it('an unknown language or accent falls back safely', () => {
    speakCopilotText('Hola 80/100', { lang: 'xx', accent: 'zz-ZZ' });
    speakCopilotText('Hola 80/100');
    expect(spoken).toEqual(['Hola 80%', 'Hola 80%']);
  });
});

describe('pickPreferredVoice', () => {
  const V = (name, lang, extra = {}) => ({ name, lang, ...extra });
  const voices = [V('Google US English', 'en-US'), V('Microsoft Helena - Spanish (Spain)', 'es-ES'), V('Google español', 'es-ES'), V('Paulina', 'es-MX'), V('Francisca', 'es-CL'), V('Diego', 'es-CL'), V('Alice', 'it-IT'), V('Luca', 'it-IT')];
  it('the accent wins when it is set, and among its voices the female / natural one', () => {
    expect(pickPreferredVoice(voices, { lang: 'es', accent: 'es-CL' }).name).toBe('Francisca');
    expect(pickPreferredVoice(voices, { lang: 'es', accent: 'it-IT' }).name).toBe('Alice');
    expect(pickPreferredVoice(voices, { lang: 'es', accent: 'en-US' }).name).toBe('Google US English'); // the accent beats the language of the panel
    expect(pickPreferredVoice([V('Paulina', 'es-MX'), V('Diego', 'es-CL')], { lang: 'es', accent: 'es-CL' }).name).toBe('Diego'); // exact accent before a female of another region
  });
  it('auto: the language decides; female / natural voices first, then the order of the list', () => {
    expect(pickPreferredVoice(voices, { lang: 'es', accent: 'auto' }).name).toBe('Microsoft Helena - Spanish (Spain)');
    expect(pickPreferredVoice(voices, { lang: 'it' }).name).toBe('Alice');
    expect(pickPreferredVoice(voices, { lang: 'en' }).name).toBe('Google US English');
    expect(pickPreferredVoice([V('Diego', 'es-CL'), V('Natural Voice', 'es-ES', { localService: true })], { lang: 'es' }).name).toBe('Natural Voice');
  });
  it('safe fallback: no match, a bad accent, junk entries or an empty list never throw (null = the browser decides)', () => {
    expect(pickPreferredVoice(voices, { lang: 'fr' })).toBeNull();
    expect(pickPreferredVoice([], { lang: 'es' })).toBeNull();
    for (const bad of [null, undefined, 'x', 5, {}, [null, 5, 'x', {}, { name: 'sin lang' }]]) expect(pickPreferredVoice(bad, { lang: 'es' }), String(bad)).toBeNull();
    expect(pickPreferredVoice(voices, { lang: 'it', accent: 'de-DE' }).name).toBe('Alice'); // an unknown accent is "auto"
    expect(pickPreferredVoice(voices)).toBeNull();
    expect(pickPreferredVoice([V('Francisca', 'es_CL')], { lang: 'es', accent: 'es-CL' }).name).toBe('Francisca'); // es_CL spelling
  });
});

describe('speakCopilotText / stopCopilotSpeech', () => {
  let synth;
  let spoken;
  beforeEach(() => {
    spoken = [];
    synth = { speak: vi.fn((u) => spoken.push(u)), cancel: vi.fn(), getVoices: vi.fn(() => [{ name: 'Alice', lang: 'it-IT' }, { name: 'Francisca', lang: 'es-CL' }]) };
    window.speechSynthesis = synth;
    window.SpeechSynthesisUtterance = class {
      constructor(text) {
        this.text = text;
      }
    };
  });
  afterEach(() => {
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;
  });

  it('cancels what was being read, then speaks the CLEAN text with the picked voice and its language', () => {
    expect(speakCopilotText('**Hola** obra ✅', { lang: 'es', accent: 'es-CL' })).toBe(true);
    expect(synth.cancel).toHaveBeenCalledTimes(1);
    expect(synth.cancel.mock.invocationCallOrder[0]).toBeLessThan(synth.speak.mock.invocationCallOrder[0]);
    expect(spoken[0].text).toBe('Hola obra');
    expect(spoken[0].voice.name).toBe('Francisca');
    expect(spoken[0].lang).toBe('es-CL');
  });
  it('without a matching voice the utterance still carries the locale of the language (the browser picks)', () => {
    speakCopilotText('Hello', { lang: 'en', accent: 'auto' });
    expect(spoken[0].voice).toBeUndefined();
    expect(spoken[0].lang).toBe('en-US');
  });
  it('nothing to say (empty after cleaning) is not spoken, and does not even cancel', () => {
    expect(speakCopilotText('***', { lang: 'es' })).toBe(false);
    expect(speakCopilotText(null, { lang: 'es' })).toBe(false);
    expect(synth.speak).not.toHaveBeenCalled();
  });
  it('stop cancels the speech', () => {
    stopCopilotSpeech();
    expect(synth.cancel).toHaveBeenCalledTimes(1);
  });
  it('a browser without TTS, or one that throws, is silence and never an error', () => {
    delete window.speechSynthesis;
    expect(speakCopilotText('Hola', { lang: 'es' })).toBe(false);
    expect(() => stopCopilotSpeech()).not.toThrow();
    window.speechSynthesis = { speak: () => { throw new Error('boom'); }, cancel: () => { throw new Error('boom'); }, getVoices: () => { throw new Error('boom'); } };
    expect(speakCopilotText('Hola', { lang: 'es' })).toBe(false);
    expect(() => stopCopilotSpeech()).not.toThrow();
    window.speechSynthesis = { speak() {}, cancel() {} }; // no getVoices, no Utterance class
    delete window.SpeechSynthesisUtterance;
    expect(speakCopilotText('Hola', { lang: 'es' })).toBe(false);
  });
});

describe('speechRecognitionLocale', () => {
  it('a chosen accent is the locale; auto follows the language', () => {
    expect(speechRecognitionLocale('es', 'es-CL')).toBe('es-CL');
    expect(speechRecognitionLocale('es', 'es-ES')).toBe('es-ES');
    expect(speechRecognitionLocale('es', 'it-IT')).toBe('it-IT');
    expect(speechRecognitionLocale('en', 'en-US')).toBe('en-US');
    expect(speechRecognitionLocale('it', 'auto')).toBe('it-IT');
    expect(speechRecognitionLocale('en')).toBe('en-US');
    expect(speechRecognitionLocale('es', 'auto')).toBe('es-ES');
    expect(speechRecognitionLocale('pt', 'auto')).toBe('pt-BR');
    expect(speechRecognitionLocale('de', 'auto')).toBe('de-DE');
    expect(speechRecognitionLocale('fr', 'auto')).toBe('fr-FR');
  });
  it('junk gives a safe locale', () => {
    for (const lang of [undefined, null, 'xx', 5, {}]) expect(speechRecognitionLocale(lang, 'auto')).toBe('es-ES');
    expect(speechRecognitionLocale('it', 'zz-ZZ')).toBe('it-IT');
  });
});

describe('voice preferences (localStorage)', () => {
  beforeEach(() => localStorage.clear());
  it('defaults: voice off, friendly, auto accent', () => {
    expect(loadVoicePrefs()).toEqual({ voiceEnabled: false, tone: 'friendly', accent: 'auto' });
    expect(ACCENTS).toEqual(['auto', 'es-ES', 'es-CL', 'it-IT', 'en-US']);
  });
  it('saves and reloads; the stored value is validated', () => {
    expect(saveVoicePrefs({ voiceEnabled: true, tone: 'spark', accent: 'it-IT' })).toEqual({ voiceEnabled: true, tone: 'spark', accent: 'it-IT' });
    expect(loadVoicePrefs()).toEqual({ voiceEnabled: true, tone: 'spark', accent: 'it-IT' });
    expect(JSON.parse(localStorage.getItem(VOICE_PREFS_KEY))).toEqual({ voiceEnabled: true, tone: 'spark', accent: 'it-IT' });
    expect(saveVoicePrefs({ tone: 'executive' })).toEqual({ voiceEnabled: true, tone: 'executive', accent: 'it-IT' }); // a patch keeps the rest
  });
  it('invalid values fall back one by one, without losing the valid ones', () => {
    localStorage.setItem(VOICE_PREFS_KEY, JSON.stringify({ voiceEnabled: 'yes', tone: 'loud', accent: 'de-DE' }));
    expect(loadVoicePrefs()).toEqual({ voiceEnabled: false, tone: 'friendly', accent: 'auto' });
    localStorage.setItem(VOICE_PREFS_KEY, JSON.stringify({ voiceEnabled: true, tone: 'toString', accent: 'es-CL' }));
    expect(loadVoicePrefs()).toEqual({ voiceEnabled: true, tone: 'friendly', accent: 'es-CL' });
    for (const raw of ['{broken', 'null', '5', '[]', '"x"']) {
      localStorage.setItem(VOICE_PREFS_KEY, raw);
      expect(loadVoicePrefs(), raw).toEqual({ voiceEnabled: false, tone: 'friendly', accent: 'auto' });
    }
    expect(saveVoicePrefs({ tone: 'loud', accent: 'xx', voiceEnabled: 1 })).toEqual({ voiceEnabled: false, tone: 'friendly', accent: 'auto' });
  });
  it('a storage that fails (private mode, full) never throws', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('full'); } });
    try {
      expect(() => saveVoicePrefs({ voiceEnabled: true })).not.toThrow();
      expect(saveVoicePrefs({ tone: 'spark' })).toEqual({ voiceEnabled: false, tone: 'spark', accent: 'auto' }); // the choice is still returned
      expect(loadVoicePrefs()).toEqual({ voiceEnabled: false, tone: 'friendly', accent: 'auto' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('AgentChat: voice on / off, tone and accent, silence', () => {
  let host;
  let root;
  let synth;
  let spoken;
  let recs;
  const flush = (ms = 0) => act(async () => new Promise((r) => setTimeout(r, ms)));
  const q = (id) => host.querySelector(`[data-testid="${id}"]`);
  const agentBubbles = () => [...host.querySelectorAll('[data-role="agent"]')];
  const draw = (reply, props = {}) => act(async () => root.render(React.createElement(I18nProvider, { lang: 'es', regionCode: 'CL' }, React.createElement(AgentChat, { reply, ...props }))));
  const click = async (el) => {
    await act(async () => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await flush();
  };
  const send = async (text) => {
    const input = q('agent-input');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, text);
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
    await act(async () => q('agent-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await flush();
  };
  beforeEach(() => {
    localStorage.clear();
    spoken = [];
    recs = [];
    synth = { speak: vi.fn((u) => spoken.push(u)), cancel: vi.fn(), getVoices: vi.fn(() => []) };
    window.speechSynthesis = synth;
    window.SpeechSynthesisUtterance = class {
      constructor(text) {
        this.text = text;
      }
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;
    delete window.SpeechRecognition;
    localStorage.clear();
  });
  const fakeRecognition = () => {
    window.SpeechRecognition = class {
      constructor() {
        recs.push(this);
      }
      start() {
        this.started = true;
      }
      stop() {}
      abort() {}
    };
  };

  it('the Voz button is a quiet, touch-sized toggle in the header; off by default: nothing is read', async () => {
    await draw(async () => 'Gastado: $3.000');
    const voice = q('agent-voice');
    expect(voice).not.toBeNull();
    expect(voice.getAttribute('aria-pressed')).toBe('false');
    expect(voice.className).toMatch(/h-12 w-12/); // 48 px
    expect(voice.className).toMatch(/active:scale-95/);
    expect(q('agent-chat').firstElementChild.contains(voice)).toBe(true); // in the header, above the history
    await send('hola');
    expect(synth.speak).not.toHaveBeenCalled();
  });

  it('voice ON reads a LOCAL answer (it arrives at once, no chunks) in the language the user asked in', async () => {
    await draw(async () => '**Speso:** $3.000');
    await click(q('agent-voice'));
    expect(q('agent-voice').getAttribute('aria-pressed')).toBe('true');
    expect(JSON.parse(localStorage.getItem(VOICE_PREFS_KEY)).voiceEnabled).toBe(true);
    await send('quanto ho speso finora?');
    expect(spoken).toHaveLength(1);
    expect(spoken[0].text).toBe('Speso: $3.000');
    expect(spoken[0].lang).toBe('it-IT'); // detectQuestionLang, not the panel's Spanish
  });

  it('voice ON reads a STREAMED answer once, when it is complete (never word by word)', async () => {
    const reply = async (text, { onChunk }) => {
      onChunk('Mezcla');
      onChunk('Mezcla uno a tres');
      return 'Mezcla uno a tres con arena.';
    };
    saveVoicePrefs({ voiceEnabled: true });
    await draw(reply);
    await send('¿Qué dosificación uso?');
    expect(agentBubbles().map((b) => b.textContent)).toEqual(['Mezcla uno a tres con arena.']);
    expect(spoken.map((u) => u.text)).toEqual(['Mezcla uno a tres con arena.']);
    expect(spoken[0].lang).toBe('es-ES');
  });

  it('the chosen accent decides the voice language; a failure sentence is never read', async () => {
    saveVoicePrefs({ voiceEnabled: true, accent: 'en-US' });
    await draw(async () => 'Todo bien.');
    await send('¿Cómo vamos?');
    expect(spoken[0].lang).toBe('en-US');
    await draw(async () => { throw new InvoiceError('network'); });
    await send('otra');
    expect(spoken).toHaveLength(1);
  });

  it('turning voice OFF silences at once and later answers are not read', async () => {
    saveVoicePrefs({ voiceEnabled: true });
    await draw(async () => 'Respuesta.');
    await send('uno');
    expect(spoken).toHaveLength(1);
    synth.cancel.mockClear();
    await click(q('agent-voice'));
    expect(synth.cancel).toHaveBeenCalled();
    expect(loadVoicePrefs().voiceEnabled).toBe(false);
    await send('dos');
    expect(spoken).toHaveLength(1);
  });

  it('starting the microphone silences the voice, and the dictation uses the locale of the accent', async () => {
    fakeRecognition();
    saveVoicePrefs({ voiceEnabled: true, accent: 'it-IT' });
    await draw(async () => 'ok');
    synth.cancel.mockClear();
    await click(q('agent-mic'));
    expect(synth.cancel).toHaveBeenCalled();
    expect(recs).toHaveLength(1);
    expect(recs[0].lang).toBe('it-IT');
  });

  it('with auto accent the microphone keeps the locale it always had', async () => {
    fakeRecognition();
    await draw(async () => 'ok');
    await click(q('agent-mic'));
    expect(recs[0].lang).toBe('es-CL'); // the Chilean market of the panel
  });

  it('closing (unmounting) the chat silences the voice', async () => {
    saveVoicePrefs({ voiceEnabled: true });
    await draw(async () => 'ok');
    synth.cancel.mockClear();
    act(() => root.unmount());
    expect(synth.cancel).toHaveBeenCalled();
    root = createRoot(host);
  });

  it('a new question silences what was still being read', async () => {
    saveVoicePrefs({ voiceEnabled: true });
    await draw(async () => 'Respuesta.');
    await send('uno');
    synth.cancel.mockClear();
    await send('dos');
    expect(synth.cancel.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('the settings fold is closed by default; opened, it offers 3 personalities and 5 accents (>= 44 px) and persists what is chosen', async () => {
    await draw(async () => 'ok');
    expect(q('agent-voice-panel')).toBeNull();
    const toggle = q('agent-voice-settings');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.className).toMatch(/h-12 w-12/);
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(q('agent-voice-panel')).not.toBeNull();
    for (const tone of Object.keys(COPILOT_TONES)) expect(q(`agent-tone-${tone}`).className).toMatch(/min-h-\[44px\]|h-12/);
    for (const accent of ACCENTS) expect(q(`agent-accent-${accent}`).className).toMatch(/min-h-\[44px\]|h-12/);
    expect(q('agent-tone-friendly').getAttribute('aria-pressed')).toBe('true'); // the default
    expect(q('agent-accent-auto').getAttribute('aria-pressed')).toBe('true');
    await click(q('agent-tone-spark'));
    await click(q('agent-accent-es-CL'));
    expect(q('agent-tone-spark').getAttribute('aria-pressed')).toBe('true');
    expect(q('agent-tone-friendly').getAttribute('aria-pressed')).toBe('false');
    expect(q('agent-accent-es-CL').getAttribute('aria-pressed')).toBe('true');
    expect(loadVoicePrefs()).toMatchObject({ tone: 'spark', accent: 'es-CL' });
    await click(toggle);
    expect(q('agent-voice-panel')).toBeNull();
  });

  it('what was saved earlier is what the controls show', async () => {
    saveVoicePrefs({ voiceEnabled: true, tone: 'executive', accent: 'it-IT' });
    await draw(async () => 'ok');
    expect(q('agent-voice').getAttribute('aria-pressed')).toBe('true');
    await click(q('agent-voice-settings'));
    expect(q('agent-tone-executive').getAttribute('aria-pressed')).toBe('true');
    expect(q('agent-accent-it-IT').getAttribute('aria-pressed')).toBe('true');
  });

  it('the active tone reaches the agent: the getter App passes reads the saved tone at every question', async () => {
    seedKey();
    const bodies = [];
    const fetchImpl = geminiFetch((url, init) => (bodies.push(JSON.parse(init.body)), geminiReply('Listo.')));
    const reply = createGeminiCopilot({ fetchImpl, getContext: () => 'D', tone: () => loadVoicePrefs().tone });
    await draw(reply);
    await click(q('agent-voice-settings'));
    await send('¿Qué dosificación de mortero uso?');
    await click(q('agent-tone-spark'));
    await send('¿Y la arena?');
    await click(q('agent-tone-executive'));
    await send('¿Y el ripio?');
    const last = (i) => bodies[i].systemInstruction.parts.at(-1).text;
    expect(last(0)).toContain(COPILOT_TONES.friendly);
    expect(last(1)).toContain(COPILOT_TONES.spark);
    expect(last(2)).toContain(COPILOT_TONES.executive);
  });

  it('a browser without speech synthesis: voice ON never breaks an answer', async () => {
    delete window.speechSynthesis;
    saveVoicePrefs({ voiceEnabled: true });
    await draw(async () => 'Respuesta.');
    await send('hola');
    expect(agentBubbles().map((b) => b.textContent)).toEqual(['Respuesta.']);
  });
});

describe('wiring and i18n', () => {
  it('App.jsx passes the tone getter; the chat reuses detectQuestionLang / COPILOT_TONES and the voice helpers', () => {
    expect(src('src/App.jsx')).toMatch(/tone: \(\) => loadVoicePrefs\(\)\.tone/);
    // 17D: the engine (and so copilotVoice.js, which pulls copilot.js) is loaded on the first question, not at the start: the same helper, now from a dynamic import
    expect(src('src/App.jsx')).toMatch(/\{ loadVoicePrefs \}\]\) =>/);
    expect(src('src/App.jsx')).toContain("import('./lib/copilotVoice.js')");
    const chat = src('src/components/AgentChat.jsx');
    expect(chat).toMatch(/detectQuestionLang/);
    expect(chat).toMatch(/COPILOT_TONES/);
    expect(chat).toMatch(/stopCopilotSpeech/);
    expect(chat).toMatch(/speechRecognitionLocale/);
    expect(src('src/lib/copilotVoice.js')).not.toMatch(/from '(?!\.)/); // no external dependency
  });
  it('the new texts exist in the 6 languages', () => {
    const keys = ['studio.chat.voice.mute', 'studio.chat.voice.unmute', 'studio.chat.voice.settings', 'studio.chat.tone.title', 'studio.chat.tone.executive', 'studio.chat.tone.friendly', 'studio.chat.tone.spark', 'studio.chat.accent.title', 'studio.chat.accent.auto'];
    for (const lang of ['es', 'en', 'pt', 'fr', 'it', 'de']) for (const k of keys) expect(P11[lang][k], `${lang} ${k}`).toBeTruthy();
  });
});
