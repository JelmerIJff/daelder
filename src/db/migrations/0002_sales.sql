-- Phase 3: documents, contacts, products, sales invoices (PLAN.md 5.4) and their links from the
-- journal. Runs as frugalbird_owner.

CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"storage_key" text NOT NULL,
	"original_filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"kind" text NOT NULL,
	"derived_from_document_id" uuid,
	"sales_invoice_id" uuid,
	"uploaded_by_user_id" text,
	"uploaded_via" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "documents_administration_id_sha256_key" UNIQUE("administration_id","sha256"),
	CONSTRAINT "documents_storage_key_key" UNIQUE("storage_key"),
	CONSTRAINT "documents_derived_from_fk" FOREIGN KEY ("administration_id","derived_from_document_id") REFERENCES "documents"("administration_id","id"),
	CONSTRAINT "documents_kind_check" CHECK ("kind" in ('purchase', 'sales_pdf', 'bank_file', 'ledger_file', 'logo', 'export')),
	CONSTRAINT "documents_uploaded_via_check" CHECK ("uploaded_via" in ('ui', 'mcp', 'system')),
	CONSTRAINT "documents_size_check" CHECK ("size_bytes" >= 0),
	CONSTRAINT "documents_sha256_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "documents_storage_key_prefix_check" CHECK (starts_with("storage_key", 'adm/' || "administration_id"::text || '/')),
	CONSTRAINT "documents_sales_pdf_check" CHECK (("kind" = 'sales_pdf') = ("sales_invoice_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"is_customer" boolean DEFAULT true NOT NULL,
	"is_supplier" boolean DEFAULT false NOT NULL,
	"company_name" text NOT NULL,
	"attention" text,
	"address_line1" text,
	"address_line2" text,
	"postal_code" text,
	"city" text,
	"country_code" text DEFAULT 'NL' NOT NULL,
	"email" text,
	"phone" text,
	"kvk_number" text,
	"vat_id" text,
	"payment_term_days" integer,
	"default_expense_account_id" uuid,
	"default_purchase_vat_code_id" uuid,
	"default_sales_vat_code_id" uuid,
	"external_ref" text,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contacts_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "contacts_default_expense_account_fk" FOREIGN KEY ("administration_id","default_expense_account_id") REFERENCES "ledger_accounts"("administration_id","id"),
	CONSTRAINT "contacts_default_purchase_vat_code_fk" FOREIGN KEY ("administration_id","default_purchase_vat_code_id") REFERENCES "vat_codes"("administration_id","id"),
	CONSTRAINT "contacts_default_sales_vat_code_fk" FOREIGN KEY ("administration_id","default_sales_vat_code_id") REFERENCES "vat_codes"("administration_id","id"),
	CONSTRAINT "contacts_country_check" CHECK ("country_code" ~ '^[A-Z]{2}$'),
	CONSTRAINT "contacts_payment_term_check" CHECK ("payment_term_days" is null or "payment_term_days" between 0 and 365),
	CONSTRAINT "contacts_name_check" CHECK (length("company_name") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"name" text NOT NULL,
	"description" text,
	"unit" text,
	"unit_price_cents" bigint NOT NULL,
	"vat_code_id" uuid NOT NULL,
	"revenue_account_id" uuid NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "products_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "products_vat_code_fk" FOREIGN KEY ("administration_id","vat_code_id") REFERENCES "vat_codes"("administration_id","id"),
	CONSTRAINT "products_revenue_account_fk" FOREIGN KEY ("administration_id","revenue_account_id") REFERENCES "ledger_accounts"("administration_id","id"),
	CONSTRAINT "products_name_check" CHECK (length("name") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "sales_invoices" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"kind" text DEFAULT 'invoice' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"number" text,
	"contact_id" uuid NOT NULL,
	"credited_invoice_id" uuid,
	"invoice_date" date NOT NULL,
	"delivery_date" date,
	"due_date" date,
	"reference" text,
	"notes" text,
	"subtotal_cents" bigint,
	"vat_cents" bigint,
	"total_cents" bigint,
	"seller_snapshot" jsonb,
	"buyer_snapshot" jsonb,
	"vat_snapshot" jsonb,
	"is_imported" boolean DEFAULT false NOT NULL,
	"finalized_at" timestamp with time zone,
	"finalized_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sales_invoices_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "sales_invoices_administration_id_number_key" UNIQUE("administration_id","number"),
	CONSTRAINT "sales_invoices_contact_fk" FOREIGN KEY ("administration_id","contact_id") REFERENCES "contacts"("administration_id","id"),
	CONSTRAINT "sales_invoices_credited_fk" FOREIGN KEY ("administration_id","credited_invoice_id") REFERENCES "sales_invoices"("administration_id","id"),
	CONSTRAINT "sales_invoices_kind_check" CHECK ("kind" in ('invoice', 'credit_note')),
	CONSTRAINT "sales_invoices_status_check" CHECK ("status" in ('draft', 'final')),
	CONSTRAINT "sales_invoices_status_fields_check" CHECK (
		("status" = 'draft' and "number" is null and "finalized_at" is null)
		or ("status" = 'final' and "number" is not null and "seller_snapshot" is not null and "buyer_snapshot" is not null
		    and "vat_snapshot" is not null and "subtotal_cents" is not null and "vat_cents" is not null and "total_cents" is not null
		    and "due_date" is not null and "finalized_at" is not null and "total_cents" = "subtotal_cents" + "vat_cents")),
	CONSTRAINT "sales_invoices_credit_check" CHECK (("kind" = 'credit_note') = ("credited_invoice_id" is not null)),
	CONSTRAINT "sales_invoices_not_self_check" CHECK ("credited_invoice_id" is null or "credited_invoice_id" <> "id")
);
--> statement-breakpoint
CREATE TABLE "sales_invoice_lines" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"invoice_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"product_id" uuid,
	"description" text NOT NULL,
	"quantity_milli" bigint NOT NULL,
	"unit_price_cents" bigint NOT NULL,
	"line_total_cents" bigint NOT NULL,
	"vat_code_id" uuid NOT NULL,
	"vat_rate_bps" integer NOT NULL,
	"revenue_account_id" uuid NOT NULL,
	CONSTRAINT "sales_invoice_lines_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "sales_invoice_lines_invoice_position_key" UNIQUE("invoice_id","position"),
	CONSTRAINT "sales_invoice_lines_invoice_fk" FOREIGN KEY ("administration_id","invoice_id") REFERENCES "sales_invoices"("administration_id","id") ON DELETE CASCADE,
	CONSTRAINT "sales_invoice_lines_product_fk" FOREIGN KEY ("administration_id","product_id") REFERENCES "products"("administration_id","id"),
	CONSTRAINT "sales_invoice_lines_vat_code_fk" FOREIGN KEY ("administration_id","vat_code_id") REFERENCES "vat_codes"("administration_id","id"),
	CONSTRAINT "sales_invoice_lines_revenue_account_fk" FOREIGN KEY ("administration_id","revenue_account_id") REFERENCES "ledger_accounts"("administration_id","id"),
	CONSTRAINT "sales_invoice_lines_position_check" CHECK ("position" >= 1),
	CONSTRAINT "sales_invoice_lines_description_check" CHECK (length("description") between 0 and 2000),
	-- Same rounding as lineTotalCents in src/core/sales-invoice.ts (numeric round is half away from zero).
	CONSTRAINT "sales_invoice_lines_total_check" CHECK ("line_total_cents" = round("quantity_milli"::numeric * "unit_price_cents" / 1000))
);
--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_sales_invoice_fk" FOREIGN KEY ("administration_id","sales_invoice_id") REFERENCES "sales_invoices"("administration_id","id");
CREATE UNIQUE INDEX "documents_one_pdf_per_invoice" ON "documents" ("administration_id", "sales_invoice_id") WHERE "kind" = 'sales_pdf';
CREATE INDEX "sales_invoices_list_idx" ON "sales_invoices" ("administration_id", "status", "invoice_date");
CREATE INDEX "contacts_name_idx" ON "contacts" ("administration_id", "company_name");
--> statement-breakpoint

-- ===== Journal: source and open-item references (PLAN.md 5.2) =====
ALTER TABLE "journal_entries" ADD COLUMN "sales_invoice_id" uuid;
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_sales_invoice_fk" FOREIGN KEY ("administration_id","sales_invoice_id") REFERENCES "sales_invoices"("administration_id","id");
-- Exactly the source key that belongs to the source type is filled (sources of later phases follow).
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_source_ref_check" CHECK (("source_type" = 'sales_invoice') = ("sales_invoice_id" is not null));
ALTER TABLE "journal_lines" ADD COLUMN "contact_id" uuid;
ALTER TABLE "journal_lines" ADD COLUMN "sales_invoice_id" uuid;
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_contact_fk" FOREIGN KEY ("administration_id","contact_id") REFERENCES "contacts"("administration_id","id");
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_sales_invoice_fk" FOREIGN KEY ("administration_id","sales_invoice_id") REFERENCES "sales_invoices"("administration_id","id");
CREATE INDEX "journal_lines_open_item_idx" ON "journal_lines" ("administration_id", "sales_invoice_id") WHERE "sales_invoice_id" IS NOT NULL;
CREATE INDEX "journal_entries_sales_invoice_idx" ON "journal_entries" ("administration_id", "sales_invoice_id") WHERE "sales_invoice_id" IS NOT NULL;
--> statement-breakpoint

-- ===== Grants and row-level security =====
GRANT SELECT, INSERT, UPDATE ON contacts, products TO frugalbird_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sales_invoices, sales_invoice_lines TO frugalbird_app;
GRANT SELECT, INSERT ON documents TO frugalbird_app;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['documents', 'contacts', 'products', 'sales_invoices', 'sales_invoice_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO frugalbird_app
                      USING (administration_id = app.current_administration_id())
                      WITH CHECK (administration_id = app.current_administration_id())', t);
  END LOOP;
END $$;
--> statement-breakpoint
CREATE TRIGGER documents_immutable BEFORE UPDATE OR DELETE ON documents
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();
--> statement-breakpoint

-- ===== Sales invoices: a final invoice and its lines never change =====
CREATE FUNCTION app.check_sales_invoice_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_lines int;
  v_sum numeric;
  v_bad int;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'final' THEN
      RAISE EXCEPTION 'Final sales invoice % cannot be deleted', OLD.number USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'final' AND NOT NEW.is_imported THEN
      RAISE EXCEPTION 'A sales invoice starts as draft' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'final' THEN
    RAISE EXCEPTION 'Final sales invoice % cannot be changed', OLD.number USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.administration_id IS DISTINCT FROM OLD.administration_id
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.is_imported IS DISTINCT FROM OLD.is_imported THEN
    RAISE EXCEPTION 'Kind and identity of a sales invoice cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'final' THEN
    -- Finalizing: the stored totals match the lines and every line has the current rate of a sales code.
    SELECT count(*), coalesce(sum(l.line_total_cents), 0) INTO v_lines, v_sum
      FROM sales_invoice_lines l WHERE l.administration_id = NEW.administration_id AND l.invoice_id = NEW.id;
    IF v_lines = 0 THEN
      RAISE EXCEPTION 'Sales invoice without lines cannot be finalized' USING ERRCODE = 'check_violation';
    END IF;
    IF v_sum <> NEW.subtotal_cents THEN
      RAISE EXCEPTION 'Subtotal % of sales invoice does not match its lines (%)', NEW.subtotal_cents, v_sum USING ERRCODE = 'check_violation';
    END IF;
    SELECT count(*) INTO v_bad FROM sales_invoice_lines l
      JOIN vat_codes c ON c.administration_id = l.administration_id AND c.id = l.vat_code_id
     WHERE l.administration_id = NEW.administration_id AND l.invoice_id = NEW.id
       AND (c.direction <> 'sales' OR c.rate_bps <> l.vat_rate_bps);
    IF v_bad > 0 THEN
      RAISE EXCEPTION 'Sales invoice lines need the current rate of a sales VAT code' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.kind = 'credit_note' AND NOT EXISTS (
         SELECT 1 FROM sales_invoices o WHERE o.administration_id = NEW.administration_id AND o.id = NEW.credited_invoice_id
            AND o.kind = 'invoice' AND o.status = 'final' AND o.contact_id = NEW.contact_id) THEN
      RAISE EXCEPTION 'A credit note credits a final invoice of the same contact' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER sales_invoices_change BEFORE INSERT OR UPDATE OR DELETE ON sales_invoices
  FOR EACH ROW EXECUTE FUNCTION app.check_sales_invoice_change();
--> statement-breakpoint
CREATE FUNCTION app.check_sales_invoice_line_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text;
BEGIN
  -- FOR SHARE waits for a concurrent finalization of the invoice and then sees its status.
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT status INTO v_status FROM sales_invoices i WHERE i.administration_id = OLD.administration_id AND i.id = OLD.invoice_id FOR SHARE;
    IF v_status = 'final' THEN
      RAISE EXCEPTION 'Lines of a final sales invoice cannot be changed' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT status INTO v_status FROM sales_invoices i WHERE i.administration_id = NEW.administration_id AND i.id = NEW.invoice_id FOR SHARE;
    IF v_status = 'final' THEN
      RAISE EXCEPTION 'Lines of a final sales invoice cannot be changed' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER sales_invoice_lines_change BEFORE INSERT OR UPDATE OR DELETE ON sales_invoice_lines
  FOR EACH ROW EXECUTE FUNCTION app.check_sales_invoice_line_change();
--> statement-breakpoint

-- ===== A final invoice is booked: one journal entry whose debtors lines equal the signed total =====
CREATE FUNCTION app.check_sales_invoice_booked() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_status text;
  v_kind text;
  v_total bigint;
  v_imported boolean;
  v_entries int;
  v_debtors numeric;
BEGIN
  SELECT status, kind, total_cents, is_imported INTO v_status, v_kind, v_total, v_imported
    FROM sales_invoices WHERE administration_id = NEW.administration_id AND id = NEW.id;
  IF v_status IS DISTINCT FROM 'final' OR v_imported THEN
    RETURN NULL;
  END IF;
  SELECT count(*) INTO v_entries FROM journal_entries e
   WHERE e.administration_id = NEW.administration_id AND e.sales_invoice_id = NEW.id AND e.reverses_entry_id IS NULL;
  IF v_entries <> 1 THEN
    RAISE EXCEPTION 'Final sales invoice % needs exactly one journal entry (has %)', NEW.number, v_entries USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(l.amount_cents), 0) INTO v_debtors
    FROM journal_entries e
    JOIN journal_lines l ON l.administration_id = e.administration_id AND l.entry_id = e.id
    JOIN ledger_accounts a ON a.administration_id = l.administration_id AND a.id = l.ledger_account_id
   WHERE e.administration_id = NEW.administration_id AND e.sales_invoice_id = NEW.id AND e.reverses_entry_id IS NULL
     AND a.system_role = 'debtors';
  IF v_debtors <> (CASE WHEN v_kind = 'credit_note' THEN -v_total ELSE v_total END) THEN
    RAISE EXCEPTION 'Journal entry of sales invoice % does not match its total', NEW.number USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sales_invoices_booked AFTER INSERT OR UPDATE ON sales_invoices
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_sales_invoice_booked();
--> statement-breakpoint

-- ===== An entry or line can only refer to a final sales invoice =====
CREATE FUNCTION app.check_journal_sales_invoice_ref() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.sales_invoice_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM sales_invoices i WHERE i.administration_id = NEW.administration_id AND i.id = NEW.sales_invoice_id AND i.status = 'final') THEN
    RAISE EXCEPTION 'Journal can only refer to a final sales invoice' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_entries_sales_invoice_ref BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION app.check_journal_sales_invoice_ref();
CREATE TRIGGER journal_lines_sales_invoice_ref BEFORE INSERT ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION app.check_journal_sales_invoice_ref();
