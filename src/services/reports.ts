import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type BalanceSheet,
  LEDGER_VIEWS,
  type Period,
  type PeriodStatus,
  type ProfitAndLoss,
  type ReportAccount,
  type ReportLine,
  type TrialBalance,
  type VatReport,
  RUBRIC_LABELS,
  ReportError,
  UNSUPPORTED_RUBRICS,
  balanceSheet,
  daysOverdue,
  drillDown,
  ledgerStatement,
  openItems,
  periodStatus,
  profitAndLoss,
  resultAllocation,
  quarterOf,
  quarterPeriod,
  resolvePeriod,
  trialBalance,
  vatCounting,
  vatReport,
  vatReturnDueDate,
  yearPeriod,
} from '@/core/reports';
import { type AnnualAccountsDates, type CompanyNotice, annualAccountsDates, annualAccountsNotice, annualDocumentsNotice, excessiveLoan, foundationAccountsDates, unappropriatedYears } from '@/core/company-notices';
import { type ResultWords, appropriatesResult } from '@/core/legal-form-profiles';
import { formatEuro } from '@/core/money';
import { noReturnText, privateUseNotice, vatPeriodOn } from '@/core/vat-period';
import { QUARTER_STATES, type QuarterBooks, type QuarterState, isPartlyImportedToYearEnd } from '@/core/quarter-state';
import { type AccountType } from '@/core/seed-data';
import { importedDaysText, priorLeftOutText, priorTotals } from '@/core/prior-figures';
import { type OutsideReturn, outsideReturn } from '@/core/split-quarter';
import { RUBRICS, type Rubric, type VatComponent } from '@/core/vat';
import { type IcpReturnLine, correctionsWait, icpReturn } from '@/core/vat-correction';
import { type RubricTotals } from '@/core/vat-report';
import { today } from '@/core/today';
import {
  administrations,
  bankAccounts,
  bankTransactions,
  contacts,
  fiscalYearClosings,
  journalEntries,
  journalLines,
  ledgerAccounts,
  periodLocks,
  purchaseDocuments,
  salesInvoices,
  vatCodes,
  vatCorrections,
  vatReturns,
} from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { type AdvancesView, advancesSchema, loadAdvances } from './advances';
import { type PeriodBankBalance, loadPeriodBankBalances, periodBankBalanceSchema } from './bank-balance';
import { type ClearingBalance, clearingBalanceSchema, loadClearingBalances } from './clearing-balance';
import { loadOwnVat, loadQuarterBooks, outsideReturnSchema } from './closing';
import { type Ctx, ServiceError, notFound } from './context';
import { toProcess } from './imported-periods';
import { type ReturnPriorPart, loadPriorParts } from './prior-figures';
import { loadProfile } from './legal-form';
import { type PartnerCapitalView, loadPartnerCapital } from './partners';
import { parseInput, read } from './run';
import { type LateDraftSalesInvoices, lateDraftSalesInvoicesSchema, loadLateDrafts } from './sales-invoices';
import { userNames } from './user-names';
import {
  type OpenCorrectionSummary,
  type PeriodOpenCorrections,
  correctionGroupSchema,
  loadCorrectionsOf,
  loadOpenCorrections,
  loadOpenCorrectionsIn,
  openCorrectionSummarySchema,
  periodOpenCorrectionsSchema,
  quarterRef,
  quarterSchema,
  summarizeOpen,
} from './vat-corrections';
import { getVatPeriod, loadVatPeriod, loadVatSetting, requireVatReturns } from './vat-period';
import { type SupplementLine, loadSupplementLines, supplementLineSchema } from './vat-supplement';

export { RUBRIC_LABELS, UNSUPPORTED_RUBRICS };

/**
 * Reports (SPEC.md 8, 10): the use-cases behind the report screens and the MCP read tools. Every
 * report loads journal lines in the tenant transaction and hands them to the pure functions in
 * src/core/reports.ts. Amounts are integer cents.
 */

// ===== Shared input =====

const isoDate = z.iso.date();

/** A period as from/to, as year and quarter, or as a whole year. */
export const periodInput = z
  .object({
    from: isoDate.optional(),
    to: isoDate.optional(),
    year: z.number().int().min(1900).max(9999).optional(),
    quarter: z.number().int().min(1).max(4).optional(),
  })
  .strict();
export type PeriodInput = z.input<typeof periodInput>;

export const periodSchema = z.object({ from: z.string(), to: z.string() });

function period(input: z.infer<typeof periodInput>): Period {
  try {
    return resolvePeriod(input);
  } catch (e) {
    if (e instanceof ReportError) throw new ServiceError('validation', 'Ongeldige periode: geef van en tot, of een jaar (en kwartaal).', e.message);
    throw e;
  }
}

const offsetCursor = z.string().regex(/^\d{1,9}$/);

function pageOf<T>(all: readonly T[], limit: number, cursor: string | undefined): { items: T[]; nextCursor: string | null } {
  const start = cursor ? Number(cursor) : 0;
  const items = all.slice(start, start + limit);
  return { items, nextCursor: start + limit < all.length ? String(start + limit) : null };
}

/** Today in the Netherlands (YYYY-MM-DD). */
export const todayInNetherlands = today;

// ===== Loading =====

interface Books {
  accounts: ReportAccount[];
  byId: Map<string, ReportAccount>;
  vatCodeById: Map<string, string>;
}

async function loadBooks(tx: Tx, administrationId: string): Promise<Books> {
  const rows = await tx
    .select({ id: ledgerAccounts.id, code: ledgerAccounts.code, name: ledgerAccounts.name, type: ledgerAccounts.type, systemRole: ledgerAccounts.systemRole })
    .from(ledgerAccounts)
    .where(eq(ledgerAccounts.administrationId, administrationId))
    .orderBy(asc(ledgerAccounts.code));
  const accounts = rows.map((r) => ({ ...r, type: r.type as AccountType }));
  const codes = await tx.select({ id: vatCodes.id, code: vatCodes.code }).from(vatCodes).where(eq(vatCodes.administrationId, administrationId));
  return { accounts, byId: new Map(accounts.map((a) => [a.id, a])), vatCodeById: new Map(codes.map((c) => [c.id, c.code])) };
}

interface LineFilter {
  dateFrom?: string;
  dateTo?: string;
  /** Everything that can count in the VAT of this period (B256); `vatReport` picks what does. */
  vatPeriod?: Period;
  accountIds?: string[];
  withRubric?: boolean;
}

/** Journal lines with their entry, filtered in SQL. */
async function loadLines(tx: Tx, administrationId: string, f: LineFilter = {}): Promise<ReportLine[]> {
  if (f.accountIds && f.accountIds.length === 0) return [];
  const rows = await tx
    .select({
      entryId: journalLines.entryId,
      entryNo: journalEntries.entryNo,
      date: journalEntries.date,
      vatDate: journalEntries.vatDate,
      sourceType: journalEntries.sourceType,
      imported: sql<boolean>`${journalEntries.ledgerImportId} is not null`,
      fiscalYearClosingId: journalEntries.fiscalYearClosingId,
      sourceId: sql<string | null>`coalesce(${journalEntries.salesInvoiceId}, ${journalEntries.purchaseDocumentId}, ${journalEntries.bankTransactionId}, ${journalEntries.manualEntryId}, ${journalEntries.vatReturnId}, ${journalEntries.fiscalYearClosingId}, ${journalEntries.ledgerImportId})`,
      entryDescription: journalEntries.description,
      lineNo: journalLines.lineNo,
      accountId: journalLines.ledgerAccountId,
      amountCents: journalLines.amountCents,
      description: journalLines.description,
      vatCodeId: journalLines.vatCodeId,
      vatRubric: journalLines.vatRubric,
      vatComponent: journalLines.vatComponent,
      contactId: journalLines.contactId,
      salesInvoiceId: journalLines.salesInvoiceId,
      purchaseDocumentId: journalLines.purchaseDocumentId,
      corrects: vatCorrections.periodStart,
      declaredKind: vatReturns.kind,
      declaredFrom: vatReturns.periodStart,
      declaredTo: vatReturns.periodEnd,
    })
    .from(journalLines)
    .innerJoin(journalEntries, and(eq(journalEntries.administrationId, journalLines.administrationId), eq(journalEntries.id, journalLines.entryId)))
    .leftJoin(vatCorrections, and(eq(vatCorrections.administrationId, journalLines.administrationId), eq(vatCorrections.entryId, journalLines.entryId)))
    .leftJoin(vatReturns, and(eq(vatReturns.administrationId, vatCorrections.administrationId), eq(vatReturns.id, vatCorrections.declaredInVatReturnId)))
    .where(
      and(
        eq(journalLines.administrationId, administrationId),
        f.dateFrom ? gte(journalEntries.date, f.dateFrom) : undefined,
        f.dateTo ? lte(journalEntries.date, f.dateTo) : undefined,
        f.vatPeriod
          ? or(
              and(gte(journalEntries.vatDate, f.vatPeriod.from), lte(journalEntries.vatDate, f.vatPeriod.to)),
              and(eq(vatReturns.kind, 'return'), lte(vatReturns.periodStart, f.vatPeriod.to), gte(vatReturns.periodEnd, f.vatPeriod.from)),
            )
          : undefined,
        f.accountIds ? inArray(journalLines.ledgerAccountId, f.accountIds) : undefined,
        f.withRubric ? isNotNull(journalLines.vatRubric) : undefined,
      ),
    )
    .orderBy(asc(journalEntries.entryNo), asc(journalLines.lineNo));
  return rows.map(({ corrects, declaredKind, declaredFrom, declaredTo, ...r }) => ({
    ...r,
    vatRubric: r.vatRubric as Rubric | null,
    vatComponent: r.vatComponent as VatComponent | null,
    vatCounting: vatCounting(r.vatDate, corrects ? { periodStart: corrects, declaredIn: declaredKind ? { kind: declaredKind as 'return' | 'supplement', periodStart: declaredFrom!, periodEnd: declaredTo! } : null } : null),
  }));
}

const accountIdsWithRole = (books: Books, roles: string[]) => books.accounts.filter((a) => a.systemRole && roles.includes(a.systemRole)).map((a) => a.id);

// ===== Profit and loss =====

const accountAmountSchema = z.object({ accountId: z.uuid(), code: z.string(), name: z.string(), amountCents: z.number().int() });

export const profitAndLossSchema = z.object({
  period: periodSchema,
  revenue: z.array(accountAmountSchema).describe('Omzet per rekening, positief.'),
  expenses: z.array(accountAmountSchema).describe('Kosten per rekening, positief.'),
  revenueTotalCents: z.number().int(),
  expenseTotalCents: z.number().int(),
  resultCents: z.number().int().describe('Omzet min kosten (bij een bv na vennootschapsbelasting); positief is winst.'),
  resultBeforeTaxCents: z.number().int().optional().describe('Alleen bij een bv: resultaat voor belasting.'),
  corporateIncomeTaxCents: z.number().int().optional().describe('Alleen bij een bv: vennootschapsbelasting, zoals zelf geboekt; negatief is een bate. Zit niet in expenses.'),
  allocation: z
    .object({
      accounts: z.array(accountAmountSchema).describe('Per rekening van het vermogen de toevoeging; negatief is een onttrekking.'),
      pendingCents: z.number().int().describe('Saldo dat nog niet is bestemd, omdat het jaar niet is afgesloten.'),
      earlierYearsCents: z.number().int().describe('Saldo van eerdere jaren dat met deze afsluiting is meegenomen. De rekeningen samen, plus pendingCents, min dit bedrag is resultCents.'),
      directCents: z.number().int().describe('Rechtstreeks op het vermogen geboekt, dus niet in deze staat. Een uitgave uit een reserve of fonds hoort eerst als last in de staat.'),
    })
    .optional()
    .describe('Alleen bij een stichting of vereniging en een heel kalenderjaar dat niet is geïmporteerd: de bestemming van het saldo.'),
});

/** Winst-en-verliesrekening over a period, by entry date (the year-end closing entry left out). */
export async function getProfitAndLoss(ctx: Ctx, input: PeriodInput): Promise<ProfitAndLoss> {
  const p = period(parseInput(periodInput, input));
  return read(ctx, async (tx) => {
    const books = await loadBooks(tx, ctx.administrationId);
    const year = Number(p.from.slice(0, 4));
    if (p.from === `${year}-01-01` && p.to === `${year}-12-31` && (await loadProfile(tx, ctx.administrationId)).showsAllocation) {
      const lines = await loadLines(tx, ctx.administrationId, { dateFrom: p.from, dateTo: p.to });
      const allocation = resultAllocation(books.accounts, lines, year);
      return { ...profitAndLoss(books.accounts, lines, p), ...(allocation ? { allocation } : {}) };
    }
    const ids = books.accounts.filter((a) => a.type === 'revenue' || a.type === 'expense').map((a) => a.id);
    return profitAndLoss(books.accounts, await loadLines(tx, ctx.administrationId, { dateFrom: p.from, dateTo: p.to, accountIds: ids }), p);
  });
}

// ===== Balance sheet =====

export const balanceSheetInput = z.object({ date: isoDate }).strict();

export const balanceSheetSchema = z.object({
  date: z.string(),
  assets: z.array(accountAmountSchema).describe('Activa, debet positief.'),
  liabilities: z.array(accountAmountSchema).describe('Schulden, credit positief.'),
  equity: z.array(accountAmountSchema).describe('Rekeningen van het eigen vermogen, credit positief.'),
  balances: z.record(z.string(), z.number().int()).describe('Saldo per rekeningcode, debet positief.'),
  assetsCents: z.number().int(),
  liabilitiesCents: z.number().int(),
  equityCents: z.number().int(),
  resultCents: z.number().int().describe('Resultaat dat nog niet naar het eigen vermogen is afgesloten.'),
  currentYearResultCents: z.number().int().describe('Resultaat lopend boekjaar.'),
  priorYearsResultCents: z.number().int().describe('Resultaat van eerdere jaren die nog niet zijn afgesloten.'),
  liabilitiesAndEquityCents: z.number().int(),
  balanced: z.boolean(),
  beforeAppropriation: z.boolean().optional().describe('Alleen bij een bv: of deze balans van voor de resultaatbestemming is. Dan staat er nog resultaat van een afgelopen boekjaar op.'),
});

/** Balans per date (inclusive), with "Resultaat lopend boekjaar" computed from revenue and expenses not yet closed. */
export async function getBalanceSheet(ctx: Ctx, input: z.input<typeof balanceSheetInput>): Promise<BalanceSheet> {
  const { date } = parseInput(balanceSheetInput, input);
  return read(ctx, async (tx) => {
    const books = await loadBooks(tx, ctx.administrationId);
    return balanceSheet(books.accounts, await loadLines(tx, ctx.administrationId, { dateTo: date }), date);
  });
}

// ===== VAT report =====

const rubricEnum = z.enum(RUBRICS);
const componentEnum = z.enum(['base', 'vat']);
const amounts = z.object({ baseCents: z.number().int(), vatCents: z.number().int() });

const icpRowSchema = z.object({
  vatId: z.string().nullable(),
  countryCode: z.string().nullable(),
  name: z.string().nullable(),
  contactId: z.uuid().nullable(),
  servicesCents: z.number().int(),
});
export const icpListSchema = z.object({
  period: periodSchema,
  items: z.array(icpRowSchema),
  totalCents: z.number().int().describe('Gelijk aan rubriek 3b (omzet).'),
  missingVatIdCents: z.number().int().describe('3b zonder btw-id van de klant.'),
  corrections: z
    .array(icpRowSchema.extend({ ...quarterSchema.shape, periodStart: z.string() }))
    .describe('Voor rubriek 2a van de opgaaf ICP: per verbeterd kwartaal (year en quarter) en btw-id het bedrag met een plus of een min. Van correcties die vanaf een dag in deze periode tellen (countsFrom). Niet in items en totalCents, en niet in rubriek 3b van de btw-aangifte.'),
  importedNotice: z.string().nullable().describe('Gevuld als de lijst ook geïmporteerde 3b-regels bevat, met of een aangifte in Daelder die meetelt. Dezelfde tekst als de melding icp_imported in notices.'),
});
export type IcpListView = z.infer<typeof icpListSchema>;

export const vatDrillLineSchema = z.object({
  entryId: z.uuid(),
  entryNo: z.number().int(),
  date: z.string(),
  vatDate: z.string(),
  countsOn: z.string().describe('De dag waarop de regel in dit overzicht telt: de btw-datum, of bij een meegenomen correctie een dag in het kwartaal van die aangifte.'),
  correctsQuarter: quarterSchema.nullable().describe('Het eerdere kwartaal dat deze meegenomen correctie verbetert; null bij een gewone boeking.'),
  sourceType: z.string(),
  sourceId: z.uuid().nullable().describe('Het stuk waaruit de post komt (factuur, bon, banktransactie, ...).'),
  entryDescription: z.string(),
  lineNo: z.number().int(),
  ledgerAccountId: z.uuid(),
  ledgerAccountCode: z.string(),
  ledgerAccountName: z.string(),
  vatCodeId: z.uuid().nullable(),
  vatCode: z.string().nullable(),
  vatRubric: rubricEnum,
  vatComponent: componentEnum,
  amountCents: z.number().int().describe('Bedrag in het journaal, debet positief.'),
  reportedCents: z.number().int().describe('Bijdrage aan de rubriek met het teken van de aangifte.'),
  description: z.string().nullable(),
  contactId: z.uuid().nullable(),
  salesInvoiceId: z.uuid().nullable(),
  purchaseDocumentId: z.uuid().nullable(),
});
export type VatDrillLineView = z.infer<typeof vatDrillLineSchema>;

export const vatReportSchema = z.object({
  period: periodSchema,
  rubrics: z.record(rubricEnum, amounts).describe('Exacte bedragen per rubriek in centen, positief zoals op de aangifte. Met de btw uit een auditfile erbij: zie imported.'),
  due5aCents: z.number().int(),
  input5bCents: z.number().int(),
  totalCents: z.number().int().describe('5a min 5b: positief is te betalen, negatief terug te vragen.'),
  labels: z.record(z.string(), z.string()),
  unsupportedRubrics: z.array(rubricEnum).describe('Rubrieken die de app in v1 niet vult (B1).'),
  notices: z.array(z.object({ code: z.string(), message: z.string() })),
  parts: z
    .record(rubricEnum, z.object({ quarter: amounts, corrections: amounts, imported: amounts, prior: amounts }))
    .describe('Exact per rubriek. Samen rubrics: de eigen boekingen van de periode (quarter), de meegenomen correcties op eerdere kwartalen (corrections) en wat uit een geïmporteerde auditfile komt (imported). Samen declared: quarter, corrections en prior, de cijfers van het vorige pakket in een aangifte die in Daelder is of wordt gemaakt.'),
  declared: z
    .object({ due5aCents: z.number().int(), input5bCents: z.number().int(), totalCents: z.number().int() })
    .describe('Wat de aangiften in Daelder over deze periode bevatten, exact: over een kwartaal precies die aangifte. Verschilt van de totalen als een deel uit een auditfile niet in een aangifte in Daelder zit, of daarin met andere cijfers staat.'),
  prior: z
    .array(z.object({ ...quarterSchema.shape, through: z.string().describe('De laatste dag uit de auditfile.'), proposal: z.boolean().describe('True: het kwartaal is nog open, dit is het voorstel uit de auditfile. False: vastgelegd bij het afsluiten.'), totalCents: z.number().int(), message: z.string().nullable().describe('Gevuld als in die aangifte andere cijfers staan dan in de auditfile. Geef door.') }))
    .describe('De kwartalen van deze periode met cijfers van het vorige pakket in hun aangifte: van de dagen tot en met through, die uit de auditfile komen. Leeg als die er niet zijn of als de periode maar een deel van die dagen heeft; een melding in notices (prior_left_out) zegt dat.'),
  imported: z
    .object({ due5aCents: z.number().int(), input5bCents: z.number().int(), totalCents: z.number().int(), message: z.string() })
    .nullable()
    .describe('Wat van de totalen uit een geïmporteerde auditfile komt; null als dat er niet is. message zegt of een aangifte in Daelder die dagen meetelt. Geef message door.'),
  includedCorrections: z
    .array(correctionGroupSchema)
    .describe('De correcties op eerdere, afgesloten kwartalen die in een aangifte van deze periode zijn meegenomen, per verbeterd kwartaal. Ze zitten in rubrics, behalve hun rubriek 3b: die hoort bij het verbeterde kwartaal.'),
  openCorrections: z
    .array(periodOpenCorrectionsSchema)
    .describe('Correcties die vanaf een dag in deze periode tellen en nog in geen aangifte of suppletie staan, per verbeterd kwartaal. Ze zitten niet in rubrics. Geef onQuarter.message door.'),
  supplements: z.array(supplementLineSchema).describe('De afgesloten suppleties over de kwartalen van deze periode. Ze zitten niet in rubrics: die tonen de aangifte zelf.'),
  icp: icpListSchema.describe('Rubriek 3b per klant, voor de ICP-opgave (die buiten de app blijft).'),
  drillDown: z
    .object({
      rubric: rubricEnum,
      component: componentEnum.nullable(),
      totalReportedCents: z.number().int().describe('Som van alle regels van deze drill-down. Met een component gelijk aan dat rubriekbedrag; zonder component grondslag plus btw.'),
      baseCents: z.number().int().describe('Som van de grondslagregels: gelijk aan de grondslag van de rubriek.'),
      vatCents: z.number().int().describe('Som van de btw-regels: gelijk aan de btw van de rubriek.'),
      items: z.array(vatDrillLineSchema),
      nextCursor: z.string().nullable(),
    })
    .nullable(),
});
export type VatReportView = z.infer<typeof vatReportSchema>;

export const vatReportInput = periodInput
  .extend({
    drillDown: z
      .object({
        rubric: rubricEnum,
        component: componentEnum.optional(),
        limit: z.number().int().min(1).max(100).default(100),
        cursor: offsetCursor.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * 3b lines with the customer. Of a sales invoice that is its snapshot, and of a manual entry the contact of the line with
 * the VAT id it was posted with. An entry without that VAT id has the contact of the line itself, or else of a debtors
 * line, with the VAT id of today. In an auditfile the contact can be on the bank line: there it is the contact of the only other
 * line that has one. A supplier or a person who paid in advance is never the customer. For a correction with
 * the quarter whose 3b it changes and the day it counts from, which decides on which list it is (B262).
 */
async function loadIcpLines(tx: Tx, administrationId: string, p: Period): Promise<(IcpReturnLine & { imported: boolean; directlyBooked: boolean })[]> {
  const rows = await tx.execute<{ amount_cents: number; vat_date: string; counts_from: string | null; imported: boolean; directly_booked: boolean; contact_id: string | null; name: string | null; vat_id: string | null; country_code: string | null; corrects: string | null }>(sql`
    select l.amount_cents, e.vat_date, vc.rubric_3b_period_start::text as corrects, cf.counts_from::text as counts_from, e.ledger_import_id is not null as imported,
           e.source_type = 'bank_transaction' and e.reverses_entry_id is null
             and not exists (select 1 from journal_entries x where x.administration_id = e.administration_id and x.reverses_entry_id = e.id) as directly_booked,
           coalesce(s.contact_id, lc.id) as contact_id,
           coalesce(s.buyer_snapshot->>'companyName', lc.company_name) as name,
           case when s.id is not null then s.buyer_snapshot->>'vatId' else coalesce(l.customer_vat_id, lc.vat_id) end as vat_id,
           coalesce(s.buyer_snapshot->>'countryCode', lc.country_code) as country_code
      from journal_lines l
      join journal_entries e on e.administration_id = l.administration_id and e.id = l.entry_id
      left join vat_corrections vc on vc.administration_id = e.administration_id and vc.entry_id = e.id
      left join lateral (select case when vc.entry_id is not null then app.vat_correction_counts_from(vc.administration_id, vc.entry_id) end as counts_from) cf on true
      left join sales_invoices s on s.administration_id = e.administration_id and s.id = e.sales_invoice_id
      left join lateral (
        select count(*) as named from journal_lines o
         where o.administration_id = l.administration_id and o.entry_id = l.entry_id and o.id <> l.id and o.contact_id is not null) others on true
      left join lateral (
        select c.id, c.company_name, c.vat_id, c.country_code
          from journal_lines l2
          join contacts c on c.administration_id = l2.administration_id and c.id = l2.contact_id
          join ledger_accounts a on a.administration_id = l2.administration_id and a.id = l2.ledger_account_id
         where l2.administration_id = l.administration_id and l2.entry_id = l.entry_id
           and (a.system_role = 'debtors'
                or ((l2.id = l.id or (e.ledger_import_id is not null and others.named = 1)) and a.system_role is distinct from 'creditors' and a.system_role is distinct from 'advances_payable'))
         order by (l2.id = l.id) desc, l2.line_no
         limit 1) lc on true
     where l.administration_id = ${administrationId} and l.vat_rubric = '3b' and l.vat_component = 'base'
       and coalesce(cf.counts_from, e.vat_date) between ${p.from} and ${p.to}`);
  return rows.rows.map((r) => ({
    amountCents: Number(r.amount_cents),
    vatDate: r.vat_date,
    vatRubric: '3b',
    vatComponent: 'base',
    corrects: r.corrects && r.counts_from ? { periodStart: r.corrects, countsFrom: r.counts_from } : null,
    imported: r.imported,
    directlyBooked: r.directly_booked,
    customer: r.contact_id || r.vat_id || r.name ? { contactId: r.contact_id, name: r.name, vatId: r.vat_id, countryCode: r.country_code } : null,
  }));
}

/** The ICP list of a period, and whether it holds lines of an auditfile. */
async function loadIcp(tx: Tx, administrationId: string, p: Period, priors: readonly ReturnPriorPart[]): Promise<IcpListView> {
  return (await loadIcpOf(tx, administrationId, p, priors)).icp;
}

/** The same, with whether a booking straight from the bank has an amount without a VAT id: from before its code was refused there (B245). */
async function loadIcpOf(tx: Tx, administrationId: string, p: Period, priors: readonly ReturnPriorPart[]): Promise<{ icp: IcpListView; directWithoutVatId: boolean }> {
  const lines = await loadIcpLines(tx, administrationId, p);
  const which = importedDaysText(lines.filter((l) => l.imported).map((l) => l.vatDate), priors, 'Een btw-aangifte die je in Daelder maakt, bevat die niet.');
  return {
    icp: { ...icpReturn(lines, p), importedNotice: which && `Op de ICP-lijst staan ook de regels uit de auditfile. ${which}` },
    directWithoutVatId: lines.some((l) => l.directlyBooked && !l.customer?.vatId),
  };
}

const IMPORTED_VAT = 'Wat uit de auditfile komt, zit niet in een aangifte die je in Daelder maakt. De aangifte over die dagen heb je met je vorige pakket gedaan, of doe je met de cijfers daaruit.';

/** Whether a part of the VAT report has an amount in any rubric, also when its VAT adds up to zero. */
const hasAmounts = ({ rubrics }: RubricTotals): boolean => RUBRICS.some((r) => rubrics[r].baseCents !== 0 || rubrics[r].vatCents !== 0);

/**
 * Btw-overzicht per period, exact per rubric, with the ICP list and optionally the drill-down of one rubric (paged).
 * An entry counts on its VAT date and a correction on a closed quarter in the return it went along in (B256): over a
 * closed quarter this is its return, over an open one what closing would declare without the corrections that wait for
 * a choice. What comes from an auditfile is in the totals too, as a part of its own. A return here has it only for the
 * first days of a quarter, with the figures of the previous package: `declared` is the return with those (B268).
 * Whole-euro rounding (B9) is done by the VAT closing, not here.
 */
export async function getVatReport(ctx: Ctx, input: z.input<typeof vatReportInput>): Promise<VatReportView> {
  const q = parseInput(vatReportInput, input);
  const p = period(q);
  return read(ctx, async (tx) => {
    await requireVatReturns(tx, ctx.administrationId);
    const books = await loadBooks(tx, ctx.administrationId);
    const priors = await loadPriorParts(tx, ctx.administrationId, await loadQuarterBooks(tx, ctx), p);
    const report = vatReport(await loadLines(tx, ctx.administrationId, { vatPeriod: p, withRubric: true }), p, priors);
    const { icp, directWithoutVatId } = await loadIcpOf(tx, ctx.administrationId, p, priors);
    const notices: { code: string; message: string }[] = [];
    const { vatExemptFrom } = await loadVatSetting(tx, ctx.administrationId);
    const withoutReturn = vatExemptFrom !== null && p.from >= vatExemptFrom;
    if (withoutReturn) notices.push({ code: 'no_vat_return', message: noReturnText(vatExemptFrom) });
    const privateUse = privateUseNotice(p, vatExemptFrom);
    if (privateUse) notices.push({ code: 'year_end_corrections', message: privateUse });
    if (icp.missingVatIdCents !== 0 || icp.corrections.some((c) => !c.vatId)) {
      notices.push({ code: 'icp_missing_vat_id', message: 'Bij een deel van rubriek 3b is geen btw-id van de klant bekend. Vul het aan bij het contact voor de ICP-opgave. Staat het bedrag in een memoriaalboeking zonder klant, boek die dan tegen en opnieuw met de klant.' + (directWithoutVatId ? ' Staat het in een directe bankboeking, maak die dan ongedaan, maak een verkoopfactuur voor de klant en koppel de ontvangst daaraan.' : '') });
    }
    if (icp.importedNotice) notices.push({ code: 'icp_imported', message: icp.importedNotice });
    for (const part of report.priorLeftOut) notices.push({ code: 'prior_left_out', message: priorLeftOutText(part) });
    const { due5aCents, input5bCents, totalCents } = report.imported;
    const importedText = importedDaysText(report.lines.filter((l) => l.imported).map((l) => l.vatDate), priors, IMPORTED_VAT);
    let dd: VatReportView['drillDown'] = null;
    if (q.drillDown) {
      const lines = drillDown(report, q.drillDown.rubric, q.drillDown.component);
      const pageLines = pageOf(lines, q.drillDown.limit, q.drillDown.cursor);
      dd = {
        rubric: q.drillDown.rubric,
        component: q.drillDown.component ?? null,
        totalReportedCents: lines.reduce((a, l) => a + l.reportedCents, 0),
        baseCents: lines.reduce((a, l) => (l.vatComponent === 'base' ? a + l.reportedCents : a), 0),
        vatCents: lines.reduce((a, l) => (l.vatComponent === 'vat' ? a + l.reportedCents : a), 0),
        items: pageLines.items.map((l) => {
          const acc = books.byId.get(l.accountId);
          return {
            entryId: l.entryId,
            entryNo: l.entryNo,
            date: l.date,
            vatDate: l.vatDate,
            countsOn: l.countsOn,
            correctsQuarter: l.vatCounting?.as === 'along' ? quarterOf(l.vatCounting.corrects) : null,
            sourceType: l.sourceType,
            sourceId: l.sourceId ?? null,
            entryDescription: l.entryDescription,
            lineNo: l.lineNo,
            ledgerAccountId: l.accountId,
            ledgerAccountCode: acc?.code ?? '',
            ledgerAccountName: acc?.name ?? '',
            vatCodeId: l.vatCodeId ?? null,
            vatCode: l.vatCodeId ? (books.vatCodeById.get(l.vatCodeId) ?? null) : null,
            vatRubric: l.vatRubric,
            vatComponent: l.vatComponent,
            amountCents: l.amountCents,
            reportedCents: l.reportedCents,
            description: l.description ?? null,
            contactId: l.contactId ?? null,
            salesInvoiceId: l.salesInvoiceId ?? null,
            purchaseDocumentId: l.purchaseDocumentId ?? null,
          };
        }),
        nextCursor: pageLines.nextCursor,
      };
    }
    return {
      period: p,
      rubrics: report.rubrics,
      due5aCents: report.due5aCents,
      input5bCents: report.input5bCents,
      totalCents: report.totalCents,
      labels: RUBRIC_LABELS,
      unsupportedRubrics: [...UNSUPPORTED_RUBRICS],
      notices,
      parts: Object.fromEntries(RUBRICS.map((r) => [r, { quarter: report.own.rubrics[r], corrections: report.corrections.rubrics[r], imported: report.imported.rubrics[r], prior: report.prior.rubrics[r] }])) as VatReportView['parts'],
      declared: { due5aCents: report.declared.due5aCents, input5bCents: report.declared.input5bCents, totalCents: report.declared.totalCents },
      prior: priors.filter((x) => report.priorParts.some((y) => y.from === x.from)).map((x) => ({ ...quarterRef(quarterOf(x.from)), through: x.through, proposal: x.proposal, totalCents: priorTotals(x.rubrics).totalCents, message: x.message })),
      imported: hasAmounts(report.imported) && importedText ? { due5aCents, input5bCents, totalCents, message: importedText } : null,
      includedCorrections: await loadCorrectionsOf(tx, ctx.administrationId, report.correctionEntryIds),
      openCorrections: await loadOpenCorrectionsIn(tx, ctx.administrationId, p),
      supplements: await loadSupplementLines(tx, ctx.administrationId, p),
      icp,
      drillDown: dd,
    };
  });
}

/** ICP list on its own (rubric 3b per customer VAT id), with the corrections for its rubric 2a (B253). */
export async function getIcpList(ctx: Ctx, input: PeriodInput): Promise<IcpListView> {
  const p = period(parseInput(periodInput, input));
  return read(ctx, async (tx) => {
    await requireVatReturns(tx, ctx.administrationId);
    return loadIcp(tx, ctx.administrationId, p, await loadPriorParts(tx, ctx.administrationId, await loadQuarterBooks(tx, ctx), p));
  });
}

// ===== Open items =====

export const listOpenItemsInput = z
  .object({
    date: isoDate.optional().describe('Peildatum; standaard alles tot nu.'),
    kind: z.enum(['receivable', 'payable', 'all']).default('all'),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: offsetCursor.optional(),
  })
  .strict();

export const openItemSchema = z.object({
  kind: z.enum(['sales_invoice', 'purchase_document']),
  documentId: z.uuid(),
  number: z.string().nullable(),
  contactId: z.uuid().nullable(),
  contactName: z.string().nullable(),
  documentDate: z.string().nullable(),
  dueDate: z.string().nullable(),
  documentTotalCents: z.number().int().nullable().describe('Totaal van het stuk; een creditfactuur is negatief.'),
  openCents: z.number().int().describe('Debiteur: nog te ontvangen. Crediteur: nog te betalen. Negatief is andersom: een creditfactuur, of een stuk waarop te veel is betaald (een tegoed).'),
  daysOverdue: z.number().int(),
});
export type OpenItemView = z.infer<typeof openItemSchema>;

const openSideSchema = z.object({ count: z.number().int(), totalCents: z.number().int(), unallocatedCents: z.number().int().describe('Saldo zonder factuur of bon (memoriaal, historie).') });

export const openItemsSchema = z.object({
  asOf: z.string().nullable(),
  receivables: openSideSchema,
  payables: openSideSchema,
  items: z.array(openItemSchema),
  nextCursor: z.string().nullable(),
});
/** With what is still to be paid back per person: only in a stichting or vereniging (B147). */
export const openItemsWithAdvancesSchema = openItemsSchema.extend({ advances: advancesSchema });
export type OpenItemsView = z.infer<typeof openItemsSchema> & { advances?: AdvancesView };

async function openItemViews(tx: Tx, ctx: Ctx, books: Books, asOf: string | undefined) {
  const lines = await loadLines(tx, ctx.administrationId, { dateTo: asOf, accountIds: accountIdsWithRole(books, ['debtors', 'creditors']) });
  const open = openItems(books.accounts, lines, asOf);
  const salesIds = open.receivables.items.map((i) => i.documentId);
  const purchaseIds = open.payables.items.map((i) => i.documentId);
  const sales = salesIds.length
    ? await tx
        .select({ id: salesInvoices.id, number: salesInvoices.number, kind: salesInvoices.kind, contactId: salesInvoices.contactId, buyer: salesInvoices.buyerSnapshot, contactName: contacts.companyName, date: salesInvoices.invoiceDate, dueDate: salesInvoices.dueDate, totalCents: salesInvoices.totalCents })
        .from(salesInvoices)
        .innerJoin(contacts, and(eq(contacts.administrationId, salesInvoices.administrationId), eq(contacts.id, salesInvoices.contactId)))
        .where(and(eq(salesInvoices.administrationId, ctx.administrationId), inArray(salesInvoices.id, salesIds)))
    : [];
  const purchases = purchaseIds.length
    ? await tx
        .select({ id: purchaseDocuments.id, number: purchaseDocuments.invoiceNumber, contactId: purchaseDocuments.contactId, contactName: contacts.companyName, date: purchaseDocuments.invoiceDate, dueDate: purchaseDocuments.dueDate, totalCents: purchaseDocuments.totalCents })
        .from(purchaseDocuments)
        .leftJoin(contacts, and(eq(contacts.administrationId, purchaseDocuments.administrationId), eq(contacts.id, purchaseDocuments.contactId)))
        .where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), inArray(purchaseDocuments.id, purchaseIds)))
    : [];
  const ref = asOf ?? todayInNetherlands();
  const views: OpenItemView[] = [
    ...open.receivables.items.map((i) => {
      const s = sales.find((x) => x.id === i.documentId);
      const total = s?.totalCents ?? null;
      return {
        kind: i.kind,
        documentId: i.documentId,
        number: s?.number ?? null,
        contactId: s?.contactId ?? i.contactId,
        contactName: (s?.buyer as { companyName?: string } | null)?.companyName ?? s?.contactName ?? null,
        documentDate: s?.date ?? i.firstDate,
        dueDate: s?.dueDate ?? null,
        documentTotalCents: total === null ? null : s?.kind === 'credit_note' ? -total : total,
        openCents: i.openCents,
        daysOverdue: i.openCents > 0 ? daysOverdue(s?.dueDate ?? null, ref) : 0,
      };
    }),
    ...open.payables.items.map((i) => {
      const d = purchases.find((x) => x.id === i.documentId);
      return {
        kind: i.kind,
        documentId: i.documentId,
        number: d?.number ?? null,
        contactId: d?.contactId ?? i.contactId,
        contactName: d?.contactName ?? null,
        documentDate: d?.date ?? i.firstDate,
        dueDate: d?.dueDate ?? null,
        documentTotalCents: d?.totalCents ?? null,
        openCents: i.openCents,
        daysOverdue: i.openCents > 0 ? daysOverdue(d?.dueDate ?? null, ref) : 0,
      };
    }),
  ];
  return { open, views };
}

/** Openstaande posten per factuur en bon as of a date, from the debtors and creditors lines. */
export async function listOpenItems(ctx: Ctx, input: z.input<typeof listOpenItemsInput> = {}): Promise<OpenItemsView> {
  const q = parseInput(listOpenItemsInput, input);
  return read(ctx, async (tx) => {
    const books = await loadBooks(tx, ctx.administrationId);
    const { open, views } = await openItemViews(tx, ctx, books, q.date);
    const selected = views.filter((v) => q.kind === 'all' || (q.kind === 'receivable' ? v.kind === 'sales_invoice' : v.kind === 'purchase_document'));
    const side = (s: typeof open.receivables) => ({ count: s.items.length, totalCents: s.totalCents, unallocatedCents: s.unallocatedCents });
    const { advancesAccount } = await loadProfile(tx, ctx.administrationId);
    const advances = advancesAccount ? { advances: await loadAdvances(tx, ctx.administrationId, q.date) } : {};
    return { asOf: open.asOf, receivables: side(open.receivables), payables: side(open.payables), ...pageOf(selected, q.limit, q.cursor), ...advances };
  });
}

// ===== Ledger account statement and trial balance =====

/** Before closing (the default) or as booked, which is what the auditfile contains (B133, B236). */
const ledgerView = z.enum(LEDGER_VIEWS);
const viewInput = ledgerView.default('before_closing');

const movementShape = {
  openingBalanceCents: z.number().int(),
  debitCents: z.number().int(),
  creditCents: z.number().int(),
  closingBalanceCents: z.number().int(),
};
const viewShape = {
  view: ledgerView.describe('before_closing: voor afsluiting. as_booked: zoals geboekt.'),
  closingEntries: z
    .array(z.object({ entryId: z.uuid(), entryNo: z.number().int(), date: z.string(), description: z.string() }))
    .describe('Alleen bij before_closing: de boekingen van een jaarafsluiting (en van een heropening) in de periode die niet zijn meegeteld.'),
};

export const ledgerStatementInput = periodInput
  .extend({
    ledgerAccountId: z.uuid(),
    view: viewInput,
    limit: z.number().int().min(1).max(100).default(100),
    cursor: offsetCursor.optional(),
  })
  .strict();

export const statementLineSchema = z.object({
  entryId: z.uuid(),
  entryNo: z.number().int(),
  date: z.string(),
  sourceType: z.string(),
  sourceId: z.uuid().nullable(),
  entryDescription: z.string(),
  lineNo: z.number().int(),
  amountCents: z.number().int().describe('Debet positief, credit negatief.'),
  balanceCents: z.number().int().describe('Saldo na deze regel, debet positief.'),
  description: z.string().nullable(),
  vatCode: z.string().nullable(),
  vatRubric: z.string().nullable(),
  vatComponent: z.string().nullable(),
  contactId: z.uuid().nullable(),
  salesInvoiceId: z.uuid().nullable(),
  purchaseDocumentId: z.uuid().nullable(),
});

export const ledgerStatementSchema = z.object({
  account: z.object({ id: z.uuid(), code: z.string(), name: z.string(), type: z.string() }),
  period: periodSchema,
  ...viewShape,
  earlierYearsResult: z
    .object(movementShape)
    .nullable()
    .describe('Alleen bij before_closing op een omzet- of kostenrekening: wat er van eerdere, niet afgesloten jaren op staat. Niet meegeteld; get_trial_balance heeft er een eigen regel voor.'),
  ...movementShape,
  lineCount: z.number().int(),
  items: z.array(statementLineSchema),
  nextCursor: z.string().nullable(),
});
export type LedgerStatementView = z.infer<typeof ledgerStatementSchema>;

/** Grootboekkaart: opening balance, the lines of the period with a running balance, closing balance. Equal to the row of the account in getTrialBalance. */
export async function getLedgerAccountStatement(ctx: Ctx, input: z.input<typeof ledgerStatementInput>): Promise<LedgerStatementView> {
  const q = parseInput(ledgerStatementInput, input);
  const p = period({ from: q.from, to: q.to, year: q.year, quarter: q.quarter });
  return read(ctx, async (tx) => {
    const books = await loadBooks(tx, ctx.administrationId);
    const account = books.byId.get(q.ledgerAccountId);
    if (!account) throw notFound('Grootboekrekening');
    const s = ledgerStatement(account, await loadLines(tx, ctx.administrationId, { dateTo: p.to, accountIds: [account.id] }), p, q.view);
    const page = pageOf(s.lines, q.limit, q.cursor);
    return {
      account: { id: account.id, code: account.code, name: account.name, type: account.type },
      period: p,
      view: s.view,
      closingEntries: s.closingEntries,
      earlierYearsResult: s.earlierYearsResult,
      openingBalanceCents: s.openingBalanceCents,
      debitCents: s.debitCents,
      creditCents: s.creditCents,
      closingBalanceCents: s.closingBalanceCents,
      lineCount: s.lines.length,
      items: page.items.map((l) => ({
        entryId: l.entryId,
        entryNo: l.entryNo,
        date: l.date,
        sourceType: l.sourceType,
        sourceId: l.sourceId ?? null,
        entryDescription: l.entryDescription,
        lineNo: l.lineNo,
        amountCents: l.amountCents,
        balanceCents: l.balanceCents,
        description: l.description ?? null,
        vatCode: l.vatCodeId ? (books.vatCodeById.get(l.vatCodeId) ?? null) : null,
        vatRubric: l.vatRubric ?? null,
        vatComponent: l.vatComponent ?? null,
        contactId: l.contactId ?? null,
        salesInvoiceId: l.salesInvoiceId ?? null,
        purchaseDocumentId: l.purchaseDocumentId ?? null,
      })),
      nextCursor: page.nextCursor,
    };
  });
}

export const trialBalanceInput = periodInput.extend({ view: viewInput }).strict();

export const trialBalanceSchema = z.object({
  period: periodSchema,
  ...viewShape,
  items: z.array(z.object({ accountId: z.uuid(), code: z.string(), name: z.string(), type: z.string(), ...movementShape })).describe('Saldi zijn debet positief. De som over alle rekeningen, met earlierYearsResult erbij, is 0.'),
  earlierYearsResult: z
    .object(movementShape)
    .nullable()
    .describe('Alleen bij before_closing: het resultaat van eerdere jaren die nog niet zijn afgesloten, debet positief (winst is negatief). Het zit in geen enkele rekening van items. Null als het er niet is.'),
});

/** Kolommenbalans: opening balance, debit, credit and closing balance per ledger account over a period. */
export async function getTrialBalance(ctx: Ctx, input: z.input<typeof trialBalanceInput>): Promise<TrialBalance> {
  const { view, ...q } = parseInput(trialBalanceInput, input);
  const p = period(q);
  return read(ctx, async (tx) => {
    const { accounts } = await loadBooks(tx, ctx.administrationId);
    return trialBalance(accounts, await loadLines(tx, ctx.administrationId, { dateTo: p.to }), p, view);
  });
}

// ===== Journal =====

export const SOURCE_TYPES = ['sales_invoice', 'purchase_document', 'bank_transaction', 'private_payment', 'manual', 'vat_return', 'year_close', 'opening_balance', 'ledger_import'] as const;

export const searchJournalEntriesInput = z
  .object({
    from: isoDate.optional(),
    to: isoDate.optional(),
    sourceType: z.enum(SOURCE_TYPES).optional(),
    ledgerAccountId: z.uuid().optional(),
    search: z.string().trim().min(1).max(100).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().regex(/^\d{1,15}$/).optional(),
  })
  .strict();

export const journalEntryViewSchema = z.object({
  id: z.uuid(),
  entryNo: z.number().int(),
  date: z.string(),
  vatDate: z.string(),
  description: z.string(),
  sourceType: z.string(),
  reversesEntryId: z.uuid().nullable(),
  reversedByEntryId: z.uuid().nullable(),
  salesInvoiceId: z.uuid().nullable(),
  purchaseDocumentId: z.uuid().nullable(),
  bankTransactionId: z.uuid().nullable(),
  manualEntryId: z.uuid().nullable(),
  vatReturnId: z.uuid().nullable(),
  fiscalYearClosingId: z.uuid().nullable(),
  ledgerImportId: z.uuid().nullable(),
  previousJournalId: z.string().nullable().describe('Dagboek in het vorige pakket, van een boeking uit een auditfile. null bij elke andere boeking, en bij een die is geïmporteerd voordat dit werd bewaard.'),
  previousJournalDescription: z.string().nullable(),
  previousTransactionNr: z.string().nullable().describe('Boekingsnummer in het vorige pakket.'),
  createdVia: z.string(),
  /** Who booked it; null for a booking without a user, such as one of a script. */
  createdByName: z.string().nullable().optional(),
  createdAt: z.string(),
  lines: z.array(
    z.object({
      lineNo: z.number().int(),
      ledgerAccountId: z.uuid(),
      ledgerAccountCode: z.string(),
      ledgerAccountName: z.string(),
      amountCents: z.number().int().describe('Debet positief, credit negatief.'),
      description: z.string().nullable(),
      vatCodeId: z.uuid().nullable(),
      vatCode: z.string().nullable(),
      vatRubric: z.string().nullable(),
      vatComponent: z.string().nullable(),
      contactId: z.uuid().nullable(),
      salesInvoiceId: z.uuid().nullable(),
      purchaseDocumentId: z.uuid().nullable(),
      previousDocRef: z.string().nullable().describe('Documentnummer van de regel in het vorige pakket.'),
    }),
  ),
});
export type JournalEntryView = z.infer<typeof journalEntryViewSchema>;

/** Journaalposten newest first, filtered by date, source, ledger account and text, or the number of the entry or document in the previous package (B288); `cursor` is the entry number of the last item. */
export async function searchJournalEntries(ctx: Ctx, input: z.input<typeof searchJournalEntriesInput> = {}): Promise<{ items: JournalEntryView[]; nextCursor: string | null }> {
  const q = parseInput(searchJournalEntriesInput, input);
  if (q.from && q.to && q.from > q.to) throw new ServiceError('validation', 'De begindatum ligt na de einddatum.');
  return read(ctx, async (tx) => {
    const books = await loadBooks(tx, ctx.administrationId);
    const pattern = q.search ? `%${q.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : undefined;
    const entries = await tx
      .select()
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.administrationId, ctx.administrationId),
          q.from ? gte(journalEntries.date, q.from) : undefined,
          q.to ? lte(journalEntries.date, q.to) : undefined,
          q.sourceType ? eq(journalEntries.sourceType, q.sourceType) : undefined,
          q.cursor ? lt(journalEntries.entryNo, Number(q.cursor)) : undefined,
          q.ledgerAccountId
            ? sql`exists (select 1 from journal_lines x where x.administration_id = ${journalEntries.administrationId} and x.entry_id = ${journalEntries.id} and x.ledger_account_id = ${q.ledgerAccountId})`
            : undefined,
          pattern
            ? sql`(${journalEntries.description} ilike ${pattern} or ${journalEntries.previousTransactionNr} ilike ${pattern} or exists (select 1 from journal_lines x where x.administration_id = ${journalEntries.administrationId} and x.entry_id = ${journalEntries.id} and (x.description ilike ${pattern} or x.previous_doc_ref ilike ${pattern})))`
            : undefined,
        ),
      )
      .orderBy(desc(journalEntries.entryNo))
      .limit(q.limit + 1);
    const page = entries.slice(0, q.limit);
    const ids = page.map((e) => e.id);
    const lines = ids.length
      ? await tx.select().from(journalLines).where(and(eq(journalLines.administrationId, ctx.administrationId), inArray(journalLines.entryId, ids))).orderBy(asc(journalLines.lineNo))
      : [];
    const reversals = ids.length
      ? await tx
          .select({ id: journalEntries.id, reverses: journalEntries.reversesEntryId })
          .from(journalEntries)
          .where(and(eq(journalEntries.administrationId, ctx.administrationId), inArray(journalEntries.reversesEntryId, ids)))
      : [];
    const names = await userNames(tx, page.map((e) => e.createdByUserId));
    const items = page.map((e) => ({
      id: e.id,
      entryNo: e.entryNo,
      date: e.date,
      vatDate: e.vatDate,
      description: e.description,
      sourceType: e.sourceType,
      reversesEntryId: e.reversesEntryId,
      reversedByEntryId: reversals.find((r) => r.reverses === e.id)?.id ?? null,
      salesInvoiceId: e.salesInvoiceId,
      purchaseDocumentId: e.purchaseDocumentId,
      bankTransactionId: e.bankTransactionId,
      manualEntryId: e.manualEntryId,
      vatReturnId: e.vatReturnId,
      fiscalYearClosingId: e.fiscalYearClosingId,
      ledgerImportId: e.ledgerImportId,
      previousJournalId: e.previousJournalId,
      previousJournalDescription: e.previousJournalDescription,
      previousTransactionNr: e.previousTransactionNr,
      createdVia: e.createdVia,
      createdByName: e.createdByUserId ? (names.get(e.createdByUserId) ?? null) : null,
      createdAt: e.createdAt.toISOString(),
      lines: lines
        .filter((l) => l.entryId === e.id)
        .map((l) => ({
          lineNo: l.lineNo,
          ledgerAccountId: l.ledgerAccountId,
          ledgerAccountCode: books.byId.get(l.ledgerAccountId)?.code ?? '',
          ledgerAccountName: books.byId.get(l.ledgerAccountId)?.name ?? '',
          amountCents: l.amountCents,
          description: l.description,
          vatCodeId: l.vatCodeId,
          vatCode: l.vatCodeId ? (books.vatCodeById.get(l.vatCodeId) ?? null) : null,
          vatRubric: l.vatRubric,
          vatComponent: l.vatComponent,
          contactId: l.contactId,
          salesInvoiceId: l.salesInvoiceId,
          purchaseDocumentId: l.purchaseDocumentId,
          previousDocRef: l.previousDocRef,
        })),
    }));
    return { items, nextCursor: entries.length > q.limit ? String(page.at(-1)?.entryNo) : null };
  });
}

// ===== Period status =====

export const periodStatusInput = z.object({ year: z.number().int().min(1900).max(9999) }).strict();

export const periodStatusSchema = z.object({
  year: z.number().int(),
  yearClosed: z.object({ closedAt: z.string() }).nullable(),
  quartersToClose: z.array(z.number().int()).describe('De btw-kwartalen die nog moeten worden afgesloten voordat het boekjaar kan worden afgesloten. Geïmporteerde kwartalen, kwartalen waarover geen btw-aangifte meer wordt gedaan en kwartalen voor de start van de boekhouding horen daar niet bij.'),
  quarters: z.array(
    z.object({
      quarter: z.number().int(),
      from: z.string(),
      to: z.string(),
      vatLocked: z.boolean().describe('Btw-slot: boekingen met btw in dit kwartaal worden geweigerd. Een geïmporteerd kwartaal heeft geen slot in Daelder en is toch alleen-lezen; zie state.'),
      state: z
        .enum(QUARTER_STATES)
        .describe('open: nog af te sluiten in Daelder; get_vat_quarter zegt wat dat tegenhoudt. closed: afgesloten in Daelder. imported: de laatste dag van het kwartaal komt uit de geïmporteerde auditfile, dus de aangifte is met het vorige pakket gedaan en het kwartaal is hier niet af te sluiten. no_return: over dit kwartaal doet de administratie geen btw-aangifte meer (vatExemptFrom in get_administration), dus er is niets af te sluiten. before_start: het kwartaal ligt voor de start van de boekhouding.'),
      fullLocked: z.boolean().describe('Volledig slot: elke boeking in dit kwartaal wordt geweigerd.'),
      vatReturn: z.object({ id: z.uuid(), periodStart: z.string(), periodEnd: z.string(), payableCents: z.number().int(), filedOn: z.string().nullable() }).nullable(),
      returnDueDate: z.string().describe('Uiterste datum voor de aangifte en voor de bijschrijving van de betaling: de laatste dag van de maand na het kwartaal, ook in een weekend. Geldt niet bij state imported en no_return.'),
      bankBalances: z.array(periodBankBalanceSchema).describe('Per bankrekening het saldo in het grootboek en bij de bank op de laatste dag van het kwartaal. Een verschil houdt het afsluiten niet tegen. Leeg als het kwartaal niet voorbij is of voor de start van de boekhouding ligt.'),
      clearingBalances: z.array(clearingBalanceSchema).describe('Wat er op de laatste dag van het kwartaal nog op Kruisposten en Vraagposten staat. Leeg als dat niets is. Het kan kloppen en houdt het afsluiten niet tegen; message zegt wat je nakijkt.'),
      lateDraftSalesInvoices: lateDraftSalesInvoicesSchema.describe('Conceptfacturen met een factuurdatum buiten dit kwartaal waarvan de btw in dit kwartaal hoort, omdat de factuur te laat is of de btw op de leverdatum telt, en in toSplit concepten die eerst twee facturen moeten worden. Ze houden het afsluiten niet tegen. Geef advice en elke message door. Leeg als het kwartaal is afgesloten.'),
      openCorrections: openCorrectionSummarySchema.nullable().describe('De correcties op dit afgesloten kwartaal die nog in geen aangifte of suppletie staan; null als die er niet zijn, of als er niets van aan te geven is en er geen aangifte meer volgt. get_vat_quarter toont de boekingen.'),
      supplementCount: z.number().int().describe('Aantal afgesloten suppleties over dit kwartaal, zonder heropende.'),
    }),
  ).describe('Leeg in een administratie zonder btw-aangifte.'),
  bankBalances: z.array(periodBankBalanceSchema).describe('Hetzelfde op 31 december, voor het afsluiten van het boekjaar.'),
  clearingBalances: z.array(clearingBalanceSchema).describe('Kruisposten en Vraagposten op 31 december, voor het afsluiten van het boekjaar, en wat er dan zonder factuur of bon op Debiteuren en Crediteuren staat. Houdt het afsluiten niet tegen; geef message door.'),
  warnings: z
    .array(z.string())
    .describe('Wat de gebruiker moet weten over een boekjaar met geïmporteerde boekingen: dat een jaar waarvan het laatste deel is geïmporteerd na het afsluiten niet meer kan worden heropend, en per kwartaal dat eigen btw in geen aangifte zit (ownVatNotDeclared in get_vat_quarter), tot de gebruiker in de app heeft vastgelegd dat dat is afgehandeld. Houdt niets tegen. Geef dit door.'),
  reopenings: z
    .array(
      z.object({
        kind: z.enum(['year', 'quarter', 'supplement']),
        quarter: z.number().int().nullable(),
        supplementNo: z.number().int().nullable().describe('Het nummer van de heropende suppletie; null bij een jaar of kwartaal.'),
        closedAt: z.string(),
        reopenedAt: z.string(),
        reopenedBy: z.string().nullable(),
        reason: z.string(),
      }),
    )
    .describe('Eerdere afsluitingen van dit jaar die zijn heropend, oudste eerst. Ze blijven zichtbaar nadat de periode opnieuw is afgesloten.'),
  annualAccounts: z
    .object({
      prepareBy: z.string().describe('Jaarrekening opmaken, zonder uitstel.'),
      adoptBy: z.string().describe('Vaststellen door de aandeelhouders, zonder uitstel.'),
      fileBy: z.string().describe('Deponeren bij KVK bij vaststelling op de laatste dag: acht dagen na de vaststelling.'),
      fileByAllDirectorsWithoutExtension: z.string().describe('Uiterlijk deponeren als alle aandeelhouders ook bestuurder zijn, zonder uitstel: acht dagen na het opmaken, omdat ondertekenen door alle bestuurders dan meestal ook vaststellen is.'),
      fileByAllDirectors: z.string().describe('Uiterlijk deponeren als alle aandeelhouders ook bestuurder zijn, met het langste uitstel.'),
      latestFileBy: z.string().describe('Uiterlijk deponeren, met het langste uitstel.'),
    })
    .optional()
    .describe('Alleen bij een bv: de wettelijke termijnen voor de jaarrekening van dit boekjaar. De statuten kunnen anders bepalen.'),
});

/** Only in a stichting or vereniging. */
export const periodStatusWithDocumentsSchema = periodStatusSchema.omit({ annualAccounts: true }).extend({
  annualDocuments: z
    .object({ prepareBy: z.string().describe('Balans en staat van baten en lasten opmaken: zes maanden na het boekjaar. Bij een vereniging ook voorleggen aan de algemene vergadering, die deze termijn kan verlengen.') })
    .describe('De wettelijke termijn voor de jaarstukken van dit boekjaar. De statuten kunnen anders bepalen.'),
});

export interface Reopening {
  kind: 'year' | 'quarter' | 'supplement';
  quarter: number | null;
  supplementNo: number | null;
  closedAt: string;
  reopenedAt: string;
  reopenedBy: string | null;
  reason: string;
}

export interface PeriodStatusView extends PeriodStatus {
  reopenings: Reopening[];
  annualAccounts?: AnnualAccountsDates;
  annualDocuments?: { prepareBy: string };
}

/**
 * With what to look at before closing: the balance of the bank against the ledger at the end of every period (B230),
 * what stays on Kruisposten and Vraagposten (B247), and the drafts dated outside the quarter whose VAT belongs in it (B240, B300).
 * Warnings, not blockers. A closed quarter has the corrections that are open on it and its supplements (B256).
 */
export interface PeriodStatusWithWarnings extends PeriodStatusView {
  quarters: (PeriodStatusView['quarters'][number] & { bankBalances: PeriodBankBalance[]; clearingBalances: ClearingBalance[]; lateDraftSalesInvoices: LateDraftSalesInvoices; openCorrections: OpenCorrectionSummary | null; supplementCount: number })[];
  bankBalances: PeriodBankBalance[];
  clearingBalances: ClearingBalance[];
  /** About a year with imported entries: that it cannot be reopened once it is closed, and VAT of its own that is in no return (B258). */
  warnings: string[];
}

/** Closings of the year that were reopened (reopen.ts), oldest first. */
async function loadReopenings(tx: Tx, ctx: Ctx, year: number): Promise<Reopening[]> {
  const r = await tx.execute<{ kind: Reopening['kind']; quarter: number | null; supplement_no: number | null; closed_at: string; reopened_at: string; name: string | null; reason: string }>(sql`
    select x.kind, x.quarter, x.supplement_no, to_json(x.closed_at) #>> '{}' as closed_at, to_json(x.reopened_at) #>> '{}' as reopened_at, u.name, x.reason
      from (select 'year' as kind, null::int as quarter, null::int as supplement_no, closed_at, reopened_at, reopened_by_user_id as user_id, reopen_reason as reason
              from fiscal_year_closings
             where administration_id = ${ctx.administrationId} and year = ${year} and reopened_at is not null
            union all
            select case kind when 'supplement' then 'supplement' else 'quarter' end, extract(quarter from period_start)::int, supplement_no, created_at, reopened_at, reopened_by_user_id, reopen_reason
              from vat_returns
             where administration_id = ${ctx.administrationId} and extract(year from period_start) = ${year} and reopened_at is not null) x
      left join auth.users u on u.id = x.user_id
     order by x.reopened_at`);
  return r.rows.map((x) => ({
    kind: x.kind,
    quarter: x.quarter,
    supplementNo: x.supplement_no,
    closedAt: new Date(x.closed_at).toISOString(),
    reopenedAt: new Date(x.reopened_at).toISOString(),
    reopenedBy: x.name,
    reason: x.reason,
  }));
}

async function loadPeriodStatus(tx: Tx, ctx: Ctx, year: number): Promise<PeriodStatusView> {
  const y = yearPeriod(year);
  const locks = await tx
    .select({ kind: periodLocks.kind, startDate: periodLocks.startDate, endDate: periodLocks.endDate })
    .from(periodLocks)
    .where(and(eq(periodLocks.administrationId, ctx.administrationId), isNull(periodLocks.releasedAt), lte(periodLocks.startDate, y.to), gte(periodLocks.endDate, y.from)));
  const returns = await tx
    .select({ id: vatReturns.id, periodStart: vatReturns.periodStart, periodEnd: vatReturns.periodEnd, payableCents: vatReturns.payableCents, filedOn: vatReturns.filedOn })
    .from(vatReturns)
    .where(and(eq(vatReturns.administrationId, ctx.administrationId), eq(vatReturns.kind, 'return'), isNull(vatReturns.reopenedAt), gte(vatReturns.periodStart, y.from), lte(vatReturns.periodStart, y.to)));
  const closings = await tx
    .select({ year: fiscalYearClosings.year, closedAt: fiscalYearClosings.closedAt })
    .from(fiscalYearClosings)
    .where(and(eq(fiscalYearClosings.administrationId, ctx.administrationId), eq(fiscalYearClosings.year, year), isNull(fiscalYearClosings.reopenedAt)));
  const status = periodStatus(
    year,
    locks.map((l) => ({ ...l, kind: l.kind as 'vat' | 'full' })),
    returns,
    closings.map((c) => ({ year: c.year, closedAt: c.closedAt.toISOString() })),
    await loadQuarterBooks(tx, ctx),
  );
  const withoutQuarters = (await loadVatPeriod(tx, ctx.administrationId)) === 'none';
  const profile = await loadProfile(tx, ctx.administrationId);
  const annualAccounts = appropriatesResult(profile) ? { annualAccounts: annualAccountsDates(year) } : profile.advancesAccount ? { annualDocuments: foundationAccountsDates(year) } : {};
  return { ...status, ...(withoutQuarters ? { quarters: [], quartersToClose: [] } : {}), reopenings: await loadReopenings(tx, ctx, year), ...annualAccounts };
}

/** Per quarter of a year: VAT lock, full lock, the VAT return, the bank balances, what stays on Kruisposten and Vraagposten and the late drafts, the open corrections and the supplements; and whether the year is closed. */
export async function getPeriodStatus(ctx: Ctx, input: z.input<typeof periodStatusInput>): Promise<PeriodStatusWithWarnings> {
  const { year } = parseInput(periodStatusInput, input);
  return read(ctx, async (tx) => {
    const status = await loadPeriodStatus(tx, ctx, year);
    const balancesOn = await loadPeriodBankBalances(tx, ctx);
    const clearingOn = await loadClearingBalances(tx, ctx);
    const lateDraftsOf = await loadLateDrafts(tx, ctx, quarterPeriod(year, 1).from);
    const open = (await loadOpenCorrections(tx, ctx.administrationId)).map((c) => summarizeOpen(c.group)).filter(correctionsWait);
    const supplements = await loadSupplementLines(tx, ctx.administrationId, yearPeriod(year));
    const yearEnd = yearPeriod(year).to;
    return {
      ...status,
      quarters: status.quarters.map((q) => ({
        ...q,
        bankBalances: balancesOn(q.to),
        clearingBalances: clearingOn(q.to),
        lateDraftSalesInvoices: lateDraftsOf({ year, quarter: q.quarter }),
        openCorrections: open.find((c) => c.year === year && c.quarter === q.quarter) ?? null,
        supplementCount: supplements.filter((s) => s.quarter === q.quarter).length,
      })),
      bankBalances: balancesOn(yearEnd),
      clearingBalances: clearingOn(yearEnd, { withoutDocument: true }),
      warnings: await importWarnings(tx, ctx, status),
    };
  });
}

async function importWarnings(tx: Tx, ctx: Ctx, status: PeriodStatusView): Promise<string[]> {
  const out: string[] = [];
  const books = await loadQuarterBooks(tx, ctx);
  if (!status.yearClosed && isPartlyImportedToYearEnd(status.year, books)) {
    out.push('Het laatste deel van dit boekjaar komt uit de auditfile. Na het afsluiten kan dit boekjaar niet meer worden heropend.');
  }
  for (const q of status.quarters.filter((x) => x.state === 'imported')) {
    const own = await loadOwnVat(tx, ctx.administrationId, { start: q.from, end: q.to });
    if (own && !own.handled) out.push(`Kwartaal ${q.quarter}: ${own.message}`);
  }
  return out;
}

/**
 * The amounts of a quarter on the dashboard, where it is one figure: what Daelder declares, with the figures of the previous
 * package over its imported days (B268). What the auditfile has is apart only for a return without those. Of a quarter that
 * was imported as a whole, the figures of the file are its amounts.
 */
function quarterAmounts(r: VatReport, state: QuarterState, books: QuarterBooks): { totals: RubricTotals; importedTotalCents: number; outsideReturn: OutsideReturn | null } {
  if (state === 'imported') return { totals: r, importedTotalCents: 0, outsideReturn: null };
  const withPrior = r.priorParts.length > 0;
  return { totals: r.declared, importedTotalCents: withPrior ? 0 : r.imported.totalCents, outsideReturn: outsideReturn({ start: r.period.from, end: r.period.to }, books, { withPrior }) };
}

// ===== Dashboard =====

export const dashboardInput = z.object({ date: isoDate.optional().describe('Peildatum; standaard vandaag.') }).strict();

const quarterVatSchema = z.object({
  year: z.number().int(),
  quarter: z.number().int(),
  from: z.string(),
  to: z.string(),
  returnDueDate: z.string(),
  vatLocked: z.boolean(),
  state: z.enum(QUARTER_STATES).describe('open: nog af te sluiten in Daelder. closed: afgesloten. imported: het kwartaal komt uit de auditfile, dus de aangifte hoort bij het vorige pakket en hier is niets af te sluiten; de bedragen komen dan uit dat bestand. no_return: over dit kwartaal doet de administratie geen btw-aangifte meer, dus er is geen bedrag en returnDueDate geldt niet. before_start: het kwartaal ligt voor de start van de boekhouding.'),
  due5aCents: z.number().int(),
  input5bCents: z.number().int(),
  totalCents: z.number().int().describe('Positief: te betalen. Negatief: terug te vragen. Van een kwartaal waarvan de eerste dagen uit een auditfile komen met de cijfers over die dagen, zoals in de aangifte.'),
  importedTotalCents: z.number().int().describe('Wat daarnaast uit de auditfile komt en niet in totalCents zit: alleen bij een kwartaal dat is afgesloten voordat Daelder die dagen meetelde. Positief: te betalen. Anders 0.'),
  outsideReturn: outsideReturnSchema.nullable().describe('Als Daelder de btw van het eerste deel van het kwartaal niet zelf heeft, omdat het uit de auditfile komt of voor de start van de boekhouding ligt. message zegt of die dagen in deze bedragen zitten. Geef message door.'),
});

export const dashboardSchema = z.object({
  date: z.string(),
  vat: quarterVatSchema.describe('Btw van dit kwartaal (exact, zonder open correcties op eerdere kwartalen).'),
  previousQuarterVat: quarterVatSchema.describe('Btw van het vorige kwartaal, met of het al is afgesloten.'),
  vatCorrections: z
    .array(openCorrectionSummarySchema)
    .describe('Per afgesloten kwartaal waarop correcties open staan: er wacht een keuze bij het afsluiten (verdict may_join) of er is een suppletie nodig (verdict supplement, uiterlijk supplementDueDate). Ze zitten niet in vat. Geef message door.'),
  bank: z.object({ unprocessedCount: z.number().int(), unprocessedOnArchivedAccounts: z.number().int() }),
  purchases: z.object({
    draftCount: z.number().int().describe('Conceptbonnen die nog geboekt moeten worden.'),
    unpaidCount: z.number().int().describe('Geboekte bonnen die nog (deels) openstaan: zonder betaling.'),
    unpaidCents: z.number().int(),
  }),
  sales: z.object({
    openCount: z.number().int(),
    openCents: z.number().int(),
    overdueCount: z.number().int(),
    overdueCents: z.number().int(),
  }),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

/** The dashboard as the screen and get_dashboard show it: no VAT part without VAT returns. */
export const dashboardViewSchema = dashboardSchema.extend({
  vat: quarterVatSchema.nullable().describe('Btw van dit kwartaal (exact, zonder open correcties op eerdere kwartalen); null in een administratie zonder btw-aangifte.'),
  previousQuarterVat: quarterVatSchema.nullable().describe('Btw van het vorige kwartaal, met of het al is afgesloten; null in een administratie zonder btw-aangifte.'),
  notices: z.array(z.object({ code: z.string(), message: z.string() })).optional().describe('Alleen bij een bv: signalen over de jaarrekening en de schuld van de aandeelhouder. Geen advies.'),
});
export type DashboardView = z.infer<typeof dashboardViewSchema>;

export interface WorkCounts {
  unprocessedCount: number;
  unprocessedOnArchivedAccounts: number;
  purchaseDraftCount: number;
}

async function loadWorkCounts(tx: Tx, ctx: Ctx): Promise<WorkCounts> {
  const [unprocessed] = await tx
    .select({
      all: sql<number>`count(*)::int`,
      archived: sql<number>`count(*) filter (where ${bankAccounts.archivedAt} is not null)::int`,
    })
    .from(bankTransactions)
    .innerJoin(bankAccounts, and(eq(bankAccounts.administrationId, bankTransactions.administrationId), eq(bankAccounts.id, bankTransactions.bankAccountId)))
    .where(and(eq(bankTransactions.administrationId, ctx.administrationId), toProcess(ctx.administrationId)));
  const [drafts] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(purchaseDocuments)
    .where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), eq(purchaseDocuments.status, 'draft')));
  return { unprocessedCount: Number(unprocessed?.all ?? 0), unprocessedOnArchivedAccounts: Number(unprocessed?.archived ?? 0), purchaseDraftCount: Number(drafts?.n ?? 0) };
}

/** What still has to be processed, for the counts in the menu. MCP clients read the same numbers from get_dashboard. */
export async function getWorkCounts(ctx: Ctx): Promise<WorkCounts> {
  return read(ctx, (tx) => loadWorkCounts(tx, ctx));
}

/** Dashboard (SPEC.md 10): VAT this quarter, the open corrections on closed quarters (B256), unprocessed transactions, unpaid purchase documents, open sales invoices. */
export async function getDashboard(ctx: Ctx, input: z.input<typeof dashboardInput> = {}): Promise<Dashboard> {
  const q = parseInput(dashboardInput, input);
  const date = q.date ?? todayInNetherlands();
  const current = quarterOf(date);
  const previous = current.quarter === 1 ? { year: current.year - 1, quarter: 4 as const } : { year: current.year, quarter: (current.quarter - 1) as 1 | 2 | 3 };
  return read(ctx, async (tx) => {
    const books = await loadBooks(tx, ctx.administrationId);
    const vatLines = await loadLines(tx, ctx.administrationId, { vatPeriod: { from: quarterPeriod(previous.year, previous.quarter).from, to: quarterPeriod(current.year, current.quarter).to }, withRubric: true });
    const quarterBooks = await loadQuarterBooks(tx, ctx);
    const priors = await loadPriorParts(tx, ctx.administrationId, quarterBooks, { from: quarterPeriod(previous.year, previous.quarter).from, to: quarterPeriod(current.year, current.quarter).to });
    const quarterVat = async (y: number, quarter: number) => {
      const p = quarterPeriod(y, quarter);
      const status = (await loadPeriodStatus(tx, ctx, y)).quarters[quarter - 1];
      const state = status?.state ?? 'open';
      const { totals, ...rest } = quarterAmounts(vatReport(vatLines, p, priors), state, quarterBooks);
      return {
        year: y,
        quarter,
        from: p.from,
        to: p.to,
        returnDueDate: vatReturnDueDate(y, quarter),
        vatLocked: status?.vatLocked ?? false,
        state,
        due5aCents: totals.due5aCents,
        input5bCents: totals.input5bCents,
        totalCents: totals.totalCents,
        ...rest,
      };
    };
    const work = await loadWorkCounts(tx, ctx);
    const { views } = await openItemViews(tx, ctx, books, undefined);
    const unpaid = views.filter((v) => v.kind === 'purchase_document');
    const open = views.filter((v) => v.kind === 'sales_invoice');
    const overdue = open.filter((v) => v.openCents > 0 && v.dueDate !== null && v.dueDate < date);
    const total = (vs: OpenItemView[]) => vs.reduce((a, v) => a + v.openCents, 0);
    return {
      date,
      vat: await quarterVat(current.year, current.quarter),
      previousQuarterVat: await quarterVat(previous.year, previous.quarter),
      vatCorrections: (await loadOpenCorrections(tx, ctx.administrationId)).map((c) => summarizeOpen(c.group)).filter((c) => c.verdict !== 'nothing_to_declare'),
      bank: { unprocessedCount: work.unprocessedCount, unprocessedOnArchivedAccounts: work.unprocessedOnArchivedAccounts },
      purchases: { draftCount: work.purchaseDraftCount, unpaidCount: unpaid.length, unpaidCents: total(unpaid) },
      sales: { openCount: open.length, openCents: total(open), overdueCount: overdue.length, overdueCents: total(overdue) },
    };
  });
}

/** getDashboard without the VAT part for an administration without VAT returns. */
export async function getDashboardView(ctx: Ctx, input: z.input<typeof dashboardInput> = {}): Promise<DashboardView> {
  const dashboard = await getDashboard(ctx, input);
  const notices = await getCompanyNotices(ctx, dashboard.date);
  return { ...dashboard, ...((await getVatPeriod(ctx)) === 'none' ? { vat: null, previousQuarterVat: null } : {}), ...(notices ? { notices } : {}) };
}

/** Signals for a bv (B87, B119, B120, B249) and for a stichting or vereniging (B149), no advice; null for a legal form that has none. */
async function getCompanyNotices(ctx: Ctx, date: string): Promise<CompanyNotice[] | null> {
  return read(ctx, async (tx) => {
    const profile = await loadProfile(tx, ctx.administrationId);
    if (profile.advancesAccount) return documentsNotices(tx, ctx, date);
    if (!appropriatesResult(profile)) return null;
    const books = await loadBooks(tx, ctx.administrationId);
    const lines = await loadLines(tx, ctx.administrationId, { dateTo: date });
    const sheet = balanceSheet(books.accounts, lines, date);
    // The appropriation stands for the adoption: after it, only filing is left (B119).
    const accounts = annualAccountsNotice(unappropriatedYears(books.accounts, lines, date), date);
    const notices: CompanyNotice[] = accounts ? [accounts] : [];
    const current = books.accounts.find((a) => a.systemRole === 'shareholder_current_account');
    const loan = current ? excessiveLoan(date, sheet.balances[current.code] ?? 0) : null;
    if (loan) {
      notices.push({
        code: 'excessive_loan',
        message: `De aandeelhouder is de bv ${formatEuro(loan.debtCents)} schuldig. ${loan.above ? 'Dat is boven' : 'Dat komt in de buurt van'} de grens voor excessief lenen op 31 december ${loan.year}: ${formatEuro(loan.limitCents)}. Schulden van een partner en andere leningen van de eigen bv tellen ook mee; een eigenwoningschuld meestal niet. Overleg met je boekhouder.`,
      });
    }
    return notices;
  });
}

/** Closing the year stands for the documents being ready; about the oldest year with bookings that is still open. */
async function documentsNotices(tx: Tx, ctx: Ctx, date: string): Promise<{ code: string; message: string }[]> {
  const lastYear = Number(date.slice(0, 4)) - 1;
  const r = await tx.execute<{ year: number | null }>(sql`
    select min(extract(year from e.date))::int as year from journal_entries e
     where e.administration_id = ${ctx.administrationId} and e.date <= make_date(${lastYear}::int, 12, 31) and e.ledger_import_id is null
       and not exists (select 1 from fiscal_year_closings c where c.administration_id = e.administration_id and c.year = extract(year from e.date)::int and c.reopened_at is null)`);
  const year = r.rows[0]!.year;
  return year === null ? [] : [annualDocumentsNotice(year, date)];
}

// ===== Year overview (for the PDF) =====

export interface YearOverview {
  year: number;
  /** What the report of income and costs is called here. */
  result: ResultWords;
  administrationName: string;
  profitAndLoss: ProfitAndLoss;
  balanceSheet: BalanceSheet;
  /**
   * Per quarter what the VAT report over it has (B256, B260): its own entries, the corrections that went along and what comes from
   * an auditfile. Of the last two also the net VAT, and whether they have an amount in any rubric. `outsideReturn` says
   * of which days Daelder does not have the VAT itself, and `priorMessage` that the return has other figures over the
   * imported days than these (B268). Without the quarters that have no return (B270); empty without VAT returns.
   */
  vatQuarters: { quarter: number; period: Period; rubrics: VatReportView['rubrics']; due5aCents: number; input5bCents: number; totalCents: number; correctionsTotalCents: number; hasCorrections: boolean; importedTotalCents: number; hasImported: boolean; outsideReturn: OutsideReturn | null; priorMessage: string | null }[];
  /** The day without returns, when quarters of the year are left out of `vatQuarters` because of it. */
  noVatReturnFrom?: string;
  /** The supplements over the quarters of the year; not in `vatQuarters`. */
  supplements: SupplementLine[];
  /** The corrections that count from a day in the year and are in no return or supplement yet; not in `vatQuarters`. */
  openCorrections: PeriodOpenCorrections[];
  /** The other open corrections on the quarters of the year: with a VAT date after it. Information only: they count in no amount here. */
  laterCorrections: PeriodOpenCorrections[];
  periodStatus: PeriodStatus;
  /** Only in a vof or maatschap. */
  partnerCapital?: PartnerCapitalView;
}

/** Profit and loss, balance sheet per 31-12, and the VAT return per quarter of a year with the supplements over it. */
export async function getYearOverview(ctx: Ctx, input: { year: number }): Promise<YearOverview> {
  const { year } = parseInput(periodStatusInput, input);
  const y = yearPeriod(year);
  return read(ctx, async (tx) => {
    const [adm] = await tx.select({ name: administrations.name }).from(administrations).where(eq(administrations.id, ctx.administrationId));
    const books = await loadBooks(tx, ctx.administrationId);
    const lines = await loadLines(tx, ctx.administrationId, { dateTo: y.to });
    const setting = await loadVatSetting(tx, ctx.administrationId);
    const quarters = [1, 2, 3, 4].filter((quarter) => vatPeriodOn(setting, quarterPeriod(year, quarter).from) === 'quarter');
    const vatLines = await loadLines(tx, ctx.administrationId, { vatPeriod: y, withRubric: true });
    const status = await loadPeriodStatus(tx, ctx, year);
    const quarterBooks = await loadQuarterBooks(tx, ctx);
    const priors = await loadPriorParts(tx, ctx.administrationId, quarterBooks, y);
    const partnerCapital = await loadPartnerCapital(tx, ctx.administrationId, year);
    const profile = await loadProfile(tx, ctx.administrationId);
    const allocation = profile.showsAllocation ? resultAllocation(books.accounts, lines, year) : undefined;
    return {
      year,
      result: profile.words.result,
      administrationName: adm?.name ?? '',
      profitAndLoss: { ...profitAndLoss(books.accounts, lines, y), ...(allocation ? { allocation } : {}) },
      balanceSheet: balanceSheet(books.accounts, lines, y.to),
      ...(setting.vatExemptFrom !== null && quarters.length < 4 ? { noVatReturnFrom: setting.vatExemptFrom } : {}),
      vatQuarters: quarters.map((quarter) => {
        const r = vatReport(vatLines, quarterPeriod(year, quarter));
        const prior = priors.find((x) => x.from === r.period.from);
        return {
          quarter,
          period: r.period,
          rubrics: r.rubrics,
          due5aCents: r.due5aCents,
          input5bCents: r.input5bCents,
          totalCents: r.totalCents,
          correctionsTotalCents: r.corrections.totalCents,
          hasCorrections: hasAmounts(r.corrections),
          importedTotalCents: r.imported.totalCents,
          hasImported: hasAmounts(r.imported),
          outsideReturn: outsideReturn({ start: r.period.from, end: r.period.to }, quarterBooks, { withPrior: prior !== undefined }),
          priorMessage: prior?.message ?? null,
        };
      }),
      supplements: await loadSupplementLines(tx, ctx.administrationId, y),
      openCorrections: await loadOpenCorrectionsIn(tx, ctx.administrationId, y),
      laterCorrections: (await loadOpenCorrectionsIn(tx, ctx.administrationId, { from: `${year + 1}-01-01`, to: '9999-12-31' })).filter((c) => c.year === year),
      periodStatus: status,
      ...(partnerCapital.partners.length > 0 ? { partnerCapital } : {}),
    };
  });
}
