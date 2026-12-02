import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import { installShield } from './lib/shield.js';
import { consumeOAuthCallback } from './lib/oauthCallback.js';
import { startInstallCapture } from './pwa/installPrompt.js';
import { installGlobalErrorHooks } from './lib/blackBox.js';
import './index.css';

try {
  localStorage.removeItem('cp.flag.workspace'); // the old "?workspace=0" opt-out is gone: forget what it stored on this device
} catch {
  /* blocked storage */
}
installShield();
installGlobalErrorHooks(); // the local black box: passive listeners that keep sanitized technical codes on this device, nothing is sent
startInstallCapture(); // `beforeinstallprompt` fires once and early: keep it for the Instalar App buttons
// Google may send the user back with its answer in the address (Drive consent by redirect). Catch it BEFORE the app
// renders, clean the address and keep only the outcome: this is what used to leave a blank screen.
consumeOAuthCallback();

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
