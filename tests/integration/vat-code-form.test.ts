import { describe, expect, it } from 'vitest';
import { STANDARD_VAT_CODES } from '../../src/core/seed-data';
import type { VatDirection, VatMechanism } from '../../src/core/vat';
import { validateVatCodeDef } from '../../src/core/vat-validation';
import { EMPTY_VAT_CODE, MECHANISMS, type NewVatCode, change, formatRate, lineCodeOptions, parseRateBps, rateText, rubricChoices, rubricsText, selectableCodes, toVatCodeInput, usesText } from '../../src/lib/vat-code-form';

const filled = (patch: Partial<NewVatCode>): NewVatCode => ({ ...EMPTY_VAT_CODE, code: 'EIGEN', name: 'Eigen code', rate: '21', ...patch });

describe('the rate of a VAT code', () => {
  it.each([['21', 2100], ['9', 900], ['5,5', 550], ['5.5', 550], ['12,25', 1225], [' 21 % ', 2100], ['0', 0], ['100', 10000], ['0,07', 7]])('reads %s as whole basis points', (text, bps) => {
    expect(parseRateBps(text)).toBe(bps);
  });

  it.each(['', 'x', '-9', '9,125', '100,01', '1.000', '21,'])('refuses "%s" in Dutch', (text) => {
    expect(() => parseRateBps(text)).toThrow(/^Geen geldig tarief/);
  });

  it('writes every rate back the way it is read', () => {
    expect([2100, 900, 550, 1225, 0, 10000, 7].map(formatRate)).toEqual(['21', '9', '5,5', '12,25', '0', '100', '0,07']);
    for (let bps = 0; bps <= 10000; bps++) expect(parseRateBps(formatRate(bps))).toBe(bps);
  });

  it('shows a dash where no rate applies (B235)', () => {
    const shown = Object.fromEntries(STANDARD_VAT_CODES.map((c) => [c.code, rateText(c)]));
    expect(shown).toMatchObject({ V21: '21%', V9: '9%', V0: '0%', VVERL: '-', VEUD: '-', VVRIJ: '-', VGEEN: '-', I21: '21%', IGEEN: '-', IVERL: '21%', IEUD: '21%' });
  });
});

describe('the form for a new VAT code', () => {
  const cases = (['sales', 'purchase'] as VatDirection[]).flatMap((direction) =>
    MECHANISMS[direction].flatMap((mechanism) => (rubricChoices(direction, mechanism).length ? rubricChoices(direction, mechanism) : ['' as const]).map((rubric) => [direction, mechanism, rubric] as const)),
  );

  it.each(cases)('%s, %s, rubric "%s" is a combination the rules accept', (direction, mechanism: VatMechanism, rubric) => {
    let v = change(filled({}), { direction });
    v = change(v, { mechanism });
    v = change(v, { rubric });
    expect(v).toMatchObject({ direction, mechanism, rubric });
    expect(validateVatCodeDef(toVatCodeInput(v))).toEqual([]);
  });

  it('another direction takes away the choices that do not belong to it', () => {
    const eu = change(change(filled({}), { mechanism: 'none' }), { rubric: '3b' });
    expect(eu).toMatchObject({ requiresCustomerVatId: true, invoiceNote: 'Btw verlegd', periodBasis: 'delivery_date' });
    const purchase = change(eu, { direction: 'purchase' });
    expect(purchase).toMatchObject({ mechanism: 'charged', rubric: '', requiresCustomerVatId: false, invoiceNote: '', periodBasis: 'invoice_date' });
  });

  it('fills in the text for reverse charge, and leaves a text somebody typed alone', () => {
    const zero = change(change(filled({}), { mechanism: 'none' }), { rubric: '1e' });
    expect(zero.invoiceNote).toBe('');
    const reversed = change(zero, { requiresCustomerVatId: true });
    expect(reversed.invoiceNote).toBe('Btw verlegd');
    expect(change(reversed, { requiresCustomerVatId: false }).invoiceNote).toBe('');
    const typed = change(change(zero, { invoiceNote: 'Btw verlegd naar de afnemer' }), { requiresCustomerVatId: true });
    expect(typed.invoiceNote).toBe('Btw verlegd naar de afnemer');
    expect(change(typed, { requiresCustomerVatId: false }).invoiceNote).toBe('Btw verlegd naar de afnemer');
    // Emptying it is refused by the service; the form does not put it back while somebody is typing.
    expect(change(reversed, { invoiceNote: '' }).invoiceNote).toBe('');
  });

  it('leaves out the rubrics the app does not support (B1) and a rate without VAT', () => {
    expect(rubricChoices('sales', 'charged')).toEqual(['1a', '1b']);
    expect(rubricChoices('sales', 'none')).toEqual(['', '1e', '3b']);
    expect(rubricChoices('purchase', 'reverse_charge')).toEqual(['2a', '4a', '4b']);
    expect(toVatCodeInput(change(filled({ rate: 'x' }), { mechanism: 'none' })).rateBps).toBe(0);
  });

  it('proposes the rubric of the rate (B299), and leaves another choice alone', () => {
    const typed = (rate: string, from = EMPTY_VAT_CODE) => change(from, { rate });
    expect(typed('21').rubric).toBe('1a');
    expect(typed('9').rubric).toBe('1b');
    expect(typed('9,0 %').rubric).toBe('1b');
    expect(typed('21', typed('9')).rubric).toBe('1a');
    // Neither: what was there stays.
    expect(typed('5,5', typed('9')).rubric).toBe('1b');
    expect(typed('x', typed('9')).rubric).toBe('1b');
    const chosen = change(typed('21'), { rubric: '1b' });
    expect(chosen.rubric).toBe('1b');
    expect(change(chosen, { name: 'Anders' }).rubric).toBe('1b');
    // The rate was typed before the code became one that computes VAT on a sale.
    expect(change(change(EMPTY_VAT_CODE, { direction: 'purchase', rate: '9' }), { direction: 'sales' }).rubric).toBe('1b');
    expect(change(change(EMPTY_VAT_CODE, { mechanism: 'none' }), { rate: '9' }).rubric).toBe('');
    expect(change(change(change(EMPTY_VAT_CODE, { direction: 'purchase' }), { mechanism: 'reverse_charge' }), { rate: '9' }).rubric).toBe('2a');
  });

  it('names the rubrics once', () => {
    const shown = Object.fromEntries(STANDARD_VAT_CODES.map((c) => [c.code, rubricsText(c)]));
    expect(shown).toMatchObject({ V21: '1a', VVRIJ: '-', I21: '5b', IEUD: '4b en 5b' });
  });
});

it('an archived code can only be chosen where it already is', () => {
  const codes = [{ id: 'a', archived: false }, { id: 'b', archived: true }, { id: 'c', archived: true }];
  expect(selectableCodes(codes, 'b').map((c) => c.id)).toEqual(['a', 'b']);
  expect(selectableCodes(codes, null).map((c) => c.id)).toEqual(['a']);
});

describe('the VAT codes for a line of a draft (B270)', () => {
  const codes = STANDARD_VAT_CODES.filter((c) => c.direction === 'purchase').map((c) => ({ ...c, id: c.code, archived: c.code === 'I9' }));
  const labels = (chosen: string | null, takesVat: (c: { code: string }) => boolean) => lineCodeOptions(codes, chosen, takesVat).map((o) => o.label);

  it('are all active ones as long as the draft takes VAT', () => {
    expect(lineCodeOptions(codes, null, () => true).map((o) => o.code)).toEqual(codes.filter((c) => !c.archived).map((c) => c.code));
  });

  it('are only the one without VAT after that, with the chosen one marked', () => {
    expect(labels(null, () => false)).toEqual(['IGEEN - Inkoop zonder aftrekbare btw']);
    expect(labels('IGEEN', () => false)).toEqual(['IGEEN - Inkoop zonder aftrekbare btw']);
    expect(labels('I21', () => false)).toEqual([expect.stringMatching(/^I21 - .* \(niet op deze datum\)$/), 'IGEEN - Inkoop zonder aftrekbare btw']);
    expect(labels('I9', () => false)[0]).toMatch(/\(gearchiveerd\) \(niet op deze datum\)$/);
  });

  it('keep a code that brings the VAT to an earlier day, such as a service from abroad', () => {
    expect(lineCodeOptions(codes, null, (c) => c.code === 'IEUD').map((o) => o.code).sort()).toEqual(['IEUD', 'IGEEN']);
  });
});

it('says where a code is still used (B298)', () => {
  const none = { products: 0, contacts: 0, ledgerAccounts: 0, bookingRules: 0, salesInvoiceDrafts: 0, purchaseDocumentDrafts: 0 };
  expect(usesText(undefined)).toBeNull();
  expect(usesText(none)).toBeNull();
  expect(usesText({ ...none, products: 1 })).toBe('1 product');
  expect(usesText({ ...none, products: 2, bookingRules: 1 })).toBe('2 producten en 1 boekingsregel');
  expect(usesText({ products: 1, contacts: 2, ledgerAccounts: 3, bookingRules: 4, salesInvoiceDrafts: 1, purchaseDocumentDrafts: 5 })).toBe('1 product, 2 contacten, 3 grootboekrekeningen, 4 boekingsregels, 1 conceptfactuur en 5 inkoopconcepten');
});
