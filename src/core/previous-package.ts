const NAMED = 3;
const and = new Intl.ListFormat('nl');

/** What the previous package called an imported entry (B288), or null for any other entry. */
export function previousPackageText(e: {
  previousJournalId: string | null;
  previousJournalDescription: string | null;
  previousTransactionNr: string | null;
  lines: readonly { previousDocRef: string | null }[];
}): string | null {
  if (e.previousTransactionNr === null) return null;
  const name = e.previousJournalDescription;
  const journal = name && name !== e.previousJournalId ? `${name} (${e.previousJournalId})` : e.previousJournalId;
  // Some packages repeat the number of the entry as the reference of its document.
  const refs = [...new Set(e.lines.map((l) => l.previousDocRef))].filter((r): r is string => r !== null && r !== e.previousTransactionNr);
  const named = refs.length > NAMED ? `${refs.slice(0, NAMED).join(', ')} en nog ${refs.length - NAMED}` : and.format(refs);
  const documents = refs.length === 0 ? '' : `, ${refs.length === 1 ? 'document' : 'documenten'} ${named}`;
  return `In het vorige pakket: dagboek ${journal}, boeking ${e.previousTransactionNr}${documents}.`;
}
