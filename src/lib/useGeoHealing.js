// SILENT HEALING of missing coordinates. A job (or a worker) typed by hand in an old record has a city NAME but no point, so its distance cannot
// be measured. While the omnibox is searching, the missing points are asked to the forward geocoder (Nominatim, see forwardGeocode.js) in the
// background, one at a time and gently, and the answers are merged into the objects the ranking reads (nothing is shown, nothing blocks). The point of a
// WORKER stays in memory; the point of the JOB is also handed ONCE to `onHealLocation(projectId, location)` (the app saves it, so the job is never geocoded
// again: network and battery). Offline / any failure = no point: the worker stays listed as "distance unknown" (crewMatch.js), never hidden.

import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { hasPoint, omniMatch } from './crewMatch.js';
import { haversineKm } from './geoDistance.js';
import { normalizeLocation } from './ledger.js';

/** Where the app saves a healed point of a job: `(projectId, { lat, lng, label }) => void`. A screen that does not pass `onHealLocation` gets it from here (null = memory only). */
export const HealLocationContext = createContext(null);

const sameCity = (a, b) => String(a ?? '').trim().toLowerCase().replace(/\s+/g, ' ') === String(b ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * The job with the healed point saved, or the SAME object when it must not be touched: it is gone, it already has a point, its city was edited while the
 * lookup ran (`location.label` carries the city that was looked up) or the point is not valid. Pure.
 */
export function applyHealedLocation(project, location) {
  if (!project || project.location || !String(project.cityOrRegion ?? '').trim()) return project;
  if (!sameCity(project.cityOrRegion, location?.label)) return project;
  const clean = normalizeLocation(location);
  return clean ? { ...project, location: clean } : project;
}

export const HEAL_MAX_WORKERS = 10; // per search: the people the user is looking at, not the whole directory
export const HEAL_PAUSE_MS = 1100; // Nominatim asks for at most 1 request per second

const keyOf = (kind, text) => `${kind}:${String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ')}`;
const cityOf = (w) => String(w?.city ?? w?.ciudad ?? '').trim();
const jobText = (project) => String(project?.cityOrRegion || project?.location?.label || '').trim();

/** The answer that best describes `text`: the nearest one to the job when its point is known (so "Maipú" is the one near the job), else the job's country, else the first. */
export function pickPlace(places, { near = null, countryCode = '' } = {}) {
  const list = (Array.isArray(places) ? places : []).filter((p) => hasPoint(p));
  if (!list.length) return null;
  if (near && hasPoint(near)) {
    return [...list].sort((a, b) => haversineKm({ lat: near.lat, lng: near.lng ?? near.lon }, a) - haversineKm({ lat: near.lat, lng: near.lng ?? near.lon }, b))[0];
  }
  return list.find((p) => countryCode && p.countryCode === countryCode) ?? list[0];
}

/** What is missing: the job's point (first) and the points of the workers the search is showing. [{ key, text, kind }] */
export function healTargets({ project, directory, query }) {
  const out = [];
  const text = jobText(project);
  if (text && !hasPoint(project?.location)) out.push({ key: keyOf('p', text), text, kind: 'project' });
  const seen = new Set();
  for (const w of Array.isArray(directory) ? directory : []) {
    const city = cityOf(w);
    if (!city || hasPoint({ lat: w.lat, lng: w.lon ?? w.lng })) continue;
    if (query && !omniMatch(query, [w.name, w.apodo])) continue; // only the people the typed text is finding (a trade word can only add more, cheaply)
    const key = keyOf('w', city);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, text: city, kind: 'worker' });
    if (seen.size >= HEAL_MAX_WORKERS) break;
  }
  return out;
}

/**
 * `geocode(text, { lang, signal })` -> places [{ lat, lng, countryCode }] (searchPlaces) or null = healing off. Returns the project and the directory
 * with the points found so far merged in (the same objects when nothing was found).
 */
export function useGeoHealing({ enabled, geocode, project, directory, query, lang = '', pauseMs = HEAL_PAUSE_MS, onHealLocation }) {
  const fromContext = useContext(HealLocationContext);
  const healCb = useRef(null);
  healCb.current = onHealLocation ?? fromContext;
  const healed = useRef(new Set()); // jobs already handed to the app: ONE call per job
  const [points, setPoints] = useState({}); // key -> { lat, lng }
  const [tick, setTick] = useState(0);
  const tried = useRef(new Set());
  const running = useRef(false);
  const alive = useRef(true);
  const ctl = useRef(null);
  const targets = useMemo(() => (enabled && geocode ? healTargets({ project, directory, query }) : []), [enabled, geocode, project, directory, query]);
  const latest = useRef({ targets, project, lang, geocode });
  latest.current = { targets, project, lang, geocode };
  const pending = targets.filter((t) => !tried.current.has(t.key)).map((t) => t.key).join('|');

  useEffect(() => {
    alive.current = true;
    ctl.current = typeof AbortController === 'function' ? new AbortController() : null;
    return () => {
      alive.current = false;
      ctl.current?.abort();
    };
  }, []);

  // ONE runner, one request at a time. It re-reads the wanted list before every request (typing more narrows it), so a keystroke never cancels or
  // repeats a request and never starts a second runner.
  useEffect(() => {
    if (!pending || !geocode || running.current) return;
    running.current = true;
    (async () => {
      let jobPoint = hasPoint(project?.location) ? project.location : null;
      try {
        for (;;) {
          const cur = latest.current;
          const target = cur.targets.find((t) => !tried.current.has(t.key));
          if (!target || !alive.current || !cur.geocode) break;
          let places = [];
          try {
            places = (await cur.geocode(target.text, { lang: cur.lang, signal: ctl.current?.signal })) || [];
          } catch {
            places = [];
          }
          if (!alive.current) return;
          tried.current.add(target.key);
          const best = pickPlace(places, { near: target.kind === 'worker' ? jobPoint : null, countryCode: cur.project?.draft?.regionCode || '' });
          if (best) {
            const point = { lat: best.lat, lng: best.lng };
            if (target.kind === 'project') {
              jobPoint = point;
              const job = latest.current.project; // the job AS IT IS NOW (it may have been edited while the lookup ran)
              if (typeof healCb.current === 'function' && job?.id && !hasPoint(job.location) && sameCity(job.cityOrRegion, target.text) && !healed.current.has(job.id)) {
                healed.current.add(job.id);
                try {
                  healCb.current(job.id, { lat: point.lat, lng: point.lng, label: target.text }); // `label` = the city that was looked up: the app saves it only if the city is still that one
                } catch {
                  /* saving is the app's business: healing never breaks the search */
                }
              }
            }
            setPoints((p) => ({ ...p, [target.key]: point }));
          }
          if (pauseMs > 0 && latest.current.targets.some((t) => !tried.current.has(t.key))) await new Promise((r) => setTimeout(r, pauseMs));
          if (!alive.current) return;
        }
      } finally {
        running.current = false;
        if (alive.current && latest.current.targets.some((t) => !tried.current.has(t.key))) setTick((n) => n + 1); // something new arrived while we were finishing
      }
    })();
  }, [pending, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  const healedProject = useMemo(() => {
    const text = jobText(project);
    const pt = text && !hasPoint(project?.location) ? points[keyOf('p', text)] : null;
    return pt ? { ...project, location: { lat: pt.lat, lng: pt.lng, label: project?.location?.label || '' } } : project;
  }, [project, points]);
  const healedDirectory = useMemo(() => {
    if (!Object.keys(points).length) return directory;
    return directory.map((w) => {
      const pt = !hasPoint({ lat: w.lat, lng: w.lon ?? w.lng }) ? points[keyOf('w', cityOf(w))] : null;
      return pt ? { ...w, lat: pt.lat, lon: pt.lng } : w;
    });
  }, [directory, points]);

  return { project: healedProject, directory: healedDirectory };
}
