-- Phase 6: XAF import (PLAN.md 5.6, fase 6). The table ledger_imports and the journal reference come
-- from 0005; this adds the rules. Runs as frugalbird_owner.
--
-- 1. An import is one transaction: its entries, and the imported sales invoices and purchase
--    documents (open items), can only be created in the transaction that created the import row.
-- 2. Imported history is read-only: no other entry may be dated (or VAT-dated) inside an imported
--    period, except the year close (fiscal_year_closings), which brings the result to equity.
-- 3. An imported document is final or booked without its own journal entry (the checks of 0002 and
--    0003 already skip is_imported); here it is tied to its import, and the import checks at commit
--    that it has its entries and that every imported document is an open item in them.

ALTER TABLE "ledger_imports" ADD COLUMN "created_xact" bigint DEFAULT (pg_current_xact_id()::text)::bigint NOT NULL;
--> statement-breakpoint
ALTER TABLE "sales_invoices" ADD COLUMN "ledger_import_id" uuid;
ALTER TABLE "sales_invoices" ADD CONSTRAINT "sales_invoices_ledger_import_fk" FOREIGN KEY ("administration_id","ledger_import_id") REFERENCES "ledger_imports"("administration_id","id");
ALTER TABLE "sales_invoices" ADD CONSTRAINT "sales_invoices_imported_check" CHECK (
	("is_imported" = ("ledger_import_id" is not null)) and (not "is_imported" or ("status" = 'final' and "kind" = 'invoice')));
CREATE INDEX "sales_invoices_ledger_import_idx" ON "sales_invoices" ("administration_id", "ledger_import_id") WHERE "ledger_import_id" IS NOT NULL;
ALTER TABLE "purchase_documents" ADD COLUMN "ledger_import_id" uuid;
ALTER TABLE "purchase_documents" ADD CONSTRAINT "purchase_documents_ledger_import_fk" FOREIGN KEY ("administration_id","ledger_import_id") REFERENCES "ledger_imports"("administration_id","id");
ALTER TABLE "purchase_documents" ADD CONSTRAINT "purchase_documents_imported_check" CHECK (
	("is_imported" = ("ledger_import_id" is not null)) and (not "is_imported" or "status" = 'booked'));
CREATE INDEX "purchase_documents_ledger_import_idx" ON "purchase_documents" ("administration_id", "ledger_import_id") WHERE "ledger_import_id" IS NOT NULL;
--> statement-breakpoint

-- ===== Was the import created in the current transaction? =====
CREATE FUNCTION app.ledger_import_in_this_transaction(p_administration_id uuid, p_ledger_import_id uuid) RETURNS boolean
  LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM ledger_imports li
                  WHERE li.administration_id = p_administration_id AND li.id = p_ledger_import_id
                    AND li.created_xact = (pg_current_xact_id()::text)::bigint)
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.ledger_import_in_this_transaction(uuid, uuid) TO frugalbird_app;
--> statement-breakpoint

-- ===== The import row: from a ledger file, created under the period guard =====
CREATE FUNCTION app.check_ledger_import_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.assert_own_administration(NEW.administration_id);
  -- Exclusive period guard (as closing does): no booking runs while the import checks the period.
  PERFORM pg_advisory_xact_lock(app.period_guard_key(NEW.administration_id));
  IF NOT EXISTS (SELECT 1 FROM documents d WHERE d.administration_id = NEW.administration_id AND d.id = NEW.document_id AND d.kind = 'ledger_file') THEN
    RAISE EXCEPTION 'A ledger import needs a document of kind ledger_file' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.created_xact IS DISTINCT FROM (pg_current_xact_id()::text)::bigint THEN
    RAISE EXCEPTION 'created_xact of a ledger import is set by the database' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM journal_entries e WHERE e.administration_id = NEW.administration_id
               AND (e.date <= NEW.period_end OR e.vat_date <= NEW.period_end)) THEN
    RAISE EXCEPTION 'Ledger import of % refused: there are journal entries on or before %', NEW.fiscal_year, NEW.period_end
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER ledger_imports_insert BEFORE INSERT ON ledger_imports
  FOR EACH ROW EXECUTE FUNCTION app.check_ledger_import_insert();
CREATE TRIGGER ledger_imports_immutable BEFORE UPDATE OR DELETE ON ledger_imports
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();
--> statement-breakpoint

-- ===== Journal entries: imported entries only by their import; imported periods are read-only =====
CREATE FUNCTION app.check_ledger_import_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ledger_import_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM ledger_imports li
                    WHERE li.administration_id = NEW.administration_id AND li.id = NEW.ledger_import_id
                      AND li.created_xact = (pg_current_xact_id()::text)::bigint
                      AND NEW.date BETWEEN li.period_start AND li.period_end
                      AND NEW.vat_date BETWEEN li.period_start AND li.period_end) THEN
      RAISE EXCEPTION 'Entries of a ledger import are only created by that import, inside its period' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.reverses_entry_id IS NOT NULL THEN
      RAISE EXCEPTION 'Imported entries cannot be reversed' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.source_type <> 'year_close' AND EXISTS (
       SELECT 1 FROM ledger_imports li
        WHERE li.administration_id = NEW.administration_id
          AND (NEW.date BETWEEN li.period_start AND li.period_end OR NEW.vat_date BETWEEN li.period_start AND li.period_end)) THEN
    RAISE EXCEPTION 'Period of % is closed: it holds imported ledger history', NEW.date USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Runs after journal_entries_full_lock (alphabetical), which takes the shared period guard first.
CREATE TRIGGER journal_entries_ledger_import BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION app.check_ledger_import_entry();
--> statement-breakpoint

-- ===== Imported documents only together with their import =====
CREATE FUNCTION app.check_imported_document_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.is_imported AND NOT app.ledger_import_in_this_transaction(NEW.administration_id, NEW.ledger_import_id) THEN
    RAISE EXCEPTION 'Imported documents are only created by their ledger import' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER sales_invoices_imported BEFORE INSERT ON sales_invoices
  FOR EACH ROW EXECUTE FUNCTION app.check_imported_document_insert();
CREATE TRIGGER purchase_documents_imported BEFORE INSERT ON purchase_documents
  FOR EACH ROW EXECUTE FUNCTION app.check_imported_document_insert();
--> statement-breakpoint

-- ===== At commit: the import has its entries, and each imported document is open in them =====
CREATE FUNCTION app.check_ledger_import_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_entries int;
  v_opening int;
  v_bad int;
BEGIN
  SELECT count(*) FILTER (WHERE e.source_type = 'ledger_import'), count(*) FILTER (WHERE e.source_type = 'opening_balance')
    INTO v_entries, v_opening
    FROM journal_entries e WHERE e.administration_id = NEW.administration_id AND e.ledger_import_id = NEW.id;
  IF v_entries <> NEW.entry_count OR v_opening > 1 THEN
    RAISE EXCEPTION 'Ledger import % has % entries and % opening entries, expected % and at most 1', NEW.id, v_entries, v_opening, NEW.entry_count
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO v_bad FROM sales_invoices s
   WHERE s.administration_id = NEW.administration_id AND s.ledger_import_id = NEW.id
     AND coalesce((SELECT sum(l.amount_cents) FROM journal_lines l
                     JOIN journal_entries e ON e.administration_id = l.administration_id AND e.id = l.entry_id
                     JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
                    WHERE l.administration_id = s.administration_id AND l.sales_invoice_id = s.id
                      AND e.ledger_import_id = NEW.id AND a.system_role = 'debtors'), 0) = 0;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'An imported sales invoice of ledger import % is not open in its entries', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO v_bad FROM purchase_documents d
   WHERE d.administration_id = NEW.administration_id AND d.ledger_import_id = NEW.id
     AND coalesce((SELECT sum(l.amount_cents) FROM journal_lines l
                     JOIN journal_entries e ON e.administration_id = l.administration_id AND e.id = l.entry_id
                     JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
                    WHERE l.administration_id = d.administration_id AND l.purchase_document_id = d.id
                      AND e.ledger_import_id = NEW.id AND a.system_role = 'creditors'), 0) = 0;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'An imported purchase document of ledger import % is not open in its entries', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_imports_complete AFTER INSERT ON ledger_imports
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_ledger_import_complete();
