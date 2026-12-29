-- Start with a typed opening balance and open invoices (issue #36, B198-B206): a second source next to the auditfile. It
-- uses the same row in ledger_imports, so an administration still starts once, in one transaction, and what came in is
-- just as fixed. Nothing changes for an auditfile: its branch in every function is as it was.

-- ===== The start as a ledger import of its own format =====
ALTER TABLE ledger_imports DROP CONSTRAINT ledger_imports_format_check;
--> statement-breakpoint
ALTER TABLE ledger_imports ADD CONSTRAINT ledger_imports_format_check CHECK (format IN ('xaf_3_2', 'xaf_4_0', 'opening_balance'));
--> statement-breakpoint
ALTER TABLE ledger_imports ALTER COLUMN document_id DROP NOT NULL;
--> statement-breakpoint
-- The period of a start is the calendar year before it: that year is not kept in Daelder, and has no entries.
ALTER TABLE ledger_imports ADD CONSTRAINT ledger_imports_source_check CHECK (
	(format = 'opening_balance') = (document_id IS NULL)
	AND (format <> 'opening_balance' OR (entry_count = 0 AND period_start = make_date(fiscal_year, 1, 1) AND period_end = make_date(fiscal_year, 12, 31))));
--> statement-breakpoint

-- ===== Starting =====
CREATE OR REPLACE FUNCTION app.check_ledger_import_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.assert_own_administration(NEW.administration_id);
  -- Exclusive period guard (as closing does): no booking runs while the import checks the period.
  PERFORM pg_advisory_xact_lock(app.period_guard_key(NEW.administration_id));
  IF NEW.format <> 'opening_balance' AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.administration_id = NEW.administration_id AND d.id = NEW.document_id AND d.kind = 'ledger_file') THEN
    RAISE EXCEPTION 'A ledger import needs a document of kind ledger_file' USING ERRCODE = 'check_violation';
  END IF;
  -- The balance of a year that is not over is not final.
  IF NEW.format = 'opening_balance' AND NEW.period_end >= (now() AT TIME ZONE 'Europe/Amsterdam')::date THEN
    RAISE EXCEPTION 'Opening balance refused: % is not over', NEW.fiscal_year USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.created_xact IS DISTINCT FROM (pg_current_xact_id()::text)::bigint THEN
    RAISE EXCEPTION 'created_xact of a ledger import is set by the database' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM ledger_imports li WHERE li.administration_id = NEW.administration_id AND li.id <> NEW.id) THEN
    RAISE EXCEPTION 'Ledger import of % refused: the administration already has a ledger import', NEW.fiscal_year
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM journal_entries e WHERE e.administration_id = NEW.administration_id
               AND (e.date <= NEW.period_end OR e.vat_date <= NEW.period_end)) THEN
    RAISE EXCEPTION 'Ledger import of % refused: there are journal entries on or before %', NEW.fiscal_year, NEW.period_end
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- An auditfile holds its entries inside its period. A start has one entry, on the first day after it, and nothing may
-- ever be booked before that day: the opening balance would no longer be the balance of the day before.
CREATE OR REPLACE FUNCTION app.check_ledger_import_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ledger_import_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM ledger_imports li
                    WHERE li.administration_id = NEW.administration_id AND li.id = NEW.ledger_import_id
                      AND li.created_xact = (pg_current_xact_id()::text)::bigint
                      AND li.xmin = pg_current_xact_id()::xid
                      AND CASE WHEN li.format = 'opening_balance'
                               THEN NEW.source_type = 'opening_balance' AND NEW.date = li.period_end + 1 AND NEW.vat_date = li.period_end + 1
                               ELSE NEW.date BETWEEN li.period_start AND li.period_end AND NEW.vat_date BETWEEN li.period_start AND li.period_end END) THEN
      RAISE EXCEPTION 'Entries of a ledger import are only created by that import, inside its period' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.reverses_entry_id IS NOT NULL THEN
      RAISE EXCEPTION 'Imported entries cannot be reversed' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM ledger_imports li WHERE li.administration_id = NEW.administration_id AND li.format = 'opening_balance'
               AND NEW.date <= li.period_end) THEN
    RAISE EXCEPTION 'Date % lies before the opening balance', NEW.date USING ERRCODE = 'check_violation';
  END IF;
  -- A service delivered before the start and invoiced after it: its VAT belongs in a return of the previous software.
  IF EXISTS (SELECT 1 FROM ledger_imports li WHERE li.administration_id = NEW.administration_id AND li.format = 'opening_balance'
               AND NEW.vat_date <= li.period_end) THEN
    RAISE EXCEPTION 'VAT date % lies before the opening balance', NEW.vat_date USING ERRCODE = 'check_violation';
  END IF;
  -- Not as an ordinary entry that says it reverses the start either: a correction is a memoriaal of its own.
  IF NEW.reverses_entry_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM journal_entries e JOIN ledger_imports li ON li.administration_id = e.administration_id AND li.id = e.ledger_import_id
        WHERE e.administration_id = NEW.administration_id AND e.id = NEW.reverses_entry_id AND li.format = 'opening_balance') THEN
    RAISE EXCEPTION 'An opening balance cannot be reversed' USING ERRCODE = 'check_violation';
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

-- ===== Complete at commit =====
-- Next to check_ledger_import_complete, which also runs (no other entries, no item that is not open). Here: exactly one
-- opening entry; only the balance sheet; nothing on the accounts and rubrics of a VAT return, so the first return has
-- only its own quarter (B38); and every open item is a document of this start, open for more than 0 and at most its
-- total, from before the start.
CREATE FUNCTION app.check_opening_balance_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_entry uuid;
  v_count int;
BEGIN
  SELECT count(*), min(e.id::text)::uuid INTO v_count, v_entry FROM journal_entries e WHERE e.administration_id = NEW.administration_id AND e.ledger_import_id = NEW.id;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'Opening balance % has % entries, expected 1', NEW.id, v_count USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO v_count FROM journal_lines l
    JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
   WHERE l.administration_id = NEW.administration_id AND l.entry_id = v_entry
     AND (a.type NOT IN ('asset', 'liability', 'equity') OR a.closes_at_year_end OR a.system_role IN ('vat_payable', 'vat_receivable')
          OR l.vat_code_id IS NOT NULL OR l.vat_rubric IS NOT NULL OR l.vat_component IS NOT NULL);
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Opening balance % has % lines that do not belong on it', NEW.id, v_count USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO v_count FROM journal_lines l
    JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
    LEFT JOIN sales_invoices s ON s.administration_id = l.administration_id AND s.id = l.sales_invoice_id
    LEFT JOIN purchase_documents d ON d.administration_id = l.administration_id AND d.id = l.purchase_document_id
   WHERE l.administration_id = NEW.administration_id AND l.entry_id = v_entry
     AND ((l.sales_invoice_id IS NOT NULL AND (s.ledger_import_id IS DISTINCT FROM NEW.id OR a.system_role IS DISTINCT FROM 'debtors'))
       OR (l.purchase_document_id IS NOT NULL AND (d.ledger_import_id IS DISTINCT FROM NEW.id OR a.system_role IS DISTINCT FROM 'creditors')));
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Opening balance % has % lines for a document that is not its open item', NEW.id, v_count USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO v_count FROM (
      SELECT s.invoice_date, s.total_cents,
             (SELECT coalesce(sum(l.amount_cents), 0) FROM journal_lines l WHERE l.administration_id = s.administration_id AND l.entry_id = v_entry AND l.sales_invoice_id = s.id) AS open_cents
        FROM sales_invoices s WHERE s.administration_id = NEW.administration_id AND s.ledger_import_id = NEW.id
      UNION ALL
      SELECT d.invoice_date, d.total_cents,
             (SELECT coalesce(-sum(l.amount_cents), 0) FROM journal_lines l WHERE l.administration_id = d.administration_id AND l.entry_id = v_entry AND l.purchase_document_id = d.id)
        FROM purchase_documents d WHERE d.administration_id = NEW.administration_id AND d.ledger_import_id = NEW.id) i
   WHERE i.open_cents <= 0 OR i.open_cents > i.total_cents OR i.invoice_date > NEW.period_end;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'Opening balance % has % documents whose open amount or date is wrong', NEW.id, v_count USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_imports_opening_complete AFTER INSERT ON ledger_imports DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.format = 'opening_balance') EXECUTE FUNCTION app.check_opening_balance_complete();
