import { describe, expect, it } from 'vitest';
import { INVOICE_LANGUAGES, countryName, formatInvoiceAmount, formatInvoiceDate, formatInvoiceQuantity, formatInvoiceRate, invoiceLabels, isReverseCharged, vatNote, vatCodeLabel } from './invoice-language';
import { STANDARD_VAT_CODES } from './seed-data';
import { formatEuro } from './money';
import { formatDateNl, formatQuantity } from './sales-invoice';

describe('amounts, quantities and dates per language', () => {
  it('writes Dutch as the rest of the app does', () => {
    for (const c of [0, 1, -5, 123456, -123456789]) expect(formatInvoiceAmount('nl', c)).toBe(formatEuro(c));
    for (const q of [1000, 1500, -2125]) expect(formatInvoiceQuantity('nl', q)).toBe(formatQuantity(q));
    expect(formatInvoiceDate('nl', '2026-04-03')).toBe(formatDateNl('2026-04-03'));
  });

  it('swaps the separators in English and writes the month out', () => {
    expect(formatInvoiceAmount('en', 123456789)).toBe('EUR 1,234,567.89');
    expect(formatInvoiceAmount('en', -5)).toBe('EUR -0.05');
    expect(formatInvoiceQuantity('en', 1500)).toBe('1.5');
    // 03/04/2026 would be 4 March to some readers.
    expect(formatInvoiceDate('en', '2026-04-03')).toBe('3 April 2026');
    expect(formatInvoiceRate('nl', 550)).toBe('5,5%');
    expect(formatInvoiceRate('en', 550)).toBe('5.5%');
    expect(formatInvoiceRate('en', 2100)).toBe('21%');
  });

  it('names every country, and keeps a code it does not know', () => {
    expect([countryName('nl', 'PL'), countryName('en', 'PL')]).toEqual(['Polen', 'Poland']);
    expect([countryName('nl', 'CZ'), countryName('en', 'GB')]).toEqual(['Tsjechië', 'United Kingdom']);
    expect(countryName('en', 'QQ')).toBe('QQ');
  });
});

describe('VAT texts', () => {
  it('always prints "btw verlegd", in every language (Wet OB art. 35a lid 1 onder m)', () => {
    for (const language of INVOICE_LANGUAGES) expect(vatNote(language, 'Btw verlegd')?.toLowerCase()).toContain('btw verlegd');
    expect(vatNote('en', 'Btw verlegd')).toBe('Reverse charge (btw verlegd)');
    expect(vatNote('en', null)).toBeNull();
    expect(vatNote('en', 'Eigen tekst')).toBe('Eigen tekst');
  });

  it('has an English name for every sales code whose name is printed', () => {
    for (const c of STANDARD_VAT_CODES.filter((c) => c.direction === 'sales' && c.mechanism !== 'charged' && !c.invoiceNote)) {
      expect(vatCodeLabel('nl', c.name)).toBe(c.name);
      expect(vatCodeLabel('en', c.name), c.code).not.toBe(c.name);
    }
    expect(vatCodeLabel('en', 'Eigen code')).toBe('Eigen code');
  });

  it('calls a rate reverse charged only when the text of the code says so', () => {
    for (const note of ['Btw verlegd', 'btw verlegd ', 'Reverse charge']) expect(isReverseCharged(note), note).toBe(true);
    for (const note of [null, undefined, '', 'Vrijgesteld', 'Margeregeling']) expect(isReverseCharged(note)).toBe(false);
  });
});

it('has the same labels in every language', () => {
  for (const language of INVOICE_LANGUAGES) {
    const l = invoiceLabels(language);
    expect(Object.values(l).every((v) => typeof v === 'function' || v.trim() !== '')).toBe(true);
  }
});
