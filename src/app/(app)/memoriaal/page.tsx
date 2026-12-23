import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatEuro } from '@/core/money';
import { formatDateNl } from '@/core/sales-invoice';
import { requireSessionCtx } from '@/lib/session';
import { listManualEntries } from '@/services/manual-entries';

export const metadata: Metadata = { title: 'Memoriaal' };

export default async function MemoriaalPage({ searchParams }: { searchParams: Promise<{ cursor?: string }> }) {
  const { cursor } = await searchParams;
  const ctx = await requireSessionCtx();
  const { items, nextCursor } = await listManualEntries(ctx, { cursor: cursor && /^[0-9a-f-]{36}$/i.test(cursor) ? cursor : undefined });
  return (
    <div className="flex max-w-5xl flex-col">
      <PageHeader
        title="Memoriaal"
        description="Handmatige boekingen voor correcties, ook van een bankboeking in een afgesloten periode. Een concept kun je vrij wijzigen; een definitieve boeking niet meer."
        actions={<Button nativeButton={false} render={<Link href="/memoriaal/nieuw" />}>Nieuwe memoriaalboeking</Button>}
      />
      <Table data-testid="manual-entry-list">
        <TableHeader>
          <TableRow>
            <TableHead>Datum</TableHead>
            <TableHead>Omschrijving</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Post</TableHead>
            <TableHead className="text-right">Bedrag</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.length === 0 && (
            <TableRow>
              <TableCell colSpan={5} className="text-muted-foreground">
                Nog geen memoriaalboekingen.
              </TableCell>
            </TableRow>
          )}
          {items.map((e) => (
            <TableRow key={e.id}>
              <TableCell>{formatDateNl(e.date)}</TableCell>
              <TableCell>
                <Link className="font-medium underline-offset-4 hover:underline" href={`/memoriaal/${e.id}`}>
                  {e.description}
                </Link>
              </TableCell>
              <TableCell>
                <Badge variant={e.status === 'posted' ? 'secondary' : 'outline'}>{e.status === 'posted' ? 'Definitief' : 'Concept'}</Badge>
              </TableCell>
              <TableCell className="tabular-nums">{e.entryNo ?? '-'}</TableCell>
              <TableCell className="text-right tabular-nums">{formatEuro(e.debitCents)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {nextCursor && (
        <div className="mt-4">
          <Button variant="outline" nativeButton={false} render={<Link href={`/memoriaal?cursor=${nextCursor}`} />}>Volgende pagina</Button>
        </div>
      )}
    </div>
  );
}
