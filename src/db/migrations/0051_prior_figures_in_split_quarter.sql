-- The return over a quarter of which an auditfile holds the first part has the figures of the previous package over those
-- days too, in rubrics.parts.prior = { through, rubrics, source } (B268). Its closing entry also moves their VAT from the
-- VAT accounts to Btw-afdracht. Replaces app.check_vat_return of 0048_correction_waits_for_its_quarter.sql: only the last
-- part is different. A return without these figures is checked as before, so the returns that are there stay valid.

CREATE OR REPLACE FUNCTION app.check_vat_return(p_administration_id uuid, p_id uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_r vat_returns%ROWTYPE;
  v_entries int;
  v_bad int;
  v_settlement numeric;
  c_rubrics constant text[] := ARRAY['1a', '1b', '1c', '1d', '1e', '2a', '3a', '3b', '3c', '4a', '4b', '5b'];
  v_prior jsonb;
  v_through date;
  v_prior_due numeric := 0;
  v_prior_input numeric := 0;
  v_payable numeric;
  v_receivable numeric;
BEGIN
  SELECT * INTO v_r FROM vat_returns WHERE administration_id = p_administration_id AND id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'VAT return % not found', p_id USING ERRCODE = 'check_violation';
  END IF;
  IF v_r.reopened_at IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM vat_corrections c WHERE c.administration_id = p_administration_id AND c.declared_in_vat_return_id = p_id) THEN
      RAISE EXCEPTION 'Reopening VAT return % needs its corrections to be open again', p_id USING ERRCODE = 'check_violation';
    END IF;
    IF v_r.kind = 'supplement' THEN
      PERFORM app.check_closing_reversed(p_administration_id, p_id, NULL, 'vat_return',
        (SELECT e.date FROM journal_entries e WHERE e.administration_id = p_administration_id AND e.vat_return_id = p_id AND e.reverses_entry_id IS NULL),
        v_r.period_end);
      RETURN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM period_locks p
                    WHERE p.administration_id = p_administration_id AND p.kind = 'vat' AND p.vat_return_id = p_id AND p.released_at = v_r.reopened_at) THEN
      RAISE EXCEPTION 'Reopening VAT return % needs the release of its lock', p_id USING ERRCODE = 'check_violation';
    END IF;
    PERFORM app.check_closing_reversed(p_administration_id, p_id, NULL, 'vat_return', v_r.period_end);
    RETURN;
  END IF;
  IF v_r.kind = 'supplement' THEN
    PERFORM app.check_vat_supplement(p_administration_id, p_id);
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

  -- The corrections that go along (B251): on an earlier closed quarter, all that are open on it with a VAT date up to
  -- the end of this one, up to EUR 1,000 net.
  IF EXISTS (SELECT 1 FROM vat_corrections c
              WHERE c.administration_id = p_administration_id AND c.declared_in_vat_return_id = p_id
                AND NOT EXISTS (SELECT 1 FROM vat_returns r WHERE r.administration_id = p_administration_id AND r.kind = 'return' AND r.reopened_at IS NULL
                                   AND r.period_start = c.period_start AND r.period_end < v_r.period_start)) THEN
    RAISE EXCEPTION 'VAT return % can only take corrections on an earlier closed quarter', p_id USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM vat_corrections c
              WHERE c.administration_id = p_administration_id AND c.declared_in_vat_return_id = p_id
                AND app.vat_correction_counts_from(c.administration_id, c.entry_id) > v_r.period_end) THEN
    RAISE EXCEPTION 'VAT return % cannot take a correction with a VAT date after its period', p_id USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM vat_corrections c
               JOIN vat_corrections o ON o.administration_id = c.administration_id AND o.period_start = c.period_start
              WHERE c.administration_id = p_administration_id AND c.declared_in_vat_return_id = p_id AND o.declared_in_vat_return_id IS NULL
                AND app.vat_correction_counts_from(o.administration_id, o.entry_id) <= v_r.period_end) THEN
    RAISE EXCEPTION 'VAT return % must take every open correction on a quarter, or none', p_id USING ERRCODE = 'check_violation';
  END IF;
  -- Net VAT (due minus input) is minus the sum of the VAT lines in a rubric, on whatever account. What is on the VAT
  -- accounts stays within the limit too.
  IF EXISTS (SELECT 1 FROM vat_corrections c
               JOIN journal_lines l ON l.administration_id = c.administration_id AND l.entry_id = c.entry_id
               JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
              WHERE c.administration_id = p_administration_id AND c.declared_in_vat_return_id = p_id
              GROUP BY c.period_start
             HAVING abs(coalesce(sum(l.amount_cents) FILTER (WHERE l.vat_component = 'vat'), 0)) > 100000
                 OR abs(coalesce(sum(l.amount_cents) FILTER (WHERE a.system_role IN ('vat_payable', 'vat_receivable')), 0)) > 100000) THEN
    RAISE EXCEPTION 'VAT return % cannot take corrections of more than 100000 cents net on one quarter', p_id USING ERRCODE = 'check_violation';
  END IF;

  -- The figures of the previous package (B268): only over a quarter in which an auditfile ends before the last day, and
  -- up to that day. Every rubric is there in whole cents; 5b has no base, and 1e, 3a, 3b and 3c have no VAT. Their 5a and
  -- 5b follow from the rubrics.
  v_prior := v_r.rubrics #> '{parts,prior}';
  IF v_prior IS NOT NULL THEN
    SELECT max(i.period_end) INTO v_through FROM ledger_imports i
     WHERE i.administration_id = p_administration_id AND i.format <> 'opening_balance'
       AND i.period_end >= v_r.period_start AND i.period_end < v_r.period_end;
    IF v_through IS NULL OR (v_prior ->> 'through') IS DISTINCT FROM to_char(v_through, 'YYYY-MM-DD') THEN
      RAISE EXCEPTION 'VAT return % can only hold figures of a previous package up to the last day of an auditfile that ends inside its period', p_id USING ERRCODE = 'check_violation';
    END IF;
    IF (v_prior ->> 'source') IS NULL OR (v_prior ->> 'source') NOT IN ('auditfile', 'entered')
       OR EXISTS (SELECT 1 FROM unnest(c_rubrics) r, unnest(ARRAY['baseCents', 'vatCents']) c
                   WHERE jsonb_typeof(v_prior #> ARRAY['rubrics', r, c]) IS DISTINCT FROM 'number'
                      OR (v_prior #>> ARRAY['rubrics', r, c]) !~ '^-?[0-9]+$'
                      OR ((v_prior #>> ARRAY['rubrics', r, c]) <> '0' AND ((r = '5b' AND c = 'baseCents') OR (r IN ('1e', '3a', '3b', '3c') AND c = 'vatCents')))) THEN
      RAISE EXCEPTION 'The figures of the previous package in VAT return % are not valid', p_id USING ERRCODE = 'check_violation';
    END IF;
    SELECT coalesce(sum((v_prior #>> ARRAY['rubrics', r, 'vatCents'])::numeric) FILTER (WHERE r <> '5b'), 0),
           coalesce(sum((v_prior #>> ARRAY['rubrics', r, 'vatCents'])::numeric) FILTER (WHERE r = '5b'), 0)
      INTO v_prior_due, v_prior_input
      FROM unnest(c_rubrics) r;
  END IF;

  -- After closing, the postings of the period and the corrections that go along leave on the VAT accounts exactly the VAT
  -- of those figures: the due VAT in debit on Te betalen btw, the input VAT in credit on Te vorderen btw. Without such
  -- figures that is 0. The imported entries hold the other side and are left out here. So are VAT transfers, corrections
  -- that stay open or went elsewhere, and the entries of a supplement.
  SELECT coalesce(sum(l.amount_cents) FILTER (WHERE a.system_role = 'vat_payable'), 0),
         coalesce(sum(l.amount_cents) FILTER (WHERE a.system_role = 'vat_receivable'), 0)
    INTO v_payable, v_receivable
    FROM (SELECT e.id FROM journal_entries e
           WHERE e.administration_id = p_administration_id AND e.vat_date BETWEEN v_r.period_start AND v_r.period_end
             AND e.ledger_import_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM vat_corrections c WHERE c.administration_id = p_administration_id AND c.entry_id = e.id)
             AND NOT EXISTS (SELECT 1 FROM vat_returns s WHERE s.administration_id = p_administration_id AND s.id = e.vat_return_id AND s.kind = 'supplement')
          UNION ALL
          SELECT c.entry_id FROM vat_corrections c WHERE c.administration_id = p_administration_id AND c.declared_in_vat_return_id = p_id) e
    JOIN journal_lines l ON l.administration_id = p_administration_id AND l.entry_id = e.id
    JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
   WHERE a.system_role IN ('vat_payable', 'vat_receivable')
     AND NOT app.is_vat_transfer(p_administration_id, e.id);
  IF v_payable <> v_prior_due OR v_receivable <> -v_prior_input THEN
    IF v_prior IS NULL THEN
      RAISE EXCEPTION 'After the closing of VAT return % the VAT accounts are not 0 for its period', p_id USING ERRCODE = 'check_violation';
    END IF;
    RAISE EXCEPTION 'After the closing of VAT return % the VAT accounts do not hold the VAT of the previous package for its period', p_id USING ERRCODE = 'check_violation';
  END IF;
END $$;
