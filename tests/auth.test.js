// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { DICT } from '../src/lib/dict.js';
import { LANGS } from '../src/lib/regions.js';
import { FREE_PROJECT_LIMIT, isPro, projectLimitReached } from '../src/lib/pro.js';
import { backToDashboard, createProjectViaDraft } from './helpers/appHarness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const CLIENT = 'test-client-123.apps.googleusercontent.com';
const read = (rel) => fs.readFileSync(path.join(process.cwd(), 'src', rel), 'utf8');

let App;
let host;
let root;
let gsi; // captured Google Identity Services config

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const credential = (over = {}) =>
  `${b64({ alg: 'RS256' })}.${b64({ iss: 'https://accounts.google.com', aud: CLIENT, exp: Math.floor(Date.now() / 1000) + 3600, name: 'Ana Pérez', email: 'ana@example.com', picture: 'https://lh3.googleusercontent.com/a/x', ...over })}.sig`;

function installFakeGsi() {
  gsi = { inits: [], rendered: 0 };
  window.google = {
    accounts: {
      id: {
        initialize: (cfg) => gsi.inits.push(cfg),
        renderButton: (el) => {
          gsi.rendered += 1;
          el.innerHTML = '<button type="button" data-testid="gsi-btn">Continue with Google</button>';
        },
      },
    },
  };
}

beforeAll(async () => {
  vi.stubEnv('VITE_GOOGLE_CLIENT_ID', CLIENT);
  App = (await import('../src/App.jsx')).default; // imported AFTER the stub: auth.js reads the env at load time
});

const mountApp = async (props = {}) => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(App, { splash: { hold: 0, fade: 0 }, ...props }));
    await new Promise((r) => setTimeout(r, 40));
  });
};
// A signed-out returning user goes from the opening screen straight to the access screen (the test timing skips the 1.5 s wait).
const toAccess = async () => {
  expect(q('splash')).toBeNull();
  expect(q('login-google-card')).not.toBeNull();
};
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const flush = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const click = (el) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); await new Promise((r) => setTimeout(r, 5)); });
const typeInto = (input, value) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const tab = (name) => [...host.querySelectorAll('nav button')].find((b) => b.textContent.includes(name));
const signInWith = (cred) => act(async () => { gsi.inits.at(-1).callback({ credential: cred }); await new Promise((r) => setTimeout(r, 30)); });

function seed({ user = { provider: 'local', name: 'Ana' } } = {}) {
  localStorage.setItem('cp.settings.v1', JSON.stringify({ region: 'CL', lang: 'es' }));
  if (user) localStorage.setItem('cp.user.v1', JSON.stringify(user));
  localStorage.setItem('cp.company.v1', JSON.stringify({ name: 'Aurora' }));
  localStorage.setItem('cp.profile.v1', JSON.stringify({ onboarded: true, drive: true }));
}

beforeEach(() => {
  localStorage.clear();
  installFakeGsi();
});
afterEach(() => {
  if (host?.isConnected) {
    act(() => root.unmount());
    host.remove();
  }
  delete window.google;
});

describe('Google login on the main access screen (VITE_GOOGLE_CLIENT_ID)', () => {
  it('shows the Google button FIRST, then the local profile, and initializes GIS with the env client id', async () => {
    seed({ user: null });
    await mountApp();
    await toAccess();
    const card = q('login-google-card');
    const local = q('login-local');
    expect(card).not.toBeNull();
    expect(q('gsi-btn')).not.toBeNull();
    expect(card.compareDocumentPosition(local) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // Google above local
    expect(gsi.inits).toHaveLength(1);
    expect(gsi.inits[0].client_id).toBe(CLIENT);
    expect(gsi.inits[0].auto_select).toBe(false);
  });

  it('a successful Google sign-in is stored and lands on the main view; it survives a relaunch', async () => {
    seed({ user: null });
    await mountApp();
    await toAccess();
    expect(q('dash-empty')).toBeNull();
    await signInWith(credential());
    expect(q('login-google-card')).toBeNull();
    expect(q('dash-empty')).not.toBeNull(); // dashboard
    expect(JSON.parse(localStorage.getItem('cp.user.v1'))).toMatchObject({ provider: 'google', name: 'Ana Pérez', email: 'ana@example.com' });

    act(() => root.unmount());
    host.remove();
    await mountApp();
    expect(q('login-google-card')).toBeNull();
    expect(q('splash')).toBeNull();
    expect(q('dash-empty')).not.toBeNull();
  });

  it('rejects a credential for another client / an expired one: error shown, still on the access screen, nothing stored', async () => {
    seed({ user: null });
    await mountApp();
    await toAccess();
    await signInWith(credential({ aud: 'someone-else.apps.googleusercontent.com' }));
    expect(q('google-error')).not.toBeNull();
    expect(q('login-google-card')).not.toBeNull();
    expect(localStorage.getItem('cp.user.v1')).toBeNull();
    await signInWith(credential({ exp: Math.floor(Date.now() / 1000) - 10 }));
    expect(q('google-error')).not.toBeNull();
    await signInWith('garbage');
    expect(q('google-error')).not.toBeNull();
    expect(localStorage.getItem('cp.user.v1')).toBeNull();
  });

  it('a signed-out user reaches the access screen (no dashboard, no app header) and a stored user skips it', async () => {
    seed({ user: null });
    await mountApp();
    expect(q('splash')).toBeNull();
    expect(q('login-google-card')).not.toBeNull();
    expect(q('dash-empty')).toBeNull();
    act(() => root.unmount());
    host.remove();
    seed();
    await mountApp();
    expect(q('login-google-card')).toBeNull();
    expect(q('dash-empty')).not.toBeNull();
  });

  it('the local profile still works next to Google', async () => {
    seed({ user: null });
    await mountApp();
    await toAccess();
    await click(q('login-local').querySelector('button[type="submit"]'));
    expect(q('dash-empty')).not.toBeNull();
    expect(JSON.parse(localStorage.getItem('cp.user.v1')).provider).toBe('local');
  });

  it('if Google cannot load (offline) a short message appears and the local profile remains', async () => {
    delete window.google;
    const real = document.head.appendChild.bind(document.head);
    document.head.appendChild = (node) => {
      if (node.tagName === 'SCRIPT' && String(node.src).includes('gsi/client')) queueMicrotask(() => node.onerror?.());
      return node;
    };
    try {
      seed({ user: null });
      await mountApp();
      await toAccess();
      await flush();
      expect(q('google-offline').textContent).toContain('Sin conexión');
      expect(q('login-local')).not.toBeNull();
    } finally {
      document.head.appendChild = real;
    }
  });

  it('a local user can link a Google account from Ajustes', async () => {
    seed();
    await mountApp();
    await click(tab('Ajustes'));
    expect(q('settings-google-link')).not.toBeNull();
    await signInWith(credential());
    expect(document.querySelector('[role="dialog"]')).toBeNull(); // sheet closed, back on the dashboard
    expect(JSON.parse(localStorage.getItem('cp.user.v1')).provider).toBe('google');
    await click(tab('Ajustes'));
    expect(q('settings-google-link')).toBeNull();
    expect(q('settings-account').textContent).toContain('ana@example.com');
  });

  it('Ajustes has a quiet "Cerrar sesión" button at the bottom; without a cloud backup, confirming erases the device and goes back to the start', async () => {
    seed();
    localStorage.setItem('cp.profile.v1', JSON.stringify({ onboarded: true, drive: false })); // Drive backup off
    sessionStorage.setItem('cp.oauth.result', 'token-ish');
    localStorage.setItem('cp.pro.sim.v1', '1');
    localStorage.setItem('cp.draft.v2', '{"x":1}');
    const out = vi.fn();
    await mountApp({ onSignedOut: out });
    await click(tab('Ajustes'));
    const btn = q('logout-button');
    expect(btn.textContent.trim()).toBe('Cerrar sesión');
    expect(btn.className).not.toMatch(/bg-red-/); // never a loud red solid: a quiet, grey, deliberate action
    expect(btn.className).toContain('text-neutral-500');
    expect(q('logout-warning')).toBeNull();
    await click(btn); // first tap only asks: it cannot be undone
    expect(out).not.toHaveBeenCalled();
    expect(q('logout-warning').textContent).toContain('No se puede deshacer');
    expect(localStorage.getItem('cp.user.v1')).not.toBeNull();
    await click(q('logout-cancel')); // cancelling keeps everything
    expect(q('logout-button')).not.toBeNull();
    expect(localStorage.getItem('cp.user.v1')).not.toBeNull();

    await click(q('logout-button'));
    await click(q('logout-confirm'));
    await flush(80);
    expect(out).toHaveBeenCalledTimes(1);
    expect(localStorage.length).toBe(0); // user, settings, company, profile, draft, PRO simulation: all gone
    expect(sessionStorage.length).toBe(0); // OAuth state / result too
  });

  it('with the Drive backup on and no way to reach Drive, Cerrar sesión erases NOTHING (see driveapp-backup.test.js for the full cycle)', async () => {
    seed(); // Drive backup is on by default and the fake Google has no token client
    const out = vi.fn();
    await mountApp({ onSignedOut: out });
    await click(tab('Ajustes'));
    await click(q('logout-button'));
    await click(q('logout-confirm'));
    await flush(80);
    expect(out).not.toHaveBeenCalled();
    expect(localStorage.getItem('cp.company.v1')).not.toBeNull();
    expect(q('logout-force')).not.toBeNull();
  });
});

describe('PRO paywall opens when a locked function is used', () => {
  const createViaNav = async (name) => {
    await createProjectViaDraft(name);
    await flush(60);
    await backToDashboard();
  };

  it(`the free plan allows ${FREE_PROJECT_LIMIT} projects; the next "Nuevo" opens the PRO screen instead of the form`, async () => {
    seed();
    await mountApp();
    for (let i = 1; i <= FREE_PROJECT_LIMIT; i += 1) {
      await createViaNav(`Obra ${i}`);
      expect(q('pro-paywall'), `project ${i}`).toBeNull();
      expect(host.querySelectorAll('[data-testid="project-card"]')).toHaveLength(i);
    }
    await click(q('fab-new'));
    expect(q('pro-paywall')).not.toBeNull();
    expect(q('project-save')).toBeNull(); // no new-project form
    expect(q('pro-reason').textContent).toContain(`${FREE_PROJECT_LIMIT} obra`); // 19B Option B: the free plan is ONE job
    expect(q('pro-paywall').querySelector('[data-active="true"]').textContent).toContain('Obras ilimitadas');
    expect(host.querySelectorAll('[data-testid="project-card"]')).toHaveLength(FREE_PROJECT_LIMIT);

    await click(q('pro-back')); // free navigation back
    expect(q('pro-paywall')).toBeNull();
    expect(host.querySelectorAll('[data-testid="project-card"]')).toHaveLength(FREE_PROJECT_LIMIT);
  });

  it('Google Drive backup is a FREE switch in Ajustes: it never opens the PRO screen', async () => {
    seed();
    await mountApp();
    await click(tab('Ajustes'));
    const sw = q('settings-drive');
    expect(sw.getAttribute('role')).toBe('switch');
    expect(sw.textContent).toContain('Sincronizar con Google Drive');
    expect(sw.textContent).not.toContain('PRO');
    expect(sw.getAttribute('aria-checked')).toBe('true');
    await click(sw);
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(q('pro-paywall')).toBeNull();
    expect(JSON.parse(localStorage.getItem('cp.profile.v1')).drive).toBe(false); // the preference is saved
    expect(q('settings-drive-pro')).toBeNull();
  });

  it('"Descubre PRO" still opens it without a reason; the helmet icon and clean design are kept', async () => {
    seed();
    await mountApp();
    await click(q('pro-scan'));
    expect(q('pro-paywall')).not.toBeNull();
    expect(q('pro-reason')).toBeNull();
    expect(q('pro-paywall').querySelector('[data-active]')).toBeNull();
    expect(q('pro-paywall').querySelector('svg[data-testid="helmet-icon"]')).not.toBeNull();
    expect(q('pro-subscribe').disabled).toBe(true);
    const text = read('components/ProPaywall.jsx');
    expect(text).toContain('bg-black');
    expect(text).not.toMatch(/bg-(neutral|gray|zinc|slate|stone)-\d/);
  });

  it('gate helpers: nobody is PRO yet, existing projects are never removed, limit is exact', () => {
    expect(isPro()).toBe(false);
    expect(projectLimitReached(FREE_PROJECT_LIMIT - 1)).toBe(false);
    expect(projectLimitReached(FREE_PROJECT_LIMIT)).toBe(true);
    expect(projectLimitReached(FREE_PROJECT_LIMIT + 5)).toBe(true);
    expect(projectLimitReached(99, true)).toBe(false);
  });
});

describe('BYOK: the app ships no Gemini key; each user brings their own', () => {
  it('no source file reads GEMINI_API_KEY, hard-codes a key or uses a key header; Google\'s endpoint lives only in geminiRequests.js; the only env var used by the client is VITE_GOOGLE_CLIENT_ID', () => {
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const files = walk(path.join(process.cwd(), 'src')).filter((f) => /\.(js|jsx)$/.test(f));
    for (const f of files) {
      const code = fs.readFileSync(f, 'utf8');
      expect(code, f).not.toMatch(/GEMINI_API_KEY|GEMINI_MODEL|AIza[0-9A-Za-z_-]{20,}/); // no env name, no literal key
      // the key header lives ONLY in the one module that calls Google (the key is never put in a URL)
      if (!f.endsWith(path.join('lib', 'gemini.js'))) expect(code, f).not.toMatch(/x-goog-api-key/);
      else expect(code, f).not.toMatch(/[?&]key=/);
      if (!f.endsWith(path.join('lib', 'geminiRequests.js'))) expect(code, f).not.toMatch(/generativelanguage/i);
    }
    const envUses = files.flatMap((f) => [...fs.readFileSync(f, 'utf8').matchAll(/import\.meta\.env\??\.(\w+)/g)].map((m) => m[1]));
    expect(new Set(envUses.filter((n) => n.startsWith('VITE_')))).toEqual(new Set(['VITE_GOOGLE_CLIENT_ID']));
  });

  it('new strings exist in six languages with matching placeholders', () => {
    const keys = ['login.google.loading', 'login.google.offline', 'login.google.note', 'settings.account.google', 'settings.account.link', 'pro.locked.projects'];
    for (const l of LANGS) expect(DICT[l]['pro.locked.drive'], l).toBeUndefined();
    for (const l of LANGS) expect(DICT[l]['pro.locked.ai'], l).toBeUndefined(); // 19B: the receipt scanner has no PRO lock
    for (const l of LANGS) for (const k of keys) expect(DICT[l][k], `${l}:${k}`).toBeTruthy();
    for (const l of LANGS) expect(DICT[l]['pro.locked.projects'], l).toContain('{n}');
  });
});
