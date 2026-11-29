// @vitest-environment happy-dom
// The real App: Contabilidad -> tap the BODY of a card -> the project in AUDIT mode (cockpit + profitability x-ray) -> "Cerrar Rendición".
// The rendición goes to Drive as a Google Sheet (CUBRAX - Respaldos Obra / Proyectos / <name> / rendicion-<name>); offline it waits in IndexedDB and the background sync
// uploads it when the connection returns. It is never downloaded.
import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDrive } from './helpers/fakeDrive.js';
import { setViewport, PHONE, DESKTOP } from './helpers/viewport.js';
import { CLIENT, q, flush, click, typeInto, installFakeGoogle, createHost } from './helpers/appHarness.js';
import { clearDriveToken } from '../src/lib/driveToken.js';
import { resetToasts } from '../src/lib/notify.js';
import { projectStore } from '../src/lib/projectStore.js';
import { exportQueue } from '../src/lib/exportQueue.js';
const SHEET_TITLE = 'rendicion-Casa-Soto'; // the living Google Sheet of the project: one per job, refreshed in place
import { newProject } from '../src/lib/projects.js';
import { normalizeExpenses, normalizePayments } from '../src/lib/ledger.js';

globalThis.Blob = NodeBlob;

let App;
let resetBoot;
let drive;
let h;
let project;

beforeAll(async () => {
  vi.stubEnv('VITE_GOOGLE_CLIENT_ID', CLIENT);
  ({ default: App, resetBoot } = await import('../src/App.jsx'));
});

const wipe = async () => {
  for (const p of await projectStore.load()) await projectStore.remove(p.id);
  for (const r of await exportQueue.list()) await exportQueue.remove(r.id);
};
const seed = async () => {
  localStorage.setItem('cp.settings.v1', JSON.stringify({ region: 'CL', lang: 'es' }));
  localStorage.setItem('cp.user.v1', JSON.stringify({ provider: 'google', name: 'Ana', email: 'ana@example.com' }));
  localStorage.setItem('cp.company.v1', JSON.stringify({ name: 'Aurora' }));
  localStorage.setItem('cp.profile.v1', JSON.stringify({ onboarded: true, drive: false }));
  localStorage.setItem('cp.drive.linked.v1', '1');
  project = {
    ...newProject({ regionCode: 'CL', name: 'Casa Soto', now: 1000 }),
    payments: normalizePayments([{ id: 'adel0001', amount: 100000, at: Date.UTC(2026, 9, 1), note: 'Adelanto' }]),
    expenses: normalizeExpenses([
      { id: 'gasto001', amount: 30000, category: 'material', supplier: 'Sodimac', description: 'Cemento', at: 5 },
      { id: 'gasto002', amount: 12000, category: 'transport', supplier: 'Copec', description: 'Diésel', at: 6 },
    ]),
  };
  await projectStore.save(project);
};
const openFinance = async () => {
  await click(h.tab('Contabilidad'));
  await click(q(`acc-open-${project.id}`));
};
const setOnline = (v) => Object.defineProperty(navigator, 'onLine', { value: v, configurable: true });
const folderFiles = (name) => {
  const f = drive.folders().find((x) => x.name === name);
  return f ? drive.backupFiles().filter((x) => x.parents.includes(f.id)).map((x) => x.name) : null;
};

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  clearDriveToken();
  resetToasts();
  drive = createFakeDrive();
  vi.stubGlobal('fetch', drive.fetchImpl);
  installFakeGoogle(drive, { silentOk: true });
  URL.createObjectURL ??= () => 'blob:x';
  await wipe();
  await seed();
  resetBoot();
});
afterEach(async () => {
  h?.unmount();
  window.innerWidth = PHONE; // a test may have widened the window: the suite default is a phone
  setOnline(true);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.google;
  await wipe();
});

describe('Contabilidad -> project in AUDIT mode (pure ledger)', () => {
  it('the card body opens the project in audit mode; the checkbox alone selects; cockpit + profitability x-ray (no receipts); Back returns to Contabilidad', async () => {
    h = createHost(App);
    await h.mount();
    await flush(100);
    await click(h.tab('Contabilidad'));
    await click(q(`acc-check-${project.id}`));
    expect(q('project-audit')).toBeNull();
    expect(q('acc-export').textContent).toContain('1');
    await click(q(`acc-open-${project.id}`));
    expect(q('project-audit')).not.toBeNull();
    expect(q('project-audit').dataset.mode).toBe('audit');
    expect(q('project-workspace')).toBeNull(); // not the tactical screen
    expect(q('ws-title').textContent).toBe('Casa Soto');
    // the cockpit: what is left to collect / collected
    expect(q('ws-collected').textContent).toContain('100.000');
    // the x-ray, with NO tap: margin = 100.000 collected - 42.000 spent; the top suppliers as a share of the spending; NO receipts
    expect(q('audit-margin-value').textContent).toContain('58.000');
    expect(q('audit-margin').dataset.state).toBe('profit');
    expect([...document.querySelectorAll('[data-testid="audit-leak-name"]')].map((n) => n.textContent)).toEqual(['Sodimac', 'Copec']);
    expect([...document.querySelectorAll('[data-testid="audit-leak-share"]')].map((n) => n.textContent)).toEqual(['71%', '29%']);
    for (const id of ['expense-list', 'expense-gasto001', 'expense-gasto002', 'stack-shop-0']) expect(q(id), id).toBeNull();
    expect(q('ws-edit')).toBeNull(); // no pencil: nothing is edited from the ledger
    expect(q('fin-close')).not.toBeNull(); // the one audit action
    expect(window.history.state?.cubraxProject).toBe(project.id); // the view owns one history entry...
    await act(async () => {
      window.history.back(); // ...so the device's Back closes it
    });
    await flush(60);
    expect(q('project-audit')).toBeNull();
    expect(q('accounting')).not.toBeNull();
  });

  it('the same project opened from Proyectos is TACTICAL (grid, dock) and the context never leaks between the two', async () => {
    h = createHost(App);
    await h.mount();
    await flush(100);
    await click(h.host.querySelector('[data-testid="project-card"]'));
    expect(q('project-workspace')).not.toBeNull();
    expect(q('project-audit')).toBeNull();
    expect(q('ws-menu')).not.toBeNull();
    expect(q('ws-zone-c')).not.toBeNull();
    await act(async () => {
      window.history.back();
    });
    await flush(60);
    await openFinance(); // Contabilidad -> audit
    expect(q('project-audit')).not.toBeNull();
    expect(q('project-workspace')).toBeNull();
    await act(async () => {
      window.history.back();
    });
    await flush(60);
    await click(h.tab('Proyectos'));
    await click(h.host.querySelector('[data-testid="project-card"]'));
    expect(q('project-workspace')).not.toBeNull(); // tactical again
    expect(q('project-audit')).toBeNull();
  });

  it('audit mode hides every operational tool: no grid, no capture (cash, receipt scanner, camera, logbook), no dock, no partidas', async () => {
    h = createHost(App);
    await h.mount();
    await flush(100);
    await openFinance();
    for (const id of ['ws-menu', 'ws-crew', 'ws-finance', 'ws-cash', 'ws-log', 'ws-expenses', 'ws-timeline', 'ws-zone-c', 'dock-log', 'dock-camera', 'dock-scan', 'dock-export', 'cash-amount', 'cash-add']) expect(q(id), id).toBeNull();
    expect(q('project-audit').querySelector('input, textarea, select, form')).toBeNull();
    expect(q('project-audit').querySelector('details')).toBeNull();
    // the only buttons of the screen: the "Cerrar Rendición" one
    expect([...q('project-audit').querySelectorAll('button')].map((b) => b.dataset.testid)).toEqual(['fin-close']);
  });

  it('what is registered in the project (CashBlock) appears in the audit cockpit by itself; the ledger cannot add anything', async () => {
    h = createHost(App);
    await h.mount();
    await flush(100);
    // add a payment where it belongs: the project
    await click(h.host.querySelector(`[data-testid="project-card"]`));
    await click(q('ws-cash'));
    await click(q('cash-amount'));
    for (const k of '20000') await click(q(`pad-${k}`));
    await click(q('pad-done'));
    await click(q('cash-method-transfer'));
    await click(q('cash-add'));
    await flush(100);
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate', { state: null })); // the device's Back: out of the project
    });
    await flush(60);
    await openFinance();
    expect(q('ws-collected').textContent).toContain('120.000');
    expect(q('project-audit').querySelector('input, form')).toBeNull();
    const saved = (await projectStore.load()).find((p) => p.id === project.id);
    expect(saved.payments).toHaveLength(2); // viewing never writes
  });
});

describe('Cerrar Rendición (Enviar a Drive)', () => {
  it('online: a Google Sheet lands in CUBRAX - Respaldos Obra / Proyectos / Casa Soto as rendicion-Casa-Soto; nothing is downloaded', async () => {
    const download = vi.spyOn(URL, 'createObjectURL');
    h = createHost(App);
    await h.mount();
    await flush(100);
    await openFinance();
    await click(q('fin-close'));
    await flush(400);
    expect(q('toast').textContent).toBe('Rendición enviada a Drive ✓');
    expect(q('toast').dataset.tone).toBe('ok');
    expect(folderFiles('Casa Soto')).toEqual([SHEET_TITLE]);
    const proyectos = drive.folders().find((f) => f.name === 'Proyectos');
    const root = drive.folders().find((f) => f.name === 'CUBRAX - Respaldos Obra');
    expect(proyectos.parents).toEqual([root.id]);
    const sheet = drive.sheet(SHEET_TITLE);
    expect(sheet.parents).toEqual([drive.folders().find((f) => f.name === 'Casa Soto').id]); // moved out of the root, into the project folder
    expect(Object.keys(sheet.tabs)).toHaveLength(5);
    expect(sheet.tabs['Detalle de gastos'].length).toBeGreaterThan(0);
    expect(drive.calls.some((c) => c.url.includes('values:batchUpdate') && JSON.parse(c.body).valueInputOption === 'RAW')).toBe(true);
    expect(await exportQueue.list()).toHaveLength(0);
    expect(download).not.toHaveBeenCalled();
    // closing again refreshes the SAME Sheet in place (never a second one)
    await click(q('fin-close'));
    await flush(400);
    expect(folderFiles('Casa Soto')).toEqual([SHEET_TITLE]);
    expect(drive.spreadsheets()).toHaveLength(1);
  }, 30_000);

  it('offline: calm toast, the data waits in IndexedDB (no download, no network); when the connection returns it goes up by itself', async () => {
    const download = vi.spyOn(URL, 'createObjectURL');
    h = createHost(App);
    await h.mount();
    await flush(100);
    await openFinance();
    setOnline(false);
    await click(q('fin-close'));
    await flush(100);
    expect(q('toast').textContent).toBe('Sin conexión. La rendición está en cola y se subirá automáticamente a Drive');
    expect(q('toast').dataset.tone).toBe('amber');
    expect(drive.calls).toHaveLength(0);
    expect(download).not.toHaveBeenCalled();
    const rows = await exportQueue.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ projectId: project.id, title: 'Casa Soto', fileName: SHEET_TITLE, status: 'pending' });
    expect(q('fin-queued').textContent).toContain('En cola: 1');

    setOnline(true);
    await act_online();
    await flush(500);
    expect(folderFiles('Casa Soto')).toEqual([SHEET_TITLE]);
    expect(await exportQueue.list()).toHaveLength(0);
    expect(q('fin-queued')).toBeNull();
    expect(document.body.textContent).toContain('Rendiciones subidas a Drive: 1');
    expect(download).not.toHaveBeenCalled();
  }, 30_000);

  it('Drive fails (500): it is parked, not downloaded, and uploaded on the next wake-up', async () => {
    const download = vi.spyOn(URL, 'createObjectURL');
    h = createHost(App);
    await h.mount();
    await flush(100);
    await openFinance();
    drive.state.failNext = 50;
    drive.state.status = 500;
    await click(q('fin-close'));
    await flush(300);
    expect(q('toast').textContent).toBe('No se pudo subir ahora. La rendición está en cola y se subirá automáticamente a Drive');
    expect((await exportQueue.list())).toHaveLength(1);
    expect(download).not.toHaveBeenCalled();
    drive.state.failNext = 0;
    await click(q('fin-queued-retry')); // forced retry
    await flush(500);
    expect(folderFiles('Casa Soto')).toEqual([SHEET_TITLE]);
    expect(await exportQueue.list()).toHaveLength(0);
  }, 30_000);
});

describe('Exportar -> "Rendición en Google Sheets" (the same Sheet and delivery from the project screen)', () => {
  const openExport = async () => {
    await click(h.host.querySelector('[data-testid="project-card"]'));
    await setViewport(DESKTOP); // "Rendición en Google Sheets" is a desktop option
    await click(q('ws-export'));
  };

  it('phone (< 1024 px): the export sheet of the real app has the PDFs and Drive but no "Rendición en Google Sheets"', async () => {
    h = createHost(App);
    await h.mount();
    await flush(100);
    await click(h.host.querySelector('[data-testid="project-card"]'));
    await click(q('ws-export'));
    expect(q('export-client')).not.toBeNull();
    expect(q('export-logbook')).not.toBeNull();
    expect(q('export-xlsx')).toBeNull();
    expect(q('export-sheet').textContent).not.toContain('Google Sheets');
  }, 30_000);

  it('online: the export sheet creates / refreshes the live Sheet in the project folder, toasts, closes and downloads nothing', async () => {
    const download = vi.spyOn(URL, 'createObjectURL');
    h = createHost(App);
    await h.mount();
    await flush(100);
    await openExport();
    expect(q('export-xlsx').textContent).toContain('Google Sheets');
    await click(q('export-xlsx'));
    await flush(500);
    expect(q('export-sheet')).toBeNull();
    expect(q('toast').textContent).toBe('Rendición enviada a Drive ✓');
    expect(folderFiles('Casa Soto')).toEqual([SHEET_TITLE]);
    expect(Object.keys(drive.sheet(SHEET_TITLE).tabs)).toHaveLength(5);
    expect(download).not.toHaveBeenCalled();
    // the same Sheet as "Cerrar Rendición": a second delivery refreshes it
    await click(q('ws-export')); // still on the project screen
    await click(q('export-xlsx'));
    await flush(500);
    expect(drive.spreadsheets()).toHaveLength(1);
  }, 30_000);

  it('offline: nothing is downloaded or sent; the data is queued and the Sheet appears when the connection returns', async () => {
    const download = vi.spyOn(URL, 'createObjectURL');
    h = createHost(App);
    await h.mount();
    await flush(100);
    await openExport();
    setOnline(false);
    await click(q('export-xlsx'));
    await flush(100);
    expect(q('toast').textContent).toBe('Sin conexión. La rendición está en cola y se subirá automáticamente a Drive');
    expect(drive.calls).toHaveLength(0);
    expect(download).not.toHaveBeenCalled();
    const [row] = await exportQueue.list();
    expect(row).toMatchObject({ projectId: project.id, fileName: SHEET_TITLE, status: 'pending' });
    expect(row.sheets).toHaveLength(5);
    expect(row.blob).toBeUndefined();
    setOnline(true);
    await act_online();
    await flush(500);
    expect(folderFiles('Casa Soto')).toEqual([SHEET_TITLE]);
    expect(await exportQueue.list()).toHaveLength(0);
  }, 30_000);

  describe('from a FINISHED job (PostMortem): the same delivery, no error', () => {
    const openClosedExport = async () => {
      await projectStore.save({ ...project, closedAt: Date.now() });
      h = createHost(App);
      await h.mount();
      await flush(100);
      await click(q('tab-history'));
      await click(h.host.querySelector('[data-testid="project-card"]'));
      expect(q('project-postmortem')).not.toBeNull();
      await setViewport(DESKTOP); // "Rendición en Google Sheets" is a desktop option
      await click(q('pm-export'));
    };

    it('online: the Sheet reaches the project folder in Drive, with a toast and nothing downloaded', async () => {
      const download = vi.spyOn(URL, 'createObjectURL');
      await openClosedExport();
      expect(q('export-xlsx').disabled).toBe(false);
      await click(q('export-xlsx'));
      await flush(500);
      expect(q('export-error')).toBeNull();
      expect(q('export-sheet')).toBeNull();
      expect(q('toast').textContent).toBe('Rendición enviada a Drive ✓');
      expect(folderFiles('Casa Soto')).toEqual([SHEET_TITLE]);
      expect(download).not.toHaveBeenCalled();
    }, 30_000);

    it('offline: it is parked in the queue (no error) and goes up when the connection returns', async () => {
      await openClosedExport();
      setOnline(false);
      await click(q('export-xlsx'));
      await flush(100);
      expect(q('export-error')).toBeNull();
      expect(q('toast').textContent).toBe('Sin conexión. La rendición está en cola y se subirá automáticamente a Drive');
      const [row] = await exportQueue.list();
      expect(row).toMatchObject({ projectId: project.id, fileName: SHEET_TITLE, status: 'pending' });
      setOnline(true);
      await act_online();
      await flush(500);
      expect(folderFiles('Casa Soto')).toEqual([SHEET_TITLE]);
    }, 30_000);
  });
});

async function act_online() {
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    await new Promise((r) => setTimeout(r, 50));
  });
}
