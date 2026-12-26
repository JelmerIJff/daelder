import { allBookedPurchases, allFinalInvoices, allLedgerAccounts, allVatCodes } from '@/lib/lookups';
import { requireSessionCtx } from '@/lib/session';
import { getVatPeriod } from '@/services/vat-period';

export interface FormOptions {
  /** False without VAT returns: no VAT code per line. */
  withVat: boolean;
  accounts: { id: string; label: string; role: string | null }[];
  vatCodes: { id: string; label: string }[];
  salesInvoices: { id: string; label: string }[];
  purchaseDocuments: { id: string; label: string }[];
}

export async function loadFormOptions(): Promise<FormOptions> {
  const ctx = await requireSessionCtx();
  const [accounts, codes, sales, purchases, vatPeriod] = await Promise.all([
    allLedgerAccounts(ctx),
    allVatCodes(ctx),
    allFinalInvoices(ctx),
    allBookedPurchases(ctx),
    getVatPeriod(ctx),
  ]);
  return {
    withVat: vatPeriod !== 'none',
    accounts: accounts.map((a) => ({ id: a.id, label: `${a.code} - ${a.name}`, role: a.systemRole })),
    vatCodes: codes.map((c) => ({ id: c.id, label: `${c.code} - ${c.name}` })),
    salesInvoices: sales.map((s) => ({ id: s.id, label: `${s.number ?? 'Factuur'} - ${s.contactName}` })),
    purchaseDocuments: purchases.map((p) => ({ id: p.id, label: `${p.invoiceNumber ?? 'Bon'} - ${p.contactName ?? 'onbekend'}` })),
  };
}
