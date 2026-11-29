import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../lib/i18n.jsx';
import { COPILOT_LIMITS, cleanReply, copilotErrorKey, createEchoCopilot } from '../lib/copilot.js';
import { sanitizeText } from '../lib/sanitize.js';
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

const SendIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-outline-icon="true" data-icon="send">
    <path d="M12 19V5" />
    <path d="M5 12l7-7 7 7" />
  </svg>
);

/**
 * The Copilot chat: a quiet message history (yours on the right, the agent's on the left, rounded bubbles) and one input at the bottom.
 * `reply(text, { t, lang, history, signal })` is the whole connection to the agent (see lib/copilot.js): the app hands it the Gemini agent (BYOK + the local data
 * of the job); without one the panel falls back to the "Analizando..." echo. A failure of the agent (no key, quota, no network...) is a quiet sentence of the
 * panel, never an error screen, and it is not part of the conversation that travels with the next question.
 */
export default function AgentChat({ reply = ECHO, className = '', scope = null, onClose = null }) {
  const { t, lang, locale } = useI18n();
  const [messages, setMessages] = useState([]); // { id, role: 'user' | 'agent', text }
  const [draft, setDraft] = useState('');
  const [thinking, setThinking] = useState(false);
  const seq = useRef(0);
  const alive = useRef(true);
  const pending = useRef(null); // the AbortController of the question in flight
  const end = useRef(null);
  const text = sanitizeText(draft, COPILOT_LIMITS.inputChars).trim();
  const draftRef = useRef('');
  draftRef.current = draft;
  const scopeName = typeof scope === 'string' && scope.trim() ? scope.trim() : t('studio.chat.scope.all'); // the job in context, or the whole portfolio
  // The same dictation engine as the logbook (lib/useDictation.js): the words land in the field for the user to review; nothing is sent by itself.
  const mic = useDictation({ lang, locale, getText: () => draftRef.current, onText: (full) => setDraft(sanitizeText(full, COPILOT_LIMITS.inputChars)) });
  const micIssue = mic.issue ? { denied: 'log.dictateDenied', unsupported: 'log.dictateUnsupported', network: 'log.dictateNetwork' }[mic.issue] || 'log.dictateError' : '';

  useEffect(() => {
    alive.current = true; // (re-armed on purpose: React's strict mode runs the cleanup once before the real mount)
    return () => {
      alive.current = false;
      pending.current?.abort(); // closing the panel / the page cancels the request in flight
    };
  }, []);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' }); // the newest message is always in sight
  }, [messages, thinking]);

  const push = (role, body, error = false) => setMessages((list) => [...list, { id: (seq.current += 1), role, text: body, ...(error ? { error: true } : {}) }].slice(-COPILOT_LIMITS.historyMessages));

  const send = async (event) => {
    event?.preventDefault();
    if (!text || thinking || mic.listening) return; // empty / blank: nothing to send; one question at a time; the microphone is stopped first (its words land in the field)
    push('user', text);
    setDraft('');
    setThinking(true);
    const ctl = new AbortController();
    pending.current = ctl;
    let answer = '';
    let failure = null;
    try {
      answer = cleanReply(await reply(text, { t, lang, history: messages.filter((m) => !m.error), signal: ctl.signal }));
    } catch (err) {
      failure = err; // a failing agent never breaks the panel: it says so, quietly
    }
    pending.current = null;
    if (!alive.current) return;
    if (answer) push('agent', answer);
    else push('agent', t(copilotErrorKey(failure)), true);
    setThinking(false);
  };

  return (
    <section aria-label={t('studio.copilot')} data-testid="agent-chat" className={`flex min-h-0 flex-col ${className}`}>
      <div className={`flex shrink-0 items-center gap-2 ${onClose ? 'px-2' : ''}`}>
        {onClose && (
          <button type="button" onClick={onClose} aria-label={t('common.back')} data-testid="agent-close" className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full text-neutral-300 transition active:scale-95 active:opacity-70">
            <BackIcon />
          </button>
        )}
        <p className={`min-w-0 flex-1 truncate text-xs font-light text-neutral-400 ${onClose ? '' : 'px-4 pt-2'}`} data-testid="agent-scope">
          {scopeName}
        </p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3" data-testid="agent-scroll">
        <ol role="log" aria-live="polite" aria-label={t('studio.chat.history')} className="flex flex-col gap-3">
          {messages.length === 0 && (
            <li className="px-1 pt-2 text-sm font-light leading-relaxed text-neutral-300" data-testid="agent-empty">
              {t('studio.chat.empty')}
            </li>
          )}
          {messages.map((m) => (
            <li key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <p
                data-testid={`agent-msg-${m.id}`}
                data-role={m.role}
                className={`max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2 text-sm leading-snug ${
                  m.role === 'user' ? 'rounded-br-md bg-brand/20 font-normal text-neutral-100' : 'rounded-bl-md bg-white/5 font-light text-neutral-100'
                }`}
              >
                {m.text}
              </p>
            </li>
          ))}
          {thinking && (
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
      {micIssue && (
        <p role="status" className="shrink-0 px-4 pt-1 text-xs font-light leading-snug text-red-400/90" data-testid="agent-mic-issue">
          {t(micIssue)}
        </p>
      )}
      <form onSubmit={send} className="flex shrink-0 items-center gap-2 px-3 pb-4 pt-2" data-testid="agent-form">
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
          className="min-h-[48px] min-w-0 flex-1 rounded-full bg-white/5 px-4 text-sm font-light text-neutral-100 placeholder:text-neutral-400"
        />
        {mic.supported && (
          <button
            type="button"
            onClick={mic.toggle}
            aria-pressed={mic.listening}
            aria-label={mic.listening ? t('log.dictate.stop') : t('log.dictate')}
            data-testid="agent-mic"
            className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-full transition active:scale-95 active:opacity-70 ${mic.listening ? 'bg-brand/20 text-brand' : 'bg-white/5 text-neutral-300'}`}
          >
            <MicIcon />
          </button>
        )}
        <button
          type="submit"
          disabled={!text || thinking || mic.listening}
          aria-label={t('studio.chat.send')}
          data-testid="agent-send"
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-brand text-black transition active:scale-95 active:opacity-70 disabled:opacity-30"
        >
          <SendIcon />
        </button>
      </form>
    </section>
  );
}
