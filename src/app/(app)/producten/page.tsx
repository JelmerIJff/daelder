import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatEuro } from '@/core/money';
import { requireSessionCtx } from '@/lib/session';
import { listProducts } from '@/services/products';

export const metadata: Metadata = { title: 'Producten' };

export default async function ProductenPage() {
  const ctx = await requireSessionCtx();
  const { items } = await listProducts(ctx, { includeArchived: true });
  return (
    <div className="flex max-w-4xl flex-col">
      <PageHeader title="Producten" description="Producten en diensten die je op facturen zet." actions={<Button nativeButton={false} render={<Link href="/producten/nieuw" />}>Nieuw product</Button>} />
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Naam</TableHead>
            <TableHead>Eenheid</TableHead>
            <TableHead className="text-right">Prijs</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.length === 0 && <TableRow><TableCell colSpan={3} className="text-muted-foreground">Nog geen producten.</TableCell></TableRow>}
          {items.map((p) => (
            <TableRow key={p.id}>
              <TableCell><Link className="font-medium underline-offset-4 hover:underline" href={`/producten/${p.id}`}>{p.name}</Link> {p.archived && <Badge variant="secondary">Gearchiveerd</Badge>}</TableCell>
              <TableCell>{p.unit ?? ''}</TableCell>
              <TableCell className="text-right tabular-nums">{formatEuro(p.unitPriceCents)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
