// The documents of the export sheet, as plain async functions (no React): the screen only calls them and shows
// the outcome. Same engines as the old project screen (reportPdf.js, rendition.js, shareFile.js).
//
//   'logbook' PDF Bitácora     `Bitacora_<project>.pdf` with every note (same generator as the Drive expediente). Shared / downloaded, 100 % offline,
//                              needs notes (not a complete quote) and does NOT freeze the quote.
//   'client'  PDF Cliente      Imprevistos and Utilidad are NOT shown: their money is prorated into the visible lines
//                              (reports.js buildClientModel). Generating it FREEZES the quote (prices + dates stop moving).
//   'tech'    PDF Contratista  the technical dossier: Imprevistos and Utilidad are itemised with their percentages.
//   'xlsx'    Rendición (Google Sheets)  the accounting statement (payments, expenses, advances, balance) as a live Google Sheet in the project's
//                              Drive folder (Sheets API, or the offline queue when there is no connection). Nothing is downloaded or shared.

import { freezeQuote } from './signature.js';
import { photosForReport } from './photos.js';
import { createLogbookPdf, createReportPdf, pdfToFile } from './reportPdf.js';
import { buildRenditionData, renditionTitle } from './rendition.js';
import { shareOrDownload } from './shareFile.js';
import { projectTitle } from './projects.js';

export const EXPORT_KINDS = Object.freeze(['client', 'tech', 'xlsx', 'logbook']);

/** The Bitácora PDF, the one generator for the export sheet AND the Drive expediente (`Bitacora_<project>.pdf`). */
const logbookPdf = ({ project, company, i18n }) => createLogbookPdf({ project, title: projectTitle(project) || i18n.t('proj.untitled'), company, i18n });

// one living document per kind: the date of the day is dropped from the name so a later sync replaces it instead of piling up copies
const stableName = (name) => String(name).replace(/[-_ ]?\d{4}-\d{2}-\d{2}(?=\.[A-Za-z0-9]+$)/, '');

/**
 * The documents that go to the root of the project's Drive folder (see driveExport.js): the technical PDF (when the quote is complete),
 * the Bitácora PDF (when there are notes) and the rendición as a live Google Sheet (payments, expenses, advances and the Bitácora as tabs of pure values:
 * `{ name, sheets }`, created / refreshed in place by driveExport.js). Same engines as the export sheet, but nothing is shared or downloaded and the quote
 * is NOT frozen. Resolves [{ name, mimeType, bytes } | { name, sheets }].
 */
export async function buildDossierDocuments({ project, result, total, company, photos, i18n }) {
  const { t, locale, region } = i18n;
  const docs = [];
  if (result.valid) {
    const { doc, fileName } = await createReportPdf('tech', { draft: project.draft, result, company, i18n, photos: photosForReport(photos, t) });
    docs.push({ name: stableName(fileName), mimeType: 'application/pdf', bytes: new Uint8Array(doc.output('arraybuffer')) });
  }
  // the Bitácora as a readable PDF; a project without notes gets no (empty) file, and a failure here never costs the other documents
  if ((project.logbook || []).length > 0) {
    try {
      const { doc, fileName } = await logbookPdf({ project, company, i18n });
      docs.push({ name: fileName, mimeType: 'application/pdf', bytes: new Uint8Array(doc.output('arraybuffer')) });
    } catch {
      /* skipped */
    }
  }
  const sheets = buildRenditionData([project], new Map([[project.id, result.valid ? total : null]]), { t, locale, currency: region.currency });
  docs.push({ name: renditionTitle([project], { t }), sheets });
  return docs;
}

/**
 * @param kind  'client' | 'tech' | 'xlsx'
 * @param ctx   { project, result, total, priceTime, company, photos, i18n, setDraft, sendSheet }   sendSheet: async () => { status, reason? } | null (the app's delivery of the Sheet)
 * @returns {Promise<'shared'|'downloaded'|'cancelled'|'sent'|'queued'>}  ('sent' / 'queued' only for 'xlsx': it went to Drive / it waits for the connection)
 */
export async function runExport(kind, { project, result, total, priceTime, company, photos, i18n, setDraft, sendSheet = null }) {
  if (!EXPORT_KINDS.includes(kind)) throw new Error(`unknown export kind: ${kind}`);
  const { t } = i18n;
  const draft = project.draft;

  if (kind === 'xlsx') {
    if (typeof sendSheet !== 'function') throw new Error('no destination for the sheet');
    const out = await sendSheet(); // the app delivers it (and toasts the outcome); a busy / failed delivery returns null
    return out?.status === 'uploaded' ? 'sent' : out?.status === 'queued' ? 'queued' : 'cancelled';
  }

  if (kind === 'logbook') {
    // the Bitácora is independent of the price: no complete quote needed, nothing is frozen, nothing leaves the device but the shared file
    if (!(project.logbook || []).length) throw new Error('empty logbook');
    const { doc, fileName, title } = await logbookPdf({ project, company, i18n });
    return shareOrDownload(pdfToFile(doc, fileName), { title });
  }

  if (!result.valid) throw new Error('quote incomplete');
  let frozen = draft;
  if (kind === 'client' && !draft.frozen && !draft.signature) {
    // the document handed to the client freezes the quote it shows
    frozen = freezeQuote(draft, { pricedAt: priceTime, total, live: project, book: result.book });
    if (frozen !== draft) setDraft(() => frozen);
  }
  const { doc, fileName, title } = await createReportPdf(kind, { draft: frozen, result, company, i18n, photos: photosForReport(photos, t) });
  return shareOrDownload(pdfToFile(doc, fileName), { title });
}
