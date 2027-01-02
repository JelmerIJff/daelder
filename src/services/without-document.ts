import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { OPEN_ITEM_ROLES } from '@/core/clearing-balance';
import { type WithoutDocumentLine } from '@/core/manual-entry';
import { journalLines, ledgerAccounts } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { type Ctx } from './context';
import { read } from './run';

/** A line on debtors or creditors that belongs to no document: what Openstaande posten calls "zonder factuur" and "zonder bon". */
export const withoutDocumentLine = or(
  and(eq(ledgerAccounts.systemRole, 'debtors'), isNull(journalLines.salesInvoiceId)),
  and(eq(ledgerAccounts.systemRole, 'creditors'), isNull(journalLines.purchaseDocumentId)),
)!;

/**
 * What stands on debtors and creditors without a document, per account and debit positive; nothing for a zero balance
 * (B280). With `lock` nobody else books such a line until this transaction is over, so two entries cannot both settle it.
 */
export async function loadWithoutDocument(tx: Tx, administrationId: string, { lock = false }: { lock?: boolean } = {}): Promise<Map<string, number>> {
  if (lock) {
    await tx.select({ id: ledgerAccounts.id }).from(ledgerAccounts).where(and(eq(ledgerAccounts.administrationId, administrationId), inArray(ledgerAccounts.systemRole, [...OPEN_ITEM_ROLES]))).orderBy(asc(ledgerAccounts.id)).for('no key update');
  }
  const rows = await tx
    .select({ id: ledgerAccounts.id, cents: sql<string>`sum(${journalLines.amountCents})::text` })
    .from(journalLines)
    .innerJoin(ledgerAccounts, and(eq(ledgerAccounts.administrationId, journalLines.administrationId), eq(ledgerAccounts.id, journalLines.ledgerAccountId)))
    .where(and(eq(journalLines.administrationId, administrationId), withoutDocumentLine))
    .groupBy(ledgerAccounts.id);
  return new Map(rows.flatMap((r) => (Number(r.cents) === 0 ? [] : [[r.id, Number(r.cents)] as const])));
}

/** The lines of a manual entry on debtors and creditors without a document, with their place in the entry. */
export function withoutDocumentLines(lines: readonly { ledgerAccountId: string; amountCents: number; salesInvoiceId: string | null; purchaseDocumentId: string | null }[], roleOf: (accountId: string) => string | null): (WithoutDocumentLine & { index: number })[] {
  return lines.flatMap((l, index) => {
    const role = roleOf(l.ledgerAccountId);
    const without = (role === 'debtors' && !l.salesInvoiceId) || (role === 'creditors' && !l.purchaseDocumentId);
    return without ? [{ index, accountId: l.ledgerAccountId, role, amountCents: l.amountCents }] : [];
  });
}

/** For the form of a manual entry. */
export async function getWithoutDocument(ctx: Ctx): Promise<{ ledgerAccountId: string; balanceCents: number }[]> {
  return read(ctx, async (tx) => [...(await loadWithoutDocument(tx, ctx.administrationId))].map(([ledgerAccountId, balanceCents]) => ({ ledgerAccountId, balanceCents })));
}
