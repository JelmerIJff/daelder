import { VAT_ACCOUNT_ROLES } from '@/core/vat-period';
import { type Contact, listContacts } from '@/services/contacts';
import type { Ctx } from '@/services/context';
import { type LedgerAccount, listLedgerAccounts } from '@/services/ledger-accounts';
import { type VatCode, listVatCodes } from '@/services/vat-codes';
import { getVatPeriod } from '@/services/vat-period';

/**
 * All active ledger accounts (follows the cursor). To choose from, so without the VAT accounts when there are no
 * VAT returns; with `includeArchived` it is every account, to show names.
 */
export async function allLedgerAccounts(ctx: Ctx, includeArchived = false): Promise<LedgerAccount[]> {
  const out: LedgerAccount[] = [];
  let cursor: string | undefined;
  do {
    const page = await listLedgerAccounts(ctx, { includeArchived, cursor });
    out.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  if (includeArchived || (await getVatPeriod(ctx)) !== 'none') return out;
  return out.filter((a) => !VAT_ACCOUNT_ROLES.has(a.systemRole));
}

/** All active VAT codes (follows the cursor); none for an administration without VAT returns. */
export async function allVatCodes(ctx: Ctx): Promise<VatCode[]> {
  if ((await getVatPeriod(ctx)) === 'none') return [];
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
