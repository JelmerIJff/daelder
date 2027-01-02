import { describe, expect, it } from 'vitest';
import { previousPackageText } from './previous-package';

const entry = (over: object = {}, docRefs: (string | null)[] = []) => ({
  previousJournalId: 'M',
  previousJournalDescription: 'Memo',
  previousTransactionNr: '12',
  lines: docRefs.map((previousDocRef) => ({ previousDocRef })),
  ...over,
});

describe('previousPackageText (B288)', () => {
  it('names the journal and the number of the entry in the previous package', () => {
    expect(previousPackageText(entry())).toBe('In het vorige pakket: dagboek Memo (M), boeking 12.');
    expect(previousPackageText(entry({ previousJournalDescription: null }))).toBe('In het vorige pakket: dagboek M, boeking 12.');
    expect(previousPackageText(entry({ previousJournalDescription: 'M' }))).toBe('In het vorige pakket: dagboek M, boeking 12.');
  });

  it('names each document once, and not one with the number of the entry itself', () => {
    expect(previousPackageText(entry({}, ['F-1', null, 'F-1', '12']))).toBe('In het vorige pakket: dagboek Memo (M), boeking 12, document F-1.');
    expect(previousPackageText(entry({}, ['A', 'B', 'C']))).toBe('In het vorige pakket: dagboek Memo (M), boeking 12, documenten A, B en C.');
    expect(previousPackageText(entry({}, ['A', 'B', 'C', 'D', 'E']))).toBe('In het vorige pakket: dagboek Memo (M), boeking 12, documenten A, B, C en nog 2.');
  });

  it('has nothing for an entry without a number from before', () => {
    expect(previousPackageText(entry({ previousJournalId: null, previousJournalDescription: null, previousTransactionNr: null }))).toBeNull();
  });
});
