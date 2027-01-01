import { describe, expect, it } from 'vitest';
import { korDayChoices, vatSettingWithKor } from './kor';

// B273: the small businesses scheme (KOR) as an answer on the first setup.

describe('korDayChoices: the first days of a quarter the scheme can apply from', () => {
  it.each([
    ['a start at the start of a quarter', '2027-01-01', '2027-02-10', ['2027-04-01', '2027-07-01', '2027-10-01', '2028-01-01']],
    ['a start in the middle of a quarter', '2027-02-15', '2027-02-20', ['2027-04-01', '2027-07-01', '2027-10-01', '2028-01-01']],
    ['a start on the last day of a quarter', '2027-03-31', '2027-02-20', ['2027-04-01', '2027-07-01', '2027-10-01', '2028-01-01']],
    ['a start in the past', '2026-01-01', '2027-02-10', ['2026-04-01', '2026-07-01', '2026-10-01', '2027-01-01', '2027-04-01', '2027-07-01', '2027-10-01', '2028-01-01']],
    ['a start in the future', '2028-05-01', '2027-02-10', ['2028-07-01', '2028-10-01', '2029-01-01', '2029-04-01']],
    ['no start: from a year before this quarter', null, '2027-05-10', ['2026-07-01', '2026-10-01', '2027-01-01', '2027-04-01', '2027-07-01', '2027-10-01', '2028-01-01', '2028-04-01']],
    ['the last day of a year', '2026-10-01', '2026-12-31', ['2027-01-01', '2027-04-01', '2027-07-01', '2027-10-01']],
    ['the first day of a year', '2026-10-01', '2027-01-01', ['2027-01-01', '2027-04-01', '2027-07-01', '2027-10-01', '2028-01-01']],
  ])('%s', (_name, start, today, expected) => {
    expect(korDayChoices(start, today)).toEqual(expected);
  });

  it('takes a date that is still being typed', () => {
    // No real date yet: as without a start date.
    for (const start of ['0002-01-01', '20266-01-01', '']) expect(korDayChoices(start, '2027-05-10')).toEqual(korDayChoices(null, '2027-05-10'));
    // Nothing is booked before 2000, so no day before it either.
    expect(korDayChoices('0202-01-01', '2027-05-10')[0]).toBe('2000-01-01');
    expect(korDayChoices('9999-05-01', '2027-05-10')).toEqual(['9999-07-01', '9999-10-01']);
  });
});

describe('vatSettingWithKor: what the answer stores', () => {
  const none = { vatPeriod: 'none', vatExemptFrom: null };
  it.each([
    ['from the start', null, '2027-01-01', none],
    ['from the start, without a start date', null, null, none],
    ['a day before the start', '2026-10-01', '2027-01-01', none],
    ['the day of the start', '2027-01-01', '2027-01-01', none],
    ['a day after the start', '2027-04-01', '2027-01-01', { vatPeriod: 'quarter', vatExemptFrom: '2027-04-01' }],
    ['a day without a start date', '2027-04-01', null, { vatPeriod: 'quarter', vatExemptFrom: '2027-04-01' }],
  ])('%s', (_name, korFrom, start, expected) => {
    expect(vatSettingWithKor(korFrom, start)).toEqual(expected);
  });
});
