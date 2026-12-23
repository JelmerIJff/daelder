-- Phase 6 foundation (PLAN.md 5.2, 5.6): VAT returns, fiscal year closings, manual entries (memoriaal)
-- and ledger imports, plus the journal references to them. Behaviour (triggers) for closing and the
-- memoriaal lives in 0006, for the XAF import in 0007.

CREATE TABLE "vat_returns" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"rubrics" jsonb NOT NULL,
	"payable_cents" bigint NOT NULL,
	"filed_on" date,
	"closed_by_user_id" text,
	"created_via" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vat_returns_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "vat_returns_period_key" UNIQUE("administration_id","period_start"),
	CONSTRAINT "vat_returns_range_check" CHECK ("period_start" <= "period_end"),
	CONSTRAINT "vat_returns_created_via_check" CHECK ("created_via" in ('ui', 'mcp', 'system'))
);
--> statement-breakpoint
CREATE TABLE "fiscal_year_closings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"year" integer NOT NULL,
	"closed_by_user_id" text,
	"created_via" text NOT NULL,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fiscal_year_closings_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "fiscal_year_closings_year_key" UNIQUE("administration_id","year"),
	CONSTRAINT "fiscal_year_closings_year_check" CHECK ("year" between 2000 and 2999),
	CONSTRAINT "fiscal_year_closings_created_via_check" CHECK ("created_via" in ('ui', 'mcp', 'system'))
);
--> statement-breakpoint
CREATE TABLE "manual_entries" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"status" text DEFAULT 'draft' NOT NULL,
	"date" date NOT NULL,
	"description" text NOT NULL,
	"lines" jsonb NOT NULL,
	"posted_at" timestamp with time zone,
	"posted_by_user_id" text,
	"created_by_user_id" text,
	"created_via" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "manual_entries_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "manual_entries_status_check" CHECK ("status" in ('draft', 'posted')),
	CONSTRAINT "manual_entries_posted_check" CHECK (("status" = 'posted') = ("posted_at" is not null)),
	CONSTRAINT "manual_entries_description_check" CHECK (length("description") between 1 and 500),
	CONSTRAINT "manual_entries_lines_check" CHECK (jsonb_typeof("lines") = 'array'),
	CONSTRAINT "manual_entries_created_via_check" CHECK ("created_via" in ('ui', 'mcp', 'system'))
);
--> statement-breakpoint
CREATE TABLE "ledger_imports" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"document_id" uuid NOT NULL,
	"format" text NOT NULL,
	"fiscal_year" integer NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"account_mapping" jsonb NOT NULL,
	"vat_code_mapping" jsonb NOT NULL,
	"entry_count" integer NOT NULL,
	"created_by_user_id" text,
	"created_via" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_imports_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "ledger_imports_fiscal_year_key" UNIQUE("administration_id","fiscal_year"),
	CONSTRAINT "ledger_imports_format_check" CHECK ("format" in ('xaf_3_2', 'xaf_4_0')),
	CONSTRAINT "ledger_imports_range_check" CHECK ("period_start" <= "period_end"),
	CONSTRAINT "ledger_imports_created_via_check" CHECK ("created_via" in ('ui', 'mcp', 'system')),
	CONSTRAINT "ledger_imports_document_fk" FOREIGN KEY ("administration_id","document_id") REFERENCES "documents"("administration_id","id")
);
--> statement-breakpoint

-- ===== Journal references =====
ALTER TABLE "journal_entries" ADD COLUMN "manual_entry_id" uuid;
ALTER TABLE "journal_entries" ADD COLUMN "vat_return_id" uuid;
ALTER TABLE "journal_entries" ADD COLUMN "fiscal_year_closing_id" uuid;
ALTER TABLE "journal_entries" ADD COLUMN "ledger_import_id" uuid;
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_manual_entry_fk" FOREIGN KEY ("administration_id","manual_entry_id") REFERENCES "manual_entries"("administration_id","id");
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_vat_return_fk" FOREIGN KEY ("administration_id","vat_return_id") REFERENCES "vat_returns"("administration_id","id");
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_fiscal_year_closing_fk" FOREIGN KEY ("administration_id","fiscal_year_closing_id") REFERENCES "fiscal_year_closings"("administration_id","id");
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_ledger_import_fk" FOREIGN KEY ("administration_id","ledger_import_id") REFERENCES "ledger_imports"("administration_id","id");
ALTER TABLE "journal_entries" DROP CONSTRAINT "journal_entries_source_ref_check";
-- 'manual' entries from before phase 6 (postJournalEntry) have no memoriaal row, and phase 5 history
-- entries may be 'year_close' without a closing row, so those two are implications.
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_source_ref_check" CHECK (
	(("source_type" = 'sales_invoice') = ("sales_invoice_id" is not null))
	and (("source_type" in ('purchase_document', 'private_payment')) = ("purchase_document_id" is not null))
	and (("source_type" = 'bank_transaction') = ("bank_transaction_id" is not null))
	and ("manual_entry_id" is null or "source_type" = 'manual')
	and (("source_type" = 'vat_return') = ("vat_return_id" is not null))
	and ("fiscal_year_closing_id" is null or "source_type" = 'year_close')
	and (("source_type" in ('opening_balance', 'ledger_import')) = ("ledger_import_id" is not null)));
CREATE INDEX "journal_entries_manual_entry_idx" ON "journal_entries" ("administration_id", "manual_entry_id") WHERE "manual_entry_id" IS NOT NULL;
CREATE INDEX "journal_entries_ledger_import_idx" ON "journal_entries" ("administration_id", "ledger_import_id") WHERE "ledger_import_id" IS NOT NULL;
ALTER TABLE "period_locks" ADD CONSTRAINT "period_locks_vat_return_fk" FOREIGN KEY ("administration_id","vat_return_id") REFERENCES "vat_returns"("administration_id","id");
ALTER TABLE "period_locks" ADD CONSTRAINT "period_locks_vat_return_check" CHECK ("vat_return_id" is null or "kind" = 'vat');
--> statement-breakpoint

-- ===== Grants and row-level security =====
GRANT SELECT, INSERT ON vat_returns, fiscal_year_closings, ledger_imports TO frugalbird_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON manual_entries TO frugalbird_app;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['vat_returns', 'fiscal_year_closings', 'manual_entries', 'ledger_imports'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO frugalbird_app
      USING (administration_id = app.current_administration_id())
      WITH CHECK (administration_id = app.current_administration_id())', t);
  END LOOP;
END $$;
