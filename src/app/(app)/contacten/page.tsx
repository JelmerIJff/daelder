import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { requireSessionCtx } from '@/lib/session';
import { listContacts } from '@/services/contacts';

export const metadata: Metadata = { title: 'Contacten' };

export default async function ContactenPage({ searchParams }: { searchParams: Promise<{ q?: string; archief?: string }> }) {
  const { q, archief } = await searchParams;
  const ctx = await requireSessionCtx();
  const { items } = await listContacts(ctx, { search: q || undefined, includeArchived: archief === '1' });
  return (
    <div className="flex max-w-5xl flex-col">
      <PageHeader title="Contacten" description="Klanten en leveranciers." actions={<Button nativeButton={false} render={<Link href="/contacten/nieuw" />}>Nieuw contact</Button>} />
      <form className="mb-4 flex items-end gap-2" action="/contacten">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="q">Zoeken</Label>
          <Input id="q" name="q" defaultValue={q ?? ''} placeholder="Naam, plaats, e-mail of btw-id" className="w-72" />
        </div>
        <label className="flex items-center gap-2 pb-1.5 text-sm" htmlFor="archief">
          <input id="archief" name="archief" value="1" type="checkbox" className="size-4" defaultChecked={archief === '1'} /> Toon gearchiveerd
        </label>
        <Button type="submit" variant="outline">Zoeken</Button>
      </form>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Naam</TableHead>
            <TableHead>Plaats</TableHead>
            <TableHead>E-mail</TableHead>
            <TableHead>Soort</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.length === 0 && (
            <TableRow><TableCell colSpan={4} className="text-muted-foreground">Geen contacten gevonden.</TableCell></TableRow>
          )}
          {items.map((c) => (
            <TableRow key={c.id}>
              <TableCell><Link className="font-medium underline-offset-4 hover:underline" href={`/contacten/${c.id}`}>{c.companyName}</Link> {c.archived && <Badge variant="secondary">Gearchiveerd</Badge>}</TableCell>
              <TableCell>{c.city ?? ''}</TableCell>
              <TableCell>{c.email ?? ''}</TableCell>
              <TableCell>{[c.isCustomer && 'Klant', c.isSupplier && 'Leverancier'].filter(Boolean).join(', ')}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
