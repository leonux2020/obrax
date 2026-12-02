// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  parseAmount,
  normalizeExtraction,
  requestExtraction,
  InvoiceError,
  ERROR_CODES,
  INVOICE_LIMITS,
} from '../src/lib/invoice.js';
import { compressInvoiceImage, PhotoError } from '../src/lib/photos.js';
import { DICT } from '../src/lib/dict.js';
import { GEMINI_BASE, buildGeminiRequest } from '../src/lib/geminiRequests.js';
import { clearGeminiKey, setGeminiKey } from '../src/lib/geminiKey.js';
import { TEST_KEY, geminiError, geminiReply } from './helpers/gemini.js';
import { LANGS } from '../src/lib/regions.js';
import { isPro, setSimulatedPro, SIM_PRO_KEY } from '../src/lib/pro.js';

const line = (over = {}) => ({ description: 'x', materialId: 'cement_bag', quantity: 10, unitPriceText: '4.990', priceBasis: 'sale_unit', ...over });

describe('parseAmount: figures exactly as printed, in any country format', () => {
  it.each([
    ['4.990', 4990], // CLP / COP / CRC thousands
    ['14.500', 14500],
    ['1.234.567', 1234567],
    ['1.234,56', 1234.56],
    ['1,234.56', 1234.56],
    ['12,5', 12.5],
    ['9.49', 9.49],
    ['0.500', 0.5],
    ['$ 4 990', 4990],
    ['CLP 15.990', 15990],
    ['890', 890],
    ['1234.567', 1234.567],
  ])('%s -> %s', (text, n) => expect(parseAmount(text)).toBe(n));
  it('rejects non numbers', () => {
    for (const v of ['', 'gratis', null, undefined, {}, '-', '0', 0, -5, NaN, Infinity]) expect(parseAmount(v), String(v)).toBeNull();
    expect(parseAmount(12.5)).toBe(12.5);
  });
});

describe('normalizeExtraction: nothing the model prints can break the app', () => {
  it('keeps catalog ids only, bounds numbers, strips markup, uses the printed text over the number', () => {
    const ex = normalizeExtraction({
      isInvoice: true,
      currency: ' clp ',
      taxIncluded: true,
      supplier: '<b>Sur</b>\u0000 SpA',
      invoiceDate: '2026-10-20',
      items: [
        line({ unitPrice: 4.99 }),
        line({ materialId: 'nope', description: '<script>x</script>' }),
        line({ materialId: '__proto__' }),
        line({ unitPriceText: '', unitPrice: 12.5, quantity: 'abc' }),
        line({ unitPriceText: 'gratis' }),
        line({ priceBasis: 'weird' }),
        null,
        7,
      ],
    });
    expect(ex.currency).toBe('CLP');
    expect(ex.taxIncluded).toBe(true);
    expect(ex.supplier).toBe('b Sur /b SpA');
    expect(ex.items.map((i) => i.materialId)).toEqual(['cement_bag', null, null, 'cement_bag', 'cement_bag']);
    expect(ex.items[0].unitPrice).toBe(4990); // not the model's 4.99
    expect(ex.items[1].description).not.toMatch(/[<>]/);
    expect(ex.items[3]).toMatchObject({ unitPrice: 12.5, quantity: null });
    expect(ex.items[4].priceBasis).toBe('sale_unit');
    expect(normalizeExtraction(undefined)).toMatchObject({ items: [], isInvoice: true });
    expect(normalizeExtraction({ isInvoice: false }).isInvoice).toBe(false);
    expect(normalizeExtraction({ currency: 'PESOS', invoiceDate: 'hoy' })).toMatchObject({ currency: '', date: '' });
  });
  it('flags a line whose quantity x price does not match its printed total', () => {
    const [ok, bad, unknown] = normalizeExtraction({ items: [line({ lineTotalText: '49.900' }), line({ lineTotalText: '4.990' }), line({ lineTotalText: undefined })] }).items;
    expect([ok.consistent, bad.consistent, unknown.consistent]).toEqual([true, false, null]);
  });
});

describe('requestExtraction: the browser talks DIRECTLY to Gemini with the user\'s own key (BYOK)', () => {
  const model = { isInvoice: true, currency: 'CLP', items: [{ materialId: 'cement_bag', description: 'c', unitPrice: 4990, priceBasis: 'sale_unit' }] };
  const PHOTO = `data:image/jpeg;base64,/9j/${'A'.repeat(200)}`;
  const code = async (f, opts = {}) => {
    try {
      await requestExtraction(PHOTO, { fetchImpl: f, ...opts });
    } catch (e) {
      expect(e).toBeInstanceOf(InvoiceError);
      return e.code;
    }
    return 'no-error';
  };
  beforeEach(() => setGeminiKey(TEST_KEY));
  afterEach(() => clearGeminiKey());

  it('POSTs the system prompt, the image and the schema to generativelanguage.googleapis.com with the key in the x-goog-api-key header (never in the URL), and returns a clean extraction', async () => {
    const f = vi.fn(async () => geminiReply(model));
    const ex = await requestExtraction(PHOTO, { currency: 'CLP', lang: 'es', fetchImpl: f });
    expect(ex.items[0]).toMatchObject({ materialId: 'cement_bag', unitPrice: 4990 });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe(`${GEMINI_BASE}/gemini-flash-lite-latest:generateContent`);
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent');
    expect(url).not.toMatch(/[?&]key=/);
    expect(init.headers['x-goog-api-key']).toBe(TEST_KEY);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('omit'); // no cookies of ours travel to Google
    const body = JSON.parse(init.body);
    expect(Object.keys(body).sort()).toEqual(['contents', 'generationConfig', 'systemInstruction']);
    expect(body).toEqual(JSON.parse(JSON.stringify(buildGeminiRequest({ mime: 'image/jpeg', data: PHOTO.split(',')[1], currency: 'CLP', model: 'gemini-flash-lite-latest', kind: 'invoice', today: '' }))));
    expect(body.contents[0].parts[1].inlineData).toEqual({ mimeType: 'image/jpeg', data: PHOTO.split(',')[1] });
    expect(JSON.stringify(body)).not.toContain(TEST_KEY); // the key is only in the URL, never in the payload
  });

  it('without a key NOTHING is sent: the call stops with the stable code "no_key" (the queue keeps the photo)', async () => {
    clearGeminiKey();
    const f = vi.fn(async () => geminiReply(model));
    expect(await code(f)).toBe('no_key');
    expect(f).not.toHaveBeenCalled();
    expect(await code(f, { apiKey: TEST_KEY })).toBe('no-error'); // an explicit key still works
  });

  it('maps every failure to a stable code the UI translates', async () => {
    expect(await code(async () => geminiError(400, 'API key not valid. Please pass a valid API key.', 'INVALID_ARGUMENT'))).toBe('bad_key');
    expect(await code(async () => geminiError(403, 'denied', 'PERMISSION_DENIED'))).toBe('bad_key');
    expect(await code(async () => geminiError(401))).toBe('bad_key');
    expect(await code(async () => geminiError(400, 'Request contains an invalid argument.', 'INVALID_ARGUMENT'))).toBe('upstream');
    expect(await code(async () => geminiError(429, 'quota', 'RESOURCE_EXHAUSTED'))).toBe('rate_limited');
    expect(await code(async () => geminiError(413))).toBe('too_large');
    expect(await code(async () => geminiError(503))).toBe('upstream');
    expect(await code(async () => geminiError(500))).toBe('upstream');
    expect(await code(async () => ({ ok: true, status: 200, json: async () => { throw new Error('html'); } }))).toBe('upstream');
    expect(await code(async () => { throw new TypeError('offline'); })).toBe('network');
    expect(await code(async () => geminiReply({ isInvoice: false, items: [] }))).toBe('not_invoice');
    expect(await code(async () => geminiReply({ items: [] }))).toBe('unreadable');
    expect(await code(async () => geminiReply({ isInvoice: true, items: [] }))).toBe('unreadable');
    expect(await code(async () => geminiReply({ isInvoice: true, items: [{ materialId: 'cement_bag' }] }))).toBe('unreadable'); // no usable price
    expect(await code(async () => geminiReply('sin datos'))).toBe('unreadable');
    expect(await code(async () => ({ ok: true, status: 200, json: async () => ({ promptFeedback: { blockReason: 'SAFETY' } }) }))).toBe('unreadable');
    await expect(requestExtraction('x', { fetchImpl: async () => geminiReply(model) })).rejects.toMatchObject({ code: 'bad_image' }); // not a jpeg / png / webp data URL
  });

  it('a model that is gone or overloaded falls back to the next one; a rejected key does not', async () => {
    const f = vi.fn(async (url) => (url.includes('gemini-flash-lite-latest') ? geminiError(503) : geminiReply(model)));
    expect((await requestExtraction(PHOTO, { fetchImpl: f })).items).toHaveLength(1);
    expect(f.mock.calls.map((c) => c[0].split(':generateContent')[0].split('/').pop())).toEqual(['gemini-flash-lite-latest', 'gemini-flash-latest']);
    const quota = vi.fn(async (url) => (url.includes('lite') ? geminiError(429) : geminiReply(model)));
    expect((await requestExtraction(PHOTO, { fetchImpl: quota })).items).toHaveLength(1);
    const denied = vi.fn(async () => geminiError(403));
    expect(await code(denied)).toBe('bad_key');
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it('can be cancelled', async () => {
    const ctl = new AbortController();
    const f = vi.fn((_u, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))));
    const p = requestExtraction(PHOTO, { fetchImpl: f, signal: ctl.signal }).catch((e) => e.code);
    ctl.abort();
    expect(await p).toBe('cancelled');
  });

  it('every error code has a message in six languages', () => {
    for (const l of LANGS) {
      for (const c of ERROR_CODES.filter((x) => x !== 'cancelled')) expect(DICT[l][`inv.err.${c}`], `${l}:${c}`).toBeTruthy();
      expect(DICT[l]['inv.err.photo']).toBeTruthy();
    }
  });
});

describe('invoice photo compression (receipts need more detail than evidence photos)', () => {
  const canvas = () => ({ width: 0, height: 0, getContext: () => ({ fillRect() {}, drawImage() {} }), toDataURL: () => `data:image/jpeg;base64,${'A'.repeat(1000)}` });
  it('limits the longest side to 1600 px and returns a JPEG data URL', async () => {
    const out = await compressInvoiceImage({ type: 'image/jpeg', size: 1000 }, { decode: async () => ({ source: {}, width: 4000, height: 3000, close() {} }), makeCanvas: canvas });
    expect(Math.max(out.width, out.height)).toBe(INVOICE_LIMITS.maxSide);
    expect(out.dataUrl).toMatch(/^data:image\/jpeg;base64,/);
  });
  it('rejects non-images and absurd inputs', async () => {
    await expect(compressInvoiceImage({ type: 'application/pdf', size: 10 })).rejects.toBeInstanceOf(PhotoError);
    await expect(compressInvoiceImage({ type: 'image/jpeg', size: 999_999_999 })).rejects.toMatchObject({ code: 'size' });
    await expect(compressInvoiceImage(null)).rejects.toMatchObject({ code: 'type' });
  });
});

describe('PRO gate (simulated): nobody is PRO unless the development switch was used', () => {
  it('isPro is false by default; the switch is a local flag', () => {
    localStorage.clear();
    expect(isPro()).toBe(false);
    setSimulatedPro(true);
    expect(localStorage.getItem(SIM_PRO_KEY)).toBe('1');
    expect(isPro()).toBe(true);
    setSimulatedPro(false);
    expect(isPro()).toBe(false);
    localStorage.setItem(SIM_PRO_KEY, 'yes');
    expect(isPro()).toBe(false); // only the exact flag counts
    localStorage.clear();
  });
  it('production builds can never be PRO through the flag (guarded by import.meta.env.DEV)', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(`${process.cwd()}/src/lib/pro.js`, 'utf8');
    expect(src).toMatch(/if \(!import\.meta\.env\.DEV\) return false;/);
    expect(fs.readFileSync(`${process.cwd()}/src/components/ProPaywall.jsx`, 'utf8')).toMatch(/import\.meta\.env\.DEV && \(/);
  });
});
