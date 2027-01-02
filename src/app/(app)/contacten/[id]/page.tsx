import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ChangesLink } from '@/components/changes-link';
import { PageHeader } from '@/components/form-bits';
import { allVatCodes } from '@/lib/lookups';
import { requireSessionCtx } from '@/lib/session';
import { ServiceError } from '@/services/context';
import { getContact } from '@/services/contacts';
import { getAdministration } from '@/services/administration';
import { getRecordNumbering } from '@/services/record-numbers';
import { getVatPeriod } from '@/services/vat-period';
import { ContactForm } from '../contact-form';

export const metadata: Metadata = { title: 'Contact' };

export default async function ContactPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireSessionCtx();
  const [contact, codes, vatPeriod, numbering, administration] = await Promise.all([
    getContact(ctx, id).catch((e: unknown) => {
      if (e instanceof ServiceError && (e.code === 'not_found' || e.code === 'validation')) notFound();
      throw e;
    }),
    allVatCodes(ctx, true),
    getVatPeriod(ctx),
    getRecordNumbering(ctx),
    getAdministration(ctx),
  ]);
  return (
    <div>
      <PageHeader title={contact.companyName} actions={<ChangesLink table="contacts" id={contact.id} />} />
      <ContactForm key={contact.id} contact={contact} vatCodes={codes} withVat={vatPeriod !== 'none'} numbered={numbering.customer.enabled} languagesOn={administration.invoiceLanguages} />
    </div>
  );
}
