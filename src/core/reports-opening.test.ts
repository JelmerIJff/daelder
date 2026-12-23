import { describe, expect, it } from 'vitest';
import { type ReportLine, ledgerStatement } from './reports';

// An opening balance entry (XAF import, B33-B37) is dated on the first day of the imported year. On a
// ledger card and in the trial balance for a period starting that day it is the opening balance, as in
// the kolommenbalans of the previous package (Moneybird), not a movement of the period (B56).
const line = (entryNo: number, date: string, amountCents: number, sourceType: string): ReportLine => ({
  entryId: `e${entryNo}`,
  entryNo,
  date,
  vatDate: date,
  sourceType,
  entryDescription: 'x',
  lineNo: 1,
  accountId: 'A',
  amountCents,
});

describe('ledgerStatement with an opening balance entry', () => {
  const lines = [line(1, '2025-01-01', 65000, 'opening_balance'), line(2, '2025-01-01', 10000, 'ledger_import'), line(3, '2025-03-01', -5000, 'ledger_import')];

  it('counts the opening balance entry on the period start as opening balance, not as debit', () => {
    const s = ledgerStatement('A', lines, { from: '2025-01-01', to: '2025-12-31' });
    expect(s).toMatchObject({ openingBalanceCents: 65000, debitCents: 10000, creditCents: 5000, closingBalanceCents: 70000 });
    expect(s.lines.map((l) => l.entryNo)).toEqual([2, 3]);
    expect(s.lines[0]!.balanceCents).toBe(75000);
  });

  it('keeps it a movement in a period that starts earlier', () => {
    const s = ledgerStatement('A', lines, { from: '2024-12-01', to: '2025-12-31' });
    expect(s).toMatchObject({ openingBalanceCents: 0, debitCents: 75000, creditCents: 5000, closingBalanceCents: 70000 });
  });

  it('keeps an ordinary entry on the period start a movement', () => {
    const s = ledgerStatement('A', [line(1, '2025-01-01', 700, 'manual')], { from: '2025-01-01', to: '2025-12-31' });
    expect(s).toMatchObject({ openingBalanceCents: 0, debitCents: 700 });
  });
});
