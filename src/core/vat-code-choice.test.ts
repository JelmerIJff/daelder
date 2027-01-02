import { describe, expect, it } from 'vitest';
import { STANDARD_VAT_CODES } from './seed-data';
import type { VatCodeDef } from './vat';
import { accountVatDirection, archivedDirectVatText, archivedProductCodeNotices, archivedRuleCodeText, defaultSalesCode, directVatNote, directVatOfAccount, directVatOfRule } from './vat-code-choice';

type Code = VatCodeDef & { id: string; archived: boolean };
const codes = (archived: readonly string[] = [], more: readonly Code[] = []): Code[] => [...STANDARD_VAT_CODES.map((c) => ({ ...c, id: `id-${c.code}`, archived: archived.includes(c.code) })), ...more];
const always = () => true;
const never = () => false;

describe('the code of a sales line that has none (B297)', () => {
  const all = { product: 'id-V9', contact: 'id-VEUD', account: 'id-V0' };
  const code = (list: readonly Code[], defaults: Parameters<typeof defaultSalesCode>[1], takesVat: (c: Code) => boolean = always) => defaultSalesCode(list, defaults, takesVat)?.code ?? null;

  it.each<[string, Parameters<typeof defaultSalesCode>[1], string]>([
    ['the product first', all, 'V9'],
    ['then the contact', { ...all, product: null }, 'VEUD'],
    ['then the revenue account', { account: 'id-V0' }, 'V0'],
    ['and V21 without any of them', {}, 'V21'],
  ])('takes %s', (_name, defaults, expected) => {
    expect(code(codes(), defaults)).toBe(expected);
  });

  it('skips an archived code, a purchase code and a code that is not there', () => {
    expect(code(codes(['V9']), all)).toBe('VEUD');
    expect(code(codes(['V9', 'VEUD']), all)).toBe('V0');
    expect(code(codes(['V9', 'VEUD', 'V0']), all)).toBe('V21');
    expect(code(codes(), { product: 'id-I21', contact: 'gone', account: 'id-V9' })).toBe('V9');
  });

  it('gives none when nothing is left, so that the line asks for one', () => {
    expect(code(codes(['V21']), {})).toBeNull();
    expect(code(codes(['V9', 'V21']), { product: 'id-V9' })).toBeNull();
    expect(code(STANDARD_VAT_CODES.filter((c) => c.code !== 'V21').map((c) => ({ ...c, id: c.code, archived: false })), {})).toBeNull();
  });

  it('takes the code without VAT on a date without returns, whatever the defaults are (B270)', () => {
    expect(code(codes(), all, never)).toBe('VGEEN');
    expect(code(codes(['V21']), all, never)).toBe('VGEEN');
    expect(code(codes(), { contact: 'id-VVRIJ' }, never)).toBe('VVRIJ');
  });

  it('keeps a code that brings the VAT to a day with returns (B270)', () => {
    expect(code(codes(), all, (c) => c.code === 'VEUD')).toBe('VEUD');
  });
});

describe('a product with an archived code on a draft (B298)', () => {
  const line = (name: string, productCode: string, lineCode: string | null) => ({ product: { name, vatCodeId: `id-${productCode}` }, vatCodeId: lineCode === null ? '' : `id-${lineCode}` });

  it('says which code the line has instead', () => {
    expect(archivedProductCodeNotices([line('Workshop', 'V9', 'V21')], codes(['V9']))).toEqual(['De btw-code V9 van Workshop is gearchiveerd. Op de regel staat nu V21.']);
  });

  it('asks for a code when the line has none', () => {
    expect(archivedProductCodeNotices([line('Workshop', 'V9', null)], codes(['V9', 'V21']))).toEqual(['De btw-code V9 van Workshop is gearchiveerd. Kies een btw-code op de regel.']);
  });

  it('says it once per product and code, and nothing where there is nothing to say', () => {
    const list = codes(['V9']);
    expect(archivedProductCodeNotices([line('Workshop', 'V9', 'V21'), line('Workshop', 'V9', 'V21')], list)).toHaveLength(1);
    // The line still has the archived code, from before it was archived (B239).
    expect(archivedProductCodeNotices([line('Workshop', 'V9', 'V9'), line('Advies', 'V21', 'V0'), { product: null, vatCodeId: 'id-V21' }], list)).toEqual([]);
  });
});

describe('the VAT field of a direct booking (B298)', () => {
  const list = codes(['I21']).filter((c) => c.code !== 'VEUD');
  const empty = { vatCodeId: '', archived: null };
  const ofRule = { vatCodeId: null, archived: { code: 'I21', from: 'rule' } } as const;
  const ofAccount = { vatCodeId: null, archived: { code: 'I21', from: 'account' } } as const;

  it('takes the code of a rule, and asks for a choice when that one is archived', () => {
    expect(directVatOfRule('id-I9', list, 'purchase')).toEqual({ vatCodeId: 'id-I9', archived: null });
    expect(directVatOfRule('id-I21', list, 'purchase')).toEqual(ofRule);
    expect(directVatOfRule(null, list, 'purchase')).toEqual(empty);
  });

  it('asks for a choice when the code of the rule is not one to choose here', () => {
    // Refused in a direct booking (B245), and a sales code for money that goes out.
    expect(directVatOfRule('id-VEUD', list, 'sales')).toEqual({ vatCodeId: null, archived: null });
    expect(directVatOfRule('id-V21', list, 'purchase')).toEqual({ vatCodeId: null, archived: null });
  });

  it('takes the code of an account, and asks for a choice when that one is archived', () => {
    expect(directVatOfAccount(empty, 'id-I9', list, 'purchase')).toEqual({ vatCodeId: 'id-I9', archived: null });
    expect(directVatOfAccount(empty, 'id-I21', list, 'purchase')).toEqual(ofAccount);
    for (const [id, direction] of [[null, 'purchase'], ['id-I9', 'sales'], ['id-I21', null]] as const) {
      expect(directVatOfAccount({ vatCodeId: 'id-I9', archived: null }, id, list, direction), `${id} ${direction}`).toEqual(empty);
    }
  });

  it('asks for a choice when the code of the account is refused in a direct booking (B245), and says why', () => {
    const waits = directVatOfAccount(empty, 'id-VEUD', list, 'sales');
    expect(waits).toEqual({ vatCodeId: null, archived: null, refusedOfAccount: 'id-VEUD' });
    const refused = codes([]).filter((c) => c.code === 'VEUD');
    expect(directVatNote(waits, refused, 'in')).toMatch(/^Btw-code VEUD vraagt het btw-id van de klant, en een banktransactie heeft geen klant\. Maak een verkoopfactuur/);
    expect(directVatNote(waits, refused, 'out')).toContain('Maak een creditfactuur');
    expect(directVatNote(ofAccount, refused, 'in')).toBe(archivedDirectVatText(ofAccount.archived));
    expect(directVatNote(empty, refused, 'in')).toBeUndefined();
    // It goes with the account that brought it.
    expect(directVatOfAccount(waits, null, list, 'sales')).toEqual(empty);
  });

  it('is without VAT for an account that takes no VAT code, whatever it was before', () => {
    for (const before of [ofRule, ofAccount, { vatCodeId: null, archived: null }, { vatCodeId: 'id-I9', archived: null }]) {
      for (const id of [null, 'id-I21', 'id-VEUD']) expect(directVatOfAccount(before, id, list, null), `${JSON.stringify(before)} ${id}`).toEqual(empty);
    }
    expect((['revenue', 'expense', 'asset', 'liability', 'equity'] as const).map(accountVatDirection)).toEqual(['sales', 'purchase', 'purchase', null, null]);
  });

  it('keeps asking about the code of the rule until an account or a person brings another', () => {
    expect(directVatOfAccount(ofRule, null, list, 'purchase')).toEqual(ofRule);
    expect(directVatOfAccount({ vatCodeId: null, archived: null }, null, list, 'purchase')).toEqual({ vatCodeId: null, archived: null });
    expect(directVatOfAccount(ofRule, 'id-I9', list, 'purchase')).toEqual({ vatCodeId: 'id-I9', archived: null });
    // What the account before this one brought goes with it.
    expect(directVatOfAccount(ofAccount, null, list, 'purchase')).toEqual(empty);
  });

  it('says whose code it is', () => {
    expect(archivedDirectVatText({ code: 'I21', from: 'rule' })).toBe('Btw-code I21 van deze boekingsregel is gearchiveerd. Kies een btw-code.');
    expect(archivedDirectVatText({ code: 'I21', from: 'account' })).toBe('Btw-code I21 van deze rekening is gearchiveerd. Kies een btw-code.');
  });
});

it('the proposal of a booking rule with an archived code names the rule and the code (B298)', () => {
  expect(archivedRuleCodeText('Hosting', 'I21')).toBe('Boekingsregel "Hosting" gebruikt btw-code I21, en die is gearchiveerd. Kies bij de boekingsregel een andere btw-code.');
});
