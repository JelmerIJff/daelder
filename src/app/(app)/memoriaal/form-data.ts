import { allBookedPurchases, allFinalInvoices, allLedgerAccounts, allVatCodes } from '@/lib/lookups';
import { requireSessionCtx } from '@/lib/session';
import { codeLabel } from '@/lib/vat-code-form';
import { listPeople } from '@/services/advances';
import { listCorrectableQuarters } from '@/services/correctable-quarters';
import type { QuarterRef } from '@/services/vat-corrections';
import { getVatPeriod } from '@/services/vat-period';

export interface FormOptions {
  /** False without VAT returns: no VAT code per line. */
  withVat: boolean;
  accounts: { id: string; label: string; role: string | null }[];
  vatCodes: { id: string; label: string; archived: boolean }[];
  salesInvoices: { id: string; label: string }[];
  purchaseDocuments: { id: string; label: string }[];
  /** In a stichting or vereniging: who a line on the account for advances can name. Null elsewhere. */
  people: { id: string; label: string }[] | null;
  /** The closed VAT quarters that an entry can correct (B250). */
  correctableQuarters: QuarterRef[];
}

export async function loadFormOptions(): Promise<FormOptions> {
  const ctx = await requireSessionCtx();
  const [accounts, codes, sales, purchases, vatPeriod, people, correctableQuarters] = await Promise.all([
    allLedgerAccounts(ctx),
    allVatCodes(ctx, true),
    allFinalInvoices(ctx),
    allBookedPurchases(ctx),
    getVatPeriod(ctx),
    listPeople(ctx),
    listCorrectableQuarters(ctx),
  ]);
  return {
    correctableQuarters,
    withVat: vatPeriod !== 'none',
    people: people?.map((p) => ({ id: p.id, label: p.name })) ?? null,
    accounts: accounts.map((a) => ({ id: a.id, label: `${a.code} - ${a.name}`, role: a.systemRole })),
    vatCodes: codes.map((c) => ({ id: c.id, label: codeLabel(c), archived: c.archived })),
    salesInvoices: sales.map((s) => ({ id: s.id, label: `${s.number ?? 'Factuur'} - ${s.contactName}` })),
    purchaseDocuments: purchases.map((p) => ({ id: p.id, label: `${p.invoiceNumber ?? 'Bon'} - ${p.contactName ?? 'onbekend'}` })),
  };
}
