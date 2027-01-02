import { describe, expect, it } from 'vitest';
import { INVOICE_LANGUAGES, invoiceLabels } from '../../src/core/invoice-language';
import { STANDARD_VAT_CODES } from '../../src/core/seed-data';
import { saleHasRate } from '../../src/core/vat';
import { type InvoiceView, renderInvoiceHtml } from '../../src/lib/pdf/invoice-html';

// PLAN.md fase 27, punt 6 (B235): the VAT column of the lines.

const address = { addressLine1: 'Kanaalweg 1', addressLine2: null, postalCode: '3526 KL', city: 'Utrecht', countryCode: 'NL', kvkNumber: '12345678' };

/** The VAT cell of an invoice with one line. `stored`: made final since the snapshot tells whether there is a rate. */
function vatCell(code: string, stored: boolean, language: InvoiceView['language'] = 'nl'): string {
  const d = STANDARD_VAT_CODES.find((c) => c.code === code)!;
  const html = renderInvoiceHtml({
    language, kind: 'invoice', status: 'final', number: '2026-0001', invoiceDate: '2026-06-15', deliveryDate: null, dueDate: '2026-06-29', reference: null, notes: null,
    seller: { ...address, name: 'Studio', vatId: 'NL123456789B01', iban: null, email: null, phone: null, invoiceFooter: null, logoDocumentId: null },
    buyer: { ...address, companyName: 'Klant', attention: null, vatId: null },
    lines: [{ description: 'Werk', quantityMilli: 1000, unit: null, unitPriceCents: 10000, lineTotalCents: 10000, vatRateBps: d.rateBps, vatCode: code }],
    vat: { perCode: [{ code, name: d.name, rateBps: d.rateBps, mechanism: d.mechanism, baseCents: 10000, vatCents: 0, note: d.invoiceNote, ...(stored ? { hasRate: saleHasRate(d) } : {}) }], credited: null },
    subtotalCents: 10000, vatCents: 0, totalCents: 10000,
  });
  return [...html.matchAll(/<td class="num">([^<]*)<\/td>/g)][2]![1]!;
}

describe('the VAT column of an invoice (B235)', () => {
  it.each([
    ['V21', '21%', '21%'],
    ['V9', '9%', '9%'],
    ['V0', '0%', '0%'],
    ['VVERL', '-', '0% verlegd'],
    ['VEUD', '-', '0% verlegd'],
    ['VVRIJ', '-', '0%'],
    ['VGEEN', '-', '0%'],
  ])('%s prints %s, and %s from a snapshot of before', (code, now, before) => {
    expect(vatCell(code, true)).toBe(now);
    expect(vatCell(code, false)).toBe(before);
  });

  it('is the same in another language', () => {
    expect([vatCell('VEUD', true, 'en'), vatCell('VEUD', false, 'en'), vatCell('V0', true, 'en')]).toEqual(['-', '0% reverse charge', '0%']);
  });
});

describe('the exemption of the small businesses scheme on an invoice (B274)', () => {
  const printed = (language: InvoiceView['language'], marks: Pick<InvoiceView['vat'], 'withoutVat' | 'korNote'>, note: string | null = null) =>
    renderInvoiceHtml({
      language, kind: 'invoice', status: 'final', number: '2026-0001', invoiceDate: '2026-06-15', deliveryDate: null, dueDate: '2026-06-29', reference: null, notes: null,
      seller: { ...address, name: 'Studio', vatId: null, iban: null, email: null, phone: null, invoiceFooter: 'Bedankt.', logoDocumentId: null },
      buyer: { ...address, companyName: 'Klant', attention: null, vatId: null },
      lines: [{ description: 'Werk', quantityMilli: 1000, unit: null, unitPriceCents: 10000, lineTotalCents: 10000, vatRateBps: 0, vatCode: 'VGEEN' }],
      vat: { perCode: [{ code: 'VGEEN', name: 'Verkoop zonder btw', rateBps: 0, mechanism: 'none', baseCents: 10000, vatCents: 0, note, hasRate: false }], credited: null, ...marks },
      subtotalCents: 10000, vatCents: 0, totalCents: 10000,
    });
  const withoutRest = (html: string) => html.replace(/<div class="note">.*<\/div>/, '');

  it('is in the note box, in the language of the invoice', () => {
    expect(printed('nl', { withoutVat: true, korNote: true })).toContain('<div class="note">Op deze factuur is de vrijstelling van de kleineondernemersregeling van toepassing (artikel 25 Wet OB).</div>');
    expect(printed('en', { withoutVat: true, korNote: true })).toContain('<div class="note">The exemption of the Dutch small businesses scheme applies to this invoice (article 25 of the Dutch VAT Act).</div>');
    for (const language of INVOICE_LANGUAGES) expect(printed(language, { withoutVat: true, korNote: true }), language).toContain(`<div class="note">${invoiceLabels(language).korExemption}</div>`);
  });

  it('comes after the text of a VAT code, and nothing else about VAT is printed', () => {
    expect(printed('nl', { withoutVat: true, korNote: true }, 'Eigen tekst')).toContain(`<div class="note"><strong>Eigen tekst</strong><br>${invoiceLabels('nl').korExemption}</div>`);
    expect(withoutRest(printed('nl', { withoutVat: true, korNote: true }))).toBe(withoutRest(printed('nl', { withoutVat: true })));
    expect(withoutRest(printed('nl', { withoutVat: true, korNote: true }))).not.toMatch(/btw|\b0%/i);
  });

  it('is not there without the setting, or on an invoice with VAT for a return', () => {
    for (const marks of [{ withoutVat: true }, { korNote: true }, {}] as const) {
      const html = printed('nl', marks);
      expect(html).not.toContain('kleineondernemersregeling');
      expect(html).not.toContain('class="note"');
    }
  });
});

describe('a credit note (B276)', () => {
  const cells = (kind: InvoiceView['kind']) => {
    const html = renderInvoiceHtml({
      language: 'nl', kind, status: 'final', number: '2026-0002', invoiceDate: '2026-06-15', deliveryDate: null, dueDate: '2026-06-29', reference: null, notes: null,
      seller: { ...address, name: 'Studio', vatId: 'NL123456789B01', iban: null, email: null, phone: null, invoiceFooter: null, logoDocumentId: null },
      buyer: { ...address, companyName: 'Klant', attention: null, vatId: null },
      lines: [{ description: 'Werk', quantityMilli: 2000, unit: null, unitPriceCents: 10000, lineTotalCents: 20000, vatRateBps: 2100, vatCode: 'V21' }],
      vat: { perCode: [{ code: 'V21', name: 'Btw hoog', rateBps: 2100, mechanism: 'charged', baseCents: 20000, vatCents: 4200, note: null, hasRate: true }], credited: null },
      subtotalCents: 20000, vatCents: 4200, totalCents: 24200,
    });
    return [...html.matchAll(/<td class="num">([^<]*)<\/td>/g)].slice(0, 4).map((m) => m[1]!.replace(/\s/g, ' '));
  };

  it('prints the unit price with the sign of the amount, and the quantity without', () => {
    const [quantity, price, rate, amount] = cells('invoice');
    expect(price).not.toMatch(/-/);
    expect(cells('credit_note')).toEqual([quantity, price!.replace(/(?=\d)/, '-'), rate, amount!.replace(/(?=\d)/, '-')]);
  });
});
