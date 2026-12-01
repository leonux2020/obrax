// Projects (one per client job): model, normalisation, company snapshot and the time traffic light.
// Everything here is pure so the rules are unit-testable in Node.

import { normalizeTomb } from './tombstones.js';
import { normalizeTotals } from './capsule.js';
import { getRegion } from './regions.js';
import { normalizeDraft, normalizeCompany, newDraft, isCompanyEmpty } from './draft.js';
import { sanitizeText } from './sanitize.js';
import { normalizeLogo } from './logo.js';
import { normalizeAdvances, normalizeCrew, normalizeDiscounts, normalizeExpenses, normalizeLocation, normalizeLogbook, normalizePayments, normalizePhases } from './ledger.js';
import { syncDates } from './phases.js';

export const MAX_PROJECTS = 200;
const ID_RE = /^[a-z0-9]{6,24}$/;
const DAY_MS = 86_400_000;

/** Traffic-light rules (agreed): orange when <= 3 days or <= 20 % of the schedule remain. */
export const LIGHT_RULES = Object.freeze({ orangeDays: 3, orangeFraction: 0.2 });

export const newProjectId = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-6);

// ---- dates (YYYY-MM-DD, local calendar days) --------------------------------------------------------
/** Parse a strict ISO date to a local-midnight Date, or null (rejects 2026-02-30, junk, etc.). */
export function parseDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  return date;
}

export function toDayString(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Whole calendar days from a to b (DST-safe). */
export const dayDiff = (a, b) => Math.round((b.getTime() - a.getTime()) / DAY_MS);

const startOfDay = (ms) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
};

/**
 * Traffic light from "Fecha de Inicio" and "Fecha de Término Estimada".
 *  green  = on time           orange = <= 3 days or <= 20 % of the schedule left (incl. due today)
 *  red    = past the end date none   = no (valid) end date, or end before start
 * Returns { level, daysLeft, fractionLeft } where daysLeft < 0 means days overdue.
 */
export function trafficLight(startDate, endDate, now = Date.now(), rules = LIGHT_RULES) {
  const end = parseDay(endDate);
  const start = parseDay(startDate);
  if (!end || (start && start > end)) return { level: 'none', daysLeft: null, fractionLeft: null };

  const today = startOfDay(now);
  const daysLeft = dayDiff(today, end);
  const total = start ? Math.max(1, dayDiff(start, end)) : null;
  const fractionLeft = total ? Math.min(1, Math.max(0, daysLeft / total)) : null;

  let level = 'green';
  if (daysLeft < 0) level = 'red';
  else if (daysLeft <= rules.orangeDays || (fractionLeft !== null && fractionLeft <= rules.orangeFraction)) level = 'orange';
  return { level, daysLeft, fractionLeft };
}

/**
 * The four states shown on the dashboard (an undated, already started job counts as on time). `future` (blue) = the job has not started yet; the other levels are the
 * time traffic light. `daysLate` is the critical figure printed on a red card.
 */
export function projectLevel(project, now = Date.now()) {
  const light = trafficLight(project.startDate, project.endDate, now);
  const start = parseDay(project.startDate);
  const today = startOfDay(now);
  if (start && start > today) return { level: 'future', daysLate: 0, daysUntilStart: dayDiff(today, start), light };
  // A job that has begun but has no end date can never be late: it is "on time" (green), not an inert grey.
  const level = light.level === 'none' ? 'green' : light.level;
  return { level, daysLate: level === 'red' ? Math.abs(light.daysLeft) : 0, daysUntilStart: 0, light };
}

/** A finished job (marked in the edit sheet) lives in the dashboard's "Historial" tab. */
export const isClosed = (project) => Number(project?.closedAt) > 0;

const SEVERITY = { red: 0, orange: 1, green: 2, none: 3 };

/** Dashboard order: most urgent first (red, orange, green, undated), then earliest deadline, then newest. */
export function sortProjects(list, now = Date.now()) {
  return [...list]
    .map((p) => ({ p, light: trafficLight(p.startDate, p.endDate, now) }))
    .sort((a, b) => {
      const s = SEVERITY[a.light.level] - SEVERITY[b.light.level];
      if (s) return s;
      const da = a.light.daysLeft ?? Infinity;
      const db = b.light.daysLeft ?? Infinity;
      if (da !== db) return da - db;
      return b.p.updatedAt - a.p.updatedAt;
    })
    .map((x) => x.p);
}

// ---- company snapshot ----------------------------------------------------------------------------------
/**
 * Immutable copy of the company profile embedded in a project (name, tax id, contact data and logo).
 * Changing the global profile later never alters a project that already carries its own copy.
 */
export function snapshotCompany(company, logo = '') {
  const c = normalizeCompany(company);
  return { ...c, logo: normalizeLogo(logo ?? company?.logo) || '' };
}

export const isSnapshotEmpty = (c) => !c || (isCompanyEmpty({ ...c, logo: '' }) && !c.logo);

/**
 * The company printed on a project's documents (preview + PDF): the project's own snapshot of the profile, except
 * the contractor's SIGNATURE, which always follows the profile (drawn once at onboarding / settings). Otherwise a
 * project created before the signature was drawn, or before it was redrawn, would keep printing an empty / old one.
 */
export function documentCompany(snapshot, profile) {
  const own = snapshot || {};
  const sig = profile?.signature || own.signature || null;
  return sig === own.signature ? own : { ...own, signature: sig };
}

/**
 * A project created BEFORE the profile existed has an empty snapshot; it adopts the profile the first
 * time one is saved. A populated snapshot is never overwritten (that is what keeps issued quotes intact).
 */
export function adoptCompany(project, company, logo = '') {
  if (!isSnapshotEmpty(project.company)) return project;
  const snap = snapshotCompany(company, logo);
  return isSnapshotEmpty(snap) ? project : { ...project, company: snap };
}

// ---- project model --------------------------------------------------------------------------------------
/** "Ciudad o Región de la Obra": free text (max 80), geographic context of the job for the Radar de Mercado. Never money. */
export const cleanCityOrRegion = (v) => sanitizeText(v, 80).trim();

/**
 * "Modelo de Presupuesto": how the job is sold. `turnkey` = Llave en mano, one global value (fixed price per m²); `detailed` = Bottom-Up, partida by partida.
 * "Tipo de Obra": the real-world category of the job. Both are OPTIONAL labels of the project (older records and jobs created without choosing have neither,
 * and behave exactly as before); anything unknown is dropped on read, never guessed.
 */
export const BUDGET_MODELS = Object.freeze(['turnkey', 'detailed']);
export const WORK_TYPES = Object.freeze(['new', 'remodel', 'earthworks', 'structure', 'installations', 'finishes', 'maintenance']);
export const cleanBudgetModel = (v) => (BUDGET_MODELS.includes(v) ? v : '');
export const cleanWorkType = (v) => (WORK_TYPES.includes(v) ? v : '');
/** A turnkey job is ONE global line (the engine's single-partida mode); a detailed one adds partida by partida (full project). No model: whatever the caller asked for. */
export const modeForBudget = (model, fallback = 'quick') => (model === 'turnkey' ? 'quick' : model === 'detailed' ? 'project' : fallback);

export function newProject({ regionCode, mode = 'quick', budgetModel = '', workType = '', company = null, logo = '', name = '', client = '', startDate = '', endDate = '', location = null, cityOrRegion = '', parentId = '', now = Date.now() }) {
  const draft = newDraft(regionCode, modeForBudget(cleanBudgetModel(budgetModel), mode));
  draft.project = { name: sanitizeText(name, 60).trim(), client: sanitizeText(client, 60).trim() };
  const start = parseDay(startDate) ? startDate : '';
  const end = parseDay(endDate) && !(start && parseDay(start) > parseDay(endDate)) ? endDate : '';
  return {
    id: newProjectId(),
    createdAt: now,
    updatedAt: now,
    startDate: start,
    endDate: end,
    company: snapshotCompany(company, logo),
    location: normalizeLocation(location),
    cityOrRegion: cleanCityOrRegion(cityOrRegion),
    closedAt: 0,
    ...(cleanBudgetModel(budgetModel) ? { budgetModel: cleanBudgetModel(budgetModel) } : {}),
    ...(cleanWorkType(workType) ? { workType: cleanWorkType(workType) } : {}),
    ...(parentId && ID_RE.test(parentId) ? { parentId } : {}),
    payments: [],
    crew: [],
    phases: [], // the Cronograma: once a phase has dates, startDate / endDate above follow them (lib/phases.js)
    advances: [],
    discounts: [], // retentions on a worker's account: they lower what is owed, never the cash
    expenses: [],
    logbook: [],
    draft,
  };
}

/** The id of the ORIGINAL job of a chain of extensions (a project that extends nothing is its own root). */
export const rootId = (project) => project.parentId || project.id;

/**
 * "Crear extensión": a NEW phase of a finished job. It copies ONLY the client, the place and the market (country) of
 * `parent`; it has no partidas and no money, and `parentId` links it to the ORIGINAL job (never to another extension), so the
 * past quote is untouched and a client's jobs can be added up later. Named "{original} - {label} {n}" (n = the next free
 * number among the extensions of that original). `company` / `logo` are the CURRENT profile, as for any new project.
 */
export function newExtension(parent, projects = [], { label = 'Extensión', company = null, logo = '', now = Date.now() } = {}) {
  const root = rootId(parent);
  const n = projects.filter((p) => p.parentId === root).length + 1;
  const own = projectTitle(parent) || '';
  const base = (parent.parentId ? own.replace(/\s-\s\S+\s\d+$/, '') : own).trim(); // an extension of an extension keeps the ORIGINAL name
  const suffix = ` - ${label} ${n}`;
  const name = `${base.slice(0, Math.max(0, 60 - suffix.length)).trimEnd()}${suffix}`.trimStart();
  return newProject({
    regionCode: parent.draft.regionCode,
    mode: 'project',
    company,
    logo,
    name,
    client: projectClient(parent),
    startDate: toDayString(new Date(now)),
    location: parent.location,
    cityOrRegion: parent.cityOrRegion,
    parentId: root,
    now,
  });
}

/** Validate an untrusted stored project. Returns a clean project or null. */
export function normalizeProject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.id !== 'string' || !ID_RE.test(obj.id)) return null;
  const regionCode = obj.draft?.regionCode;
  if (!getRegion(regionCode)) return null;
  const start = parseDay(obj.startDate) ? obj.startDate : '';
  const endOk = parseDay(obj.endDate) && !(start && parseDay(start) > parseDay(obj.endDate));
  const created = Number(obj.createdAt);
  const updated = Number(obj.updatedAt);
  const phases = normalizePhases(obj.phases);
  return syncDates({
    id: obj.id,
    createdAt: Number.isFinite(created) ? created : 0,
    updatedAt: Number.isFinite(updated) ? updated : Number.isFinite(created) ? created : 0,
    startDate: start,
    endDate: endOk ? obj.endDate : '',
    company: snapshotCompany(obj.company, obj.company?.logo),
    location: normalizeLocation(obj.location),
    cityOrRegion: cleanCityOrRegion(obj.cityOrRegion), // older records have none: ''
    closedAt: Number.isFinite(Number(obj.closedAt)) && Number(obj.closedAt) > 0 ? Number(obj.closedAt) : 0,
    ...(cleanBudgetModel(obj.budgetModel) ? { budgetModel: cleanBudgetModel(obj.budgetModel) } : {}), // older records have neither: they stay as they were
    ...(cleanWorkType(obj.workType) ? { workType: cleanWorkType(obj.workType) } : {}),
    ...(typeof obj.parentId === 'string' && ID_RE.test(obj.parentId) ? { parentId: obj.parentId } : {}), // the job this one extends (older records have none)
    payments: normalizePayments(obj.payments),
    crew: normalizeCrew(obj.crew), // the people on site (older records have none)
    phases, // the Cronograma (older records have none)
    advances: normalizeAdvances(obj.advances),
    discounts: normalizeDiscounts(obj.discounts),
    expenses: normalizeExpenses(obj.expenses).map((e) => ({ ...e, projectId: obj.id })), // an expense always knows its project (old records get it here)
    logbook: normalizeLogbook(obj.logbook),
    ...(Object.keys(normalizeTomb(obj.tomb, 200)).length ? { tomb: normalizeTomb(obj.tomb, 200) } : {}), // ids of records deleted here (so a merge with another device does not bring them back)
    ...(Object.keys(normalizeTomb(obj.photoTomb, 12)).length ? { photoTomb: normalizeTomb(obj.photoTomb, 12) } : {}), // slots of the camera photos deleted here ({ slot: deletedAt })
    draft: normalizeDraft(obj.draft, regionCode),
    ...(normalizeTotals(obj.totals) ? { totals: normalizeTotals(obj.totals) } : {}), // derived cache (total / paid / pending): recalculated by recalculateProjectTotals after every merge
  });
}

export function normalizeProjects(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list.slice(0, MAX_PROJECTS)) {
    const p = normalizeProject(item);
    if (p && !seen.has(p.id)) {
      seen.add(p.id);
      out.push(p);
    }
  }
  return out;
}

/** Display helpers for cards. */
export const projectTitle = (p) => p.draft.project.name;
export const projectClient = (p) => p.draft.project.client;

/**
 * The ONE visible place of a job: the name of its saved point (`location.label`), else the city / region typed by hand (`cityOrRegion`), else ''.
 * Raw coordinates are data, never a label. Pure; header, cards, reports and the post-mortem all read it, so a job typed by hand never loses its town.
 */
export function projectPlaceLabel(project) {
  const label = project?.location?.label;
  if (typeof label === 'string' && label.trim()) return label.trim();
  const city = project?.cityOrRegion;
  return typeof city === 'string' ? city.trim() : '';
}
