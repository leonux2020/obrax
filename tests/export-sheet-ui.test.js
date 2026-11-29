// @vitest-environment happy-dom
// Export sheet "Zero Stress": clean grey line icons (no emoji), one-line hints, and ONLY the client PDF is highlighted.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../src/lib/i18n.jsx';
import ExportSheet from '../src/components/workspace/ExportSheet.jsx';
import { DICT } from '../src/lib/dict.js';
import { setViewport, PHONE, DESKTOP } from './helpers/viewport.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const h = React.createElement;
let host;
let root;
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const mount = async (lang = 'it', props = {}) => {
  await act(async () => {
    root.render(h(I18nProvider, { lang, regionCode: 'IT' }, h(ExportSheet, { onExport: async () => 'shared', onClose: () => {}, canPdf: true, onSync: () => {}, ...props })));
  });
};
const EMOJI = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F]/u;

beforeEach(() => {
  window.innerWidth = DESKTOP; // "Rendición en Google Sheets" is a desktop option: the groups below are described on a desktop-width window unless a test says otherwise
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  window.innerWidth = PHONE; // the suite default (tests/setup/device-env.js)
  host.remove();
});

describe('Esporta sheet', () => {
  it('every option has a clean SVG line icon in neutral grey; no emoji anywhere', async () => {
    await mount();
    for (const id of ['export-client', 'export-tech', 'export-xlsx', 'export-drive']) {
      const btn = q(id);
      const svg = btn.querySelector('svg[data-outline-icon="true"]');
      expect(svg, id).not.toBeNull();
      expect(svg.getAttribute('stroke')).toBe('currentColor');
      expect(svg.getAttribute('fill')).toBe('none');
      expect(svg.getAttribute('class')).toContain('text-neutral-400');
      expect(btn.textContent, id).not.toMatch(EMOJI);
    }
    // four different drawings
    const shapes = ['export-client', 'export-tech', 'export-xlsx', 'export-drive'].map((id) => q(id).querySelector('svg').innerHTML);
    expect(new Set(shapes).size).toBe(4);
  });

  it('short hints, exactly as designed (Italian) and one short sentence pair at most in every language', async () => {
    await mount('it');
    expect(q('export-client').textContent).toContain('Nasconde utile e imprevisti. Richiede firma e blocca il preventivo.');
    expect(q('export-tech').textContent).toContain('Mostra il dettaglio completo di utile e imprevisti.');
    expect(q('export-xlsx').textContent).toContain('Esporta pagamenti, spese e saldo.');
    expect(q('export-drive').textContent).toContain('Salva tutti i file e le foto su Google Drive.');
    for (const l of ['es', 'en', 'pt', 'fr', 'it', 'de'])
      for (const k of ['clientHint', 'techHint', 'xlsxHint', 'driveHint']) {
        const s = DICT[l][`ws.export.${k}`];
        expect(s.length, `${l}:${k}`).toBeLessThanOrEqual(80);
        expect(s).not.toContain('›'); // the old breadcrumb is gone
      }
  });

  it('hierarchy: only the client PDF card is highlighted (brand border + green title); Drive is neutral, no green text', async () => {
    await mount();
    expect(q('export-client').className).toContain('border-brand');
    expect(q('export-client').querySelector('span span').className).toContain('text-brand');
    for (const id of ['export-tech', 'export-xlsx', 'export-drive']) {
      const b = q(id);
      expect(b.className, id).toContain('border-white/10');
      expect(b.className, id).not.toMatch(/border-brand/);
      expect(b.innerHTML, id).not.toMatch(/text-brand|text-green|text-emerald/);
      expect(b.dataset.primary).toBeUndefined();
    }
    expect(document.querySelectorAll('[data-primary="true"]')).toHaveLength(1);
    expect(q('export-client').dataset.primary).toBe('true');
  });

  it('all four stay real touch targets and the cloud button only exists when sync is available', async () => {
    await mount();
    for (const id of ['export-client', 'export-tech', 'export-xlsx', 'export-drive']) expect(q(id).className).toContain('min-h-[72px]');
    await mount('it', { onSync: null });
    expect(q('export-drive')).toBeNull();
  });
});

describe('two clear groups: PDFs to share (offline) and cloud backup', () => {
  const click = (id) => act(async () => q(id).dispatchEvent(new MouseEvent('click', { bubbles: true })));

  it('the share group holds client, tech and the new Bitácora PDF; the cloud group holds Drive then Sheets; every old test id is still there', async () => {
    await mount('es', { hasLogs: true });
    const share = q('export-group-share');
    const cloud = q('export-group-cloud');
    expect(share).not.toBeNull();
    expect(cloud).not.toBeNull();
    expect([...share.querySelectorAll('button')].map((b) => b.dataset.testid)).toEqual(['export-client', 'export-tech', 'export-logbook']);
    expect([...cloud.querySelectorAll('button')].map((b) => b.dataset.testid)).toEqual(['export-drive', 'export-xlsx']);
    expect(share.compareDocumentPosition(cloud) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // PDFs first, cloud below
    expect(share.textContent).toContain('Compartir PDF (offline)');
    expect(cloud.textContent).toContain('Respaldo en la nube');
    expect(q('export-logbook').textContent).toContain('PDF Bitácora');
  });

  it('quiet headings: no borders, no dividers, no heavy type; the client PDF is still the only highlighted card', async () => {
    await mount('es', { hasLogs: true });
    for (const id of ['export-group-share', 'export-group-cloud']) {
      const g = q(id);
      expect(g.outerHTML).not.toMatch(/divide-|<hr/);
      const heading = g.querySelector('h3');
      expect(heading, id).not.toBeNull();
      expect(heading.className).not.toMatch(/\bborder|font-(bold|semibold|extrabold|black)|bg-gray/);
      expect(heading.className).toContain('text-neutral-400');
    }
    expect(q('export-logbook').className).toContain('border-white/10');
    expect(q('export-logbook').className).not.toMatch(/border-brand/);
    expect(q('export-logbook').className).toContain('min-h-[72px]');
    expect(document.querySelectorAll('[data-primary="true"]')).toHaveLength(1);
    expect(q('export-xlsx').className).toContain('border-white/10'); // secondary
    expect(q('export-xlsx').innerHTML).not.toMatch(/text-brand/);
  });

  it('PDF Bitácora has its own thin outline icon, different from the others, and no emoji', async () => {
    await mount('es', { hasLogs: true });
    const svg = q('export-logbook').querySelector('svg[data-outline-icon="true"]');
    expect(svg).not.toBeNull();
    expect(svg.getAttribute('fill')).toBe('none');
    expect(svg.getAttribute('stroke')).toBe('currentColor');
    expect(q('export-logbook').textContent).not.toMatch(EMOJI);
    const shapes = ['export-client', 'export-tech', 'export-xlsx', 'export-drive', 'export-logbook'].map((id) => q(id).querySelector('svg').innerHTML);
    expect(new Set(shapes).size).toBe(5);
  });

  it('with notes the Bitácora button is enabled and asks for the "logbook" export; without notes it is disabled and does nothing', async () => {
    const calls = [];
    const onExport = async (kind) => (calls.push(kind), 'shared');
    await mount('es', { hasLogs: true, onExport });
    expect(q('export-logbook').disabled).toBe(false);
    await click('export-logbook');
    expect(calls).toEqual(['logbook']);

    calls.length = 0;
    await mount('es', { hasLogs: false, onExport });
    expect(q('export-logbook').disabled).toBe(true);
    await click('export-logbook');
    expect(calls).toEqual([]);
    expect(q('export-error')).toBeNull(); // disabled cleanly, no error
    await mount('es', { onExport }); // the prop is optional: old callers get a disabled button, nothing breaks
    expect(q('export-logbook').disabled).toBe(true);
  });

  it('the Bitácora PDF does not need a complete quote and is disabled while another export runs', async () => {
    await mount('es', { hasLogs: true, canPdf: false });
    expect(q('export-client').disabled).toBe(true);
    expect(q('export-tech').disabled).toBe(true);
    expect(q('export-logbook').disabled).toBe(false);
    let release;
    const onExport = () => new Promise((resolve) => (release = resolve));
    await mount('es', { hasLogs: true, onExport });
    await click('export-tech');
    expect(q('export-logbook').disabled).toBe(true); // busy
    await act(async () => release('cancelled'));
    expect(q('export-logbook').disabled).toBe(false);
  });

  it('phone (< 1024 px): "Rendición en Google Sheets" is not offered; the 3 offline PDFs and Drive stay', async () => {
    window.innerWidth = PHONE;
    await mount('es', { hasLogs: true });
    expect(q('export-xlsx')).toBeNull();
    expect([...q('export-group-share').querySelectorAll('button')].map((b) => b.dataset.testid)).toEqual(['export-client', 'export-tech', 'export-logbook']);
    expect([...q('export-group-cloud').querySelectorAll('button')].map((b) => b.dataset.testid)).toEqual(['export-drive']);
    expect(document.body.textContent).not.toContain('Google Sheets');
  });

  it('phone without onSync: no empty "Respaldo en la nube" heading', async () => {
    window.innerWidth = PHONE;
    await mount('es', { hasLogs: true, onSync: null });
    expect(q('export-xlsx')).toBeNull();
    expect(q('export-drive')).toBeNull();
    expect(q('export-group-cloud')).toBeNull();
    expect(document.body.textContent).not.toContain('Respaldo en la nube');
    expect(q('export-group-share')).not.toBeNull();
  });

  it('desktop (>= 1024 px) keeps both cloud options, and without onSync the Sheets button still has its heading', async () => {
    await mount('es', { hasLogs: true });
    expect([...q('export-group-cloud').querySelectorAll('button')].map((b) => b.dataset.testid)).toEqual(['export-drive', 'export-xlsx']);
    await mount('es', { hasLogs: true, onSync: null });
    expect([...q('export-group-cloud').querySelectorAll('button')].map((b) => b.dataset.testid)).toEqual(['export-xlsx']);
    expect(q('export-group-cloud').textContent).toContain('Respaldo en la nube');
  });

  it('the edge is exactly 1024 px, and the sheet follows the window live (resize)', async () => {
    window.innerWidth = 1023;
    await mount('es');
    expect(q('export-xlsx')).toBeNull();
    await setViewport(1024);
    expect(q('export-xlsx')).not.toBeNull();
    await setViewport(PHONE);
    expect(q('export-xlsx')).toBeNull();
    expect(q('export-drive')).not.toBeNull();
  });

  it('the desktop detector is the app one (useIsDesktop), not a second rule', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/components/workspace/ExportSheet.jsx'), 'utf8');
    expect(src).toMatch(/import \{ useIsDesktop \} from '\.\.\/\.\.\/lib\/useIsDesktop\.js'/);
    expect(src).not.toMatch(/matchMedia|innerWidth|1024/);
  });

  it('defence in depth: without a way to deliver the Sheet (canSheet=false) "Rendición" is disabled and never fires; by default it stays enabled', async () => {
    const calls = [];
    const onExport = async (kind) => (calls.push(kind), 'shared');
    await mount('es', { onExport });
    expect(q('export-xlsx').disabled).toBe(false); // callers that never heard of the prop keep working
    await mount('es', { onExport, canSheet: false });
    expect(q('export-xlsx').disabled).toBe(true);
    await click('export-xlsx');
    expect(calls).toEqual([]);
    expect(q('export-error')).toBeNull();
    for (const id of ['export-client', 'export-tech', 'export-logbook', 'export-drive']) expect(q(id), id).not.toBeNull(); // nothing else changes
    expect(q('export-client').disabled).toBe(false);
    expect(q('export-tech').disabled).toBe(false);
  });

  it('the new texts exist in the 6 languages, differ from Spanish (except where identical by nature) and the hint stays short', () => {
    for (const l of ['es', 'en', 'pt', 'fr', 'it', 'de'])
      for (const k of ['logbook', 'logbookHint', 'groupShare', 'groupCloud']) {
        const s = DICT[l][`ws.export.${k}`];
        expect(typeof s, `${l}:${k}`).toBe('string');
        expect(s.length, `${l}:${k}`).toBeGreaterThan(0);
        if (l !== 'es') expect(s, `${l}:${k}`).not.toBe(DICT.es[`ws.export.${k}`]);
      }
    for (const l of ['es', 'en', 'pt', 'fr', 'it', 'de']) expect(DICT[l]['ws.export.logbookHint'].length, l).toBeLessThanOrEqual(80);
  });
});
