// Sprint 18 / Lote 18A: compliance by design.
//   1. Google OAuth asks ONLY for the non-sensitive `drive.file` scope (the Sheets API v4 works on the Spreadsheets CUBRAX itself created).
//   2. The estimates / reports say they are "not a tax document" (6 languages), in the PDFs and in the rendición Sheets.
//   3. The AI notices are honest: attached photos DO travel to Google, and the answers need a human check.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as auth from '../src/lib/auth.js';
import { DICT } from '../src/lib/dict.js';
import { makeI18n } from '../src/lib/i18n.jsx';
import { newDraft } from '../src/lib/draft.js';
import { computeAll } from '../src/lib/engine.js';
import { buildClientModel, buildLogbookModel, buildTechModel } from '../src/lib/reports.js';
import { pdfMoneyFormatter, pdfSafe, renderClientPdf, renderLogbookPdf, renderTechPdf } from '../src/lib/pdf.js';
import { buildRenditionData } from '../src/lib/rendition.js';
import { newProject } from '../src/lib/projects.js';

const read = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const pdfText = (doc) => Buffer.from(doc.output('arraybuffer')).toString('latin1');
const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
const LANGS = ['es', 'it', 'en', 'pt', 'fr', 'de'];

describe('1. OAuth: only the non-sensitive drive.file scope', () => {
  it('the app requests exactly drive.file, as one request', () => {
    expect(auth.DRIVE_FILE_SCOPE).toBe(DRIVE_FILE);
    expect(auth.DRIVE_SCOPES).toEqual([DRIVE_FILE]);
    expect(auth.DRIVE_SCOPE).toBe(DRIVE_FILE);
    expect(auth.SHEETS_SCOPE).toBeUndefined();
  });

  it('Google Identity Services is asked for drive.file and nothing else; a consent that lacks it is not a connection', async () => {
    let cfgScope = null;
    let asked = null;
    const gsi = (granted) => ({
      accounts: {
        oauth2: {
          hasGrantedAllScopes: (_r, ...scopes) => {
            asked = scopes;
            return granted;
          },
          initTokenClient: (cfg) => {
            cfgScope = cfg.scope;
            return { requestAccessToken: () => cfg.callback({ access_token: 't', expires_in: 3600 }) };
          },
        },
      },
    });
    await expect(auth.requestDriveAccess({ enabled: true, load: async () => gsi(true) })).resolves.toEqual({ granted: true });
    expect(cfgScope).toBe(DRIVE_FILE);
    expect(asked).toEqual([DRIVE_FILE]);
    await expect(auth.requestDriveAccess({ enabled: true, load: async () => gsi(false) })).rejects.toMatchObject({ code: 'denied' });
  });

  it('no source file asks for the sensitive scope, and the comments explain why Sheets still works', () => {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of walk('src').filter((x) => /\.(jsx?|css)$/.test(x))) expect(fs.readFileSync(f, 'utf8'), f).not.toContain('auth/spreadsheets');
    expect(read('vercel.json')).not.toContain('auth/spreadsheets');
    expect(read('src/lib/auth.js')).toMatch(/Sheets API v4[\s\S]{0,200}drive\.file/);
    expect(read('src/lib/driveToken.js')).toMatch(/Sheets API v4[\s\S]{0,200}drive\.file/);
    expect(read('src/lib/drive.js')).not.toMatch(/\+ spreadsheets \(the Google Sheets/);
  });

  it('Sheets calls only ever touch a Spreadsheet the app created: its id comes from our own POST or from a Drive search inside our folders', () => {
    const src = read('src/lib/drive.js');
    const ids = [...src.matchAll(/\$\{SHEETS\}\/\$\{(\w+)\}/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids)).toEqual(new Set(['id'])); // never an id typed or pasted by the user
    expect(src).toMatch(/id = made\.spreadsheetId/);
    expect(src).toMatch(/findSheet\(parentId, name\)/);
    expect(src).not.toMatch(/spreadsheets\/d\//); // no opening of a Spreadsheet by its URL
  });
});

describe('2. "Not a tax document" legend', () => {
  const WANT = {
    es: 'Estimación comercial — Documento no tributario',
    it: 'Preventivo commerciale — Documento non valido ai fini fiscali',
    en: 'Commercial estimate — Not a tax invoice',
    pt: 'Estimativa comercial — Documento sem valor fiscal',
    fr: 'Estimation commerciale — Document non fiscal',
    de: 'Unverbindliche Kostenschätzung — Keine Steuerrechnung',
  };

  it('the key exists in the six languages with the agreed wording', () => {
    for (const lang of LANGS) expect(DICT[lang]['doc.nonTax'], lang).toBe(WANT[lang]);
  });

  it('no document label of an issued invoice appears in the quote / report vocabulary', () => {
    for (const lang of LANGS) for (const k of ['com.heading', 'tech.heading']) expect(DICT[lang][k], `${lang} ${k}`).not.toMatch(/\bfattura\b|\bfactura\b|\binvoice\b|\bfacture\b|\brechnung\b(?!.*keine)/i);
  });

  function setup(lang, code) {
    const d = newDraft(code);
    d.partidas[0].dims = { ...d.partidas[0].dims, length: 6, width: 4 };
    const result = computeAll(d, 1_700_000_000_000);
    const i = makeI18n(lang, code);
    const base = { draft: d, result, company: { name: 'Obra SA', taxId: '', phone: '', email: '', city: '' }, region: i.region, t: i.t, num: i.num, unit: i.unit, date: i.date };
    return { base, money: pdfMoneyFormatter(i.region, i.locale), i };
  }
  const MARKETS = [['es', 'CL'], ['it', 'IT'], ['en', 'US'], ['pt', 'BR'], ['fr', 'FR'], ['de', 'DE']];

  for (const [lang, code] of MARKETS) {
    it(`${lang}: the client and technical PDFs print the legend in their footer on every page`, async () => {
      const s = setup(lang, code);
      const legend = pdfSafe(WANT[lang]).replace('—', '\x97'); // the em dash is byte 0x97 in the WinAnsi encoding of the PDF fonts
      const client = buildClientModel(s.base);
      expect(client.nonTaxNote).toBe(WANT[lang]);
      const pdf = pdfText(await renderClientPdf(client, { money: s.money }));
      expect(pdf).toContain(legend.replace(/[()\\]/g, '\\$&'));
      const tech = buildTechModel({ ...s.base, money: s.money });
      expect(tech.nonTaxNote).toBe(WANT[lang]);
      const techPdf = pdfText(await renderTechPdf(tech, { t: s.base.t, money: s.money }));
      expect(techPdf).toContain(legend.replace(/[()\\]/g, '\\$&'));
    });
  }

  it('the footer legend is drawn only when the model carries it (the logbook is a diary, not an estimate)', async () => {
    const s = setup('es', 'CL');
    const client = buildClientModel(s.base);
    const without = pdfText(await renderClientPdf({ ...client, nonTaxNote: '' }, { money: s.money }));
    expect(without).not.toContain('no tributario');
    const lm = buildLogbookModel({ project: newProject({ regionCode: 'CL', name: 'Casa', now: 1000 }), company: { name: 'Obra SA' }, region: s.base.region, t: s.base.t, date: s.base.date, whenOf: () => 'x', title: 'Casa' });
    expect(lm.nonTaxNote).toBeUndefined();
    const logbook = pdfText(await renderLogbookPdf(lm, { t: s.base.t }));
    expect(logbook).not.toContain('no tributario');
  });

  it('the footer legend sits above the divider, small and muted, with no tracking-wide / borders (OLED)', () => {
    const src = read('src/lib/pdf.js');
    expect(src).toMatch(/footers\(leftText, nonTaxNote = ''\)/);
    expect(src).toMatch(/if \(nonTaxNote\)/);
    expect(src).toMatch(/w\.footers\([^\n]*model\.nonTaxNote\)/);
  });

  it('the rendición Sheets (single and consolidated) carry the legend in the header row of the summary tab, as a pure value', () => {
    const t = makeI18n('es', 'CL').t;
    const p = newProject({ regionCode: 'CL', name: 'Casa', client: 'Ana', now: 1000 });
    for (const projects of [[p], [p, newProject({ regionCode: 'CL', name: 'Otra', client: 'B', now: 1000 })]]) {
      const totals = new Map(projects.map((x) => [x.id, 1000]));
      const sheets = buildRenditionData(projects, totals, { t, locale: 'es-CL', currency: 'CLP' });
      const rows = sheets[0].rows;
      expect(rows[0]).toHaveLength(2);
      expect(rows[0][1]).toBe(WANT.es);
      expect(typeof rows[0][0]).toBe('string'); // pure values: the title style hint is stripped
    }
    const it = makeI18n('it', 'IT').t;
    const p2 = newProject({ regionCode: 'IT', name: 'Casa', client: 'Ana', now: 1000 });
    expect(buildRenditionData([p2], new Map([[p2.id, 1]]), { t: it, locale: 'it-IT', currency: 'EUR' })[0].rows[0][1]).toBe(WANT.it);
  });
});

describe('3. Honest AI notices', () => {
  const chat = (l) => DICT[l]['studio.chat.privacy'];
  const inv = (l) => DICT[l]['inv.privacy'];
  const PHOTO = { es: /fotos? que adjunt/i, it: /foto che alleg/i, en: /photos? you attach/i, pt: /fotos? que anex/i, fr: /photos? que vous joignez/i, de: /Fotos?,? die Sie (?:freiwillig )?anh/i };
  const VERIFY = { es: /verific/i, it: /verific/i, en: /verif|check/i, pt: /verifiqu|verific/i, fr: /vérifi/i, de: /prüf|überprüf/i };
  const FALSE_NO_PHOTOS = /sin fotos|senza foto|no photos|sem fotos|sans photos|keine Fotos/i;

  for (const lang of LANGS) {
    it(`${lang}: the chat notice no longer says "no photos", says attached photos go straight to Google AI with the user's own key, and asks for human verification`, () => {
      expect(chat(lang)).not.toMatch(FALSE_NO_PHOTOS);
      expect(chat(lang)).toMatch(PHOTO[lang]);
      expect(chat(lang)).toMatch(/Google/);
      expect(chat(lang)).toMatch(VERIFY[lang]);
      expect(chat(lang).length).toBeLessThan(420); // one calm paragraph, not a wall of text
    });
    it(`${lang}: the receipt notice also asks to verify the amounts read by the AI before saving`, () => {
      expect(inv(lang)).toMatch(VERIFY[lang]);
      expect(inv(lang)).toMatch(/Gemini/);
      expect(inv(lang).length).toBeLessThan(420);
    });
  }

  it('the notices are rendered by the screens that already had them: no new modal / banner, nothing tracked wide', () => {
    expect(read('src/components/AgentChat.jsx')).toContain("t('studio.chat.privacy')");
    expect(read('src/components/ReceiptSheet.jsx')).toContain("t('inv.privacy')");
    for (const f of ['src/components/AgentChat.jsx', 'src/components/ReceiptSheet.jsx']) expect(read(f)).not.toMatch(/tracking-wide/);
  });
});
