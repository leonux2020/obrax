import { Fragment, createContext, useContext, useEffect, useRef, useState } from 'react';
import { useI18n } from '../lib/i18n.jsx';
import { COPILOT_LIMITS, COPILOT_TONES, cleanReply, copilotErrorKey, createEchoCopilot, detectQuestionLang, hideActionTag, normalizeReply } from '../lib/copilot.js';
import { sanitizeTelHref } from '../lib/copilotContacts.js';
import { EDIT_ACTION_TYPES } from '../lib/copilotActions.js';
import { ACCENTS, loadVoicePrefs, saveVoicePrefs, speakCopilotText, speechRecognitionLocale, stopCopilotSpeech } from '../lib/copilotVoice.js';
import { sanitizeText } from '../lib/sanitize.js';
import { PhotoError, compressImage } from '../lib/photos.js';
import { useDictation } from '../lib/useDictation.js';

const ECHO = createEchoCopilot();

const MicIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-outline-icon="true" data-icon="mic">
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
  </svg>
);

const BackIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-outline-icon="true" data-icon="back">
    <path d="M15 5l-7 7 7 7" />
  </svg>
);

const PhoneIcon = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-outline-icon="true" data-icon="phone">
    <path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2Z" />
  </svg>
);

/** The card data of a call, only when its href is a plain tel: link (the href is re-checked here: whatever else came never becomes a link). */
const safeCall = (c) => {
  const href = c && typeof c.href === 'string' ? sanitizeTelHref(c.href.replace(/^tel:/, '')) : null;
  return href && c.name ? { ...c, href } : null;
};

/** "Plomero · Casa Silva": the trade (or "Cliente de la obra") and the job; either may be missing. */
const callSubtitle = (c, t) => [c.role ? t(c.role === 'client' ? 'studio.chat.call.client' : `ws.spec.${c.role}`) : '', c.projectName].filter(Boolean).join(' · ');

const CameraIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-outline-icon="true" data-icon="camera">
    <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z" />
    <circle cx="12" cy="13" r="3" />
  </svg>
);

const SendIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-outline-icon="true" data-icon="send">
    <path d="M12 19V5" />
    <path d="M5 12l7-7 7 7" />
  </svg>
);

const SpeakerIcon = ({ on }) => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-outline-icon="true" data-icon="speaker">
    <path d="M4 9v6h4l5 4V5L8 9H4Z" />
    {on ? <path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" /> : <path d="M17 9l5 6M22 9l-5 6" />}
  </svg>
);

const SlidersIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-outline-icon="true" data-icon="sliders">
    <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
    <circle cx="16" cy="7" r="2" />
    <circle cx="8" cy="17" r="2" />
  </svg>
);

// the language names are written in their own language on purpose: they are the same in every UI language
const ACCENT_NAME = { 'es-ES': 'Español (España)', 'es-CL': 'Español (Chile)', 'it-IT': 'Italiano', 'en-US': 'English (US)' };

/**
 * The Copilot chat: a quiet message history (yours on the right, the agent's on the left, rounded bubbles) and one input at the bottom.
 * `reply(text, { t, lang, history, signal })` is the whole connection to the agent (see lib/copilot.js): the app hands it the Gemini agent (BYOK + the local data
 * of the job); without one the panel falls back to the "Analizando..." echo. A failure of the agent (no key, quota, no network...) is a quiet sentence of the
 * panel, never an error screen, and it is not part of the conversation that travels with the next question.
 * One photo can go with a question: it is shrunk on the device by the photo pipeline of the app (`compress` = photos.js compressImage, no date stamp), shown as a
 * small preview, handed to the agent as `image` (a data URL) and dropped when sent: the history keeps the text only, never the picture.
 * An answer may carry a PROPOSAL ({ text, proposedAction, preview }, see lib/copilot.js): it is drawn as a small card below the bubble with Confirmar / Cancelar. Only
 * Confirmar calls `onApplyAction(action, { lang })` (-> { ok, undoToken, summary }); the confirmed card offers Deshacer (`onRevertAction(undoToken, { lang })`). Without
 * `onApplyAction` there is no card, only the text.
 */
/** The executors of a proposal ({ onApplyAction, onRevertAction }) given by the app to EVERY chat it draws (the desktop column included); props win over it. */
export const CopilotActionsContext = createContext(null);
const STATUS_KEY = { applied: 'done', cancelled: 'cancelled', undone: 'undone', failed: 'failed' };

// Hands-free: a clear "yes" / "no" (es / it / en) said while the last answer holds a pending card is the tap of Confirmar / Cancelar. Only a whole, short phrase of these words counts.
const YES_WORDS = new Set(['confirmo', 'confirma', 'confirmar', 'confermo', 'conferma', 'confirm', 'si', 'dale', 'ok', 'okay', 'yes', 'deacuerdo', 'vale', 'perfecto']);
const NO_WORDS = new Set(['no', 'cancela', 'cancelar', 'annulla', 'cancel']);
/** 'yes' | 'no' | null for what the user said ("Sí.", "de acuerdo", "Cancelar!"). Mixed or longer phrases are null (an ordinary question). */
function voiceVerdict(text) {
  const words = String(text ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/de acuerdo/g, 'deacuerdo')
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length || words.length > 3) return null;
  if (words.every((w) => YES_WORDS.has(w))) return 'yes';
  return words.every((w) => NO_WORDS.has(w)) ? 'no' : null;
}

export default function AgentChat({ reply = ECHO, className = '', scope = null, onClose = null, compress = compressImage, onApplyAction: applyProp = null, onRevertAction: revertProp = null }) {
  const given = useContext(CopilotActionsContext);
  const onApplyAction = applyProp ?? given?.onApplyAction ?? null;
  const onRevertAction = revertProp ?? given?.onRevertAction ?? null;
  const { t, lang, locale } = useI18n();
  const [prefs, setPrefs] = useState(loadVoicePrefs); // voice on/off, personality, accent (kept on this device)
  const [voicePanel, setVoicePanel] = useState(false); // the compact fold with personality + accent
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const [messages, setMessages] = useState([]); // { id, role: 'user' | 'agent', text }
  const [draft, setDraft] = useState('');
  const [thinking, setThinking] = useState(false);
  const [photo, setPhoto] = useState(null); // { dataUrl }: the compressed photo waiting for its question
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState(''); // i18n key of the quiet sentence
  const fileRef = useRef(null);
  const seq = useRef(0);
  const alive = useRef(true);
  const pending = useRef(null); // the AbortController of the question in flight
  const end = useRef(null);
  const text = sanitizeText(draft, COPILOT_LIMITS.inputChars).trim();
  const draftRef = useRef('');
  draftRef.current = draft;
  const scopeName = typeof scope === 'string' && scope.trim() ? scope.trim() : t('studio.chat.scope.all'); // the job in context, or the whole portfolio
  // The same dictation engine as the logbook (lib/useDictation.js): the words land in the field for the user to review; nothing is sent by itself.
  // (a chosen accent also decides the language the microphone listens in)
  const accented = prefs.accent !== 'auto';
  // One dictation = one record: the text the field held when it started, whether new words were heard, whether the user cancelled it (tapping the mic again / closing the panel)
  const dictation = useRef({ base: '', heard: false, cancelled: false });
  const sendRef = useRef(null);
  const mic = useDictation({
    lang: accented ? prefs.accent.slice(0, 2) : lang,
    locale: accented ? speechRecognitionLocale(lang, prefs.accent) : locale,
    getText: () => draftRef.current,
    onText: (full) => {
      const next = sanitizeText(full, COPILOT_LIMITS.inputChars);
      if (next.trim() !== dictation.current.base.trim()) dictation.current.heard = true; // something was actually said
      setDraft(next);
    },
  });
  const toggleMic = () => {
    if (!mic.listening) {
      stopCopilotSpeech(); // the voice never talks over the dictation
      dictation.current = { base: draftRef.current, heard: false, cancelled: false };
    } else dictation.current.cancelled = true; // a manual stop is a cancel: the words stay in the field, nothing is sent
    mic.toggle();
  };
  // Hands-free: with Voice ON, when the recognition ends by itself with new words, the question goes without touching the arrow (once: the record is spent as it is sent)
  const wasListening = useRef(false);
  useEffect(() => {
    const ended = wasListening.current && !mic.listening;
    wasListening.current = mic.listening;
    const d = dictation.current;
    if (!ended || !d.heard || d.cancelled || !prefsRef.current.voiceEnabled) return;
    dictation.current = { base: '', heard: false, cancelled: false };
    sendRef.current?.();
  }, [mic.listening]);
  const choose = (patch) => setPrefs(saveVoicePrefs({ ...prefsRef.current, ...patch }));
  const toggleVoice = () => {
    if (prefs.voiceEnabled) stopCopilotSpeech(); // OFF silences at once
    choose({ voiceEnabled: !prefs.voiceEnabled });
  };
  const micIssue = mic.issue ? { denied: 'log.dictateDenied', unsupported: 'log.dictateUnsupported', network: 'log.dictateNetwork' }[mic.issue] || 'log.dictateError' : '';

  useEffect(() => {
    alive.current = true; // (re-armed on purpose: React's strict mode runs the cleanup once before the real mount)
    return () => {
      alive.current = false;
      dictation.current.cancelled = true; // closing the panel before the end never sends
      pending.current?.abort(); // closing the panel / the page cancels the request in flight
      stopCopilotSpeech(); // ...and silences the voice
    };
  }, []);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' }); // the newest message is always in sight
  }, [messages, thinking]);

  const handled = useRef(new Set()); // one tap, one effect: a double tap never applies (or reverts) twice
  const patchProposal = (id, patch) => setMessages((list) => list.map((m) => (m.id === id && m.proposal ? { ...m, proposal: { ...m.proposal, ...patch } } : m)));
  const once = (m, step) => {
    const key = `${m.id}:${step}`;
    if (handled.current.has(key) || m.proposal?.state !== (step === 'undo' ? 'applied' : 'pending')) return false;
    handled.current.add(key);
    return true;
  };
  /** Returns the line to say ('' when nothing happened): the summary of the engine, or the quiet failure sentence. */
  const confirmAction = (m) => {
    if (!once(m, 'confirm')) return '';
    let out = null;
    try {
      out = onApplyAction?.(m.proposal.action, { lang: m.proposal.lang });
    } catch {
      out = null; // an engine that fails never breaks the panel
    }
    if (!out?.ok) {
      patchProposal(m.id, { state: 'failed' });
      return t('studio.chat.act.failed');
    }
    patchProposal(m.id, { state: 'applied', undoToken: out.undoToken });
    if (prefsRef.current.voiceEnabled && out.summary) speakCopilotText(out.summary, { lang: m.proposal.lang, accent: prefsRef.current.accent }); // a brief spoken confirmation
    return typeof out.summary === 'string' && out.summary ? out.summary : t('studio.chat.act.done');
  };
  const cancelAction = (m) => {
    if (!once(m, 'cancel')) return '';
    patchProposal(m.id, { state: 'cancelled' });
    return t('studio.chat.act.cancelled');
  };
  const undoAction = (m) => {
    if (!once(m, 'undo')) return;
    let out = null;
    try {
      out = onRevertAction?.(m.proposal.undoToken, { lang: m.proposal.lang });
    } catch {
      out = null;
    }
    patchProposal(m.id, { state: out?.ok ? 'undone' : 'failed', undoToken: null });
  };
  /** The readable summary of a proposal (one line, the project and the data of the action). */
  const describeProposal = ({ action, preview }) => {
    const project = preview?.project || '—';
    const due = action.dueDate ? ` · ${t('studio.chat.act.due', { date: action.dueDate })}` : '';
    // edits / removals (13B): the app already wrote the whole line in the user's language; without it, only what is surely there (never a raw id)
    if (EDIT_ACTION_TYPES.includes(action.type)) return preview?.summary || [preview?.project, action.name, action.value].filter(Boolean).join(' · ') || action.type;
    if (action.type === 'add_log') return t('studio.chat.act.add_log', { project, text: action.text });
    if (action.type === 'add_expense') return t('studio.chat.act.add_expense', { project, amount: preview?.amount || String(action.amount), text: action.description });
    if (action.type === 'remove_reminder') return t('studio.chat.act.remove_reminder', { text: preview?.reminder || action.reminderId });
    return `${preview?.project ? t('studio.chat.act.add_reminder_project', { project, text: action.text }) : t('studio.chat.act.add_reminder', { text: action.text })}${due}`;
  };

  const push = (role, body, error = false, withPhoto = false) =>
    setMessages((list) => [...list, { id: (seq.current += 1), role, text: body, ...(error ? { error: true } : {}), ...(withPhoto ? { photo: true } : {}) }].slice(-COPILOT_LIMITS.historyMessages));

  const pickPhoto = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = ''; // the same picture can be chosen again
    if (!file) return;
    setPhotoError('');
    setPhotoBusy(true);
    try {
      const done = await compress(file, Date.now(), { stamp: false }); // evidence photos are stamped with the date; a picture sent to the AI is not
      if (alive.current) setPhoto(typeof done?.dataUrl === 'string' && done.dataUrl ? { dataUrl: done.dataUrl } : null);
    } catch (err) {
      if (alive.current) setPhotoError(err instanceof PhotoError ? `photo.err.${err.code}` : 'photo.err.decode');
    } finally {
      if (alive.current) setPhotoBusy(false);
    }
  };

  const send = async (event) => {
    event?.preventDefault();
    if ((!text && !photo) || thinking || photoBusy || mic.listening) return; // empty / blank: nothing to send; one question at a time; the microphone is stopped first (its words land in the field)
    const image = photo?.dataUrl;
    stopCopilotSpeech(); // a new question: the previous answer stops being read
    // hands-free: "confirmo" / "cancela" with a card still waiting in the LAST answer = the tap of its button, here and now (0 network, 0 agent); Deshacer stays on the card
    const lastAnswer = [...messages].reverse().find((m) => m.role === 'agent');
    const verdict = !image && lastAnswer?.proposal?.state === 'pending' ? voiceVerdict(text) : null;
    if (verdict) {
      const said = verdict === 'yes' ? confirmAction(lastAnswer) : cancelAction(lastAnswer);
      if (said) {
        push('user', text);
        push('agent', said);
        setDraft('');
        if (verdict === 'no' && prefsRef.current.voiceEnabled) speakCopilotText(said, { lang: lastAnswer.proposal.lang, accent: prefsRef.current.accent });
        return;
      }
    }
    push('user', text, false, Boolean(image));
    setDraft('');
    setPhoto(null); // the photo belongs to THIS question only: it never stays in the panel nor in the history
    setThinking(true);
    const ctl = new AbortController();
    pending.current = ctl;
    let answer = '';
    let proposal = null;
    let call = null; // { target, candidates }: the one-tap tel: card (nothing dials by itself)
    let failure = null;
    let live = 0; // id of the answer bubble that grows while the words arrive (0 = nothing streamed: the answer comes in one piece)
    const onChunk = (partial) => {
      const shown = cleanReply(hideActionTag(partial)); // never the raw <CUBRAX_ACTION> block, not even half-written
      if (!alive.current || ctl.signal.aborted || !shown) return;
      if (!live) live = seq.current += 1;
      setMessages((list) => (list.some((m) => m.id === live) ? list.map((m) => (m.id === live ? { ...m, text: shown } : m)) : [...list, { id: live, role: 'agent', text: shown }].slice(-COPILOT_LIMITS.historyMessages)));
    };
    try {
      const got = normalizeReply(await reply(text, { t, lang, history: messages.filter((m) => !m.error), signal: ctl.signal, onChunk, ...(image ? { image } : {}) }));
      answer = got.text;
      if (got.proposedAction && onApplyAction) proposal = { action: got.proposedAction, preview: got.preview || {}, state: 'pending', lang: detectQuestionLang(text, lang) };
      const target = safeCall(got.callTarget);
      const candidates = (got.callCandidates ?? []).map(safeCall).filter(Boolean).slice(0, 3);
      if (target || candidates.length) call = { target, candidates: target ? [] : candidates };
    } catch (err) {
      failure = err; // a failing agent never breaks the panel: it says so, quietly
    }
    pending.current = null;
    if (!alive.current) return;
    const final = answer ? { text: answer, ...(proposal ? { proposal } : {}), ...(call ? { call } : {}) } : { text: t(copilotErrorKey(failure)), error: true };
    if (live) setMessages((list) => list.map((m) => (m.id === live ? { ...m, ...final } : m))); // the streamed bubble becomes the final one: never a second bubble
    else setMessages((list) => [...list, { id: (seq.current += 1), role: 'agent', ...final }].slice(-COPILOT_LIMITS.historyMessages));
    setThinking(false);
    // hands-free: the COMPLETE answer (a local one at once, a streamed one when it ends) is read in the language the question was asked in
    if (answer && prefsRef.current.voiceEnabled) speakCopilotText(answer, { lang: detectQuestionLang(text, lang), accent: prefsRef.current.accent });
  };

  sendRef.current = send;

  return (
    <section aria-label={t('studio.copilot')} data-testid="agent-chat" className={`flex min-h-0 flex-col ${className}`}>
      <div className={`flex shrink-0 items-center gap-2 ${onClose ? 'px-2' : ''}`}>
        {onClose && (
          <button type="button" onClick={onClose} aria-label={t('common.back')} data-testid="agent-close" className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full text-neutral-300 transition active:scale-95 active:opacity-70">
            <BackIcon />
          </button>
        )}
        <p className={`min-w-0 flex-1 truncate text-xs font-light text-neutral-400 ${onClose ? '' : 'px-4'}`} data-testid="agent-scope">
          {scopeName}
        </p>
        <button
          type="button"
          onClick={toggleVoice}
          aria-pressed={prefs.voiceEnabled}
          aria-label={prefs.voiceEnabled ? t('studio.chat.voice.mute') : t('studio.chat.voice.unmute')}
          data-testid="agent-voice"
          className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-full transition active:scale-95 active:opacity-70 ${prefs.voiceEnabled ? 'bg-brand/20 text-brand' : 'text-neutral-300'}`}
        >
          <SpeakerIcon on={prefs.voiceEnabled} />
        </button>
        <button
          type="button"
          onClick={() => setVoicePanel((open) => !open)}
          aria-expanded={voicePanel}
          aria-label={t('studio.chat.voice.settings')}
          data-testid="agent-voice-settings"
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full text-neutral-300 transition active:scale-95 active:opacity-70"
        >
          <SlidersIcon />
        </button>
      </div>
      {voicePanel && (
        <div className="shrink-0 space-y-3 px-4 pb-2" data-testid="agent-voice-panel">
          {[
            ['studio.chat.tone.title', 'tone', Object.keys(COPILOT_TONES), (id) => t(`studio.chat.tone.${id}`)],
            ['studio.chat.accent.title', 'accent', ACCENTS, (id) => (id === 'auto' ? t('studio.chat.accent.auto') : ACCENT_NAME[id])],
          ].map(([title, field, ids, label]) => (
            <div key={field} role="group" aria-label={t(title)} className="space-y-1">
              <p className="text-xs font-light text-neutral-400">{t(title)}</p>
              <div className="flex flex-wrap gap-2">
                {ids.map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => choose({ [field]: id })}
                    aria-pressed={prefs[field] === id}
                    data-testid={`agent-${field}-${id}`}
                    className={`min-h-[44px] rounded-full px-4 text-sm transition active:scale-95 active:opacity-70 ${prefs[field] === id ? 'bg-brand/20 font-normal text-brand' : 'bg-white/5 font-light text-neutral-300'}`}
                  >
                    {label(id)}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3" data-testid="agent-scroll">
        <ol role="log" aria-live="polite" aria-label={t('studio.chat.history')} className="flex flex-col gap-3">
          {messages.length === 0 && (
            <li className="px-1 pt-2 text-sm font-light leading-relaxed text-neutral-300" data-testid="agent-empty">
              {t('studio.chat.empty')}
            </li>
          )}
          {messages.map((m) => (
            <Fragment key={m.id}>
            <li className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <p
                data-testid={`agent-msg-${m.id}`}
                data-role={m.role}
                className={`max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2 text-sm leading-snug ${
                  m.role === 'user' ? 'rounded-br-md bg-brand/20 font-normal text-neutral-100' : 'rounded-bl-md bg-white/5 font-light text-neutral-100'
                }`}
              >
                {m.text}
                {m.photo && <span className="block text-xs font-light text-neutral-300">{t('studio.chat.photo.sent')}</span>}
              </p>
            </li>
            {m.call && (
              <li className="flex justify-start">
                <div data-testid="agent-call" className="w-full max-w-[85%] space-y-2">
                  {m.call.target && (
                    <a
                      href={m.call.target.href}
                      data-testid="agent-call-link"
                      aria-label={t('studio.chat.call.to', { name: m.call.target.name })}
                      className="flex min-h-[56px] w-full items-center gap-3 rounded-2xl bg-brand px-4 py-2 text-black no-underline transition active:scale-95 active:opacity-70"
                    >
                      <PhoneIcon />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-base font-normal">{m.call.target.name}</span>
                        <span className="block truncate text-xs font-normal text-black/70">{callSubtitle(m.call.target, t)}</span>
                      </span>
                      <span className="shrink-0 text-base font-normal">{m.call.target.phone}</span>
                    </a>
                  )}
                  {m.call.candidates.map((c) => (
                    <a
                      key={c.href + c.name}
                      href={c.href}
                      data-testid="agent-call-candidate"
                      aria-label={t('studio.chat.call.to', { name: c.name })}
                      className="flex min-h-[44px] w-full items-center gap-3 rounded-2xl bg-white/10 px-4 py-2 text-neutral-100 no-underline transition active:scale-95 active:opacity-70"
                    >
                      <PhoneIcon />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-normal">{c.name}</span>
                        {callSubtitle(c, t) && <span className="block truncate text-xs font-light text-neutral-400">{callSubtitle(c, t)}</span>}
                      </span>
                      <span className="shrink-0 text-sm font-light">{c.phone}</span>
                    </a>
                  ))}
                </div>
              </li>
            )}
            {m.proposal && onApplyAction && (
              <li className="flex justify-start">
                <div data-testid="agent-action" data-state={m.proposal.state} className="max-w-[85%] space-y-2 rounded-2xl bg-white/5 px-3.5 py-3">
                  <p className="break-words text-sm font-light leading-snug text-neutral-100">{describeProposal(m.proposal)}</p>
                  {m.proposal.state === 'pending' ? (
                    <div className="flex gap-2">
                      <button type="button" onClick={() => confirmAction(m)} data-testid="agent-action-confirm" className="min-h-[44px] flex-1 rounded-full bg-brand px-4 text-sm font-normal text-black transition active:scale-95 active:opacity-70">
                        {t('studio.chat.act.confirm')}
                      </button>
                      <button type="button" onClick={() => cancelAction(m)} data-testid="agent-action-cancel" className="min-h-[44px] flex-1 rounded-full bg-white/10 px-4 text-sm font-light text-neutral-300 transition active:scale-95 active:opacity-70">
                        {t('studio.chat.act.cancel')}
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-2">
                      <p role="status" data-testid="agent-action-status" className={`text-xs font-light ${m.proposal.state === 'failed' ? 'text-red-400/90' : 'text-neutral-400'}`}>
                        {t(`studio.chat.act.${STATUS_KEY[m.proposal.state]}`)}
                      </p>
                      {m.proposal.state === 'applied' && (
                        <button type="button" onClick={() => undoAction(m)} data-testid="agent-action-undo" className="min-h-[44px] rounded-full bg-white/10 px-4 text-sm font-light text-neutral-100 transition active:scale-95 active:opacity-70">
                          {t('studio.chat.act.undo')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </li>
            )}
            </Fragment>
          ))}
          {thinking && messages[messages.length - 1]?.role !== 'agent' && ( // the dots wait for the first words; once the answer bubble exists it is the sign of life
            <li className="flex justify-start" data-testid="agent-thinking" aria-label={t('studio.chat.thinking')}>
              <span className="flex items-center gap-1 rounded-2xl rounded-bl-md bg-white/5 px-3.5 py-3" aria-hidden="true">
                {[0, 1, 2].map((i) => (
                  <span key={i} className="h-1.5 w-1.5 animate-pulse rounded-full bg-white/40" style={{ animationDelay: `${i * 150}ms` }} />
                ))}
              </span>
            </li>
          )}
        </ol>
        <div ref={end} />
      </div>
      <p className="shrink-0 px-4 pt-1 text-xs font-light leading-snug text-neutral-400" data-testid="agent-privacy">
        {t('studio.chat.privacy')}
      </p>
      {(photoError || micIssue) && (
        <p role="status" className="shrink-0 px-4 pt-1 text-xs font-light leading-snug text-red-400/90" data-testid={photoError ? 'agent-photo-issue' : 'agent-mic-issue'}>
          {t(photoError || micIssue)}
        </p>
      )}
      {(photo || photoBusy) && (
        <div className="flex shrink-0 items-center gap-2 px-4 pt-2" data-testid="agent-photo-preview">
          {photo ? (
            <>
              <img src={photo.dataUrl} alt="" width={48} height={48} decoding="async" draggable="false" data-testid="agent-photo-thumb" className="h-12 w-12 rounded-xl bg-white/5 object-cover" />
              <button
                type="button"
                onClick={() => setPhoto(null)}
                aria-label={t('photo.delete')}
                data-testid="agent-photo-remove"
                className="flex h-12 w-12 items-center justify-center rounded-full text-lg font-light text-neutral-300 transition active:scale-95 active:opacity-70"
              >
                <span aria-hidden="true">×</span>
              </button>
            </>
          ) : (
            <p className="text-xs font-light text-neutral-400">{t('photo.processing')}</p>
          )}
        </div>
      )}
      <form onSubmit={send} className="flex shrink-0 flex-wrap items-center gap-2 px-3 pb-4 pt-2" data-testid="agent-form">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(sanitizeText(e.target.value, COPILOT_LIMITS.inputChars))}
          maxLength={COPILOT_LIMITS.inputChars}
          placeholder={t('studio.chat.placeholder')}
          aria-label={t('studio.chat.placeholder')}
          autoComplete="off"
          lang={lang}
          data-testid="agent-input"
          className="min-h-[48px] min-w-[9rem] flex-1 basis-0 rounded-full bg-white/5 px-4 text-sm font-light text-neutral-100 placeholder:text-neutral-400"
        />
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {mic.supported && (
            <button
              type="button"
              onClick={toggleMic}
              aria-pressed={mic.listening}
              aria-label={mic.listening ? t('log.dictate.stop') : t('log.dictate')}
              data-testid="agent-mic"
              className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-full transition active:scale-95 active:opacity-70 ${mic.listening ? 'bg-brand/20 text-brand' : 'bg-white/5 text-neutral-300'}`}
            >
              <MicIcon />
            </button>
          )}
          <input ref={fileRef} type="file" accept="image/*" capture="environment" onChange={pickPhoto} className="hidden" data-testid="agent-photo-input" tabIndex={-1} aria-hidden="true" />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={thinking || photoBusy}
            aria-label={t('photo.camera')}
            data-testid="agent-camera"
            className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-white/5 text-neutral-300 transition active:scale-95 active:opacity-70 disabled:opacity-30"
          >
            <CameraIcon />
          </button>
          <button
            type="submit"
            disabled={(!text && !photo) || thinking || photoBusy || mic.listening}
            aria-label={t('studio.chat.send')}
            data-testid="agent-send"
            className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-brand text-black transition active:scale-95 active:opacity-70 disabled:opacity-30"
          >
            <SendIcon />
          </button>
        </div>
      </form>
    </section>
  );
}
