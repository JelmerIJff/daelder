import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { RUBRICS, type Rubric } from '@/core/vat';
import { requireSessionCtx } from '@/lib/session';
import { getVatReport, todayInNetherlands } from '@/services/reports';
import { FilterForm, Money, NextPageLink, SourceLink, YearSelect, formatDateNl, param, parseYear, qs } from '../shared';
import { ReportsNav } from '../reports-nav';

export const metadata: Metadata = { title: 'Btw-overzicht' };

const RUBRIC_SET = new Set<string>(RUBRICS);

function currentQuarter(): number {
  return Math.floor((Number(todayInNetherlands().slice(5, 7)) - 1) / 3) + 1;
}

export default async function BtwPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const ctx = await requireSessionCtx();
  const year = parseYear(sp);
  const kw = param(sp, 'kwartaal');
  const quarter = kw === 'jaar' ? null : kw && ['1', '2', '3', '4'].includes(kw) ? Number(kw) : currentQuarter();
  const rubricParam = param(sp, 'rubriek');
  const rubric = rubricParam && RUBRIC_SET.has(rubricParam) ? (rubricParam as Rubric) : undefined;
  const component = param(sp, 'onderdeel') === 'vat' ? 'vat' : param(sp, 'onderdeel') === 'base' ? 'base' : undefined;
  const cursor = param(sp, 'cursor');

  const report = await getVatReport(ctx, {
    year,
    ...(quarter ? { quarter } : {}),
    ...(rubric ? { drillDown: { rubric, ...(component ? { component } : {}), ...(cursor && /^\d+$/.test(cursor) ? { cursor } : {}) } } : {}),
  });
  const base = { jaar: year, kwartaal: quarter ?? 'jaar' };
  const unsupported = new Set<string>(report.unsupportedRubrics);
  const dd = report.drillDown;

  function amountLink(r: Rubric, c: 'base' | 'vat', cents: number) {
    if (cents === 0) return <Money cents={0} dashZero />;
    return (
      <Link
        href={`/rapporten/btw${qs({ ...base, rubriek: r, onderdeel: c })}#drilldown`}
        className="underline-offset-4 hover:underline"
        data-testid={`rubric-${r}-${c}`}
      >
        <Money cents={cents} />
      </Link>
    );
  }

  return (
    <div>
      <ReportsNav />
      <PageHeader title="Btw-overzicht" description={`Per btw-datum, van ${formatDateNl(report.period.from)} tot en met ${formatDateNl(report.period.to)}. Bedragen zijn exact; afronden op hele euro's gebeurt bij het afsluiten.`} />
      <FilterForm testId="vat-filter">
        <YearSelect year={year} />
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="kwartaal">Periode</Label>
          <NativeSelect id="kwartaal" name="kwartaal" defaultValue={quarter ? String(quarter) : 'jaar'} className="w-40">
            <option value="1">Kwartaal 1</option>
            <option value="2">Kwartaal 2</option>
            <option value="3">Kwartaal 3</option>
            <option value="4">Kwartaal 4</option>
            <option value="jaar">Heel jaar</option>
          </NativeSelect>
        </div>
      </FilterForm>

      {report.notices.length > 0 && (
        <div className="mb-4 flex flex-col gap-2" data-testid="vat-notices">
          {report.notices.map((n) => (
            <Alert key={n.code}>
              <AlertDescription>{n.message}</AlertDescription>
            </Alert>
          ))}
        </div>
      )}

      <Table data-testid="vat-table">
        <TableHeader>
          <TableRow>
            <TableHead className="w-16">Rubriek</TableHead>
            <TableHead>Omschrijving</TableHead>
            <TableHead className="text-right">Omzet</TableHead>
            <TableHead className="text-right">Btw</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {RUBRICS.filter((r) => r !== '5b').map((r) => (
            <TableRow key={r} data-testid={`rubric-row-${r}`}>
              <TableCell className="font-medium">{r}</TableCell>
              <TableCell>
                {report.labels[r]}
                {unsupported.has(r) && (
                  <Badge variant="outline" className="ml-2">
                    niet ondersteund
                  </Badge>
                )}
              </TableCell>
              <TableCell className="text-right">{amountLink(r, 'base', report.rubrics[r].baseCents)}</TableCell>
              <TableCell className="text-right">{amountLink(r, 'vat', report.rubrics[r].vatCents)}</TableCell>
            </TableRow>
          ))}
          <TableRow data-testid="rubric-row-5a" className="bg-muted/40 font-medium">
            <TableCell>5a</TableCell>
            <TableCell>{report.labels['5a']}</TableCell>
            <TableCell />
            <TableCell className="text-right" data-testid="vat-due5a">
              <Money cents={report.due5aCents} />
            </TableCell>
          </TableRow>
          <TableRow data-testid="rubric-row-5b">
            <TableCell className="font-medium">5b</TableCell>
            <TableCell>{report.labels['5b']}</TableCell>
            <TableCell />
            <TableCell className="text-right" data-testid="vat-input5b">
              {amountLink('5b', 'vat', report.input5bCents)}
            </TableCell>
          </TableRow>
        </TableBody>
        <TableFooter>
          <TableRow>
            <TableCell />
            <TableCell className="font-medium">{report.totalCents < 0 ? 'Totaal terug te vragen' : 'Totaal te betalen'}</TableCell>
            <TableCell />
            <TableCell className="text-right font-medium" data-testid="vat-total">
              <Money cents={Math.abs(report.totalCents)} />
            </TableCell>
          </TableRow>
        </TableFooter>
      </Table>

      {dd && (
        <section id="drilldown" className="mt-8 flex flex-col gap-3" aria-labelledby="drill-heading" data-testid="vat-drilldown">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="drill-heading" className="text-lg font-medium">
              Rubriek {dd.rubric}
              {dd.component ? (dd.component === 'base' ? ' - omzet' : ' - btw') : ''}: boekingsregels
            </h2>
            <Link href={`/rapporten/btw${qs(base)}`} className="text-sm underline-offset-4 hover:underline">
              Sluiten
            </Link>
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Btw-datum</TableHead>
                <TableHead>Post</TableHead>
                <TableHead>Bron</TableHead>
                <TableHead>Omschrijving</TableHead>
                <TableHead>Rekening</TableHead>
                <TableHead>Code</TableHead>
                <TableHead className="text-right">Bedrag</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {dd.items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-muted-foreground">
                    Geen regels.
                  </TableCell>
                </TableRow>
              )}
              {dd.items.map((l) => (
                <TableRow key={`${l.entryId}-${l.lineNo}`} data-testid="drill-line">
                  <TableCell>{formatDateNl(l.vatDate)}</TableCell>
                  <TableCell className="tabular-nums">{l.entryNo}</TableCell>
                  <TableCell>
                    <SourceLink sourceType={l.sourceType} sourceId={l.sourceId} />
                  </TableCell>
                  <TableCell>{l.description ?? l.entryDescription}</TableCell>
                  <TableCell>
                    {l.ledgerAccountCode} {l.ledgerAccountName}
                  </TableCell>
                  <TableCell>{l.vatCode}</TableCell>
                  <TableCell className="text-right">
                    <Money cents={l.reportedCents} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
            <TableFooter>
              <TableRow>
                <TableCell colSpan={6} className="font-medium">
                  {dd.component ? 'Totaal rubriek' : 'Totaal grondslag en btw'}
                </TableCell>
                <TableCell className="text-right font-medium" data-testid="drill-total">
                  <Money cents={dd.totalReportedCents} />
                </TableCell>
              </TableRow>
              {!dd.component && (
                <>
                  <TableRow>
                    <TableCell colSpan={6}>Waarvan grondslag (omzet)</TableCell>
                    <TableCell className="text-right" data-testid="drill-base">
                      <Money cents={dd.baseCents} />
                    </TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell colSpan={6}>Waarvan btw</TableCell>
                    <TableCell className="text-right" data-testid="drill-vat">
                      <Money cents={dd.vatCents} />
                    </TableCell>
                  </TableRow>
                </>
              )}
            </TableFooter>
          </Table>
          {dd.nextCursor && <NextPageLink href={`/rapporten/btw${qs({ ...base, rubriek: dd.rubric, onderdeel: dd.component, cursor: dd.nextCursor })}#drilldown`} />}
        </section>
      )}

      <section className="mt-8 flex flex-col gap-3" aria-labelledby="icp-heading" data-testid="icp-list">
        <h2 id="icp-heading" className="text-lg font-medium">
          ICP-lijst (rubriek 3b)
        </h2>
        <p className="text-sm text-muted-foreground">De ICP-opgave doe je zelf bij de Belastingdienst; deze lijst helpt je daarbij.</p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Land</TableHead>
              <TableHead>Btw-id</TableHead>
              <TableHead>Klant</TableHead>
              <TableHead className="text-right">Diensten</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {report.icp.items.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="text-muted-foreground">
                  Geen leveringen of diensten aan EU-klanten in deze periode.
                </TableCell>
              </TableRow>
            )}
            {report.icp.items.map((i, n) => (
              <TableRow key={`${i.contactId ?? 'x'}-${n}`}>
                <TableCell>{i.countryCode ?? '-'}</TableCell>
                <TableCell>{i.vatId ?? <span className="text-destructive">ontbreekt</span>}</TableCell>
                <TableCell>{i.name ?? '-'}</TableCell>
                <TableCell className="text-right">
                  <Money cents={i.servicesCents} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
          {report.icp.items.length > 0 && (
            <TableFooter>
              <TableRow>
                <TableCell colSpan={3} className="font-medium">
                  Totaal
                </TableCell>
                <TableCell className="text-right font-medium">
                  <Money cents={report.icp.totalCents} />
                </TableCell>
              </TableRow>
            </TableFooter>
          )}
        </Table>
      </section>
    </div>
  );
}
