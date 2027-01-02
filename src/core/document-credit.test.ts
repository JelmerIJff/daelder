import { describe, expect, it } from 'vitest';
import { documentCreditCents, documentCreditText, isSettled } from './document-credit';

// A payment that is too high stays as a credit on the document (B284).

describe('documentCreditCents', () => {
  it.each([
    ['an open invoice', 12_100, 12_100, 0],
    ['a part payment', 12_100, 100, 0],
    ['a paid invoice', 12_100, 0, 0],
    ['an invoice that is paid too much', 12_100, -900, 900],
    ['an open credit note', -2100, -2100, 0],
    ['a credit note that is paid back too much', -2100, 400, 400],
    ['a document of zero', 0, -900, 0],
  ])('%s', (_n, totalCents, openCents, expected) => {
    expect(documentCreditCents(totalCents, openCents)).toBe(expected);
  });
});

describe('isSettled', () => {
  it('a document with nothing open, or with a credit on it, is paid', () => {
    expect(isSettled(12_100, 0)).toBe(true);
    expect(isSettled(12_100, -900)).toBe(true);
    expect(isSettled(12_100, 1)).toBe(false);
    // An imported credit is an invoice with a negative total.
    expect(isSettled(-2100, -2100)).toBe(false);
  });
});

describe('documentCreditText', () => {
  it('says how much too much, and whose credit it is', () => {
    expect(documentCreditText('sales', 12_100, -900)).toMatch(/^Er is EUR 9,00 te veel betaald\. Dat is een tegoed van de klant/);
    expect(documentCreditText('sales', -2100, 400)).toMatch(/^Er is EUR 4,00 te veel terugbetaald\. Dat is jouw tegoed bij de klant/);
    expect(documentCreditText('purchase', 12_100, -900)).toMatch(/^Er is EUR 9,00 te veel betaald\. Dat is jouw tegoed bij de leverancier/);
    expect(documentCreditText('purchase', -2100, 400)).toMatch(/^Er is EUR 4,00 te veel terugbetaald\. Dat is een tegoed van de leverancier/);
    expect(documentCreditText('sales', 12_100, 12_100)).toBeNull();
    expect(documentCreditText('purchase', 12_100, 0)).toBeNull();
  });

  it('says how it is settled, also when nothing is left to pay', () => {
    expect(documentCreditText('sales', 12_100, -900)).toMatch(/koppel de betaling daarvan dan aan allebei\. Blijft er niets te betalen over, verreken het tegoed dan met een memoriaalboeking: een regel op Debiteuren voor elk van de twee facturen\.$/);
    expect(documentCreditText('purchase', 12_100, -900)).toMatch(/memoriaalboeking: een regel op Crediteuren voor elk van de twee stukken\.$/);
  });
});
