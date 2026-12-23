import { type Contact, listContacts } from '@/services/contacts';
import type { Ctx } from '@/services/context';
import { type LedgerAccount, listLedgerAccounts } from '@/services/ledger-accounts';
import { type VatCode, listVatCodes } from '@/services/vat-codes';

/** All active ledger accounts (follows the cursor). */
export async function allLedgerAccounts(ctx: Ctx, includeArchived = false): Promise<LedgerAccount[]> {
  const out: LedgerAccount[] = [];
  let cursor: string | undefined;
  do {
    const page = await listLedgerAccounts(ctx, { includeArchived, cursor });
    out.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
}

export async function allVatCodes(ctx: Ctx): Promise<VatCode[]> {
  const out: VatCode[] = [];
  let cursor: string | undefined;
  do {
    const page = await listVatCodes(ctx, { cursor });
    out.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
}

/** All active contacts (follows the cursor). */
export async function allContacts(ctx: Ctx): Promise<Contact[]> {
  const out: Contact[] = [];
  let cursor: string | undefined;
  do {
    const page = await listContacts(ctx, { cursor });
    out.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
}
