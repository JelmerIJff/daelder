import { allLedgerAccounts, allVatCodes } from '@/lib/lookups';
import { requireSessionCtx } from '@/lib/session';
import { listPurchaseDocuments } from '@/services/purchases';
import { listSalesInvoices } from '@/services/sales-invoices';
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
    listSalesInvoices(ctx, { status: 'final', limit: 100 }),
    listPurchaseDocuments(ctx, { status: 'booked', limit: 100 }),
    getVatPeriod(ctx),
  ]);
  return {
    withVat: vatPeriod !== 'none',
    accounts: accounts.map((a) => ({ id: a.id, label: `${a.code} - ${a.name}`, role: a.systemRole })),
    vatCodes: codes.map((c) => ({ id: c.id, label: `${c.code} - ${c.name}` })),
    salesInvoices: sales.items.map((s) => ({ id: s.id, label: `${s.number ?? 'Factuur'} - ${s.contactName}` })),
    purchaseDocuments: purchases.items.map((p) => ({ id: p.id, label: `${p.invoiceNumber ?? 'Bon'} - ${p.contactName ?? 'onbekend'}` })),
  };
}
