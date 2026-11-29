// @vitest-environment node
// Export sheet -> "PDF Bitácora": runExport('logbook') shares / downloads the Bitácora PDF built by the SAME generator the Drive expediente uses,
// without the network and without freezing the quote.
import { readFileSync } from 'node:fs';
import { File as NodeFile } from 'node:buffer';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeI18n } from '../src/lib/i18n.jsx';
import { newProject } from '../src/lib/projects.js';
import { EXPORT_KINDS, runExport } from '../src/lib/exportActions.js';
import { shareOrDownload } from '../src/lib/shareFile.js';
import { PDF_LOGO_URL } from '../src/brand/icon.js';

vi.mock('../src/lib/shareFile.js', () => ({ shareOrDownload: vi.fn(async () => 'downloaded') }));

globalThis.File ??= NodeFile;

const i18n = makeI18n('es', 'CL');
const company = { name: 'Aurora SpA', proName: 'Ana Ruiz', taxId: '', phone: '', email: '', city: '', logo: '' };
const withLog = (logbook, name = 'Casa Norte') => ({ ...newProject({ regionCode: 'CL', name, now: 1000 }), logbook });
const notes = [
  { id: 'n2', at: Date.UTC(2026, 9, 2), text: 'Se vació la losa FINALPARRAFO' },
  { id: 'n1', at: Date.UTC(2026, 9, 1), text: 'Inicio de excavación', photo: true },
];
const ctx = (project, extra = {}) => ({ project, result: { valid: false }, total: null, priceTime: 0, company, photos: [], i18n, setDraft: vi.fn(), ...extra });

let fetchSpy;
beforeEach(() => {
  shareOrDownload.mockClear();
  fetchSpy = vi.fn(async () => {
    throw new Error('network is not allowed');
  });
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => vi.unstubAllGlobals());

describe("runExport('logbook')", () => {
  it("'logbook' is a known export kind next to client / tech / xlsx", () => {
    expect(EXPORT_KINDS).toEqual(['client', 'tech', 'xlsx', 'logbook']);
  });

  it('with notes: shares / downloads Bitacora_<project>.pdf (a real PDF with every note), offline, and never freezes the quote', async () => {
    const project = withLog(notes);
    const c = ctx(project);
    const outcome = await runExport('logbook', c);
    expect(outcome).toBe('downloaded'); // whatever shareOrDownload resolves
    expect(shareOrDownload).toHaveBeenCalledTimes(1);
    const [file, opts] = shareOrDownload.mock.calls[0];
    expect(file.name).toBe('Bitacora_Casa-Norte.pdf');
    expect(file.type).toBe('application/pdf');
    expect(typeof opts.title).toBe('string');
    expect(opts.title.length).toBeGreaterThan(0);
    const text = Buffer.from(await file.arrayBuffer()).toString('latin1');
    expect(text.startsWith('%PDF')).toBe(true);
    expect(text).toContain('FINALPARRAFO');
    expect(text).toContain('Inicio de excavaci');
    expect(c.setDraft).not.toHaveBeenCalled(); // the quote is NOT frozen
    expect(project.draft.frozen ?? null).toBeNull();
    // 100 % offline: the only thing the generator may ask for is the CUBRAX icon (same-origin, precached by the service worker); it failed here and the PDF still went out
    for (const [url] of fetchSpy.mock.calls) expect(url).toBe(PDF_LOGO_URL);
  });

  it('does not need a complete quote: the Bitácora has nothing to do with the price', async () => {
    await expect(runExport('logbook', ctx(withLog(notes), { result: { valid: false } }))).resolves.toBe('downloaded');
    expect(shareOrDownload).toHaveBeenCalledTimes(1);
  });

  it('a cancelled share sheet is passed through (the export sheet stays open)', async () => {
    shareOrDownload.mockResolvedValueOnce('cancelled');
    await expect(runExport('logbook', ctx(withLog(notes)))).resolves.toBe('cancelled');
  });

  it('without notes it refuses cleanly (the sheet shows its error) and generates / shares nothing', async () => {
    await expect(runExport('logbook', ctx(withLog([])))).rejects.toThrow();
    await expect(runExport('logbook', ctx({ ...withLog([]), logbook: undefined }))).rejects.toThrow();
    expect(shareOrDownload).not.toHaveBeenCalled();
  });

  it('reuses the one Bitácora generator of the Drive expediente: exportActions calls createLogbookPdf from a single place', () => {
    const src = readFileSync(new URL('../src/lib/exportActions.js', import.meta.url), 'utf8');
    expect(src.match(/createLogbookPdf\(/g)).toHaveLength(1);
    expect(src).toMatch(/import \{[^}]*createLogbookPdf[^}]*\} from '\.\/reportPdf\.js'/);
  });
});
