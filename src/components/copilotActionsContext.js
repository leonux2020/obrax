import { createContext } from 'react';

/**
 * The executors of a Copilot proposal ({ onApplyAction, onRevertAction }) that the app gives to EVERY chat it draws. It lives apart from AgentChat.jsx on purpose:
 * the app provides it from the first render, while the chat (and the whole Copilot engine behind it) is loaded only when somebody opens it.
 */
export const CopilotActionsContext = createContext(null);
