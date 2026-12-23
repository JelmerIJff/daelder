import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { requireSessionCtx } from '@/lib/session';
import { listLedgerAccounts } from '@/services/ledger-accounts';
import { getLedgerAccountStatement } from '@/services/reports';
import { FilterForm, Money, NextPageLink, SourceLink, YearSelect, formatDateNl, param, parseYear, qs } from '../shared';
import { ReportsNav } from '../reports-nav';

export const metadata: Metadata = { title: 'Grootboekkaart' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function LedgerCardPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const ctx = await requireSessionCtx();
  const year = parseYear(sp);
  const { items: accounts } = await listLedgerAccounts(ctx, { includeArchived: true });
  const rekening = param(sp, 'rekening');
  const accountId = rekening && UUID.test(rekening) ? rekening : undefined;
  const cursor = param(sp, 'cursor');
  const st = accountId ? await getLedgerAccountStatement(ctx, { ledgerAccountId: accountId, year, ...(cursor && /^\d+$/.test(cursor) ? { cursor } : {}) }) : null;
  return (
    <div>
      <ReportsNav />
      <PageHeader title="Grootboekkaart" description="Alle boekingen op een rekening met het lopende saldo (debet positief)." />
      <FilterForm testId="ledger-filter">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="rekening">Rekening</Label>
          <NativeSelect id="rekening" name="rekening" defaultValue={accountId ?? ''} className="w-72">
            <option value="">Kies een rekening</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} - {a.name}
              </option>
            ))}
          </NativeSelect>
        </div>
        <YearSelect year={year} />
      </FilterForm>
      {!st && <p className="text-sm text-muted-foreground">Kies een rekening om de kaart te zien.</p>}
      {st && (
        <>
          <h2 className="mb-3 text-lg font-medium">
            {st.account.code} {st.account.name}
          </h2>
          <Table data-testid="ledger-card">
            <TableHeader>
              <TableRow>
                <TableHead>Datum</TableHead>
                <TableHead>Post</TableHead>
                <TableHead>Bron</TableHead>
                <TableHead>Omschrijving</TableHead>
                <TableHead className="text-right">Debet</TableHead>
                <TableHead className="text-right">Credit</TableHead>
                <TableHead className="text-right">Saldo</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow className="bg-muted/40">
                <TableCell colSpan={6} className="font-medium">
                  Beginsaldo {formatDateNl(st.period.from)}
                </TableCell>
                <TableCell className="text-right" data-testid="ledger-opening">
                  <Money cents={st.openingBalanceCents} />
                </TableCell>
              </TableRow>
              {st.items.map((l) => (
                <TableRow key={`${l.entryId}-${l.lineNo}`}>
                  <TableCell>{formatDateNl(l.date)}</TableCell>
                  <TableCell className="tabular-nums">{l.entryNo}</TableCell>
                  <TableCell>
                    <SourceLink sourceType={l.sourceType} sourceId={l.sourceId} />
                  </TableCell>
                  <TableCell>{l.description ?? l.entryDescription}</TableCell>
                  <TableCell className="text-right">{l.amountCents > 0 ? <Money cents={l.amountCents} /> : ''}</TableCell>
                  <TableCell className="text-right">{l.amountCents < 0 ? <Money cents={-l.amountCents} /> : ''}</TableCell>
                  <TableCell className="text-right">
                    <Money cents={l.balanceCents} />
                  </TableCell>
                </TableRow>
              ))}
              <TableRow className="bg-muted/40 font-medium">
                <TableCell colSpan={4}>Totaal en eindsaldo</TableCell>
                <TableCell className="text-right">
                  <Money cents={st.debitCents} />
                </TableCell>
                <TableCell className="text-right">
                  <Money cents={st.creditCents} />
                </TableCell>
                <TableCell className="text-right" data-testid="ledger-closing">
                  <Money cents={st.closingBalanceCents} />
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
          {st.nextCursor && <NextPageLink href={`/rapporten/grootboekkaart${qs({ rekening: accountId, jaar: year, cursor: st.nextCursor })}`} />}
        </>
      )}
    </div>
  );
}
