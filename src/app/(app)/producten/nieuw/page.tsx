import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { allLedgerAccounts, allVatCodes } from '@/lib/lookups';
import { requireSessionCtx } from '@/lib/session';
import { ProductForm } from '../product-form';

export const metadata: Metadata = { title: 'Nieuw product' };

export default async function NieuwProductPage() {
  const ctx = await requireSessionCtx();
  const [vatCodes, accounts] = await Promise.all([allVatCodes(ctx), allLedgerAccounts(ctx)]);
  return (
    <div>
      <PageHeader title="Nieuw product" />
      <ProductForm vatCodes={vatCodes} accounts={accounts} />
    </div>
  );
}
