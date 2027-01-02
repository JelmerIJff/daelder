import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/form-bits';
import { allVatCodes } from '@/lib/lookups';
import { requireSessionCtx } from '@/lib/session';
import { getContact } from '@/services/contacts';
import { ServiceError } from '@/services/context';
import { getManualEntry } from '@/services/manual-entries';
import { EntryForm } from '../entry-form';
import { customerOption, loadFormOptions } from '../form-data';

export const metadata: Metadata = { title: 'Memoriaalboeking' };

export default async function MemoriaalDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireSessionCtx();
  const entry = await getManualEntry(ctx, id).catch((e: unknown) => {
    if (e instanceof ServiceError && (e.code === 'not_found' || e.code === 'validation')) notFound();
    throw e;
  });
  const options = await loadFormOptions();
  // A contact who is archived by now, or no customer any more, is not in the list, but the entry still names them.
  const asksCustomer = new Set(options.vatCodes.filter((c) => c.needsCustomer).map((c) => c.id));
  for (const l of entry.lines) {
    const ofCustomer = !!l.vatCodeId && asksCustomer.has(l.vatCodeId);
    const list = ofCustomer ? options.customers : options.people;
    if (!l.contactId || !list || list.some((c) => c.id === l.contactId)) continue;
    const contact = await getContact(ctx, l.contactId);
    if (ofCustomer) options.customers.push(customerOption(contact, await allVatCodes(ctx, true)));
    else options.people?.push({ id: l.contactId, label: contact.companyName });
  }
  return (
    <div className="max-w-6xl">
      <PageHeader title={entry.status === 'posted' ? `Memoriaalboeking ${entry.entryNo ?? ''}` : 'Memoriaalboeking (concept)'} description={entry.description} />
      <EntryForm entry={entry} options={options} />
    </div>
  );
}
