-- Phase 6: closing a VAT quarter and a fiscal year, and the memoriaal (PLAN.md 5.3, 5.6; B9, B30-B32).
-- The period locks of 0001_security.sql remain the enforcement: a closed quarter or year refuses
-- bookings there. This migration adds the consistency of the closing rows themselves:
-- - a VAT return has its VAT lock and at most one closing entry, which puts the payable amount on
--   Btw-afdracht and leaves the VAT accounts at 0 for the quarter's postings;
-- - a fiscal year closing has its full lock and at most one closing entry per 31-12, after which the
--   revenue, expense and private accounts are 0 on 31-12;
-- - a closing entry or VAT lock can only be made in the transaction that creates its closing row;
-- - a posted memoriaal is immutable and has exactly one journal entry that matches its lines.

-- ===== Source check (unchanged from 0005) =====
-- Re-creates the check exactly as 0005_phase6_foundation.sql already defines it (0005 was relaxed for
-- 'year_close' before 0006 was merged): a closing reference implies the source, so the phase 5 history
-- entry of tests/integration/bank.test.ts stays possible. Only an entry with its closing row passes the
-- full lock of that year (check_journal_entry below). Kept as is because this migration is applied.
ALTER TABLE "journal_entries" DROP CONSTRAINT "journal_entries_source_ref_check";
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_source_ref_check" CHECK (
	(("source_type" = 'sales_invoice') = ("sales_invoice_id" is not null))
	and (("source_type" in ('purchase_document', 'private_payment')) = ("purchase_document_id" is not null))
	and (("source_type" = 'bank_transaction') = ("bank_transaction_id" is not null))
	and ("manual_entry_id" is null or "source_type" = 'manual')
	and (("source_type" = 'vat_return') = ("vat_return_id" is not null))
	and ("fiscal_year_closing_id" is null or "source_type" = 'year_close')
	and (("source_type" in ('opening_balance', 'ledger_import')) = ("ledger_import_id" is not null)));
--> statement-breakpoint

-- ===== The creating transaction of a closing row =====
ALTER TABLE "vat_returns" ADD COLUMN "created_xact" bigint DEFAULT (pg_current_xact_id()::text)::bigint NOT NULL;
ALTER TABLE "fiscal_year_closings" ADD COLUMN "created_xact" bigint DEFAULT (pg_current_xact_id()::text)::bigint NOT NULL;
--> statement-breakpoint
CREATE FUNCTION app.set_created_xact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.created_xact := (pg_current_xact_id()::text)::bigint;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vat_returns_created_xact BEFORE INSERT ON vat_returns
  FOR EACH ROW EXECUTE FUNCTION app.set_created_xact();
CREATE TRIGGER fiscal_year_closings_created_xact BEFORE INSERT ON fiscal_year_closings
  FOR EACH ROW EXECUTE FUNCTION app.set_created_xact();
CREATE TRIGGER vat_returns_immutable BEFORE UPDATE OR DELETE ON vat_returns
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();
CREATE TRIGGER fiscal_year_closings_immutable BEFORE UPDATE OR DELETE ON fiscal_year_closings
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();
--> statement-breakpoint
-- One closing entry per closing row (a closing entry is never reversed; reopening is the emergency
-- script of phase 7) and one VAT lock per VAT return.
CREATE UNIQUE INDEX "journal_entries_vat_return_key" ON "journal_entries" ("administration_id", "vat_return_id") WHERE "vat_return_id" IS NOT NULL;
CREATE UNIQUE INDEX "journal_entries_fiscal_year_closing_key" ON "journal_entries" ("administration_id", "fiscal_year_closing_id") WHERE "fiscal_year_closing_id" IS NOT NULL;
CREATE UNIQUE INDEX "period_locks_vat_return_key" ON "period_locks" ("administration_id", "vat_return_id") WHERE "vat_return_id" IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION app.check_closing_ref_same_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_xact bigint := (pg_current_xact_id()::text)::bigint;
BEGIN
  IF NEW.vat_return_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM vat_returns r WHERE r.administration_id = NEW.administration_id AND r.id = NEW.vat_return_id AND r.created_xact = v_xact) THEN
    RAISE EXCEPTION 'A VAT closing entry or lock can only be made in the transaction of its VAT return' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_TABLE_NAME = 'journal_entries' THEN
    -- A separate statement: PL/pgSQL resolves NEW fields per expression, and period_locks has no such column.
    IF NEW.fiscal_year_closing_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM fiscal_year_closings c WHERE c.administration_id = NEW.administration_id AND c.id = NEW.fiscal_year_closing_id AND c.created_xact = v_xact) THEN
      RAISE EXCEPTION 'A year closing entry can only be made in the transaction of its fiscal year closing' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_entries_closing_ref BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION app.check_closing_ref_same_transaction();
CREATE TRIGGER period_locks_closing_ref BEFORE INSERT ON period_locks
  FOR EACH ROW EXECUTE FUNCTION app.check_closing_ref_same_transaction();
--> statement-breakpoint

-- ===== VAT return: lock, closing entry and VAT accounts at 0 (checked at commit) =====
CREATE FUNCTION app.check_vat_return(p_administration_id uuid, p_id uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_r vat_returns%ROWTYPE;
  v_entries int;
  v_bad int;
  v_settlement numeric;
  v_open numeric;
BEGIN
  SELECT * INTO v_r FROM vat_returns WHERE administration_id = p_administration_id AND id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'VAT return % not found', p_id USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM period_locks p
                  WHERE p.administration_id = p_administration_id AND p.kind = 'vat' AND p.vat_return_id = p_id
                    AND p.start_date = v_r.period_start AND p.end_date = v_r.period_end) THEN
    RAISE EXCEPTION 'VAT return % needs the VAT lock of its period', p_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*), count(*) FILTER (WHERE e.source_type <> 'vat_return' OR e.date <> v_r.period_end OR e.vat_date <> v_r.period_end OR e.reverses_entry_id IS NOT NULL)
    INTO v_entries, v_bad
    FROM journal_entries e WHERE e.administration_id = p_administration_id AND e.vat_return_id = p_id;
  IF v_entries > 1 OR v_bad > 0 THEN
    RAISE EXCEPTION 'The closing entry of VAT return % must be one entry dated on the last day of its period', p_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(l.amount_cents), 0) INTO v_settlement
    FROM journal_entries e
    JOIN journal_lines l ON l.administration_id = e.administration_id AND l.entry_id = e.id
    JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
   WHERE e.administration_id = p_administration_id AND e.vat_return_id = p_id AND a.system_role = 'vat_settlement';
  IF v_settlement <> -v_r.payable_cents THEN
    RAISE EXCEPTION 'The closing entry of VAT return % does not put its payable amount on the VAT settlement account', p_id USING ERRCODE = 'check_violation';
  END IF;
  -- After closing, the VAT accounts are 0 for the postings of the period.
  SELECT count(*) INTO v_open FROM (
    SELECT a.id
      FROM journal_entries e
      JOIN journal_lines l ON l.administration_id = e.administration_id AND l.entry_id = e.id
      JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
     WHERE e.administration_id = p_administration_id AND a.system_role IN ('vat_payable', 'vat_receivable')
       AND e.vat_date BETWEEN v_r.period_start AND v_r.period_end
     GROUP BY a.id HAVING sum(l.amount_cents) <> 0) z;
  IF v_open > 0 THEN
    RAISE EXCEPTION 'After the closing of VAT return % the VAT accounts are not 0 for its period', p_id USING ERRCODE = 'check_violation';
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION app.check_vat_return_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'vat_returns' THEN
    PERFORM app.check_vat_return(NEW.administration_id, NEW.id);
  ELSE
    PERFORM app.check_vat_return(NEW.administration_id, NEW.vat_return_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER vat_returns_closed AFTER INSERT ON vat_returns
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_vat_return_trigger();
CREATE CONSTRAINT TRIGGER journal_entries_vat_return AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.vat_return_id IS NOT NULL) EXECUTE FUNCTION app.check_vat_return_trigger();
CREATE CONSTRAINT TRIGGER period_locks_vat_return AFTER INSERT ON period_locks
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.vat_return_id IS NOT NULL) EXECUTE FUNCTION app.check_vat_return_trigger();
--> statement-breakpoint

-- ===== Fiscal year closing: full lock, closing entry, result accounts at 0 (checked at commit) =====
CREATE FUNCTION app.check_fiscal_year_closing(p_administration_id uuid, p_id uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_c fiscal_year_closings%ROWTYPE;
  v_end date;
  v_entries int;
  v_bad int;
  v_open int;
BEGIN
  SELECT * INTO v_c FROM fiscal_year_closings WHERE administration_id = p_administration_id AND id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Fiscal year closing % not found', p_id USING ERRCODE = 'check_violation';
  END IF;
  v_end := make_date(v_c.year, 12, 31);
  IF NOT EXISTS (SELECT 1 FROM period_locks p
                  WHERE p.administration_id = p_administration_id AND p.kind = 'full'
                    AND make_date(v_c.year, 1, 1) BETWEEN p.start_date AND p.end_date
                    AND v_end BETWEEN p.start_date AND p.end_date) THEN
    RAISE EXCEPTION 'The year closing of % needs a full lock of the year', v_c.year USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*), count(*) FILTER (WHERE e.source_type <> 'year_close' OR e.date <> v_end OR e.reverses_entry_id IS NOT NULL)
    INTO v_entries, v_bad
    FROM journal_entries e WHERE e.administration_id = p_administration_id AND e.fiscal_year_closing_id = p_id;
  IF v_entries > 1 OR v_bad > 0 THEN
    RAISE EXCEPTION 'The year closing entry of % must be one entry dated 31-12', v_c.year USING ERRCODE = 'check_violation';
  END IF;
  -- Revenue, expense and private (equity other than Eigen vermogen) accounts are 0 on 31-12 (B32).
  SELECT count(*) INTO v_open FROM (
    SELECT a.id
      FROM journal_entries e
      JOIN journal_lines l ON l.administration_id = e.administration_id AND l.entry_id = e.id
      JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
     WHERE e.administration_id = p_administration_id AND e.date <= v_end
       AND (a.type IN ('revenue', 'expense') OR (a.type = 'equity' AND a.system_role IS DISTINCT FROM 'equity'))
     GROUP BY a.id HAVING sum(l.amount_cents) <> 0) z;
  IF v_open > 0 THEN
    RAISE EXCEPTION 'After the year closing of % the result and private accounts are not 0 on 31-12', v_c.year USING ERRCODE = 'check_violation';
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION app.check_fiscal_year_closing_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'fiscal_year_closings' THEN
    PERFORM app.check_fiscal_year_closing(NEW.administration_id, NEW.id);
  ELSE
    PERFORM app.check_fiscal_year_closing(NEW.administration_id, NEW.fiscal_year_closing_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER fiscal_year_closings_closed AFTER INSERT ON fiscal_year_closings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_fiscal_year_closing_trigger();
CREATE CONSTRAINT TRIGGER journal_entries_fiscal_year_closing AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.fiscal_year_closing_id IS NOT NULL) EXECUTE FUNCTION app.check_fiscal_year_closing_trigger();
--> statement-breakpoint

-- ===== Balance and locks at commit: the year closing entry may lie in the full lock of its year =====
-- Same as 0001_security.sql, except that the closing entry of a fiscal year closing (source
-- 'year_close' with fiscal_year_closing_id) passes the full lock. That
-- lock is inserted after the entry in the same transaction (closing); the immediate full-lock trigger
-- (journal_entries_full_lock) still refuses a year closing entry into a year that was already locked,
-- and journal_entries_closing_ref ties the entry to the transaction of its closing row.
CREATE OR REPLACE FUNCTION app.check_journal_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_entry uuid;
  v_adm uuid;
  v_count int;
  v_sum numeric;
  v_vat_lines int;
  v_date date;
  v_vat_date date;
  v_year_close boolean;
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN
    v_entry := NEW.id; v_adm := NEW.administration_id;
  ELSE
    v_entry := NEW.entry_id; v_adm := NEW.administration_id;
  END IF;

  SELECT count(*), coalesce(sum(l.amount_cents), 0), count(*) FILTER (WHERE l.vat_rubric IS NOT NULL)
    INTO v_count, v_sum, v_vat_lines
    FROM journal_lines l WHERE l.administration_id = v_adm AND l.entry_id = v_entry;

  IF v_count < 2 THEN
    RAISE EXCEPTION 'Journal entry % needs at least two lines (has %)', v_entry, v_count USING ERRCODE = 'check_violation';
  END IF;
  IF v_sum <> 0 THEN
    RAISE EXCEPTION 'Journal entry % is not balanced (difference % cents)', v_entry, v_sum USING ERRCODE = 'check_violation';
  END IF;
  SELECT e.date, e.vat_date, e.fiscal_year_closing_id IS NOT NULL INTO v_date, v_vat_date, v_year_close FROM journal_entries e WHERE e.administration_id = v_adm AND e.id = v_entry;
  IF NOT v_year_close AND EXISTS (SELECT 1 FROM period_locks p
             WHERE p.administration_id = v_adm AND p.kind = 'full' AND v_date BETWEEN p.start_date AND p.end_date) THEN
    RAISE EXCEPTION 'Period of % is closed', v_date USING ERRCODE = 'check_violation';
  END IF;
  -- An entry with VAT lines may not land in a closed VAT period through its VAT date either:
  -- a full lock closes the VAT of that period too.
  IF v_vat_lines > 0 AND EXISTS (SELECT 1 FROM period_locks p
               WHERE p.administration_id = v_adm AND p.kind IN ('vat', 'full')
                 AND v_vat_date BETWEEN p.start_date AND p.end_date) THEN
    RAISE EXCEPTION 'VAT period of % is closed', v_vat_date USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint

-- ===== Memoriaal: a posted manual entry is immutable =====
CREATE FUNCTION app.check_manual_entry_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'A manual entry starts as draft' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'posted' THEN
    RAISE EXCEPTION 'Posted manual entry % cannot be %', OLD.id, CASE WHEN TG_OP = 'DELETE' THEN 'deleted' ELSE 'changed' END
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.administration_id IS DISTINCT FROM OLD.administration_id THEN
    RAISE EXCEPTION 'Identity of a manual entry cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER manual_entries_change BEFORE INSERT OR UPDATE OR DELETE ON manual_entries
  FOR EACH ROW EXECUTE FUNCTION app.check_manual_entry_change();
--> statement-breakpoint

-- ===== Memoriaal: a posted manual entry has exactly one journal entry that matches its lines =====
CREATE FUNCTION app.check_manual_entry_booked(p_administration_id uuid, p_id uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_me manual_entries%ROWTYPE;
  v_entries int;
  v_entry journal_entries%ROWTYPE;
  v_mismatch int;
BEGIN
  SELECT * INTO v_me FROM manual_entries WHERE administration_id = p_administration_id AND id = p_id;
  IF NOT FOUND THEN
    -- A draft deleted later in the same transaction; a journal entry cannot refer to it (foreign key).
    RETURN;
  END IF;
  SELECT count(*) INTO v_entries FROM journal_entries e
   WHERE e.administration_id = p_administration_id AND e.manual_entry_id = p_id AND e.reverses_entry_id IS NULL;
  IF v_me.status = 'draft' THEN
    IF v_entries <> 0 THEN
      RAISE EXCEPTION 'A draft manual entry % has no journal entry', p_id USING ERRCODE = 'check_violation';
    END IF;
    RETURN;
  END IF;
  IF v_entries <> 1 THEN
    RAISE EXCEPTION 'Posted manual entry % needs exactly one journal entry (has %)', p_id, v_entries USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v_entry FROM journal_entries e
   WHERE e.administration_id = p_administration_id AND e.manual_entry_id = p_id AND e.reverses_entry_id IS NULL;
  IF v_entry.source_type <> 'manual' OR v_entry.date <> v_me.date THEN
    RAISE EXCEPTION 'Journal entry of manual entry % does not match it', p_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO v_mismatch FROM (
    SELECT l.line_no AS jl_no, m.line_no AS m_no
      FROM (SELECT * FROM journal_lines WHERE administration_id = p_administration_id AND entry_id = v_entry.id) l
      FULL JOIN (SELECT t.ord::int AS line_no,
                        (t.x->>'ledgerAccountId')::uuid AS ledger_account_id,
                        (t.x->>'amountCents')::bigint AS amount_cents,
                        (t.x->>'vatCodeId')::uuid AS vat_code_id,
                        (t.x->>'salesInvoiceId')::uuid AS sales_invoice_id,
                        (t.x->>'purchaseDocumentId')::uuid AS purchase_document_id
                   FROM jsonb_array_elements(v_me.lines) WITH ORDINALITY AS t(x, ord)) m
        ON m.line_no = l.line_no
     WHERE (l.ledger_account_id, l.amount_cents, l.vat_code_id, l.sales_invoice_id, l.purchase_document_id)
           IS DISTINCT FROM (m.ledger_account_id, m.amount_cents, m.vat_code_id, m.sales_invoice_id, m.purchase_document_id)) z;
  IF v_mismatch > 0 THEN
    RAISE EXCEPTION 'Journal entry of manual entry % does not match its lines', p_id USING ERRCODE = 'check_violation';
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION app.check_manual_entry_booked_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'manual_entries' THEN
    PERFORM app.check_manual_entry_booked(NEW.administration_id, NEW.id);
  ELSE
    PERFORM app.check_manual_entry_booked(NEW.administration_id, NEW.manual_entry_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER manual_entries_booked AFTER INSERT OR UPDATE ON manual_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_manual_entry_booked_trigger();
CREATE CONSTRAINT TRIGGER journal_entries_manual_entry AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.manual_entry_id IS NOT NULL) EXECUTE FUNCTION app.check_manual_entry_booked_trigger();
