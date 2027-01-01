import { describe, expect, it } from 'vitest';
import { type ReversibleEntry, entryReversal } from './reversal';

// B242: the reversal of a purchase or a memoriaal entry takes its VAT out of the return it was in, as long as that is possible.

const TODAY = '2026-04-05';
const CLOSED = 'de btw van die periode is al afgesloten';
/** Closed up to and including a date, for entries and for VAT. */
const closed = ({ entries = '', vat = '' }: { entries?: string; vat?: string } = {}) => ({ entriesOn: (d: string) => d <= entries, vatOn: (d: string) => (d <= vat ? CLOSED : null) });
const goods: ReversibleEntry = { date: '2026-03-20', vatDate: '2026-03-20', vat: 'return' };
/** Invoiced on 2 April, delivered on 31 March: the VAT follows the delivery date (B166). */
const service: ReversibleEntry = { date: '2026-04-02', vatDate: '2026-03-31', vat: 'return' };

describe('the date and VAT date of a reversal', () => {
  it('are those of the booking while its period is open', () => {
    expect(entryReversal(goods, closed(), TODAY, 'stuk')).toEqual({ date: '2026-03-20', vatDate: '2026-03-20', notice: null });
    expect(entryReversal(service, closed(), TODAY, 'stuk')).toEqual({ date: '2026-04-02', vatDate: '2026-03-31', notice: null });
  });

  it('with the VAT quarter closed: today, no VAT date of its own, and what that means', () => {
    const r = entryReversal(goods, closed({ vat: '2026-03-31' }), TODAY, 'stuk');
    expect(r).toMatchObject({ date: TODAY, vatDate: null });
    expect(r.notice).toBe(
      'De btw van dit stuk hoort bij het eerste kwartaal van 2026, maar de btw van die periode is al afgesloten. De tegenboeking haalt de btw daarom uit het kwartaal waarin je tegenboekt. ' +
        'Dat mag als de correctie over het eerste kwartaal van 2026 in totaal hooguit EUR 1.000 is. Is het meer, dan is een suppletie bij de Belastingdienst nodig. Die kan Daelder nog niet maken.',
    );
  });

  it('a service delivered in a closed quarter keeps the date of the booking, which is in an open one', () => {
    expect(entryReversal(service, closed({ vat: '2026-03-31' }), TODAY, 'stuk')).toMatchObject({ date: '2026-04-02', vatDate: null, notice: expect.stringContaining('het eerste kwartaal van 2026') });
  });

  it('a closed year takes no entry, but its VAT can still be open', () => {
    const booked: ReversibleEntry = { date: '2025-12-30', vatDate: '2026-01-10', vat: 'return' };
    expect(entryReversal(booked, closed({ entries: '2025-12-31', vat: '2025-12-31' }), TODAY, 'stuk')).toEqual({ date: TODAY, vatDate: '2026-01-10', notice: null });
  });

  it('without VAT a closed VAT quarter does not matter', () => {
    const booked: ReversibleEntry = { ...goods, vat: 'none' };
    expect(entryReversal(booked, closed({ vat: '2026-03-31' }), TODAY, 'stuk')).toEqual({ date: '2026-03-20', vatDate: null, notice: null });
    expect(entryReversal(booked, closed({ entries: '2026-03-31', vat: '2026-03-31' }), TODAY, 'stuk')).toEqual({ date: TODAY, vatDate: null, notice: null });
  });

  it('is never before the booking', () => {
    expect(entryReversal({ date: '2026-05-01', vatDate: '2026-03-31', vat: 'return' }, closed({ vat: '2026-05-31' }), TODAY, 'stuk').date).toBe('2026-05-01');
  });

  it('a VAT transfer has no VAT for a return, but a closed VAT quarter does not take it either', () => {
    const transfer: ReversibleEntry = { ...goods, vat: 'accounts' };
    expect(entryReversal(transfer, closed(), TODAY, 'boeking')).toEqual({ date: '2026-03-20', vatDate: null, notice: null });
    expect(entryReversal(transfer, closed({ vat: '2026-03-31' }), TODAY, 'boeking')).toEqual({ date: TODAY, vatDate: null, notice: null });
  });

  it('names what is reversed', () => {
    const notice = (what: 'stuk' | 'boeking') => entryReversal(goods, closed({ vat: '2026-03-31' }), TODAY, what).notice!;
    expect(notice('boeking')).toMatch(/^De btw van deze boeking hoort bij het eerste kwartaal van 2026, maar /);
    expect(notice('stuk').slice('De btw van dit stuk'.length)).toBe(notice('boeking').slice('De btw van deze boeking'.length));
  });
});
