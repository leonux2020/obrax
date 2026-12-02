// Google authentication.
//  - Production: set VITE_GOOGLE_CLIENT_ID and Google Identity Services (GIS) is used.
//  - Without a client id the app runs a clearly-labelled SIMULATION so it works out of the box.
// IMPORTANT for production: the ID token (credential) must also be verified SERVER-SIDE
// (signature, aud, iss, exp) before you trust it for anything beyond showing the user's name.

import { sanitizeText, sanitizeEmail, sanitizeAvatarUrl } from './sanitize.js';
import { getDriveToken, markDriveNeedsInteraction, needsDriveInteraction, setDriveToken } from './driveToken.js';
import { isStandalone } from '../pwa/installPrompt.js';

const CLIENT_ID_RE = /^[\w-]+\.apps\.googleusercontent\.com$/;

/** The id as typed in the host's env panel: trimmed, without the quotes people paste around it, "undefined"/"null" = nothing. */
export const cleanClientId = (value) => {
  const id = String(value ?? '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
  return /^(undefined|null)$/i.test(id) ? '' : id;
};

/**
 * Is Google configured in THIS build? 'ok' | 'missing' (VITE_GOOGLE_CLIENT_ID is not defined: on Vercel it must exist when the build RUNS,
 * Vite bakes it into the bundle) | 'invalid' (defined, but not shaped like <number>-<hash>.apps.googleusercontent.com).
 */
export function googleConfigStatus(value) {
  const id = cleanClientId(value);
  if (!id) return 'missing';
  return CLIENT_ID_RE.test(id) ? 'ok' : 'invalid';
}

export const GOOGLE_CLIENT_ID = cleanClientId(import.meta.env?.VITE_GOOGLE_CLIENT_ID);
export const GOOGLE_CONFIG_STATUS = googleConfigStatus(import.meta.env?.VITE_GOOGLE_CLIENT_ID);
export const googleConfigured = GOOGLE_CONFIG_STATUS === 'ok';

const GSI_SRC = 'https://accounts.google.com/gsi/client';

export function loadGsi(timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (window.google?.accounts?.id) return resolve(window.google);
    const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    const s = document.createElement('script');
    s.src = GSI_SRC;
    s.async = true;
    s.defer = true;
    s.onload = () => {
      clearTimeout(timer);
      window.google?.accounts?.id ? resolve(window.google) : reject(new Error('gsi'));
    };
    s.onerror = () => {
      clearTimeout(timer);
      reject(new Error('offline'));
    };
    document.head.appendChild(s);
  });
}

export function decodeJwtPayload(token) {
  const part = String(token || '').split('.')[1];
  if (!part) throw new Error('bad token');
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** Client-side sanity checks only (see note above about server verification). */
export function userFromCredential(credential, { clientId = GOOGLE_CLIENT_ID, now = Date.now() } = {}) {
  const p = decodeJwtPayload(credential);
  const issOk = p.iss === 'https://accounts.google.com' || p.iss === 'accounts.google.com';
  if (!issOk || p.aud !== clientId || typeof p.exp !== 'number' || p.exp * 1000 < now) {
    throw new Error('invalid credential');
  }
  return {
    provider: 'google',
    name: sanitizeText(p.name || p.given_name, 60) || 'Google',
    email: sanitizeEmail(p.email),
    picture: sanitizeAvatarUrl(p.picture),
  };
}

export const demoUser = () => ({ provider: 'demo', name: 'Usuario Demo', email: 'demo@cubrax.app', picture: '' });
export const guestUser = () => ({ provider: 'guest', name: 'Invitado', email: '', picture: '' });

/** Local profile: no account, no network. Name is optional and stays on this device. */
export const localUser = (name = '') => ({
  provider: 'local',
  name: sanitizeText(name, 60).trim() || 'Perfil local',
  email: '',
  picture: '',
});

// ---- Google Drive consent (the same native Google OAuth as the sign-in; no password is ever typed here) ----------
// `drive.file` is the ONLY scope CUBRAX asks for (a NON-sensitive one: no Google security assessment). It only gives access to files the app itself
// creates, never to the rest of the user's Drive: folders, PDFs, photos, the backup, and the live rendición Spreadsheets. The Sheets API v4 accepts
// `drive.file` too, but only on Spreadsheets this app created: the app creates its own (spreadsheets.create), moves it into its folder and fills it;
// it never opens a Spreadsheet of the user. The sensitive `spreadsheets` scope (Google asks an app review for it) is NOT requested, nor needed.
// Google takes the scopes of ONE request as a space-separated string (DRIVE_SCOPE); all must be granted (hasGrantedAllScopes).
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DRIVE_SCOPES = Object.freeze([DRIVE_FILE_SCOPE]);
export const DRIVE_SCOPE = DRIVE_SCOPES.join(' ');

const driveError = (code) => Object.assign(new Error(`drive:${code}`), { code });

/**
 * Ask Google (consent pop-up of Google Identity Services) for access to the app's own Drive folder.
 * Resolves { granted: true } only when Google confirms the scope; rejects with an Error whose `code` is
 * 'not_configured' | 'offline' | 'denied' | 'popup' (the pop-up could not open). The access token is kept only while it is valid (driveToken.js): it is what the silent backup uses.
 * `prompt: 'none'` is the SILENT renewal (no screen: it works while Google still remembers the consent, else it rejects 'denied');
 * it gives up after `silentTimeoutMs` ('timeout') so a blocked silent request never leaves the backup waiting.
 * SILENT OR ABORT: with `prompt: 'none'` every way of "Google needs the user" (interaction_required, consent_required, login_required,
 * access_denied, a pop-up that could not open or was closed) rejects 'interaction_required'. It NEVER becomes 'popup' (which the callers answer
 * with a full-page redirect) and nothing visible is ever opened as a fallback. `hint` (the Google
 * account e-mail) lets Google pick the right account without asking.
 */
export async function requestDriveAccess({ clientId = GOOGLE_CLIENT_ID, enabled = googleConfigured, load = loadGsi, prompt = '', hint = '', silentTimeoutMs = 15_000, popups = !isStandalone() } = {}) {
  if (!enabled) throw driveError('not_configured');
  // An INSTALLED app (PWA) blocks OAuth pop-ups: the window opens blank and never answers. There the consent is a full-page redirect from the start:
  // refusing with 'popup' at once sends every caller down that path (connectDrive / ensureDriveToken) instead of leaving the user on a white screen.
  if (prompt !== 'none' && !popups) throw driveError('popup');
  let google;
  try {
    google = await load();
  } catch {
    throw driveError('offline');
  }
  const oauth = google?.accounts?.oauth2;
  if (!oauth?.initTokenClient) throw driveError('offline');
  const silent = prompt === 'none';
  return new Promise((resolve, reject) => {
    const timer = silent && silentTimeoutMs > 0 ? setTimeout(() => reject(driveError('timeout')), silentTimeoutMs) : null;
    const done = (fn) => (v) => {
      clearTimeout(timer);
      fn(v);
    };
    resolve = done(resolve);
    reject = done(reject);
    const client = oauth.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      ...(hint ? { hint } : {}),
      callback: (resp) => {
        const ok = resp?.access_token && !resp.error && (typeof oauth.hasGrantedAllScopes !== 'function' || oauth.hasGrantedAllScopes(resp, ...DRIVE_SCOPES));
        if (ok) {
          setDriveToken(resp.access_token, resp.expires_in); // kept for this session only: it is what the silent backup uses
          resolve({ granted: true });
        } else reject(driveError(silent ? 'interaction_required' : 'denied'));
      },
      // interactive: the pop-up could not open (blocked, in-app browser): the caller (a tap) falls back to a full-page redirect.
      // silent: ANY error means "needs the user": abort, never a window.
      error_callback: (e) => reject(driveError(silent ? 'interaction_required' : e?.type === 'popup_failed_to_open' ? 'popup' : 'denied')),
    });
    client.requestAccessToken({ prompt });
  });
}

/**
 * A valid Drive token for the silent backup / restore. Uses the one already held; otherwise asks Google:
 *   `interactive: false` (boot, background worker, 401 renewal): SILENT OR ABORT. One request with `prompt: 'none'`; when Google answers that it
 *   needs the user (interaction_required, consent_required...) or the request cannot finish, it resolves null, remembers it
 *   (driveToken "needs interaction") and does NOT ask again by itself: no window of accounts.google.com can open from here, ever.
 *   `interactive: true` may open the Google window: ONLY from a tap of the user ("Enviar a Drive", "Reconectar Drive", "Respaldar ahora").
 * Never throws.
 */
export async function ensureDriveToken({ interactive = false, request = requestDriveAccess, hint = '', redirect = defaultRedirect } = {}) {
  const held = getDriveToken();
  if (held) return held;
  if (!interactive && needsDriveInteraction()) return null; // Google already said it needs the user: abort quietly, no request at all
  // ONE request at a time (single flight): a backup round and a 401 renewal asking together share the same answer
  const key = interactive ? 'interactive' : 'silent';
  renewals[key] ??= (async () => {
    try {
      await request({ prompt: interactive ? '' : 'none', ...(hint ? { hint } : {}) });
    } catch (err) {
      // a tap and the pop-up cannot open (installed app / blocked): the same consent through a full-page redirect; the answer is caught on return (oauthCallback)
      if (interactive && err?.code === 'popup') await redirect();
      // not offline / not configured: Google is there and cannot give a token without the user (or never answered): park until a tap
      if (!interactive && ['interaction_required', 'denied', 'timeout', 'popup'].includes(err?.code)) markDriveNeedsInteraction();
      return null;
    } finally {
      renewals[key] = null;
    }
    return getDriveToken();
  })();
  return renewals[key];
}
const renewals = { silent: null, interactive: null };
// oauthCallback imports this file: loaded on demand to avoid a circular import at start-up
const defaultRedirect = () => import('./oauthCallback.js').then((m) => m.startDriveRedirect()).catch(() => null);
