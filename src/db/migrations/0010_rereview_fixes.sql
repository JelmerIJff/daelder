-- Phase 6, re-review fixes (boekhoud-reviewer round 2).
--
-- X-N1 (B62): a year closing entry may only have lines on revenue, expense and equity accounts. The
-- rest of app.check_fiscal_year_closing is unchanged from 0006_closing.sql.
--
-- X-N5: the XAF import's created_xact/xmin check (0009_xaf_fixes.sql) assumes the import row and its
-- entries are inserted by the same top-level transaction without savepoints: a row inserted inside a
-- savepoint carries the subtransaction id in xmin. src/services/ledger-import.ts runs the import as one
-- plain transaction and must not be wrapped in a savepoint (a nested drizzle transaction).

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
