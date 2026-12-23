import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/form-bits';
import { requireSessionCtx } from '@/lib/session';
import { ServiceError } from '@/services/context';
import { getManualEntry } from '@/services/manual-entries';
import { EntryForm } from '../entry-form';
import { loadFormOptions } from '../form-data';

export const metadata: Metadata = { title: 'Memoriaalboeking' };

export default async function MemoriaalDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireSessionCtx();
  const entry = await getManualEntry(ctx, id).catch((e: unknown) => {
    if (e instanceof ServiceError && (e.code === 'not_found' || e.code === 'validation')) notFound();
    throw e;
  });
  const options = await loadFormOptions();
  return (
    <div className="max-w-6xl">
      <PageHeader title={entry.status === 'posted' ? `Memoriaalboeking ${entry.entryNo ?? ''}` : 'Memoriaalboeking (concept)'} description={entry.description} />
      <EntryForm entry={entry} options={options} />
    </div>
  );
}
