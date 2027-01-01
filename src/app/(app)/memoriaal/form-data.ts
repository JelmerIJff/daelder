import type { QuarterBooks } from '@/core/quarter-state';
import { needsCustomerVatId } from '@/core/vat';
import { allBookedPurchases, allContacts, allFinalInvoices, allLedgerAccounts, allVatCodes } from '@/lib/lookups';
import { customerLabel } from '@/lib/customer-label';
import { requireSessionCtx } from '@/lib/session';
import { codeLabel } from '@/lib/vat-code-form';
import { listPeople } from '@/services/advances';
import { listCorrectableQuarters } from '@/services/correctable-quarters';
import { getImports } from '@/services/imported-periods';
import type { QuarterRef } from '@/services/vat-corrections';
import { getVatSetting } from '@/services/vat-period';

export interface FormOptions {
  /** False without VAT returns: no VAT code per line. */
  withVat: boolean;
  /** From this day on an entry has no VAT, unless it corrects a quarter of before it (B270). */
  vatExemptFrom: string | null;
  accounts: { id: string; label: string; role: string | null }[];
  /** `needsCustomer`: a line with this code names the customer, whose VAT id it needs. */
  vatCodes: { id: string; label: string; archived: boolean; needsCustomer: boolean }[];
  customers: { id: string; label: string }[];
  salesInvoices: { id: string; label: string }[];
  purchaseDocuments: { id: string; label: string }[];
  /** In a stichting or vereniging: who a line on the account for advances can name. Null elsewhere. */
  people: { id: string; label: string }[] | null;
  /** The closed VAT quarters that an entry can correct (B250). */
  correctableQuarters: QuarterRef[];
  /** To say that a date in or before one takes no entry (B267). */
  imports: QuarterBooks['imports'];
}

export async function loadFormOptions(): Promise<FormOptions> {
  const ctx = await requireSessionCtx();
  const [accounts, codes, sales, purchases, { vatPeriod, vatExemptFrom }, people, correctableQuarters, customers, imports] = await Promise.all([
    allLedgerAccounts(ctx),
    allVatCodes(ctx, true),
    allFinalInvoices(ctx),
    allBookedPurchases(ctx),
    getVatSetting(ctx),
    listPeople(ctx),
    listCorrectableQuarters(ctx),
    allContacts(ctx, 'customer'),
    getImports(ctx),
  ]);
  return {
    correctableQuarters,
    imports,
    withVat: vatPeriod !== 'none',
    vatExemptFrom,
    people: people?.map((p) => ({ id: p.id, label: p.name })) ?? null,
    accounts: accounts.map((a) => ({ id: a.id, label: `${a.code} - ${a.name}`, role: a.systemRole })),
    vatCodes: codes.map((c) => ({ id: c.id, label: codeLabel(c), archived: c.archived, needsCustomer: needsCustomerVatId(c) })),
    customers: customers.map((c) => ({ id: c.id, label: customerLabel(c) })),
    salesInvoices: sales.map((s) => ({ id: s.id, label: `${s.number ?? 'Factuur'} - ${s.contactName}` })),
    purchaseDocuments: purchases.map((p) => ({ id: p.id, label: `${p.invoiceNumber ?? 'Bon'} - ${p.contactName ?? 'onbekend'}` })),
  };
}
