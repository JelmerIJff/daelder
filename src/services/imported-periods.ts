import { type SQL, eq, sql } from 'drizzle-orm';
import { type QuarterBooks, bookableFrom } from '@/core/quarter-state';
import { ledgerImports } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { type Ctx } from './context';
import { read } from './run';

/** The imported periods: of an auditfile, or the year before an opening balance. */
export function loadImports(tx: Tx, administrationId: string): Promise<QuarterBooks['imports'][number][]> {
  return tx.select({ from: ledgerImports.periodStart, to: ledgerImports.periodEnd, format: ledgerImports.format }).from(ledgerImports).where(eq(ledgerImports.administrationId, administrationId));
}

/** The same for a screen that says what a date in or before such a period means (B267). */
export function getImports(ctx: Ctx): Promise<QuarterBooks['imports'][number][]> {
  return read(ctx, (tx) => loadImports(tx, ctx.administrationId));
}

/** The first day that takes entries; null without an import or an opening balance. */
export async function loadBookableFrom(tx: Tx, administrationId: string): Promise<string | null> {
  return bookableFrom(await loadImports(tx, administrationId));
}

// What is still to be done with a bank transaction: one rule for every list and every count (B271). `t` is the name
// of bank_transactions in the query. A transaction from before the start is in the import or the opening balance.

const notHandled = (t: string) => sql`${sql.raw(t)}.journal_entry_id is null and ${sql.raw(t)}.duplicate_of_id is null`;
const importedThrough = (administrationId: string) => sql`coalesce((select max(i.period_end) from ledger_imports i where i.administration_id = ${administrationId}), '-infinity'::date)`;

/** Still to be processed: not booked, not marked as a duplicate (B231), and not from before the start. */
export function toProcess(administrationId: string, t = 'bank_transactions'): SQL {
  return sql`(${notHandled(t)} and ${sql.raw(t)}.booking_date > ${importedThrough(administrationId)})`;
}

/** The derived status `before_start`: not booked, not marked as a duplicate, and from before the start. */
export function beforeStart(administrationId: string, t = 'bank_transactions'): SQL {
  return sql`(${notHandled(t)} and ${sql.raw(t)}.booking_date <= ${importedThrough(administrationId)})`;
}
