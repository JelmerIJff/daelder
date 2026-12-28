import { eq } from 'drizzle-orm';
import { type LedgerAccountDef, SHARED_CHART } from '@/core/ledger-chart';
import { DEFAULT_LEGAL_FORM, chartOf, legalFormProfile } from '@/core/legal-form-profiles';
import { type DutchLegalForm } from '@/core/legal-forms';
import { STANDARD_VAT_CODES } from '@/core/seed-data';
import { buildTestAdministrationEntries } from '@/core/test-administration';
import { insertJournalEntry } from './journal-store';
import { administrations, ledgerAccounts, memberships, vatCodes } from './schema/public';
import { type Tx } from './types';

/**
 * Loads the standard chart of accounts of a legal form and the VAT codes into an administration (owner role).
 * Without a legal form the equity accounts are left out: the onboarding adds them. Idempotent.
 */
export async function seedStandardSchema(tx: Tx, administrationId: string, legalForm: DutchLegalForm | null): Promise<void> {
  await tx
    .insert(vatCodes)
    .values(
      STANDARD_VAT_CODES.map((c) => ({
        administrationId,
        code: c.code,
        name: c.name,
        direction: c.direction,
        rateBps: c.rateBps,
        mechanism: c.mechanism,
        baseRubric: c.baseRubric,
        vatRubric: c.vatRubric,
        deductionRubric: c.deductionRubric,
        periodBasis: c.periodBasis,
        requiresCustomerVatId: c.requiresCustomerVatId,
        invoiceNote: c.invoiceNote,
      })),
    )
    .onConflictDoNothing();
  const codes = await tx.select({ id: vatCodes.id, code: vatCodes.code }).from(vatCodes).where(eq(vatCodes.administrationId, administrationId));
  await insertAccounts(
    tx,
    administrationId,
    legalForm ? chartOf(legalFormProfile(legalForm)) : SHARED_CHART,
    new Map(codes.map((c) => [c.code, c.id])),
  );
}

/** Inserts accounts of a standard chart and returns how many; one whose code or role is there already stays as it is. */
export async function insertAccounts(tx: Tx, administrationId: string, accounts: readonly LedgerAccountDef[], vatCodeIds: ReadonlyMap<string, string> = new Map()): Promise<number> {
  if (accounts.length === 0) return 0;
  const rows = await tx
    .insert(ledgerAccounts)
    .values(
      accounts.map((a) => ({
        administrationId,
        code: a.code,
        name: a.name,
        type: a.type,
        systemRole: a.systemRole,
        closesAtYearEnd: a.closesAtYearEnd,
        defaultVatCodeId: a.defaultVatCode ? (vatCodeIds.get(a.defaultVatCode) ?? null) : null,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: ledgerAccounts.id });
  return rows.length;
}

/**
 * Creates an administration with the standard schema, optionally with an owner. `legalForm: null` leaves the
 * choice, and with it the equity accounts, to the onboarding; until then nothing can be booked.
 */
export async function createAdministration(
  tx: Tx,
  input: { id?: string; name: string; ownerUserId?: string; bookkeepingStartDate?: string; legalForm?: DutchLegalForm | null },
): Promise<string> {
  const legalForm = input.legalForm === undefined ? DEFAULT_LEGAL_FORM : input.legalForm;
  const [row] = await tx
    .insert(administrations)
    .values({ ...(input.id ? { id: input.id } : {}), ...(legalForm ? { legalForm } : {}), name: input.name, bookkeepingStartDate: input.bookkeepingStartDate ?? null })
    .returning({ id: administrations.id });
  if (!row) throw new Error('administration insert returned nothing');
  await seedStandardSchema(tx, row.id, legalForm);
  if (input.ownerUserId) await tx.insert(memberships).values({ administrationId: row.id, userId: input.ownerUserId, role: 'owner' });
  return row.id;
}

/** Books the fixed test administration documents (src/core/seed-data.ts) as journal entries. */
export async function bookTestAdministration(tx: Tx, administrationId: string): Promise<void> {
  const accounts = await tx
    .select({ id: ledgerAccounts.id, code: ledgerAccounts.code })
    .from(ledgerAccounts)
    .where(eq(ledgerAccounts.administrationId, administrationId));
  const accountId = new Map(accounts.map((a) => [a.code, a.id]));
  const codes = await tx.select({ id: vatCodes.id, code: vatCodes.code }).from(vatCodes).where(eq(vatCodes.administrationId, administrationId));
  const codeId = new Map(codes.map((c) => [c.code, c.id]));
  const resolve = (code: string) => {
    const id = accountId.get(code);
    if (!id) throw new Error(`Unknown account ${code}`);
    return id;
  };
  for (const { document, lines } of buildTestAdministrationEntries(resolve)) {
    await insertJournalEntry(tx, administrationId, {
      date: document.date,
      description: `${document.ref} ${document.description}`,
      sourceType: 'manual',
      createdVia: 'system',
      lines: lines.map((l) => ({
        ledgerAccountId: l.accountId,
        amountCents: l.amountCents,
        vatCodeId: l.vatCode ? (codeId.get(l.vatCode) ?? null) : null,
        vatRubric: l.vatRubric ?? null,
        vatComponent: l.vatComponent ?? null,
      })),
    });
  }
}

export const TEST_ADMINISTRATION_ID = '01900000-0000-7000-8000-000000000001';
