import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { loadFormOptions } from '../form-data';
import { EntryForm } from '../entry-form';

export const metadata: Metadata = { title: 'Nieuwe memoriaalboeking' };

export default async function NieuwMemoriaalPage() {
  const options = await loadFormOptions();
  return (
    <div className="max-w-6xl">
      <PageHeader title="Nieuwe memoriaalboeking" description="Debet en credit moeten gelijk zijn. Bewaar eerst als concept; boek daarna definitief." />
      <EntryForm entry={null} options={options} />
    </div>
  );
}
