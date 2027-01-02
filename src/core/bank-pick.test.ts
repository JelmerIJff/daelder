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
  const pick = (...list: [string, number][]) => list.map(([id, openCents], i) => ({ id, openCents, totalCents: openCents, date: `2026-01-0${i + 1}`, number: id }));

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

  it('a paid document can take what was paid too much, and nothing else (B284)', () => {
    const paid = { id: 'paid', openCents: 0, totalCents: 9000, date: '2026-01-01', number: 'paid' };
    expect(pickOutcome(9000, [paid])).toMatchObject({ status: 'more', totalCents: 0, differenceCents: 9000 });
    expect(pickOutcome(-9000, [paid])).toMatchObject({ status: 'wrong_direction' });
    expect(pickOutcome(14_000, [paid, ...pick(['a', 5000])])).toMatchObject({ status: 'more', differenceCents: 9000 });
    for (const amount of [5000, 4000]) expect(pickOutcome(amount, [paid, ...pick(['a', 5000])])).toMatchObject({ status: 'nothing_open' });
    expect(pickOutcome(9000, [paid, { ...paid, id: 'other' }])).toMatchObject({ status: 'nothing_open' });
    const credit = { ...paid, id: 'credit', openCents: -500 };
    expect(pickOutcome(9000, [credit])).toMatchObject({ status: 'more', differenceCents: 9500 });
    for (const list of [[paid, credit], [credit, paid]]) expect(pickOutcome(-500, list)).toMatchObject({ status: 'nothing_open' });
  });

  it('a payment back of more than the credit is more than what was picked (B284)', () => {
    const credit = { id: 'credit', openCents: -900, totalCents: 12_100, date: '2026-01-01', number: 'credit' };
    expect(pickOutcome(-1500, [credit])).toMatchObject({ status: 'more', differenceCents: -600 });
    expect(pickOutcome(-500, [credit])).toMatchObject({ status: 'less', staysOpen: { credit: -400 } });
  });
});
