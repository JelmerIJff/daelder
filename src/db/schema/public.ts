import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check, index,
  date,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { HeldDay } from '../../core/bank-statement';
import type { ExtraLanguage, InvoiceLanguage } from '../../core/invoice-language';
import type { MailFailure, MailKind, MailStatus } from '../../core/invoice-mail';
import type { LegalForm } from '../../core/legal-forms';
import type { PartnerRole } from '../../core/partners';
import type { VatPeriod } from '../../core/vat-period';
import { users } from './auth';

// Conventions (PLAN.md 5): uuidv7 ids, administration_id on every table, money as bigint cents,
// UNIQUE (administration_id, id) and composite foreign keys so references stay inside a tenant.
// RLS, grants and triggers live in hand-written SQL migrations.

const id = () => uuid('id').primaryKey().default(sql`uuidv7()`);
const administrationId = () =>
  uuid('administration_id')
    .notNull()
    .references(() => administrations.id);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const money = (name: string) => bigint(name, { mode: 'number' });

export const administrations = pgTable(
  'administrations',
  {
    id: id(),
    name: text('name').notNull(),
    legalName: text('legal_name'),
    addressLine1: text('address_line1'),
    addressLine2: text('address_line2'),
    postalCode: text('postal_code'),
    city: text('city'),
    countryCode: text('country_code').notNull().default('NL'),
    kvkNumber: text('kvk_number'),
    vatId: text('vat_id'),
    iban: text('iban'),
    /** Printed with the IBAN on invoices to another country (B194). */
    bic: text('bic'),
    bankName: text('bank_name'),
    email: text('email'),
    phone: text('phone'),
    logoDocumentId: uuid('logo_document_id'),
    invoiceNumberFormat: text('invoice_number_format').notNull().default('{jjjj}-{nnnn}'),
    defaultPaymentTermDays: integer('default_payment_term_days').notNull().default(14),
    invoiceFooter: text('invoice_footer'),
    /** Next to Dutch, which is always on (B215). */
    invoiceLanguages: text('invoice_languages').array().$type<ExtraLanguage[]>().notNull().default(sql`'{}'`),
    /** Per other language; without one it prints invoiceFooter. Kept when the language is turned off. */
    invoiceFooters: jsonb('invoice_footers').$type<Partial<Record<ExtraLanguage, string>>>().notNull().default({}),
    /** Numbers of customers and products (B197); without a first number they get none. */
    customerNumberPrefix: text('customer_number_prefix').notNull().default('K'),
    customerNumberStart: text('customer_number_start'),
    productNumberPrefix: text('product_number_prefix').notNull().default('P'),
    productNumberStart: text('product_number_start'),
    customerNumberOnInvoice: boolean('customer_number_on_invoice').notNull().default(false),
    /** Print a SEPA QR code on final invoices (B193). */
    paymentQr: boolean('payment_qr').notNull().default(false),
    /** The fixed link to pay online, with fields that are filled in per invoice (B223). */
    paymentLink: text('payment_link'),
    vatPeriod: text('vat_period').$type<VatPeriod>().notNull().default('quarter'),
    /** The first day without a VAT return any more (B270): the first day of a quarter. Null while returns are filed. */
    vatExemptFrom: date('vat_exempt_from'),
    /** An invoice without VAT for a return says that the exemption of the small businesses scheme applies (B274). */
    korNoteOnInvoice: boolean('kor_note_on_invoice').notNull().default(false),
    korEnabled: boolean('kor_enabled').notNull().default(false),
    bookkeepingStartDate: date('bookkeeping_start_date'),
    legalForm: text('legal_form').$type<LegalForm>().notNull().default('sole_proprietorship'),
    /** When the owner finished the first setup; null shows the onboarding. */
    onboardedAt: timestamp('onboarded_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    check('administrations_number_start_check', sql`(${t.customerNumberStart} is null or ${t.customerNumberStart} ~ '^[0-9]{1,9}$') and (${t.productNumberStart} is null or ${t.productNumberStart} ~ '^[0-9]{1,9}$')`),
    check('administrations_vat_period_check', sql`${t.vatPeriod} in ('quarter', 'none')`),
    check('administrations_vat_exempt_from_check', sql`${t.vatExemptFrom} is null or (${t.vatPeriod} = 'quarter' and extract(day from ${t.vatExemptFrom}) = 1 and extract(month from ${t.vatExemptFrom}) in (1, 4, 7, 10))`),
    // B22: KOR is not supported in v1.
    check('administrations_kor_check', sql`${t.korEnabled} = false`),
    // Another legal form needs its own ledger schema and year closing first (B70). The same list as SUPPORTED_LEGAL_FORMS.
    check('administrations_legal_form_check', sql`${t.legalForm} in ('sole_proprietorship', 'partnership', 'private_limited', 'foundation_or_association')`),
    check('administrations_payment_term_check', sql`${t.defaultPaymentTermDays} between 0 and 365`),
    check('administrations_invoice_languages_check', sql`array_to_string(${t.invoiceLanguages}, ',', '?') ~ '^([a-z]{2}(,[a-z]{2})*)?$' and not ('nl' = any(${t.invoiceLanguages}))`),
    check('administrations_invoice_footers_check', sql`jsonb_typeof(${t.invoiceFooters}) = 'object'`),
    check('administrations_payment_link_check', sql`${t.paymentLink} ~* '^https://' and length(${t.paymentLink}) <= 1000`),
    check('administrations_country_check', sql`${t.countryCode} ~ '^[A-Z]{2}$'`),
  ],
);

export const memberships = pgTable(
  'memberships',
  {
    administrationId: administrationId(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.administrationId, t.userId] }),
    check('memberships_role_check', sql`${t.role} in ('owner', 'bookkeeper', 'preparer', 'viewer')`),
  ],
);

/** Administrations nothing can be changed in (0023_read_only.sql). Only the owner role writes this: scripts/read-only.ts. */
export const readOnlyAdministrations = pgTable('read_only_administrations', {
  administrationId: uuid('administration_id')
    .primaryKey()
    .references(() => administrations.id),
  since: timestamp('since', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * What was mailed to a customer about a final invoice or credit note (0032_invoice_emails.sql). Stored as `sending`
 * before it goes out, gets its result once and never changes after that.
 */
export const invoiceEmails = pgTable(
  'invoice_emails',
  {
    id: id(),
    administrationId: administrationId(),
    salesInvoiceId: uuid('sales_invoice_id').notNull(),
    /** 1, 2, 3 for one invoice. A mail goes out for the number its screen showed, so two tabs never send two. */
    sequenceNo: integer('sequence_no').notNull(),
    kind: text('kind').$type<MailKind>().notNull(),
    recipient: text('recipient').notNull(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    /** The stored PDF that went along. */
    documentId: uuid('document_id').notNull(),
    status: text('status').$type<MailStatus>().notNull().default('sending'),
    failure: text('failure').$type<MailFailure>(),
    createdByUserId: text('created_by_user_id').notNull(),
    createdAt: createdAt(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    unique('invoice_emails_administration_id_id_key').on(t.administrationId, t.id),
    unique('invoice_emails_sequence_key').on(t.administrationId, t.salesInvoiceId, t.sequenceNo),
    uniqueIndex('invoice_emails_one_sending_key').on(t.administrationId, t.salesInvoiceId).where(sql`${t.status} = 'sending'`),
    index('invoice_emails_created_at_idx').on(t.administrationId, t.createdAt),
    foreignKey({ name: 'invoice_emails_sales_invoice_fk', columns: [t.administrationId, t.salesInvoiceId], foreignColumns: [salesInvoices.administrationId, salesInvoices.id] }),
    foreignKey({ name: 'invoice_emails_document_fk', columns: [t.administrationId, t.documentId], foreignColumns: [documents.administrationId, documents.id] }),
    check('invoice_emails_sequence_check', sql`${t.sequenceNo} >= 1`),
    check('invoice_emails_kind_check', sql`${t.kind} in ('invoice', 'credit_note')`),
    check('invoice_emails_recipient_check', sql`length(${t.recipient}) between 3 and 320 and ${t.recipient} !~ '[[:space:][:cntrl:],;<>"]'`),
    check('invoice_emails_subject_check', sql`length(btrim(${t.subject})) between 1 and 200 and ${t.subject} !~ '[[:cntrl:]]'`),
    check('invoice_emails_body_check', sql`length(btrim(${t.body})) between 1 and 5000`),
    check('invoice_emails_status_check', sql`${t.status} in ('sending', 'sent', 'failed', 'unknown')`),
    check('invoice_emails_failure_check', sql`${t.failure} in ('connection', 'tls', 'login', 'sender', 'recipient', 'refused', 'interrupted')`),
    check('invoice_emails_result_check', sql`(${t.status} = 'sending') = (${t.finishedAt} is null) and (${t.status} in ('failed', 'unknown')) = (${t.failure} is not null)`),
  ],
);

/** An own text for a mail; without a row the standard text of src/core/invoice-mail.ts applies. */
export const invoiceEmailTexts = pgTable(
  'invoice_email_texts',
  {
    administrationId: administrationId(),
    kind: text('kind').$type<MailKind>().notNull(),
    language: text('language').$type<InvoiceLanguage>().notNull(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.administrationId, t.kind, t.language] }),
    check('invoice_email_texts_kind_check', sql`${t.kind} in ('invoice', 'credit_note')`),
    check('invoice_email_texts_language_check', sql`${t.language} ~ '^[a-z]{2}$'`),
    check('invoice_email_texts_subject_check', sql`length(btrim(${t.subject})) between 1 and 200 and ${t.subject} !~ '[[:cntrl:]]'`),
    check('invoice_email_texts_body_check', sql`length(btrim(${t.body})) between 1 and 5000`),
  ],
);

/** What is left of a deleted administration (0024_delete_administration.sql). Only the owner role writes this: scripts/delete-administration.ts. */
export const deletedAdministrations = pgTable('deleted_administrations', {
  administrationId: uuid('administration_id').primaryKey(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull().defaultNow(),
  /** The transaction that deleted it; the triggers let only that one through. */
  deletedXact: bigint('deleted_xact', { mode: 'bigint' }).notNull().default(sql`(pg_current_xact_id()::text)::bigint`),
  /** Null while its files may still be in the document storage. */
  filesDeletedAt: timestamp('files_deleted_at', { withTimezone: true }),
});

/** What the management link carried out (0025_management.sql), written by its functions only. Stays when the administration is deleted. */
export const managementCommands = pgTable(
  'management_commands',
  {
    key: text('key').primaryKey(),
    administrationId: uuid('administration_id').notNull(),
    command: text('command').notNull(),
    createdAt: createdAt(),
    /** What the command answered: read-only since, or deleted at. */
    resultAt: timestamp('result_at', { withTimezone: true }),
  },
  (t) => [
    index('management_commands_administration_idx').on(t.administrationId, t.command),
    check('management_commands_key_check', sql`${t.key} ~ '^[A-Za-z0-9_-]{16,100}$'`),
    check('management_commands_command_check', sql`${t.command} in ('create', 'read_only_on', 'read_only_off', 'delete')`),
  ],
);

/** Written by the functions of 0018_access.sql and 0025_management.sql only; the token itself is never stored. */
export const invitations = pgTable(
  'invitations',
  {
    id: id(),
    administrationId: administrationId(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    role: text('role').notNull(),
    tokenHash: text('token_hash').notNull(),
    /** Null for a start link: that comes from the management link, not from somebody in the app. */
    createdByUserId: text('created_by_user_id'),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedByUserId: text('accepted_by_user_id'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** The app sent the link itself, so whoever uses it can read the mail of this address. */
    mailed: boolean('mailed').notNull().default(false),
  },
  (t) => [
    unique('invitations_administration_id_id_key').on(t.administrationId, t.id),
    unique('invitations_token_hash_key').on(t.tokenHash),
    check('invitations_role_check', sql`${t.role} in ('owner', 'bookkeeper', 'preparer', 'viewer')`),
    check('invitations_start_link_check', sql`(${t.role} = 'owner') = (${t.createdByUserId} is null)`),
    check('invitations_token_hash_check', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
    check('invitations_name_check', sql`length(btrim(${t.name})) between 1 and 200 and ${t.name} !~ '[[:cntrl:]]'`),
    check('invitations_email_check', sql`length(${t.email}) between 3 and 320 and ${t.email} = lower(btrim(${t.email}))`),
    check('invitations_accepted_check', sql`(${t.acceptedAt} is null) = (${t.acceptedByUserId} is null) and (${t.acceptedAt} is null or ${t.revokedAt} is null)`),
  ],
);

export const vatCodes = pgTable(
  'vat_codes',
  {
    id: id(),
    administrationId: administrationId(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    direction: text('direction').notNull(),
    rateBps: integer('rate_bps').notNull(),
    mechanism: text('mechanism').notNull(),
    baseRubric: text('base_rubric'),
    vatRubric: text('vat_rubric'),
    deductionRubric: text('deduction_rubric'),
    periodBasis: text('period_basis').notNull().default('invoice_date'),
    requiresCustomerVatId: boolean('requires_customer_vat_id').notNull().default(false),
    invoiceNote: text('invoice_note'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('vat_codes_administration_id_id_key').on(t.administrationId, t.id),
    unique('vat_codes_administration_id_code_key').on(t.administrationId, t.code),
    check('vat_codes_direction_check', sql`${t.direction} in ('sales', 'purchase')`),
    check('vat_codes_mechanism_check', sql`${t.mechanism} in ('charged', 'reverse_charge', 'none')`),
    check('vat_codes_rate_check', sql`${t.rateBps} between 0 and 10000`),
    check(
      'vat_codes_rubric_check',
      sql`coalesce(${t.baseRubric}, '1a') in ('1a','1b','1c','1d','1e','2a','3a','3b','3c','4a','4b')
        and coalesce(${t.vatRubric}, '1a') in ('1a','1b','1c','1d','2a','4a','4b')
        and coalesce(${t.deductionRubric}, '5b') = '5b'`,
    ),
    check('vat_codes_period_basis_check', sql`${t.periodBasis} in ('invoice_date', 'delivery_date')`),
    // Same rules as validateVatCodeDef in src/core/vat-validation.ts, except what reverse charge needs on the invoice (B235).
    check(
      'vat_codes_mapping_check',
      // coalesce: a NULL comparison must not let a row pass the check.
      sql`coalesce((${t.direction} = 'sales' and ${t.deductionRubric} is null and ${t.mechanism} <> 'reverse_charge'
          and (${t.baseRubric} is null or ${t.baseRubric} in ('1a','1b','1c','1d','1e','3a','3b','3c'))
          and ((${t.mechanism} = 'charged' and ${t.rateBps} > 0 and ${t.vatRubric} in ('1a','1b','1c','1d') and ${t.baseRubric} = ${t.vatRubric})
               or (${t.mechanism} = 'none' and ${t.vatRubric} is null)))
        or (${t.direction} = 'purchase' and (
             (${t.mechanism} = 'charged' and ${t.rateBps} > 0 and ${t.baseRubric} is null and ${t.vatRubric} is null and ${t.deductionRubric} = '5b')
          or (${t.mechanism} = 'reverse_charge' and ${t.baseRubric} in ('2a','4a','4b') and ${t.vatRubric} = ${t.baseRubric} and ${t.deductionRubric} = '5b')
          or (${t.mechanism} = 'none' and ${t.baseRubric} is null and ${t.vatRubric} is null and ${t.deductionRubric} is null))), false)`,
    ),
  ],
);

/** The partners of a vof or maatschap (0019): at commit two to nine, together 100%, each with four ledger accounts. */
export const partners = pgTable(
  'partners',
  {
    id: id(),
    administrationId: administrationId(),
    name: text('name').notNull(),
    /** 1 to 9, fixed: the key after P when processing bank transactions, and part of the account codes. */
    position: integer('position').notNull(),
    /** Parts per million: 1,000,000 is 100%. */
    profitSharePpm: integer('profit_share_ppm').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('partners_administration_id_id_key').on(t.administrationId, t.id),
    unique('partners_administration_id_position_key').on(t.administrationId, t.position),
    uniqueIndex('partners_name_key').on(t.administrationId, sql`lower(btrim(${t.name}))`),
    check('partners_name_check', sql`length(btrim(${t.name})) between 1 and 100 and ${t.name} !~ '[[:cntrl:]]'`),
    check('partners_position_check', sql`${t.position} between 1 and 9`),
    check('partners_profit_share_check', sql`${t.profitSharePpm} between 0 and 1000000`),
  ],
);

export const ledgerAccounts = pgTable(
  'ledger_accounts',
  {
    id: id(),
    administrationId: administrationId(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    systemRole: text('system_role'),
    /** Whether closing a fiscal year brings the account to 0. Fixed once it has journal lines (0015). */
    closesAtYearEnd: boolean('closes_at_year_end').notNull(),
    /** The partner the account belongs to, and what it is for them. Fixed (0019). */
    partnerId: uuid('partner_id'),
    partnerRole: text('partner_role').$type<PartnerRole>(),
    defaultVatCodeId: uuid('default_vat_code_id'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('ledger_accounts_administration_id_id_key').on(t.administrationId, t.id),
    unique('ledger_accounts_administration_id_code_key').on(t.administrationId, t.code),
    unique('ledger_accounts_administration_id_system_role_key').on(t.administrationId, t.systemRole),
    foreignKey({
      name: 'ledger_accounts_default_vat_code_fk',
      columns: [t.administrationId, t.defaultVatCodeId],
      foreignColumns: [vatCodes.administrationId, vatCodes.id],
    }),
    unique('ledger_accounts_partner_role_key').on(t.administrationId, t.partnerId, t.partnerRole),
    foreignKey({ name: 'ledger_accounts_partner_fk', columns: [t.administrationId, t.partnerId], foreignColumns: [partners.administrationId, partners.id] }),
    check(
      'ledger_accounts_partner_check',
      sql`case when ${t.partnerId} is null then ${t.partnerRole} is null
            else ${t.partnerRole} is not null and ${t.partnerRole} in ('capital', 'deposits', 'withdrawals', 'income_tax')
              and ${t.type} = 'equity' and ${t.systemRole} is null and ${t.archivedAt} is null and ${t.closesAtYearEnd} = (${t.partnerRole} <> 'capital') end`,
    ),
    check('ledger_accounts_type_check', sql`${t.type} in ('asset', 'liability', 'equity', 'revenue', 'expense')`),
    check(
      'ledger_accounts_system_role_check',
      sql`${t.systemRole} is null or ${t.systemRole} in ('debtors','creditors','vat_receivable','vat_payable','vat_settlement','equity','private_deposits','private_withdrawals','transfers','suspense','payment_differences','fx_differences','vat_rounding','other_reserves','shareholder_current_account','group_current_account','corporate_tax_payable','dividend_payable','dividend_tax_payable','corporate_income_tax','advances_payable')`,
    ),
    check(
      'ledger_accounts_closes_at_year_end_check',
      sql`case when ${t.type} in ('revenue', 'expense') then ${t.closesAtYearEnd}
            when ${t.type} = 'equity' then ${t.systemRole} is distinct from 'equity' or not ${t.closesAtYearEnd}
            else not ${t.closesAtYearEnd} end`,
    ),
    check('ledger_accounts_equity_role_check', sql`${t.type} = 'equity' or ${t.systemRole} is null or ${t.systemRole} not in ('equity', 'private_deposits', 'private_withdrawals')`),
    check(
      'ledger_accounts_private_limited_role_check',
      sql`case when ${t.systemRole} = 'other_reserves' then ${t.type} = 'equity' and not ${t.closesAtYearEnd}
            when ${t.systemRole} in ('shareholder_current_account','group_current_account','corporate_tax_payable','dividend_payable','dividend_tax_payable') then ${t.type} = 'liability'
            when ${t.systemRole} = 'corporate_income_tax' then ${t.type} = 'expense'
            else true end`,
    ),
    check('ledger_accounts_advances_role_check', sql`${t.systemRole} is distinct from 'advances_payable' or ${t.type} = 'liability'`),
    check('ledger_accounts_code_check', sql`${t.code} ~ '^[0-9A-Za-z.-]{1,10}$'`),
    check('ledger_accounts_system_role_not_archived', sql`${t.systemRole} is null or ${t.archivedAt} is null`),
  ],
);

export const numberSequences = pgTable(
  'number_sequences',
  {
    administrationId: administrationId(),
    kind: text('kind').notNull(),
    seriesKey: text('series_key').notNull(),
    nextValue: bigint('next_value', { mode: 'number' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.administrationId, t.kind, t.seriesKey] }),
    check('number_sequences_kind_check', sql`${t.kind} in ('sales_invoice', 'journal_entry', 'customer', 'product')`),
    check('number_sequences_next_value_check', sql`${t.nextValue} >= 1`),
  ],
);

export const journalEntries = pgTable(
  'journal_entries',
  {
    id: id(),
    administrationId: administrationId(),
    entryNo: bigint('entry_no', { mode: 'number' }).notNull(),
    date: date('date').notNull(),
    vatDate: date('vat_date').notNull(),
    description: text('description').notNull(),
    sourceType: text('source_type').notNull(),
    reversesEntryId: uuid('reverses_entry_id'),
    salesInvoiceId: uuid('sales_invoice_id'),
    purchaseDocumentId: uuid('purchase_document_id'),
    bankTransactionId: uuid('bank_transaction_id'),
    manualEntryId: uuid('manual_entry_id'),
    vatReturnId: uuid('vat_return_id'),
    fiscalYearClosingId: uuid('fiscal_year_closing_id'),
    ledgerImportId: uuid('ledger_import_id'),
    // What the auditfile says about an imported entry: jrnID and desc of its journal, and nr of the transaction (B288).
    previousJournalId: text('previous_journal_id'),
    previousJournalDescription: text('previous_journal_description'),
    previousTransactionNr: text('previous_transaction_nr'),
    createdByUserId: text('created_by_user_id'),
    createdVia: text('created_via').notNull(),
    // Transaction that created the entry: lines can only be added in that same transaction.
    createdXact: bigint('created_xact', { mode: 'number' })
      .notNull()
      .default(sql`(pg_current_xact_id()::text)::bigint`),
    createdAt: createdAt(),
  },
  (t) => [
    unique('journal_entries_administration_id_id_key').on(t.administrationId, t.id),
    unique('journal_entries_administration_id_entry_no_key').on(t.administrationId, t.entryNo),
    unique('journal_entries_reverses_entry_id_key').on(t.administrationId, t.reversesEntryId),
    foreignKey({
      name: 'journal_entries_reverses_fk',
      columns: [t.administrationId, t.reversesEntryId],
      foreignColumns: [t.administrationId, t.id],
    }),
    check(
      'journal_entries_source_type_check',
      sql`${t.sourceType} in ('sales_invoice','purchase_document','bank_transaction','private_payment','manual','vat_return','year_close','opening_balance','ledger_import')`,
    ),
    check('journal_entries_created_via_check', sql`${t.createdVia} in ('ui', 'mcp', 'system')`),
    check('journal_entries_description_check', sql`length(${t.description}) between 1 and 500`),
    check(
      'journal_entries_previous_package_check',
      sql`(${t.previousJournalId} is null and ${t.previousJournalDescription} is null and ${t.previousTransactionNr} is null)
        or (${t.ledgerImportId} is not null and ${t.previousJournalId} is not null and ${t.previousTransactionNr} is not null)`,
    ),
  ],
);

export const journalLines = pgTable(
  'journal_lines',
  {
    id: id(),
    administrationId: administrationId(),
    entryId: uuid('entry_id').notNull(),
    lineNo: integer('line_no').notNull(),
    ledgerAccountId: uuid('ledger_account_id').notNull(),
    amountCents: money('amount_cents').notNull(),
    description: text('description'),
    vatCodeId: uuid('vat_code_id'),
    vatRubric: text('vat_rubric'),
    vatComponent: text('vat_component'),
    contactId: uuid('contact_id'),
    salesInvoiceId: uuid('sales_invoice_id'),
    purchaseDocumentId: uuid('purchase_document_id'),
    // On a line of a manual entry whose VAT code needs it: the VAT id of the contact when the entry was posted (0049).
    customerVatId: text('customer_vat_id'),
    // docRef of the line in the auditfile an imported entry comes from (B288).
    previousDocRef: text('previous_doc_ref'),
  },
  (t) => [
    unique('journal_lines_administration_id_id_key').on(t.administrationId, t.id),
    unique('journal_lines_entry_id_line_no_key').on(t.entryId, t.lineNo),
    foreignKey({
      name: 'journal_lines_entry_fk',
      columns: [t.administrationId, t.entryId],
      foreignColumns: [journalEntries.administrationId, journalEntries.id],
    }),
    foreignKey({
      name: 'journal_lines_ledger_account_fk',
      columns: [t.administrationId, t.ledgerAccountId],
      foreignColumns: [ledgerAccounts.administrationId, ledgerAccounts.id],
    }),
    foreignKey({
      name: 'journal_lines_vat_code_fk',
      columns: [t.administrationId, t.vatCodeId],
      foreignColumns: [vatCodes.administrationId, vatCodes.id],
    }),
    check('journal_lines_amount_check', sql`${t.amountCents} <> 0`),
    check('journal_lines_rubric_values_check', sql`${t.vatRubric} is null or ${t.vatRubric} in ('1a','1b','1c','1d','1e','2a','3a','3b','3c','4a','4b','5b')`),
    check('journal_lines_component_values_check', sql`${t.vatComponent} is null or ${t.vatComponent} in ('base', 'vat')`),
    check(
      'journal_lines_component_rubric_check',
      sql`coalesce(${t.vatComponent} is null
        or (${t.vatComponent} = 'base' and ${t.vatRubric} <> '5b')
        or (${t.vatComponent} = 'vat' and ${t.vatRubric} in ('1a','1b','1c','1d','2a','4a','4b','5b')), false)`,
    ),
    check(
      'journal_lines_rubric_requires_component_and_code',
      sql`(${t.vatRubric} is null and ${t.vatComponent} is null) or (${t.vatRubric} is not null and ${t.vatComponent} is not null and ${t.vatCodeId} is not null)`,
    ),
    check('journal_lines_customer_vat_id_check', sql`${t.customerVatId} is null or (${t.contactId} is not null and ${t.vatCodeId} is not null)`),
  ],
);

export const periodLocks = pgTable(
  'period_locks',
  {
    id: id(),
    administrationId: administrationId(),
    kind: text('kind').notNull(),
    startDate: date('start_date').notNull(),
    endDate: date('end_date').notNull(),
    vatReturnId: uuid('vat_return_id'),
    closedByUserId: text('closed_by_user_id'),
    closedAt: timestamp('closed_at', { withTimezone: true }).notNull().defaultNow(),
    // Set once by the reopen script (0012): a released lock no longer counts anywhere.
    releasedAt: timestamp('released_at', { withTimezone: true }),
    releasedByUserId: text('released_by_user_id'),
  },
  (t) => [
    unique('period_locks_administration_id_id_key').on(t.administrationId, t.id),
    check('period_locks_kind_check', sql`${t.kind} in ('vat', 'full')`),
    check('period_locks_range_check', sql`${t.startDate} <= ${t.endDate}`),
  ],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: id(),
    administrationId: administrationId(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    actorUserId: text('actor_user_id'),
    source: text('source').notNull(),
    oauthClientId: text('oauth_client_id'),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id'),
    idempotencyKey: text('idempotency_key'),
    summary: jsonb('summary').notNull().default({}),
    requestId: text('request_id'),
    /** With occurredAt it finds what changed in record_changes; null from before 0039. */
    createdXact: bigint('created_xact', { mode: 'number' }).default(sql`(pg_current_xact_id()::text)::bigint`),
  },
  (t) => [
    unique('audit_log_administration_id_id_key').on(t.administrationId, t.id),
    index('audit_log_transaction_idx').on(t.administrationId, t.createdXact),
    check('audit_log_source_check', sql`${t.source} in ('ui', 'mcp', 'system')`),
  ],
);

/**
 * The earlier values of master data (0039_record_changes.sql, B237), written by a trigger on the tables in
 * src/db/record-history.ts. The app only reads it.
 */
export const recordChanges = pgTable(
  'record_changes',
  {
    id: id(),
    administrationId: administrationId(),
    /** With createdXact the transaction, as in the audit log. */
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
    createdXact: bigint('created_xact', { mode: 'number' }).notNull().default(sql`(pg_current_xact_id()::text)::bigint`),
    changedByUserId: text('changed_by_user_id'),
    tableName: text('table_name').notNull(),
    /** The id, or the columns that name the row with a slash in between. */
    recordId: text('record_id').notNull(),
    operation: text('operation').$type<'update' | 'delete'>().notNull(),
    /** Update: the changed columns. Delete: the whole row. */
    oldValues: jsonb('old_values').$type<Record<string, unknown>>().notNull(),
    newValues: jsonb('new_values').$type<Record<string, unknown>>(),
  },
  (t) => [
    unique('record_changes_administration_id_id_key').on(t.administrationId, t.id),
    index('record_changes_transaction_idx').on(t.administrationId, t.createdXact),
    index('record_changes_record_idx').on(t.administrationId, t.tableName, t.recordId),
    check('record_changes_operation_check', sql`${t.operation} in ('update', 'delete')`),
    check('record_changes_values_check', sql`(${t.operation} = 'delete') = (${t.newValues} is null)`),
  ],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    administrationId: administrationId(),
    action: text('action').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    response: jsonb('response').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.administrationId, t.action, t.key] }),
    check('idempotency_keys_key_check', sql`length(${t.key}) between 1 and 200`),
  ],
);

// ===== Phase 3: documents, contacts, products, sales invoices (PLAN.md 5.4) =====
// Foreign keys from the journal to these tables, the immutability triggers and RLS live in
// migration 0002_sales.sql.

export const documents = pgTable(
  'documents',
  {
    id: id(),
    administrationId: administrationId(),
    storageKey: text('storage_key').notNull(),
    originalFilename: text('original_filename').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    kind: text('kind').notNull(),
    derivedFromDocumentId: uuid('derived_from_document_id'),
    salesInvoiceId: uuid('sales_invoice_id'),
    uploadedByUserId: text('uploaded_by_user_id'),
    uploadedVia: text('uploaded_via').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('documents_administration_id_id_key').on(t.administrationId, t.id),
    unique('documents_administration_id_sha256_key').on(t.administrationId, t.sha256),
    unique('documents_storage_key_key').on(t.storageKey),
    foreignKey({ name: 'documents_derived_from_fk', columns: [t.administrationId, t.derivedFromDocumentId], foreignColumns: [t.administrationId, t.id] }),
    check('documents_kind_check', sql`${t.kind} in ('purchase', 'sales_pdf', 'bank_file', 'ledger_file', 'logo', 'export', 'attachment')`),
    check('documents_uploaded_via_check', sql`${t.uploadedVia} in ('ui', 'mcp', 'system')`),
    check('documents_size_check', sql`${t.sizeBytes} >= 0`),
    check('documents_sha256_check', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check('documents_storage_key_prefix_check', sql`starts_with(${t.storageKey}, 'adm/' || ${t.administrationId}::text || '/')`),
    check('documents_sales_pdf_check', sql`(${t.kind} = 'sales_pdf') = (${t.salesInvoiceId} is not null)`),
  ],
);

export const contacts = pgTable(
  'contacts',
  {
    id: id(),
    administrationId: administrationId(),
    isCustomer: boolean('is_customer').notNull().default(true),
    isSupplier: boolean('is_supplier').notNull().default(false),
    companyName: text('company_name').notNull(),
    attention: text('attention'),
    addressLine1: text('address_line1'),
    addressLine2: text('address_line2'),
    postalCode: text('postal_code'),
    city: text('city'),
    countryCode: text('country_code').notNull().default('NL'),
    email: text('email'),
    phone: text('phone'),
    kvkNumber: text('kvk_number'),
    vatId: text('vat_id'),
    paymentTermDays: integer('payment_term_days'),
    defaultExpenseAccountId: uuid('default_expense_account_id'),
    defaultPurchaseVatCodeId: uuid('default_purchase_vat_code_id'),
    defaultSalesVatCodeId: uuid('default_sales_vat_code_id'),
    externalRef: text('external_ref'),
    /** Own or automatic number (B197); external_ref is of the audit file import. */
    customerNumber: text('customer_number'),
    /** For the invoices to this customer (B196). */
    language: text('language').$type<InvoiceLanguage>().notNull().default('nl'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('contacts_administration_id_id_key').on(t.administrationId, t.id),
    foreignKey({ name: 'contacts_default_expense_account_fk', columns: [t.administrationId, t.defaultExpenseAccountId], foreignColumns: [ledgerAccounts.administrationId, ledgerAccounts.id] }),
    foreignKey({ name: 'contacts_default_purchase_vat_code_fk', columns: [t.administrationId, t.defaultPurchaseVatCodeId], foreignColumns: [vatCodes.administrationId, vatCodes.id] }),
    foreignKey({ name: 'contacts_default_sales_vat_code_fk', columns: [t.administrationId, t.defaultSalesVatCodeId], foreignColumns: [vatCodes.administrationId, vatCodes.id] }),
    uniqueIndex('contacts_customer_number_key').on(t.administrationId, sql`lower(${t.customerNumber})`),
    check('contacts_customer_number_check', sql`${t.customerNumber} is null or length(${t.customerNumber}) between 1 and 30`),
    check('contacts_language_check', sql`${t.language} ~ '^[a-z]{2}$'`),
    check('contacts_country_check', sql`${t.countryCode} ~ '^[A-Z]{2}$'`),
    check('contacts_payment_term_check', sql`${t.paymentTermDays} is null or ${t.paymentTermDays} between 0 and 365`),
    check('contacts_name_check', sql`length(${t.companyName}) between 1 and 200`),
  ],
);

export const products = pgTable(
  'products',
  {
    id: id(),
    administrationId: administrationId(),
    name: text('name').notNull(),
    description: text('description'),
    unit: text('unit'),
    unitPriceCents: money('unit_price_cents').notNull(),
    vatCodeId: uuid('vat_code_id').notNull(),
    revenueAccountId: uuid('revenue_account_id').notNull(),
    productNumber: text('product_number'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('products_administration_id_id_key').on(t.administrationId, t.id),
    foreignKey({ name: 'products_vat_code_fk', columns: [t.administrationId, t.vatCodeId], foreignColumns: [vatCodes.administrationId, vatCodes.id] }),
    foreignKey({ name: 'products_revenue_account_fk', columns: [t.administrationId, t.revenueAccountId], foreignColumns: [ledgerAccounts.administrationId, ledgerAccounts.id] }),
    uniqueIndex('products_product_number_key').on(t.administrationId, sql`lower(${t.productNumber})`),
    check('products_product_number_check', sql`${t.productNumber} is null or length(${t.productNumber}) between 1 and 30`),
    check('products_name_check', sql`length(${t.name}) between 1 and 200`),
  ],
);

export const salesInvoices = pgTable(
  'sales_invoices',
  {
    id: id(),
    administrationId: administrationId(),
    kind: text('kind').notNull().default('invoice'),
    status: text('status').notNull().default('draft'),
    number: text('number'),
    contactId: uuid('contact_id').notNull(),
    creditedInvoiceId: uuid('credited_invoice_id'),
    invoiceDate: date('invoice_date').notNull(),
    deliveryDate: date('delivery_date'),
    dueDate: date('due_date'),
    reference: text('reference'),
    notes: text('notes'),
    language: text('language').$type<InvoiceLanguage>().notNull().default('nl'),
    /** Draft: the link that was pasted. Final: the link as it is printed (B223). */
    paymentLink: text('payment_link'),
    subtotalCents: money('subtotal_cents'),
    vatCents: money('vat_cents'),
    totalCents: money('total_cents'),
    sellerSnapshot: jsonb('seller_snapshot'),
    buyerSnapshot: jsonb('buyer_snapshot'),
    vatSnapshot: jsonb('vat_snapshot'),
    isImported: boolean('is_imported').notNull().default(false),
    /** The import or start that created this open item (0007_ledger_import.sql); set exactly when is_imported. */
    ledgerImportId: uuid('ledger_import_id'),
    finalizedAt: timestamp('finalized_at', { withTimezone: true }),
    finalizedByUserId: text('finalized_by_user_id'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('sales_invoices_administration_id_id_key').on(t.administrationId, t.id),
    unique('sales_invoices_administration_id_number_key').on(t.administrationId, t.number),
    foreignKey({ name: 'sales_invoices_contact_fk', columns: [t.administrationId, t.contactId], foreignColumns: [contacts.administrationId, contacts.id] }),
    foreignKey({ name: 'sales_invoices_credited_fk', columns: [t.administrationId, t.creditedInvoiceId], foreignColumns: [t.administrationId, t.id] }),
    check('sales_invoices_language_check', sql`${t.language} ~ '^[a-z]{2}$'`),
    check('sales_invoices_payment_link_check', sql`${t.paymentLink} is null or (${t.kind} = 'invoice' and ${t.paymentLink} ~* '^https://' and length(${t.paymentLink}) <= 1000)`),
    check('sales_invoices_kind_check', sql`${t.kind} in ('invoice', 'credit_note')`),
    check('sales_invoices_status_check', sql`${t.status} in ('draft', 'final')`),
    check(
      'sales_invoices_status_fields_check',
      sql`(${t.status} = 'draft' and ${t.number} is null and ${t.finalizedAt} is null)
        or (${t.status} = 'final' and ${t.number} is not null and ${t.sellerSnapshot} is not null and ${t.buyerSnapshot} is not null
            and ${t.vatSnapshot} is not null and ${t.subtotalCents} is not null and ${t.vatCents} is not null and ${t.totalCents} is not null
            and ${t.dueDate} is not null and ${t.finalizedAt} is not null and ${t.totalCents} = ${t.subtotalCents} + ${t.vatCents})`,
    ),
    check('sales_invoices_credit_check', sql`(${t.kind} = 'credit_note') = (${t.creditedInvoiceId} is not null)`),
    check('sales_invoices_not_self_check', sql`${t.creditedInvoiceId} is null or ${t.creditedInvoiceId} <> ${t.id}`),
  ],
);

export const salesInvoiceLines = pgTable(
  'sales_invoice_lines',
  {
    id: id(),
    administrationId: administrationId(),
    invoiceId: uuid('invoice_id').notNull(),
    position: integer('position').notNull(),
    productId: uuid('product_id'),
    description: text('description').notNull(),
    quantityMilli: bigint('quantity_milli', { mode: 'number' }).notNull(),
    unitPriceCents: money('unit_price_cents').notNull(),
    lineTotalCents: money('line_total_cents').notNull(),
    vatCodeId: uuid('vat_code_id').notNull(),
    vatRateBps: integer('vat_rate_bps').notNull(),
    revenueAccountId: uuid('revenue_account_id').notNull(),
  },
  (t) => [
    unique('sales_invoice_lines_administration_id_id_key').on(t.administrationId, t.id),
    unique('sales_invoice_lines_invoice_position_key').on(t.invoiceId, t.position),
    foreignKey({ name: 'sales_invoice_lines_invoice_fk', columns: [t.administrationId, t.invoiceId], foreignColumns: [salesInvoices.administrationId, salesInvoices.id] }).onDelete('cascade'),
    foreignKey({ name: 'sales_invoice_lines_product_fk', columns: [t.administrationId, t.productId], foreignColumns: [products.administrationId, products.id] }),
    foreignKey({ name: 'sales_invoice_lines_vat_code_fk', columns: [t.administrationId, t.vatCodeId], foreignColumns: [vatCodes.administrationId, vatCodes.id] }),
    foreignKey({ name: 'sales_invoice_lines_revenue_account_fk', columns: [t.administrationId, t.revenueAccountId], foreignColumns: [ledgerAccounts.administrationId, ledgerAccounts.id] }),
    check('sales_invoice_lines_position_check', sql`${t.position} >= 1`),
    check('sales_invoice_lines_description_check', sql`length(${t.description}) between 0 and 2000`),
  ],
);

// ===== Phase 4: extractions and purchase documents (PLAN.md 5.4) =====
// Checks, triggers, RLS and the journal links live in migration 0003_purchases.sql.

export const extractions = pgTable(
  'extractions',
  {
    id: id(),
    administrationId: administrationId(),
    documentId: uuid('document_id').notNull(),
    status: text('status').notNull().default('pending'),
    model: text('model').notNull(),
    /** The model that answered, which can be a fallback or a dated version; null without an answer. */
    answeredModel: text('answered_model'),
    promptVersion: text('prompt_version').notNull(),
    result: jsonb('result'),
    error: text('error'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    createdAt: createdAt(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    unique('extractions_administration_id_id_key').on(t.administrationId, t.id),
    foreignKey({ name: 'extractions_document_fk', columns: [t.administrationId, t.documentId], foreignColumns: [documents.administrationId, documents.id] }),
  ],
);

export const purchaseDocuments = pgTable(
  'purchase_documents',
  {
    id: id(),
    administrationId: administrationId(),
    status: text('status').notNull().default('draft'),
    documentId: uuid('document_id'),
    contactId: uuid('contact_id'),
    invoiceNumber: text('invoice_number'),
    invoiceDate: date('invoice_date'),
    deliveryDate: date('delivery_date'),
    dueDate: date('due_date'),
    description: text('description'),
    currency: text('currency').notNull().default('EUR'),
    totalForeignCents: money('total_foreign_cents'),
    fxRateE6: bigint('fx_rate_e6', { mode: 'number' }),
    subtotalCents: money('subtotal_cents'),
    vatCents: money('vat_cents'),
    totalCents: money('total_cents'),
    customerDetailsOnDocument: boolean('customer_details_on_document'),
    extractionId: uuid('extraction_id'),
    replacesId: uuid('replaces_id'),
    isImported: boolean('is_imported').notNull().default(false),
    /** The import or start that created this open item (0007_ledger_import.sql); set exactly when is_imported. */
    ledgerImportId: uuid('ledger_import_id'),
    bookedAt: timestamp('booked_at', { withTimezone: true }),
    bookedByUserId: text('booked_by_user_id'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('purchase_documents_administration_id_id_key').on(t.administrationId, t.id),
    unique('purchase_documents_replaces_key').on(t.administrationId, t.replacesId),
    foreignKey({ name: 'purchase_documents_document_fk', columns: [t.administrationId, t.documentId], foreignColumns: [documents.administrationId, documents.id] }),
    foreignKey({ name: 'purchase_documents_contact_fk', columns: [t.administrationId, t.contactId], foreignColumns: [contacts.administrationId, contacts.id] }),
    foreignKey({ name: 'purchase_documents_extraction_fk', columns: [t.administrationId, t.extractionId], foreignColumns: [extractions.administrationId, extractions.id] }),
    foreignKey({ name: 'purchase_documents_replaces_fk', columns: [t.administrationId, t.replacesId], foreignColumns: [t.administrationId, t.id] }),
    check('purchase_documents_status_check', sql`${t.status} in ('draft', 'booked', 'reversed')`),
  ],
);

export const purchaseDocumentLines = pgTable(
  'purchase_document_lines',
  {
    id: id(),
    administrationId: administrationId(),
    purchaseDocumentId: uuid('purchase_document_id').notNull(),
    position: integer('position').notNull(),
    description: text('description').notNull().default(''),
    ledgerAccountId: uuid('ledger_account_id').notNull(),
    vatCodeId: uuid('vat_code_id').notNull(),
    amountCents: money('amount_cents'),
    vatCents: money('vat_cents'),
    foreignAmountCents: money('foreign_amount_cents'),
    /** For how many lines of the supplier's document this line stands (B243). */
    documentLineCount: integer('document_line_count').notNull().default(1),
  },
  (t) => [
    unique('purchase_document_lines_administration_id_id_key').on(t.administrationId, t.id),
    unique('purchase_document_lines_position_key').on(t.purchaseDocumentId, t.position),
    foreignKey({ name: 'purchase_document_lines_document_fk', columns: [t.administrationId, t.purchaseDocumentId], foreignColumns: [purchaseDocuments.administrationId, purchaseDocuments.id] }).onDelete('cascade'),
    foreignKey({ name: 'purchase_document_lines_account_fk', columns: [t.administrationId, t.ledgerAccountId], foreignColumns: [ledgerAccounts.administrationId, ledgerAccounts.id] }),
    foreignKey({ name: 'purchase_document_lines_vat_code_fk', columns: [t.administrationId, t.vatCodeId], foreignColumns: [vatCodes.administrationId, vatCodes.id] }),
    check('purchase_document_lines_document_line_count_check', sql`${t.documentLineCount} between 1 and 500`),
  ],
);

// ===== Phase 5: bank (PLAN.md 5.5) =====
// RLS, grants, the deferred booking checks and the link from the journal live in 0004_bank.sql.

export const bankAccounts = pgTable(
  'bank_accounts',
  {
    id: id(),
    administrationId: administrationId(),
    iban: text('iban').notNull(),
    name: text('name').notNull(),
    ledgerAccountId: uuid('ledger_account_id').notNull(),
    importStartDate: date('import_start_date'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
    /** The user confirmed that nothing happened after the last file, up to and including this day (B219). */
    confirmedThrough: date('confirmed_through'),
    /** monthly, quarterly or off (B221). */
    updateReminder: text('update_reminder').notNull().default('monthly'),
  },
  (t) => [
    unique('bank_accounts_administration_id_id_key').on(t.administrationId, t.id),
    unique('bank_accounts_iban_key').on(t.administrationId, t.iban),
    unique('bank_accounts_ledger_account_key').on(t.administrationId, t.ledgerAccountId),
    foreignKey({ name: 'bank_accounts_ledger_account_fk', columns: [t.administrationId, t.ledgerAccountId], foreignColumns: [ledgerAccounts.administrationId, ledgerAccounts.id] }),
  ],
);

export const bankImports = pgTable(
  'bank_imports',
  {
    id: id(),
    administrationId: administrationId(),
    bankAccountId: uuid('bank_account_id').notNull(),
    documentId: uuid('document_id'),
    format: text('format').notNull(),
    periodStart: date('period_start').notNull(),
    periodEnd: date('period_end').notNull(),
    openingBalanceCents: money('opening_balance_cents'),
    closingBalanceCents: money('closing_balance_cents'),
    parsedCount: integer('parsed_count').notNull(),
    insertedCount: integer('inserted_count').notNull(),
    duplicateCount: integer('duplicate_count').notNull(),
    skippedCount: integer('skipped_count').notNull(),
    warnings: jsonb('warnings').notNull().default([]),
    /** What the file held per day, stored or already known (B282). Null for an import from before this was kept. */
    days: jsonb('days').$type<HeldDay[]>(),
    createdByUserId: text('created_by_user_id'),
    createdVia: text('created_via').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('bank_imports_administration_id_id_key').on(t.administrationId, t.id),
    foreignKey({ name: 'bank_imports_bank_account_fk', columns: [t.administrationId, t.bankAccountId], foreignColumns: [bankAccounts.administrationId, bankAccounts.id] }),
    foreignKey({ name: 'bank_imports_document_fk', columns: [t.administrationId, t.documentId], foreignColumns: [documents.administrationId, documents.id] }),
  ],
);

export const bankTransactions = pgTable(
  'bank_transactions',
  {
    id: id(),
    administrationId: administrationId(),
    bankAccountId: uuid('bank_account_id').notNull(),
    importId: uuid('import_id').notNull(),
    bookingDate: date('booking_date').notNull(),
    valueDate: date('value_date').notNull(),
    amountCents: money('amount_cents').notNull(),
    counterpartyName: text('counterparty_name'),
    counterpartyIban: text('counterparty_iban'),
    description: text('description'),
    paymentReference: text('payment_reference'),
    endToEndId: text('end_to_end_id'),
    mandateId: text('mandate_id'),
    bankReference: text('bank_reference'),
    transactionCode: text('transaction_code'),
    balanceAfterCents: money('balance_after_cents'),
    dedupeKey: text('dedupe_key').notNull(),
    dedupeSeq: integer('dedupe_seq').notNull(),
    journalEntryId: uuid('journal_entry_id'),
    /** The same payment, stored earlier or already booked: this one counts nowhere (B231). */
    duplicateOfId: uuid('duplicate_of_id'),
    raw: jsonb('raw').notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    unique('bank_transactions_administration_id_id_key').on(t.administrationId, t.id),
    unique('bank_transactions_dedupe_key').on(t.administrationId, t.bankAccountId, t.dedupeKey, t.dedupeSeq),
    foreignKey({ name: 'bank_transactions_bank_account_fk', columns: [t.administrationId, t.bankAccountId], foreignColumns: [bankAccounts.administrationId, bankAccounts.id] }),
    foreignKey({ name: 'bank_transactions_duplicate_of_fk', columns: [t.administrationId, t.duplicateOfId], foreignColumns: [t.administrationId, t.id] }),
    check('bank_transactions_duplicate_check', sql`${t.duplicateOfId} is null or (${t.duplicateOfId} <> ${t.id} and ${t.journalEntryId} is null)`),
  ],
);

export const bookingRules = pgTable(
  'booking_rules',
  {
    id: id(),
    administrationId: administrationId(),
    name: text('name').notNull(),
    priority: integer('priority').notNull().default(100),
    matchField: text('match_field').notNull(),
    matchOperator: text('match_operator').notNull(),
    matchValue: text('match_value').notNull(),
    direction: text('direction').notNull().default('any'),
    action: text('action').notNull(),
    ledgerAccountId: uuid('ledger_account_id'),
    vatCodeId: uuid('vat_code_id'),
    /** Whose private booking, in a vof or maatschap. */
    partnerId: uuid('partner_id'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('booking_rules_administration_id_id_key').on(t.administrationId, t.id),
    foreignKey({ name: 'booking_rules_ledger_account_fk', columns: [t.administrationId, t.ledgerAccountId], foreignColumns: [ledgerAccounts.administrationId, ledgerAccounts.id] }),
    foreignKey({ name: 'booking_rules_partner_fk', columns: [t.administrationId, t.partnerId], foreignColumns: [partners.administrationId, partners.id] }),
    check('booking_rules_partner_check', sql`${t.partnerId} is null or ${t.action} = 'private'`),
    foreignKey({ name: 'booking_rules_vat_code_fk', columns: [t.administrationId, t.vatCodeId], foreignColumns: [vatCodes.administrationId, vatCodes.id] }),
  ],
);

export const contactIbans = pgTable(
  'contact_ibans',
  {
    id: id(),
    administrationId: administrationId(),
    contactId: uuid('contact_id').notNull(),
    iban: text('iban').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('contact_ibans_administration_id_id_key').on(t.administrationId, t.id),
    unique('contact_ibans_iban_key').on(t.administrationId, t.iban),
    foreignKey({ name: 'contact_ibans_contact_fk', columns: [t.administrationId, t.contactId], foreignColumns: [contacts.administrationId, contacts.id] }),
  ],
);

// ===== Phase 6: closing, memoriaal, ledger import (PLAN.md 5.2, 5.6) =====

export const vatReturns = pgTable(
  'vat_returns',
  {
    id: id(),
    administrationId: administrationId(),
    periodStart: date('period_start').notNull(),
    periodEnd: date('period_end').notNull(),
    rubrics: jsonb('rubrics').notNull(),
    /** To pay (negative: to receive). Of a supplement the difference with what was declared before. */
    payableCents: money('payable_cents').notNull(),
    /** The return of a quarter, or a supplement over a quarter that has one (0042_vat_corrections.sql, B252). */
    kind: text('kind').notNull().default('return'),
    /** Only of a supplement: what the return and the earlier supplements over the quarter came to. */
    priorPayableCents: money('prior_payable_cents'),
    /** Only of a supplement, set by a trigger: 1, 2, 3 over one quarter in the order of closing, the reopened ones included. */
    supplementNo: integer('supplement_no'),
    filedOn: date('filed_on'),
    closedByUserId: text('closed_by_user_id'),
    createdVia: text('created_via').notNull(),
    createdAt: createdAt(),
    // Set by a trigger (0006): closing entries and locks only in the transaction that closes.
    createdXact: bigint('created_xact', { mode: 'number' }).notNull().default(sql`(pg_current_xact_id()::text)::bigint`),
    // Set once by the reopen script (0012), with the release of the lock; the row then no longer counts.
    reopenedAt: timestamp('reopened_at', { withTimezone: true }),
    reopenedByUserId: text('reopened_by_user_id'),
    reopenReason: text('reopen_reason'),
  },
  (t) => [
    unique('vat_returns_administration_id_id_key').on(t.administrationId, t.id),
    uniqueIndex('vat_returns_period_key').on(t.administrationId, t.periodStart).where(sql`${t.reopenedAt} is null and ${t.kind} = 'return'`),
    uniqueIndex('vat_returns_supplement_key').on(t.administrationId, t.periodStart, t.supplementNo).where(sql`${t.kind} = 'supplement'`),
    check('vat_returns_kind_check', sql`${t.kind} in ('return', 'supplement')`),
    check('vat_returns_supplement_check', sql`(${t.kind} = 'supplement') = (${t.priorPayableCents} is not null) and (${t.kind} = 'supplement') = (${t.supplementNo} is not null)`),
  ],
);

/**
 * A journal entry that corrects a VAT quarter which is already closed (0042_vat_corrections.sql, B250). Made together
 * with the entry; only `declaredInVatReturnId` changes, once, by closing the return or supplement it goes into.
 */
export const vatCorrections = pgTable(
  'vat_corrections',
  {
    administrationId: administrationId(),
    entryId: uuid('entry_id').notNull(),
    /** The first day of the quarter it corrects. */
    periodStart: date('period_start').notNull(),
    /** The quarter of which rubric 3b changes; null without lines in 3b (B253). */
    rubric3bPeriodStart: date('rubric_3b_period_start'),
    /** Null: open. */
    declaredInVatReturnId: uuid('declared_in_vat_return_id'),
    createdXact: bigint('created_xact', { mode: 'number' }).notNull().default(sql`(pg_current_xact_id()::text)::bigint`),
  },
  (t) => [
    primaryKey({ name: 'vat_corrections_pkey', columns: [t.administrationId, t.entryId] }),
    foreignKey({ name: 'vat_corrections_entry_fk', columns: [t.administrationId, t.entryId], foreignColumns: [journalEntries.administrationId, journalEntries.id] }),
    foreignKey({ name: 'vat_corrections_vat_return_fk', columns: [t.administrationId, t.declaredInVatReturnId], foreignColumns: [vatReturns.administrationId, vatReturns.id] }),
  ],
);

export const fiscalYearClosings = pgTable(
  'fiscal_year_closings',
  {
    id: id(),
    administrationId: administrationId(),
    year: integer('year').notNull(),
    closedByUserId: text('closed_by_user_id'),
    createdVia: text('created_via').notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }).notNull().defaultNow(),
    createdXact: bigint('created_xact', { mode: 'number' }).notNull().default(sql`(pg_current_xact_id()::text)::bigint`),
    // Set once by the reopen script (0012), with the release of the lock; the row then no longer counts.
    reopenedAt: timestamp('reopened_at', { withTimezone: true }),
    reopenedByUserId: text('reopened_by_user_id'),
    reopenReason: text('reopen_reason'),
  },
  (t) => [
    unique('fiscal_year_closings_administration_id_id_key').on(t.administrationId, t.id),
    uniqueIndex('fiscal_year_closings_year_key').on(t.administrationId, t.year).where(sql`${t.reopenedAt} is null`),
  ],
);

/** The result of a closed year per partner of a vof or maatschap: exactly the result, checked at commit (0019). */
export const profitDistributions = pgTable(
  'profit_distributions',
  {
    administrationId: administrationId(),
    fiscalYearClosingId: uuid('fiscal_year_closing_id').notNull(),
    partnerId: uuid('partner_id').notNull(),
    /** Positive is profit. */
    amountCents: money('amount_cents').notNull(),
    /** The percentage of the partner at that moment. */
    profitSharePpm: integer('profit_share_ppm').notNull(),
  },
  (t) => [
    primaryKey({ name: 'profit_distributions_pkey', columns: [t.administrationId, t.fiscalYearClosingId, t.partnerId] }),
    foreignKey({ name: 'profit_distributions_closing_fk', columns: [t.administrationId, t.fiscalYearClosingId], foreignColumns: [fiscalYearClosings.administrationId, fiscalYearClosings.id] }),
    foreignKey({ name: 'profit_distributions_partner_fk', columns: [t.administrationId, t.partnerId], foreignColumns: [partners.administrationId, partners.id] }),
    check('profit_distributions_profit_share_check', sql`${t.profitSharePpm} between 0 and 1000000`),
  ],
);

export const manualEntries = pgTable(
  'manual_entries',
  {
    id: id(),
    administrationId: administrationId(),
    status: text('status').notNull().default('draft'),
    date: date('date').notNull(),
    description: text('description').notNull(),
    lines: jsonb('lines').notNull(),
    /** The first day of the closed VAT quarter it corrects; null: it counts in the quarter of its own date (0043, B250). */
    correctsPeriodStart: date('corrects_period_start'),
    postedAt: timestamp('posted_at', { withTimezone: true }),
    postedByUserId: text('posted_by_user_id'),
    createdByUserId: text('created_by_user_id'),
    createdVia: text('created_via').notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('manual_entries_administration_id_id_key').on(t.administrationId, t.id),
    check('manual_entries_corrects_period_start_check', sql`extract(day from ${t.correctsPeriodStart}) = 1 and extract(month from ${t.correctsPeriodStart}) in (1, 4, 7, 10)`),
  ],
);

/** A document with a manual entry or a bank transaction (0040_entry_documents.sql, B238): exactly one of the two. */
export const entryDocuments = pgTable(
  'entry_documents',
  {
    id: id(),
    administrationId: administrationId(),
    documentId: uuid('document_id').notNull(),
    manualEntryId: uuid('manual_entry_id'),
    bankTransactionId: uuid('bank_transaction_id'),
    attachedByUserId: text('attached_by_user_id'),
    attachedVia: text('attached_via').notNull(),
    attachedAt: timestamp('attached_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('entry_documents_administration_id_id_key').on(t.administrationId, t.id),
    unique('entry_documents_manual_entry_key').on(t.administrationId, t.manualEntryId, t.documentId),
    unique('entry_documents_bank_transaction_key').on(t.administrationId, t.bankTransactionId, t.documentId),
    index('entry_documents_document_idx').on(t.administrationId, t.documentId),
    foreignKey({ name: 'entry_documents_document_fk', columns: [t.administrationId, t.documentId], foreignColumns: [documents.administrationId, documents.id] }),
    foreignKey({ name: 'entry_documents_manual_entry_fk', columns: [t.administrationId, t.manualEntryId], foreignColumns: [manualEntries.administrationId, manualEntries.id] }).onDelete('cascade'),
    foreignKey({ name: 'entry_documents_bank_transaction_fk', columns: [t.administrationId, t.bankTransactionId], foreignColumns: [bankTransactions.administrationId, bankTransactions.id] }),
    check('entry_documents_target_check', sql`num_nonnulls(${t.manualEntryId}, ${t.bankTransactionId}) = 1`),
    check('entry_documents_attached_via_check', sql`${t.attachedVia} in ('ui', 'mcp', 'system')`),
  ],
);

/** What the user said about the VAT of own entries in an imported quarter (B266): the latest row of a quarter counts. */
export const ownVatSettlements = pgTable(
  'own_vat_settlements',
  {
    id: id(),
    administrationId: administrationId(),
    periodStart: date('period_start').notNull(),
    periodEnd: date('period_end').notNull(),
    handled: boolean('handled').notNull(),
    /** The own entries with VAT at that moment, and their balance. */
    entryCount: integer('entry_count').notNull(),
    netVatCents: money('net_vat_cents').notNull(),
    note: text('note'),
    createdByUserId: text('created_by_user_id'),
    createdVia: text('created_via').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('own_vat_settlements_administration_id_id_key').on(t.administrationId, t.id),
    index('own_vat_settlements_period_idx').on(t.administrationId, t.periodStart, t.createdAt),
    check('own_vat_settlements_entry_count_check', sql`${t.entryCount} >= 0 and (${t.entryCount} > 0 or not ${t.handled})`),
    check('own_vat_settlements_note_check', sql`length(${t.note}) between 1 and 500`),
    check('own_vat_settlements_created_via_check', sql`${t.createdVia} in ('ui', 'mcp', 'system')`),
  ],
);

export const ledgerImports = pgTable(
  'ledger_imports',
  {
    id: id(),
    administrationId: administrationId(),
    /** The auditfile; null for a start with an opening balance (0031_opening_balance.sql). */
    documentId: uuid('document_id'),
    format: text('format').notNull(),
    fiscalYear: integer('fiscal_year').notNull(),
    periodStart: date('period_start').notNull(),
    periodEnd: date('period_end').notNull(),
    accountMapping: jsonb('account_mapping').notNull(),
    vatCodeMapping: jsonb('vat_code_mapping').notNull(),
    entryCount: integer('entry_count').notNull(),
    createdByUserId: text('created_by_user_id'),
    createdVia: text('created_via').notNull(),
    createdAt: createdAt(),
    // Transaction that created the import: its entries and documents can only be added in it (0007).
    createdXact: bigint('created_xact', { mode: 'number' })
      .notNull()
      .default(sql`(pg_current_xact_id()::text)::bigint`),
  },
  (t) => [
    unique('ledger_imports_administration_id_id_key').on(t.administrationId, t.id),
    unique('ledger_imports_fiscal_year_key').on(t.administrationId, t.fiscalYear),
    foreignKey({ name: 'ledger_imports_document_fk', columns: [t.administrationId, t.documentId], foreignColumns: [documents.administrationId, documents.id] }),
  ],
);
