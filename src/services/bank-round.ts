import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { bankOfIban, guideFor, longDate } from '@/core/bank-guides';
import { type BalanceCheck, type ImportedDays, type RoundImport, UPDATE_REMINDERS, type UpdateReminder, checkBalance, reminderDue, updatedThrough } from '@/core/bank-round';
import { quarterPeriod, vatReturnDueDate } from '@/core/reports';
import { vatPeriodOn } from '@/core/vat-period';
import { addDays } from '@/core/sales-invoice';
import { today as todayInNl } from '@/core/today';
import { bankAccounts, bankImports, ledgerAccounts } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { type BankBooks, confirmedAfterSchema, differenceCauseShape, importedDays, loadBankBooks } from './bank-balance';
import { countProposals, lockedThroughDate } from './bank';
import { loadPossibleDuplicates } from './bank-duplicates';
import { type Ctx, ServiceError, notFound } from './context';
import { mutate, parseInput, read } from './run';
import { loadVatSetting } from './vat-period';

/**
 * Bringing the bank up to date by hand (PLAN.md fase 23): per account until which day it is, how to download the rest
 * at that bank, and whether the balances connect. Nothing here books anything.
 */

const date = z.string().describe('JJJJ-MM-DD');
const vatReturnSchema = z.object({ year: z.number().int(), quarter: z.number().int(), dueDate: date });
const dueSchema = z.object({
  through: date.describe('De laatste dag van de maand of het kwartaal dat nog niet compleet is.'),
  vatReturn: vatReturnSchema.nullable().describe('De btw-aangifte die op deze transacties wacht, als het kwartaal nog open staat.'),
});

export const bankRoundAccountSchema = z.object({
  id: z.uuid(),
  iban: z.string(),
  name: z.string(),
  updatedThrough: date.nullable().describe('Tot en met welke dag de bank is bijgewerkt; null als er nog geen bestand is ingelezen.'),
  fileThrough: date.nullable().describe('De laatste dag van de ingelezen bestanden.'),
  missingDays: z.number().int().nullable().describe('Dagen tot en met gisteren die nog ontbreken.'),
  reminder: z.enum(UPDATE_REMINDERS),
  due: dueSchema.nullable().describe('Gevuld als het tijd is om bij te werken.'),
  balance: z
    .discriminatedUnion('status', [
      z.object({ status: z.literal('ok'), date, balanceCents: z.number().int().nullable().describe('null als de bestanden van de eerste dag niet laten zien met welk saldo die dag begon.') }),
      z.object({ status: z.literal('mismatch'), from: date, to: date, differenceCents: z.number().int() }),
      z.object({ status: z.literal('unclear'), date }),
      z.object({ status: z.literal('unknown') }),
    ])
    .describe('Of alles aansluit op de saldi van de bank. Bij mismatch is from t/m to de periode die opnieuw gedownload moet worden, in één bestand met hele dagen of als zip van de bank. Bij unclear gaan alle bestanden van de eerste dag (date) verder waar een ander bestand van die dag eindigt: met welk saldo die dag begon is niet te zien, en ook niet of er op die dag of vlak erna een transactie ontbreekt. De gebruiker vergelijkt dan het saldo van de dag erna met de bank; een bestand dat eerder begint kan het ook duidelijk maken.'),
  ledger: z
    .discriminatedUnion('status', [
      z.object({ status: z.literal('ok'), date, ledgerCents: z.number().int(), unbookedCents: z.number().int(), confirmedAfter: confirmedAfterSchema }),
      z.object({ status: z.literal('mismatch'), date, bankCents: z.number().int(), ledgerCents: z.number().int(), unbookedCents: z.number().int(), differenceCents: z.number().int(), ...differenceCauseShape, confirmedAfter: confirmedAfterSchema }),
      z.object({ status: z.literal('unknown') }),
    ])
    .describe('Of het saldo van de bank gelijk is aan dat van haar grootboekrekening (ledgerCents) plus de transacties die nog niet zijn geboekt (unbookedCents). differenceCents is wat de bank meer heeft. date is de laatste dag van de bestanden, of de dag t/m welke de gebruiker heeft bevestigd dat er geen transacties meer waren (confirmedAfter). unknown zolang balance niet ok is, of als die dag voor de start van de boekhouding ligt.'),
  unprocessedCount: z.number().int(),
  proposalCount: z.number().int().nullable().describe('Onverwerkte transacties met een voorstel (boekingsregel of open factuur of bon); null als het er te veel zijn om te tellen.'),
  possibleDuplicateCount: z.number().int().describe('Onverwerkte transacties die misschien dubbel zijn ingelezen (possibleDuplicateOfId in list_bank_transactions). Bij een mismatch alleen die van from t/m to: kijk daar dan eerst naar.'),
  firstPossibleDuplicateId: z.uuid().nullable().describe('De oudste daarvan.'),
  bookedTwiceCount: z.number().int().describe('Geboekte transacties die misschien dubbel zijn ingelezen, terwijl de andere ook is geboekt: de betaling staat dan twee keer in de boekhouding. Bij een mismatch alleen die van from t/m to: kijk ook daar dan eerst naar.'),
  firstBookedTwiceId: z.uuid().nullable().describe('De oudste daarvan; get_bank_transaction geeft de andere in otherTransaction.'),
  guide: z.object({ name: z.string(), steps: z.array(z.string()), note: z.string().nullable(), url: z.string().nullable() }).describe('Hoe je het bestand bij deze bank downloadt.'),
});
export type BankRoundAccount = z.infer<typeof bankRoundAccountSchema>;

export const bankRoundSchema = z.object({ items: z.array(bankRoundAccountSchema) });

type AccountRow = typeof bankAccounts.$inferSelect;
type ImportRow = RoundImport & ImportedDays & { bankAccountId: string };

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}

/** The accounts that are not archived, with their files. */
async function loadRound(tx: Tx, ctx: Ctx): Promise<{ accounts: AccountRow[]; importsOf: (id: string) => ImportRow[]; dueOf: (a: AccountRow) => BankRoundAccount['due'] }> {
  const rows = await tx
    .select({ a: bankAccounts })
    .from(bankAccounts)
    .innerJoin(ledgerAccounts, and(eq(ledgerAccounts.administrationId, bankAccounts.administrationId), eq(ledgerAccounts.id, bankAccounts.ledgerAccountId)))
    .where(and(eq(bankAccounts.administrationId, ctx.administrationId), isNull(bankAccounts.archivedAt)))
    .orderBy(asc(ledgerAccounts.code));
  const imports = await tx
    .select({
      bankAccountId: bankImports.bankAccountId,
      ...importedDays,
      periodStart: bankImports.periodStart,
      openingBalanceCents: bankImports.openingBalanceCents,
      closingBalanceCents: bankImports.closingBalanceCents,
    })
    .from(bankImports)
    .where(eq(bankImports.administrationId, ctx.administrationId))
    .orderBy(asc(bankImports.createdAt), asc(bankImports.id));
  const byAccount = groupBy(imports, (i) => i.bankAccountId);
  const importsOf = (id: string) => byAccount.get(id) ?? [];

  const lockedThrough = await lockedThroughDate(tx, ctx);
  const setting = await loadVatSetting(tx, ctx.administrationId);
  const locks = await tx.execute<{ end_date: string }>(sql`
    select end_date::text from period_locks where administration_id = ${ctx.administrationId} and kind = 'vat' and released_at is null`);
  const vatClosed = new Set(locks.rows.map((l) => l.end_date));
  const today = todayInNl();
  const dueOf = (a: AccountRow): BankRoundAccount['due'] => {
    const due = reminderDue({ updatedThrough: updatedThrough(importsOf(a.id), a.confirmedThrough), reminder: a.updateReminder as UpdateReminder, today });
    // Nothing can be added any more to a year that is closed or was imported.
    if (!due || (lockedThrough && lockedThrough >= due.through)) return null;
    const q = due.quarter;
    const end = q && quarterPeriod(q.year, q.quarter).to;
    const waits = q && vatPeriodOn(setting, quarterPeriod(q.year, q.quarter).from) === 'quarter' && !vatClosed.has(end!) && !(lockedThrough && lockedThrough >= end!);
    return { through: due.through, vatReturn: waits ? { ...q, dueDate: vatReturnDueDate(q.year, q.quarter) } : null };
  };
  return { accounts: rows.map((r) => r.a), importsOf, dueOf };
}

/** On the day up to which the files connect (B230), or the later day that the user confirmed when that balance still counts then (B219). */
function ledgerCheck(books: BankBooks, { id, confirmedThrough }: AccountRow, files: readonly ImportRow[], balance: BalanceCheck): BankRoundAccount['ledger'] {
  if (balance.status !== 'ok') return { status: 'unknown' };
  const confirmed = confirmedThrough !== null && confirmedThrough > balance.date ? books.compare(id, files, confirmedThrough, confirmedThrough) : null;
  const c = confirmed && confirmed.bankCents !== null ? confirmed : books.compare(id, files, balance.date, confirmedThrough);
  if (!c || c.bankCents === null || c.differenceCents === null) return { status: 'unknown' };
  const { date, bankCents, ledgerCents, unbookedCents, differenceCents } = c;
  const cause = books.causeOf(c);
  const rest = c.confirmedAfter ? { confirmedAfter: c.confirmedAfter } : {};
  return cause ? { status: 'mismatch', date, bankCents, ledgerCents, unbookedCents, differenceCents, ...cause, ...rest } : { status: 'ok', date, ledgerCents, unbookedCents, ...rest };
}

export async function getBankRound(ctx: Ctx): Promise<{ items: BankRoundAccount[] }> {
  const { accounts, importsOf, dueOf, books, hints } = await read(ctx, async (tx) => ({
    ...(await loadRound(tx, ctx)),
    books: await loadBankBooks(tx, ctx),
    hints: await loadPossibleDuplicates(tx, ctx),
  }));
  const duplicatesOf = groupBy([...hints].map(([id, { other, bookedTwice }]) => ({ id, bookedTwice, bankAccountId: other.bankAccountId, date: other.bookingDate })), (h) => h.bankAccountId);
  const proposals = await countProposals(ctx);
  const yesterday = addDays(todayInNl(), -1);
  return {
    items: accounts.map((a) => {
      const files = importsOf(a.id);
      const through = updatedThrough(files, a.confirmedThrough);
      const fileThrough = updatedThrough(files, null);
      const balance: BalanceCheck = checkBalance(files, books.daysOf(a.id));
      // With a balance that does not match only the pairs in the period in which the difference arose can explain it.
      const duplicates = (duplicatesOf.get(a.id) ?? []).filter((d) => balance.status !== 'mismatch' || (balance.from <= d.date && d.date <= balance.to));
      // Both are of the same day. One from before the start is not to be processed (B271).
      const unprocessed = duplicates.filter((d) => !d.bookedTwice && (books.startedOn === null || d.date >= books.startedOn));
      const bookedTwice = duplicates.filter((d) => d.bookedTwice);
      return {
        id: a.id,
        iban: a.iban,
        name: a.name,
        updatedThrough: through,
        fileThrough,
        missingDays: through === null ? null : Math.max(0, Math.round((Date.parse(yesterday) - Date.parse(through)) / 86_400_000)),
        reminder: a.updateReminder as UpdateReminder,
        due: dueOf(a),
        balance,
        ledger: ledgerCheck(books, a, files, balance),
        unprocessedCount: books.daysOf(a.id).reduce((n, d) => n + d.unbookedCount, 0),
        proposalCount: proposals ? (proposals.get(a.id) ?? 0) : null,
        possibleDuplicateCount: unprocessed.length,
        firstPossibleDuplicateId: unprocessed[0]?.id ?? null,
        bookedTwiceCount: bookedTwice.length,
        firstBookedTwiceId: bookedTwice[0]?.id ?? null,
        // From the last day of the files: that day may not have been over, and too much does no harm. When something is
        // missing before that, from there.
        guide: guideFor(bankOfIban(a.iban), balance.status === 'mismatch' ? balance.from : (fileThrough ?? a.importStartDate)),
      };
    }),
  };
}

/** For the dashboard: the accounts for which it is time, without the work of the whole round. */
export async function dueBankAccounts(ctx: Ctx): Promise<{ id: string; name: string; updatedThrough: string; due: NonNullable<BankRoundAccount['due']> }[]> {
  return read(ctx, async (tx) => {
    const { accounts, importsOf, dueOf } = await loadRound(tx, ctx);
    return accounts.flatMap((a) => {
      const due = dueOf(a);
      return due ? [{ id: a.id, name: a.name, updatedThrough: updatedThrough(importsOf(a.id), a.confirmedThrough)!, due }] : [];
    });
  });
}

export const confirmBankUpToDateInput = z.object({ bankAccountId: z.uuid(), through: z.iso.date().optional(), idempotencyKey: z.string().min(1).max(200).optional() }).strict();
export const confirmBankUpToDateSchema = z.object({ bankAccountId: z.uuid(), updatedThrough: date });

/**
 * "Nothing happened after the last file" (B219): a file of some banks ends at the last transaction, so only the user
 * knows. Up to and including yesterday at most, because today is not over.
 */
export async function confirmBankUpToDate(ctx: Ctx, input: z.input<typeof confirmBankUpToDateInput>): Promise<z.infer<typeof confirmBankUpToDateSchema>> {
  const { idempotencyKey, ...data } = parseInput(confirmBankUpToDateInput, input);
  return mutate(ctx, { action: 'bank_account.confirm_through', entityType: 'bank_account', input: data, idempotencyKey }, async (tx) => {
    const mine = and(eq(bankAccounts.administrationId, ctx.administrationId), eq(bankAccounts.id, data.bankAccountId));
    const [account] = await tx.select().from(bankAccounts).where(mine).for('update');
    if (!account) throw notFound('Bankrekening');
    if (account.archivedAt) throw new ServiceError('validation', 'Deze bankrekening is gearchiveerd.');
    const files = await tx
      .select(importedDays)
      .from(bankImports)
      .where(and(eq(bankImports.administrationId, ctx.administrationId), eq(bankImports.bankAccountId, account.id)));
    if (files.length === 0) throw new ServiceError('validation', 'Lees eerst een bankbestand van deze rekening in.');
    const yesterday = addDays(todayInNl(), -1);
    const through = data.through ?? yesterday;
    if (through > yesterday) throw new ServiceError('validation', 'Bevestigen kan t/m gisteren: vandaag is nog niet voorbij.');
    const now = updatedThrough(files, account.confirmedThrough)!;
    if (through < now) throw new ServiceError('validation', `De bank is al bijgewerkt t/m ${longDate(now)}.`);
    if (through > now) await tx.update(bankAccounts).set({ confirmedThrough: through }).where(mine);
    return { result: { bankAccountId: account.id, updatedThrough: through }, entityId: account.id, summary: { through } };
  });
}
