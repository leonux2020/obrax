// "Llama a…": the contacts of the Copilot, found on the device. 0 % UI, 0 % network, 0 % AI: pure functions over the data the app already keeps.
//
// WHERE THE PEOPLE AND THEIR PHONES REALLY ARE (no field is invented here):
//   - the company directory (workers.js, `cp.workers.v1`): { id, name, apodo, specialties[], phone, ... }. It is the ONLY place with phones.
//   - `project.crew[]`: { id, name, specialty, ref? } the people on a job; `ref` is the id of the directory worker (the crew entry itself has no phone).
//   - the client of a job is a name (`draft.project.client`) with an OPTIONAL phone (`draft.project.clientPhone`, '' in most jobs): without it a client is a contact "without phone" (never a made-up number).
// Nothing in here imports copilot.js (single direction copilot.js -> copilotContacts.js).

import { isClosed } from './projects.js';

const arr = (v) => (Array.isArray(v) ? v : []);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const tidy = (v, max = 80) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** Text without accents / case / punctuation, single spaces ('' for anything that is not a string). The one normalizer of the Copilot (copilot.js uses it too). */
export const fold = (v) =>
  typeof v === 'string'
    ? v
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[¿?¡!.,;:()"]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : '';

// ---- the phone -------------------------------------------------------------------------------------------------------------------------------------
const PHONE_SHAPE = /^\+?[0-9 ().-]+$/; // what a person types: digits, one leading +, spaces, dashes, dots, parentheses. Nothing else is a phone.
const MIN_DIGITS = 6;
const MAX_DIGITS = 15; // E.164

/** '+56912345678' / '0223456789' (a leading + and the digits only), or '' when the text is not a usable phone (not a string, odd characters, fewer than 6 digits). */
export function normalizePhone(phone) {
  if (typeof phone !== 'string') return '';
  const s = phone.trim();
  if (!s || s.length > 40 || !PHONE_SHAPE.test(s)) return '';
  const digits = s.replace(/[^0-9]/g, '');
  if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) return '';
  return `${s.startsWith('+') ? '+' : ''}${digits}`;
}

/** `tel:+56912345678` / `tel:0223456789`, or null. Never `javascript:`, never a character outside [0-9+]. */
export function sanitizeTelHref(phone) {
  const n = normalizePhone(phone);
  return n ? `tel:${n}` : null;
}

// ---- the roles people are asked for ---------------------------------------------------------------------------------------------------------------
// folded words (es / it / en) of each role: the ids are the ones of WORKER_SPECIALTIES, plus 'client'
const ROLE_WORDS = {
  client: ['cliente', 'dueno', 'propietario', 'client', 'customer', 'owner', 'cliente', 'proprietario', 'committente'],
  foreman: ['capataz', 'jefe', 'capocantiere', 'foreman', 'supervisor', 'encargado'],
  laborer: ['peon', 'ayudante', 'manovale', 'laborer', 'helper'],
  mason: ['albanil', 'maestro', 'muratore', 'mason', 'bricklayer'],
  carpenter: ['carpintero', 'falegname', 'carpenter'],
  painter: ['pintor', 'pittore', 'painter'],
  tiler: ['ceramista', 'azulejero', 'piastrellista', 'tiler'],
  drywaller: ['yesero', 'tablaroquero', 'cartongessista', 'drywaller'],
  electrician: ['electrico', 'electricista', 'elettricista', 'electrician'],
  plumber: ['gasfiter', 'gasfitero', 'plomero', 'fontanero', 'idraulico', 'plumber'],
  smith: ['herrero', 'fabbro', 'smith', 'blacksmith'],
  welder: ['soldador', 'saldatore', 'welder'],
  glazier: ['vidriero', 'serramentista', 'glazier'],
  gardener: ['jardinero', 'giardiniere', 'gardener'],
  operator: ['operador', 'operatore', 'macchinista', 'operator'],
  finishing: ['terminaciones', 'finiture', 'finishing'],
};
const ROLE_OF_WORD = new Map(Object.entries(ROLE_WORDS).flatMap(([role, words]) => words.map((w) => [w, role])));
const roleOfToken = (tok) => ROLE_OF_WORD.get(tok) ?? ROLE_OF_WORD.get(tok.replace(/(es|s)$/, '')) ?? null; // "electricistas", "clientes"
const KNOWN_ROLES = new Set([...Object.keys(ROLE_WORDS), 'multi', 'other']);

// words that carry no name (es / it / en)
const STOP = new Set(['a', 'al', 'a la', 'la', 'el', 'lo', 'los', 'las', 'de', 'del', 'en', 'con', 'mi', 'mis', 'su', 'the', 'my', 'to', 'at', 'of', 'in', 'for', 'il', 'i', 'le', 'gli', 'un', 'una', 'uno', 'di', 'dei', 'della', 'del', 'da', 'obra', 'proyecto', 'cantiere', 'job', 'site', 'project', 'por', 'favor', 'please', 'favore', 'que', 'se', 'me', 'te', 'y', 'e', 'and']);

const mainRole = (roles) => roles.find((r) => r !== 'multi' && r !== 'other') ?? roles[0] ?? 'other';
const uniq = (list) => [...new Set(list)];

// ---- 1. the contacts ------------------------------------------------------------------------------------------------------------------------------
/**
 * Every person that can be called, with a phone or not: the workers of the directory (`opts.workers`, the list of workers.js), the people of the crews of the jobs (linked to the
 * directory by `ref`, or by name) and the clients of the jobs (a name and, when the job has one, `clientPhone`). The same person in several jobs is ONE contact.
 * @returns {Array<{ id, kind: 'worker' | 'client', name, apodo, roles, role, phone (to show), href ('tel:...' | null), projectId, projectName, projects: [{ id, name, closed }] }>}
 */
export function collectDirectoryContacts(projects, opts) {
  try {
    const o = isObject(opts) ? opts : {};
    const active = typeof o.activeProjectId === 'string' ? o.activeProjectId : '';
    const byKey = new Map();
    const byName = new Map(); // folded name or nickname -> key (directory first)
    const add = (c) => {
      byKey.set(c.key, c);
      for (const n of [c.name, c.apodo]) if (fold(n) && !byName.has(fold(n))) byName.set(fold(n), c.key);
      return c;
    };

    // the directory
    for (const w of arr(o.workers).filter(isObject)) {
      const name = tidy(w.name);
      if (!name) continue;
      const id = typeof w.id === 'string' ? w.id : '';
      const key = `worker:${id || fold(name)}`;
      if (byKey.has(key)) continue;
      add({ key, kind: 'worker', name, apodo: tidy(w.apodo, 40), roles: uniq(arr(w.specialties).filter((s) => KNOWN_ROLES.has(s))), phone: normalizePhone(w.phone) ? tidy(w.phone, 32) : '', projects: [] });
    }

    // the jobs: crew (linked to the directory) and clients
    const seenProjects = new Set();
    for (const p of arr(projects).filter(isObject)) {
      const pid = typeof p.id === 'string' ? p.id : '';
      if (!pid || seenProjects.has(pid)) continue;
      seenProjects.add(pid);
      let closed = false;
      try {
        closed = isClosed(p) === true;
      } catch {
        closed = false;
      }
      const info = { id: pid, name: tidy(p.draft?.project?.name), closed };
      const link = (c) => {
        if (!c.projects.some((x) => x.id === pid)) c.projects.push(info);
      };
      for (const m of arr(p.crew).filter(isObject)) {
        const name = tidy(m.name);
        if (!name) continue;
        const ref = typeof m.ref === 'string' ? m.ref : '';
        const key = (ref && byKey.has(`worker:${ref}`) ? `worker:${ref}` : null) ?? byName.get(fold(name)) ?? `crew:${fold(name)}`;
        const c = byKey.get(key) ?? add({ key, kind: 'worker', name, apodo: '', roles: [], phone: '', projects: [] });
        if (typeof m.specialty === 'string' && KNOWN_ROLES.has(m.specialty) && !c.roles.includes(m.specialty)) c.roles.push(m.specialty);
        link(c);
      }
      const client = tidy(p.draft?.project?.client);
      if (client) {
        const key = `client:${fold(client)}`;
        const clientPhone = sanitizeTelHref(p.draft?.project?.clientPhone) ? tidy(p.draft.project.clientPhone, 32) : ''; // only a usable phone; the href is re-built below
        const c = byKey.get(key) ?? add({ key, kind: 'client', name: client, apodo: '', roles: ['client'], phone: '', projects: [] });
        if (!c.phone && clientPhone) c.phone = clientPhone; // the same client in several jobs: the first usable phone
        link(c);
      }
    }

    // the same person with two files (same name and same phone) is one contact
    const seenPhone = new Set();
    const out = [];
    for (const c of byKey.values()) {
      const href = sanitizeTelHref(c.phone);
      const pk = href ? `${fold(c.name)}|${href}` : '';
      if (pk && seenPhone.has(pk)) continue;
      if (pk) seenPhone.add(pk);
      const home = c.projects.find((x) => x.id === active) ?? c.projects.find((x) => !x.closed) ?? c.projects[0] ?? null;
      out.push({
        id: c.key,
        kind: c.kind,
        name: c.name,
        apodo: c.apodo,
        roles: c.roles,
        role: mainRole(c.roles),
        phone: href ? c.phone : '',
        href,
        projectId: home?.id ?? '',
        projectName: home?.name ?? '',
        projects: c.projects,
      });
    }
    return out.sort((a, b) => Number(b.projects.some((x) => x.id === active)) - Number(a.projects.some((x) => x.id === active)) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || (a.id < b.id ? -1 : 1));
  } catch {
    return []; // silent healing: no contacts is a clear answer, not a crash
  }
}

// ---- 2. which one? --------------------------------------------------------------------------------------------------------------------------------
const MAX_CANDIDATES = 3;
const tokenHits = (tok, words) => words.some((w) => w === tok || (tok.length >= 3 && w.startsWith(tok)));

/**
 * The contact a spoken / typed request points at ("Mario", "el flaco", "el eléctrico", "el cliente de Casa Silva", "Juan"). Without accents or case; by name, nickname, role (trade) or job.
 * The active job wins a tie when only a role was said; people with a phone come first (one -> ok, several -> ambiguous, none -> no_phone).
 * @returns {{ status: 'ok', contact } | { status: 'ambiguous', candidates (max 3) } | { status: 'no_phone', contact } | { status: 'not_found' }}
 */
export function findContactForCall(query, contacts, opts) {
  const NOT = { status: 'not_found' };
  try {
    const list = arr(contacts).filter(isObject);
    const q = fold(typeof query === 'string' ? query : '');
    if (!q || !list.length) return NOT;
    const active = isObject(opts) && typeof opts.activeProjectId === 'string' ? opts.activeProjectId : '';

    // the job named in the question (the longest name wins) is taken out of it
    const known = new Map();
    for (const c of list) for (const p of arr(c.projects)) if (p?.id && fold(p.name).length >= 3) known.set(p.id, fold(p.name));
    let rest = ` ${q} `;
    const named = [...known].filter(([, n]) => rest.includes(` ${n} `)).sort((a, b) => b[1].length - a[1].length);
    const named0 = named.length ? named[0][1] : null;
    const namedIds = new Set(named.filter(([, n]) => n === named0).map(([id]) => id));
    if (named0) rest = rest.replace(` ${named0} `, ' ');

    const roles = new Set();
    const nameTokens = [];
    for (const tok of rest.split(' ').filter(Boolean)) {
      const role = roleOfToken(tok);
      if (role) roles.add(role);
      else if (!STOP.has(tok)) nameTokens.push(tok);
    }
    if (!roles.size && !nameTokens.length) return NOT; // only a job (or only filler words): nobody is asked for

    const wordsOf = (c) => fold(`${c.name} ${c.apodo}`).split(' ').filter(Boolean);
    let hits = list;
    if (nameTokens.length) hits = hits.filter((c) => nameTokens.every((t) => tokenHits(t, wordsOf(c))));
    if (roles.size) {
      const byRole = hits.filter((c) => arr(c.roles).some((r) => roles.has(r)));
      if (byRole.length || !nameTokens.length) hits = byRole; // a name without that role still finds the person ("el electricista Mario" when Mario has no trade set)
    }
    if (!hits.length) return NOT;

    // ties: the job said in the question, then the active job, then the jobs still open (only when no name was said: two Juans are two Juans)
    const narrow = (pred) => {
      const some = hits.filter(pred);
      if (some.length) hits = some;
    };
    if (namedIds.size) narrow((c) => arr(c.projects).some((p) => namedIds.has(p.id)));
    if (!nameTokens.length) {
      if (active) narrow((c) => arr(c.projects).some((p) => p.id === active));
      narrow((c) => c.projects.length === 0 || c.projects.some((p) => !p.closed));
    }

    const phoned = hits.filter((c) => typeof c.href === 'string' && sanitizeTelHref(c.href.replace(/^tel:/, '')));
    if (phoned.length === 1) return { status: 'ok', contact: phoned[0] };
    if (phoned.length > 1) return { status: 'ambiguous', candidates: phoned.slice(0, MAX_CANDIDATES) };
    return { status: 'no_phone', contact: hits[0] };
  } catch {
    return NOT;
  }
}
