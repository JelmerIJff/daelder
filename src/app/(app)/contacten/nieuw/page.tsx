import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { allVatCodes } from '@/lib/lookups';
import { requireSessionCtx, sessionCan } from '@/lib/session';
import { RoleNotice } from '@/components/role-notice';
import { getAdministration } from '@/services/administration';
import { getRecordNumbering } from '@/services/record-numbers';
import { getVatPeriod } from '@/services/vat-period';
import { ContactForm } from '../contact-form';

export const metadata: Metadata = { title: 'Nieuw contact' };

export default async function NieuwContactPage() {
  const ctx = await requireSessionCtx();
  if (!(await sessionCan('contact.create'))) {
    return (
      <div>
        <PageHeader title="Nieuw contact" />
        <RoleNotice back={{ href: '/contacten', label: 'Terug naar contacten' }} />
      </div>
    );
  }
  const [items, vatPeriod, numbering, administration] = await Promise.all([allVatCodes(ctx), getVatPeriod(ctx), getRecordNumbering(ctx), getAdministration(ctx)]);
  return (
    <div>
      <PageHeader title="Nieuw contact" />
      <ContactForm vatCodes={items} withVat={vatPeriod !== 'none'} numbered={numbering.customer.enabled} languagesOn={administration.invoiceLanguages} />
    </div>
  );
}
