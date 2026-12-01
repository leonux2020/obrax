// Project persistence: IndexedDB store `projects` (one record per client job, company snapshot and
// draft included), memory fallback when IndexedDB is unavailable.

import { STORE_PROJECTS, createRunner, hasIndexedDb } from './db.js';
import { normalizeProject, normalizeProjects } from './projects.js';

export function memoryProjectBackend() {
  const map = new Map();
  return {
    kind: 'memory',
    async getAll() {
      return [...map.values()];
    },
    async put(p) {
      map.set(p.id, p);
    },
    async remove(id) {
      map.delete(id);
    },
  };
}

export function idbProjectBackend(factory) {
  const run = createRunner(factory);
  return {
    kind: 'indexeddb',
    getAll: () => run(STORE_PROJECTS, 'readonly', (s) => s.getAll()),
    put: (p) => run(STORE_PROJECTS, 'readwrite', (s) => s.put(p)),
    remove: (id) => run(STORE_PROJECTS, 'readwrite', (s) => s.delete(id)),
  };
}

/** A full disk / quota error (DOMException QuotaExceededError, code 22, or Firefox's own name). */
export const isQuotaError = (err) => Boolean(err) && typeof err === 'object' && (/quota/i.test(String(err.name)) || err.code === 22 || err.code === 1014);

/**
 * `primary` is the real backend (IndexedDB); without one the store lives on memory because the device has none (the environment, NOT a failure).
 * When the primary FAILS (quota or anything else) the store falls to memory and says so: `getStatus()` -> { kind, degraded, reason: 'quota' | 'error' | 'local' | '' },
 * `subscribe(listener)` (returns the unsubscribe) and `onStorageDegraded(status)` are told once, at the moment it happens. `reportDegraded(cause)` is how the app reports
 * a write that did not stick elsewhere (localStorage: reason 'local'); the first reason stays. A degraded session stays degraded: only a restart clears it.
 */
export function createProjectStore(primary = null, { onStorageDegraded = null } = {}) {
  const fallback = memoryProjectBackend();
  let backend = primary || fallback;
  let status = { kind: backend.kind, degraded: false, reason: '' };
  const listeners = new Set();
  const degrade = (cause) => {
    if (status.degraded) return;
    const reason = typeof cause === 'string' && cause ? cause : isQuotaError(cause) ? 'quota' : 'error';
    status = { kind: backend.kind, degraded: true, reason };
    for (const fn of [...listeners, onStorageDegraded]) {
      try {
        if (typeof fn === 'function') fn({ ...status });
      } catch {
        /* a listener that fails never breaks the store */
      }
    }
  };
  const guard = async (op, ...args) => {
    try {
      return await backend[op](...args);
    } catch (err) {
      if (backend === fallback) throw new Error('project store unavailable');
      backend = fallback;
      degrade(err); // the data now lives on memory only: never silent
      return fallback[op](...args);
    }
  };
  return {
    get kind() {
      return backend.kind;
    },
    getStatus: () => ({ ...status }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reportDegraded: degrade,
    /** All stored projects, validated, newest first (display order is decided by the dashboard). */
    async load() {
      const list = normalizeProjects(await guard('getAll'));
      return list.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async save(project) {
      const clean = normalizeProject(project);
      if (!clean) throw new Error('invalid project');
      await guard('put', clean);
      return clean;
    },
    remove: (id) => guard('remove', id),
  };
}

export const projectStore = createProjectStore(hasIndexedDb() ? idbProjectBackend(indexedDB) : null);
