import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface Props {
  table: 'contacts' | 'products' | 'ledger_accounts';
  id: string;
  /** On a row of a table: which record it is, for a screen reader. */
  rowLabel?: string;
}

/** To "Wie deed wat" with only what happened to this record. Every role may open that. */
export function ChangesLink({ table, id, rowLabel }: Props) {
  return (
    <Link
      href={`/instellingen/activiteit?tabel=${table}&gegeven=${id}`}
      prefetch={false}
      aria-label={rowLabel && `Wijzigingen van ${rowLabel}`}
      className={rowLabel ? cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'text-sm font-medium max-md:h-10') : buttonVariants({ variant: 'outline' })}
    >
      Wijzigingen
    </Link>
  );
}
