-- Phase 6 review fixes (closing and memoriaal).
-- 1. The VAT lock also protects the VAT accounts: no line on Te betalen or Te vorderen btw with a
--    VAT date in a VAT-locked (or fully locked) period, rubric or not. Only the closing entry of a VAT
--    return passes; 0006 ties that entry to the transaction of its return.
-- 2. A VAT transfer (an entry with only rubric-less lines on the VAT accounts and Btw-afdracht) moves
--    balances between those accounts and has no effect on a return: the VAT closing leaves it out.
-- 3. filed_on of a VAT return can be set once, from empty to a date after the period.

-- ===== VAT transfer =====
CREATE FUNCTION app.is_vat_transfer(p_administration_id uuid, p_entry_id uuid) RETURNS boolean
  LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.administration_id = p_administration_id AND e.id = p_entry_id AND e.vat_return_id IS NOT NULL)
     AND EXISTS (SELECT 1 FROM journal_lines l
                   JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
                  WHERE l.administration_id = p_administration_id AND l.entry_id = p_entry_id AND a.system_role IN ('vat_payable', 'vat_receivable'))
     AND NOT EXISTS (SELECT 1 FROM journal_lines l
                       JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
                      WHERE l.administration_id = p_administration_id AND l.entry_id = p_entry_id
                        AND (l.vat_rubric IS NOT NULL OR a.system_role IS NULL OR a.system_role NOT IN ('vat_payable', 'vat_receivable', 'vat_settlement')))
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.is_vat_transfer(uuid, uuid) TO frugalbird_app;
--> statement-breakpoint

-- ===== Balance and locks at commit (0006, plus: the VAT lock covers every line on the VAT accounts) =====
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
             WHERE p.administration_id = v_adm AND p.kind = 'full' AND v_date BETWEEN p.start_date AND p.end_date) THEN
    RAISE EXCEPTION 'Period of % is closed', v_date USING ERRCODE = 'check_violation';
  END IF;
  IF v_vat_lines > 0 AND NOT v_vat_return AND EXISTS (SELECT 1 FROM period_locks p
               WHERE p.administration_id = v_adm AND p.kind IN ('vat', 'full')
                 AND v_vat_date BETWEEN p.start_date AND p.end_date) THEN
    RAISE EXCEPTION 'VAT period of % is closed', v_vat_date USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint

-- ===== The VAT closing leaves VAT transfers out (same as 0006 otherwise) =====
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
--> statement-breakpoint

-- ===== filed_on can be set once =====
DROP TRIGGER vat_returns_immutable ON vat_returns;
--> statement-breakpoint
GRANT UPDATE ON vat_returns TO frugalbird_app;
ALTER TABLE vat_returns ADD CONSTRAINT vat_returns_filed_on_check CHECK (filed_on IS NULL OR filed_on > period_end) NOT VALID;
--> statement-breakpoint
CREATE FUNCTION app.check_vat_return_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on vat_returns is not allowed: rows are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (to_jsonb(NEW) - 'filed_on') IS DISTINCT FROM (to_jsonb(OLD) - 'filed_on') THEN
    RAISE EXCEPTION 'A VAT return cannot be changed, only its filing date can be set once' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.filed_on IS NOT NULL AND NEW.filed_on IS DISTINCT FROM OLD.filed_on THEN
    RAISE EXCEPTION 'The filing date of a VAT return is already set' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vat_returns_change BEFORE UPDATE OR DELETE ON vat_returns
  FOR EACH ROW EXECUTE FUNCTION app.check_vat_return_change();
