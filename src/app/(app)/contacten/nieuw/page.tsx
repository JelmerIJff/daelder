import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { allVatCodes } from '@/lib/lookups';
import { requireSessionCtx } from '@/lib/session';
import { ContactForm } from '../contact-form';

export const metadata: Metadata = { title: 'Nieuw contact' };

export default async function NieuwContactPage() {
  const ctx = await requireSessionCtx();
  const items = await allVatCodes(ctx);
  return (
    <div>
      <PageHeader title="Nieuw contact" />
      <ContactForm vatCodes={items} />
    </div>
  );
}
