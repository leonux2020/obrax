// @vitest-environment happy-dom
// PostMortem (a finished job) -> Exportar -> "Rendición en Google Sheets": it needs the App's delivery (`onSendSheet`). With it the button works and
// hands the project to it; without it the button is disabled cleanly (never an avoidable error). Everything else of the sheet is intact.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../src/lib/i18n.jsx';
import PostMortem from '../src/components/PostMortem.jsx';
import { newProject } from '../src/lib/projects.js';
import { runExport } from '../src/lib/exportActions.js';
import { PHONE, DESKTOP } from './helpers/viewport.js';

vi.mock('../src/lib/exportActions.js', async (orig) => {
  const real = await orig();
  return { ...real, runExport: vi.fn(async (kind, ctx) => (kind === 'xlsx' ? ((await ctx.sendSheet?.()), 'sent') : 'shared')) };
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
let host;
let root;
const q = (id) => host.querySelector(`[data-testid="${id}"]`);
const click = (el) => act(async () => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

const finished = () => ({ ...newProject({ regionCode: 'CL', name: 'Casa Soto', now: 1000 }), closedAt: Date.UTC(2026, 2, 20), logbook: [{ id: 'l1', at: Date.UTC(2026, 2, 3), text: 'Inicio' }] });
const mount = (props = {}) =>
  act(async () => {
    root.render(h(I18nProvider, { lang: 'es', regionCode: 'CL' }, h(PostMortem, { project: finished(), company: { name: 'Aurora' }, photos: [], setDraft: () => {}, onReopen: () => {}, onExtend: () => {}, ...props })));
  });

beforeEach(() => {
  window.innerWidth = DESKTOP; // "Rendición en Google Sheets" is a desktop option
  runExport.mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  window.innerWidth = PHONE; // the suite default (tests/setup/device-env.js)
  host.remove();
});

describe('PostMortem export sheet', () => {
  it('with onSendSheet: "Rendición en Google Sheets" is enabled and hands THIS project to the app delivery, without error', async () => {
    const onSendSheet = vi.fn(async () => ({ status: 'uploaded' }));
    const project = finished();
    await mount({ project, onSendSheet });
    await click(q('pm-export'));
    expect(q('export-xlsx').disabled).toBe(false);
    await click(q('export-xlsx'));
    expect(runExport).toHaveBeenCalledTimes(1);
    const [kind, ctx] = runExport.mock.calls[0];
    expect(kind).toBe('xlsx');
    expect(typeof ctx.sendSheet).toBe('function');
    expect(onSendSheet).toHaveBeenCalledTimes(1);
    expect(onSendSheet).toHaveBeenCalledWith(project.id);
    expect(q('export-error')).toBeNull();
    expect(q('export-sheet')).toBeNull(); // done: the sheet closed
  });

  it('on a phone (< 1024 px) the finished job offers no Sheets button at all; the PDFs and the Bitácora stay', async () => {
    window.innerWidth = PHONE;
    await mount({ onSendSheet: vi.fn() });
    await click(q('pm-export'));
    expect(q('export-xlsx')).toBeNull();
    for (const id of ['export-client', 'export-tech', 'export-logbook']) expect(q(id), id).not.toBeNull();
  });

  it('without onSendSheet: the Sheets button is disabled (nothing can fire the avoidable error) and the rest of the sheet still works', async () => {
    await mount();
    await click(q('pm-export'));
    expect(q('export-xlsx')).not.toBeNull();
    expect(q('export-xlsx').disabled).toBe(true);
    await click(q('export-xlsx'));
    expect(runExport).not.toHaveBeenCalled();
    expect(q('export-error')).toBeNull();
    for (const id of ['export-client', 'export-tech', 'export-logbook']) expect(q(id), id).not.toBeNull();
    expect(q('export-logbook').disabled).toBe(false); // the project has notes
  });
});
