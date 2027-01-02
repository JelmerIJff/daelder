import { describe, expect, it } from 'vitest';
import { clearingNotice, withoutDocumentNotice } from './clearing-balance';

describe('clearingNotice (B247)', () => {
  const on = (role: string | null, balanceCents: number) => clearingNotice({ role, name: 'Tussenrekening', balanceCents, date: '2025-03-31' });

  it('says nothing about a zero balance, or another account', () => {
    expect(on('transfers', 0)).toBeNull();
    expect(on('suspense', 0)).toBeNull();
    expect(on('debtors', 100)).toBeNull();
    expect(on(null, 100)).toBeNull();
  });

  it('transfers: can be right around the last day, and what to check when it is not', () => {
    const notice = on('transfers', 25_000)!;
    expect(notice).toContain('Op 31 maart 2025 staat er nog EUR 250,00 op Tussenrekening.');
    expect(notice).toContain('Dat kan kloppen');
    expect(notice).toContain('beide kanten');
    // Credit: the money came in, and the other half is not booked.
    expect(on('transfers', -25_000)).toContain('EUR -250,00');
  });

  it('suspense: find out where the amounts belong', () => {
    const notice = on('suspense', -1)!;
    expect(notice).toContain('Op 31 maart 2025 staat er nog EUR -0,01 op Tussenrekening.');
    expect(notice).toContain('Zoek uit waar');
    expect(notice).not.toContain('beide kanten');
  });
});

describe('withoutDocumentNotice: debtors or creditors without a document at the end of a year (B280)', () => {
  const on = (role: string | null, balanceCents: number) => withoutDocumentNotice({ role, name: 'Debiteuren', balanceCents, date: '2025-12-31' });

  it('says nothing about a zero balance, or another account', () => {
    expect([on('debtors', 0), on('creditors', 0), on('suspense', 100), on(null, 100)]).toEqual([null, null, null, null]);
  });

  it('says how much and on which side, that it can be right, and what the user can do', () => {
    expect(on('debtors', -12_100)).toBe(
      'Op 31 december 2025 staat er EUR 121,00 (credit) op Debiteuren zonder factuur, bijvoorbeeld een vooruitbetaling of een creditfactuur van voor de start. Hoort het bij een factuur die er nu wel is, of komt het niet meer terug? Verreken het dan of boek het af met een memoriaalboeking. Anders mag het blijven staan.',
    );
    expect(on('creditors', 500)).toMatch(/EUR 5,00 \(debet\) op Debiteuren zonder bon, .* bij een bon die er nu wel is/);
  });
});
