import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { requireSessionCtx } from '@/lib/session';
import { listContacts } from '@/services/contacts';
import { NewInvoiceForm } from './new-invoice-form';

export const metadata: Metadata = { title: 'Nieuwe factuur' };

export default async function NieuweFactuurPage() {
  const ctx = await requireSessionCtx();
  const { items } = await listContacts(ctx, { role: 'customer' });
  return (
    <div>
      <PageHeader title="Nieuwe factuur" description="Kies een klant. Daarna vul je de regels in." />
      <NewInvoiceForm customers={items.map((c) => ({ id: c.id, name: c.companyName }))} />
    </div>
  );
}
