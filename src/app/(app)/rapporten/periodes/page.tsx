import type { Metadata } from 'next';
import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { confirmedBalanceText } from '@/core/bank-round';
import { appropriatesResult, hasPrivateBooking } from '@/core/legal-form-profiles';
import { formatEuro } from '@/core/money';
import { formatSharePercentage } from '@/core/partners';
import { DRAFT_TO_SPLIT, draftInQuarterText } from '@/core/sales-invoice';
import { shiftDate } from '@/core/vat-closing';
import { noReturnText, vatPeriodOn } from '@/core/vat-period';
import { requireSessionCtx, sessionCan } from '@/lib/session';
import { type PeriodBankBalance } from '@/services/bank-balance';
import { type ClearingBalance } from '@/services/clearing-balance';
import { type ClosingBlockers, getVatQuarter, listFiscalYearClosings } from '@/services/closing';
import { getLegalFormProfile } from '@/services/legal-form';
import { getPartnerCapital } from '@/services/partners';
import { type Reopening, getPeriodStatus } from '@/services/reports';
import { type LateDraftSalesInvoices } from '@/services/sales-invoices';
import { areReturnsDone } from '@/services/vat-corrections';
import { getVatSetting } from '@/services/vat-period';
import { FilterForm, Money, ReportHeader, YearSelect, formatDateNl, parseYear, qs } from '../shared';
import { CloseYearButton, SetFiledOnButton } from './close-buttons';
import { CloseYearDivision } from './close-year-division';
import { ClosedQuarter } from './closed-quarter';
import { OpenQuarter } from './open-quarter';
import { OwnVatNotice } from './own-vat';
import { type QuarterFigures, ReturnFigures } from './return-figures';

export const metadata: Metadata = { title: 'Periodes' };

function Blockers({ b, year, quarter }: { b: ClosingBlockers; year: number; quarter: number }) {
  const items: React.ReactNode[] = [];
  if (b.beforeBookkeepingStart) items.push(<li key="start">Dit kwartaal ligt voor de startdatum van de boekhouding.</li>);
  if (b.notEnded) items.push(<li key="ended">Het kwartaal is nog niet voorbij.</li>);
  if (b.previousQuarterOpen) {
    items.push(
      <li key="prev">
        Sluit eerst kwartaal {b.previousQuarterOpen.quarter} {b.previousQuarterOpen.year} af.{' '}
        <Link className="underline underline-offset-4" href={`/rapporten/periodes${qs({ jaar: b.previousQuarterOpen.year })}`}>
          Naar dat kwartaal
        </Link>
      </li>,
    );
  }
  if (b.unprocessedBankTransactions > 0) {
    items.push(
      <li key="bank">
        {b.unprocessedBankTransactions} onverwerkte banktransactie{b.unprocessedBankTransactions === 1 ? '' : 's'} in dit kwartaal (ook van gearchiveerde rekeningen).{' '}
        <Link className="underline underline-offset-4" href="/bank/verwerken">
          Transacties verwerken
        </Link>
      </li>,
    );
  }
  if (b.draftPurchaseDocuments > 0) {
    items.push(
      <li key="drafts">
        {b.draftPurchaseDocuments} conceptbon{b.draftPurchaseDocuments === 1 ? '' : 'nen'} in dit kwartaal of zonder datum.{' '}
        <Link className="underline underline-offset-4" href="/inkoop">
          Naar inkoop
        </Link>
      </li>,
    );
  }
  if (b.vatAccountsMismatch) {
    items.push(
      <li key="mismatch">
        Op Te betalen of Te vorderen btw staan boekingen zonder btw-rubriek, waardoor de aangifte niet met het grootboek klopt. Corrigeer die eerst via een{' '}
        <Link className="underline underline-offset-4" href={`/memoriaal`}>
          memoriaalboeking
        </Link>
        {' '}(kwartaal {quarter} {year}).
      </li>,
    );
  }
  const notes: React.ReactNode[] = [];
  if (b.draftSalesInvoices > 0) {
    notes.push(
      <li key="ds">
        {b.draftSalesInvoices} concept-verkoopfactu{b.draftSalesInvoices === 1 ? 'ur' : 'ren'} met een datum in dit kwartaal. Die houden het afsluiten niet tegen. Hoort een factuur bij dit kwartaal, maak haar dan eerst definitief: na het afsluiten wordt ze een correctie op deze aangifte.
      </li>,
    );
  }
  if (b.draftManualEntries > 0) {
    notes.push(
      <li key="dm">
        {b.draftManualEntries} memoriaalconcept{b.draftManualEntries === 1 ? '' : 'en'} met een datum in dit kwartaal. Ook die houden het afsluiten niet tegen.
      </li>,
    );
  }
  if (items.length === 0 && notes.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 text-sm" data-testid={`blockers-${quarter}`}>
      {items.length > 0 && (
        <div data-testid={`blocking-${quarter}`}>
          <p className="font-medium">Nog niet af te sluiten:</p>
          <ul className="mt-1 list-disc pl-5 text-muted-foreground">{items}</ul>
        </div>
      )}
      {notes.length > 0 && (
        <div data-testid={`notes-${quarter}`}>
          <p className="font-medium">Ter info:</p>
          <ul className="mt-1 list-disc pl-5 text-muted-foreground">{notes}</ul>
        </div>
      )}
    </div>
  );
}

const lateDraftsTitle = (count: number) => `${count} conceptfactu${count === 1 ? 'ur' : 'ren'} met een datum buiten dit kwartaal ${count === 1 ? 'hoort' : 'horen'} met de btw in dit kwartaal.`;
const toSplitTitle = (count: number) => `${count} conceptfactu${count === 1 ? 'ur moet' : 'ren moeten'} eerst worden gesplitst.`;

/** What the confirmation of closing says about these drafts. */
const draftWarnings = ({ count, advice, toSplit }: LateDraftSalesInvoices) => [
  ...(count > 0 ? [`${lateDraftsTitle(count)} ${advice}`] : []),
  ...(toSplit.count > 0 ? [`${toSplitTitle(toSplit.count)} Een deel van de btw kan in dit kwartaal horen.`] : []),
];

/** Drafts dated outside the quarter whose VAT belongs in it, and drafts to split of which a part can (B240, B300): only before the quarter is closed. */
function LateDrafts({ drafts: { toSplit, ...late }, quarter }: { drafts: LateDraftSalesInvoices; quarter: number }) {
  return (
    <>
      {late.count > 0 && (
        <NamedDrafts testId={`late-drafts-${quarter}`} title={lateDraftsTitle(late.count)} count={late.count} items={late.items.map((d) => ({ ...d, text: draftInQuarterText(d) }))}>
          {late.advice} Dit houdt het afsluiten niet tegen.
        </NamedDrafts>
      )}
      {toSplit.count > 0 && (
        <NamedDrafts testId={`split-drafts-${quarter}`} title={toSplitTitle(toSplit.count)} count={toSplit.count} items={toSplit.items.map((d) => ({ ...d, text: DRAFT_TO_SPLIT }))}>
          Dit houdt het afsluiten niet tegen.
        </NamedDrafts>
      )}
    </>
  );
}

function NamedDrafts({ testId, title, count, items, children }: { testId: string; title: string; count: number; items: { id: string; contactName: string; totalCents: number; text: string }[]; children: React.ReactNode }) {
  const more = count - items.length;
  return (
    <div className="text-sm" data-testid={testId}>
      <p className="font-semibold text-warning">{title}</p>
      <ul className="mt-1 list-disc pl-5 text-muted-foreground">
        {items.map((d) => (
          <li key={d.id} className="wrap-anywhere hyphens-auto">
            <Link className="underline underline-offset-4" href={`/verkoop/${d.id}`}>
              {d.contactName}, {formatEuro(d.totalCents)}
            </Link>
            : {d.text}
          </li>
        ))}
        {more > 0 && <li>En nog {more}.</li>}
      </ul>
      <p className="mt-1 text-muted-foreground">{children}</p>
    </div>
  );
}

/**
 * The balance of the bank against the ledger on the last day (B230): only what differs, has to be compared by hand, or
 * rests on the confirmation that nothing came after the last file (B219).
 */
function BankBalances({ items, testId }: { items: PeriodBankBalance[]; testId: string }) {
  // An archived account that is empty in the books needs no statement every quarter.
  const shown = items.filter((b) => (b.differenceCents === null || (b.confirmedAfter && b.differenceCents === 0) ? !b.archived || b.ledgerCents !== 0 || b.unbookedCents !== 0 : b.differenceCents !== 0));
  if (shown.length === 0) return null;
  return (
    <div className="text-sm" data-testid={testId}>
      <p className="font-medium">Banksaldo op {formatDateNl(shown[0]!.date)}:</p>
      <ul className="mt-1 list-disc pl-5 text-muted-foreground">
        {shown.map((b) => {
          const confirmed = b.confirmedAfter && ` (${confirmedBalanceText(b.confirmedAfter)})`;
          const booked = `${formatEuro(b.ledgerCents)}${b.unbookedCents !== 0 ? `, met nog ${formatEuro(b.unbookedCents)} te verwerken` : ''}`;
          return (
            <li key={b.bankAccountId} className="wrap-anywhere">
              {b.name} ({b.iban}):{' '}
              {b.bankCents === null || b.differenceCents === null ? (
                <>in je boekhouding {booked}. Het saldo bij de bank is niet bekend: vergelijk het zelf met je bankafschrift.</>
              ) : b.differenceCents === 0 ? (
                <>het saldo klopt{confirmed}. In je boekhouding {booked}.</>
              ) : (
                <>
                  <span className="font-semibold text-warning">verschil van {formatEuro(Math.abs(b.differenceCents))}.</span> Bij de bank {formatEuro(b.bankCents)}{confirmed}, in je boekhouding {booked}. {b.cause?.advice} Dit houdt het afsluiten niet tegen.
                </>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** What stays on Kruisposten and Vraagposten on the last day (B247), and for a year on debtors and creditors without a document (B280). */
function ClearingBalances({ items, year, testId }: { items: ClearingBalance[]; year: number; testId: string }) {
  if (items.length === 0) return null;
  return (
    <ul className="flex flex-col gap-2 text-sm text-muted-foreground" data-testid={testId}>
      {items.map((c) => (
        <li key={c.ledgerAccountId} className="wrap-anywhere">
          {c.message} Dit houdt het afsluiten niet tegen.{' '}
          <Link className="underline underline-offset-4" href={`/rapporten/grootboekkaart${qs({ rekening: c.ledgerAccountId, jaar: year })}`}>
            Grootboekkaart {c.name}
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** Earlier closings that were reopened, also of supplements; they stay visible after closing again. */
function Reopenings({ items }: { items: Reopening[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 text-sm text-muted-foreground" data-testid="reopenings">
      {items.map((r) => (
        <li key={r.reopenedAt}>
          {r.kind === 'supplement' ? `Suppletie ${r.supplementNo} heropend` : 'Heropend'} op {formatDateNl(r.reopenedAt.slice(0, 10))}
          {r.reopenedBy ? ` door ${r.reopenedBy}` : ''} (was afgesloten op {formatDateNl(r.closedAt.slice(0, 10))}). Reden: {r.reason}
        </li>
      ))}
    </ul>
  );
}

export default async function PeriodesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const ctx = await requireSessionCtx();
  const year = parseYear(sp);
  const [status, profile, vatSetting] = await Promise.all([getPeriodStatus(ctx, { year }), getLegalFormProfile(ctx), getVatSetting(ctx)]);
  const { words } = profile;
  const appropriates = appropriatesResult(profile);
  const terms = status.annualAccounts;
  // Without VAT returns there are no quarters, only the year.
  const withVat = vatSetting.vatPeriod !== 'none';
  const returnsDone = vatSetting.vatExemptFrom !== null && (await areReturnsDone(ctx));
  const details = await Promise.all(status.quarters.map((q) => getVatQuarter(ctx, { year, quarter: q.quarter })));
  const { items: closings } = await listFiscalYearClosings(ctx);
  const yearClosing = closings.find((c) => c.year === year) ?? null;
  const yearWarnings = [...status.warnings, ...status.clearingBalances.map((c) => c.message)];
  // What a vof or maatschap divides when the year is closed, with the proposal on percentage.
  const division = profile.hasPartners && !status.yearClosed ? await getPartnerCapital(ctx, { year }) : null;
  const [canCloseQuarter, canCloseSupplement, canCloseYear, canSetFiledOn, canAppropriate, canHandleOwnVat] = await Promise.all([
    sessionCan('vat_quarter.close'),
    sessionCan('vat_supplement.close'),
    sessionCan('fiscal_year.close'),
    sessionCan('vat_return.set_filed_on'),
    sessionCan('result_appropriation.create_draft'),
    sessionCan('own_vat.set_handled'),
  ]);

  return (
    <div className="max-w-5xl">
      <ReportHeader
        title={`Periodes, ${year}`}
        description={
          withVat
            ? `Een kwartaal sluit je af na de btw-aangifte, het jaar daarna. Afsluiten kan in de app niet ongedaan worden gemaakt. Een fout in de btw van een afgesloten kwartaal boek je als correctie op dat kwartaal: ${returnsDone ? 'je doet geen btw-aangifte meer, dus daarna maak je hier een suppletie.' : 'tot en met EUR 1.000 per saldo kan ze mee in de volgende aangifte, daarboven maak je hier een suppletie.'}`
            : 'Een jaar sluit je af als het voorbij is en alles is verwerkt. Afsluiten kan in de app niet ongedaan worden gemaakt; correcties gaan in de eerstvolgende open periode.'
        }
      >
        <FilterForm>
          <YearSelect year={year} />
        </FilterForm>
      </ReportHeader>
      {withVat && (
        <div className="grid gap-x-10 @3xl/main:grid-cols-2" data-testid="period-quarters">
          {status.quarters.map((q) => {
            const d = details[q.quarter - 1]!;
            const imported = q.state === 'imported';
            // Also in a closed year, where such a quarter never had a return.
            const noReturn = !imported && vatPeriodOn(vatSetting, q.from) === 'none';
            const open = !imported && !noReturn && !d.closed && !q.vatLocked;
            const figures: QuarterFigures = { vatReturn: d.vatReturn, payableCents: d.payableCents, roundingCents: d.roundingCents, parts: d.parts, prior: d.prior };
            const beforeStart = q.state === 'before_start';
            const label = imported ? 'Geïmporteerd' : noReturn ? 'Geen aangifte' : q.fullLocked ? 'Jaar afgesloten' : q.vatLocked ? 'Btw afgesloten' : beforeStart ? 'Voor de start' : 'Open';
            return (
              <section key={q.quarter} id={`kwartaal-${q.quarter}`} className="flex scroll-mt-20 flex-col md:scroll-mt-4 gap-3 border-t border-rule pt-4 pb-8" data-testid={`quarter-${q.quarter}`} aria-label={`Kwartaal ${q.quarter}`}>
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-lg">
                    Kwartaal {q.quarter} <span className="text-sm font-normal text-muted-foreground">({formatDateNl(q.from)} - {formatDateNl(q.to)})</span>
                  </h2>
                  <Badge variant={imported || noReturn || beforeStart || q.vatLocked || q.fullLocked ? 'secondary' : 'outline'} data-testid={`quarter-status-${q.quarter}`}>
                    {label}
                  </Badge>
                </div>
                {imported && <p className="text-sm text-muted-foreground">Dit kwartaal komt uit de auditfile. De btw-aangifte erover heb je met je vorige pakket gedaan, dus hier is niets af te sluiten.</p>}
                {noReturn && <p className="text-sm text-muted-foreground" data-testid={`no-return-${q.quarter}`}>{noReturnText(vatSetting.vatExemptFrom!)}</p>}
                {d.ownVatNotDeclared && <OwnVatNotice key={q.from} quarter={q.quarter} periodStart={q.from} ownVat={d.ownVatNotDeclared} mayHandle={canHandleOwnVat} />}
                {d.outsideReturn && <p className={d.prior && !open && !d.outsideReturn.balanceLeft ? 'text-sm text-muted-foreground' : 'text-sm font-semibold text-warning'} data-testid={`outside-return-${q.quarter}`}>{d.outsideReturn.message}</p>}
                {!open && !noReturn && <ReturnFigures quarter={q.quarter} figures={figures} />}
                {d.closed && d.closedAt && (
                  <p className="text-sm text-muted-foreground">
                    Afgesloten op {formatDateNl(d.closedAt.slice(0, 10))}
                    {d.filedOn ? `; aangifte gedaan op ${formatDateNl(d.filedOn)}` : ''}.
                  </p>
                )}
                {d.closed && !d.filedOn && d.vatReturnId && canSetFiledOn && <SetFiledOnButton vatReturnId={d.vatReturnId} what="aangifte" id={String(q.quarter)} />}
                {d.closed && <ClosedQuarter d={d} mayMakeSupplement={canCloseSupplement} maySetFiledOn={canSetFiledOn} />}
                {open && (
                  <OpenQuarter
                    key={`${year}-${q.quarter}`}
                    year={year}
                    quarter={q.quarter}
                    figures={figures}
                    waiting={d.waitingCorrections}
                    canClose={d.canClose}
                    mayClose={canCloseQuarter}
                    lastReturn={vatPeriodOn(vatSetting, shiftDate(q.to, 1)) === 'none'}
                    warnings={[...draftWarnings(q.lateDraftSalesInvoices), ...q.clearingBalances.map((c) => c.message)]}
                  >
                    <p className="text-sm text-muted-foreground">Uiterste aangiftedatum: {formatDateNl(q.returnDueDate)}.</p>
                    {d.blockers && <Blockers b={d.blockers} year={year} quarter={q.quarter} />}
                    <LateDrafts drafts={q.lateDraftSalesInvoices} quarter={q.quarter} />
                    {/* Not while an earlier quarter comes first: that one shows it. */}
                    {!d.blockers?.previousQuarterOpen && (
                      <>
                        <BankBalances items={q.bankBalances} testId={`bank-balances-${q.quarter}`} />
                        <ClearingBalances items={q.clearingBalances} year={year} testId={`clearing-balances-${q.quarter}`} />
                      </>
                    )}
                  </OpenQuarter>
                )}
                <Reopenings items={status.reopenings.filter((r) => r.kind !== 'year' && r.quarter === q.quarter)} />
                {!noReturn && (
                  <Link className="inline-flex min-h-10 items-center self-start text-sm underline underline-offset-4" href={`/rapporten/btw${qs({ jaar: year, kwartaal: q.quarter })}`}>
                    Btw-overzicht bekijken
                  </Link>
                )}
              </section>
            );
          })}
        </div>
      )}
      <section className="flex max-w-2xl flex-col gap-3 border-t border-rule pt-4" data-testid="year-status">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg">Boekjaar {year}</h2>
          <Badge variant={status.yearClosed ? 'secondary' : 'outline'}>{status.yearClosed ? 'Jaar afgesloten' : 'Open'}</Badge>
        </div>
        {yearClosing && (
          <p className="text-sm text-muted-foreground">
            Afgesloten op {formatDateNl(yearClosing.closedAt.slice(0, 10))}. {appropriates ? 'Resultaat na belasting' : profile.advancesAccount ? words.result.profit : 'Resultaat'}: <Money cents={yearClosing.resultCents} />
            {appropriates && ', geboekt naar onverdeeld resultaat'}
            {yearClosing.priorYearsResultCents !== 0 && <>; resultaat eerdere jaren: <Money cents={yearClosing.priorYearsResultCents} /></>}
            {profile.advancesAccount && ', geboekt naar vrij vermogen'}
            {!appropriates && hasPrivateBooking(profile) && <>; {words.privateInline}: <Money cents={yearClosing.privateCents} /></>}.
          </p>
        )}
        {yearClosing?.distribution && (
          <div className="flex flex-col gap-1 text-sm" data-testid="year-distribution">
            <h3 className="font-semibold">Verdeling van het resultaat</h3>
            <dl>
              {yearClosing.distribution.map((d) => (
                <div key={d.partnerId} className="grid grid-cols-[1fr_auto] gap-x-4 border-b py-1">
                  <dt className="min-w-0 wrap-anywhere">
                    {d.name} <span className="text-muted-foreground">({formatSharePercentage(d.profitSharePpm)}%)</span>
                  </dt>
                  <dd className="text-right"><Money cents={d.amountCents} /></dd>
                </div>
              ))}
            </dl>
          </div>
        )}
        {appropriates && status.yearClosed && (
          <Link className="inline-flex min-h-10 items-center self-start font-semibold underline underline-offset-4" href={`/rapporten/resultaatbestemming${qs({ jaar: year })}`}>
            {canAppropriate ? 'Resultaat bestemmen' : 'Resultaatbestemming bekijken'}
          </Link>
        )}
        {!status.yearClosed && (
          <>
            {status.quartersToClose.length > 0 && (
              <p className="text-sm text-muted-foreground" data-testid="year-quarters-to-close">
                Het jaar sluit pas als {status.quartersToClose.length === 1 ? 'kwartaal' : 'de kwartalen'} {new Intl.ListFormat('nl').format(status.quartersToClose.map(String))} {status.quartersToClose.length === 1 ? 'is' : 'zijn'} afgesloten.
              </p>
            )}
            {status.warnings.length > 0 && (
              <ul className="flex flex-col gap-2 text-sm font-semibold text-warning" data-testid="year-warnings">
                {status.warnings.map((w) => (
                  <li key={w} className="wrap-anywhere">
                    {w}
                  </li>
                ))}
              </ul>
            )}
            <BankBalances items={status.bankBalances} testId="bank-balances-year" />
            <ClearingBalances items={status.clearingBalances} year={year} testId="clearing-balances-year" />
            {canCloseYear &&
              (division ? (
                <CloseYearDivision
                  key={year}
                  year={year}
                  explanation={words.closingExplanation}
                  warnings={yearWarnings}
                  resultCents={division.undividedResultCents}
                  partners={division.partners.map((p) => ({ id: p.partnerId, name: p.name, percentage: p.profitSharePercentage, proposedCents: p.proposedShareCents ?? 0 }))}
                />
              ) : (
                <CloseYearButton year={year} disabled={false} explanation={words.closingExplanation} warnings={yearWarnings} />
              ))}
          </>
        )}
        <Reopenings items={status.reopenings.filter((r) => r.kind === 'year')} />
        {terms && (
          <div className="mt-3 flex flex-col gap-2 text-sm" data-testid="annual-accounts-terms">
            <h3 className="font-semibold">Termijnen jaarrekening</h3>
            <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
              <dt>Opmaken door het bestuur</dt>
              <dd className="text-right">{formatDateNl(terms.prepareBy)}</dd>
              <dt>Vaststellen door de aandeelhouders</dt>
              <dd className="text-right">{formatDateNl(terms.adoptBy)}</dd>
              <dt>Deponeren bij KVK, bij vaststelling op die laatste dag</dt>
              <dd className="text-right">{formatDateNl(terms.fileBy)}</dd>
              <dt>Deponeren zonder uitstel, als alle aandeelhouders ook bestuurder zijn</dt>
              <dd className="text-right">{formatDateNl(terms.fileByAllDirectorsWithoutExtension)}</dd>
              <dt>Deponeren met uitstel, als alle aandeelhouders ook bestuurder zijn</dt>
              <dd className="text-right">{formatDateNl(terms.fileByAllDirectors)}</dd>
              <dt>Deponeren met uitstel, in andere gevallen</dt>
              <dd className="text-right">{formatDateNl(terms.latestFileBy)}</dd>
            </dl>
            <p className="text-muted-foreground">
              De eerste vier data gelden zonder uitstel. Dit is een signaal, geen advies; je statuten kunnen anders bepalen. Opstellen en deponeren doe je buiten Daelder.
            </p>
          </div>
        )}
        {status.annualDocuments && (
          <div className="mt-3 flex flex-col gap-2 text-sm" data-testid="annual-documents">
            <h3 className="font-semibold">Jaarstukken</h3>
            <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
              <dt>Balans en staat van baten en lasten, binnen zes maanden</dt>
              <dd className="text-right">{formatDateNl(status.annualDocuments.prepareBy)}</dd>
            </dl>
            <p className="text-muted-foreground">
              Bij een vereniging kan de algemene vergadering die termijn verlengen. Je statuten kunnen anders bepalen. Dit is een signaal, geen advies.
            </p>
            <p className="text-muted-foreground">Drijft je organisatie een onderneming, dan kan vennootschapsbelasting spelen. Daelder rekent dat niet uit.</p>
          </div>
        )}
      </section>
    </div>
  );
}
