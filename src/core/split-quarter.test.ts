import { describe, expect, it } from 'vitest';
import { type QuarterBooks } from './quarter-state';
import { outsideReturn, splitQuarterWarning } from './split-quarter';
import { quarterRange } from './vat-closing';

const books = (b: Partial<QuarterBooks> = {}): QuarterBooks => ({ locks: [], imports: [], start: null, vatStart: null, ...b });
const xaf = (from: string, to: string) => ({ from, to, format: 'xaf_4_0' });
const outside = (year: number, q: number, b: QuarterBooks) => outsideReturn(quarterRange(year, q), b);

describe('outsideReturn', () => {
  it('is the imported part of a quarter', () => {
    const b = books({ imports: [xaf('2025-01-01', '2025-11-30')], start: '2025-01-01', vatStart: '2025-12-01' });
    expect(outside(2025, 4, b)).toEqual({
      reason: 'imported',
      through: '2025-11-30',
      message: 'De cijfers tot en met 30-11-2025 zitten niet in deze aangifte, want die dagen komen uit de auditfile. Neem ze over uit je vorige pakket en tel ze erbij op voordat je aangifte doet, ook bij een suppletie.',
    });
    expect([1, 2, 3].map((q) => outside(2025, q, b))).toEqual([null, null, null]);
    expect(outside(2026, 1, b)).toBeNull();
  });

  it('is the part of a quarter before the start of the VAT in Daelder', () => {
    expect(outside(2025, 4, books({ start: '2025-11-14', vatStart: '2025-11-15' }))).toEqual({
      reason: 'before_start',
      through: '2025-11-14',
      message: 'De cijfers tot en met 14-11-2025 zitten niet in deze aangifte, want je boekhouding in Daelder begint op 15-11-2025. Had je daarvoor al btw aan te geven, neem die dan over uit je vorige pakket en tel die erbij op voordat je aangifte doet, ook bij een suppletie.',
    });
  });

  it('is nothing for a start on the first day of a quarter, without a start, and for a quarter before it', () => {
    expect(outside(2025, 4, books({ start: '2025-10-01', vatStart: '2025-10-01' }))).toBeNull();
    expect(outside(2025, 4, books())).toBeNull();
    expect(outside(2025, 3, books({ start: '2025-11-15', vatStart: '2025-11-15' }))).toBeNull();
  });
});

describe('splitQuarterWarning', () => {
  it('says that the return comes from two packages when the auditfile stops inside a quarter', () => {
    expect(splitQuarterWarning('2025-11-30')).toBe(
      'De auditfile loopt tot en met 30-11-2025, en dat is niet de laatste dag van een btw-kwartaal. De aangifte over kwartaal 4 van 2025 stel je daarom samen uit twee pakketten: tot en met 30-11-2025 uit je vorige pakket, vanaf 01-12-2025 uit Daelder.',
    );
    expect(splitQuarterWarning('2025-12-31')).toBeNull();
    expect(splitQuarterWarning('2025-09-30')).toBeNull();
  });
});
