import { describe, expect, it } from 'vitest';
import { matchesOpenItem, pickOutcome } from './bank-pick';

const item = (over: Partial<Parameters<typeof matchesOpenItem>[0]> = {}) => ({ number: '2026-0012', contactName: 'Café Zuid B.V.', openCents: 123_456, ...over });

describe('matchesOpenItem', () => {
  it.each(['', '  ', '0012', '2026-0012', 'cafe', 'CAFÉ zuid', 'zuid 0012', '1234,56', '1.234,56', '1234.56', '1234'])('finds it by number, name or amount: "%s"', (search) => {
    expect(matchesOpenItem(item(), search)).toBe(true);
  });

  it.each(['noord', 'zuid 0013', '1234,57', '2345,6'])('does not find it with "%s"', (search) => {
    expect(matchesOpenItem(item(), search)).toBe(false);
  });

  it('an amount is found without its sign, and an item without a number or a name by what it has', () => {
    const credit = item({ number: null, contactName: null, openCents: -2000 });
    expect(matchesOpenItem(credit, '20,00')).toBe(true);
    expect(matchesOpenItem(credit, '-20')).toBe(true);
    expect(matchesOpenItem(credit, 'zuid')).toBe(false);
  });
});

describe('pickOutcome', () => {
  const pick = (...list: [string, number][]) => list.map(([id, openCents]) => ({ id, openCents }));

  it('an invoice and its credit note together are what is received', () => {
    expect(pickOutcome(8000, pick(['a', 10_000], ['b', -2000]))).toEqual({ status: 'exact', totalCents: 8000, differenceCents: 0, staysOpen: {} });
    expect(pickOutcome(-8000, pick(['a', -10_000], ['b', 2000]))).toEqual({ status: 'exact', totalCents: -8000, differenceCents: 0, staysOpen: {} });
  });

  it('with less than the total the last picked stays open, as it is booked (B27)', () => {
    expect(pickOutcome(9000, pick(['a', 5000], ['c', 7000], ['b', -2000]))).toEqual({ status: 'less', totalCents: 10_000, differenceCents: -1000, staysOpen: { c: 1000 } });
    expect(pickOutcome(4000, pick(['a', 5000], ['c', 7000]))).toEqual({ status: 'less', totalCents: 12_000, differenceCents: -8000, staysOpen: { a: 1000, c: 7000 } });
  });

  it('says when it is more than the total, or not in the direction of the transaction', () => {
    expect(pickOutcome(9000, pick(['a', 5000]))).toEqual({ status: 'more', totalCents: 5000, differenceCents: 4000, staysOpen: {} });
    expect(pickOutcome(-9000, pick(['a', 5000]))).toMatchObject({ status: 'wrong_direction', totalCents: 5000 });
    expect(pickOutcome(9000, pick(['a', 5000], ['b', -5000]))).toMatchObject({ status: 'wrong_direction', totalCents: 0 });
    expect(pickOutcome(9000, [])).toEqual({ status: 'none', totalCents: 0, differenceCents: 9000, staysOpen: {} });
  });
});
