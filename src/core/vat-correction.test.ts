import { describe, expect, it } from 'vitest';
import { quarterRange } from './vat-closing';
import {
  correctableThrough,
  correctionTerm,
  correctionVatDate,
  isCorrectable,
  vatCalendar,
} from './vat-correction';

describe('correctionVatDate (B250: always in the first quarter without a return)', () => {
  it.each([
    ['2026-02-12', '2026-07-01', 'earlier: the first day'],
    ['2026-06-30', '2026-07-01', 'the day before: the first day'],
    ['2026-07-01', '2026-07-01', 'the first day itself'],
    ['2026-08-15', '2026-08-15', 'in the quarter: the booking date'],
    ['2026-09-30', '2026-09-30', 'the last day itself'],
    ['2026-10-01', '2026-09-30', 'later: the last day'],
  ])('%s -> %s (%s)', (bookingDate, expected) => {
    expect(correctionVatDate(bookingDate, quarterRange(2026, 3))).toBe(expected);
  });
});

describe('time limits (B250, B252)', () => {
  it('a quarter can be corrected through the fifth year after its own year', () => {
    expect(correctableThrough('2024-03-31')).toBe('2029-12-31');
    expect(correctableThrough('2024-12-31')).toBe('2029-12-31');
    expect(isCorrectable('2024-03-31', '2029-12-31')).toBe(true);
    expect(isCorrectable('2024-03-31', '2030-01-01')).toBe(false);
  });
});

const TERM_PASSED =
  'De Belastingdienst neemt correcties aan tot en met vijf jaar na het jaar van het kwartaal. Voor Q1 2026 was dat 31-12-2031, en die dag is voorbij. ' +
  'De Belastingdienst zegt niet duidelijk of een correctie dan nog mee kan in een aangifte of een suppletie. Vraag dat aan de BelastingTelefoon voordat je iets aangeeft.';
const REVERSE = ' Kan het niet meer, boek dan tegen wat hier open staat.';

describe('the term of a correction that is not declared yet (B250)', () => {
  it('says nothing up to and including the last day', () => {
    expect(correctionTerm('2026-03-31', '2031-12-31')).toEqual({ correctableThrough: '2031-12-31', termPassed: false, termNotice: null });
  });

  it('after that day says what to ask and what to do otherwise', () => {
    expect(correctionTerm('2026-03-31', '2032-01-01')).toEqual({ correctableThrough: '2031-12-31', termPassed: true, termNotice: TERM_PASSED + REVERSE });
    expect(correctionTerm('2026-03-31', '2032-01-01', 'closed_supplement').termNotice).toBe(`${TERM_PASSED} Kan het niet meer, laat de suppletie dan heropenen en boek de correcties tegen.`);
  });

  it('has no notice when there is nothing left to declare', () => {
    expect(correctionTerm('2026-03-31', '2032-01-01', 'nothing')).toEqual({ correctableThrough: '2031-12-31', termPassed: true, termNotice: null });
  });
});

describe('where VAT can still go (B250)', () => {
  const calendar = vatCalendar([
    { from: '', to: '2025-12-31', reason: 'voor de start' },
    { from: '2026-01-01', to: '2026-03-31', reason: 'dicht', isReturn: true },
    { from: '2026-04-01', to: '2026-06-30', reason: 'dicht', isReturn: true },
  ]);

  it('a quarter with a return takes corrections, with a VAT date after the last return', () => {
    expect([calendar.closedOn('2026-02-01'), calendar.correctionOn('2026-02-01', '2026-02-01')]).toEqual(['dicht', '2026-07-01']);
    expect(calendar.correctionOn('2026-03-31', '2026-08-12')).toBe('2026-08-12');
    expect(calendar.correctionOn('2026-04-01', '2026-11-02')).toBe('2026-09-30');
  });

  it('an open quarter and a period closed elsewhere take none', () => {
    expect([calendar.closedOn('2026-07-01'), calendar.correctionOn('2026-07-01', '2026-07-01')]).toEqual([null, null]);
    expect([calendar.closedOn('2025-11-01'), calendar.correctionOn('2025-11-01', '2026-07-01')]).toEqual(['voor de start', null]);
    expect(vatCalendar([]).correctionOn('2026-02-01', '2026-02-01')).toBeNull();
  });
});
