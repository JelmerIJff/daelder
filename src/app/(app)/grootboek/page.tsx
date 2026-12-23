import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

export const metadata: Metadata = { title: 'Grootboek' };

/** The ledger cards live under Rapporten. */
export default function GrootboekPage() {
  redirect('/rapporten/grootboekkaart');
}
