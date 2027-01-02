import { describe, expect, it } from 'vitest';
import { isBalanced } from './journal';
import { type ManualAccount, ManualEntryError, buildManualEntryLines, isVatTransfer, settlesBalance, withoutDocumentCheck } from './manual-entry';
import { STANDARD_VAT_CODES } from './seed-data';
import { type VatCodeDef } from './vat';

const code = (c: string): VatCodeDef => {
  const def = STANDARD_VAT_CODES.find((v) => v.code === c);
  if (!def) throw new Error(c);
  return def;
};
const acc = (id: string, type: string, systemRole: string | null = null): ManualAccount => ({ id, type, systemRole });
const A = {
  bank: acc('1000', 'asset'),
  debtors: acc('1100', 'asset', 'debtors'),
  creditors: acc('1600', 'liability', 'creditors'),
  receivable: acc('1400', 'asset', 'vat_receivable'),
  payable: acc('1500', 'liability', 'vat_payable'),
  office: acc('4200', 'expense'),
  software: acc('4210', 'expense'),
  revenue: acc('8000', 'revenue'),
  equity: acc('0500', 'equity', 'equity'),
};

describe('buildManualEntryLines (memoriaal, B31)', () => {
  it('a plain reclassification without VAT', () => {
    const lines = buildManualEntryLines([
      { account: A.software, amountCents: 12100 },
      { account: A.office, amountCents: -12100, description: 'verkeerde rekening' },
    ]);
    expect(lines).toEqual([
      { accountId: '4210', amountCents: 12100, description: null, vatCode: null, vatRubric: null, vatComponent: null, salesInvoiceId: null, purchaseDocumentId: null },
      { accountId: '4200', amountCents: -12100, description: 'verkeerde rekening', vatCode: null, vatRubric: null, vatComponent: null, salesInvoiceId: null, purchaseDocumentId: null },
    ]);
    expect(isBalanced(lines)).toBe(true);
  });

  it.each([
    // Correction of a bank booking booked with I21 that had no deductible VAT: 5b goes down in the open period (B21).
    ['5b on Te vorderen btw', A.receivable, 'I21', '5b', 'vat'],
    ['1a VAT on Te betalen btw', A.payable, 'V21', '1a', 'vat'],
    ['reverse charge VAT due on Te betalen btw', A.payable, 'IEUD', '4b', 'vat'],
    ['reverse charge deduction on Te vorderen btw', A.receivable, 'IEUD', '5b', 'vat'],
    ['sales base on a revenue account', A.revenue, 'V21', '1a', 'base'],
    ['reverse charge base on an expense account', A.office, 'IEUD', '4b', 'base'],
  ] as const)('the rubric follows from code and account: %s', (_n, account, c, rubric, component) => {
    const [line] = buildManualEntryLines([
      { account, amountCents: 100, vatCode: code(c) },
      { account: A.equity, amountCents: -100 },
    ]);
    expect(line).toMatchObject({ vatCode: c, vatRubric: rubric, vatComponent: component });
  });

  it('a purchase code on an expense account without base rubric keeps the code but gets no rubric', () => {
    const [line] = buildManualEntryLines([{ account: A.office, amountCents: 100, vatCode: code('I21') }, { account: A.equity, amountCents: -100 }]);
    expect(line).toMatchObject({ vatCode: 'I21', vatRubric: null, vatComponent: null });
  });

  it('moving a payment to another invoice: debtors lines refer to the invoices', () => {
    const lines = buildManualEntryLines([
      { account: A.debtors, amountCents: 12100, salesInvoiceId: 'inv-a' },
      { account: A.debtors, amountCents: -12100, salesInvoiceId: 'inv-b' },
    ]);
    expect(lines.map((l) => l.salesInvoiceId)).toEqual(['inv-a', 'inv-b']);
  });

  it.each([
    ['unbalanced', [{ account: A.office, amountCents: 100 }, { account: A.software, amountCents: -99 }], 'invalid_entry'],
    ['one line', [{ account: A.office, amountCents: 100 }], 'invalid_entry'],
    ['zero amount', [{ account: A.office, amountCents: 0 }, { account: A.software, amountCents: 0 }], 'invalid_entry'],
    ['VAT account without code', [{ account: A.receivable, amountCents: 100 }, { account: A.office, amountCents: -100 }], 'vat_account_needs_vat_code'],
    ['sales code on Te vorderen btw', [{ account: A.receivable, amountCents: 100, vatCode: code('V21') }, { account: A.office, amountCents: -100 }], 'vat_code_not_for_account'],
    ['purchase code without due VAT on Te betalen btw', [{ account: A.payable, amountCents: 100, vatCode: code('I21') }, { account: A.office, amountCents: -100 }], 'vat_code_not_for_account'],
    ['sales code on an expense account', [{ account: A.office, amountCents: 100, vatCode: code('V21') }, { account: A.software, amountCents: -100 }], 'sales_code_needs_revenue_account'],
    ['purchase code on a revenue account', [{ account: A.revenue, amountCents: 100, vatCode: code('I21') }, { account: A.software, amountCents: -100 }], 'purchase_code_needs_cost_account'],
    ['debtors without invoice', [{ account: A.debtors, amountCents: 100 }, { account: A.office, amountCents: -100 }], 'debtors_needs_sales_invoice'],
    ['creditors without document', [{ account: A.creditors, amountCents: 100 }, { account: A.office, amountCents: -100 }], 'creditors_needs_purchase_document'],
    ['invoice on another account', [{ account: A.office, amountCents: 100, salesInvoiceId: 'x' }, { account: A.software, amountCents: -100 }], 'reference_on_wrong_account'],
    ['purchase document on debtors', [{ account: A.debtors, amountCents: 100, salesInvoiceId: 'x', purchaseDocumentId: 'y' }, { account: A.software, amountCents: -100 }], 'reference_on_wrong_account'],
    ['VAT code on a debtors line', [{ account: A.debtors, amountCents: 100, salesInvoiceId: 'x', vatCode: code('V21') }, { account: A.revenue, amountCents: -100 }], 'vat_code_not_for_account'],
  ] as const)('refuses: %s', (_n, lines, error) => {
    try {
      buildManualEntryLines(lines);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ManualEntryError);
      expect((e as ManualEntryError).code).toBe(error);
    }
  });
});

describe('a line on debtors or creditors without a document (B280)', () => {
  const build = (lines: Parameters<typeof buildManualEntryLines>[0], balances: Record<string, number>) => {
    try {
      return buildManualEntryLines(lines, new Map(Object.entries(balances)));
    } catch (e) {
      const { code: reason, line, message } = e as ManualEntryError;
      return { reason, line, message };
    }
  };

  it.each([
    [-10000, 10000, true], [-10000, 4000, true], [-10000, 10001, false], [-10000, -1, false],
    [10000, -10000, true], [10000, -1, true], [10000, -10001, false], [10000, 1, false],
    [0, 1, false], [0, -1, false], [-10000, 0, false],
  ])('on a balance of %i a line of %i: %s', (balance, amount, allowed) => expect(settlesBalance(balance, amount)).toBe(allowed));

  it('sets off a prepayment of a customer against a later invoice', () => {
    expect(build([{ account: A.debtors, amountCents: 10000 }, { account: A.debtors, amountCents: -10000, salesInvoiceId: 'inv' }], { 1100: -10000 })).toMatchObject([
      { accountId: '1100', amountCents: 10000, salesInvoiceId: null, purchaseDocumentId: null },
      { accountId: '1100', amountCents: -10000, salesInvoiceId: 'inv' },
    ]);
  });

  it('writes off a part of what is on creditors', () => {
    expect(build([{ account: A.creditors, amountCents: -2500 }, { account: A.office, amountCents: 2500 }], { 1600: 6000 })).toMatchObject([{ accountId: '1600', purchaseDocumentId: null }, {}]);
  });

  it('counts the lines without a document together, and not those with one', () => {
    const settle = (...amounts: number[]) => [...amounts.map((amountCents) => ({ account: A.debtors, amountCents })), { account: A.office, amountCents: -amounts.reduce((a, b) => a + b, 0) }];
    expect(build(settle(6000, 4000), { 1100: -10000 })).toHaveLength(3);
    expect(build(settle(6000, 4001), { 1100: -10000 })).toMatchObject({ reason: 'debtors_needs_sales_invoice', line: 1 });
    // Not past zero and back.
    expect(build(settle(12000, -3000), { 1100: -10000 })).toMatchObject({ reason: 'debtors_needs_sales_invoice', line: 0 });
  });

  it('says what is allowed: how much and on which side, and when there is nothing', () => {
    const line = (account: ManualAccount, amountCents: number) => [{ account, amountCents }, { account: A.office, amountCents: -amountCents }];
    expect(build(line(A.debtors, 10001), { 1100: -10000 })).toEqual({
      reason: 'debtors_needs_sales_invoice', line: 0,
      message: 'Een regel op Debiteuren verwijst naar een verkoopfactuur. Zonder factuur kun je alleen verrekenen of afboeken wat daar al zonder factuur staat. Dat is EUR 100,00 credit, dus boek zonder factuur samen hooguit EUR 100,00 debet.',
    });
    expect(build(line(A.creditors, 100), { 1600: 6000 })).toMatchObject({ reason: 'creditors_needs_purchase_document', message: expect.stringMatching(/^Een regel op Crediteuren verwijst naar een inkoopstuk\. Zonder bon .* EUR 60,00 debet, .* hooguit EUR 60,00 credit\.$/) });
    expect(build(line(A.debtors, 100), {})).toMatchObject({ message: 'Een regel op Debiteuren verwijst naar een verkoopfactuur. Zonder factuur kun je alleen verrekenen of afboeken wat daar al zonder factuur staat, en dat is er niet.' });
    // The balance of the other account does not count.
    expect(build(line(A.debtors, 100), { 1600: -6000 })).toMatchObject({ reason: 'debtors_needs_sales_invoice' });
  });

  it('keeps the other rules: no VAT code, no contact and no document of the other side', () => {
    const line = (over: object) => build([{ account: A.debtors, amountCents: 100, ...over }, { account: A.revenue, amountCents: -100 }], { 1100: -100 });
    expect(line({})).toHaveLength(2);
    expect(line({ vatCode: code('V21') })).toMatchObject({ reason: 'vat_code_not_for_account' });
    expect(line({ contactId: 'c1' })).toMatchObject({ reason: 'contact_on_wrong_account' });
    expect(line({ purchaseDocumentId: 'p1' })).toMatchObject({ reason: 'reference_on_wrong_account' });
    expect(build([{ account: A.debtors, amountCents: 100 }, { account: A.revenue, amountCents: -99 }], { 1100: -100 })).toMatchObject({ reason: 'invalid_entry' });
  });

  it('keeps count of what is left after each line', () => {
    const check = withoutDocumentCheck(new Map([['1100', -10000]]));
    expect(check({ accountId: '1100', role: 'debtors', amountCents: 6000 })).toEqual({ leftCents: -4000, refusal: null });
    expect(check({ accountId: '1100', role: 'debtors', amountCents: 5000 })).toEqual({ leftCents: -4000, refusal: expect.stringContaining('EUR 100,00 credit') });
    expect(check({ accountId: '1100', role: 'debtors', amountCents: 4000 })).toEqual({ leftCents: 0, refusal: null });
  });
});

describe('VAT transfer (B38): rubric-less lines on the VAT accounts, only between VAT accounts', () => {
  const settlement = acc('1550', 'liability', 'vat_settlement');

  it('moves carried balances of Te betalen and Te vorderen btw to Btw-afdracht without rubrics', () => {
    const lines = buildManualEntryLines([
      { account: A.payable, amountCents: 91500 },
      { account: A.receivable, amountCents: -70250 },
      { account: settlement, amountCents: -21250 },
    ]);
    expect(lines.map((l) => [l.accountId, l.amountCents, l.vatRubric, l.vatComponent])).toEqual([
      ['1500', 91500, null, null],
      ['1400', -70250, null, null],
      ['1550', -21250, null, null],
    ]);
  });

  it('a rubric-less VAT account line next to any other account is still refused', () => {
    expect(() =>
      buildManualEntryLines([
        { account: A.receivable, amountCents: 500 },
        { account: A.office, amountCents: -500 },
      ]),
    ).toThrow(expect.objectContaining({ code: 'vat_account_needs_vat_code', line: 0 }));
  });

  it('a VAT code on one line makes it an ordinary memoriaal: every VAT account line needs a code', () => {
    expect(() =>
      buildManualEntryLines([
        { account: A.receivable, amountCents: 2100, vatCode: code('I21') },
        { account: A.payable, amountCents: -2100 },
      ]),
    ).toThrow(expect.objectContaining({ code: 'vat_account_needs_vat_code', line: 1 }));
  });

  it('only Btw-afdracht lines are not a transfer (nothing on the VAT accounts)', () => {
    expect(isVatTransfer([{ systemRole: 'vat_settlement', hasVat: false }, { systemRole: 'vat_settlement', hasVat: false }])).toBe(false);
    expect(isVatTransfer([{ systemRole: 'vat_payable', hasVat: false }, { systemRole: 'vat_receivable', hasVat: false }])).toBe(true);
    expect(isVatTransfer([{ systemRole: 'vat_payable', hasVat: true }, { systemRole: 'vat_receivable', hasVat: false }])).toBe(false);
    expect(isVatTransfer([{ systemRole: 'vat_payable', hasVat: false }, { systemRole: null, hasVat: false }])).toBe(false);
  });
});

describe('a line with a sales code that asks for the VAT id of the customer', () => {
  const berlin = { name: 'Kunde GmbH', countryCode: 'DE', vatId: 'de 123.456.789' };
  const gouda = { name: 'Klant BV', countryCode: 'NL', vatId: 'NL123456789B01' };
  const sale = (vatCode: VatCodeDef, customer?: { name: string; countryCode: string | null; vatId: string | null }, amountCents = -100) =>
    buildManualEntryLines([{ account: A.equity, amountCents: -amountCents }, { account: A.revenue, amountCents, vatCode, ...(customer ? { contactId: 'c1', customer } : {}) }]);
  const refusal = (...args: Parameters<typeof sale>) => {
    try {
      sale(...args);
    } catch (e) {
      const { code: reason, line, message } = e as ManualEntryError;
      return { reason, line, message };
    }
    return null;
  };

  it('keeps the customer and their VAT id, without spaces and dots, also on a line that takes back', () => {
    for (const cents of [-100, 100]) {
      const [other, line] = sale(code('VEUD'), berlin, cents);
      expect(line).toMatchObject({ vatRubric: '3b', vatComponent: 'base', contactId: 'c1', customerVatId: 'DE123456789' });
      expect(other).not.toHaveProperty('customerVatId');
    }
    expect(sale(code('VVERL'), gouda)[1]).toMatchObject({ vatRubric: '1e', contactId: 'c1', customerVatId: 'NL123456789B01' });
  });

  it('is refused without a customer, and says which code asks for one', () => {
    for (const c of ['VEUD', 'VVERL']) expect(refusal(code(c))).toEqual({ reason: 'customer_missing', line: 1, message: `Btw-code ${c} vraagt het btw-id van de klant. Kies bij deze regel de klant.` });
  });

  it('is refused when the customer has no VAT id', () => {
    for (const vatId of [null, ' . ']) expect(refusal(code('VEUD'), { ...berlin, vatId })).toEqual({ reason: 'customer_vat_id', line: 1, message: 'Btw-code VEUD vraagt het btw-id van de klant, en bij Kunde GmbH staat er geen. Vul het in bij het contact.' });
    expect(refusal(code('VVERL'), { ...gouda, vatId: null })?.message).toContain('bij Klant BV staat er geen');
  });

  it.each([
    ['the EU code with a Dutch VAT id', 'VEUD', { ...berlin, vatId: 'NL123456789B01' }, /ander EU-land\. NL123456789B01 is dat niet/],
    ['the EU code with a VAT id that cannot be right', 'VEUD', { ...berlin, vatId: 'DE12' }, /DE12 is dat niet/],
    ['the EU code with a Greek VAT id that starts with GR', 'VEUD', { ...berlin, countryCode: 'GR', vatId: 'GR123456789' }, /begint met EL/],
    ['the EU code with a customer in the Netherlands', 'VEUD', { ...berlin, countryCode: 'NL' }, /klant in een ander EU-land/],
    ['the EU code with a customer outside the EU', 'VEUD', { ...berlin, countryCode: 'CH', vatId: 'CHE123456789' }, /klant in een ander EU-land/],
    ['the domestic code with a VAT id of another country', 'VVERL', berlin, /met NL begint/],
    ['the domestic code with a VAT id that cannot be right', 'VVERL', { ...gouda, vatId: 'NL12' }, /geldig Nederlands btw-id/],
  ])('follows the rules of a sales invoice: %s', (_n, c, customer, message) => {
    expect(refusal(code(c), customer)).toEqual({ reason: 'customer_vat_id', line: 1, message: expect.stringMatching(message) });
  });

  it('also a code of the user with the mark, and rubric 3b without it', () => {
    expect(refusal({ ...code('V0'), code: 'EIGEN', requiresCustomerVatId: true })).toMatchObject({ reason: 'customer_missing', message: expect.stringContaining('EIGEN') });
    expect(refusal({ ...code('VEUD'), requiresCustomerVatId: false })).toMatchObject({ reason: 'customer_missing' });
    expect(refusal({ ...code('VEUD'), requiresCustomerVatId: false }, { ...berlin, vatId: null })).toMatchObject({ reason: 'customer_vat_id' });
  });

  it('without such a code a line still takes no contact', () => {
    for (const c of ['V21', 'V0']) expect(refusal(code(c), berlin)).toMatchObject({ reason: 'contact_on_wrong_account', line: 1 });
    expect(sale(code('V0'))[1]).not.toHaveProperty('customerVatId');
    expect(() => buildManualEntryLines([{ account: A.equity, amountCents: 100, contactId: 'c1', customer: berlin }, { account: A.revenue, amountCents: -100 }])).toThrow(expect.objectContaining({ code: 'contact_on_wrong_account', line: 0 }));
  });

  it('a person on the account for advances needs no VAT id, and none is kept', () => {
    const advances = acc('1650', 'liability', 'advances_payable');
    const [line] = buildManualEntryLines([{ account: advances, amountCents: -100, contactId: 'hanna', customer: { name: 'Hanna', countryCode: null, vatId: null } }, { account: A.office, amountCents: 100 }]);
    expect(line).toMatchObject({ contactId: 'hanna' });
    expect(line).not.toHaveProperty('customerVatId');
  });
});
