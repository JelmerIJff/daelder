-- Phase 6: XAF import, fixes after review (docs/beslissingen.md B50 and on). Runs as frugalbird_owner.
--
-- 1. The read-only rule for imported history exempted every entry with source_type 'year_close', and
--    0005/0006 allow such an entry without a closing row. Only a real year close (an entry that
--    refers to a fiscal_year_closings row, which 0006 ties to the closing transaction) is exempt now.
-- 2. One import per administration in the database, not only in the service (B35-B37): a second
--    import, of any year, is refused.
-- 3. "Created in this transaction" also requires the row to have been inserted by this transaction
--    (xmin), not only a matching created_xact: after a restore into a new cluster the transaction
--    counter starts again, so a stored created_xact can come round once more.

CREATE OR REPLACE FUNCTION app.ledger_import_in_this_transaction(p_administration_id uuid, p_ledger_import_id uuid) RETURNS boolean
  LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM ledger_imports li
                  WHERE li.administration_id = p_administration_id AND li.id = p_ledger_import_id
                    AND li.created_xact = (pg_current_xact_id()::text)::bigint
                    AND li.xmin = pg_current_xact_id()::xid)
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app.check_ledger_import_insert() RETURNS trigger LANGUAGE plpgsql AS $$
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
  -- Only a real year close is exempt: one that refers to its fiscal_year_closings row.
  IF NOT (NEW.source_type = 'year_close' AND NEW.fiscal_year_closing_id IS NOT NULL) AND EXISTS (
       SELECT 1 FROM ledger_imports li
        WHERE li.administration_id = NEW.administration_id
          AND (NEW.date BETWEEN li.period_start AND li.period_end OR NEW.vat_date BETWEEN li.period_start AND li.period_end)) THEN
    RAISE EXCEPTION 'Period of % is closed: it holds imported ledger history', NEW.date USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
