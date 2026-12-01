// Shared helpers for the app-level Drive tests: DOM helpers + a fake Google Identity Services (token client)
// wired to the fake Drive.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

export const CLIENT = 'test-client-123.apps.googleusercontent.com';
export const q = (id) => document.querySelector(`[data-testid="${id}"]`);
export const flush = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
export const click = (el) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); await new Promise((r) => setTimeout(r, 5)); });
const setNative = (input, value) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

// Numeric fields never open the OS keyboard: they are read-only and a tap opens the app's NumberPad. For those fields `typeInto`
// does what a thumb does: open the pad, (reset if needed,) press the keys, confirm. Plain text fields keep the native path.
export const typeInto = async (input, value) => {
  if (input.dataset?.numpad !== 'true') return setNative(input, value);
  const text = String(value);
  await click(input);
  const pad = document.querySelector('[data-testid="field-numpad"]');
  const press = (id) => click(pad.querySelector(`[data-testid="pad-${id}"]`));
  if (text === '') {
    await click(pad.querySelector('[data-testid="pad-reset"]'));
    return;
  }
  for (const ch of text) await press(ch === '.' || ch === ',' ? 'dot' : ch);
  await click(pad.querySelector('[data-testid="pad-done"]'));
};

// The project workspace has NO back arrow: the device's back (Android gesture / button, browser arrow) leaves it. history.back() is the
// real thing: useHistoryBack pushed an entry when the project opened.
export const deviceBack = async () => {
  await act(async () => {
    window.history.back();
  });
  await flush(30);
};

// A project (new or opened) lives in the workspace / post-mortem: neither has a back arrow, so the device's Back returns to the list.
export async function backToDashboard() {
  if (q('project-workspace') || q('project-postmortem')) return deviceBack();
  return undefined;
}

export function installFakeGoogle(drive, behavior = {}) {
  const requests = [];
  window.google = {
    accounts: {
      id: { initialize: (cfg) => (behavior.idCfg = cfg), renderButton: (el) => (el.innerHTML = '<button type="button" data-testid="gsi-btn">Continue with Google</button>') },
      oauth2: {
        hasGrantedAllScopes: () => true,
        initTokenClient: (cfg) => ({
          requestAccessToken: ({ prompt }) => {
            requests.push(prompt);
            queueMicrotask(() => {
              if (behavior.block) cfg.error_callback?.({ type: 'popup_failed_to_open' });
              else if (prompt === 'none' && !behavior.silentOk) cfg.callback({ error: 'interaction_required' });
              else cfg.callback({ access_token: drive.token, expires_in: 3599 });
            });
          },
        }),
      },
    },
  };
  return requests;
}

export function createHost(App, props = {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  return {
    host,
    mount: async (extra = {}) => {
      await act(async () => {
        root.render(React.createElement(App, { splash: { hold: 0, fade: 0 }, ...props, ...extra }));
        await new Promise((r) => setTimeout(r, 40));
      });
    },
    unmount: () => {
      if (host.isConnected) {
        act(() => root.unmount());
        host.remove();
      }
    },
    tab: (name) => [...host.querySelectorAll('nav button')].find((b) => b.textContent.includes(name)),
  };
}

/**
 * "Nuevo proyecto" opens the quick Geo-First sheet (name + place; nothing is stored until "Crear proyecto"). This is what a thumb does to make a job real: tap "Nuevo",
 * type the name, type the city by hand (no network needed: a typed city is a valid place), tap "Crear proyecto". The paywall (free limit) leaves the sheet unopened and the
 * function returns false. The job opens in its workspace.
 */
export async function createProjectViaDraft(name = 'Obra', city = 'Santiago') {
  await click(q('fab-new'));
  if (!q('new-form')) return false;
  await fillNewJob(name, city);
  await click(q('project-save'));
  await flush(60);
  return true;
}

// The two fields of the quick sheet (which is already open: fab-new clicked): the name and the place.
export async function fillNewJob(name = 'Obra', city = 'Santiago') {
  await setNative(q('project-name'), name);
  await setNative(q('project-city'), city);
}

// The quick sheet that is already open: fill it and create the job for good.
export async function saveDraftAs(name = 'Obra', city = 'Santiago') {
  await fillNewJob(name, city);
  await click(q('project-save'));
  await flush(60);
}
