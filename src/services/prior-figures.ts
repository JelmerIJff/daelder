import { and, eq, gte, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type PriorPart, type PriorRubrics, type VatOnAccounts, otherPriorFiguresText, priorProposal, priorRubricsSchema, priorTotals, priorVatWarning } from '@/core/prior-figures';
import { type QuarterBooks, type Range } from '@/core/quarter-state';
import { type BalanceLeft, importedThrough } from '@/core/split-quarter';
import { quarterOf } from '@/core/vat-closing';
import { ledgerImports, vatReturns } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { type VatLineRow, toClosingLine } from './vat-corrections';
import { storedReturn } from './vat-return';

/** The figures of the previous package over the imported days of a quarter that is closed in Daelder (B268). */

export const priorFiguresSchema = z.object({
  through: z.string().describe('De laatste dag uit de auditfile: de cijfers gaan over de eerste dag van het kwartaal tot en met deze dag.'),
  proposal: z.boolean().describe('True bij een open kwartaal: dit is het voorstel uit de auditfile. De gebruiker vergelijkt het bij het afsluiten in de app met het btw-overzicht van het vorige pakket over die dagen, en past aan wat verschilt. False: de vastgelegde cijfers.'),
  source: z.enum(['auditfile', 'entered']).describe('auditfile: gelijk aan het voorstel uit de auditfile. entered: bij het afsluiten aangepast.'),
  rubrics: priorRubricsSchema.describe('Exact per rubriek, in centen. Samen met parts is dit vatReturn.'),
  due5aCents: z.number().int(),
  input5bCents: z.number().int(),
  totalCents: z.number().int().describe('5a min 5b: positief is te betalen.'),
  onVatAccounts: z
    .object({ dueCents: z.number().int().describe('Op Te betalen btw.'), deductibleCents: z.number().int().describe('Op Te vorderen btw.') })
    .describe('Ter vergelijking: wat de auditfile in die dagen op de btw-rekeningen heeft geboekt, met het teken van 5a en 5b, ook zonder btw-rubriek.'),
  warning: z.string().nullable().describe('Gevuld als de btw in de cijfers niet gelijk is aan onVatAccounts. Dat kan kloppen en houdt niets tegen. Geef door.'),
});
export type PriorFigures = z.infer<typeof priorFiguresSchema>;

/** What the auditfile has from `start` up to `through`, with the VAT of its opening balance left out: that is of before those days. */
export async function loadPriorProposal(tx: Tx, administrationId: string, start: string, through: string): Promise<ReturnType<typeof priorProposal>> {
  const { rows } = await tx.execute<VatLineRow>(sql`
    select l.amount_cents::text as amount_cents, l.vat_rubric, l.vat_component, a.system_role
      from journal_entries e
      join journal_lines l on l.administration_id = e.administration_id and l.entry_id = e.id
      join ledger_accounts a on a.administration_id = l.administration_id and a.id = l.ledger_account_id
     where e.administration_id = ${administrationId} and e.vat_date between ${start}::date and ${through}::date
       and e.ledger_import_id is not null and e.source_type <> 'opening_balance'
       and (l.vat_rubric is not null or a.system_role in ('vat_payable', 'vat_receivable'))`);
  return priorProposal(rows.map(toClosingLine));
}

export function priorFiguresView(o: { through: string; proposal: boolean; source: PriorFigures['source']; rubrics: PriorRubrics; onAccounts: VatOnAccounts }): PriorFigures {
  const { due5aCents, input5bCents, totalCents } = priorTotals(o.rubrics);
  return {
    through: o.through,
    proposal: o.proposal,
    source: o.source,
    rubrics: o.rubrics,
    due5aCents,
    input5bCents,
    totalCents,
    onVatAccounts: o.onAccounts,
    warning: priorVatWarning({ due5aCents, input5bCents }, o.onAccounts),
  };
}

/**
 * Why a balance stays on the VAT accounts after the return over this quarter with these figures, or null: what the import left
 * there from before, or had other than the figures. Of the quarter itself only the imported entries count, because its own
 * entries are cleared. VAT transfers count whenever they were booked, so that one booked later settles the balance.
 * Corrections count when an earlier return took them along, and the entries of a supplement never: they clear each other.
 */
export async function vatBalanceLeft(tx: Tx, administrationId: string, { start }: Range, prior: Pick<PriorFigures, 'due5aCents' | 'input5bCents' | 'onVatAccounts'>): Promise<BalanceLeft | null> {
  const { rows } = await tx.execute<{ payable: string; receivable: string }>(sql`
    select coalesce(sum(x.amount_cents) filter (where x.system_role = 'vat_payable'), 0)::text as payable,
           coalesce(sum(x.amount_cents) filter (where x.system_role = 'vat_receivable'), 0)::text as receivable
      from (select l.amount_cents, a.system_role
              from ledger_accounts a
              join journal_lines l on l.administration_id = a.administration_id and l.ledger_account_id = a.id
              join journal_entries e on e.administration_id = l.administration_id and e.id = l.entry_id
             where a.administration_id = ${administrationId} and a.system_role in ('vat_payable', 'vat_receivable')
               and (e.vat_date < ${start}::date or e.ledger_import_id is not null or app.is_vat_transfer(e.administration_id, e.id))
               and not exists (select 1 from vat_returns s where s.administration_id = e.administration_id and s.id = e.vat_return_id and s.kind = 'supplement')
               and not exists (select 1 from vat_corrections c
                                 left join vat_returns r on r.administration_id = c.administration_id and r.id = c.declared_in_vat_return_id
                                where c.administration_id = e.administration_id and c.entry_id = e.id
                                  and (r.id is null or r.kind <> 'return' or r.period_start >= ${start}::date))) x`);
  const { payable, receivable } = rows[0]!;
  const left = [BigInt(payable) + BigInt(prior.due5aCents), BigInt(receivable) - BigInt(prior.input5bCents)];
  if (left.every((cents) => cents === 0n)) return null;
  // What of it the figures explain: their VAT against what the auditfile put on the VAT accounts in those days. The rest is of the books.
  const figures = [BigInt(prior.due5aCents) - BigInt(prior.onVatAccounts.dueCents), BigInt(prior.onVatAccounts.deductibleCents) - BigInt(prior.input5bCents)];
  const ofFigures = figures.some((cents) => cents !== 0n);
  const ofBooks = left.some((cents, i) => cents !== figures[i]);
  return ofFigures && ofBooks ? 'both' : ofFigures ? 'figures' : 'books';
}

/** The figures in the return over a quarter, stored or still a proposal. */
export type ReturnPriorPart = PriorPart & { proposal: boolean; /** Set when that return has other figures than the auditfile. */ message: string | null };

/**
 * For the reports: the figures of the previous package in the returns over the quarters around a period. Of an open
 * quarter that is the proposal, as in `getVatQuarter`. A quarter that was closed without them has none.
 */
export async function loadPriorParts(tx: Tx, administrationId: string, books: QuarterBooks, period: { from: string; to: string }): Promise<ReturnPriorPart[]> {
  const files = await tx.select({ to: ledgerImports.periodEnd }).from(ledgerImports).where(and(eq(ledgerImports.administrationId, administrationId), gte(ledgerImports.periodEnd, period.from), lte(ledgerImports.periodStart, period.to)));
  const out: ReturnPriorPart[] = [];
  for (const start of new Set(files.map((f) => quarterOf(f.to).start))) {
    const quarter = quarterOf(start);
    const through = importedThrough(quarter, books);
    if (through === null || through < period.from || start > period.to) continue;
    const [closed] = await tx
      .select({ rubrics: vatReturns.rubrics })
      .from(vatReturns)
      .where(and(eq(vatReturns.administrationId, administrationId), eq(vatReturns.periodStart, start), eq(vatReturns.kind, 'return'), isNull(vatReturns.reopenedAt)));
    const proposal = await loadPriorProposal(tx, administrationId, start, through);
    if (!closed) {
      out.push({ from: start, through, rubrics: proposal.rubrics, proposal: true, message: null });
      continue;
    }
    const { prior, vatReturn } = storedReturn(closed);
    if (!prior) continue;
    const part = { from: start, through, rubrics: prior.rubrics };
    const message = prior.source === 'entered' ? otherPriorFiguresText(part, priorTotals(proposal.rubrics).totalCents, vatReturn.total.exactCents) : null;
    out.push({ ...part, proposal: false, message });
  }
  return out.sort((a, b) => (a.from < b.from ? -1 : 1));
}
