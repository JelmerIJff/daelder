import { createHash } from 'node:crypto';
import { type SQL, and, asc, desc, eq, gte, ilike, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { BankBookingError, type BankBookingSpec, type ItemToSettle, DIFFERENCE_HANDLINGS, MAX_SPLIT_LINES, MIN_SPLIT_LINES, allocatePayment, bankBookingWarnings, buildBankBookingEntry, creditWarnings, directCodeRefusal, earlyPaymentWarnings } from '@/core/bank-booking';
import { parseBankFiles } from '@/core/bank-file';
import { type OpenItem, matcher, paidTwice, suggestMatches } from '@/core/bank-matching';
import { MAX_PAID_FOUND, MIN_PAID_SEARCH, matchesOpenItem } from '@/core/bank-pick';
import {
  BankFileError,
  type ParsedStatement,
  type ParsedTransaction,
  type StatementWarning,
  dedupeKeyMaterial,
  heldDays,
  isStartOfDay,
  normalizeIban,
  pairWithStored,
  partDayWarnings,
  partDaysWithoutBalance,
  partialDays,
  readBefore,
  sharedDays,
  statementWarnings,
  storedCheckWindow,
  storedPeriodWarning,
  withoutTransactionsBefore,
} from '@/core/bank-statement';
import { UPDATE_REMINDERS, disprovedConfirmation, disprovedConfirmationText, importConnection } from '@/core/bank-round';
import { type BookingRuleDef, type RuleDirection, ruleFinder, sortRules, validateBookingRule } from '@/core/booking-rules';
import { type LegalFormProfile, hasPrivateBooking } from '@/core/legal-form-profiles';
import { UnbalancedEntryError } from '@/core/journal';
import { documentCreditCents } from '@/core/document-credit';
import { formatEuro } from '@/core/money';
import { formatDateNl } from '@/core/sales-invoice';
import { shiftDate } from '@/core/vat-closing';
import { type VatCodeDef, vatCodeMap } from '@/core/vat';
import { archivedRuleCodeText } from '@/core/vat-code-choice';
import { type VatPeriod, vatPeriodOn } from '@/core/vat-period';
import { insertJournalEntry } from '@/db/journal-store';
import {
  administrations,
  bankAccounts,
  bankImports,
  bankTransactions,
  bookingRules,
  contactIbans,
  idempotencyKeys,
  journalEntries,
  journalLines,
  ledgerAccounts,
  purchaseDocuments,
  salesInvoices,
  vatCodes,
  vatCorrections,
} from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { ZipError, isZip, readZip } from '@/lib/zip';
import { type Person, advancesAccount, loadPerson, owedTo } from './advances';
import { importedDays } from './bank-balance';
import { type Ctx, ServiceError, notFound } from './context';
import { storeDocument } from './documents';
import { entryDocumentSchema, loadEntryDocuments } from './entry-documents';
import { beforeStart, loadBookableFrom, toProcess } from './imported-periods';
import { loadProfile, missingAccount } from './legal-form';
import { loadBookedTwiceNotice, loadDuplicateCandidates, loadPossibleDuplicates } from './bank-duplicates';
import { ownerAccounts, requirePartner } from './partners';
import { fixedDateReversalOf, fixedDateReversalSchema, vatOfEntry } from './reversals';
import { type QuarterRef, correctedQuarterOf, placeReversal, placeVat, quarterLabel, quarterRef, quarterSchema, recordVatCorrection, unconfirmedCorrection } from './vat-corrections';
import { checkAccountFits, checkCodeFits, checkCodeFitsOn, loadVatPeriod, loadVatSetting } from './vat-period';
import { can, refusal } from './permissions';
import { mutate, parseInput, read, requirePermission } from './run';
import { inUploadTurn, inUserTurn, limitUploads } from './upload-limit';

/**
 * Bank (PLAN.md fase 5): bank accounts, importing statements with deduplication and balance checks,
 * processing transactions (match suggestions, booking rules, booking and reversing) and booking rules.
 * Every booking is one journal entry with source "bank_transaction"; the transaction points to its
 * current booking, and the database checks that link at commit (0004_bank.sql).
 */

export const MAX_BANK_FILE_BYTES = 10 * 1024 * 1024;
const idempotencyKey = z.string().min(1).max(200).optional();
const uuid = z.uuid();

// ===== Schemas =====

const warningSchema = z.object({ code: z.string(), message: z.string() });

export const bankAccountSchema = z.object({
  id: z.uuid(),
  iban: z.string(),
  name: z.string(),
  ledgerAccountId: z.uuid(),
  ledgerAccountCode: z.string(),
  importStartDate: z.string().nullable(),
  unprocessedCount: z.number().int(),
  transactionCount: z.number().int(),
  lastBookingDate: z.string().nullable(),
  archived: z.boolean(),
  recentImports: z
    .array(
      z.object({
        id: z.uuid(),
        filename: z.string().nullable(),
        importedOn: z.string(),
        periodStart: z.string(),
        periodEnd: z.string(),
        insertedCount: z.number().int(),
        duplicateCount: z.number().int(),
        skippedCount: z.number().int(),
        warnings: z.array(warningSchema),
      }),
    )
    .describe('De laatste vijf ingelezen bestanden, nieuwste eerst, met de waarschuwingen van dat moment. Een later bestand kan ze hebben opgelost; hoe het nu staat, zegt get_bank_round.'),
});
export type BankAccount = z.infer<typeof bankAccountSchema>;

/** How many imports of an account are shown. */
const RECENT_IMPORTS = 5;

export const bankImportResultSchema = z.object({
  importId: z.uuid(),
  bankAccountId: z.uuid(),
  bankAccountCreated: z.boolean(),
  documentId: z.uuid(),
  format: z.enum(['camt053', 'ing_csv', 'bunq_csv']),
  periodStart: z.string(),
  periodEnd: z.string(),
  parsedCount: z.number().int(),
  insertedCount: z.number().int(),
  duplicateCount: z.number().int(),
  skippedCount: z.number().int(),
  warnings: z.array(warningSchema),
});
export type BankImportResult = z.infer<typeof bankImportResultSchema>;

const ruleProposalSchema = z.object({
  ruleId: z.uuid(),
  ruleName: z.string(),
  action: z.enum(['book', 'private']),
  ledgerAccountId: z.uuid().nullable(),
  vatCodeId: z.uuid().nullable(),
  partnerId: z.uuid().optional().describe('Alleen bij een privéregel van een vof of maatschap: de vennoot.'),
  refusal: z.string().optional().describe('Alleen als het voorstel niet geboekt kan worden: waarom niet, en wat de gebruiker moet doen.'),
});

export const bankTransactionSummarySchema = z.object({
  id: z.uuid(),
  bankAccountId: z.uuid(),
  bookingDate: z.string(),
  valueDate: z.string(),
  amountCents: z.number().int(),
  counterpartyName: z.string().nullable(),
  counterpartyIban: z.string().nullable(),
  description: z.string().nullable(),
  paymentReference: z.string().nullable(),
  status: z
    .enum(['unprocessed', 'processed', 'before_start'])
    .describe('processed: geboekt, of als dubbel gemarkeerd. before_start: niet geboekt en van voor de start van de boekhouding hier; ze zit al in het vorige pakket of in de beginbalans, kan niet worden geboekt en telt nergens mee als onverwerkt.'),
  journalEntryId: z.uuid().nullable(),
  duplicateOfId: z.uuid().nullable().describe('Gevuld als de transactie als dubbel is gemarkeerd: de transactie die wel telt. Deze telt dan nergens mee.'),
  possibleDuplicateOfId: z.uuid().nullable().describe('Een aanwijzing, geen besluit: een andere transactie van dezelfde rekening, dag en bedrag uit een ander bestand, waarbij maar een van de twee een IBAN van de tegenpartij heeft. Het kunnen ook twee echte betalingen zijn. Is deze transactie zelf geboekt (journalEntryId gevuld), dan is de andere dat ook: de betaling is misschien twee keer geboekt.'),
  bookedTwiceNotice: z.string().nullable().describe('Gevuld als de betaling misschien twee keer is geboekt en tegenboeken niet kan, omdat de transactie in een afgesloten boekjaar of een geïmporteerde periode valt: waarom, en wat de gebruiker dan doet. Geef het zo door.'),
  ruleProposal: ruleProposalSchema.nullable(),
});
export type BankTransactionSummary = z.infer<typeof bankTransactionSummarySchema>;

const suggestionSchema = z.object({
  items: z.array(
    z.object({
      kind: z.enum(['sales_invoice', 'purchase_document']),
      id: z.uuid(),
      number: z.string().nullable(),
      contactName: z.string().nullable(),
      date: z.string(),
      dueDate: z.string().nullable(),
      openCents: z.number().int(),
      totalCents: z.number().int().describe('Het totaal van het stuk, in dezelfde richting als openCents. Een ander teken dan openCents: er staat een tegoed op.'),
    }),
  ),
  totalCents: z.number().int(),
  score: z.number().int(),
  reasons: z.array(z.enum(['number', 'amount', 'iban', 'name', 'date'])),
});

const bookingViewSchema = z.object({
  entryId: z.uuid(),
  entryNo: z.number().int(),
  date: z.string(),
  description: z.string(),
  correctsQuarter: quarterSchema.nullable().describe('Het btw-kwartaal waarvan de aangifte al was afgesloten bij het boeken: de boeking is een correctie daarop. Null bij een gewone boeking.'),
  reversal: fixedDateReversalSchema.describe('Wat tegenboeken op de datum van de transactie nu zou doen: het kwartaal waarop het een correctie wordt, en wat de gebruiker vooraf moet weten. Beide null als er niets over te zeggen is; in een afgesloten boekjaar of een elders afgesloten periode wordt tegenboeken geweigerd.'),
  lines: z.array(
    z.object({
      ledgerAccountId: z.uuid(),
      ledgerAccountCode: z.string(),
      ledgerAccountName: z.string(),
      amountCents: z.number().int(),
      description: z.string().nullable(),
      vatRubric: z.string().nullable(),
      vatComponent: z.string().nullable(),
      salesInvoiceId: z.uuid().nullable(),
      purchaseDocumentId: z.uuid().nullable(),
    }),
  ),
});

export const bankTransactionSchema = bankTransactionSummarySchema.extend({
  bankAccountName: z.string(),
  endToEndId: z.string().nullable(),
  mandateId: z.string().nullable(),
  bankReference: z.string().nullable(),
  transactionCode: z.string().nullable(),
  balanceAfterCents: z.number().int().nullable(),
  suggestions: z.array(suggestionSchema),
  paidTwice: z
    .object({ kind: z.literal('sales_invoice'), id: z.uuid(), number: z.string().nullable(), contactName: z.string().nullable(), date: z.string(), reasons: suggestionSchema.shape.reasons })
    .nullable()
    .describe('Een vraag, geen besluit: een verkoopfactuur die al betaald is en die deze ontvangst misschien nog een keer betaalt. Klopt dat, boek dan met match en difference keep_credit op deze factuur.'),
  booking: bookingViewSchema.nullable(),
  otherTransaction: z
    .object({ id: z.uuid(), counterpartyName: z.string().nullable(), counterpartyIban: z.string().nullable(), description: z.string().nullable(), bookingDate: z.string(), amountCents: z.number().int(), booked: z.boolean() })
    .nullable()
    .describe('De transactie van duplicateOfId of possibleDuplicateOfId.'),
  duplicateCandidates: z
    .array(
      z.object({
        id: z.uuid(),
        counterpartyName: z.string().nullable(),
        counterpartyIban: z.string().nullable(),
        description: z.string().nullable(),
        booked: z.boolean(),
        filename: z.string().nullable().describe('Het bankbestand waar ze uit komt.'),
        sameFile: z.boolean().describe('Of ze uit hetzelfde bestand komt als deze transactie. Dan zijn het waarschijnlijk twee echte betalingen.'),
      }),
    )
    .describe('De transacties waarvan deze als dubbele te markeren is: dezelfde rekening, boekdatum en hetzelfde bedrag. Hooguit 20, die uit een ander bestand eerst. Leeg als deze transactie niet te markeren is, bijvoorbeeld omdat ze is geboekt.'),
  duplicateMarkIsFinal: z.boolean().describe('Of een markering als dubbel hier niet meer weg kan, omdat de transactie in een afgesloten boekjaar of een geïmporteerde periode valt.'),
  reversedBookings: z.number().int(),
  reversalCorrectsQuarter: quarterSchema.nullable().describe('Het btw-kwartaal op de afgesloten aangifte waarvan de laatste tegenboeking van deze transactie een correctie is. Null bij een gewone tegenboeking of zonder tegenboeking.'),
  documents: z.array(entryDocumentSchema).describe('Stukken bij deze transactie, zoals een contract of brief.'),
  warnings: z.array(warningSchema),
});
export type BankTransaction = z.infer<typeof bankTransactionSchema>;

export const bookingRuleSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  priority: z.number().int(),
  matchField: z.enum(['counterparty_name', 'counterparty_iban', 'description']),
  matchOperator: z.enum(['contains', 'equals']),
  matchValue: z.string(),
  direction: z.enum(['in', 'out', 'any']),
  action: z.enum(['book', 'private']),
  ledgerAccountId: z.uuid().nullable(),
  vatCodeId: z.uuid().nullable(),
  partnerId: z.uuid().optional().describe('Alleen bij een privéregel van een vof of maatschap: de vennoot.'),
  isActive: z.boolean(),
});
export type BookingRule = z.infer<typeof bookingRuleSchema>;

// ===== Helpers =====

type TxRow = typeof bankTransactions.$inferSelect;
type AccountRow = typeof ledgerAccounts.$inferSelect;

/** `from`: the first day that takes entries (loadBookableFrom). The same rule as `toProcess` and `beforeStart` (B271). */
function statusOf(t: TxRow, from: string | null): BankTransactionSummary['status'] {
  if (t.journalEntryId || t.duplicateOfId) return 'processed';
  return from !== null && t.bookingDate < from ? 'before_start' : 'unprocessed';
}

function toDef(c: typeof vatCodes.$inferSelect): VatCodeDef {
  return {
    code: c.code,
    name: c.name,
    direction: c.direction as VatCodeDef['direction'],
    rateBps: c.rateBps,
    mechanism: c.mechanism as VatCodeDef['mechanism'],
    baseRubric: c.baseRubric as VatCodeDef['baseRubric'],
    vatRubric: c.vatRubric as VatCodeDef['vatRubric'],
    deductionRubric: c.deductionRubric as VatCodeDef['deductionRubric'],
    periodBasis: c.periodBasis as VatCodeDef['periodBasis'],
    requiresCustomerVatId: c.requiresCustomerVatId,
    invoiceNote: c.invoiceNote,
  };
}

async function loadBooks(tx: Tx, administrationId: string) {
  const codeRows = await tx.select().from(vatCodes).where(eq(vatCodes.administrationId, administrationId));
  const accountRows = await tx.select().from(ledgerAccounts).where(eq(ledgerAccounts.administrationId, administrationId));
  const role = (r: string) => accountRows.find((a) => a.systemRole === r)?.id;
  const bankLedgers = new Set((await tx.select({ id: bankAccounts.ledgerAccountId }).from(bankAccounts).where(eq(bankAccounts.administrationId, administrationId))).map((r) => r.id));
  const vatSetting = await loadVatSetting(tx, administrationId);
  return {
    vatSetting,
    vatPeriod: vatSetting.vatPeriod,
    codeById: new Map(codeRows.map((c) => [c.id, c])),
    codeIdByCode: new Map(codeRows.map((c) => [c.code, c.id])),
    defs: vatCodeMap(codeRows.map(toDef)),
    accountById: new Map(accountRows.map((a) => [a.id, a])),
    bankLedgers,
    role,
  };
}
type Books = Awaited<ReturnType<typeof loadBooks>>;

function requireRole(books: Books, role: string, name: string): string {
  const id = books.role(role);
  if (!id) throw missingAccount(name, !!books.role('equity'));
  return id;
}

const dedupeHash = (material: string) => createHash('sha256').update(material).digest('hex');

/**
 * The transactions of a file with their dedupe key and sequence number, and whether each is already
 * stored. The keys of the stored transactions are worked out again from their own fields, because
 * earlier versions made the key in another way. One that is marked as a duplicate counts here: its file must
 * find it again (B231).
 *
 * Within one key, transactions with the same counter account are paired first. `otherAccount` is the
 * stored counter account when both have one that is not an IBAN and they differ: the key does not see
 * that, so it may be another payment.
 */
async function withDedupeKeys(tx: Tx, ctx: Ctx, bankAccountId: string, accountIban: string, transactions: readonly ParsedTransaction[]) {
  if (transactions.length === 0) return [];
  const dates = transactions.map((t) => t.bookingDate).sort();
  const stored = await tx
    .select({ bookingDate: bankTransactions.bookingDate, amountCents: bankTransactions.amountCents, counterpartyIban: bankTransactions.counterpartyIban, importId: bankTransactions.importId })
    .from(bankTransactions)
    .where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.bankAccountId, bankAccountId), gte(bankTransactions.bookingDate, dates[0]!), lte(bankTransactions.bookingDate, dates.at(-1)!)))
    .orderBy(asc(bankTransactions.id));
  const storedAccounts = new Map<string, (string | null)[]>();
  // Per key, in the same order: the import that stored it.
  const storedImports = new Map<string, string[]>();
  for (const r of stored) {
    const k = dedupeKeyMaterial(accountIban, r);
    const list = storedAccounts.get(k);
    if (list) list.push(r.counterpartyIban);
    else storedAccounts.set(k, [r.counterpartyIban]);
    const imports = storedImports.get(k);
    if (imports) imports.push(r.importId);
    else storedImports.set(k, [r.importId]);
  }
  const keys = transactions.map((t) => dedupeKeyMaterial(accountIban, t));
  const counts = new Map([...storedAccounts].map(([k, list]) => [k, list.length]));
  const wanted = new Map<string, number[]>();
  keys.forEach((k, i) => {
    const list = wanted.get(k);
    if (list) list.push(i);
    else wanted.set(k, [i]);
  });
  // Per transaction of the file that is stored: the stored counter account, and the import that stored it.
  const pairs = new Map<number, { account: string | null; importId: string }>();
  for (const [k, indexes] of wanted) {
    const accounts = storedAccounts.get(k);
    if (!accounts) continue;
    pairWithStored(accounts, indexes.map((i) => transactions[i]!.counterpartyIban)).forEach((at, n) => {
      if (at >= 0) pairs.set(indexes[n]!, { account: accounts[at]!, importId: storedImports.get(k)![at]! });
    });
  }
  const next = new Map<string, number>();
  return transactions.map((t, i) => {
    const k = keys[i]!;
    const isStored = pairs.has(i);
    const seq = isStored ? 0 : (next.get(k) ?? counts.get(k) ?? 0);
    if (!isStored) next.set(k, seq + 1);
    const pair = pairs.get(i);
    const other = pair?.account;
    return { t, key: dedupeHash(k), seq, isStored, storedByImportId: pair?.importId ?? null, otherAccount: other && t.counterpartyIban && other !== t.counterpartyIban ? other : null };
  });
}

function ruleDef({ partnerId, ...r }: typeof bookingRules.$inferSelect): BookingRuleDef {
  return { ...r, matchField: r.matchField as BookingRuleDef['matchField'], matchOperator: r.matchOperator as BookingRuleDef['matchOperator'], direction: r.direction as BookingRuleDef['direction'], action: r.action as BookingRuleDef['action'], ...(partnerId ? { partnerId } : {}) };
}

/** A rule as it counts now: without VAT returns its stored VAT code does not (vatDefaults in vat-period.ts). */
function ruleView(r: typeof bookingRules.$inferSelect, vatPeriod: VatPeriod): BookingRuleDef {
  return { ...ruleDef(r), ...(vatPeriod === 'none' ? { vatCodeId: null } : {}) };
}

async function activeRules(tx: Tx, administrationId: string): Promise<RuleFinder> {
  const rows = await tx.select().from(bookingRules).where(and(eq(bookingRules.administrationId, administrationId), eq(bookingRules.isActive, true)));
  const setting = await loadVatSetting(tx, administrationId);
  const codes = new Map((await tx.select().from(vatCodes).where(eq(vatCodes.administrationId, administrationId))).map((c) => [c.id, { ...toDef(c), archived: c.archivedAt !== null }]));
  const find = ruleFinder(
    rows.map((row) => {
      const rule = ruleView(row, setting.vatPeriod);
      return { ...rule, vatCode: (rule.vatCodeId && codes.get(rule.vatCodeId)) || null };
    }),
  );
  // From the day without returns a rule books the whole amount without its VAT code (B270).
  return (t) => {
    const rule = find(t);
    return rule && vatPeriodOn(setting, t.bookingDate) === 'none' ? { ...rule, vatCodeId: null, vatCode: null } : rule;
  };
}

type RuleFinder = (t: TxRow) => (BookingRuleDef & { vatCode: (VatCodeDef & { archived: boolean }) | null }) | null;

/**
 * Only for a transaction that is to be processed. `refusal`: a rule from before its VAT code was refused (B245) or archived
 * (B298) still matches, and says why it cannot be booked.
 */
function proposalFor(t: TxRow, ruleOf: RuleFinder) {
  const r = ruleOf(t);
  if (!r) return null;
  const refusal = r.vatCode && (directCodeRefusal(r.vatCode, directionOf(t.amountCents)) ?? (r.vatCode.archived ? archivedRuleCodeText(r.name, r.vatCode.code) : null));
  return { ruleId: r.id, ruleName: r.name, action: r.action, ledgerAccountId: r.ledgerAccountId, vatCodeId: r.vatCodeId, ...(r.partnerId ? { partnerId: r.partnerId } : {}), ...(refusal ? { refusal } : {}) };
}

/** Text of transactions imported before there was a limit (bank-file.ts). */
const cut = (s: string | null) => s?.slice(0, 500) ?? null;

function summaryOf(t: TxRow, ruleOf: RuleFinder, hints: Awaited<ReturnType<typeof loadPossibleDuplicates>>, from: string | null, noticeOn: (date: string) => string | null): BankTransactionSummary {
  const status = statusOf(t, from);
  const hint = hints.get(t.id);
  return {
    id: t.id,
    bankAccountId: t.bankAccountId,
    bookingDate: t.bookingDate,
    valueDate: t.valueDate,
    amountCents: t.amountCents,
    counterpartyName: cut(t.counterpartyName),
    counterpartyIban: cut(t.counterpartyIban),
    description: t.description?.slice(0, 2000) ?? null,
    paymentReference: cut(t.paymentReference),
    status,
    journalEntryId: t.journalEntryId,
    duplicateOfId: t.duplicateOfId,
    possibleDuplicateOfId: hint?.other.id ?? null,
    bookedTwiceNotice: hint?.bookedTwice ? noticeOn(t.bookingDate) : null,
    ruleProposal: status === 'unprocessed' ? proposalFor(t, ruleOf) : null,
  };
}

type DocumentItem = OpenItem & { totalCents: number; creditNote: boolean; overpaid: boolean };

/**
 * Open sales invoices and purchase documents, in bank direction (sum of the debtors or creditors lines). With ids: those,
 * open or paid. With `paid`: those on which nothing is open any more, of one total when it is given. A reversed document is not paid.
 */
async function openItems(tx: Tx, administrationId: string, only?: { sales?: string[]; purchases?: string[] }, paid?: { totalCents?: number }): Promise<DocumentItem[]> {
  const state = (total: SQL) => (only ? sql`true` : paid ? sql`o.open = 0 and ${total} <> 0 ${paid.totalCents === undefined ? sql`` : sql`and ${total} = ${paid.totalCents}`}` : sql`o.open <> 0`);
  const salesFilter = only ? (only.sales?.length ? sql`and l.sales_invoice_id in (${sql.join(only.sales.map((id) => sql`${id}::uuid`), sql`, `)})` : sql`and false`) : sql``;
  const purchaseFilter = only ? (only.purchases?.length ? sql`and l.purchase_document_id in (${sql.join(only.purchases.map((id) => sql`${id}::uuid`), sql`, `)})` : sql`and false`) : sql``;
  const rows = await tx.execute<{ kind: OpenItem['kind']; id: string; number: string | null; contact_id: string | null; contact_name: string | null; open: string; date: string; due_date: string | null; credit_note: boolean; total: string | null }>(sql`
    select 'sales_invoice' as kind, s.id, s.number, s.contact_id,
           coalesce(s.buyer_snapshot->>'companyName', c.company_name) as contact_name,
           o.open::text as open, s.invoice_date::text as date, s.due_date::text as due_date, s.kind = 'credit_note' as credit_note,
           (case when s.kind = 'credit_note' then -s.total_cents else s.total_cents end)::text as total
      from (select l.sales_invoice_id as id, sum(l.amount_cents) as open
              from journal_lines l join ledger_accounts a on a.administration_id = l.administration_id and a.id = l.ledger_account_id
             where l.administration_id = ${administrationId} and l.sales_invoice_id is not null and a.system_role = 'debtors' ${salesFilter}
             group by l.sales_invoice_id) o
      join sales_invoices s on s.administration_id = ${administrationId} and s.id = o.id
      join contacts c on c.administration_id = s.administration_id and c.id = s.contact_id
     where ${state(sql`s.total_cents`)}
    union all
    select 'purchase_document' as kind, d.id, d.invoice_number, d.contact_id, c.company_name,
           o.open::text, d.invoice_date::text, d.due_date::text, false, (-d.total_cents)::text
      from (select l.purchase_document_id as id, sum(l.amount_cents) as open
              from journal_lines l join ledger_accounts a on a.administration_id = l.administration_id and a.id = l.ledger_account_id
             where l.administration_id = ${administrationId} and l.purchase_document_id is not null and a.system_role = 'creditors' ${purchaseFilter}
             group by l.purchase_document_id) o
      join purchase_documents d on d.administration_id = ${administrationId} and d.id = o.id
      left join contacts c on c.administration_id = d.administration_id and c.id = d.contact_id
     where ${state(sql`d.total_cents`)} and (o.open <> 0 or d.status = 'booked')`);
  return rows.rows.map((r) => ({ kind: r.kind, id: r.id, number: r.number, contactId: r.contact_id, contactName: r.contact_name, openCents: Number(r.open), date: r.date, dueDate: r.due_date, totalCents: Number(r.total ?? 0), creditNote: r.credit_note, overpaid: documentCreditCents(Number(r.total ?? 0), Number(r.open)) > 0 }));
}

export interface PickableItem {
  kind: OpenItem['kind'];
  id: string;
  number: string | null;
  contactName: string | null;
  /** In the direction of the bank: positive is to be received, negative to be paid. */
  openCents: number;
  totalCents: number;
  date: string;
  dueDate: string | null;
  creditNote: boolean;
  /** More was paid than the total: what is open is a credit (B284). */
  overpaid: boolean;
}

/**
 * Every open sales invoice, credit note and purchase document, newest first, to choose from when processing a bank
 * transaction. Through MCP `list_open_items` gives the same ones.
 */
export async function listPickableItems(ctx: Ctx): Promise<{ items: PickableItem[] }> {
  return read(ctx, async (tx) => ({
    items: (await openItems(tx, ctx.administrationId))
      .map(pickable)
      .sort(newestFirst),
  }));
}

const pickable = ({ kind, id, number, contactName, openCents, totalCents, date, dueDate, creditNote, overpaid }: DocumentItem): PickableItem => ({ kind, id, number, contactName, openCents, totalCents, date, dueDate, creditNote, overpaid });
const toSettle = (i: DocumentItem): ItemToSettle => ({
  key: `${i.kind}:${i.id}`,
  label: `${i.kind === 'purchase_document' ? 'inkoopstuk' : i.creditNote ? 'creditfactuur' : 'verkoopfactuur'} ${i.number ?? 'zonder nummer'}`,
  openCents: i.openCents,
  totalCents: i.totalCents,
  date: i.date,
  number: i.number,
});
const newestFirst = (a: PickableItem, b: PickableItem) => b.date.localeCompare(a.date) || (b.number ?? '').localeCompare(a.number ?? '', 'nl', { numeric: true }) || a.id.localeCompare(b.id);

/**
 * Paid invoices and purchase documents by number, name or total, newest first, for a payment that came twice (B284).
 * `more`: there are others. Through MCP `list_sales_invoices` and `list_purchase_documents` give them.
 */
export async function searchPaidItems(ctx: Ctx, search: string): Promise<{ items: PickableItem[]; more: boolean }> {
  const text = parseInput(z.string().trim().max(200), search);
  if (text.length < MIN_PAID_SEARCH) return { items: [], more: false };
  return read(ctx, async (tx) => {
    const found = (await openItems(tx, ctx.administrationId, undefined, {})).filter((i) => matchesOpenItem({ ...i, openCents: i.totalCents }, text)).map(pickable).sort(newestFirst);
    return { items: found.slice(0, MAX_PAID_FOUND), more: found.length > MAX_PAID_FOUND };
  });
}

async function contactIbanMap(tx: Tx, administrationId: string): Promise<Map<string, string>> {
  const rows = await tx.select({ iban: contactIbans.iban, contactId: contactIbans.contactId }).from(contactIbans).where(eq(contactIbans.administrationId, administrationId));
  return new Map(rows.map((r) => [r.iban, r.contactId]));
}

async function lockTransaction(tx: Tx, ctx: Ctx, id: string): Promise<TxRow> {
  const [t] = await tx.select().from(bankTransactions).where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.id, id))).for('update');
  if (!t) throw notFound('Banktransactie');
  return t;
}

async function loadView(tx: Tx, ctx: Ctx, id: string, warnings: { code: string; message: string }[] = []): Promise<BankTransaction> {
  const [row] = await tx
    .select({ t: bankTransactions, accountName: bankAccounts.name })
    .from(bankTransactions)
    .innerJoin(bankAccounts, and(eq(bankAccounts.administrationId, bankTransactions.administrationId), eq(bankAccounts.id, bankTransactions.bankAccountId)))
    .where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.id, id)));
  if (!row) throw notFound('Banktransactie');
  const t = row.t;
  const ruleOf = await activeRules(tx, ctx.administrationId);
  const hints = await loadPossibleDuplicates(tx, ctx, [t.id]);
  const otherId = t.duplicateOfId ?? hints.get(t.id)?.other.id;
  const [other] = otherId ? await tx.select().from(bankTransactions).where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.id, otherId))) : [];
  const summary = summaryOf(t, ruleOf, hints, await loadBookableFrom(tx, ctx.administrationId), await loadBookedTwiceNotice(tx, ctx));
  let suggestions: BankTransaction['suggestions'] = [];
  let twice: BankTransaction['paidTwice'] = null;
  if (summary.status === 'unprocessed') {
    const items = await openItems(tx, ctx.administrationId);
    const byId = new Map(items.map((i) => [i.id, i]));
    const ibans = await contactIbanMap(tx, ctx.administrationId);
    const matches = suggestMatches(t, items, ibans);
    suggestions = matches.map((s) => ({
      ...s,
      items: s.items.map((i) => {
        const full = byId.get(i.id)!;
        return { kind: i.kind, id: i.id, number: i.number, contactName: full.contactName, date: full.date, dueDate: full.dueDate, openCents: i.openCents, totalCents: full.totalCents };
      }),
    }));
    if (t.amountCents > 0) {
      const paid = await openItems(tx, ctx.administrationId, undefined, { totalCents: t.amountCents });
      const hit = paidTwice(t, paid, ibans, items, matches);
      const invoice = hit && paid.find((i) => i.id === hit.id);
      if (invoice) twice = { kind: 'sales_invoice', id: invoice.id, number: invoice.number, contactName: invoice.contactName, date: invoice.date, reasons: hit.reasons };
    }
  }
  let booking: BankTransaction['booking'] = null;
  if (t.journalEntryId) {
    const [e] = await tx.select().from(journalEntries).where(and(eq(journalEntries.administrationId, ctx.administrationId), eq(journalEntries.id, t.journalEntryId)));
    const lines = await tx
      .select({ l: journalLines, code: ledgerAccounts.code, name: ledgerAccounts.name })
      .from(journalLines)
      .innerJoin(ledgerAccounts, and(eq(ledgerAccounts.administrationId, journalLines.administrationId), eq(ledgerAccounts.id, journalLines.ledgerAccountId)))
      .where(and(eq(journalLines.administrationId, ctx.administrationId), eq(journalLines.entryId, t.journalEntryId)))
      .orderBy(asc(journalLines.lineNo));
    booking = {
      entryId: e!.id,
      entryNo: e!.entryNo,
      date: e!.date,
      description: e!.description,
      correctsQuarter: await correctedQuarterOf(tx, ctx.administrationId, e!.id),
      reversal: await fixedDateReversalOf(tx, ctx, e!),
      lines: lines.map(({ l, code, name }) => ({
        ledgerAccountId: l.ledgerAccountId,
        ledgerAccountCode: code,
        ledgerAccountName: name,
        amountCents: l.amountCents,
        description: l.description,
        vatRubric: l.vatRubric,
        vatComponent: l.vatComponent,
        salesInvoiceId: l.salesInvoiceId,
        purchaseDocumentId: l.purchaseDocumentId,
      })),
    };
  }
  const reversals = await tx
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(and(eq(journalEntries.administrationId, ctx.administrationId), eq(journalEntries.bankTransactionId, t.id), isNotNull(journalEntries.reversesEntryId)))
    .orderBy(desc(journalEntries.entryNo));
  const lockedThrough = await lockedThroughDate(tx, ctx);
  return bankTransactionSchema.parse({
    ...summary,
    bankAccountName: row.accountName,
    endToEndId: cut(t.endToEndId),
    mandateId: cut(t.mandateId),
    bankReference: cut(t.bankReference),
    transactionCode: cut(t.transactionCode),
    balanceAfterCents: t.balanceAfterCents,
    suggestions,
    paidTwice: twice,
    booking,
    otherTransaction: other
      ? { id: other.id, counterpartyName: cut(other.counterpartyName), counterpartyIban: cut(other.counterpartyIban), description: other.description?.slice(0, 2000) ?? null, bookingDate: other.bookingDate, amountCents: other.amountCents, booked: other.journalEntryId !== null }
      : null,
    duplicateCandidates: (await loadDuplicateCandidates(tx, ctx, t)).map((c) => ({ ...c, counterpartyName: cut(c.counterpartyName), counterpartyIban: cut(c.counterpartyIban), description: cut(c.description) })),
    duplicateMarkIsFinal: lockedThrough !== null && t.bookingDate <= lockedThrough,
    reversedBookings: reversals.length,
    reversalCorrectsQuarter: await correctedQuarterOf(tx, ctx.administrationId, reversals[0]?.id ?? null),
    documents: await loadEntryDocuments(tx, ctx, { bankTransactionId: t.id }),
    warnings,
  });
}

// ===== Bank accounts =====

export async function listBankAccounts(ctx: Ctx, input: { includeArchived?: boolean } = {}): Promise<{ items: BankAccount[] }> {
  const { includeArchived } = parseInput(z.object({ includeArchived: z.boolean().default(false) }).strict(), input);
  return read(ctx, async (tx) => {
    const rows = await tx
      .select({
        a: bankAccounts,
        code: ledgerAccounts.code,
        unprocessed: sql<number>`(select count(*)::int from bank_transactions t where t.administration_id = ${bankAccounts.administrationId} and t.bank_account_id = ${bankAccounts.id} and ${toProcess(ctx.administrationId, 't')})`,
        total: sql<number>`(select count(*)::int from bank_transactions t where t.administration_id = ${bankAccounts.administrationId} and t.bank_account_id = ${bankAccounts.id} and t.duplicate_of_id is null)`,
        last: sql<string | null>`(select max(t.booking_date)::text from bank_transactions t where t.administration_id = ${bankAccounts.administrationId} and t.bank_account_id = ${bankAccounts.id})`,
      })
      .from(bankAccounts)
      .innerJoin(ledgerAccounts, and(eq(ledgerAccounts.administrationId, bankAccounts.administrationId), eq(ledgerAccounts.id, bankAccounts.ledgerAccountId)))
      .where(and(eq(bankAccounts.administrationId, ctx.administrationId), includeArchived ? undefined : isNull(bankAccounts.archivedAt)))
      .orderBy(asc(ledgerAccounts.code));
    const imports = await loadRecentImports(tx, ctx.administrationId);
    return {
      items: rows.map((r) => ({
        id: r.a.id,
        iban: r.a.iban,
        name: r.a.name,
        ledgerAccountId: r.a.ledgerAccountId,
        ledgerAccountCode: r.code,
        importStartDate: r.a.importStartDate,
        unprocessedCount: Number(r.unprocessed),
        transactionCount: Number(r.total),
        lastBookingDate: r.last,
        archived: r.a.archivedAt !== null,
        recentImports: imports.get(r.a.id) ?? [],
      })),
    };
  });
}

/** The last imports per account, newest first, with the warnings that were given then. */
async function loadRecentImports(tx: Tx, administrationId: string): Promise<Map<string, BankAccount['recentImports']>> {
  const { rows } = await tx.execute<{ account: string } & BankAccount['recentImports'][number]>(sql`
    select i.bank_account_id as account, i.id, d.original_filename as filename,
           (i.created_at at time zone 'Europe/Amsterdam')::date::text as "importedOn",
           i.period_start::text as "periodStart", i.period_end::text as "periodEnd",
           i.inserted_count as "insertedCount", i.duplicate_count as "duplicateCount", i.skipped_count as "skippedCount", i.warnings
      from (select *, row_number() over (partition by bank_account_id order by created_at desc, id desc) as n
              from bank_imports where administration_id = ${administrationId}) i
      left join documents d on d.administration_id = i.administration_id and d.id = i.document_id
     where i.n <= ${RECENT_IMPORTS}
     order by i.n`);
  const byAccount = new Map<string, BankAccount['recentImports']>();
  for (const { account, ...i } of rows) byAccount.set(account, [...(byAccount.get(account) ?? []), i]);
  return byAccount;
}

/** The ledger account for a new bank account: 1000 Bank if still free, else a new account 1010, 1020, ... */
async function ledgerForNewBankAccount(tx: Tx, ctx: Ctx, name: string): Promise<string> {
  const accounts = await tx.select().from(ledgerAccounts).where(eq(ledgerAccounts.administrationId, ctx.administrationId));
  const used = new Set((await tx.select({ id: bankAccounts.ledgerAccountId }).from(bankAccounts).where(eq(bankAccounts.administrationId, ctx.administrationId))).map((r) => r.id));
  const free = accounts.find((a) => a.code === '1000' && a.type === 'asset' && !a.systemRole && !a.archivedAt && !used.has(a.id));
  if (free && !(await hasOwnLines(tx, ctx, free.id))) return free.id;
  const codes = new Set(accounts.map((a) => a.code));
  for (let n = 1010; n < 1090; n += 10) {
    if (codes.has(String(n))) continue;
    const [row] = await tx
      .insert(ledgerAccounts)
      .values({ administrationId: ctx.administrationId, code: String(n), name: `Bank ${name}`.slice(0, 100), type: 'asset', closesAtYearEnd: false })
      .returning({ id: ledgerAccounts.id });
    return row!.id;
  }
  throw new ServiceError('validation', 'Er is geen vrije rekeningcode tussen 1000 en 1080 voor een nieuwe bankrekening.');
}

/** Lines on the account other than imported history (opening balance, ledger import, year close: see 0004_bank.sql). */
async function hasOwnLines(tx: Tx, ctx: Ctx, ledgerAccountId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: journalLines.id })
    .from(journalLines)
    .innerJoin(journalEntries, and(eq(journalEntries.administrationId, journalLines.administrationId), eq(journalEntries.id, journalLines.entryId)))
    .where(
      and(
        eq(journalLines.administrationId, ctx.administrationId),
        eq(journalLines.ledgerAccountId, ledgerAccountId),
        sql`${journalEntries.sourceType} not in ('opening_balance', 'ledger_import', 'year_close')`,
      ),
    )
    .limit(1);
  return !!row;
}

async function insertBankAccount(tx: Tx, ctx: Ctx, input: { iban: string; name: string; ledgerAccountId?: string; importStartDate?: string | null }) {
  const iban = normalizeIban(input.iban);
  if (!iban || !/^[A-Z0-9]{5,34}$/.test(iban)) throw new ServiceError('validation', 'Ongeldig IBAN.');
  const ledgerAccountId = input.ledgerAccountId ?? (await ledgerForNewBankAccount(tx, ctx, input.name));
  const account = (await tx.select().from(ledgerAccounts).where(and(eq(ledgerAccounts.administrationId, ctx.administrationId), eq(ledgerAccounts.id, ledgerAccountId))))[0];
  if (!account) throw notFound('Grootboekrekening');
  if (account.type !== 'asset' || account.systemRole) throw new ServiceError('validation', 'Kies een activarekening zonder systeemrol voor de bankrekening.');
  // The ledger account of a bank account only moves through its transactions: it must be unused.
  if (await hasOwnLines(tx, ctx, ledgerAccountId)) throw new ServiceError('validation', 'Op deze grootboekrekening staan al boekingen. Kies een ongebruikte rekening voor de bankrekening.');
  const [row] = await tx
    .insert(bankAccounts)
    .values({ administrationId: ctx.administrationId, iban, name: input.name, ledgerAccountId, importStartDate: input.importStartDate ?? null })
    .returning();
  return row!;
}

export const createBankAccountInput = z
  .object({
    iban: z.string().min(5).max(50),
    name: z.string().trim().min(1).max(100),
    ledgerAccountId: uuid.optional(),
    importStartDate: z.iso.date().nullable().optional(),
  })
  .strict();

export async function createBankAccount(ctx: Ctx, input: z.input<typeof createBankAccountInput>): Promise<BankAccount> {
  const data = parseInput(createBankAccountInput, input);
  const id = await mutate(ctx, { action: 'bank_account.create', entityType: 'bank_account', input: data }, async (tx) => {
    const row = await insertBankAccount(tx, ctx, data);
    return { result: row.id, entityId: row.id, summary: { iban: row.iban } };
  });
  return (await listBankAccounts(ctx, { includeArchived: true })).items.find((a) => a.id === id)!;
}

export const updateBankAccountInput = z
  .object({ id: uuid, name: z.string().trim().min(1).max(100).optional(), importStartDate: z.iso.date().nullable().optional(), updateReminder: z.enum(UPDATE_REMINDERS).optional(), archived: z.boolean().optional() })
  .strict();

/** Name, import start date, reminder and archiving (settings: UI only, SPEC.md 12). An archived account imports nothing. */
export async function updateBankAccount(ctx: Ctx, input: z.input<typeof updateBankAccountInput>): Promise<BankAccount> {
  const { id, archived, ...rest } = parseInput(updateBankAccountInput, input);
  const data = { ...rest, ...(archived === undefined ? {} : { archivedAt: archived ? new Date() : null }) };
  await mutate(ctx, { action: 'bank_account.update', entityType: 'bank_account', input: { id, ...rest, archived } }, async (tx) => {
    const [row] = Object.keys(data).length
      ? await tx.update(bankAccounts).set(data).where(and(eq(bankAccounts.administrationId, ctx.administrationId), eq(bankAccounts.id, id))).returning({ id: bankAccounts.id })
      : await tx.select({ id: bankAccounts.id }).from(bankAccounts).where(and(eq(bankAccounts.administrationId, ctx.administrationId), eq(bankAccounts.id, id)));
    if (!row) throw notFound('Bankrekening');
    return { result: null, entityId: id, summary: { ...rest, archived } };
  });
  const found = (await listBankAccounts(ctx, { includeArchived: true })).items.find((x) => x.id === id);
  if (!found) throw notFound('Bankrekening');
  return found;
}

// ===== Import =====

export const importBankFileInput = z
  .object({
    filename: z.string().trim().min(1).max(255),
    bytes: z.custom<Uint8Array>((v) => v instanceof Uint8Array, 'Geen bestand.').refine((b) => b.byteLength > 0 && b.byteLength <= MAX_BANK_FILE_BYTES, 'Het bestand is leeg of groter dan 10 MB.'),
    bankAccountId: uuid.optional(),
    idempotencyKey,
  })
  .strict();

/**
 * Imports a CAMT.053 file, a CSV of ING or bunq, or the zip a bank gives (B217). A broken file imports nothing. Transactions
 * are inserted with ON CONFLICT DO NOTHING on (account, dedupe key, sequence): the same file, an overlapping file or
 * the same period in the other format adds no duplicates. In the UI an unknown IBAN creates the bank account; via MCP
 * it is refused (adding an account is a setting). With several accounts in the file, `bankAccountId` says which one.
 */
export async function importBankFile(ctx: Ctx, input: z.input<typeof importBankFileInput>): Promise<BankImportResult> {
  const { idempotencyKey: key, ...data } = parseInput(importBankFileInput, input);
  limitUploads(ctx);
  return inUploadTurn(ctx, async () => {
    await requirePermission(ctx, 'bank_file.import');
    const statements = statementsIn(data.bytes);
    if (statements.length > 1 && !data.bankAccountId) {
      throw new ServiceError('validation', `Het bestand bevat afschriften van ${statements.length} rekeningen: ${statements.map((s) => s.accountIban).join(', ')}. Importeer per rekening en geef daarbij de rekening op (bank_account_id).`);
    }
    return storeStatement(ctx, data, statements, key);
  });
}

export interface AccountImport {
  iban: string;
  result: BankImportResult | null;
  error: string | null;
}

/** For the screens: imports every account in the file, each on its own (B218). What is wrong with one does not stop the others. */
export async function importBankAccounts(ctx: Ctx, input: { filename: string; bytes: Uint8Array }): Promise<AccountImport[]> {
  const data = parseInput(importBankFileInput.pick({ filename: true, bytes: true }), input);
  limitUploads(ctx);
  return inUploadTurn(ctx, async () => {
    await requirePermission(ctx, 'bank_file.import');
    const statements = statementsIn(data.bytes);
    const items: AccountImport[] = [];
    for (const s of statements) {
      try {
        items.push({ iban: s.accountIban, result: await storeStatement(ctx, data, [s], undefined), error: null });
      } catch (e) {
        if (!(e instanceof ServiceError)) throw e;
        items.push({ iban: s.accountIban, result: null, error: e.message });
      }
    }
    return items;
  });
}

const ZIP_LIMITS = { maxFiles: 5000, maxBytes: 50 * 1024 * 1024 };
/** Not the hidden files a Mac puts in a zip. */
const isBankFileName = (name: string) => /\.(xml|csv)$/i.test(name) && !/(^|\/)(\.|__MACOSX\/)/.test(name);

function statementsIn(bytes: Uint8Array): ParsedStatement[] {
  try {
    if (!isZip(bytes)) return parseBankFiles([{ name: 'bestand', bytes }]);
    let zipInZip = false;
    const wanted = (name: string) => {
      zipInZip ||= /\.zip$/i.test(name);
      return isBankFileName(name);
    };
    const files = readZip(bytes, { ...ZIP_LIMITS, wanted });
    if (zipInZip) throw new ZipError('In de zip zit nog een zip. Pak het bestand uit en kies de bestanden die erin zitten.');
    return parseBankFiles(files.map((f) => ({ name: f.name.split('/').at(-1)!.slice(0, 100), bytes: f.data })));
  } catch (e) {
    if (e instanceof BankFileError || e instanceof ZipError) throw new ServiceError('validation', e.message);
    throw e;
  }
}

/** Stores the statement of one account: the only one, or the one of `bankAccountId`. */
async function storeStatement(ctx: Ctx, data: Omit<z.output<typeof importBankFileInput>, 'idempotencyKey'>, statements: readonly ParsedStatement[], key: string | undefined): Promise<BankImportResult> {
  const sha256 = createHash('sha256').update(data.bytes).digest('hex');
  return mutate(ctx, { action: 'bank_file.import', entityType: 'bank_import', input: { filename: data.filename, sha256, bankAccountId: data.bankAccountId }, idempotencyKey: key }, async (tx, rctx) => {
    // The shared period guard first, as for every booking: no transaction lands in a period while it is
    // being closed (B40).
    await takePeriodGuard(tx, ctx);
    // ----- The account -----
    let account: typeof bankAccounts.$inferSelect | undefined;
    let created = false;
    let statement = statements[0]!;
    if (data.bankAccountId) {
      [account] = await tx.select().from(bankAccounts).where(and(eq(bankAccounts.administrationId, ctx.administrationId), eq(bankAccounts.id, data.bankAccountId))).for('update');
      if (!account) throw notFound('Bankrekening');
      const { iban } = account;
      const own = statements.find((s) => s.accountIban === iban);
      if (!own) throw new ServiceError('validation', `Dit bestand hoort bij rekening ${statements.map((s) => s.accountIban).join(', ')}, niet bij ${iban}.`);
      statement = own;
    } else {
      [account] = await tx.select().from(bankAccounts).where(and(eq(bankAccounts.administrationId, ctx.administrationId), eq(bankAccounts.iban, statement.accountIban))).for('update');
      if (!account && ctx.source === 'mcp') {
        // Adding a bank account (and its ledger account) is a setting: not via MCP (PLAN.md 8).
        throw new ServiceError('validation', `Er is geen bankrekening met IBAN ${statement.accountIban}. Voeg de rekening eerst toe in de app (Bank).`);
      }
      // It comes with a ledger account, which not everybody who may upload a file may add (B125).
      if (!account && !can(rctx.role, 'bank_account.create')) {
        throw new ServiceError('forbidden', `Rekening ${statement.accountIban} is nog niet bekend. ${refusal('bank_account.create')}`);
      }
      if (!account) {
        const [adm] = await tx.select({ start: administrations.bookkeepingStartDate }).from(administrations).where(eq(administrations.id, ctx.administrationId));
        account = await insertBankAccount(tx, ctx, { iban: statement.accountIban, name: `Rekening ${statement.accountIban.slice(-4)}`, importStartDate: adm?.start ?? null });
        created = true;
      }
    }
    if (account.archivedAt) throw new ServiceError('validation', 'Deze bankrekening is gearchiveerd.');

    // ----- Transactions, deduplicated -----
    const { statement: afterStart, skipped: beforeStart } = withoutTransactionsBefore(statement, account.importStartDate);
    // Transactions in a fully closed year or in imported history can never be booked any more: they are
    // skipped like those before the import start date, with a warning (B40).
    const lockedThrough = await lockedThroughDate(tx, ctx);
    const doubtful: Awaited<ReturnType<typeof withDedupeKeys>> = [];
    if (lockedThrough) {
      // A transaction in a closed or imported period that is not stored yet could never be booked: refuse
      // the whole file instead of dropping it silently (B40). Already stored ones are skipped below.
      const locked = afterStart.transactions.filter((t) => t.bookingDate <= lockedThrough && t.amountCents !== 0);
      if (locked.length > 0) {
        const wanted = await withDedupeKeys(tx, ctx, account.id, afterStart.accountIban, locked);
        for (const w of wanted) if (w.otherAccount) doubtful.push(w);
        const missing = wanted.filter((w) => !w.isStored).map((w) => w.t.bookingDate).sort();
        if (missing.length > 0) {
          const nl = (d: string) => `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`;
          const range = missing[0] === missing.at(-1) ? `van ${nl(missing[0]!)}` : `van ${nl(missing[0]!)} t/m ${nl(missing.at(-1)!)}`;
          throw new ServiceError(
            'validation',
            `${missing.length} transactie(s) ${range} vallen in een afgesloten of geïmporteerde periode (tot en met ${nl(lockedThrough)}) en staan nog niet in de administratie. ` +
              `Ze kunnen daar niet meer worden geboekt, dus er is niets geïmporteerd. Importeer een bestand dat na ${nl(lockedThrough)} begint, of heropen de periode eerst met het heropenscript (docs/deploy.md); de dagen die je uit een ander pakket hebt geïmporteerd, blijven dicht.`,
            { lockedThrough, missingDates: missing },
          );
        }
      }
    }
    const { statement: s, skipped: inLocked } = withoutTransactionsBefore(afterStart, lockedThrough ? shiftDate(lockedThrough, 1) : null);
    const skipped = beforeStart + inLocked;
    const rows = (await withDedupeKeys(tx, ctx, account.id, s.accountIban, s.transactions)).filter((r) => r.t.amountCents !== 0);
    const fresh = rows.filter((r) => !r.isStored);
    for (const r of rows) if (r.otherAccount) doubtful.push(r);
    const zero = s.transactions.length - rows.length;
    const importId = ((await tx.execute<{ id: string }>(sql`select uuidv7() as id`)).rows[0]!).id;
    let inserted = 0;
    for (let i = 0; i < fresh.length; i += 500) {
      const chunk = fresh.slice(i, i + 500);
      const res = await tx
        .insert(bankTransactions)
        .values(
          chunk.map(({ t, key: dedupeKey, seq }) => ({
            administrationId: ctx.administrationId,
            bankAccountId: account.id,
            importId,
            bookingDate: t.bookingDate,
            valueDate: t.valueDate,
            amountCents: t.amountCents,
            counterpartyName: t.counterpartyName,
            counterpartyIban: t.counterpartyIban,
            description: t.description,
            paymentReference: t.paymentReference,
            endToEndId: t.endToEndId,
            mandateId: t.mandateId,
            bankReference: t.bankReference,
            transactionCode: t.transactionCode,
            balanceAfterCents: t.balanceAfterCents,
            dedupeKey,
            dedupeSeq: seq,
            raw: t.raw,
          })),
        )
        .onConflictDoNothing({ target: [bankTransactions.administrationId, bankTransactions.bankAccountId, bankTransactions.dedupeKey, bankTransactions.dedupeSeq] })
        .returning({ id: bankTransactions.id });
      inserted += res.length;
    }

    // ----- Checks: the file itself, and how it connects to earlier imports -----
    const warnings: StatementWarning[] = statementWarnings(s);
    // Period warnings (B40) come after the balance checks, which only run on a clean file.
    const periodWarnings: { code: string; message: string }[] = [];
    if (inLocked > 0) {
      periodWarnings.push({
        code: 'locked_period',
        message: `${inLocked} transactie(s) tot en met ${lockedThrough} stonden al in de administratie en zijn overgeslagen: die periode is afgesloten of geïmporteerd.`,
      });
    }
    for (const { t, otherAccount } of doubtful) {
      periodWarnings.push({
        code: 'duplicate_other_account',
        message:
          `De transactie van ${t.bookingDate} van ${formatEuro(t.amountCents)} met tegenrekening ${t.counterpartyIban} is overgeslagen als dubbel, maar de opgeslagen transactie heeft tegenrekening ${otherAccount}. ` +
          'Is dit een andere betaling? Importeer dan een bestand waar alle transacties van die dag in staan.',
      });
    }
    // With a return closed in the app, a booking with VAT is a correction on it (B250).
    const vatClosed = await tx.execute<{ n: number; correctable: boolean }>(sql`
      select count(*)::int as n, exists (select 1 from period_locks p where p.administration_id = t.administration_id and p.vat_return_id is not null and p.released_at is null
                                          and t.booking_date between p.start_date and p.end_date) as correctable
        from bank_transactions t
       where t.administration_id = ${ctx.administrationId} and t.import_id = ${importId}::uuid
         and exists (select 1 from period_locks p where p.administration_id = t.administration_id and p.kind = 'vat' and p.released_at is null
                      and t.booking_date between p.start_date and p.end_date)
       group by 2 order by 2 desc`);
    for (const { n, correctable } of vatClosed.rows) {
      periodWarnings.push({
        code: 'vat_period_closed',
        message:
          `${n} transactie(s) vallen in een kwartaal waarvan de btw al is afgesloten: ` +
          (correctable ? 'zonder btw boek je ze gewoon, en met een btw-code wordt de boeking een correctie op die aangifte. Dat vraagt Daelder je dan per transactie te bevestigen.' : 'die kunnen alleen zonder btw worden geboekt.'),
      });
    }
    const others = await tx
      .select({ id: bankImports.id, periodStart: bankImports.periodStart, ...importedDays, openingBalanceCents: bankImports.openingBalanceCents, closingBalanceCents: bankImports.closingBalanceCents, held: bankImports.days })
      .from(bankImports)
      .where(and(eq(bankImports.administrationId, ctx.administrationId), eq(bankImports.bankAccountId, account.id)))
      .orderBy(asc(bankImports.createdAt), asc(bankImports.id));
    // A transaction on a day of which the user confirmed that there was nothing more ends that confirmation (B219).
    const disproved = disprovedConfirmation(others, account.confirmedThrough, rows.map((r) => r.t.bookingDate));
    if (disproved) {
      await tx.update(bankAccounts).set({ confirmedThrough: null }).where(and(eq(bankAccounts.administrationId, ctx.administrationId), eq(bankAccounts.id, account.id)));
      periodWarnings.push({ code: 'confirmation_ended', message: disprovedConfirmationText(disproved) });
    }
    const perDay = await tx
      .select({ date: bankTransactions.bookingDate, cents: sql<string>`sum(${bankTransactions.amountCents})::text`, count: sql<number>`count(*)::int` })
      .from(bankTransactions)
      .where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.bankAccountId, account.id), isNull(bankTransactions.duplicateOfId)))
      .groupBy(bankTransactions.bookingDate);
    const connection = importConnection(s, others, perDay.map((d) => ({ date: d.date, cents: Number(d.cents) })));
    if (connection) warnings.push(connection);

    // What each import has on the first and the last day of this file: what its file held, or for an import of which that
    // was not kept, what it stored (B282).
    const held = heldDays(rows.map((r) => r.t));
    const storedOn = await tx
      .select({ importId: bankTransactions.importId, date: bankTransactions.bookingDate, count: sql<number>`count(*)::int` })
      .from(bankTransactions)
      .where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.bankAccountId, account.id), inArray(bankTransactions.bookingDate, [s.periodStart, s.periodEnd])))
      .groupBy(bankTransactions.importId, bankTransactions.bookingDate);
    const dayOfEach = (list: readonly { date: string; count: number }[]) => list.flatMap(({ date, count }) => (date === s.periodStart || date === s.periodEnd ? Array.from({ length: count }, () => date) : []));
    const file = { ...s, held, days: dayOfEach(held) };
    const parts = others.map((o) => ({ ...o, days: dayOfEach(o.held ?? storedOn.filter((r) => r.importId === o.id)) }));
    // Everything now stored in the whole days of the file must add up to what the file says. About a day of which it
    // holds a part it says nothing (B246, B277).
    const window = warnings.every((w) => w.code === 'day_start_unclear') ? storedCheckWindow(s, partialDays(file, parts)) : null;
    if (window) {
      const [{ total }] = (await tx
        .select({ total: sql<string>`coalesce(sum(${bankTransactions.amountCents}), 0)::text` })
        .from(bankTransactions)
        .where(
          and(
            eq(bankTransactions.administrationId, ctx.administrationId),
            eq(bankTransactions.bankAccountId, account.id),
            isNull(bankTransactions.duplicateOfId),
            gte(bankTransactions.bookingDate, window.from),
            lte(bankTransactions.bookingDate, window.to),
          ),
        )) as [{ total: string }];
      const w = storedPeriodWarning({ window, storedSumCents: Number(total) });
      if (w) warnings.push(w);
    }
    // What an earlier import of this same file stored is no other payment. Nothing is when a file without balances has
    // the first rows of a day that an earlier import stored (B282).
    const again = new Set(others.filter((o) => readBefore(file, o)).map((o) => o.id));
    const withBalance = s.openingBalanceCents !== null;
    const shared = withBalance ? sharedDays(file, parts) : partDaysWithoutBalance(file, (day) => perDay.find((d) => d.date === day)?.count ?? 0);
    for (const day of shared) {
      const ofDay = rows.filter((r) => r.t.bookingDate === day);
      if (!withBalance && ofDay.every((r) => r.isStored)) {
        // The ids go up in the order of the file that stored them.
        const stored = await tx
          .select({ importId: bankTransactions.importId, amountCents: bankTransactions.amountCents, counterpartyIban: bankTransactions.counterpartyIban, counterpartyName: bankTransactions.counterpartyName, description: bankTransactions.description })
          .from(bankTransactions)
          .where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.bankAccountId, account.id), eq(bankTransactions.bookingDate, day)))
          .orderBy(asc(bankTransactions.id));
        if (others.some((o) => isStartOfDay(ofDay.map((r) => r.t), stored.filter((r) => r.importId === o.id)))) continue;
      }
      warnings.push(...partDayWarnings([day], ofDay.filter((r) => r.isStored && !(r.storedByImportId && again.has(r.storedByImportId))).map((r) => r.t), withBalance));
    }

    const document = await storeDocument(tx, ctx, {
      kind: 'bank_file',
      filename: data.filename,
      mimeType: isZip(data.bytes) ? 'application/zip' : s.format === 'camt053' ? 'application/xml' : 'text/csv',
      bytes: data.bytes,
    });
    const result: BankImportResult = {
      importId,
      bankAccountId: account.id,
      bankAccountCreated: created,
      documentId: document.id,
      format: s.format,
      periodStart: s.periodStart,
      periodEnd: s.periodEnd,
      parsedCount: statement.transactions.length,
      insertedCount: inserted,
      duplicateCount: rows.length - inserted,
      skippedCount: skipped + zero,
      warnings: [...warnings.map((w) => ({ code: w.code, message: w.message })), ...periodWarnings],
    };
    await tx.insert(bankImports).values({
      id: importId,
      administrationId: ctx.administrationId,
      bankAccountId: account.id,
      documentId: document.id,
      format: s.format,
      periodStart: s.periodStart,
      periodEnd: s.periodEnd,
      openingBalanceCents: s.openingBalanceCents,
      closingBalanceCents: s.closingBalanceCents,
      parsedCount: result.parsedCount,
      insertedCount: result.insertedCount,
      duplicateCount: result.duplicateCount,
      skippedCount: result.skippedCount,
      warnings: result.warnings,
      days: held,
      createdByUserId: ctx.userId,
      createdVia: ctx.source,
    });
    return { result, entityId: importId, summary: { format: s.format, inserted, duplicates: result.duplicateCount, skipped: result.skippedCount, warnings: warnings.length, ...(disproved ? { confirmationEnded: account.confirmedThrough } : {}) } };
  });
}

// ===== Transactions =====

export const listBankTransactionsInput = z
  .object({
    bankAccountId: uuid.optional(),
    status: z.enum(['unprocessed', 'processed', 'before_start', 'all']).default('all'),
    search: z.string().trim().max(100).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().regex(/^\d{4}-\d\d-\d\d\|[0-9a-f-]{36}$/).optional(),
  })
  .strict();

/**
 * Unprocessed transactions oldest first (the order of the processing flow); otherwise newest first. One that is
 * marked as a duplicate is among the processed ones: there is nothing left to do with it. Nor is there with one from
 * before the start (B271), which is only in its own list and among all of them.
 * `cursor` is "date|id" of the last item of the previous page.
 */
export async function listBankTransactions(ctx: Ctx, input: z.input<typeof listBankTransactionsInput> = {}): Promise<{ items: BankTransactionSummary[]; nextCursor: string | null }> {
  const q = parseInput(listBankTransactionsInput, input);
  const oldestFirst = q.status === 'unprocessed';
  return read(ctx, async (tx) => {
    const [cDate, cId] = q.cursor ? q.cursor.split('|') : [undefined, undefined];
    const after = cDate && cId
      ? oldestFirst
        ? sql`(${bankTransactions.bookingDate}, ${bankTransactions.id}) > (${cDate}::date, ${cId}::uuid)`
        : sql`(${bankTransactions.bookingDate}, ${bankTransactions.id}) < (${cDate}::date, ${cId}::uuid)`
      : undefined;
    const term = q.search ? `%${q.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const rows = await tx
      .select()
      .from(bankTransactions)
      .where(
        and(
          eq(bankTransactions.administrationId, ctx.administrationId),
          q.bankAccountId ? eq(bankTransactions.bankAccountId, q.bankAccountId) : undefined,
          q.status === 'unprocessed' ? toProcess(ctx.administrationId) : q.status === 'before_start' ? beforeStart(ctx.administrationId) : q.status === 'processed' ? or(isNotNull(bankTransactions.journalEntryId), isNotNull(bankTransactions.duplicateOfId)) : undefined,
          term ? or(ilike(bankTransactions.counterpartyName, term), ilike(bankTransactions.description, term), ilike(bankTransactions.counterpartyIban, term)) : undefined,
          after,
        ),
      )
      .orderBy(...(oldestFirst ? [asc(bankTransactions.bookingDate), asc(bankTransactions.id)] : [desc(bankTransactions.bookingDate), desc(bankTransactions.id)]))
      .limit(q.limit + 1);
    const ruleOf = await activeRules(tx, ctx.administrationId);
    const pageRows = rows.slice(0, q.limit);
    const last = pageRows.at(-1);
    const hints = await loadPossibleDuplicates(tx, ctx, pageRows.filter((t) => !t.duplicateOfId).map((t) => t.id));
    const from = await loadBookableFrom(tx, ctx.administrationId);
    const noticeOn = await loadBookedTwiceNotice(tx, ctx);
    return { items: pageRows.map((t) => summaryOf(t, ruleOf, hints, from, noticeOn)), nextCursor: rows.length > q.limit && last ? `${last.bookingDate}|${last.id}` : null };
  });
}

export async function getBankTransaction(ctx: Ctx, id: string): Promise<BankTransaction> {
  const tid = parseInput(uuid, id);
  return read(ctx, (tx) => loadView(tx, ctx, tid));
}

// ===== Booking =====

export const bankBookingInput = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('match'),
      items: z.array(z.object({ kind: z.enum(['sales_invoice', 'purchase_document']), id: uuid }).strict()).min(1).max(50),
      difference: z.enum(DIFFERENCE_HANDLINGS).default('leave_open'),
      /** Required when a difference is written off: the amount, so an accidental write-off cannot happen. Checked when given for a credit. */
      differenceCents: z.number().int().optional(),
    })
    .strict(),
  z.object({ type: z.literal('direct'), ledgerAccountId: uuid, vatCodeId: uuid.nullable().default(null) }).strict(),
  /** One transaction over more accounts (B283). An amount is positive in the direction of the transaction, and together they are its amount. */
  z
    .object({
      type: z.literal('split'),
      lines: z
        .array(z.object({ ledgerAccountId: uuid, vatCodeId: uuid.nullable().default(null), amountCents: z.number().int().refine((n) => n !== 0), description: z.string().trim().max(500).nullable().optional() }).strict())
        .min(MIN_SPLIT_LINES)
        .max(MAX_SPLIT_LINES),
    })
    .strict(),
  /** The partner is required in a vof or maatschap, and refused elsewhere. */
  z.object({ type: z.literal('private'), partnerId: uuid.optional() }).strict(),
  /** Only in a stichting or vereniging: paying back what this person paid in advance (B147). */
  z.object({ type: z.literal('repay_advance'), contactId: uuid }).strict(),
  z.object({ type: z.literal('transfer') }).strict(),
  z.object({ type: z.literal('vat_payment') }).strict(),
]);
export type BankBookingInput = z.input<typeof bankBookingInput>;

/** `vatCorrection`: the user confirmed that a booking with VAT corrects a closed return (B250). */
export const bookBankTransactionInput = z.object({ id: uuid, booking: bankBookingInput, vatCorrection: z.boolean().optional(), idempotencyKey }).strict();

const BLOCKED_ROLES = new Set(['debtors', 'creditors', 'vat_payable', 'vat_receivable']);

const takePeriodGuard = (tx: Tx, ctx: Ctx) => tx.execute(sql`select pg_advisory_xact_lock_shared(app.period_guard_key(${ctx.administrationId}::uuid))`);

async function bookInTx(tx: Tx, ctx: Ctx, id: string, booking: z.output<typeof bankBookingInput>, vatCorrection: boolean | undefined) {
  // Period guard before any row lock, as everywhere else (journal-store), so booking and closing cannot deadlock.
  await takePeriodGuard(tx, ctx);
  const t = await lockTransaction(tx, ctx, id);
  if (t.journalEntryId) throw new ServiceError('conflict', 'Deze transactie is al geboekt. Boek eerst tegen om haar anders te boeken.');
  if (t.duplicateOfId) throw new ServiceError('conflict', 'Deze transactie is als dubbel gemarkeerd en telt niet mee. Haal eerst die markering weg.');
  const from = await loadBookableFrom(tx, ctx.administrationId);
  if (from !== null && statusOf(t, from) === 'before_start') throw new ServiceError('validation', `Deze transactie is van voor ${formatDateNl(from)}. Ze zit al in je vorige pakket of in je beginbalans.`);
  const [bank] = await tx.select().from(bankAccounts).where(and(eq(bankAccounts.administrationId, ctx.administrationId), eq(bankAccounts.id, t.bankAccountId)));
  const books = await loadBooks(tx, ctx.administrationId);
  const owner = booking.type === 'private' ? await ownerAccounts(tx, ctx, booking.partnerId) : null;
  const accounts = {
    vatPayable: requireRole(books, 'vat_payable', 'Te betalen btw'),
    vatReceivable: requireRole(books, 'vat_receivable', 'Te vorderen btw'),
    vatSettlement: requireRole(books, 'vat_settlement', 'Btw-afdracht'),
    transfers: requireRole(books, 'transfers', 'Kruisposten'),
    ...(owner ? { privateDeposits: owner.deposits, privateWithdrawals: owner.withdrawals } : {}),
  };
  let spec: BankBookingSpec;
  let vatCode: string | null = null;
  let vatCodes: (string | null)[] = [];
  let writtenOff: Parameters<typeof bankBookingWarnings>[0]['writtenOff'];
  let credit: Parameters<typeof creditWarnings>[0] | null = null;
  let paidInvoices: Parameters<typeof earlyPaymentWarnings>[1] = [];
  const itemRefs = new Map<string, { kind: OpenItem['kind']; id: string; contactId: string | null }>();
  let matchedContacts = new Set<string>();
  let person: Person | null = null;

  if (booking.type === 'match') {
    const salesIds = booking.items.filter((i) => i.kind === 'sales_invoice').map((i) => i.id).sort();
    const purchaseIds = booking.items.filter((i) => i.kind === 'purchase_document').map((i) => i.id).sort();
    // Lock the documents, so two payments of the same invoice cannot both take what is open.
    if (salesIds.length) await tx.select({ id: salesInvoices.id }).from(salesInvoices).where(and(eq(salesInvoices.administrationId, ctx.administrationId), inArray(salesInvoices.id, salesIds))).orderBy(asc(salesInvoices.id)).for('update');
    if (purchaseIds.length) await tx.select({ id: purchaseDocuments.id }).from(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), inArray(purchaseDocuments.id, purchaseIds))).orderBy(asc(purchaseDocuments.id)).for('update');
    const found = await openItems(tx, ctx.administrationId, { sales: salesIds, purchases: purchaseIds });
    const byKey = new Map(found.map((i) => [`${i.kind}:${i.id}`, i]));
    const ordered = booking.items.map((i) => {
      const item = byKey.get(`${i.kind}:${i.id}`);
      if (!item) throw new ServiceError('validation', i.kind === 'sales_invoice' ? 'Deze verkoopfactuur staat niet open of bestaat niet.' : 'Dit inkoopstuk staat niet open of bestaat niet.');
      return item;
    });
    if (booking.difference === 'fx_difference') {
      const foreign = purchaseIds.length
        ? await tx.select({ id: purchaseDocuments.id }).from(purchaseDocuments).where(and(eq(purchaseDocuments.administrationId, ctx.administrationId), inArray(purchaseDocuments.id, purchaseIds), ne(purchaseDocuments.currency, 'EUR')))
        : [];
      if (foreign.length === 0) throw new ServiceError('validation', 'Een koersverschil hoort bij een inkoopstuk in vreemde valuta. Kies anders betalingsverschil.');
    }
    const control = { sales_invoice: requireRole(books, 'debtors', 'Debiteuren'), purchase_document: requireRole(books, 'creditors', 'Crediteuren') };
    let alloc: ReturnType<typeof allocatePayment>;
    try {
      alloc = allocatePayment(t.amountCents, ordered.map(toSettle), booking.difference);
    } catch (e) {
      if (e instanceof BankBookingError) throw new ServiceError('validation', e.message);
      throw e;
    }
    if (booking.difference !== 'leave_open') {
      const kept = booking.difference === 'keep_credit';
      const difference = kept ? (alloc.credit?.amountCents ?? 0) : alloc.differenceCents;
      if (booking.differenceCents === undefined && !kept) throw new ServiceError('validation', 'Geef het af te boeken verschil op (differenceCents), als controle.');
      if (booking.differenceCents !== undefined && booking.differenceCents !== difference) {
        throw new ServiceError('validation', `Het verschil tussen betaling en openstaand bedrag is ${formatEuro(difference)}, niet ${formatEuro(booking.differenceCents)}.`);
      }
    }
    for (const i of ordered) itemRefs.set(`${i.kind}:${i.id}`, { kind: i.kind, id: i.id, contactId: i.contactId });
    matchedContacts = new Set(ordered.flatMap((i) => (i.contactId ? [i.contactId] : [])));
    const differenceAccount = alloc.differenceCents === 0 ? null : booking.difference === 'fx_difference' ? requireRole(books, 'fx_differences', 'Koersverschillen') : requireRole(books, 'payment_differences', 'Betalingsverschillen');
    spec = {
      type: 'match',
      allocations: alloc.allocations.map((a) => ({ key: a.key, accountId: control[itemRefs.get(a.key)!.kind], amountCents: a.amountCents })),
      difference: differenceAccount ? { accountId: differenceAccount, amountCents: alloc.differenceCents } : undefined,
    };
    // B24/B27: a currency difference changes no VAT and needs no warning; a payment difference may.
    if (alloc.differenceCents !== 0 && booking.difference === 'payment_difference' && ordered.some((i) => vatPeriodOn(books.vatSetting, i.date) === 'quarter')) writtenOff = { differenceCents: alloc.differenceCents, purchase: ordered.every((i) => i.kind === 'purchase_document'), received: t.amountCents > 0 };
    if (t.amountCents > 0) paidInvoices = await invoicesWithVat(tx, ctx, alloc.allocations.map((a) => itemRefs.get(a.key)!).filter((i) => i.kind === 'sales_invoice').map((i) => i.id));
    // VAT on a prepayment is due on the day it is received, whatever the date of the document it stands on.
    if (alloc.credit) credit = { creditCents: alloc.credit.amountCents, purchase: itemRefs.get(alloc.credit.key)!.kind === 'purchase_document', withVat: vatPeriodOn(books.vatSetting, t.bookingDate) === 'quarter' };
  } else if (booking.type === 'direct') {
    spec = { type: 'direct', ...directOn(books, t.bookingDate, t.amountCents, booking) };
    vatCode = spec.vatCode;
  } else if (booking.type === 'split') {
    const sign = Math.sign(t.amountCents);
    const split = booking.lines.map((l) => ({ ...directOn(books, t.bookingDate, sign * l.amountCents, l), amountCents: l.amountCents, description: l.description || null }));
    spec = { type: 'split', lines: split };
    vatCodes = split.map((l) => l.vatCode);
  } else if (booking.type === 'repay_advance') {
    const accountId = await advancesAccount(tx, ctx.administrationId, await loadProfile(tx, ctx.administrationId));
    person = await loadPerson(tx, ctx, booking.contactId);
    spec = { type: 'repay_advance', accountId, openCents: await owedTo(tx, ctx.administrationId, accountId, person.id, t.bookingDate) };
    matchedContacts = new Set([person.id]);
  } else {
    if (booking.type === 'vat_payment' && books.vatPeriod === 'none') {
      throw new ServiceError('validation', 'Deze administratie doet geen btw-aangifte. Betaal je btw op een losse aangifte, boek die dan direct op de kostenrekening van de inkoop waar ze bij hoort.');
    }
    spec = { type: booking.type };
  }

  let lines: ReturnType<typeof buildBankBookingEntry>;
  try {
    lines = buildBankBookingEntry({ amountCents: t.amountCents, bankAccountId: bank!.ledgerAccountId, booking: spec, codes: books.defs, accounts });
  } catch (e) {
    if (e instanceof BankBookingError || e instanceof UnbalancedEntryError) throw new ServiceError('validation', e.message);
    if (e instanceof Error && /Reverse charge is a purchase mechanism/.test(e.message)) throw new ServiceError('validation', 'Een verleggingscode hoort bij inkoop; kies een andere btw-code.');
    throw e;
  }
  // The booking stays on the date of the transaction (B28); only its VAT moves when the return is closed (B250).
  const placement = await placeVat(tx, ctx, { vatDate: t.bookingDate, bookingDate: t.bookingDate, lines, vatCorrection });
  const label = [t.counterpartyName, t.description].filter(Boolean).join(': ') || 'banktransactie';
  const entry = await insertJournalEntry(tx, ctx.administrationId, {
    date: t.bookingDate,
    vatDate: placement.vatDate,
    description: `Bank ${label}`.slice(0, 500),
    sourceType: 'bank_transaction',
    bankTransactionId: t.id,
    createdByUserId: ctx.userId,
    createdVia: ctx.source,
    lines: lines.map((l) => {
      const ref = l.itemKey ? itemRefs.get(l.itemKey) : undefined;
      return {
        ledgerAccountId: l.accountId,
        amountCents: l.amountCents,
        description: l.description ?? null,
        vatCodeId: l.vatCode ? (books.codeIdByCode.get(l.vatCode) ?? null) : null,
        vatRubric: l.vatRubric ?? null,
        vatComponent: l.vatComponent ?? null,
        contactId: ref?.contactId ?? (spec.type === 'repay_advance' && l.accountId === spec.accountId ? person!.id : null),
        salesInvoiceId: ref?.kind === 'sales_invoice' ? ref.id : null,
        purchaseDocumentId: ref?.kind === 'purchase_document' ? ref.id : null,
      };
    }),
  });
  await recordVatCorrection(tx, ctx, { entryId: entry.id, placement, lines });
  await tx.update(bankTransactions).set({ journalEntryId: entry.id }).where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.id, t.id)));
  // Remember the IBAN for the contact, for later suggestions (contact_ibans, PLAN.md 5.4).
  const iban = normalizeIban(t.counterpartyIban);
  if (iban && matchedContacts.size === 1) {
    await tx
      .insert(contactIbans)
      .values({ administrationId: ctx.administrationId, contactId: [...matchedContacts][0]!, iban })
      // The latest confirmed booking wins: a wrong link is corrected by booking the next payment right.
      .onConflictDoUpdate({ target: [contactIbans.administrationId, contactIbans.iban], set: { contactId: [...matchedContacts][0]! } });
  }
  // Every warning is about VAT, but for what to do with a credit.
  const warnings = [...(books.vatPeriod === 'none' ? [] : bankBookingWarnings({ type: spec.type, vatCode, vatCodes, codes: books.defs, writtenOff })), ...earlyPaymentWarnings(t.bookingDate, paidInvoices, books.vatSetting), ...(credit ? creditWarnings(credit) : [])];
  return { entry, warnings, type: spec.type, partner: owner?.partner ?? null, corrects: placement.corrects };
}

/**
 * Of these invoices, in this order, the ones with VAT that are no credit note, with the date of that VAT. For a correction
 * it is a day in the quarter it corrects: that is where its VAT belongs.
 */
async function invoicesWithVat(tx: Tx, ctx: Ctx, ids: string[]): Promise<{ number: string; vatDate: string }[]> {
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ id: salesInvoices.id, number: salesInvoices.number, vatDate: journalEntries.vatDate, corrects: vatCorrections.periodStart })
    .from(salesInvoices)
    .innerJoin(journalEntries, and(eq(journalEntries.administrationId, salesInvoices.administrationId), eq(journalEntries.salesInvoiceId, salesInvoices.id), isNull(journalEntries.reversesEntryId)))
    .leftJoin(vatCorrections, and(eq(vatCorrections.administrationId, journalEntries.administrationId), eq(vatCorrections.entryId, journalEntries.id)))
    .where(and(eq(salesInvoices.administrationId, ctx.administrationId), inArray(salesInvoices.id, ids), eq(salesInvoices.kind, 'invoice'), ne(salesInvoices.vatCents, 0)));
  return ids.flatMap((id) => rows.filter((r) => r.id === id).map((r) => ({ number: r.number!, vatDate: r.corrects ?? r.vatDate })));
}

/** The account and the VAT code of a direct booking of this amount (bank direction), or of one line of a split booking (B283), after every check. */
function directOn(books: Books, date: string, amountCents: number, on: { ledgerAccountId: string; vatCodeId: string | null }): { accountId: string; vatCode: string | null } {
  const account = books.accountById.get(on.ledgerAccountId);
  if (!account) throw notFound('Grootboekrekening');
  checkDirectAccount(account, books);
  if (!on.vatCodeId) return { accountId: account.id, vatCode: null };
  const code = books.codeById.get(on.vatCodeId);
  if (!code) throw notFound('Btw-code');
  if (code.archivedAt) throw new ServiceError('validation', archivedCodeText(code.code));
  checkCodeFitsOn(books.vatSetting, date, code);
  checkDirectCode(code, directionOf(amountCents));
  checkAccountVatCode(account, code);
  return { accountId: account.id, vatCode: code.code };
}

const archivedCodeText = (code: string) => `Btw-code ${code} is gearchiveerd. Kies een andere btw-code.`;

/** A sales code belongs on a revenue account, a purchase code on an expense or asset account. */
function checkAccountVatCode(account: AccountRow, code: typeof vatCodes.$inferSelect) {
  if (code.direction === 'sales' && account.type !== 'revenue') throw new ServiceError('validation', `Btw-code ${code.code} is een verkoopcode en hoort bij een omzetrekening.`);
  if (code.direction === 'purchase' && account.type !== 'expense' && account.type !== 'asset') {
    throw new ServiceError('validation', `Btw-code ${code.code} is een inkoopcode en hoort bij een kosten- of activarekening.`);
  }
}

const directionOf = (amountCents: number) => (amountCents < 0 ? 'out' : 'in');

/** A sale that is reported per customer needs an invoice, and money back to that customer a credit invoice (B245). */
function checkDirectCode(code: Parameters<typeof toDef>[0], direction: RuleDirection) {
  const reason = directCodeRefusal(toDef(code), direction);
  if (reason) throw new ServiceError('validation', reason);
}

function checkDirectAccount(account: AccountRow, books: Books) {
  if (account.archivedAt) throw new ServiceError('validation', 'Deze grootboekrekening is gearchiveerd.');
  checkAccountFits(books.vatPeriod, account);
  if (account.systemRole && BLOCKED_ROLES.has(account.systemRole)) {
    throw new ServiceError('validation', 'Op debiteuren, crediteuren en de btw-rekeningen boek je via een factuur of bon, niet direct vanaf de bank.');
  }
  if (account.systemRole === 'advances_payable') {
    throw new ServiceError('validation', 'Deze rekening houdt per persoon bij wat iemand voorschoot. Boek een terugbetaling als "terugbetaling aan" die persoon, en een voorgeschoten bon via het inkoopstuk.');
  }
  if (books.bankLedgers.has(account.id)) throw new ServiceError('validation', 'Een overboeking tussen eigen rekeningen boek je als "tussen eigen rekeningen" (Kruisposten).');
}

/**
 * Books an unprocessed transaction. Returns the transaction with its booking and any warnings. With VAT in a quarter
 * whose return is closed it is a correction on that quarter, and refuses until `vatCorrection` is given (B250).
 */
export async function bookBankTransaction(ctx: Ctx, input: z.input<typeof bookBankTransactionInput>): Promise<BankTransaction> {
  const data = parseInput(bookBankTransactionInput, input);
  return mutate(ctx, { action: 'bank_transaction.book', entityType: 'bank_transaction', input: { id: data.id, booking: data.booking, vatCorrection: data.vatCorrection || undefined }, idempotencyKey: data.idempotencyKey }, async (tx) => {
    const { entry, warnings, type, corrects } = await bookInTx(tx, ctx, data.id, data.booking, data.vatCorrection);
    return { result: await loadView(tx, ctx, data.id, warnings), entityId: data.id, summary: { type, entryNo: entry.entryNo, ...(corrects ? { correctsQuarter: quarterRef(corrects) } : {}) } };
  });
}

/**
 * Reverses the current booking and the transaction is unprocessed again; paid invoices become open
 * again. The reversal is always dated on the original booking (B28): a bank booking follows the
 * statement, so the bank ledger account keeps matching the bank on every date and a new booking
 * lands in the same period. When its VAT is in a return that was closed in the app, the reversal is a correction on
 * it and refuses until `vatCorrection` is given (B254). In a closed fiscal year or a period closed elsewhere it is
 * refused, and the correction goes through a manual entry in an open period (B21). `date`, if given, must be that date.
 */
export async function reverseBankBooking(ctx: Ctx, input: { id: string; date?: string; vatCorrection?: boolean; idempotencyKey?: string }): Promise<BankTransaction> {
  const data = parseInput(z.object({ id: uuid, date: z.iso.date().optional(), vatCorrection: z.boolean().optional(), idempotencyKey }).strict(), input);
  return mutate(ctx, { action: 'bank_transaction.reverse', entityType: 'bank_transaction', input: { id: data.id, date: data.date, vatCorrection: data.vatCorrection || undefined }, idempotencyKey: data.idempotencyKey }, async (tx) => {
    await takePeriodGuard(tx, ctx);
    const t = await lockTransaction(tx, ctx, data.id);
    if (!t.journalEntryId) throw new ServiceError('validation', 'Deze transactie is nog niet geboekt.');
    const [original] = await tx.select().from(journalEntries).where(and(eq(journalEntries.administrationId, ctx.administrationId), eq(journalEntries.id, t.journalEntryId)));
    if (!original) throw notFound('Journaalpost');
    const date = original.date;
    if (data.date && data.date !== original.date) {
      throw new ServiceError('validation', `Een bankboeking wordt tegengeboekt op de datum van de transactie (${original.date}). Is die periode afgesloten, corrigeer dan met een memoriaalboeking.`);
    }
    const hasVat = (await vatOfEntry(tx, ctx, original.id)) === 'return';
    const placement = await placeReversal(tx, ctx, { original, hasVat, vatDate: original.vatDate, bookingDate: date, vatCorrection: data.vatCorrection, fixedDate: true });
    const lines = await tx.select().from(journalLines).where(and(eq(journalLines.administrationId, ctx.administrationId), eq(journalLines.entryId, original.id))).orderBy(asc(journalLines.lineNo));
    await tx.update(bankTransactions).set({ journalEntryId: null }).where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.id, t.id)));
    const reversal = await insertJournalEntry(tx, ctx.administrationId, {
      date,
      vatDate: placement.vatDate,
      description: `Tegenboeking van boeking ${original.entryNo}`,
      sourceType: 'bank_transaction',
      bankTransactionId: t.id,
      reversesEntryId: original.id,
      createdByUserId: ctx.userId,
      createdVia: ctx.source,
      lines: lines.map((l) => ({
        ledgerAccountId: l.ledgerAccountId,
        amountCents: -l.amountCents,
        description: l.description,
        vatCodeId: l.vatCodeId,
        vatRubric: l.vatRubric as never,
        vatComponent: l.vatComponent as never,
        contactId: l.contactId,
        salesInvoiceId: l.salesInvoiceId,
        purchaseDocumentId: l.purchaseDocumentId,
      })),
    });
    await recordVatCorrection(tx, ctx, { entryId: reversal.id, placement, lines });
    return { result: await loadView(tx, ctx, t.id), entityId: t.id, summary: { reverses: original.id, entryNo: reversal.entryNo, ...(placement.corrects ? { correctsQuarter: quarterRef(placement.corrects) } : {}) } };
  });
}

// ===== Duplicates (B231) =====

export const markDuplicateInput = z.object({ id: uuid, duplicateOfId: uuid, idempotencyKey }).strict();

/**
 * Marks an unbooked transaction as the same payment as another one that is stored: from then on it counts nowhere,
 * except when its file is imported again. Nothing is deleted. The database checks the same rules (0037_bank_duplicates.sql).
 */
export async function markBankTransactionDuplicate(ctx: Ctx, input: z.input<typeof markDuplicateInput>): Promise<BankTransaction> {
  const { id, duplicateOfId, idempotencyKey: key } = parseInput(markDuplicateInput, input);
  return mutate(ctx, { action: 'bank_transaction.mark_duplicate', entityType: 'bank_transaction', input: { id, duplicateOfId }, idempotencyKey: key }, async (tx) => {
    await takePeriodGuard(tx, ctx);
    if (id === duplicateOfId) throw new ServiceError('validation', 'Een transactie kan geen dubbele van zichzelf zijn.');
    // Always in the same order, so two marks at the same moment wait for each other.
    const locked = new Map<string, TxRow>();
    for (const i of [id, duplicateOfId].sort()) locked.set(i, await lockTransaction(tx, ctx, i));
    const [t, other] = [locked.get(id)!, locked.get(duplicateOfId)!];
    if (t.journalEntryId) throw new ServiceError('conflict', 'Deze transactie is al geboekt. Boek eerst tegen om haar als dubbel te markeren.');
    if (t.duplicateOfId) throw new ServiceError('conflict', 'Deze transactie is al als dubbel gemarkeerd.');
    if (other.bankAccountId !== t.bankAccountId || other.bookingDate !== t.bookingDate || other.amountCents !== t.amountCents) {
      throw new ServiceError('validation', 'Een dubbele transactie staat op dezelfde bankrekening, met dezelfde boekdatum en hetzelfde bedrag.');
    }
    if (other.duplicateOfId) throw new ServiceError('validation', 'De andere transactie is zelf als dubbel gemarkeerd. Kies de transactie die wel telt.');
    const [pointing] = await tx.select({ id: bankTransactions.id }).from(bankTransactions).where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.duplicateOfId, id))).limit(1);
    if (pointing) throw new ServiceError('conflict', 'Een andere transactie is als dubbele van deze gemarkeerd. Haal eerst die markering weg.');
    await tx.update(bankTransactions).set({ duplicateOfId }).where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.id, id)));
    return { result: await loadView(tx, ctx, id), entityId: id, summary: { duplicateOfId } };
  });
}

export const unmarkDuplicateInput = z.object({ id: uuid, idempotencyKey }).strict();

/** The transaction counts again and waits to be booked. Refused where it never could be: in a closed year or an imported period. */
export async function unmarkBankTransactionDuplicate(ctx: Ctx, input: z.input<typeof unmarkDuplicateInput>): Promise<BankTransaction> {
  const { id, idempotencyKey: key } = parseInput(unmarkDuplicateInput, input);
  return mutate(ctx, { action: 'bank_transaction.unmark_duplicate', entityType: 'bank_transaction', input: { id }, idempotencyKey: key }, async (tx) => {
    // The guard first, so that the period is not closed in between.
    await takePeriodGuard(tx, ctx);
    const t = await lockTransaction(tx, ctx, id);
    if (!t.duplicateOfId) throw new ServiceError('validation', 'Deze transactie is niet als dubbel gemarkeerd.');
    const lockedThrough = await lockedThroughDate(tx, ctx);
    if (lockedThrough && t.bookingDate <= lockedThrough) {
      throw new ServiceError('validation', 'Deze transactie valt in een afgesloten boekjaar of een geïmporteerde periode en kan daar niet meer worden geboekt. De markering blijft daarom staan.');
    }
    await tx.update(bankTransactions).set({ duplicateOfId: null }).where(and(eq(bankTransactions.administrationId, ctx.administrationId), eq(bankTransactions.id, id)));
    return { result: await loadView(tx, ctx, id), entityId: id, summary: { duplicateOfId: t.duplicateOfId } };
  });
}

/** Call it in a long loop: every 20 ms it lets the server do something else first. */
function breather(): () => Promise<void> {
  let last = performance.now();
  return async () => {
    if (performance.now() - last < 20) return;
    await new Promise((resolve) => setImmediate(resolve));
    last = performance.now();
  };
}

/** Above this many unprocessed transactions nobody waits for a count. */
const MAX_COUNTED = 2000;

/**
 * How many unprocessed transactions have a proposal: a booking rule, or an open invoice or purchase document that
 * fits. A rule that cannot be booked is no proposal. Per bank account; null when there are too many to look at.
 */
export async function countProposals(ctx: Ctx): Promise<Map<string, number> | null> {
  const loaded = await read(ctx, async (tx) => {
    const rows = await tx
      .select()
      .from(bankTransactions)
      .where(and(eq(bankTransactions.administrationId, ctx.administrationId), toProcess(ctx.administrationId)))
      .limit(MAX_COUNTED + 1);
    if (rows.length === 0 || rows.length > MAX_COUNTED) return { rows };
    return { rows, ruleOf: await activeRules(tx, ctx.administrationId), items: await openItems(tx, ctx.administrationId), ibans: await contactIbanMap(tx, ctx.administrationId) };
  });
  if (loaded.rows.length > MAX_COUNTED) return null;
  const counts = new Map<string, number>();
  if (!loaded.ruleOf) return counts;
  const breathe = breather();
  const match = matcher(loaded.items, loaded.ibans);
  for (const t of loaded.rows) {
    const rule = proposalFor(t, loaded.ruleOf);
    if ((rule && !rule.refusal) || match(t, 1).length > 0) counts.set(t.bankAccountId, (counts.get(t.bankAccountId) ?? 0) + 1);
    await breathe();
  }
  return counts;
}

/** Why the bulk action leaves a transaction that fits these open items to the user. */
function openItemMessage(t: TxRow, items: readonly OpenItem[]): string {
  const nl = (d: string) => `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`;
  const names = items.map((i) => `${i.kind === 'sales_invoice' ? 'verkoopfactuur' : 'inkoopstuk'} ${[i.number, i.contactName].filter(Boolean).join(' van ') || nl(i.date)}`);
  return `De transactie van ${nl(t.bookingDate)} van ${formatEuro(t.amountCents)} past bij ${names.join(' en ')} (nog open). De regel zou dit dubbel boeken. Verwerk deze transactie apart en koppel die aan het openstaande stuk.`;
}

/** Why the bulk action leaves a transaction whose VAT would correct a closed return to the user (B250). */
function correctionMessage(t: TxRow, quarter: QuarterRef): string {
  return `De transactie van ${formatDateNl(t.bookingDate)} van ${formatEuro(t.amountCents)} valt in ${quarterLabel(quarter)}, waarvan de btw al is afgesloten. Met deze regel wordt de boeking een correctie op die aangifte. Verwerk deze transactie apart, dan kun je dat bevestigen.`;
}

/** Why the bulk action leaves a transaction that may be a duplicate to the user (B231). */
function possibleDuplicateMessage(t: TxRow, other: { booked: boolean }): string {
  const nl = (d: string) => `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`;
  return `De transactie van ${nl(t.bookingDate)} van ${formatEuro(t.amountCents)} staat er mogelijk dubbel in: uit een ander bestand is er een met dezelfde datum en hetzelfde bedrag${other.booked ? ' (al geboekt)' : ''}. De regel zou dit dan dubbel boeken. Verwerk deze transactie apart: markeer haar als dubbel, of boek haar als het een andere betaling is.`;
}

/**
 * The bulk action of PLAN.md 1.7: books every unprocessed transaction (optionally only `ids`) that a
 * booking rule proposes, each as its own booking. A transaction that cannot be booked (closed period,
 * archived account) is reported and left unprocessed. So is a transaction that fits an open invoice or
 * purchase document, or that may be stored twice (B231): the rule would book its costs or revenue and the VAT a second
 * time. And one whose VAT would correct a closed return (B250). That is a choice for the user, as when processing a
 * single transaction.
 */
export async function confirmRuleProposals(
  ctx: Ctx,
  input: { bankAccountId?: string; ids?: string[]; idempotencyKey?: string } = {},
): Promise<ConfirmProposalsResult> {
  await requirePermission(ctx, 'bank_transaction.confirm_proposals');
  // One at a time per user, with few waiting: each run takes the processor for a while, also when the client has gone.
  return inUserTurn(ctx, 'confirm-proposals', 1, () => confirmProposals(ctx, input), 3);
}

async function confirmProposals(ctx: Ctx, input: { bankAccountId?: string; ids?: string[]; idempotencyKey?: string }): Promise<ConfirmProposalsResult> {
  const data = parseInput(z.object({ bankAccountId: uuid.optional(), ids: z.array(uuid).max(500).optional(), idempotencyKey }).strict(), input);
  const action = 'bank_transaction.confirm_proposals';
  const request = { bankAccountId: data.bankAccountId, ids: data.ids };
  if (data.idempotencyKey) {
    const prev = await read(ctx, (tx) =>
      tx.select().from(idempotencyKeys).where(and(eq(idempotencyKeys.administrationId, ctx.administrationId), eq(idempotencyKeys.action, action), eq(idempotencyKeys.key, data.idempotencyKey!))),
    );
    // The same key again gives the earlier answer (mutate below refuses the same key with other input).
    if (prev[0]) return mutate(ctx, { action, entityType: 'bank_transaction', input: request, idempotencyKey: data.idempotencyKey }, async () => ({ result: prev[0]!.response as ConfirmProposalsResult }));
  }
  const { ruleOf, rows, items, ibans, hints } = await read(ctx, async (tx) => {
    const ruleOf = await activeRules(tx, ctx.administrationId);
    const rows = await tx
      .select()
      .from(bankTransactions)
      .where(
        and(
          eq(bankTransactions.administrationId, ctx.administrationId),
          toProcess(ctx.administrationId),
          data.bankAccountId ? eq(bankTransactions.bankAccountId, data.bankAccountId) : undefined,
          data.ids ? inArray(bankTransactions.id, data.ids.length ? data.ids : ['00000000-0000-0000-0000-000000000000']) : undefined,
        ),
      )
      .orderBy(asc(bankTransactions.bookingDate), asc(bankTransactions.id));
    return { ruleOf, rows, items: await openItems(tx, ctx.administrationId), ibans: await contactIbanMap(tx, ctx.administrationId), hints: await loadPossibleDuplicates(tx, ctx) };
  });
  // Thousands of transactions and invoices are many comparisons: outside the database transaction, and other
  // requests get their turn in between.
  const breathe = breather();
  const byId = new Map(items.map((i) => [i.id, i]));
  const match = matcher(items, ibans);
  const candidates: { t: TxRow; proposal: NonNullable<ReturnType<typeof proposalFor>>; skip: string | null }[] = [];
  for (const t of rows) {
    const proposal = proposalFor(t, ruleOf);
    if (proposal) {
      const duplicate = hints.get(t.id)?.other;
      const [best] = duplicate ? [] : match(t, 1);
      candidates.push({ t, proposal, skip: duplicate ? possibleDuplicateMessage(t, duplicate) : best ? openItemMessage(t, best.items.map((i) => byId.get(i.id)!)) : (proposal.refusal ?? null) });
    }
    await breathe();
  }
  // Keys of the single bookings share a prefix per bulk key: a run that was cut off and is repeated
  // with the same key also reports what the first run already booked.
  const prefix = data.idempotencyKey ? `confirm:${createHash('sha256').update(data.idempotencyKey).digest('hex')}:` : null;
  const booked: ConfirmProposalsResult['booked'] = [];
  if (prefix) {
    const earlier = await read(ctx, (tx) =>
      tx
        .select({ key: idempotencyKeys.key, response: idempotencyKeys.response })
        .from(idempotencyKeys)
        .where(and(eq(idempotencyKeys.administrationId, ctx.administrationId), eq(idempotencyKeys.action, 'bank_transaction.book'), sql`starts_with(${idempotencyKeys.key}, ${prefix})`)),
    );
    for (const e of earlier) {
      const r = e.response as BankTransaction;
      if (r.journalEntryId) booked.push({ id: r.id, entryId: r.journalEntryId, warnings: r.warnings });
    }
  }
  const failed: { id: string; message: string }[] = [];
  for (const { t, proposal, skip } of candidates) {
    if (skip) {
      failed.push({ id: t.id, message: skip });
      continue;
    }
    const booking: BankBookingInput = proposal.action === 'private' ? { type: 'private', partnerId: proposal.partnerId } : { type: 'direct', ledgerAccountId: proposal.ledgerAccountId!, vatCodeId: proposal.vatCodeId };
    try {
      const key = prefix ? `${prefix}${t.id}` : undefined;
      const r = await bookBankTransaction(ctx, { id: t.id, booking, idempotencyKey: key });
      booked.push({ id: t.id, entryId: r.journalEntryId!, warnings: r.warnings });
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
      if (e.code === 'forbidden') throw e;
      const quarter = unconfirmedCorrection(e);
      failed.push({ id: t.id, message: quarter ? correctionMessage(t, quarter) : e.message });
    }
  }
  const result: ConfirmProposalsResult = { booked, failed };
  // The summary in the audit log, and the answer under the idempotency key.
  return mutate(ctx, { action, entityType: 'bank_transaction', input: request, idempotencyKey: data.idempotencyKey }, async () => ({ result, summary: { booked: booked.length, failed: failed.length } }));
}

export const confirmProposalsResultSchema = z.object({
  booked: z.array(z.object({ id: z.uuid(), entryId: z.uuid(), warnings: z.array(warningSchema) })),
  failed: z.array(z.object({ id: z.uuid(), message: z.string() })),
});
export type ConfirmProposalsResult = z.infer<typeof confirmProposalsResultSchema>;

// ===== Booking rules =====

/**
 * `given`: the VAT code in the input; without VAT returns the stored one is not looked at. `current`: the VAT code that the
 * rule already has. An archived code stays there, whatever else changes (B298). A code that is refused in a direct booking
 * only stays when the rule is switched off, so that an old rule can always be switched off (B245).
 */
async function checkRuleRefs(tx: Tx, ctx: Ctx, r: { direction: RuleDirection; ledgerAccountId: string | null; vatCodeId: string | null; partnerId?: string | null; isActive: boolean }, given: string | null | undefined, current: string | null = null) {
  if (r.partnerId) await requirePartner(tx, ctx.administrationId, true, r.partnerId);
  const books = await loadBooks(tx, ctx.administrationId);
  const account = r.ledgerAccountId ? books.accountById.get(r.ledgerAccountId) : undefined;
  if (r.ledgerAccountId) {
    if (!account) throw notFound('Grootboekrekening');
    checkDirectAccount(account, books);
  }
  if (books.vatPeriod === 'none' && !given) return;
  if (r.vatCodeId) {
    const code = books.codeById.get(r.vatCodeId);
    if (!code) throw notFound('Btw-code');
    checkCodeFits(books.vatPeriod, code);
    if (code.archivedAt && code.id !== current) throw new ServiceError('validation', archivedCodeText(code.code));
    if (code.id !== current || r.isActive) checkDirectCode(code, r.direction);
    if (account) checkAccountVatCode(account, code);
  }
}

export async function listBookingRules(ctx: Ctx): Promise<{ items: BookingRule[] }> {
  return read(ctx, async (tx) => {
    const rows = await tx.select().from(bookingRules).where(eq(bookingRules.administrationId, ctx.administrationId));
    const vatPeriod = await loadVatPeriod(tx, ctx.administrationId);
    return { items: sortRules(rows.map((r) => ruleView(r, vatPeriod))).map((r) => bookingRuleSchema.parse(r)) };
  });
}

const ruleFields = {
  name: z.string().trim().min(1).max(100),
  priority: z.number().int().min(0).max(10000),
  matchField: z.enum(['counterparty_name', 'counterparty_iban', 'description']),
  matchOperator: z.enum(['contains', 'equals']),
  matchValue: z.string().trim().min(1).max(200),
  direction: z.enum(['in', 'out', 'any']),
  action: z.enum(['book', 'private']),
  ledgerAccountId: uuid.nullable(),
  vatCodeId: uuid.nullable(),
  partnerId: uuid.nullable(),
  isActive: z.boolean(),
};

export const createBookingRuleInput = z
  .object({
    ...ruleFields,
    priority: ruleFields.priority.default(100),
    matchOperator: ruleFields.matchOperator.default('contains'),
    direction: ruleFields.direction.default('any'),
    action: ruleFields.action.default('book'),
    ledgerAccountId: ruleFields.ledgerAccountId.default(null),
    vatCodeId: ruleFields.vatCodeId.default(null),
    /** Required for a private rule in a vof or maatschap, refused elsewhere. No default: it would change stored idempotency keys. */
    partnerId: ruleFields.partnerId.optional(),
    isActive: ruleFields.isActive.default(true),
    idempotencyKey,
  })
  .strict();

function assertValidRule(r: Parameters<typeof validateBookingRule>[0], profile: LegalFormProfile) {
  const errors = validateBookingRule(r, profile.words, profile.hasPartners, hasPrivateBooking(profile));
  if (errors.length) throw new ServiceError('validation', errors.join(' '));
}

export async function createBookingRule(ctx: Ctx, input: z.input<typeof createBookingRuleInput>): Promise<BookingRule> {
  const { idempotencyKey: key, ...data } = parseInput(createBookingRuleInput, input);
  return mutate(ctx, { action: 'booking_rule.create', entityType: 'booking_rule', input: data, idempotencyKey: key }, async (tx) => {
    assertValidRule(data, await loadProfile(tx, ctx.administrationId));
    await checkRuleRefs(tx, ctx, data, data.vatCodeId);
    const [row] = await tx.insert(bookingRules).values({ ...data, administrationId: ctx.administrationId }).returning();
    return { result: bookingRuleSchema.parse(ruleView(row!, await loadVatPeriod(tx, ctx.administrationId))), entityId: row!.id, summary: { name: data.name } };
  });
}

export const updateBookingRuleInput = z
  .object({
    id: uuid,
    name: ruleFields.name.optional(),
    priority: ruleFields.priority.optional(),
    matchField: ruleFields.matchField.optional(),
    matchOperator: ruleFields.matchOperator.optional(),
    matchValue: ruleFields.matchValue.optional(),
    direction: ruleFields.direction.optional(),
    action: ruleFields.action.optional(),
    ledgerAccountId: ruleFields.ledgerAccountId.optional(),
    vatCodeId: ruleFields.vatCodeId.optional(),
    partnerId: ruleFields.partnerId.optional(),
    isActive: ruleFields.isActive.optional(),
    idempotencyKey,
  })
  .strict();

export async function updateBookingRule(ctx: Ctx, input: z.input<typeof updateBookingRuleInput>): Promise<BookingRule> {
  const { id, idempotencyKey: key, ...changes } = parseInput(updateBookingRuleInput, input);
  return mutate(ctx, { action: 'booking_rule.update', entityType: 'booking_rule', input: { id, ...changes }, idempotencyKey: key }, async (tx) => {
    const [current] = await tx.select().from(bookingRules).where(and(eq(bookingRules.administrationId, ctx.administrationId), eq(bookingRules.id, id))).for('update');
    if (!current) throw notFound('Boekingsregel');
    const next = { ...ruleDef(current), ...changes };
    if (changes.action === 'private' && changes.ledgerAccountId === undefined) Object.assign(next, { ledgerAccountId: null, vatCodeId: null });
    if (changes.action === 'book' && changes.partnerId === undefined) next.partnerId = null;
    assertValidRule(next, await loadProfile(tx, ctx.administrationId));
    await checkRuleRefs(tx, ctx, next, changes.vatCodeId, current.vatCodeId);
    const vatPeriod = await loadVatPeriod(tx, ctx.administrationId);
    if (vatPeriod === 'none' && next.ledgerAccountId !== null) next.vatCodeId = current.vatCodeId;
    const [row] = await tx
      .update(bookingRules)
      .set({ name: next.name, priority: next.priority, matchField: next.matchField, matchOperator: next.matchOperator, matchValue: next.matchValue, direction: next.direction, action: next.action, ledgerAccountId: next.ledgerAccountId, vatCodeId: next.vatCodeId, partnerId: next.partnerId ?? null, isActive: next.isActive, updatedAt: new Date() })
      .where(and(eq(bookingRules.administrationId, ctx.administrationId), eq(bookingRules.id, id)))
      .returning();
    return { result: bookingRuleSchema.parse(ruleView(row!, vatPeriod)), entityId: id, summary: changes };
  });
}

/** Deleting a rule: UI only (SPEC.md 12: nothing that deletes via MCP). Bookings made with it stay. */
export async function deleteBookingRule(ctx: Ctx, input: { id: string }): Promise<{ id: string }> {
  const { id } = parseInput(z.object({ id: uuid }).strict(), input);
  return mutate(ctx, { action: 'booking_rule.delete', entityType: 'booking_rule', input: { id } }, async (tx) => {
    const [row] = await tx.delete(bookingRules).where(and(eq(bookingRules.administrationId, ctx.administrationId), eq(bookingRules.id, id))).returning({ id: bookingRules.id });
    if (!row) throw notFound('Boekingsregel');
    return { result: { id }, entityId: id };
  });
}

/** The last day of the last fully closed year or imported period (null: none). */
export async function lockedThroughDate(tx: Tx, ctx: Ctx): Promise<string | null> {
  const r = await tx.execute<{ d: string | null }>(sql`
    select greatest((select max(end_date) from period_locks where administration_id = ${ctx.administrationId} and kind = 'full' and released_at is null),
                    (select max(period_end) from ledger_imports where administration_id = ${ctx.administrationId}))::text as d`);
  return r.rows[0]?.d ?? null;
}
