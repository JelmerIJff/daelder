import { describe, expect, it } from 'vitest';
import { type JournalLineDraft, isBalanced } from './journal';
import { MAX_DOCUMENT_LINE_COUNT, StatedVatError, buildPurchaseEntry } from './postings';
import {
  type ParsedExtraction,
  type PurchaseLineDraft,
  archivedCodeWarnings,
  atRateOf,
  choosableCode,
  codeForCountry,
  importOfGoodsWarning,
  isImportOfGoods,
  decimalToCents,
  emptyExtraction,
  isConvertedVat,
  lowRateCodeFor,
  lowRateNote,
  matchSupplier,
  parseExtraction,
  percentToBps,
  proposePurchase,
  purchaseTotals,
  purchaseVatDate,
  purchaseWarnings,
  rememberedDefaults,
  reverseChargeCodeFor,
  statedVatText,
  toEuroCents,
} from './purchase';
import { STANDARD_VAT_CODES } from './seed-data';
import { type VatCodeDef, vatCodeMap } from './vat';
import { sumByRubric } from './vat-report';

const codes = vatCodeMap(STANDARD_VAT_CODES);
const accounts = { creditors: 'CRED', vatPayable: 'BTW_TB', vatReceivable: 'BTW_TV' };
const proposalAccounts = { fallbackExpense: 'KOSTEN', prepayment: 'VOORUIT' };

type Row = [account: string, amount: number, rubric: string | null, component: string | null];
const rows = (lines: JournalLineDraft[]): Row[] => lines.map((l) => [l.accountId, l.amountCents, l.vatRubric ?? null, l.vatComponent ?? null]);

/** A valid API answer; tests override parts of it. Invented supplier data, never from fixtures/. */
function apiAnswer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    document_type: 'invoice',
    supplier: { name: 'Voorbeeld Hosting B.V.', vat_id: 'NL000099998B57', kvk_number: '12345678', country_code: 'NL', iban: 'NL91ABNA0417164300' },
    invoice_number: 'F-2026-001',
    invoice_date: '2026-03-02',
    delivery_date: null,
    due_date: '2026-03-16',
    currency: 'EUR',
    total_amount: '121.00',
    amount_due: null,
    vat_lines: [{ rate_percent: '21', base_amount: '100.00', vat_amount: '21.00' }],
    vat_treatment: 'charged',
    supply_type: 'services',
    customer_details_on_document: true,
    description: 'Hosting maart',
    ...overrides,
  };
}

function parsed(overrides: Record<string, unknown> = {}): ParsedExtraction {
  const r = parseExtraction(apiAnswer(overrides));
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

function book(lines: readonly PurchaseLineDraft[]): JournalLineDraft[] {
  return buildPurchaseEntry({ kind: 'invoice', lines, codes, accounts });
}

describe('decimal text to cents (API output is never a float)', () => {
  it.each([
    ['0', 0],
    ['121.00', 12100],
    ['1249.95', 124995],
    ['-5.25', -525],
    ['0.5', 50],
    ['99999999.99', 9999999999],
  ])('%s', (text, cents) => expect(decimalToCents(text)).toBe(cents));

  it.each(['1,50', '1.234,56', '1.999', '', ' 12', 'abc', '12.', '.5', '1e3', 'NaN'])('rejects %j', (text) => {
    expect(() => decimalToCents(text)).toThrow();
  });

  it.each([
    ['21', 2100],
    ['21.00', 2100],
    ['9', 900],
    ['5.5', 550],
    ['0', 0],
  ])('percentage %s is %d basis points', (text, bps) => expect(percentToBps(text)).toBe(bps));
});

describe('the Zod schema of the extraction', () => {
  it('accepts a complete answer and converts amounts to cents', () => {
    const r = parseExtraction(apiAnswer());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({ totalCents: 12100, amountDueCents: null, vatLines: [{ rateBps: 2100, baseCents: 10000, vatCents: 2100 }], currency: 'EUR' });
    expect(r.value.supplier.vatId).toBe('NL000099998B57');
  });

  it.each(['currency', 'total_amount', 'vat_lines', 'vat_treatment', 'supplier', 'customer_details_on_document'])('refuses a missing field: %s', (field) => {
    const answer = apiAnswer();
    delete answer[field];
    const r = parseExtraction(answer);
    expect(r.ok).toBe(false);
  });

  it('refuses a missing nested field', () => {
    const r = parseExtraction(apiAnswer({ supplier: { name: 'X', vat_id: null, kvk_number: null, country_code: 'NL' } }));
    expect(r.ok).toBe(false);
  });

  it('refuses extra fields, top level and nested', () => {
    expect(parseExtraction(apiAnswer({ confidence: 0.9 })).ok).toBe(false);
    expect(parseExtraction(apiAnswer({ vat_lines: [{ rate_percent: '21', base_amount: '100.00', vat_amount: '21.00', note: 'x' }] })).ok).toBe(false);
  });

  it('refuses amounts as numbers or in Dutch notation, unknown enums and invalid dates', () => {
    expect(parseExtraction(apiAnswer({ total_amount: 121 })).ok).toBe(false);
    expect(parseExtraction(apiAnswer({ total_amount: '121,00' })).ok).toBe(false);
    expect(parseExtraction(apiAnswer({ vat_treatment: 'maybe' })).ok).toBe(false);
    expect(parseExtraction(apiAnswer({ invoice_date: '2026-02-30' })).ok).toBe(false);
    expect(parseExtraction(apiAnswer({ currency: 'euro' })).ok).toBe(false);
  });

  it('a refused answer is a failure with a message, never a partial value', () => {
    const r = parseExtraction({ ...apiAnswer(), total_amount: 'veel' });
    expect(r).toEqual({ ok: false, error: expect.stringContaining('total_amount') });
    expect('value' in r).toBe(false);
  });

  it('refuses non-objects', () => {
    expect(parseExtraction(null).ok).toBe(false);
    expect(parseExtraction('{"a":1}').ok).toBe(false);
  });
});

describe('proposal: VAT code per treatment and the journal entry it books (PLAN.md 7)', () => {
  const propose = (overrides: Record<string, unknown>, remembered: Parameters<typeof proposePurchase>[0]['remembered'] = null) =>
    proposePurchase({ extraction: parsed(overrides), remembered, codes, accounts: proposalAccounts });

  it('21%: D cost 100, D VAT receivable 21 (5b), C creditors 121', () => {
    const p = propose({});
    expect(p.lines).toEqual([{ description: 'Hosting maart', accountId: 'KOSTEN', vatCode: 'I21', amountCents: 10000, vatCents: 2100 }]);
    expect(rows(book(p.lines))).toEqual([
      ['KOSTEN', 10000, null, null],
      ['BTW_TV', 2100, '5b', 'vat'],
      ['CRED', -12100, null, null],
    ]);
    expect(p.warnings).toEqual([]);
  });

  it('two rates on one receipt: one line per rate, VAT as stated', () => {
    const p = propose({
      document_type: 'receipt',
      total_amount: '34.55',
      vat_lines: [
        { rate_percent: '21', base_amount: '10.00', vat_amount: '2.10' },
        { rate_percent: '9', base_amount: '20.60', vat_amount: '1.85' },
      ],
    });
    expect(p.lines.map((l) => [l.vatCode, l.amountCents, l.vatCents])).toEqual([
      ['I21', 1000, 210],
      ['I9', 2060, 185],
    ]);
    const entry = book(p.lines);
    expect(rows(entry)).toEqual([
      ['KOSTEN', 1000, null, null],
      ['KOSTEN', 2060, null, null],
      ['BTW_TV', 210, '5b', 'vat'],
      ['BTW_TV', 185, '5b', 'vat'],
      ['CRED', -3455, null, null],
    ]);
    expect(isBalanced(entry)).toBe(true);
  });

  it('EU service, reverse charged: 4b base and VAT, 5b deduction', () => {
    const p = propose({
      supplier: { name: 'Beispiel GmbH', vat_id: 'DE123456789', kvk_number: null, country_code: 'DE', iban: null },
      total_amount: '100.00',
      vat_lines: [{ rate_percent: '0', base_amount: '100.00', vat_amount: '0.00' }],
      vat_treatment: 'reverse_charge',
      supply_type: 'services',
    });
    expect(p.lines).toMatchObject([{ vatCode: 'IEUD', amountCents: 10000 }]);
    expect(p.lines[0]!.vatCents).toBeUndefined();
    expect(rows(book(p.lines))).toEqual([
      ['KOSTEN', 10000, '4b', 'base'],
      ['BTW_TV', 2100, '5b', 'vat'],
      ['BTW_TB', -2100, '4b', 'vat'],
      ['CRED', -10000, null, null],
    ]);
  });

  it('EU goods (intracommunautaire levering, 0% on the invoice): IEUG', () => {
    const p = propose({
      supplier: { name: 'Exemple SARL', vat_id: 'FR12345678901', kvk_number: null, country_code: 'FR', iban: null },
      total_amount: '1249.95',
      vat_lines: [{ rate_percent: '0', base_amount: '1249.95', vat_amount: '0.00' }],
      vat_treatment: 'intra_community',
      supply_type: 'goods',
    });
    expect(p.lines).toMatchObject([{ vatCode: 'IEUG', amountCents: 124995 }]);
    expect(rows(book(p.lines))).toEqual([
      ['KOSTEN', 124995, '4b', 'base'],
      ['BTW_TV', 26249, '5b', 'vat'],
      ['BTW_TB', -26249, '4b', 'vat'],
      ['CRED', -124995, null, null],
    ]);
  });

  it('service from outside the EU: IBEUD, rubric 4a', () => {
    const p = propose({
      supplier: { name: 'Example Inc.', vat_id: null, kvk_number: null, country_code: 'US', iban: null },
      total_amount: '50.00',
      vat_lines: [],
      vat_treatment: 'none',
      supply_type: 'services',
    });
    expect(p.lines).toMatchObject([{ vatCode: 'IBEUD', amountCents: 5000 }]);
    expect(rows(book(p.lines))).toEqual([
      ['KOSTEN', 5000, '4a', 'base'],
      ['BTW_TV', 1050, '5b', 'vat'],
      ['BTW_TB', -1050, '4a', 'vat'],
      ['CRED', -5000, null, null],
    ]);
  });

  it.each([
    ['service', 'services', 'none', 'IEUD'],
    ['service, reverse charged', 'services', 'reverse_charge', 'IEUD'],
    ['goods', 'goods', 'intra_community', 'IEUG'],
  ])('Monaco counts as France (B244), %s: rubric 4b', (_, supplyType, treatment, vatCode) => {
    const p = propose({
      supplier: { name: 'Exemple SAM', vat_id: 'FR12345678901', kvk_number: null, country_code: 'MC', iban: null },
      total_amount: '50.00',
      vat_lines: [],
      vat_treatment: treatment,
      supply_type: supplyType,
    });
    expect(p.lines).toMatchObject([{ vatCode, amountCents: 5000 }]);
    expect(p.warnings).toEqual([]);
    expect(rows(book(p.lines))).toEqual([
      ['KOSTEN', 5000, '4b', 'base'],
      ['BTW_TV', 1050, '5b', 'vat'],
      ['BTW_TB', -1050, '4b', 'vat'],
      ['CRED', -5000, null, null],
    ]);
  });

  describe('reverse charge when the document does not name the country of the supplier (B275)', () => {
    const reverse = (vatId: string | null, countryCode: string | null, contactCountryCode?: string | null, over: Record<string, unknown> = {}) => {
      const p = proposePurchase({
        extraction: parsed({
          supplier: { name: 'Voorbeeld', vat_id: vatId, kvk_number: null, country_code: countryCode, iban: null },
          total_amount: '100.00',
          vat_lines: [],
          vat_treatment: 'reverse_charge',
          ...over,
        }),
        remembered: null,
        contactCountryCode,
        codes,
        accounts: proposalAccounts,
      });
      return [p.lines[0]!.vatCode, ...p.warnings.map((w) => w.code)];
    };

    it.each<[string, string | null, string | null, string | null, string[]]>([
      ['the country on the document first', 'DE123456789', 'US', 'NL', ['IBEUD']],
      ['then the prefix of the VAT id', 'NL123456789B01', null, 'DE', ['IVERL']],
      ['an EU prefix', 'DE123456789', null, 'NL', ['IEUD']],
      ['Greece writes EL', 'EL123456789', null, null, ['IEUD']],
      ['a prefix outside the EU', 'CHE123456789', null, null, ['IBEUD']],
      ['then the contact', null, null, 'US', ['IBEUD']],
      ['a Dutch contact, with a warning: a contact without a country is Dutch too', null, null, 'NL', ['IVERL', 'supplier_country_assumed']],
      ['a Swiss id with MWST behind it', 'CHE-123.456.789 MWST', null, null, ['IBEUD']],
      ['Northern Ireland is outside the EU for services', 'XI123456789', null, null, ['IBEUD']],
      ['and a contact in the Netherlands does not change that', 'XI123456789', null, 'NL', ['IBEUD']],
      ['an id that cannot be right says nothing', 'DEHALLO', null, null, ['IEUD', 'supplier_country_unknown']],
      ['nothing known: the EU code with a warning', null, null, null, ['IEUD', 'supplier_country_unknown']],
    ])('%s', (_, vatId, countryCode, contact, expected) => expect(reverse(vatId, countryCode, contact)).toEqual(expected));

    it('names the three rubrics and the codes as the screen shows them', () => {
      const p = propose({ supplier: { name: 'Voorbeeld', vat_id: null, kvk_number: null, country_code: null, iban: null }, total_amount: '100.00', vat_lines: [], vat_treatment: 'reverse_charge' });
      expect(p.warnings).toEqual([
        {
          code: 'supplier_country_unknown',
          message:
            'Het land van de leverancier is niet bekend. Daelder stelt btw verlegd uit een ander EU-land voor (rubriek 4b). Komt de leverancier van buiten de EU, kies dan de code IBEUD - Inkoop diensten buiten EU, btw verlegd (rubriek 4a); uit Nederland, de code IVERL - Inkoop, btw verlegd (binnenland) (rubriek 2a).',
        },
      ]);
    });

    it('Northern Ireland is in the EU for goods, also with the United Kingdom as the country', () => {
      for (const [countryCode, contact] of [[null, null], [null, 'GB'], ['GB', null]] as const) {
        expect(reverse('XI123456789', countryCode, contact, { supply_type: 'goods' })).toEqual(['IEUG']);
      }
      expect(reverse('GB123456789', 'GB', null, { supply_type: 'goods' })).toEqual(['IGEEN', 'import_of_goods']);
    });

    it('a document without VAT counts as reverse charged when the VAT id or the contact says the supplier is abroad', () => {
      const none = { vat_treatment: 'none' };
      expect(reverse('DE123456789', null, null, none)).toEqual(['IEUD']);
      expect(reverse(null, null, 'US', none)).toEqual(['IBEUD']);
      expect(reverse(null, 'IE', 'NL', none)).toEqual(['IEUD']);
      // Nothing known, or only the Netherlands: a Dutch document without VAT.
      expect(reverse(null, null, null, none)).toEqual(['IGEEN']);
      expect(reverse(null, null, 'NL', none)).toEqual(['IGEEN']);
      expect(reverse('NL123456789B01', null, 'DE', none)).toEqual(['IGEEN']);
    });

    it('says that the Netherlands is the country of the contact, and names the other two codes', () => {
      const from = (supply_type: 'services' | 'goods') =>
        proposePurchase({ extraction: parsed({ supplier: { name: 'Voorbeeld', vat_id: null, kvk_number: null, country_code: null, iban: null }, total_amount: '100.00', vat_lines: [], vat_treatment: 'reverse_charge', supply_type }), remembered: null, contactCountryCode: 'NL', codes, accounts: proposalAccounts }).warnings;
      expect(from('services')).toEqual([
        {
          code: 'supplier_country_assumed',
          message:
            'Het stuk zegt niet uit welk land de leverancier komt. Daelder gaat uit van Nederland, het land bij de relatie, en stelt btw verlegd binnen Nederland voor (rubriek 2a). Een relatie waarbij geen land is ingevuld staat ook op Nederland. Komt de leverancier uit een ander EU-land, kies dan de code IEUD - Inkoop diensten EU, btw verlegd (rubriek 4b); van buiten de EU, kies dan de code IBEUD - Inkoop diensten buiten EU, btw verlegd (rubriek 4a). Pas dan ook het land van de relatie aan.',
        },
      ]);
      expect(from('goods')[0]!.message).toContain('kies dan de code IEUG - Inkoop goederen EU (rubriek 4b); van buiten de EU, dan is het invoer: kies dan de code IGEEN - Inkoop zonder aftrekbare btw, of met een vergunning artikel 23 de code IINV - Invoer goederen buiten EU, vergunning artikel 23 (rubriek 4a). Pas dan ook het land van de relatie aan.');
    });

    it('goods from outside the EU have no code: they are imported', () => {
      const p = propose({ supplier: { name: 'Voorbeeld', vat_id: null, kvk_number: null, country_code: null, iban: null }, total_amount: '100.00', vat_lines: [], vat_treatment: 'reverse_charge', supply_type: 'goods' });
      expect(p.lines).toMatchObject([{ vatCode: 'IEUG' }]);
      expect(p.warnings[0]!.message).toContain('Komt de leverancier van buiten de EU, dan is het invoer: kies dan de code IGEEN - Inkoop zonder aftrekbare btw, of met een vergunning artikel 23 de code IINV - Invoer goederen buiten EU, vergunning artikel 23 (rubriek 4a); uit Nederland, kies dan de code IVERL');
    });

    it('a document that says it is from another EU country needs no country', () => {
      expect(reverse(null, null, 'NL', { vat_treatment: 'intra_community', supply_type: 'goods' })).toEqual(['IEUG']);
    });
  });

  describe('reverse charge at the low rate (B285)', () => {
    const abroad = { supplier: { name: 'Voorbeeld', vat_id: 'DE123456789', kvk_number: null, country_code: 'DE', iban: null }, total_amount: '100.00', vat_lines: [], vat_treatment: 'reverse_charge' };

    it.each([
      ['IVERL9', '2a'],
      ['IEUD9', '4b'],
      ['IEUG9', '4b'],
      ['IBEUD9', '4a'],
    ] as const)('%s: the base and the VAT in %s, and the VAT in 5b', (vatCode, rubric) => {
      const entry = book([{ accountId: 'KOSTEN', amountCents: 10000, vatCode }]);
      expect(rows(entry)).toEqual([
        ['KOSTEN', 10000, rubric, 'base'],
        ['BTW_TV', 900, '5b', 'vat'],
        ['BTW_TB', -900, rubric, 'vat'],
        ['CRED', -10000, null, null],
      ]);
    });

    it('both rates are together in one rubric', () => {
      const r = sumByRubric(book([{ accountId: 'KOSTEN', amountCents: 10000, vatCode: 'IEUD' }, { accountId: 'KOSTEN', amountCents: 20000, vatCode: 'IEUD9' }]));
      expect(r.rubrics['4b']).toEqual({ baseCents: 30000, vatCents: 2100 + 1800 });
      expect(r).toMatchObject({ due5aCents: 3900, input5bCents: 3900, totalCents: 0 });
    });

    it('the proposal keeps 21%, without a warning', () => {
      const p = propose(abroad);
      expect(p.lines).toMatchObject([{ vatCode: 'IEUD' }]);
      expect(p.warnings).toEqual([]);
    });

    it('a supplier that was booked at the low rate keeps it', () => {
      const p = proposePurchase({ extraction: parsed(abroad), remembered: { accountId: 'KOSTEN', vatCode: 'IEUD9' }, codes, accounts: proposalAccounts });
      expect(p.lines).toMatchObject([{ vatCode: 'IEUD9', amountCents: 10000 }]);
    });

    it('says which code is there for 9%, once per code', () => {
      const text = 'Bij btw-code IEUD rekent Daelder met 21% btw. Het stuk zegt meestal niet welk tarief geldt. Geldt in Nederland 9% voor wat je hebt gekocht, kies dan IEUD9 - Inkoop diensten EU, btw verlegd 9%.';
      expect(lowRateNote(['IEUD'], codes)).toBe(text);
      expect(lowRateNote(['IEUD', 'IGEEN', 'IEUD'], codes)).toBe(text);
      expect(lowRateNote(['IEUD', 'IVERL'], codes)).toContain('IVERL9 - ');
      for (const none of [[], ['I21'], ['IGEEN'], ['IEUD9'], ['?']]) expect(lowRateNote(none, codes)).toBeNull();
    });

    it('finds the code of the same kind, also one that the user made, and never one for the other kind', () => {
      for (const c of ['IVERL', 'IEUD', 'IEUG', 'IBEUD', 'IINV']) expect(lowRateCodeFor(c, codes)?.code).toBe(`${c}9`);
      const without = (...gone: string[]) => STANDARD_VAT_CODES.filter((c) => !gone.includes(c.code));
      const own: VatCodeDef = { ...codes.get('IEUD9')!, code: 'LAAG', name: 'EU laag' };
      expect(lowRateCodeFor('IEUD', vatCodeMap([...without('IEUD9'), own]))?.code).toBe('LAAG');
      expect(lowRateCodeFor('IEUD', vatCodeMap(without('IEUD9')))).toBeNull();
      expect(lowRateCodeFor('IBEUD', vatCodeMap(without('IBEUD9')))).toBeNull();
      // Books from before 0.5.0 have IBEUD on the invoice date; it is a service all the same (B166).
      const old = without('IBEUD9').map((c) => (c.code === 'IBEUD' ? { ...c, periodBasis: 'invoice_date' as const } : c));
      expect(lowRateCodeFor('IBEUD', vatCodeMap([...old, { ...codes.get('IBEUD9')!, code: 'LAAG' }]))?.code).toBe('LAAG');
    });

    describe('the proposal is a code at 21%, whatever the order of the codes', () => {
      const from = (country_code: string, supply_type: string) => ({ ...abroad, supplier: { ...abroad.supplier, vat_id: null, country_code }, supply_type });
      const both = (changed: readonly VatCodeDef[], ...own: VatCodeDef[]) => [vatCodeMap([...changed, ...own]), vatCodeMap([...own, ...changed])];
      const change = (code: string, over: Partial<VatCodeDef>) => STANDARD_VAT_CODES.map((c) => (c.code === code ? { ...c, ...over } : c));
      const proposed = (map: ReadonlyMap<string, VatCodeDef>, a: Record<string, unknown>) => proposePurchase({ extraction: parsed(a), remembered: null, codes: map, accounts: proposalAccounts }).lines[0]!.vatCode;
      const own = (like: string, code: string, over: Partial<VatCodeDef> = {}): VatCodeDef => ({ ...codes.get(like)!, code, name: code, ...over });

      it('another code of the user at 21% when the standard one has the low rate', () => {
        for (const map of both(change('IEUD', { rateBps: 900 }), own('IEUD', 'EUD21'), own('IEUD', 'XEUD21'))) {
          expect(proposed(map, from('DE', 'services'))).toBe('EUD21');
          expect(lowRateNote(['EUD21'], map)).toContain('kies dan IEUD9 - ');
          expect(proposed(map, from('DE', 'goods'))).toBe('IEUG');
        }
      });

      it('the name of a code says nothing about import', () => {
        for (const map of both(change('IBEUD', { name: 'Import diensten buiten EU' }), own('IBEUD', 'BEU21'))) {
          expect(proposed(map, from('US', 'services'))).toBe('IBEUD');
          expect(lowRateCodeFor('IBEUD', map)?.code).toBe('IBEUD9');
          expect(importOfGoodsWarning(map).message).toContain('kies dan de code IINV - ');
        }
        for (const map of both(change('IBEUD', { name: 'Import diensten buiten EU', rateBps: 900 }), own('IBEUD', 'BEU21'))) expect(proposed(map, from('US', 'services'))).toBe('BEU21');
      });

      it('without any at 21% the one at 9%, and then there is nothing to say about the rate', () => {
        for (const map of both(change('IEUD', { rateBps: 900 }))) {
          const code = proposed(map, from('DE', 'services'));
          expect(map.get(code)).toMatchObject({ baseRubric: '4b', rateBps: 900, periodBasis: 'delivery_date' });
          expect(lowRateNote([code], map)).toBeNull();
        }
      });
    });

    it('a code at 21% that is archived still says which one there is for 9%', () => {
      const offered = (...archived: string[]) => vatCodeMap(STANDARD_VAT_CODES.filter((c) => !archived.includes(c.code)));
      expect(lowRateNote(['IEUD'], codes, offered('IEUD'))).toBe(lowRateNote(['IEUD'], codes));
      expect(lowRateNote(['IEUD'], codes, offered('IEUD'))).toContain('kies dan IEUD9 - ');
      expect(lowRateNote(['IEUD'], codes, offered('IEUD9'))).toBeNull();
    });

    it('another country of the supplier keeps the rate of the line', () => {
      expect(atRateOf('IEUD9', 'IBEUD', codes)).toBe('IBEUD9');
      expect(atRateOf('IEUD', 'IBEUD', codes)).toBe('IBEUD');
      // Without a code at 9% it is the one at 21%.
      expect(atRateOf('IEUD9', 'IBEUD', vatCodeMap(STANDARD_VAT_CODES.filter((c) => c.code !== 'IBEUD9')))).toBe('IBEUD');
    });
  });

  describe('goods from outside the EU (B286)', () => {
    const goods = { supplier: { name: 'Voorbeeld', vat_id: null, kvk_number: null, country_code: 'US', iban: null }, total_amount: '100.00', vat_lines: [], vat_treatment: 'none', supply_type: 'goods' };

    it('are proposed without VAT, and the warning names both ways', () => {
      const p = propose(goods);
      expect(p.lines).toMatchObject([{ vatCode: 'IGEEN', amountCents: 10000 }]);
      expect(p.warnings).toEqual([
        {
          code: 'import_of_goods',
          message:
            'Dit zijn goederen van buiten de EU: dat is invoer. Heb je een vergunning artikel 23, kies dan de code IINV - Invoer goederen buiten EU, vergunning artikel 23 (rubriek 4a), of bij een tarief van 9% de code IINV9 - Invoer goederen buiten EU 9%, vergunning artikel 23. ' +
            'Vul dan als leverdatum de dag van invoer in, de datum op het invoerdocument: de btw valt in het kwartaal van die dag. ' +
            'De btw gaat over de douanewaarde op de invoeraangifte, met de invoerrechten en de kosten tot de plaats van bestemming, zoals vervoer en verzekering. Is dat meer dan deze factuur, voeg dan een regel toe met het verschil en dezelfde code voor invoer, en op dezelfde rekening een regel met hetzelfde bedrag met een min ervoor met de code IGEEN - Inkoop zonder aftrekbare btw. Zo blijft wat je de leverancier betaalt het bedrag van de factuur. ' +
            'Zonder die vergunning betaal je de btw aan de douane of de vervoerder en boek je deze factuur zonder btw, met de code IGEEN - Inkoop zonder aftrekbare btw. De btw trek je af met de factuur van de vervoerder of het invoerdocument. ' +
            'Boek haar daar met twee regels op dezelfde rekening: het bedrag waarover de btw is berekend met de code I21 - Inkoop 21%, of bij een tarief van 9% met de code I9 - Inkoop 9%, en hetzelfde bedrag met een min ervoor met de code IGEEN - Inkoop zonder aftrekbare btw. Zo blijft alleen de btw over.',
        },
      ]);
    });

    it('the warning names the codes of the administration, and describes one that is archived or missing', () => {
      const message = (offered: readonly VatCodeDef[]) => importOfGoodsWarning(vatCodeMap(offered)).message;
      const without = (...gone: string[]) => STANDARD_VAT_CODES.filter((c) => !gone.includes(c.code));
      // Codes of the user that do the same, by box and rate.
      const own = message([
        ...without('I21', 'I9', 'IINV', 'IINV9'),
        { ...codes.get('I21')!, code: 'HOOG', name: 'Inkoop hoog' },
        { ...codes.get('I9')!, code: 'LAAG', name: 'Inkoop laag' },
        { ...codes.get('IINV')!, name: 'Import met vergunning' },
      ]);
      expect(own).toContain('kies dan de code IINV - Import met vergunning (rubriek 4a), of bij een tarief van 9% een code voor invoer met dat tarief.');
      expect(own).toContain('met de code HOOG - Inkoop hoog, of bij een tarief van 9% met de code LAAG - Inkoop laag, en');
      const none = message(without('I21', 'I9', 'IINV', 'IINV9'));
      expect(none).toContain('kies dan een code voor invoer in rubriek 4a en 5b, of bij een tarief van 9% een code voor invoer met dat tarief.');
      expect(none).toContain('met een code voor inkoop met 21% aftrekbare btw, of bij een tarief van 9% met een code voor inkoop met 9% aftrekbare btw, en');
      for (const gone of ['I21', 'I9', 'IINV']) expect(none).not.toMatch(new RegExp(`\\b${gone}`));
      // Only the one at 9% is there: it is not named for 21%.
      expect(message(without('IINV'))).toContain('kies dan een code voor invoer in rubriek 4a en 5b, of bij een tarief van 9% de code IINV9 - ');
      // A code of the user from before, with the same abbreviation, can count on the invoice date: nothing about the day of import then.
      expect(message([...without('IINV', 'IINV9'), { ...codes.get('IINV')!, periodBasis: 'invoice_date' }])).not.toContain('de dag van invoer');
    });

    it('a proposal names only codes that can be chosen (B275)', () => {
      const supplier = { name: 'Voorbeeld', vat_id: null, kvk_number: null, country_code: null, iban: null };
      const warning = (a: object, ...archived: string[]) =>
        proposePurchase({ extraction: parsed({ ...goods, ...a }), remembered: null, codes, offered: vatCodeMap(STANDARD_VAT_CODES.filter((c) => !archived.includes(c.code))), accounts: proposalAccounts }).warnings[0]!.message;
      expect(warning({}, 'IINV', 'IINV9', 'I21')).not.toMatch(/IINV|I21/);
      const unknown = warning({ supplier, vat_treatment: 'reverse_charge', supply_type: 'services' }, 'IBEUD', 'IVERL');
      expect(unknown).not.toMatch(/IBEUD|IVERL/);
      expect(unknown).toContain('kies dan een code voor verlegde btw van buiten de EU (rubriek 4a); uit Nederland, een code voor verlegde btw binnen Nederland (rubriek 2a).');
    });

    it('the code for a country follows the same rule as the proposal (B275)', () => {
      const of = (country: string | null, isGoods: boolean) => codeForCountry(country, isGoods, codes);
      expect(['US', 'GB', 'XI', 'DE', 'NL', null].map((c) => of(c, true))).toEqual(['IGEEN', 'IGEEN', 'IEUG', 'IEUG', 'IVERL', 'IEUG']);
      expect(['US', 'GB', 'XI', 'DE', 'NL', null].map((c) => of(c, false))).toEqual(['IBEUD', 'IBEUD', 'IBEUD', 'IEUD', 'IVERL', 'IEUD']);
      expect(['US', 'XI', 'DE', 'NL', null].map((c) => isImportOfGoods(c, true))).toEqual([true, false, false, false, false]);
      expect(isImportOfGoods('US', false)).toBe(false);
    });

    it('with a permit the VAT counts on the day of import, and without that day on the invoice date (article 23 paragraph 2)', () => {
      const on = (deliveryDate: string | null, vatCodes: string[], creditNote = false) => purchaseVatDate({ invoiceDate: '2026-03-28', deliveryDate, vatCodes, codes, creditNote });
      for (const c of ['IINV', 'IINV9']) {
        expect(on('2026-04-03', [c])).toBe('2026-04-03');
        expect(on('2026-04-03', [c, 'IGEEN'])).toBe('2026-04-03');
        expect(on(null, [c])).toBe('2026-03-28');
      }
      expect(() => on('2026-04-03', ['IINV', 'I21'])).toThrow(/invoer.*afwijkende leverdatum.*splits het stuk/i);
    });

    it('a remembered code is used for the same box and kind only', () => {
      const proposed = (vatCode: string, country_code: string, supply_type: string, vat_treatment = 'reverse_charge') => {
        const p = proposePurchase({ extraction: parsed({ ...goods, supplier: { ...goods.supplier, country_code }, supply_type, vat_treatment }), remembered: { accountId: 'KOSTEN', vatCode }, codes, accounts: proposalAccounts });
        expect(p.lines).toMatchObject([{ accountId: 'KOSTEN', amountCents: 10000 }]);
        return [p.lines[0]!.vatCode, ...p.warnings.map((w) => w.code)];
      };
      // Import with a permit: for goods from outside the EU, with the warning that names the day of import, and for nothing else.
      for (const code of ['IINV', 'IINV9']) {
        for (const treatment of ['none', 'reverse_charge']) expect(proposed(code, 'US', 'goods', treatment)).toEqual([code, 'import_of_goods']);
        expect(proposed(code, 'US', 'services')).toEqual(['IBEUD']);
        expect(proposed(code, 'US', 'unknown')).toEqual(['IBEUD']);
        expect(proposed(code, 'DE', 'goods')).toEqual(['IEUG']);
        expect(proposed(code, 'NL', 'goods')).toEqual(['IVERL']);
      }
      expect(proposed('IBEUD', 'US', 'goods')).toEqual(['IGEEN', 'import_of_goods']);
      expect(proposed('IGEEN', 'US', 'goods')).toEqual(['IGEEN', 'import_of_goods']);
      // The low rate of the same kind (B285), and no other kind when the document says which it is.
      expect(proposed('IEUG9', 'DE', 'goods')).toEqual(['IEUG9']);
      expect(proposed('IEUD9', 'DE', 'goods')).toEqual(['IEUG']);
      expect(proposed('IEUG9', 'DE', 'services')).toEqual(['IEUD']);
      expect(proposed('IBEUD9', 'DE', 'services')).toEqual(['IEUD']);
      expect(proposed('IVERL9', 'NL', 'goods')).toEqual(['IVERL9']);
      // A document that does not say it: what the supplier was booked with decides.
      for (const supply of ['unknown', 'mixed']) expect(proposed('IEUG9', 'DE', supply)).toEqual(['IEUG9']);
    });

    it('with a permit the VAT goes over the customs value, and the supplier gets the amount of the invoice (Wet OB article 19)', () => {
      const lines: PurchaseLineDraft[] = [
        { accountId: 'KOSTEN', amountCents: 100000, vatCode: 'IINV' },
        { accountId: 'KOSTEN', amountCents: 10000, vatCode: 'IINV' },
        { accountId: 'KOSTEN', amountCents: -10000, vatCode: 'IGEEN' },
      ];
      expect(purchaseTotals(lines, codes)).toEqual({ subtotalCents: 100000, vatCents: 0, totalCents: 100000 });
      const entry = book(lines);
      expect(isBalanced(entry)).toBe(true);
      const on = (account: string) => entry.filter((l) => l.accountId === account).reduce((a, l) => a + l.amountCents, 0);
      expect(['KOSTEN', 'BTW_TV', 'BTW_TB', 'CRED'].map(on)).toEqual([100000, 23100, -23100, -100000]);
      const r = sumByRubric(entry);
      expect(r.rubrics['4a']).toEqual({ baseCents: 110000, vatCents: 23100 });
      expect(r).toMatchObject({ due5aCents: 23100, input5bCents: 23100, totalCents: 0 });
    });

    it('a code for import does not take the place of the one for services', () => {
      expect(reverseChargeCodeFor('US', false, vatCodeMap([codes.get('IINV')!, ...STANDARD_VAT_CODES]))).toBe('IBEUD');
      expect(reverseChargeCodeFor('US', false, vatCodeMap(STANDARD_VAT_CODES.filter((c) => !c.code.startsWith('IBEUD'))))).toBeNull();
    });

    it.each([['IINV', 2100], ['IINV9', 900]] as const)('with a permit, %s declares the VAT in 4a and deducts it in 5b', (vatCode, vat) => {
      const r = sumByRubric(book([{ accountId: 'KOSTEN', amountCents: 10000, vatCode }]));
      expect(r.rubrics['4a']).toEqual({ baseCents: 10000, vatCents: vat });
      expect(r).toMatchObject({ due5aCents: vat, input5bCents: vat, totalCents: 0 });
    });

    it('without one, two lines on the document of the carrier leave its VAT only: in 5b, without costs', () => {
      const lines: PurchaseLineDraft[] = [
        { accountId: 'VRACHT', amountCents: 5000, vatCode: 'I21', vatCents: 1050 },
        { accountId: 'KOSTEN', amountCents: 100003, vatCode: 'I21', vatCents: 21001 },
        { accountId: 'KOSTEN', amountCents: -100003, vatCode: 'IGEEN' },
      ];
      expect(purchaseTotals(lines, codes)).toEqual({ subtotalCents: 5000, vatCents: 22051, totalCents: 27051 });
      const entry = book(lines);
      expect(isBalanced(entry)).toBe(true);
      const on = (account: string) => entry.filter((l) => l.accountId === account).reduce((a, l) => a + l.amountCents, 0);
      expect(['VRACHT', 'KOSTEN', 'BTW_TV', 'BTW_TB', 'CRED'].map(on)).toEqual([5000, 0, 22051, 0, -27051]);
      const r = sumByRubric(entry);
      expect(Object.entries(r.rubrics).filter(([, v]) => v.baseCents !== 0 || v.vatCents !== 0).map(([k]) => k)).toEqual(['5b']);
      expect(r).toMatchObject({ due5aCents: 0, input5bCents: 22051 });
    });

    it('from the day without returns nothing of this is offered (B270)', () => {
      const p = proposePurchase({ extraction: parsed(goods), remembered: null, codes, accounts: proposalAccounts, vatPeriod: 'none' });
      expect(p.lines).toMatchObject([{ vatCode: 'IGEEN' }]);
      expect(p.warnings.map((w) => w.code)).not.toContain('import_of_goods');
    });
  });

  it('no VAT (Dutch supplier, exempt or no VAT): gross on costs, no rubric', () => {
    const p = propose({ total_amount: '35.00', vat_lines: [], vat_treatment: 'none' });
    expect(p.lines).toMatchObject([{ vatCode: 'IGEEN', amountCents: 3500 }]);
    expect(rows(book(p.lines))).toEqual([
      ['KOSTEN', 3500, null, null],
      ['CRED', -3500, null, null],
    ]);
  });

  it('foreign VAT is not deductible: gross on costs with IGEEN (B19)', () => {
    const p = propose({
      supplier: { name: 'Exemple SA', vat_id: 'BE0123456789', kvk_number: null, country_code: 'BE', iban: null },
      total_amount: '121.00',
      vat_lines: [{ rate_percent: '21', base_amount: '100.00', vat_amount: '21.00' }],
      vat_treatment: 'foreign_vat',
    });
    expect(p.lines).toEqual([{ description: 'Hosting maart', accountId: 'KOSTEN', vatCode: 'IGEEN', amountCents: 12100 }]);
    expect(p.warnings.map((w) => w.code)).toContain('foreign_vat');
  });

  it('invoice with a settled prepayment: the prepayment is credited, creditors get the amount due', () => {
    const p = propose({
      total_amount: '36.91',
      amount_due: '31.66',
      vat_lines: [{ rate_percent: '21', base_amount: '30.50', vat_amount: '6.41' }],
    });
    expect(p.lines).toEqual([
      { description: 'Hosting maart', accountId: 'KOSTEN', vatCode: 'I21', amountCents: 3050, vatCents: 641 },
      { description: 'Verrekende vooruitbetaling', accountId: 'VOORUIT', vatCode: 'IGEEN', amountCents: -525 },
    ]);
    expect(rows(book(p.lines))).toEqual([
      ['KOSTEN', 3050, null, null],
      ['VOORUIT', -525, null, null],
      ['BTW_TV', 641, '5b', 'vat'],
      ['CRED', -3166, null, null],
    ]);
    expect(p.warnings.map((w) => w.code)).toEqual(['prepayment_settled']);
    expect(purchaseTotals(p.lines, codes)).toEqual({ subtotalCents: 2525, vatCents: 641, totalCents: 3166 });
  });

  it('a credit note gets negative lines and debits creditors', () => {
    const p = propose({ document_type: 'credit_note', total_amount: '121.00' });
    expect(p.lines).toMatchObject([{ vatCode: 'I21', amountCents: -10000, vatCents: -2100 }]);
    expect(rows(book(p.lines))).toEqual([
      ['KOSTEN', -10000, null, null],
      ['BTW_TV', -2100, '5b', 'vat'],
      ['CRED', 12100, null, null],
    ]);
  });

  it('warns when the stated amounts do not add up to the total', () => {
    const p = propose({ total_amount: '125.00' });
    expect(p.warnings).toContainEqual({ code: 'totals_mismatch', message: expect.stringContaining('EUR 4,00') });
  });

  it.each([
    ['VAT rounded per line by the supplier: 4 x 12.50, 4 x 2.63', '60.52', '50.00', '10.52', 'EUR 0,02'],
    ['misread VAT', '65.00', '50.00', '15.00', 'EUR 4,50'],
  ])('VAT outside the rounding margin gives a warning, not an error: %s', (_, total, base, vat, difference) => {
    const p = propose({ total_amount: total, vat_lines: [{ rate_percent: '21', base_amount: base, vat_amount: vat }] });
    expect(p.lines).toMatchObject([{ vatCode: 'I21', amountCents: decimalToCents(base), vatCents: decimalToCents(vat) }]);
    expect(p.warnings).toEqual([{ code: 'totals_mismatch', message: expect.stringContaining('Controleer de btw') }]);
    expect(p.warnings[0]!.message).toContain(`een verschil van ${difference}.`);
    // The reader gives totals per rate, so a line stands for one line of the document until the user says otherwise.
    expect(p.lines[0]!.documentLineCount).toBeUndefined();
    expect(() => book(p.lines)).toThrow(StatedVatError);
  });

  it('a line that stands for four lines of the document takes VAT rounded per line, but not a misread amount (B243)', () => {
    const lines = (vatCents: number, documentLineCount?: number) => [{ accountId: 'KOSTEN', vatCode: 'I21', amountCents: 5000, vatCents, ...(documentLineCount ? { documentLineCount } : {}) }];
    expect(rows(book(lines(1052, 4)))).toEqual([
      ['KOSTEN', 5000, null, null],
      ['BTW_TV', 1052, '5b', 'vat'],
      ['CRED', -6052, null, null],
    ]);
    expect(purchaseTotals(lines(1052, 4), codes)).toEqual({ subtotalCents: 5000, vatCents: 1052, totalCents: 6052 });
    expect(rows(book(lines(1052, 3)))).toContainEqual(['BTW_TV', 1052, '5b', 'vat']);
    for (const count of [1, 2]) expect(() => book(lines(1052, count)), String(count)).toThrow(StatedVatError);
    // EUR 15,00 where EUR 10,50 is right: no count explains that.
    for (const count of [4, 450, MAX_DOCUMENT_LINE_COUNT]) expect(() => book(lines(1500, count)), String(count)).toThrow(StatedVatError);
  });

  it('says what the difference is, and to count the lines only when rounding can explain it (B243)', () => {
    const message = (vatCents: number, others = 0) => {
      const line = { accountId: 'KOSTEN', vatCode: 'I21', amountCents: 5000 };
      try {
        purchaseTotals([{ ...line, vatCents }, ...Array.from({ length: others }, () => ({ ...line, vatCents: 1050 }))], codes);
      } catch (e) {
        return statedVatText(e as StatedVatError);
      }
    };
    expect(message(1052)).toBe(
      'Het btw-bedrag wijkt meer af dan een afrondingsverschil. Bij btw-code I21 staat EUR 10,52 op het stuk en is EUR 10,50 berekend: een verschil van EUR 0,02. Controleer de btw. Rondt de leverancier de btw per regel af, vul dan in hoeveel regels van het stuk bij dit tarief horen.',
    );
    // What 500 lines can explain at 21%, for every line of the code.
    expect(message(1050 + 303)).toContain('per regel');
    expect(message(1050 + 304)).not.toContain('per regel');
    expect(message(1500)).toMatch(/verschil van EUR 4,50\. Controleer de btw\.$/);
    expect(message(1050 + 606, 1)).toContain('per regel');
    expect(message(1050 + 607, 1)).not.toContain('per regel');
  });

  const statedVatMessage = (lines: PurchaseLineDraft[], options?: { converted: boolean }) => {
    try {
      purchaseTotals(lines, codes);
    } catch (e) {
      return statedVatText(e as StatedVatError, options);
    }
  };

  it('asks for the VAT on all lines of a code when only some have it', () => {
    const line = { description: '', accountId: 'KOSTEN', vatCode: 'I21', amountCents: 1000 };
    expect(statedVatMessage([{ ...line, vatCents: 210 }, line])).toBe('Vul de btw in bij alle regels met btw-code I21, of bij geen.');
  });

  it('says of a document in another currency that the euro amount is converted', () => {
    const lines = [{ description: '', accountId: 'KOSTEN', vatCode: 'I21', amountCents: 5000, vatCents: 1500 }];
    expect(statedVatMessage(lines, { converted: true })).toContain('Bij btw-code I21 is EUR 15,00 ingevuld en is EUR 10,50 berekend');
    expect(statedVatMessage(lines, { converted: false })).toContain('Bij btw-code I21 staat EUR 15,00 op het stuk en is EUR 10,50 berekend');
  });

  it('an unknown rate under "charged" falls back to IGEEN with a warning', () => {
    const p = propose({ vat_lines: [{ rate_percent: '19', base_amount: '100.00', vat_amount: '19.00' }], total_amount: '119.00' });
    expect(p.lines).toMatchObject([{ vatCode: 'IGEEN', amountCents: 11900 }]);
    expect(p.warnings.map((w) => w.code)).toContain('unknown_rate');
  });

  it('an empty extraction gives one empty line on the fallback account', () => {
    const p = proposePurchase({ extraction: emptyExtraction(), remembered: null, codes, accounts: proposalAccounts });
    expect(p.lines).toEqual([{ description: '', accountId: 'KOSTEN', vatCode: 'I21', amountCents: 0 }]);
  });
});

describe('an archived code in the proposal (B298)', () => {
  const own = (code: string, from: string, over: Partial<VatCodeDef> = {}): VatCodeDef => ({ ...codes.get(from)!, code, name: `Eigen ${code}`, ...over });
  /** The codes with these added, and the ones to choose from without the archived ones. */
  const list = (archived: readonly string[], more: readonly VatCodeDef[] = []) => {
    const all = vatCodeMap([...STANDARD_VAT_CODES, ...more]);
    return { codes: all, offered: new Map([...all].filter(([code]) => !archived.includes(code))) };
  };
  const instead = (code: string, l: ReturnType<typeof list>) => choosableCode(code, l.codes, l.offered);

  it('gives way to a code to choose that does the same', () => {
    expect(instead('I21', list(['I21'], [own('INK21', 'I21')]))).toBe('INK21');
    // The first by its abbreviation, so the order of the codes does not matter.
    expect(instead('I21', list(['I21'], [own('ZINK', 'I21'), own('AINK', 'I21')]))).toBe('AINK');
    expect(instead('I21', list(['I21', 'AINK'], [own('ZINK', 'I21'), own('AINK', 'I21')]))).toBe('ZINK');
  });

  it('stays when it can be chosen, or when no code does the same', () => {
    expect(instead('I21', list([], [own('INK21', 'I21')]))).toBe('I21');
    expect(instead('I21', list(['I21']))).toBe('I21');
    for (const over of [{ rateBps: 900 }, { mechanism: 'none', deductionRubric: null, rateBps: 0 }, { periodBasis: 'delivery_date' }] as Partial<VatCodeDef>[]) {
      expect(instead('I21', list(['I21'], [own('INK', 'I21', over)])), JSON.stringify(over)).toBe('I21');
    }
    expect(instead('IVERL', list(['IVERL']))).toBe('IVERL');
  });

  it('a service from outside the EU never becomes an import, or the other way around (B286)', () => {
    expect(instead('IBEUD', list(['IBEUD']))).toBe('IBEUD');
    expect(instead('IINV', list(['IINV']))).toBe('IINV');
    expect(instead('IBEUD', list(['IBEUD'], [own('BUITEN', 'IBEUD')]))).toBe('BUITEN');
  });

  it('is replaced on the lines of a proposal, with the amounts as they were', () => {
    const { codes: all, offered } = list(['I21', 'IEUD'], [own('INK21', 'I21'), own('DIENST', 'IEUD')]);
    const propose = (overrides: Record<string, unknown>, remembered: Parameters<typeof proposePurchase>[0]['remembered'] = null) =>
      proposePurchase({ extraction: parsed(overrides), remembered, codes: all, offered, accounts: proposalAccounts });
    expect(propose({})).toMatchObject({ lines: [{ vatCode: 'INK21', amountCents: 10000, vatCents: 2100 }], warnings: [] });
    const abroad = { supplier: { name: 'B', vat_id: 'DE1', kvk_number: null, country_code: 'DE', iban: null }, vat_treatment: 'reverse_charge', vat_lines: [], total_amount: '10.00' };
    expect(propose(abroad).lines).toMatchObject([{ vatCode: 'DIENST' }]);
    expect(propose(abroad, { accountId: 'SOFTWARE', vatCode: 'IEUD' }).lines).toMatchObject([{ accountId: 'SOFTWARE', vatCode: 'DIENST' }]);
  });

  it('has a warning with what to do, once per code', () => {
    const message = 'Btw-code I21 is gearchiveerd. Kies een andere btw-code, of maak het archiveren ongedaan bij Instellingen, Btw-codes.';
    expect(archivedCodeWarnings(['I21', 'I9', 'I21'], list(['I21']).offered)).toEqual([{ code: 'archived_vat_code', message }]);
    expect(archivedCodeWarnings(['I21'], codes)).toEqual([]);
  });
});

describe('the remembered category per supplier', () => {
  it('the second receipt of a supplier gets the remembered account', () => {
    const p = proposePurchase({ extraction: parsed({}), remembered: { accountId: 'SOFTWARE', vatCode: 'I21' }, codes, accounts: proposalAccounts });
    expect(p.lines[0]).toMatchObject({ accountId: 'SOFTWARE', vatCode: 'I21' });
  });

  it('a remembered account without deduction wins over the rate on the receipt (horeca, B20)', () => {
    const p = proposePurchase({
      extraction: parsed({ document_type: 'receipt', total_amount: '10.90', vat_lines: [{ rate_percent: '9', base_amount: '10.00', vat_amount: '0.90' }] }),
      remembered: { accountId: 'ETEN', vatCode: 'IGEEN', accountVatCode: 'IGEEN' },
      codes,
      accounts: proposalAccounts,
    });
    expect(p.lines).toEqual([{ description: 'Hosting maart', accountId: 'ETEN', vatCode: 'IGEEN', amountCents: 1090 }]);
  });

  it('a supplier once booked without VAT does not lose the deduction on a later invoice with VAT', () => {
    const p = proposePurchase({ extraction: parsed({}), remembered: { accountId: 'HOSTING', vatCode: 'IGEEN', accountVatCode: 'I21' }, codes, accounts: proposalAccounts });
    expect(p.lines).toMatchObject([{ accountId: 'HOSTING', vatCode: 'I21', amountCents: 10000, vatCents: 2100 }]);
  });

  it('a remembered reverse charge code decides between EU goods and EU services', () => {
    const p = proposePurchase({
      extraction: parsed({ supplier: { name: 'B', vat_id: 'DE1', kvk_number: null, country_code: 'DE', iban: null }, vat_treatment: 'reverse_charge', supply_type: 'unknown', vat_lines: [], total_amount: '10.00' }),
      remembered: { accountId: 'SOFTWARE', vatCode: 'IEUG' },
      codes,
      accounts: proposalAccounts,
    });
    expect(p.lines[0]).toMatchObject({ vatCode: 'IEUG' });
  });

  it('a remembered charged code does not override the rate on the document', () => {
    const p = proposePurchase({
      extraction: parsed({ vat_lines: [{ rate_percent: '9', base_amount: '100.00', vat_amount: '9.00' }], total_amount: '109.00' }),
      remembered: { accountId: 'BOEKEN', vatCode: 'I21' },
      codes,
      accounts: proposalAccounts,
    });
    expect(p.lines[0]).toMatchObject({ accountId: 'BOEKEN', vatCode: 'I9' });
  });

  it('remembers the account and code of the largest category line', () => {
    expect(
      rememberedDefaults([
        { accountId: 'A', vatCode: 'I21', amountCents: 500, isCategory: true },
        { accountId: 'B', vatCode: 'I9', amountCents: -2000, isCategory: true },
        { accountId: 'VOORUIT', vatCode: 'IGEEN', amountCents: -9000, isCategory: false },
      ]),
    ).toEqual({ accountId: 'B', vatCode: 'I9' });
    expect(rememberedDefaults([{ accountId: 'VOORUIT', vatCode: 'IGEEN', amountCents: -9000, isCategory: false }])).toBeNull();
  });
});

describe('simplified invoice over EUR 100 (B18)', () => {
  it('warns for a receipt above EUR 100 incl. VAT without customer details, and only then', () => {
    expect(purchaseWarnings({ totalCents: 12535, customerDetailsOnDocument: false }).map((w) => w.code)).toEqual(['simplified_invoice_over_limit']);
    expect(purchaseWarnings({ totalCents: 10000, customerDetailsOnDocument: false })).toEqual([]);
    expect(purchaseWarnings({ totalCents: 12535, customerDetailsOnDocument: true })).toEqual([]);
    expect(purchaseWarnings({ totalCents: -12535, customerDetailsOnDocument: false }).map((w) => w.code)).toEqual(['simplified_invoice_over_limit']);
    expect(purchaseWarnings({ totalCents: 12535, customerDetailsOnDocument: null })).toEqual([]);
  });

  it('is part of the proposal', () => {
    const p = proposePurchase({
      extraction: parsed({ document_type: 'receipt', customer_details_on_document: false, total_amount: '125.35', vat_lines: [{ rate_percent: '9', base_amount: '115.00', vat_amount: '10.35' }] }),
      remembered: null,
      codes,
      accounts: proposalAccounts,
    });
    expect(p.warnings.map((w) => w.code)).toEqual(['simplified_invoice_over_limit']);
  });
});

describe('foreign currency', () => {
  it('converts with the ECB quote (foreign units per euro, times 10^6), half away from zero', () => {
    expect(toEuroCents(10850, 1_085_000)).toBe(10000);
    expect(toEuroCents(10000, 1_085_000)).toBe(9217);
    expect(toEuroCents(-10000, 1_085_000)).toBe(-9217);
    expect(toEuroCents(1, 2_000_000)).toBe(1);
    expect(() => toEuroCents(100, 0)).toThrow();
  });

  it('tells VAT that was converted from the document apart from VAT that was typed in', () => {
    const read = [{ vatCents: 2100 }, { vatCents: 450 }];
    expect(isConvertedVat(1935, read, 1_085_000)).toBe(true);
    expect(isConvertedVat(-415, read, 1_085_000)).toBe(true);
    expect(isConvertedVat(1936, read, 1_085_000)).toBe(false);
    expect(isConvertedVat(1935, read, 1_100_000)).toBe(false);
    expect(isConvertedVat(null, read, 1_085_000)).toBe(false);
    expect(isConvertedVat(2100, read, null)).toBe(false);
  });

  it('a USD invoice of a non-EU service: proposal in USD, booked in euro after conversion', () => {
    const p = proposePurchase({
      extraction: parsed({ supplier: { name: 'Example Inc.', vat_id: null, kvk_number: null, country_code: 'US', iban: null }, currency: 'USD', total_amount: '108.50', vat_lines: [], vat_treatment: 'none' }),
      remembered: null,
      codes,
      accounts: proposalAccounts,
    });
    expect(p.currency).toBe('USD');
    expect(p.lines).toMatchObject([{ vatCode: 'IBEUD', amountCents: 10850 }]);
    expect(p.warnings.map((w) => w.code)).toContain('foreign_currency');
    const euro = p.lines.map((l) => ({ ...l, amountCents: toEuroCents(l.amountCents, 1_085_000) }));
    expect(rows(book(euro))).toEqual([
      ['KOSTEN', 10000, '4a', 'base'],
      ['BTW_TV', 2100, '5b', 'vat'],
      ['BTW_TB', -2100, '4a', 'vat'],
      ['CRED', -10000, null, null],
    ]);
  });
});

describe('VAT date of a purchase document', () => {
  it('services from outside the EU too, also with the code of an older administration (B166)', () => {
    const old = new Map([...codes, ['IBEUD', { ...codes.get('IBEUD')!, periodBasis: 'invoice_date' as const }]]);
    const date = (vatCodes: string[], creditNote = false) => purchaseVatDate({ invoiceDate: '2026-04-02', deliveryDate: '2026-03-31', vatCodes, codes: old, creditNote });
    expect(date(['IBEUD'])).toBe('2026-03-31');
    expect(date(['IVERL'])).toBe('2026-04-02');
    // A line without VAT belongs to no VAT period.
    expect([date(['IBEUD', 'IGEEN']), date(['IGEEN'])]).toEqual(['2026-03-31', '2026-04-02']);
    // A credit note counts in the period it was issued in (B167).
    expect(date(['IBEUD'], true)).toBe('2026-04-02');
  });

  it('EU services use the delivery date (B166), others the invoice date', () => {
    expect(purchaseVatDate({ invoiceDate: '2026-04-02', deliveryDate: '2026-03-31', vatCodes: ['IEUD'], codes })).toBe('2026-03-31');
    expect(purchaseVatDate({ invoiceDate: '2026-04-02', deliveryDate: '2026-03-31', vatCodes: ['I21'], codes })).toBe('2026-04-02');
    expect(purchaseVatDate({ invoiceDate: '2026-04-02', deliveryDate: null, vatCodes: ['IEUD'], codes })).toBe('2026-04-02');
    expect(() => purchaseVatDate({ invoiceDate: '2026-04-02', deliveryDate: '2026-03-31', vatCodes: ['IEUD', 'I21'], codes })).toThrow();
  });
});

describe('matching the supplier to a contact', () => {
  const contacts = [
    { id: 'c1', companyName: 'Voorbeeld Hosting B.V.', vatId: 'NL000099998B57', kvkNumber: null },
    { id: 'c2', companyName: 'Boekhandel De Letter', vatId: null, kvkNumber: '87654321' },
    { id: 'c3', companyName: 'Exemple SARL', vatId: null, kvkNumber: null },
  ];
  const supplier = (s: Partial<ParsedExtraction['supplier']>): ParsedExtraction['supplier'] => ({ name: null, vatId: null, kvkNumber: null, countryCode: null, iban: null, ...s });

  it('on VAT id, ignoring spaces, dots and case', () => {
    expect(matchSupplier(supplier({ vatId: 'nl 0000.99998.b57', name: 'Iets anders' }), contacts)).toEqual({ contactId: 'c1', matchedOn: 'vat_id' });
  });
  it('on KVK number', () => {
    expect(matchSupplier(supplier({ kvkNumber: '8765 4321' }), contacts)).toEqual({ contactId: 'c2', matchedOn: 'kvk_number' });
  });
  it('on name without legal form and punctuation', () => {
    expect(matchSupplier(supplier({ name: 'EXEMPLE S.A.R.L.' }), contacts)).toEqual({ contactId: 'c3', matchedOn: 'name' });
    expect(matchSupplier(supplier({ name: 'voorbeeld hosting bv' }), contacts)).toEqual({ contactId: 'c1', matchedOn: 'name' });
  });
  it('null without a match', () => {
    expect(matchSupplier(supplier({ name: 'Onbekend' }), contacts)).toBeNull();
    expect(matchSupplier(supplier({}), contacts)).toBeNull();
  });
});
