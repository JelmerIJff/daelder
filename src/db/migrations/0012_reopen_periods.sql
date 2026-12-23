-- Reopening a closed fiscal year or VAT quarter (docs/voorstel-heropenen.md). Only the owner role can do it, with
-- scripts/reopen.ts. Nothing is deleted and no posted entry changes:
-- - the lock gets released_at and no longer counts; the closing row gets reopened_at, who and why;
-- - the closing entry is reversed on its own date, in the same transaction, with a reference to the closing
--   row (so reports keep leaving it out of the result);
-- - closing again makes a new closing row, entry and lock: uniqueness now covers only rows that still count.

ALTER TABLE "period_locks" ADD COLUMN "released_at" timestamp with time zone, ADD COLUMN "released_by_user_id" text;
ALTER TABLE "vat_returns" ADD COLUMN "reopened_at" timestamp with time zone, ADD COLUMN "reopened_by_user_id" text, ADD COLUMN "reopen_reason" text;
ALTER TABLE "fiscal_year_closings" ADD COLUMN "reopened_at" timestamp with time zone, ADD COLUMN "reopened_by_user_id" text, ADD COLUMN "reopen_reason" text;
--> statement-breakpoint
ALTER TABLE "period_locks" ADD CONSTRAINT "period_locks_released_check" CHECK (("released_at" IS NULL) = ("released_by_user_id" IS NULL));
ALTER TABLE "vat_returns" ADD CONSTRAINT "vat_returns_reopened_check" CHECK (
	("reopened_at" IS NULL) = ("reopened_by_user_id" IS NULL) AND ("reopened_at" IS NULL) = ("reopen_reason" IS NULL)
	AND ("reopen_reason" IS NULL OR length(btrim("reopen_reason")) BETWEEN 1 AND 500));
ALTER TABLE "fiscal_year_closings" ADD CONSTRAINT "fiscal_year_closings_reopened_check" CHECK (
	("reopened_at" IS NULL) = ("reopened_by_user_id" IS NULL) AND ("reopened_at" IS NULL) = ("reopen_reason" IS NULL)
	AND ("reopen_reason" IS NULL OR length(btrim("reopen_reason")) BETWEEN 1 AND 500));
--> statement-breakpoint

-- ===== Uniqueness of what still counts =====
ALTER TABLE "period_locks" DROP CONSTRAINT "period_locks_no_overlap";
ALTER TABLE "period_locks" ADD CONSTRAINT "period_locks_no_overlap"
  EXCLUDE USING gist (administration_id WITH =, kind WITH =, daterange(start_date, end_date, '[]') WITH &&) WHERE (released_at IS NULL);
ALTER TABLE "vat_returns" DROP CONSTRAINT "vat_returns_period_key";
CREATE UNIQUE INDEX "vat_returns_period_key" ON "vat_returns" ("administration_id", "period_start") WHERE "reopened_at" IS NULL;
ALTER TABLE "fiscal_year_closings" DROP CONSTRAINT "fiscal_year_closings_year_key";
CREATE UNIQUE INDEX "fiscal_year_closings_year_key" ON "fiscal_year_closings" ("administration_id", "year") WHERE "reopened_at" IS NULL;
-- One closing entry per closing row; its single reversal is covered by journal_entries_reverses_entry_id_key.
DROP INDEX "journal_entries_vat_return_key";
CREATE UNIQUE INDEX "journal_entries_vat_return_key" ON "journal_entries" ("administration_id", "vat_return_id") WHERE "vat_return_id" IS NOT NULL AND "reverses_entry_id" IS NULL;
DROP INDEX "journal_entries_fiscal_year_closing_key";
CREATE UNIQUE INDEX "journal_entries_fiscal_year_closing_key" ON "journal_entries" ("administration_id", "fiscal_year_closing_id") WHERE "fiscal_year_closing_id" IS NOT NULL AND "reverses_entry_id" IS NULL;
--> statement-breakpoint

-- ===== Who may reopen: the owner of the table, once, and nothing else changes =====
CREATE FUNCTION app.assert_table_owner(p_table oid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = p_table AND pg_get_userbyid(c.relowner) = current_user) THEN
    RAISE EXCEPTION 'Only the owner role can reopen a closed period' USING ERRCODE = 'insufficient_privilege';
  END IF;
END $$;
--> statement-breakpoint
-- released_at and reopened_at are always the time of the transaction, so a lock and its closing row match.
CREATE FUNCTION app.check_period_lock_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c_released text[] := ARRAY['released_at', 'released_by_user_id'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.released_at IS NOT NULL THEN
      RAISE EXCEPTION 'A period lock cannot be created as released' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on period_locks is not allowed: rows are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.released_at IS NOT NULL OR NEW.released_at IS NULL OR (to_jsonb(NEW) - c_released) IS DISTINCT FROM (to_jsonb(OLD) - c_released) THEN
    RAISE EXCEPTION 'UPDATE on period_locks is not allowed: a lock can only be released, once' USING ERRCODE = 'restrict_violation';
  END IF;
  PERFORM app.assert_table_owner(TG_RELID);
  PERFORM pg_advisory_xact_lock(app.period_guard_key(NEW.administration_id));
  NEW.released_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER period_locks_immutable ON period_locks;
CREATE TRIGGER period_locks_change BEFORE INSERT OR UPDATE OR DELETE ON period_locks
  FOR EACH ROW EXECUTE FUNCTION app.check_period_lock_change();
--> statement-breakpoint
CREATE FUNCTION app.check_fiscal_year_closing_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c_reopened text[] := ARRAY['reopened_at', 'reopened_by_user_id', 'reopen_reason'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.reopened_at IS NOT NULL THEN
      RAISE EXCEPTION 'A fiscal year closing cannot be created as reopened' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on fiscal_year_closings is not allowed: rows are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.reopened_at IS NOT NULL OR NEW.reopened_at IS NULL OR (to_jsonb(NEW) - c_reopened) IS DISTINCT FROM (to_jsonb(OLD) - c_reopened) THEN
    RAISE EXCEPTION 'UPDATE on fiscal_year_closings is not allowed: a closing can only be reopened, once' USING ERRCODE = 'restrict_violation';
  END IF;
  PERFORM app.assert_table_owner(TG_RELID);
  PERFORM pg_advisory_xact_lock(app.period_guard_key(NEW.administration_id));
  IF EXISTS (SELECT 1 FROM ledger_imports li WHERE li.administration_id = NEW.administration_id
              AND daterange(li.period_start, li.period_end, '[]') && daterange(make_date(NEW.year, 1, 1), make_date(NEW.year, 12, 31), '[]')) THEN
    RAISE EXCEPTION 'Fiscal year % cannot be reopened: it holds imported ledger history', NEW.year USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM period_locks p WHERE p.administration_id = NEW.administration_id AND p.kind = 'full'
              AND p.released_at IS NULL AND p.end_date > make_date(NEW.year, 12, 31)) THEN
    RAISE EXCEPTION 'Fiscal year % cannot be reopened while a later year is closed', NEW.year USING ERRCODE = 'check_violation';
  END IF;
  NEW.reopened_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER fiscal_year_closings_immutable ON fiscal_year_closings;
CREATE TRIGGER fiscal_year_closings_change BEFORE INSERT OR UPDATE OR DELETE ON fiscal_year_closings
  FOR EACH ROW EXECUTE FUNCTION app.check_fiscal_year_closing_change();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.check_vat_return_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c_reopened text[] := ARRAY['reopened_at', 'reopened_by_user_id', 'reopen_reason'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.reopened_at IS NOT NULL THEN
      RAISE EXCEPTION 'A VAT return cannot be created as reopened' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on vat_returns is not allowed: rows are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.reopened_at IS NULL AND NEW.reopened_at IS NOT NULL THEN
    PERFORM app.assert_table_owner(TG_RELID);
    IF (to_jsonb(NEW) - c_reopened) IS DISTINCT FROM (to_jsonb(OLD) - c_reopened) THEN
      RAISE EXCEPTION 'A VAT return cannot be changed while it is reopened' USING ERRCODE = 'restrict_violation';
    END IF;
    PERFORM pg_advisory_xact_lock(app.period_guard_key(NEW.administration_id));
    IF OLD.filed_on IS NOT NULL THEN
      RAISE EXCEPTION 'A filed VAT return cannot be reopened' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM period_locks p WHERE p.administration_id = NEW.administration_id AND p.released_at IS NULL
                AND ((p.kind = 'vat' AND p.end_date > NEW.period_end) OR (p.kind = 'full' AND p.end_date >= NEW.period_start))) THEN
      RAISE EXCEPTION 'A VAT return cannot be reopened while a later quarter or its year is closed' USING ERRCODE = 'check_violation';
    END IF;
    NEW.reopened_at := now();
    RETURN NEW;
  END IF;
  IF OLD.reopened_at IS NOT NULL OR (to_jsonb(NEW) - 'filed_on') IS DISTINCT FROM (to_jsonb(OLD) - 'filed_on') THEN
    RAISE EXCEPTION 'A VAT return cannot be changed, only its filing date can be set once' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.filed_on IS NOT NULL AND NEW.filed_on IS DISTINCT FROM OLD.filed_on THEN
    RAISE EXCEPTION 'The filing date of a VAT return is already set' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER vat_returns_change ON vat_returns;
CREATE TRIGGER vat_returns_change BEFORE INSERT OR UPDATE OR DELETE ON vat_returns
  FOR EACH ROW EXECUTE FUNCTION app.check_vat_return_change();
--> statement-breakpoint

-- ===== The reversal of a closing entry: only in the transaction that reopens its closing row =====
-- "In this transaction" is xmin plus the transaction time (as B58), so it also holds after a restore. The
-- closing row must be written by the top-level transaction, not inside a savepoint. No other entry can reverse a
-- closing entry: that would also take the single reversal which reopening needs.
CREATE OR REPLACE FUNCTION app.check_closing_ref_same_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_xact bigint := (pg_current_xact_id()::text)::bigint;
  v_reversal boolean := false;
BEGIN
  -- Separate statements: PL/pgSQL resolves NEW fields per expression, and period_locks has no such columns.
  IF TG_TABLE_NAME = 'journal_entries' THEN
    v_reversal := NEW.reverses_entry_id IS NOT NULL;
    IF v_reversal AND EXISTS (
         SELECT 1 FROM journal_entries o WHERE o.administration_id = NEW.administration_id AND o.id = NEW.reverses_entry_id
            AND (o.vat_return_id IS DISTINCT FROM NEW.vat_return_id OR o.fiscal_year_closing_id IS DISTINCT FROM NEW.fiscal_year_closing_id)) THEN
      RAISE EXCEPTION 'A closing entry can only be reversed by reopening its period' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.vat_return_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM vat_returns r WHERE r.administration_id = NEW.administration_id AND r.id = NEW.vat_return_id
          AND r.xmin = pg_current_xact_id()::xid
          AND CASE WHEN v_reversal THEN r.reopened_at = now()
                   ELSE r.created_xact = v_xact AND r.reopened_at IS NULL END) THEN
    RAISE EXCEPTION 'A VAT closing entry or lock can only be made in the transaction of its VAT return' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_TABLE_NAME = 'journal_entries' THEN
    IF NEW.fiscal_year_closing_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM fiscal_year_closings c WHERE c.administration_id = NEW.administration_id AND c.id = NEW.fiscal_year_closing_id
            AND c.xmin = pg_current_xact_id()::xid
            AND CASE WHEN v_reversal THEN c.reopened_at = now()
                     ELSE c.created_xact = v_xact AND c.reopened_at IS NULL END) THEN
      RAISE EXCEPTION 'A year closing entry can only be made in the transaction of its fiscal year closing' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Imported history (0009): the reversal of a year closing entry never passes.
CREATE OR REPLACE FUNCTION app.check_ledger_import_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ledger_import_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM ledger_imports li
                    WHERE li.administration_id = NEW.administration_id AND li.id = NEW.ledger_import_id
                      AND li.created_xact = (pg_current_xact_id()::text)::bigint
                      AND li.xmin = pg_current_xact_id()::xid
                      AND NEW.date BETWEEN li.period_start AND li.period_end
                      AND NEW.vat_date BETWEEN li.period_start AND li.period_end) THEN
      RAISE EXCEPTION 'Entries of a ledger import are only created by that import, inside its period' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.reverses_entry_id IS NOT NULL THEN
      RAISE EXCEPTION 'Imported entries cannot be reversed' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- Only a real year close is exempt: one that refers to its fiscal_year_closings row and is no reversal.
  IF NOT (NEW.source_type = 'year_close' AND NEW.fiscal_year_closing_id IS NOT NULL AND NEW.reverses_entry_id IS NULL) AND EXISTS (
       SELECT 1 FROM ledger_imports li
        WHERE li.administration_id = NEW.administration_id
          AND (NEW.date BETWEEN li.period_start AND li.period_end OR NEW.vat_date BETWEEN li.period_start AND li.period_end)) THEN
    RAISE EXCEPTION 'Period of % is closed: it holds imported ledger history', NEW.date USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- ===== A released lock no longer refuses anything (0001 and 0008, otherwise unchanged) =====
CREATE OR REPLACE FUNCTION app.check_full_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.assert_own_administration(NEW.administration_id);
  PERFORM pg_advisory_xact_lock_shared(app.period_guard_key(NEW.administration_id));
  IF EXISTS (SELECT 1 FROM period_locks p
             WHERE p.administration_id = NEW.administration_id AND p.kind = 'full' AND p.released_at IS NULL
               AND NEW.date BETWEEN p.start_date AND p.end_date) THEN
    RAISE EXCEPTION 'Period of % is closed', NEW.date USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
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
  v_vat_return boolean;
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN
    v_entry := NEW.id; v_adm := NEW.administration_id;
  ELSE
    v_entry := NEW.entry_id; v_adm := NEW.administration_id;
  END IF;
  SELECT count(*), coalesce(sum(l.amount_cents), 0),
         count(*) FILTER (WHERE l.vat_rubric IS NOT NULL OR a.system_role IN ('vat_payable', 'vat_receivable'))
    INTO v_count, v_sum, v_vat_lines
    FROM journal_lines l
    JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
   WHERE l.administration_id = v_adm AND l.entry_id = v_entry;
  IF v_count < 2 THEN
    RAISE EXCEPTION 'Journal entry % needs at least two lines (has %)', v_entry, v_count USING ERRCODE = 'check_violation';
  END IF;
  IF v_sum <> 0 THEN
    RAISE EXCEPTION 'Journal entry % is not balanced (difference % cents)', v_entry, v_sum USING ERRCODE = 'check_violation';
  END IF;
  SELECT e.date, e.vat_date, e.fiscal_year_closing_id IS NOT NULL, e.vat_return_id IS NOT NULL
    INTO v_date, v_vat_date, v_year_close, v_vat_return
    FROM journal_entries e WHERE e.administration_id = v_adm AND e.id = v_entry;
  IF NOT v_year_close AND EXISTS (SELECT 1 FROM period_locks p
             WHERE p.administration_id = v_adm AND p.kind = 'full' AND p.released_at IS NULL AND v_date BETWEEN p.start_date AND p.end_date) THEN
    RAISE EXCEPTION 'Period of % is closed', v_date USING ERRCODE = 'check_violation';
  END IF;
  IF v_vat_lines > 0 AND NOT v_vat_return AND EXISTS (SELECT 1 FROM period_locks p
               WHERE p.administration_id = v_adm AND p.kind IN ('vat', 'full') AND p.released_at IS NULL
                 AND v_vat_date BETWEEN p.start_date AND p.end_date) THEN
    RAISE EXCEPTION 'VAT period of % is closed', v_vat_date USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint

-- ===== A reopened closing: its entry and the exact reversal, or no entry at all (checked at commit) =====
CREATE FUNCTION app.check_closing_reversed(p_administration_id uuid, p_vat_return_id uuid, p_fiscal_year_closing_id uuid, p_source_type text, p_date date) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_entries int;
  v_bad int;
  v_original uuid;
  v_reversal uuid;
  v_differences int;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE e.source_type <> p_source_type OR e.date <> p_date OR e.vat_date <> p_date)
    INTO v_entries, v_bad
    FROM journal_entries e
   WHERE e.administration_id = p_administration_id AND (e.vat_return_id = p_vat_return_id OR e.fiscal_year_closing_id = p_fiscal_year_closing_id);
  IF v_entries = 0 THEN
    RETURN;
  END IF;
  SELECT o.id, r.id INTO v_original, v_reversal
    FROM journal_entries o
    JOIN journal_entries r ON r.administration_id = o.administration_id AND r.reverses_entry_id = o.id
     AND (r.vat_return_id = p_vat_return_id OR r.fiscal_year_closing_id = p_fiscal_year_closing_id)
   WHERE o.administration_id = p_administration_id AND o.reverses_entry_id IS NULL
     AND (o.vat_return_id = p_vat_return_id OR o.fiscal_year_closing_id = p_fiscal_year_closing_id);
  SELECT count(*) INTO v_differences
    FROM (SELECT * FROM journal_lines l WHERE l.administration_id = p_administration_id AND l.entry_id = v_original) o
    FULL JOIN (SELECT * FROM journal_lines l WHERE l.administration_id = p_administration_id AND l.entry_id = v_reversal) r ON r.line_no = o.line_no
   WHERE (o.ledger_account_id, -o.amount_cents, o.vat_code_id, o.vat_rubric, o.vat_component, o.contact_id, o.sales_invoice_id, o.purchase_document_id)
      IS DISTINCT FROM (r.ledger_account_id, r.amount_cents, r.vat_code_id, r.vat_rubric, r.vat_component, r.contact_id, r.sales_invoice_id, r.purchase_document_id);
  IF v_entries <> 2 OR v_bad > 0 OR v_reversal IS NULL OR v_differences > 0 THEN
    RAISE EXCEPTION 'A reopened closing needs the exact reversal of its closing entry, on the same date' USING ERRCODE = 'check_violation';
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.check_vat_return(p_administration_id uuid, p_id uuid) RETURNS void LANGUAGE plpgsql AS $$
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
  IF v_r.reopened_at IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM period_locks p
                    WHERE p.administration_id = p_administration_id AND p.kind = 'vat' AND p.vat_return_id = p_id AND p.released_at = v_r.reopened_at) THEN
      RAISE EXCEPTION 'Reopening VAT return % needs the release of its lock', p_id USING ERRCODE = 'check_violation';
    END IF;
    PERFORM app.check_closing_reversed(p_administration_id, p_id, NULL, 'vat_return', v_r.period_end);
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM period_locks p
                  WHERE p.administration_id = p_administration_id AND p.released_at IS NULL AND p.kind = 'vat' AND p.vat_return_id = p_id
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
  -- After closing, the VAT accounts are 0 for the postings of the period (VAT transfers left out).
  SELECT count(*) INTO v_open FROM (
    SELECT a.id
      FROM journal_entries e
      JOIN journal_lines l ON l.administration_id = e.administration_id AND l.entry_id = e.id
      JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
     WHERE e.administration_id = p_administration_id AND a.system_role IN ('vat_payable', 'vat_receivable')
       AND e.vat_date BETWEEN v_r.period_start AND v_r.period_end
       AND NOT app.is_vat_transfer(p_administration_id, e.id)
     GROUP BY a.id HAVING sum(l.amount_cents) <> 0) z;
  IF v_open > 0 THEN
    RAISE EXCEPTION 'After the closing of VAT return % the VAT accounts are not 0 for its period', p_id USING ERRCODE = 'check_violation';
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.check_fiscal_year_closing(p_administration_id uuid, p_id uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_c fiscal_year_closings%ROWTYPE;
  v_end date;
  v_entries int;
  v_bad int;
  v_open int;
  v_other int;
BEGIN
  SELECT * INTO v_c FROM fiscal_year_closings WHERE administration_id = p_administration_id AND id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Fiscal year closing % not found', p_id USING ERRCODE = 'check_violation';
  END IF;
  v_end := make_date(v_c.year, 12, 31);
  IF v_c.reopened_at IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM period_locks p
                    WHERE p.administration_id = p_administration_id AND p.kind = 'full' AND p.released_at = v_c.reopened_at
                      AND p.start_date = make_date(v_c.year, 1, 1) AND p.end_date = v_end) THEN
      RAISE EXCEPTION 'Reopening the year closing of % needs the release of its lock', v_c.year USING ERRCODE = 'check_violation';
    END IF;
    PERFORM app.check_closing_reversed(p_administration_id, NULL, p_id, 'year_close', v_end);
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM period_locks p
                  WHERE p.administration_id = p_administration_id AND p.released_at IS NULL AND p.kind = 'full'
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
  -- The closing entry only moves the result and the private accounts to equity: no line on an asset or
  -- liability account (X-N1, B62). Otherwise a raw closing entry could change balances in a closed or
  -- imported year, since it is the one entry that passes the full lock.
  SELECT count(*) INTO v_other
    FROM journal_entries e
    JOIN journal_lines l ON l.administration_id = e.administration_id AND l.entry_id = e.id
    JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
   WHERE e.administration_id = p_administration_id AND e.fiscal_year_closing_id = p_id
     AND a.type NOT IN ('revenue', 'expense', 'equity');
  IF v_other > 0 THEN
    RAISE EXCEPTION 'The year closing entry of % may only have lines on revenue, expense and equity accounts', v_c.year USING ERRCODE = 'check_violation';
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

CREATE FUNCTION app.check_period_lock_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (CASE WHEN NEW.kind = 'vat' THEN
            EXISTS (SELECT 1 FROM vat_returns r WHERE r.administration_id = NEW.administration_id AND r.id = NEW.vat_return_id AND r.reopened_at = NEW.released_at)
          ELSE
            EXISTS (SELECT 1 FROM fiscal_year_closings c WHERE c.administration_id = NEW.administration_id AND c.reopened_at = NEW.released_at
                       AND make_date(c.year, 1, 1) = NEW.start_date AND make_date(c.year, 12, 31) = NEW.end_date) END) THEN
    RAISE EXCEPTION 'A period lock can only be released together with its closing' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER period_locks_released AFTER UPDATE ON period_locks
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_period_lock_release();
CREATE CONSTRAINT TRIGGER vat_returns_reopened AFTER UPDATE ON vat_returns
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.reopened_at IS NOT NULL) EXECUTE FUNCTION app.check_vat_return_trigger();
CREATE CONSTRAINT TRIGGER fiscal_year_closings_reopened AFTER UPDATE ON fiscal_year_closings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.reopened_at IS NOT NULL) EXECUTE FUNCTION app.check_fiscal_year_closing_trigger();
