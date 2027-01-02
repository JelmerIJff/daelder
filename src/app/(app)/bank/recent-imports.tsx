'use client';

import { useState } from 'react';
import { ChevronDownIcon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { formatDateNl } from '@/core/sales-invoice';
import type { BankAccount } from '@/services/bank';

type Import = BankAccount['recentImports'][number];

function counts(i: Import): string {
  return [
    `${i.insertedCount} nieuw`,
    i.duplicateCount > 0 && `${i.duplicateCount} dubbel`,
    i.skippedCount > 0 && `${i.skippedCount} overgeslagen`,
  ].filter(Boolean).join(', ');
}

/** The last files of an account with the warnings of their import, which are shown right after the upload too. */
export function RecentImports({ accountId, imports }: { accountId: string; imports: Import[] }) {
  const [open, setOpen] = useState(false);
  if (imports.length === 0) return null;
  const warned = imports.filter((i) => i.warnings.length > 0).length;
  const panel = `imports-${accountId}`;
  return (
    <div className="flex flex-col items-start gap-2 text-sm" data-testid="recent-imports">
      <Button
        type="button"
        variant="ghost"
        className="-ml-2 h-auto min-h-10 gap-1.5 px-2 py-1 text-left font-medium whitespace-normal text-muted-foreground aria-expanded:text-foreground"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen(!open)}
      >
        Laatst ingelezen bestanden{warned > 0 && ` (${warned} met een waarschuwing)`}
        <ChevronDownIcon className={open ? 'rotate-180' : undefined} />
      </Button>
      {open && (
        <div id={panel} className="flex w-full max-w-3xl flex-col gap-2">
          <ul className="flex flex-col divide-y border-y">
            {imports.map((i) => (
              <li key={i.id} className="flex flex-col gap-1 py-2.5" data-testid="recent-import">
                <span className="font-semibold wrap-anywhere">{i.filename ?? 'Bankbestand'}</span>
                <span className="text-muted-foreground">
                  Ingelezen op {formatDateNl(i.importedOn)}, {i.periodStart === i.periodEnd ? `over ${formatDateNl(i.periodStart)}` : `over ${formatDateNl(i.periodStart)} t/m ${formatDateNl(i.periodEnd)}`}: {counts(i)}
                </span>
                {i.warnings.length > 0 && (
                  <ul className="list-disc pl-5 text-warning wrap-anywhere hyphens-auto" data-testid="recent-import-warnings">
                    {i.warnings.map((w, n) => <li key={`${w.code}-${n}`}>{w.message}</li>)}
                  </ul>
                )}
              </li>
            ))}
          </ul>
          {warned > 0 && <p className="text-xs text-muted-foreground">Een waarschuwing is van het moment van inlezen. Een later bestand kan haar hebben opgelost; of het saldo nu klopt, staat bij Bank bijwerken.</p>}
        </div>
      )}
    </div>
  );
}
