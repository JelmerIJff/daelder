import { describe, expect, it } from 'vitest';
import { type QuarterBooks, bookableFrom, importedDate, isPartlyImportedToYearEnd, openQuarters, quarterState } from './quarter-state';
import { quarterRange } from './vat-closing';

const books = (b: Partial<QuarterBooks> = {}): QuarterBooks => ({ locks: [], imports: [], start: null, vatStart: null, ...b });
const xaf = (from: string, to: string) => ({ from, to, format: 'xaf_4_0' });
const states = (year: number, b: QuarterBooks) => [1, 2, 3, 4].map((q) => quarterState(quarterRange(year, q), b));

describe('quarterState', () => {
  it('is open without anything that closes it', () => expect(states(2026, books())).toEqual(['open', 'open', 'open', 'open']));

  it('is closed with a VAT lock or a closed year', () => {
    expect(states(2026, books({ locks: [{ startDate: '2026-01-01', endDate: '2026-03-31' }] }))).toEqual(['closed', 'open', 'open', 'open']);
    expect(states(2026, books({ locks: [{ startDate: '2026-01-01', endDate: '2026-12-31' }] }))).toEqual(['closed', 'closed', 'closed', 'closed']);
  });

  it('is imported when the auditfile holds its last day, and open when it holds only its first part', () => {
    expect(states(2025, books({ imports: [xaf('2025-01-01', '2025-12-31')], start: '2025-01-01' }))).toEqual(['imported', 'imported', 'imported', 'imported']);
    expect(states(2025, books({ imports: [xaf('2025-01-01', '2025-11-30')], start: '2025-01-01' }))).toEqual(['imported', 'imported', 'imported', 'open']);
    expect(states(2025, books({ imports: [xaf('2025-01-01', '2025-09-30')], start: '2025-01-01' }))).toEqual(['imported', 'imported', 'imported', 'open']);
    expect(states(2025, books({ imports: [xaf('2025-02-15', '2025-09-30')], start: '2025-02-15' }))).toEqual(['imported', 'imported', 'imported', 'open']);
  });

  it('stays imported when its year is closed, unlike the quarter with a return of its own', () => {
    expect(states(2025, books({ imports: [xaf('2025-01-01', '2025-11-30')], start: '2025-01-01', locks: [{ startDate: '2025-01-01', endDate: '2025-12-31' }] }))).toEqual(['imported', 'imported', 'imported', 'closed']);
  });

  it('lies before the start when it ends before it; an opening balance is a start and no import', () => {
    expect(states(2025, books({ start: '2025-05-15' }))).toEqual(['before_start', 'open', 'open', 'open']);
    expect(states(2024, books({ imports: [{ from: '2024-01-01', to: '2024-12-31', format: 'opening_balance' }], start: '2025-01-01' }))).toEqual(['before_start', 'before_start', 'before_start', 'before_start']);
  });
});

describe('a quarter from the date without returns (B270)', () => {
  const exempt = (b: Partial<QuarterBooks> = {}) => books({ vatExemptFrom: '2026-10-01', ...b });

  it('has no return; the quarters before it stay as they are', () => {
    expect(states(2026, exempt())).toEqual(['open', 'open', 'open', 'no_return']);
    expect(states(2027, exempt())).toEqual(['no_return', 'no_return', 'no_return', 'no_return']);
    expect(states(2026, exempt({ start: '2026-04-01', locks: [{ startDate: '2026-04-01', endDate: '2026-06-30' }] }))).toEqual(['before_start', 'closed', 'open', 'no_return']);
  });

  it('is closed or imported when its year is', () => {
    expect(states(2026, exempt({ locks: [{ startDate: '2026-01-01', endDate: '2026-12-31' }] }))).toEqual(['closed', 'closed', 'closed', 'closed']);
    expect(states(2026, exempt({ imports: [xaf('2026-01-01', '2026-12-31')] }))).toEqual(['imported', 'imported', 'imported', 'imported']);
  });

  it('does not hold up closing the year', () => {
    expect(openQuarters(2026, exempt()).map((q) => q.quarter)).toEqual([1, 2, 3]);
    expect(openQuarters(2027, exempt())).toEqual([]);
  });
});

describe('openQuarters', () => {
  it('are the quarters that closing the year asks for', () => {
    const numbers = (year: number, b: QuarterBooks) => openQuarters(year, b).map((q) => q.quarter);
    expect(numbers(2025, books())).toEqual([1, 2, 3, 4]);
    expect(numbers(2025, books({ imports: [xaf('2025-01-01', '2025-12-31')], start: '2025-01-01' }))).toEqual([]);
    expect(numbers(2025, books({ imports: [xaf('2025-01-01', '2025-11-30')], start: '2025-01-01' }))).toEqual([4]);
    expect(numbers(2025, books({ start: '2025-05-15', locks: [{ startDate: '2025-04-01', endDate: '2025-06-30' }] }))).toEqual([3, 4]);
  });
});

describe('isPartlyImportedToYearEnd', () => {
  it.each([
    ['a whole year', '2025-01-01', '2025-12-31', [false, false, false]],
    ['up to and including November', '2025-01-01', '2025-11-30', [false, false, false]],
    ['from February', '2025-02-15', '2025-12-31', [false, true, false]],
    ['across two years', '2025-07-01', '2026-06-30', [false, true, false]],
  ])('%s', (_n, from, to, expected) => expect([2024, 2025, 2026].map((y) => isPartlyImportedToYearEnd(y, { imports: [{ from, to, format: 'xaf_4_0' }] }))).toEqual(expected));
  it('not for an opening balance', () => expect(isPartlyImportedToYearEnd(2025, { imports: [{ from: '2025-02-01', to: '2025-12-31', format: 'opening_balance' }] })).toBe(false));
});

describe('bookableFrom', () => {
  it('is the day after an import or an opening balance; nothing can be booked up to then', () => {
    expect(bookableFrom([])).toBeNull();
    expect(bookableFrom([xaf('2025-01-01', '2025-11-30')])).toBe('2025-12-01');
    expect(bookableFrom([{ from: '2024-01-01', to: '2024-12-31', format: 'opening_balance' }])).toBe('2025-01-01');
  });
});

describe('importedDate', () => {
  const imports = [xaf('2025-02-15', '2025-11-30')];
  it.each([
    ['2025-02-14', { where: 'before', from: '2025-02-15' }],
    ['2025-02-15', { where: 'inside', through: '2025-11-30' }],
    ['2025-11-30', { where: 'inside', through: '2025-11-30' }],
    ['2025-12-01', null],
  ])('%s', (date, expected) => expect(importedDate(date, imports)).toEqual(expected));
  it('is null without an auditfile, and for an opening balance', () => {
    expect(importedDate('2025-02-14', [])).toBeNull();
    expect(importedDate('2024-06-01', [{ from: '2024-01-01', to: '2024-12-31', format: 'opening_balance' }])).toBeNull();
  });
});
