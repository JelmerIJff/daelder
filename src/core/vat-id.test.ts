import { describe, expect, it } from 'vitest';
import { EU_COUNTRIES, countryForVat, isNorthernIrelandId, isVatId, otherMemberState, vatIdCountry } from './vat-id';

describe('isVatId', () => {
  it.each([
    ['NL123456789B01', true],
    ['NL123456789B1', false],
    ['NL12345678B01', false],
    ['NL123456789A01', false],
    ['NL123', false],
    ['NL', false],
    ['DE123456789', true],
    ['ATU12345678', true],
    ['FR12345678901', true],
    ['FRXX123456789', true],
    ['IE1234567WA', true],
    ['EL123456789', true],
    // Greece writes EL; GR is its country code, and passes here only as a known country.
    ['GR123456789', true],
    // Romania gives out numbers of 2 to 10 digits (European Commission, VIES, question 11).
    ['RO12', true],
    ['RO1234', true],
    ['RO1234567890', true],
    ['RO1', false],
    ['XI123456789', true],
    ['GB123456789', true],
    ['CH123456789', true],
    ['NO123456789', true],
    ['US123456789', false],
    ['DEHALLO', false],
    ['DE12', false],
    ['123456789', false],
    ['', false],
  ])('%s: %s', (id, valid) => expect(isVatId(id)).toBe(valid));
});

describe('otherMemberState (B234)', () => {
  it.each<[string | null, string | null]>([
    ['DE123456789', 'DE'],
    ['de 123.456.789', 'DE'],
    ['FR-12345678901', 'FR'],
    ['EL123456789', 'GR'],
    ['RO12', 'RO'],
    // A Greek id never starts with GR.
    ['GR123456789', null],
    ['NL123456789B01', null],
    // Northern Ireland counts for goods only.
    ['XI123456789', null],
    ['GB123456789', null],
    ['CH123456789', null],
    ['DEHALLO', null],
    ['123456789', null],
    ['-', null],
    ['', null],
    [null, null],
  ])('%s: %s', (id, country) => expect(otherMemberState(id)).toBe(country));

  it('knows the 27 member states', () => {
    expect(EU_COUNTRIES.size).toBe(27);
    expect(EU_COUNTRIES.has('GB')).toBe(false);
  });
});

describe('ids that do not follow the two letters and at most thirteen characters', () => {
  it('Switzerland: CHE, nine digits and MWST, TVA or IVA', () => {
    for (const id of ['CHE123456789MWST', 'CHE123456789TVA', 'CHE123456789IVA', 'CHE123456789']) expect(isVatId(id)).toBe(true);
    expect(vatIdCountry('CHE-123.456.789 MWST')).toBe('CH');
  });

  it('Northern Ireland has its own letters and no country of its own', () => {
    expect(isNorthernIrelandId('XI 123 456 789')).toBe(true);
    expect(isNorthernIrelandId('GB123456789')).toBe(false);
    expect(isNorthernIrelandId('XIHALLO')).toBe(false);
    expect(vatIdCountry('XI123456789')).toBeNull();
  });
});

describe('vatIdCountry (B275)', () => {
  it.each<[string | null, string | null]>([
    ['NL123456789B01', 'NL'],
    ['nl 1234.56.789.B01', 'NL'],
    ['DE123456789', 'DE'],
    ['EL123456789', 'GR'],
    ['GB123456789', 'GB'],
    ['CHE-123.456.789', 'CH'],
    ['NO123456789', 'NO'],
    // Northern Ireland counts as the EU for goods and as the United Kingdom for services.
    ['XI123456789', null],
    ['GR123456789', null],
    ['NL123', null],
    ['EU372000041', null],
    ['DEHALLO', null],
    ['', null],
    [null, null],
  ])('%s: %s', (id, country) => expect(vatIdCountry(id)).toBe(country));
});

describe('countryForVat (B244)', () => {
  it.each([
    // Wet OB 1968 art. 2a lid 1 onder c: Monaco counts as France.
    ['MC', 'FR'],
    ['FR', 'FR'],
    ['NL', 'NL'],
    ['CY', 'CY'],
    // The Isle of Man counts as the United Kingdom, which is outside the EU: nothing changes.
    ['IM', 'IM'],
    [null, null],
    [undefined, null],
  ])('%s: %s', (country, expected) => expect(countryForVat(country)).toBe(expected));
});
