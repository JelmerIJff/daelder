import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { requireSessionCtx } from '@/lib/session';
import { listLedgerAccounts } from '@/services/ledger-accounts';
import { SOURCE_TYPES, searchJournalEntries } from '@/services/reports';
import { DateInput, FilterForm, Money, NextPageLink, SOURCE_LABELS, SourceLink, formatDateNl, param, qs, sourceLabel } from '../shared';
import { ReportsNav } from '../reports-nav';

export const metadata: Metadata = { title: 'Journaal' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export default async function JournalPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const ctx = await requireSessionCtx();
  const van = param(sp, 'van');
  const tot = param(sp, 'tot');
  const bron = param(sp, 'bron');
  const rekening = param(sp, 'rekening');
  const q = param(sp, 'q');
  const cursor = param(sp, 'cursor');
  const { items: accounts } = await listLedgerAccounts(ctx, { includeArchived: true });
  const r = await searchJournalEntries(ctx, {
    ...(van && DATE.test(van) ? { from: van } : {}),
    ...(tot && DATE.test(tot) ? { to: tot } : {}),
    ...(bron && (SOURCE_TYPES as readonly string[]).includes(bron) ? { sourceType: bron as (typeof SOURCE_TYPES)[number] } : {}),
    ...(rekening && UUID.test(rekening) ? { ledgerAccountId: rekening } : {}),
    ...(q ? { search: q } : {}),
    ...(cursor && /^\d+$/.test(cursor) ? { cursor } : {}),
  });
  return (
    <div>
      <ReportsNav />
      <PageHeader title="Journaal" description="Alle journaalposten, nieuwste eerst." />
      <FilterForm testId="journal-filter">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="q">Zoeken</Label>
          <Input id="q" name="q" defaultValue={q ?? ''} placeholder="Omschrijving" className="w-52" />
        </div>
        <DateInput label="Van" name="van" value={van ?? ''} />
        <DateInput label="Tot" name="tot" value={tot ?? ''} />
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="bron">Bron</Label>
          <NativeSelect id="bron" name="bron" defaultValue={bron ?? ''} className="w-44">
            <option value="">Alle bronnen</option>
            {SOURCE_TYPES.map((s) => (
              <option key={s} value={s}>
                {SOURCE_LABELS[s] ?? s}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="rekening">Rekening</Label>
          <NativeSelect id="rekening" name="rekening" defaultValue={rekening ?? ''} className="w-56">
            <option value="">Alle rekeningen</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} - {a.name}
              </option>
            ))}
          </NativeSelect>
        </div>
      </FilterForm>
      <div className="flex flex-col gap-4" data-testid="journal-list">
        {r.items.length === 0 && <p className="text-sm text-muted-foreground">Geen journaalposten gevonden.</p>}
        {r.items.map((e) => (
          <section key={e.id} className="rounded-xl ring-1 ring-foreground/10" data-testid="journal-entry-item">
            <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 pt-3 text-sm">
              <div>
                <span className="font-medium tabular-nums">#{e.entryNo}</span> <span className="ml-2">{formatDateNl(e.date)}</span>
                <span className="ml-3">{e.description}</span>
              </div>
              <div className="text-muted-foreground">
                <SourceLink sourceType={e.sourceType} sourceId={e.salesInvoiceId ?? e.purchaseDocumentId ?? e.bankTransactionId}>
                  {sourceLabel(e.sourceType)}
                </SourceLink>
                {e.reversedByEntryId && <span className="ml-2">(teruggedraaid)</span>}
              </div>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Rekening</TableHead>
                  <TableHead>Omschrijving</TableHead>
                  <TableHead>Btw</TableHead>
                  <TableHead className="text-right">Debet</TableHead>
                  <TableHead className="text-right">Credit</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {e.lines.map((l) => (
                  <TableRow key={l.lineNo}>
                    <TableCell>
                      {l.ledgerAccountCode} {l.ledgerAccountName}
                    </TableCell>
                    <TableCell>{l.description}</TableCell>
                    <TableCell>{l.vatCode}</TableCell>
                    <TableCell className="text-right">{l.amountCents > 0 ? <Money cents={l.amountCents} /> : ''}</TableCell>
                    <TableCell className="text-right">{l.amountCents < 0 ? <Money cents={-l.amountCents} /> : ''}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </section>
        ))}
      </div>
      {r.nextCursor && <NextPageLink href={`/rapporten/journaal${qs({ van, tot, bron, rekening, q, cursor: r.nextCursor })}`} />}
    </div>
  );
}
