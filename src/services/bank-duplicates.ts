import { sql } from 'drizzle-orm';
import { type StoredTransaction, possibleDuplicates } from '@/core/bank-duplicates';
import { type Tx } from '@/db/types';
import { type Ctx } from './context';

/** Per unbooked transaction the other one it may be a duplicate of, oldest first (B231). `ids`: only for these. */
export async function loadPossibleDuplicates(tx: Tx, ctx: Ctx, ids?: readonly string[]): Promise<Map<string, StoredTransaction>> {
  if (ids?.length === 0) return new Map();
  const payment = sql`bank_account_id, booking_date, amount_cents`;
  const counting = sql`administration_id = ${ctx.administrationId} and duplicate_of_id is null`;
  const r = await tx.execute<{ id: string; import_id: string; bank_account_id: string; date: string; cents: string; iban: string | null; booked: boolean }>(sql`
    select id, import_id, bank_account_id, booking_date::text as date, amount_cents::text as cents, counterparty_iban as iban, journal_entry_id is not null as booked
      from bank_transactions
     where ${counting} and (${payment}) in (
       select ${payment} from bank_transactions
        where ${counting} ${ids ? sql`and journal_entry_id is null and id = any(${sql.param([...ids])}::uuid[])` : sql``}
        group by ${payment} ${ids ? sql`` : sql`having count(distinct import_id) > 1 and bool_or(journal_entry_id is null)`})
     order by booking_date, id`);
  const hints = possibleDuplicates(
    r.rows.map((t) => ({ id: t.id, importId: t.import_id, bankAccountId: t.bank_account_id, bookingDate: t.date, amountCents: Number(t.cents), counterpartyIban: t.iban, booked: t.booked })),
  );
  return ids ? new Map(ids.flatMap((id) => (hints.has(id) ? [[id, hints.get(id)!]] : []))) : hints;
}
