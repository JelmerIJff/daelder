-- The day from which an administration files no VAT return any more (B270), for example with the small businesses scheme.
-- Nothing changes for an administration without that day, so the migration touches no row that is there.
--
-- 1. administrations.vat_exempt_from: the first day of a quarter, only with returns per quarter.
-- 2. From that day on no entry has VAT, except for what still belongs to a return of before it: the closing entry of a
--    return or supplement, a correction on a closed quarter, and a transfer between the VAT accounts.
-- 3. No return is closed over a quarter from that day on. A supplement over an earlier one still is.
-- 4. A fiscal year can then be closed without a return over its last quarters. Corrections made after that get their VAT
--    date in the first quarter after the closed years.

ALTER TABLE administrations ADD COLUMN vat_exempt_from date;
--> statement-breakpoint
ALTER TABLE administrations ADD CONSTRAINT administrations_vat_exempt_from_check
  CHECK (vat_exempt_from IS NULL OR (vat_period = 'quarter' AND extract(day FROM vat_exempt_from) = 1 AND extract(month FROM vat_exempt_from) IN (1, 4, 7, 10)));
--> statement-breakpoint

-- ===== Entries with VAT =====
-- Whether an entry has VAT that no return takes along any more after that day.
CREATE FUNCTION app.has_vat_without_return(p_administration_id uuid, p_entry_id uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM journal_lines l
                   JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
                  WHERE l.administration_id = p_administration_id AND l.entry_id = p_entry_id
                    AND (l.vat_rubric IS NOT NULL OR a.system_role IN ('vat_payable', 'vat_receivable')))
     AND NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.administration_id = p_administration_id AND e.id = p_entry_id AND e.vat_return_id IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM vat_corrections c WHERE c.administration_id = p_administration_id AND c.entry_id = p_entry_id)
     AND NOT app.is_vat_transfer(p_administration_id, p_entry_id)
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.has_vat_without_return(uuid, uuid) TO frugalbird_app;
--> statement-breakpoint

-- Whether the entries with VAT from a day on leave anything for a return. They do not when every rubric and both VAT
-- accounts come to nothing over all of them together: a purchase with its reversal, or an invoice with its credit note.
-- The app computes the same (documentWithVatLeft in src/core/vat-period.ts).
CREATE FUNCTION app.has_vat_left_from(p_administration_id uuid, p_from date) RETURNS boolean LANGUAGE sql STABLE AS $$
  WITH entries AS MATERIALIZED (
    SELECT e.id FROM journal_entries e
     WHERE e.administration_id = p_administration_id AND e.vat_date >= p_from AND app.has_vat_without_return(p_administration_id, e.id)
  ), lines AS MATERIALIZED (
    SELECT l.vat_rubric, l.vat_component, a.system_role, l.amount_cents
      FROM entries e
      JOIN journal_lines l ON l.administration_id = p_administration_id AND l.entry_id = e.id
      JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
  )
  SELECT EXISTS (SELECT 1 FROM lines WHERE vat_rubric IS NOT NULL GROUP BY vat_rubric, vat_component HAVING sum(amount_cents) <> 0)
      OR EXISTS (SELECT 1 FROM lines WHERE system_role IN ('vat_payable', 'vat_receivable') GROUP BY system_role HAVING sum(amount_cents) <> 0)
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.has_vat_left_from(uuid, date) TO frugalbird_app;
--> statement-breakpoint

-- At the end of the transaction, when the row that makes an entry a correction is there. On every line, because a line
-- added later can make an entry with VAT of a transfer. The entry took the period guard when it was inserted, in this
-- same transaction, so the day cannot change in between.
CREATE FUNCTION app.check_line_without_return() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_from date;
BEGIN
  SELECT a.vat_exempt_from INTO v_from FROM administrations a WHERE a.id = NEW.administration_id;
  IF v_from IS NOT NULL
     AND EXISTS (SELECT 1 FROM journal_entries e WHERE e.administration_id = NEW.administration_id AND e.id = NEW.entry_id AND e.vat_date >= v_from)
     AND app.has_vat_without_return(NEW.administration_id, NEW.entry_id) THEN
    IF EXISTS (SELECT 1 FROM journal_lines l WHERE l.administration_id = NEW.administration_id AND l.entry_id = NEW.entry_id AND l.vat_rubric IS NOT NULL) THEN
      RAISE EXCEPTION 'No VAT return from % any more: entry % cannot have VAT', v_from, NEW.entry_id USING ERRCODE = 'check_violation';
    END IF;
    RAISE EXCEPTION 'No VAT return from % any more: entry % cannot have VAT, such as a line on a VAT account', to_char(v_from, 'YYYY-MM-DD'), NEW.entry_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER journal_lines_without_return AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_line_without_return();
--> statement-breakpoint

-- ===== Setting the day (0016, with vat_exempt_from added) =====
-- The period guard makes a booking or a closing in another transaction wait, so neither can miss the other.
-- A day that is set is fixed by what is booked from it. A reversal and what it reverses do not count, so that a wrong day
-- can be put right.
CREATE OR REPLACE FUNCTION app.check_administration_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.legal_form IS DISTINCT FROM OLD.legal_form
     AND (OLD.onboarded_at IS NOT NULL OR EXISTS (SELECT 1 FROM journal_entries e WHERE e.administration_id = OLD.id)) THEN
    RAISE EXCEPTION 'The legal form of administration % is fixed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.onboarded_at IS NOT NULL AND NEW.onboarded_at IS NULL THEN
    RAISE EXCEPTION 'The setup of administration % is done and cannot be undone', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.vat_period IS DISTINCT FROM OLD.vat_period THEN
    PERFORM pg_advisory_xact_lock(app.period_guard_key(OLD.id));
    IF EXISTS (SELECT 1 FROM journal_entries e WHERE e.administration_id = OLD.id)
       OR EXISTS (SELECT 1 FROM vat_returns r WHERE r.administration_id = OLD.id) THEN
      RAISE EXCEPTION 'The choice for VAT returns of administration % is fixed', OLD.id USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.vat_exempt_from IS DISTINCT FROM OLD.vat_exempt_from THEN
    PERFORM pg_advisory_xact_lock(app.period_guard_key(OLD.id));
    IF OLD.vat_exempt_from IS NOT NULL
       AND EXISTS (SELECT 1 FROM journal_entries e
                    WHERE e.administration_id = OLD.id AND (e.date >= OLD.vat_exempt_from OR e.vat_date >= OLD.vat_exempt_from)
                      AND e.reverses_entry_id IS NULL
                      AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.administration_id = OLD.id AND r.reverses_entry_id = e.id)) THEN
      RAISE EXCEPTION 'The day without VAT returns of administration % is fixed: there are entries from %', OLD.id, OLD.vat_exempt_from USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM vat_returns r WHERE r.administration_id = OLD.id AND r.kind = 'return' AND r.reopened_at IS NULL AND r.period_end >= NEW.vat_exempt_from) THEN
      RAISE EXCEPTION 'The day without VAT returns % must lie after the last closed VAT return', NEW.vat_exempt_from USING ERRCODE = 'check_violation';
    END IF;
    IF app.has_vat_left_from(OLD.id, NEW.vat_exempt_from) THEN
      RAISE EXCEPTION 'The day without VAT returns % is refused: there are entries with VAT from it', NEW.vat_exempt_from USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF (NEW.vat_exempt_from IS DISTINCT FROM OLD.vat_exempt_from OR NEW.bookkeeping_start_date IS DISTINCT FROM OLD.bookkeeping_start_date)
     AND NEW.vat_exempt_from < NEW.bookkeeping_start_date THEN
    RAISE EXCEPTION 'The day without VAT returns % lies before the start of the bookkeeping', NEW.vat_exempt_from USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- ===== No return over a quarter from that day on (0016, with the day added) =====
-- Every return takes the period guard, so that the day cannot be set while a quarter from it is being closed.
CREATE OR REPLACE FUNCTION app.check_no_vat_return() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM administrations a WHERE a.id = NEW.administration_id AND a.vat_period = 'none') THEN
    RAISE EXCEPTION 'Administration % files no VAT returns: a VAT quarter cannot be closed', NEW.administration_id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind = 'return' THEN
    PERFORM app.assert_own_administration(NEW.administration_id);
    PERFORM pg_advisory_xact_lock(app.period_guard_key(NEW.administration_id));
    IF EXISTS (SELECT 1 FROM administrations a WHERE a.id = NEW.administration_id AND NEW.period_start >= a.vat_exempt_from) THEN
      RAISE EXCEPTION 'No VAT return from that day any more: the quarter from % cannot be closed', NEW.period_start USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- ===== Where a correction gets its VAT date =====
-- The first day of the quarter after the last closed return. Without returns any more its fiscal year can be closed; then
-- the first day after the closed years. The app computes the same (correctionQuarter in src/core/vat-correction.ts).
CREATE FUNCTION app.correction_quarter_start(p_administration_id uuid) RETURNS date LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN x.after_return >= a.vat_exempt_from AND x.after_return <= x.years_closed THEN x.years_closed + 1 ELSE x.after_return END
    FROM administrations a
   CROSS JOIN (SELECT (SELECT max(r.period_end) + 1 FROM vat_returns r
                        WHERE r.administration_id = p_administration_id AND r.kind = 'return' AND r.reopened_at IS NULL) AS after_return,
                      (SELECT max(p.end_date) FROM period_locks p
                        WHERE p.administration_id = p_administration_id AND p.kind = 'full' AND p.released_at IS NULL) AS years_closed) x
   WHERE a.id = p_administration_id
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.correction_quarter_start(uuid) TO frugalbird_app;
--> statement-breakpoint

-- Replaces app.check_vat_correction of 0042_vat_corrections.sql: only where v_first comes from is different.
CREATE OR REPLACE FUNCTION app.check_vat_correction() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_rubrics int;
  v_without_rubric int;
  v_lines_3b int;
  v_vat_date date;
  v_reverses uuid;
  v_first date;
BEGIN
  SELECT count(*) FILTER (WHERE l.vat_rubric IS NOT NULL),
         count(*) FILTER (WHERE l.vat_rubric IS NULL AND a.system_role IN ('vat_payable', 'vat_receivable')),
         count(*) FILTER (WHERE l.vat_rubric = '3b')
    INTO v_rubrics, v_without_rubric, v_lines_3b
    FROM journal_lines l
    JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
   WHERE l.administration_id = NEW.administration_id AND l.entry_id = NEW.entry_id;
  IF v_rubrics = 0 OR v_without_rubric > 0 THEN
    RAISE EXCEPTION 'A VAT correction needs a line with a VAT rubric, and no line on a VAT account without one' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vat_returns r WHERE r.administration_id = NEW.administration_id AND r.period_start = NEW.period_start
                    AND r.kind = 'return' AND r.reopened_at IS NULL) THEN
    RAISE EXCEPTION 'A VAT correction needs a closed quarter to correct: none starts on %', NEW.period_start USING ERRCODE = 'check_violation';
  END IF;
  SELECT e.vat_date, e.reverses_entry_id INTO v_vat_date, v_reverses
    FROM journal_entries e WHERE e.administration_id = NEW.administration_id AND e.id = NEW.entry_id;
  v_first := app.correction_quarter_start(NEW.administration_id);
  IF v_vat_date < v_first OR v_vat_date >= v_first + interval '3 months' THEN
    RAISE EXCEPTION 'The VAT date % of a VAT correction must lie in the first quarter that is not closed, from %', v_vat_date, v_first USING ERRCODE = 'check_violation';
  END IF;
  IF (v_lines_3b > 0) <> (NEW.rubric_3b_period_start IS NOT NULL) THEN
    RAISE EXCEPTION 'A VAT correction names the quarter of rubric 3b exactly when its entry has lines in it' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.rubric_3b_period_start IS NOT NULL THEN
    IF v_reverses IS NULL AND NEW.rubric_3b_period_start <> NEW.period_start THEN
      RAISE EXCEPTION 'Rubric 3b of a VAT correction that reverses nothing belongs to the quarter it corrects' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM vat_returns r WHERE r.administration_id = NEW.administration_id AND r.period_start = NEW.rubric_3b_period_start
                      AND r.kind = 'return' AND r.reopened_at IS NULL) THEN
      RAISE EXCEPTION 'Rubric 3b of a VAT correction needs a closed quarter: none starts on %', NEW.rubric_3b_period_start USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END $$;
