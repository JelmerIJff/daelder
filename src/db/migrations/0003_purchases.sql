-- Phase 4: extractions, purchase documents and their lines (PLAN.md 5.4) and their links from the
-- journal. Runs as frugalbird_owner.

CREATE TABLE "extractions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"document_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"result" jsonb,
	"error" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "extractions_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "extractions_document_fk" FOREIGN KEY ("administration_id","document_id") REFERENCES "documents"("administration_id","id"),
	CONSTRAINT "extractions_status_check" CHECK ("status" in ('pending', 'succeeded', 'failed')),
	-- A succeeded extraction has a (schema-validated) result and no error; a failed one an error and no result.
	CONSTRAINT "extractions_outcome_check" CHECK (
		("status" = 'pending' and "result" is null and "error" is null and "completed_at" is null)
		or ("status" = 'succeeded' and "result" is not null and "error" is null and "completed_at" is not null)
		or ("status" = 'failed' and "result" is null and "error" is not null and "completed_at" is not null)),
	CONSTRAINT "extractions_tokens_check" CHECK (coalesce("input_tokens", 0) >= 0 and coalesce("output_tokens", 0) >= 0)
);
--> statement-breakpoint
CREATE TABLE "purchase_documents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"status" text DEFAULT 'draft' NOT NULL,
	"document_id" uuid,
	"contact_id" uuid,
	"invoice_number" text,
	"invoice_date" date,
	"delivery_date" date,
	"due_date" date,
	"description" text,
	"currency" text DEFAULT 'EUR' NOT NULL,
	"total_foreign_cents" bigint,
	"fx_rate_e6" bigint,
	"subtotal_cents" bigint,
	"vat_cents" bigint,
	"total_cents" bigint,
	"customer_details_on_document" boolean,
	"extraction_id" uuid,
	"replaces_id" uuid,
	"is_imported" boolean DEFAULT false NOT NULL,
	"booked_at" timestamp with time zone,
	"booked_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_documents_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "purchase_documents_replaces_key" UNIQUE("administration_id","replaces_id"),
	CONSTRAINT "purchase_documents_document_fk" FOREIGN KEY ("administration_id","document_id") REFERENCES "documents"("administration_id","id"),
	CONSTRAINT "purchase_documents_contact_fk" FOREIGN KEY ("administration_id","contact_id") REFERENCES "contacts"("administration_id","id"),
	CONSTRAINT "purchase_documents_extraction_fk" FOREIGN KEY ("administration_id","extraction_id") REFERENCES "extractions"("administration_id","id"),
	CONSTRAINT "purchase_documents_replaces_fk" FOREIGN KEY ("administration_id","replaces_id") REFERENCES "purchase_documents"("administration_id","id"),
	CONSTRAINT "purchase_documents_status_check" CHECK ("status" in ('draft', 'booked', 'reversed')),
	CONSTRAINT "purchase_documents_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "purchase_documents_fx_check" CHECK ("fx_rate_e6" is null or "fx_rate_e6" > 0),
	CONSTRAINT "purchase_documents_totals_check" CHECK ("total_cents" is null or "total_cents" = "subtotal_cents" + "vat_cents"),
	CONSTRAINT "purchase_documents_not_self_check" CHECK ("replaces_id" is null or "replaces_id" <> "id"),
	-- Booked (and reversed) documents are complete; foreign currency needs a rate.
	CONSTRAINT "purchase_documents_status_fields_check" CHECK (
		("status" = 'draft' and "booked_at" is null)
		or ("status" in ('booked', 'reversed') and "contact_id" is not null and "invoice_date" is not null
		    and "subtotal_cents" is not null and "vat_cents" is not null and "total_cents" is not null
		    and "booked_at" is not null and ("currency" = 'EUR' or ("fx_rate_e6" is not null and "total_foreign_cents" is not null))))
);
--> statement-breakpoint
CREATE TABLE "purchase_document_lines" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"purchase_document_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"ledger_account_id" uuid NOT NULL,
	"vat_code_id" uuid NOT NULL,
	-- Excl. VAT in euro; null only in a draft in a foreign currency without a rate.
	"amount_cents" bigint,
	-- VAT as stated on the document (euro); null means computed from the base.
	"vat_cents" bigint,
	"foreign_amount_cents" bigint,
	CONSTRAINT "purchase_document_lines_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "purchase_document_lines_position_key" UNIQUE("purchase_document_id","position"),
	CONSTRAINT "purchase_document_lines_document_fk" FOREIGN KEY ("administration_id","purchase_document_id") REFERENCES "purchase_documents"("administration_id","id") ON DELETE CASCADE,
	CONSTRAINT "purchase_document_lines_account_fk" FOREIGN KEY ("administration_id","ledger_account_id") REFERENCES "ledger_accounts"("administration_id","id"),
	CONSTRAINT "purchase_document_lines_vat_code_fk" FOREIGN KEY ("administration_id","vat_code_id") REFERENCES "vat_codes"("administration_id","id"),
	CONSTRAINT "purchase_document_lines_position_check" CHECK ("position" >= 1),
	CONSTRAINT "purchase_document_lines_description_check" CHECK (length("description") <= 2000)
);
--> statement-breakpoint
-- One live purchase document per uploaded file: a reversed one may be replaced by a new draft.
CREATE UNIQUE INDEX "purchase_documents_one_per_document" ON "purchase_documents" ("administration_id", "document_id") WHERE "status" <> 'reversed' AND "document_id" IS NOT NULL;
CREATE INDEX "purchase_documents_list_idx" ON "purchase_documents" ("administration_id", "status", "invoice_date");
CREATE INDEX "extractions_document_idx" ON "extractions" ("administration_id", "document_id");
--> statement-breakpoint

-- ===== Journal: source and open-item references (PLAN.md 5.2) =====
ALTER TABLE "journal_entries" ADD COLUMN "purchase_document_id" uuid;
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_purchase_document_fk" FOREIGN KEY ("administration_id","purchase_document_id") REFERENCES "purchase_documents"("administration_id","id");
ALTER TABLE "journal_entries" DROP CONSTRAINT "journal_entries_source_ref_check";
-- Exactly the source key that belongs to the source type is filled; a private payment refers to the document it pays.
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_source_ref_check" CHECK (
	(("source_type" = 'sales_invoice') = ("sales_invoice_id" is not null))
	and (("source_type" in ('purchase_document', 'private_payment')) = ("purchase_document_id" is not null)));
ALTER TABLE "journal_lines" ADD COLUMN "purchase_document_id" uuid;
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_purchase_document_fk" FOREIGN KEY ("administration_id","purchase_document_id") REFERENCES "purchase_documents"("administration_id","id");
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_one_open_item_check" CHECK ("sales_invoice_id" is null or "purchase_document_id" is null);
CREATE INDEX "journal_lines_purchase_open_item_idx" ON "journal_lines" ("administration_id", "purchase_document_id") WHERE "purchase_document_id" IS NOT NULL;
CREATE INDEX "journal_entries_purchase_document_idx" ON "journal_entries" ("administration_id", "purchase_document_id") WHERE "purchase_document_id" IS NOT NULL;
--> statement-breakpoint

-- ===== Grants and row-level security =====
GRANT SELECT, INSERT, UPDATE ON extractions TO frugalbird_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON purchase_documents, purchase_document_lines TO frugalbird_app;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['extractions', 'purchase_documents', 'purchase_document_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO frugalbird_app
                      USING (administration_id = app.current_administration_id())
                      WITH CHECK (administration_id = app.current_administration_id())', t);
  END LOOP;
END $$;
--> statement-breakpoint

-- ===== Extractions: a finished extraction never changes =====
CREATE FUNCTION app.check_extraction_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'A finished extraction cannot be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.administration_id IS DISTINCT FROM OLD.administration_id
     OR NEW.document_id IS DISTINCT FROM OLD.document_id OR NEW.model IS DISTINCT FROM OLD.model
     OR NEW.prompt_version IS DISTINCT FROM OLD.prompt_version THEN
    RAISE EXCEPTION 'Identity of an extraction cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER extractions_change BEFORE UPDATE ON extractions
  FOR EACH ROW EXECUTE FUNCTION app.check_extraction_change();
--> statement-breakpoint

-- ===== Purchase documents: from booked only the transition to reversed =====
CREATE FUNCTION app.check_purchase_document_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_lines int;
  v_missing int;
  v_sum numeric;
  v_bad int;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'Booked purchase document % cannot be deleted', OLD.id USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' AND NOT NEW.is_imported THEN
      RAISE EXCEPTION 'A purchase document starts as draft' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'reversed' THEN
    RAISE EXCEPTION 'Reversed purchase document % cannot be changed', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'booked' THEN
    IF NEW.status <> 'reversed' OR (to_jsonb(NEW) - 'status' - 'updated_at') <> (to_jsonb(OLD) - 'status' - 'updated_at') THEN
      RAISE EXCEPTION 'Booked purchase document % cannot be changed, only reversed', OLD.id USING ERRCODE = 'restrict_violation';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.administration_id IS DISTINCT FROM OLD.administration_id
     OR NEW.is_imported IS DISTINCT FROM OLD.is_imported THEN
    RAISE EXCEPTION 'Identity of a purchase document cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'reversed' THEN
    RAISE EXCEPTION 'Only a booked purchase document can be reversed' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'booked' THEN
    -- Booking: every line has a euro amount and a purchase VAT code, and the subtotal matches the lines.
    SELECT count(*), count(*) FILTER (WHERE l.amount_cents IS NULL), coalesce(sum(l.amount_cents), 0) INTO v_lines, v_missing, v_sum
      FROM purchase_document_lines l WHERE l.administration_id = NEW.administration_id AND l.purchase_document_id = NEW.id;
    IF v_lines = 0 OR v_missing > 0 THEN
      RAISE EXCEPTION 'Purchase document needs lines with amounts to be booked' USING ERRCODE = 'check_violation';
    END IF;
    IF v_sum <> NEW.subtotal_cents THEN
      RAISE EXCEPTION 'Subtotal % of purchase document does not match its lines (%)', NEW.subtotal_cents, v_sum USING ERRCODE = 'check_violation';
    END IF;
    SELECT count(*) INTO v_bad FROM purchase_document_lines l
      JOIN vat_codes c ON c.administration_id = l.administration_id AND c.id = l.vat_code_id
     WHERE l.administration_id = NEW.administration_id AND l.purchase_document_id = NEW.id AND c.direction <> 'purchase';
    IF v_bad > 0 THEN
      RAISE EXCEPTION 'Purchase document lines need a purchase VAT code' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER purchase_documents_change BEFORE INSERT OR UPDATE OR DELETE ON purchase_documents
  FOR EACH ROW EXECUTE FUNCTION app.check_purchase_document_change();
--> statement-breakpoint
CREATE FUNCTION app.check_purchase_document_line_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text;
BEGIN
  -- FOR SHARE waits for a concurrent booking of the document and then sees its status.
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT status INTO v_status FROM purchase_documents d WHERE d.administration_id = OLD.administration_id AND d.id = OLD.purchase_document_id FOR SHARE;
    IF v_status IS DISTINCT FROM 'draft' AND v_status IS NOT NULL THEN
      RAISE EXCEPTION 'Lines of a booked purchase document cannot be changed' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT status INTO v_status FROM purchase_documents d WHERE d.administration_id = NEW.administration_id AND d.id = NEW.purchase_document_id FOR SHARE;
    IF v_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'Lines of a booked purchase document cannot be changed' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER purchase_document_lines_change BEFORE INSERT OR UPDATE OR DELETE ON purchase_document_lines
  FOR EACH ROW EXECUTE FUNCTION app.check_purchase_document_line_change();
--> statement-breakpoint

-- ===== A booked document has one entry whose creditors lines equal minus its total; a reversed one also its reversal =====
CREATE FUNCTION app.check_purchase_document_booked() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_status text;
  v_total bigint;
  v_imported boolean;
  v_entry uuid;
  v_entries int;
  v_creditors numeric;
BEGIN
  SELECT status, total_cents, is_imported INTO v_status, v_total, v_imported
    FROM purchase_documents WHERE administration_id = NEW.administration_id AND id = NEW.id;
  IF v_status IS NULL OR v_status = 'draft' OR v_imported THEN
    RETURN NULL;
  END IF;
  SELECT count(*), min(e.id::text)::uuid INTO v_entries, v_entry FROM journal_entries e
   WHERE e.administration_id = NEW.administration_id AND e.purchase_document_id = NEW.id
     AND e.source_type = 'purchase_document' AND e.reverses_entry_id IS NULL;
  IF v_entries <> 1 THEN
    RAISE EXCEPTION 'Booked purchase document % needs exactly one journal entry (has %)', NEW.id, v_entries USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(l.amount_cents), 0) INTO v_creditors
    FROM journal_lines l
    JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
   WHERE l.administration_id = NEW.administration_id AND l.entry_id = v_entry AND a.system_role = 'creditors';
  IF v_creditors <> -v_total THEN
    RAISE EXCEPTION 'Journal entry of purchase document % does not match its total', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  IF v_status = 'reversed' AND NOT EXISTS (
       SELECT 1 FROM journal_entries r WHERE r.administration_id = NEW.administration_id AND r.reverses_entry_id = v_entry) THEN
    RAISE EXCEPTION 'Reversed purchase document % needs a reversal entry', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER purchase_documents_booked AFTER INSERT OR UPDATE ON purchase_documents
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_purchase_document_booked();
--> statement-breakpoint

-- ===== An entry or line can only refer to a booked (or reversed) purchase document =====
CREATE FUNCTION app.check_journal_purchase_document_ref() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.purchase_document_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM purchase_documents d WHERE d.administration_id = NEW.administration_id AND d.id = NEW.purchase_document_id
          AND d.status IN ('booked', 'reversed')) THEN
    RAISE EXCEPTION 'Journal can only refer to a booked purchase document' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_entries_purchase_document_ref BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION app.check_journal_purchase_document_ref();
CREATE TRIGGER journal_lines_purchase_document_ref BEFORE INSERT ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION app.check_journal_purchase_document_ref();
