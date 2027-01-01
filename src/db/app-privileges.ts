/**
 * The privileges of the app role (frugalbird_app) on every table in schema public (PLAN.md 4.1, 4.2).
 * This is the specification the migrations must match: the catalog test compares the database with
 * it exactly and fails on any table that is missing here. A new table gets its line here, in the same
 * change as its migration. Journal, audit log and period locks are append-only (SELECT, INSERT).
 */
export type Privilege = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

const READ_ONLY: Privilege[] = ['SELECT'];
const APPEND_ONLY: Privilege[] = ['INSERT', 'SELECT'];
const NO_DELETE: Privilege[] = ['INSERT', 'SELECT', 'UPDATE'];
const FULL: Privilege[] = ['DELETE', 'INSERT', 'SELECT', 'UPDATE'];

export const APP_PRIVILEGES: Record<string, Privilege[]> = {
  // Phase 2
  administrations: ['SELECT', 'UPDATE'],
  memberships: READ_ONLY,
  ledger_accounts: FULL,
  vat_codes: FULL,
  number_sequences: NO_DELETE,
  journal_entries: APPEND_ONLY,
  journal_lines: APPEND_ONLY,
  period_locks: APPEND_ONLY,
  audit_log: APPEND_ONLY,
  idempotency_keys: APPEND_ONLY,
  // Phase 3
  documents: APPEND_ONLY,
  contacts: NO_DELETE,
  products: NO_DELETE,
  sales_invoices: FULL,
  sales_invoice_lines: FULL,
  // Phase 4
  extractions: NO_DELETE,
  purchase_documents: FULL,
  purchase_document_lines: FULL,
  // Phase 5
  bank_accounts: NO_DELETE,
  bank_imports: APPEND_ONLY,
  bank_transactions: NO_DELETE,
  booking_rules: FULL,
  contact_ibans: NO_DELETE,
  // Phase 6
  // The filing date can be set once after closing (0008); everything else is immutable.
  vat_returns: NO_DELETE,
  // Where a correction is declared can be set once (0042); a trigger refuses every other change.
  vat_corrections: NO_DELETE,
  fiscal_year_closings: APPEND_ONLY,
  manual_entries: FULL,
  ledger_imports: APPEND_ONLY,
  // Phase 12: written by the functions of 0018_access.sql, which check who asks
  invitations: READ_ONLY,
  // Phase 14: the division of the result is fixed with its year closing
  partners: NO_DELETE,
  profit_distributions: APPEND_ONLY,
  // Phase 16: switched by scripts/read-only.ts under the owner role
  read_only_administrations: READ_ONLY,
  // Phase 16: written by app.delete_administration under the owner role; RLS shows the app no row of it
  deleted_administrations: READ_ONLY,
  // Phase 16: written by the functions of 0025_management.sql, for the role of the management link
  management_commands: READ_ONLY,
  // Phase 22: a mail gets its result once after it was stored; a trigger refuses every other change
  invoice_emails: NO_DELETE,
  invoice_email_texts: FULL,
  // Phase 27: written by the triggers of 0039_record_changes.sql (src/db/record-history.ts)
  record_changes: READ_ONLY,
  // Phase 27: a link is made or taken away, never changed; a trigger keeps it once something was booked with it
  entry_documents: ['DELETE', 'INSERT', 'SELECT'],
  // Phase 32: what the user said about own VAT in an imported quarter; the latest row counts
  own_vat_settlements: APPEND_ONLY,
};

/** Tables that may never get UPDATE or DELETE for the app role, whatever the spec above says. */
export const APPEND_ONLY_TABLES = ['journal_entries', 'journal_lines', 'audit_log', 'period_locks', 'documents', 'fiscal_year_closings', 'ledger_imports', 'profit_distributions', 'own_vat_settlements'] as const;
