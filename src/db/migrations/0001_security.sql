-- Tenant isolation, grants and journal constraints (PLAN.md 4 and 5.3).
-- Runs as frugalbird_owner. The roles are created by scripts/db-bootstrap.ts.

CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
CREATE SCHEMA app;
--> statement-breakpoint
-- Context functions: NULL when the setting is missing, so a query without context sees nothing.
CREATE FUNCTION app.current_administration_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.administration_id', true), '')::uuid $$;
--> statement-breakpoint
CREATE FUNCTION app.current_user_id() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.user_id', true), '') $$;
--> statement-breakpoint
-- Membership lookups for the auth layer, which has no rights on public. They answer only for the
-- given user and reveal nothing else.
CREATE FUNCTION app.user_administrations(p_user_id text) RETURNS TABLE (administration_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT m.administration_id FROM public.memberships m WHERE m.user_id = p_user_id ORDER BY m.created_at $$;
--> statement-breakpoint
CREATE FUNCTION app.user_has_membership(p_user_id text, p_administration_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id = p_user_id AND m.administration_id = p_administration_id) $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.user_administrations(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.user_has_membership(text, uuid) FROM PUBLIC;
--> statement-breakpoint

-- ===== Grants =====
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO frugalbird_app;
GRANT USAGE ON SCHEMA app TO frugalbird_app, frugalbird_auth;
GRANT EXECUTE ON FUNCTION app.current_administration_id(), app.current_user_id() TO frugalbird_app;
GRANT EXECUTE ON FUNCTION app.user_administrations(text), app.user_has_membership(text, uuid) TO frugalbird_auth;

GRANT SELECT, UPDATE ON administrations TO frugalbird_app;
GRANT SELECT ON memberships TO frugalbird_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ledger_accounts, vat_codes TO frugalbird_app;
GRANT SELECT, INSERT, UPDATE ON number_sequences TO frugalbird_app;
GRANT SELECT, INSERT ON journal_entries, journal_lines, audit_log, period_locks, idempotency_keys TO frugalbird_app;

GRANT USAGE ON SCHEMA auth TO frugalbird_auth, frugalbird_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO frugalbird_auth;
GRANT SELECT ON auth.users TO frugalbird_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA auth GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO frugalbird_auth;

GRANT USAGE ON SCHEMA public, auth, app TO frugalbird_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO frugalbird_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA auth TO frugalbird_backup;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO frugalbird_backup;
ALTER DEFAULT PRIVILEGES IN SCHEMA auth GRANT SELECT ON TABLES TO frugalbird_backup;
--> statement-breakpoint

-- ===== Row-level security =====
ALTER TABLE administrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE administrations FORCE ROW LEVEL SECURITY;
CREATE POLICY administrations_select ON administrations FOR SELECT TO frugalbird_app
  USING (id = app.current_administration_id()
         OR EXISTS (SELECT 1 FROM memberships m WHERE m.administration_id = administrations.id AND m.user_id = app.current_user_id()));
CREATE POLICY administrations_update ON administrations FOR UPDATE TO frugalbird_app
  USING (id = app.current_administration_id())
  WITH CHECK (id = app.current_administration_id());
--> statement-breakpoint
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY memberships_select ON memberships FOR SELECT TO frugalbird_app
  USING (administration_id = app.current_administration_id() OR user_id = app.current_user_id());
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ledger_accounts', 'vat_codes', 'number_sequences', 'journal_entries', 'journal_lines',
                           'period_locks', 'audit_log', 'idempotency_keys'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO frugalbird_app
                      USING (administration_id = app.current_administration_id())
                      WITH CHECK (administration_id = app.current_administration_id())', t);
  END LOOP;
END $$;
--> statement-breakpoint

-- ===== Period locks: no overlap per administration and kind =====
ALTER TABLE period_locks ADD CONSTRAINT period_locks_no_overlap
  EXCLUDE USING gist (administration_id WITH =, kind WITH =, daterange(start_date, end_date, '[]') WITH &&);
--> statement-breakpoint

-- ===== Immutability =====
CREATE FUNCTION app.reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: rows are immutable', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();
CREATE TRIGGER journal_lines_immutable BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();
CREATE TRIGGER audit_log_immutable BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();
CREATE TRIGGER period_locks_immutable BEFORE UPDATE OR DELETE ON period_locks
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();
--> statement-breakpoint

-- ===== Period guard =====
-- Booking holds a shared advisory lock per administration until commit; inserting a period lock
-- (closing) takes it exclusively. A booking and a closing of the same administration therefore
-- never overlap: the later one sees the committed result of the other.
CREATE FUNCTION app.period_guard_key(p_administration_id uuid) RETURNS bigint
  LANGUAGE sql IMMUTABLE AS $$ SELECT hashtextextended('frugalbird.period:' || p_administration_id::text, 0) $$;
--> statement-breakpoint
-- Closing services call this first, before any booking, so they never wait on bookers while
-- holding row locks.
CREATE FUNCTION app.lock_periods_for_closing() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF app.current_administration_id() IS NULL THEN
    RAISE EXCEPTION 'No active administration' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(app.period_guard_key(app.current_administration_id()));
END $$;
--> statement-breakpoint
-- The guard may only be taken for the administration of the current context (app role).
CREATE FUNCTION app.assert_own_administration(p_administration_id uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'frugalbird_app' AND p_administration_id IS DISTINCT FROM app.current_administration_id() THEN
    RAISE EXCEPTION 'Row is outside the active administration' USING ERRCODE = 'insufficient_privilege';
  END IF;
END $$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.period_guard_key(uuid), app.lock_periods_for_closing(), app.assert_own_administration(uuid) TO frugalbird_app;
--> statement-breakpoint
CREATE FUNCTION app.guard_period_lock_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.assert_own_administration(NEW.administration_id);
  PERFORM pg_advisory_xact_lock(app.period_guard_key(NEW.administration_id));
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER period_locks_guard BEFORE INSERT ON period_locks
  FOR EACH ROW EXECUTE FUNCTION app.guard_period_lock_insert();
--> statement-breakpoint

-- ===== Full lock: no entry dated inside a full lock (checked again at commit) =====
CREATE FUNCTION app.check_full_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.assert_own_administration(NEW.administration_id);
  PERFORM pg_advisory_xact_lock_shared(app.period_guard_key(NEW.administration_id));
  IF EXISTS (SELECT 1 FROM period_locks p
             WHERE p.administration_id = NEW.administration_id AND p.kind = 'full'
               AND NEW.date BETWEEN p.start_date AND p.end_date) THEN
    RAISE EXCEPTION 'Period of % is closed', NEW.date USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_entries_full_lock BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION app.check_full_lock();
--> statement-breakpoint

-- ===== Lines only in the transaction that created the entry; rubric must match the VAT code =====
CREATE FUNCTION app.check_line_same_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE xact bigint;
BEGIN
  IF NEW.vat_rubric IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM vat_codes c
        WHERE c.administration_id = NEW.administration_id AND c.id = NEW.vat_code_id
          AND ((NEW.vat_component = 'base' AND c.base_rubric = NEW.vat_rubric)
            OR (NEW.vat_component = 'vat' AND NEW.vat_rubric IN (c.vat_rubric, c.deduction_rubric)))) THEN
    RAISE EXCEPTION 'Rubric % (%) does not belong to the VAT code of the line', NEW.vat_rubric, NEW.vat_component
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT e.created_xact INTO xact FROM journal_entries e
   WHERE e.administration_id = NEW.administration_id AND e.id = NEW.entry_id;
  IF xact IS DISTINCT FROM (pg_current_xact_id()::text)::bigint THEN
    RAISE EXCEPTION 'Lines can only be added in the transaction that created entry %', NEW.entry_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_lines_same_transaction BEFORE INSERT ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION app.check_line_same_transaction();
--> statement-breakpoint

-- ===== Balance and VAT lock, checked at commit =====
CREATE FUNCTION app.check_journal_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_entry uuid;
  v_adm uuid;
  v_count int;
  v_sum numeric;
  v_vat_lines int;
  v_date date;
  v_vat_date date;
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
  SELECT e.date, e.vat_date INTO v_date, v_vat_date FROM journal_entries e WHERE e.administration_id = v_adm AND e.id = v_entry;
  IF EXISTS (SELECT 1 FROM period_locks p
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
CREATE CONSTRAINT TRIGGER journal_entries_balanced AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_journal_entry();
CREATE CONSTRAINT TRIGGER journal_lines_balanced AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_journal_entry();
--> statement-breakpoint

-- ===== Ledger accounts: type and system role are fixed once there are lines =====
CREATE FUNCTION app.check_ledger_account_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.type IS DISTINCT FROM OLD.type OR NEW.system_role IS DISTINCT FROM OLD.system_role
      OR NEW.administration_id IS DISTINCT FROM OLD.administration_id)
     AND EXISTS (SELECT 1 FROM journal_lines l WHERE l.administration_id = OLD.administration_id AND l.ledger_account_id = OLD.id) THEN
    RAISE EXCEPTION 'Type and system role of account % cannot change once it has journal lines', OLD.code
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.system_role IS NOT NULL AND (NEW.system_role IS DISTINCT FROM OLD.system_role OR NEW.type IS DISTINCT FROM OLD.type) THEN
    RAISE EXCEPTION 'The type and system role of system account % cannot change', OLD.code USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER ledger_accounts_update BEFORE UPDATE ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION app.check_ledger_account_update();
--> statement-breakpoint
CREATE FUNCTION app.check_ledger_account_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.system_role IS NOT NULL THEN
    RAISE EXCEPTION 'Account % has a system role and cannot be deleted', OLD.code USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER ledger_accounts_delete BEFORE DELETE ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION app.check_ledger_account_delete();
--> statement-breakpoint

-- ===== VAT codes: rate, mechanism and rubrics are fixed once the code is used =====
CREATE FUNCTION app.check_vat_code_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.rate_bps, NEW.mechanism, NEW.direction, NEW.base_rubric, NEW.vat_rubric, NEW.deduction_rubric, NEW.period_basis, NEW.administration_id)
       IS DISTINCT FROM
     (OLD.rate_bps, OLD.mechanism, OLD.direction, OLD.base_rubric, OLD.vat_rubric, OLD.deduction_rubric, OLD.period_basis, OLD.administration_id)
     AND EXISTS (SELECT 1 FROM journal_lines l WHERE l.administration_id = OLD.administration_id AND l.vat_code_id = OLD.id) THEN
    RAISE EXCEPTION 'VAT code % is in use: a new rate or mapping is a new code', OLD.code USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vat_codes_update BEFORE UPDATE ON vat_codes
  FOR EACH ROW EXECUTE FUNCTION app.check_vat_code_update();
