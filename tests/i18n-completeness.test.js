// Guardian of the FINAL merged dictionary that t(key) reads (src/lib/dict.js: base + dict2 + dict_p1..p11, per language).
// Complements tests/i18n.test.js (same key sets, non-empty values, equal {placeholders}, long copies of Spanish) with:
// per-language diagnostics, type checks, malformed-brace detection, one interpolation convention, orphan keys and a hard
// ceiling on values that silently equal the Spanish text.
import { describe, it, expect } from 'vitest';
import { DICT, LANG_CODES } from '../src/lib/dict.js';

const LANGS = ['es', 'en', 'it', 'pt', 'fr', 'de'];
const OTHERS = LANGS.filter((l) => l !== 'es');
const esKeys = Object.keys(DICT.es);
const TOKEN = /\{\w+\}/g; // the only convention of the repo: t() replaces `{name}` (src/lib/i18n.jsx)
const tokens = (s) => (String(s).match(TOKEN) || []).sort();

// A translation may legitimately equal the Spanish text (units "m2", "cm", brand, cognates). Each language has an EXACT ceiling of
// such values; the keys company.taxId.* are excluded because dict.js reuses the Spanish set on purpose (legal national terms).
// Sprint 2B audit of pt (143) and it (58): every remaining copy is a unit/symbol/format ("m2", "30×30 cm", "{name} {rate}%"), the brand
// ("CUBRAX", "CUBRAX PRO", the Japadigital credit baked into the Spanish logo), or a word that is genuinely identical in that language
// (cognates such as "Cliente", "Total", "Material", "Saldo", "Tipo", "Editar"; pt-BR menu term "Ajustes" used by 9 pt texts; loanword "Ticket").
// TODO(Sprint 2B, en/fr/de): the same audit is still pending for these three languages.
const MAX_SAME_AS_ES = { en: 47, it: 58, pt: 143, fr: 31, de: 23 };
// Languages with missing keys would get an exact ceiling here. Today every language is complete, so the rule is strict (see below).
const MAX_MISSING = {};

describe('i18n completeness (merged dictionary)', () => {
  it('exposes the six languages and the Spanish source is not empty', () => {
    expect([...LANG_CODES].sort()).toEqual([...LANGS].sort());
    expect(Object.keys(DICT).sort()).toEqual([...LANGS].sort());
    expect(esKeys.length).toBeGreaterThan(1000);
  });

  for (const lang of LANGS) {
    describe(lang, () => {
      const dict = DICT[lang];

      it('every value is a non-empty string', () => {
        const bad = Object.keys(dict).filter((k) => typeof dict[k] !== 'string' || dict[k].trim() === '');
        expect(bad).toEqual([]);
      });

      it('every placeholder of es survives intact, with no extra ones and no stray braces', () => {
        const broken = esKeys.filter((k) => typeof dict[k] === 'string' && tokens(dict[k]).join() !== tokens(DICT.es[k]).join());
        expect(broken).toEqual([]);
        const stray = Object.keys(dict).filter((k) => /[{}]/.test(String(dict[k]).replace(TOKEN, '')));
        expect(stray).toEqual([]);
      });

      it('uses no other interpolation convention ({{x}}, %s, %d)', () => {
        const foreign = Object.keys(dict).filter((k) => /\{\{|\}\}|%[sd]|%\d\$[sd]/.test(String(dict[k])));
        expect(foreign).toEqual([]);
      });

      it('has no orphan keys (present here, absent in es)', () => {
        expect(Object.keys(dict).filter((k) => !(k in DICT.es))).toEqual([]);
      });
    });
  }

  describe('completeness vs es', () => {
    for (const lang of OTHERS) {
      it(`${lang}: missing keys do not exceed the ceiling`, () => {
        const missing = esKeys.filter((k) => !(k in DICT[lang]));
        if (lang in MAX_MISSING) expect(missing.length, `${lang} missing: ${missing.slice(0, 20).join(', ')}`).toBeLessThanOrEqual(MAX_MISSING[lang]);
        else expect(missing).toEqual([]); // complete today: not one key may fall back to Spanish
      });
    }
  });

  describe('silent fallback to Spanish text', () => {
    for (const lang of OTHERS) {
      it(`${lang}: values equal to the Spanish text stay at or below ${MAX_SAME_AS_ES[lang]}`, () => {
        const same = esKeys.filter((k) => !k.startsWith('company.taxId.') && DICT[lang][k] === DICT.es[k]);
        expect(same.length, `${lang} copies of es: ${same.slice(0, 20).join(', ')}`).toBeLessThanOrEqual(MAX_SAME_AS_ES[lang]);
      });
    }
  });
});
