-- Two rules about an administration that started with an auditfile:
-- - a fiscal year of which only the first part was imported can be reopened (B269). Replaces
--   app.check_fiscal_year_closing_change of 0012_reopen_periods.sql;
-- - the user records that the VAT of entries of its own in an imported quarter was dealt with (B266).

CREATE OR REPLACE FUNCTION app.check_fiscal_year_closing_change() RETURNS trigger LANGUAGE plpgsql AS $$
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
  -- Its closing entry is reversed on 31 December: an import that holds that day takes no entry there. An auditfile that
  -- ends before it does not stand in the way; the imported days stay as they are (check_ledger_import_entry).
  IF EXISTS (SELECT 1 FROM ledger_imports li WHERE li.administration_id = NEW.administration_id
              AND daterange(li.period_start, li.period_end, '[]') && daterange(make_date(NEW.year, 1, 1), make_date(NEW.year, 12, 31), '[]')
              AND (li.format = 'opening_balance' OR li.period_end >= make_date(NEW.year, 12, 31))) THEN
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

-- Per imported quarter, each time the user says that its own VAT was dealt with, or not after all. The latest row counts,
-- and only as long as the entries still have this count and balance.
CREATE TABLE "own_vat_settlements" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"handled" boolean NOT NULL,
	"entry_count" integer NOT NULL,
	"net_vat_cents" bigint NOT NULL,
	"note" text,
	"created_by_user_id" text,
	"created_via" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "own_vat_settlements_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "own_vat_settlements_entry_count_check" CHECK ("own_vat_settlements"."entry_count" >= 0 and ("own_vat_settlements"."entry_count" > 0 or not "own_vat_settlements"."handled")),
	CONSTRAINT "own_vat_settlements_note_check" CHECK (length("own_vat_settlements"."note") between 1 and 500),
	CONSTRAINT "own_vat_settlements_created_via_check" CHECK ("own_vat_settlements"."created_via" in ('ui', 'mcp', 'system'))
);
--> statement-breakpoint
ALTER TABLE "own_vat_settlements" ADD CONSTRAINT "own_vat_settlements_administration_id_administrations_id_fk" FOREIGN KEY ("administration_id") REFERENCES "public"."administrations"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "own_vat_settlements_period_idx" ON "own_vat_settlements" USING btree ("administration_id","period_start","created_at");
--> statement-breakpoint
ALTER TABLE own_vat_settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE own_vat_settlements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON own_vat_settlements FOR ALL TO frugalbird_app
  USING (administration_id = app.current_administration_id())
  WITH CHECK (administration_id = app.current_administration_id());
GRANT SELECT, INSERT ON own_vat_settlements TO frugalbird_app;
CREATE TRIGGER a_read_only BEFORE INSERT OR UPDATE OR DELETE ON own_vat_settlements FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_read_only();
CREATE TRIGGER own_vat_settlements_immutable BEFORE UPDATE ON own_vat_settlements FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();
CREATE TRIGGER own_vat_settlements_delete BEFORE DELETE ON own_vat_settlements FOR EACH ROW WHEN (NOT app.is_being_deleted(OLD.administration_id)) EXECUTE FUNCTION app.reject_mutation();
--> statement-breakpoint
CREATE FUNCTION app.check_own_vat_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.assert_own_administration(NEW.administration_id);
  IF NEW.period_start <> date_trunc('quarter', NEW.period_start)::date OR NEW.period_end <> (NEW.period_start + interval '3 months')::date - 1 THEN
    RAISE EXCEPTION 'Own VAT is settled per calendar quarter, not from % to %', NEW.period_start, NEW.period_end USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ledger_imports li WHERE li.administration_id = NEW.administration_id AND li.format <> 'opening_balance'
                   AND NEW.period_end BETWEEN li.period_start AND li.period_end) THEN
    RAISE EXCEPTION 'Own VAT can only be settled in a quarter that an auditfile closed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER own_vat_settlements_quarter BEFORE INSERT ON own_vat_settlements FOR EACH ROW EXECUTE FUNCTION app.check_own_vat_settlement();
