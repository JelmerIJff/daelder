-- Phase 5: bank accounts, imports, transactions, booking rules and contact IBANs (PLAN.md 5.5),
-- and the link from the journal to a bank transaction. Runs as frugalbird_owner.

CREATE TABLE "bank_accounts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"iban" text NOT NULL,
	"name" text NOT NULL,
	"ledger_account_id" uuid NOT NULL,
	-- Transactions before this date are skipped at import: they are in the imported history.
	"import_start_date" date,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_accounts_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "bank_accounts_iban_key" UNIQUE("administration_id","iban"),
	CONSTRAINT "bank_accounts_ledger_account_key" UNIQUE("administration_id","ledger_account_id"),
	CONSTRAINT "bank_accounts_ledger_account_fk" FOREIGN KEY ("administration_id","ledger_account_id") REFERENCES "ledger_accounts"("administration_id","id"),
	CONSTRAINT "bank_accounts_iban_check" CHECK ("iban" ~ '^[A-Z0-9]{5,34}$'),
	CONSTRAINT "bank_accounts_name_check" CHECK (length("name") between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "bank_imports" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"bank_account_id" uuid NOT NULL,
	"document_id" uuid,
	"format" text NOT NULL,
	-- Period and opening balance after skipping transactions before the import start date.
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"opening_balance_cents" bigint,
	"closing_balance_cents" bigint,
	"parsed_count" integer NOT NULL,
	"inserted_count" integer NOT NULL,
	"duplicate_count" integer NOT NULL,
	"skipped_count" integer NOT NULL,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by_user_id" text,
	"created_via" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_imports_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "bank_imports_bank_account_fk" FOREIGN KEY ("administration_id","bank_account_id") REFERENCES "bank_accounts"("administration_id","id"),
	CONSTRAINT "bank_imports_document_fk" FOREIGN KEY ("administration_id","document_id") REFERENCES "documents"("administration_id","id"),
	CONSTRAINT "bank_imports_format_check" CHECK ("format" in ('camt053', 'ing_csv', 'psd2')),
	CONSTRAINT "bank_imports_period_check" CHECK ("period_start" <= "period_end"),
	CONSTRAINT "bank_imports_counts_check" CHECK (
		"inserted_count" >= 0 and "duplicate_count" >= 0 and "skipped_count" >= 0
		and "parsed_count" = "inserted_count" + "duplicate_count" + "skipped_count"),
	CONSTRAINT "bank_imports_created_via_check" CHECK ("created_via" in ('ui', 'mcp', 'system')),
	CONSTRAINT "bank_imports_warnings_check" CHECK (jsonb_typeof("warnings") = 'array')
);
--> statement-breakpoint
CREATE TABLE "bank_transactions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"bank_account_id" uuid NOT NULL,
	"import_id" uuid NOT NULL,
	"booking_date" date NOT NULL,
	"value_date" date NOT NULL,
	-- Positive is received, negative is paid.
	"amount_cents" bigint NOT NULL,
	"counterparty_name" text,
	"counterparty_iban" text,
	"description" text,
	"payment_reference" text,
	"end_to_end_id" text,
	"mandate_id" text,
	"bank_reference" text,
	"transaction_code" text,
	"balance_after_cents" bigint,
	"dedupe_key" text NOT NULL,
	"dedupe_seq" integer NOT NULL,
	-- The current booking; NULL is unprocessed.
	"journal_entry_id" uuid,
	"raw" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_transactions_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "bank_transactions_dedupe_key" UNIQUE("administration_id","bank_account_id","dedupe_key","dedupe_seq"),
	CONSTRAINT "bank_transactions_journal_entry_key" UNIQUE("administration_id","journal_entry_id"),
	CONSTRAINT "bank_transactions_bank_account_fk" FOREIGN KEY ("administration_id","bank_account_id") REFERENCES "bank_accounts"("administration_id","id"),
	-- Deferred: the import row is written after its transactions, with the final counts.
	CONSTRAINT "bank_transactions_import_fk" FOREIGN KEY ("administration_id","import_id") REFERENCES "bank_imports"("administration_id","id") DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "bank_transactions_amount_check" CHECK ("amount_cents" <> 0),
	CONSTRAINT "bank_transactions_dedupe_check" CHECK ("dedupe_key" ~ '^[0-9a-f]{64}$' and "dedupe_seq" >= 0),
	CONSTRAINT "bank_transactions_raw_check" CHECK (jsonb_typeof("raw") = 'object')
);
--> statement-breakpoint
CREATE TABLE "booking_rules" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"name" text NOT NULL,
	"priority" integer DEFAULT 100 NOT NULL,
	"match_field" text NOT NULL,
	"match_operator" text NOT NULL,
	"match_value" text NOT NULL,
	"direction" text DEFAULT 'any' NOT NULL,
	"action" text NOT NULL,
	"ledger_account_id" uuid,
	"vat_code_id" uuid,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "booking_rules_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "booking_rules_ledger_account_fk" FOREIGN KEY ("administration_id","ledger_account_id") REFERENCES "ledger_accounts"("administration_id","id"),
	CONSTRAINT "booking_rules_vat_code_fk" FOREIGN KEY ("administration_id","vat_code_id") REFERENCES "vat_codes"("administration_id","id"),
	CONSTRAINT "booking_rules_name_check" CHECK (length("name") between 1 and 100),
	CONSTRAINT "booking_rules_priority_check" CHECK ("priority" between 0 and 10000),
	CONSTRAINT "booking_rules_match_field_check" CHECK ("match_field" in ('counterparty_name', 'counterparty_iban', 'description')),
	CONSTRAINT "booking_rules_match_operator_check" CHECK ("match_operator" in ('contains', 'equals')),
	CONSTRAINT "booking_rules_match_value_check" CHECK (length(btrim("match_value")) between 1 and 200),
	CONSTRAINT "booking_rules_direction_check" CHECK ("direction" in ('in', 'out', 'any')),
	CONSTRAINT "booking_rules_action_check" CHECK (
		("action" = 'book' and "ledger_account_id" is not null)
		or ("action" = 'private' and "ledger_account_id" is null and "vat_code_id" is null))
);
--> statement-breakpoint
CREATE TABLE "contact_ibans" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"administration_id" uuid NOT NULL REFERENCES "administrations"("id"),
	"contact_id" uuid NOT NULL,
	"iban" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contact_ibans_administration_id_id_key" UNIQUE("administration_id","id"),
	CONSTRAINT "contact_ibans_iban_key" UNIQUE("administration_id","iban"),
	CONSTRAINT "contact_ibans_contact_fk" FOREIGN KEY ("administration_id","contact_id") REFERENCES "contacts"("administration_id","id"),
	CONSTRAINT "contact_ibans_iban_check" CHECK ("iban" ~ '^[A-Z0-9]{5,34}$')
);
--> statement-breakpoint
CREATE INDEX "bank_transactions_list_idx" ON "bank_transactions" ("administration_id", "bank_account_id", "booking_date" DESC, "id" DESC);
CREATE INDEX "bank_transactions_unprocessed_idx" ON "bank_transactions" ("administration_id", "booking_date") WHERE "journal_entry_id" IS NULL;
CREATE INDEX "bank_imports_account_idx" ON "bank_imports" ("administration_id", "bank_account_id", "period_start");
CREATE INDEX "contact_ibans_contact_idx" ON "contact_ibans" ("administration_id", "contact_id");
--> statement-breakpoint

-- ===== Journal: the bank transaction a booking belongs to =====
ALTER TABLE "journal_entries" ADD COLUMN "bank_transaction_id" uuid;
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_bank_transaction_fk" FOREIGN KEY ("administration_id","bank_transaction_id") REFERENCES "bank_transactions"("administration_id","id");
ALTER TABLE "journal_entries" DROP CONSTRAINT "journal_entries_source_ref_check";
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_source_ref_check" CHECK (
	(("source_type" = 'sales_invoice') = ("sales_invoice_id" is not null))
	and (("source_type" in ('purchase_document', 'private_payment')) = ("purchase_document_id" is not null))
	and (("source_type" = 'bank_transaction') = ("bank_transaction_id" is not null)));
CREATE INDEX "journal_entries_bank_transaction_idx" ON "journal_entries" ("administration_id", "bank_transaction_id") WHERE "bank_transaction_id" IS NOT NULL;
ALTER TABLE "bank_transactions" ADD CONSTRAINT "bank_transactions_journal_entry_fk" FOREIGN KEY ("administration_id","journal_entry_id") REFERENCES "journal_entries"("administration_id","id");
--> statement-breakpoint

-- ===== Grants and row-level security =====
GRANT SELECT, INSERT, UPDATE ON bank_accounts, bank_transactions, contact_ibans TO frugalbird_app;
GRANT SELECT, INSERT ON bank_imports TO frugalbird_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON booking_rules TO frugalbird_app;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_accounts', 'bank_imports', 'bank_transactions', 'booking_rules', 'contact_ibans'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO frugalbird_app
                      USING (administration_id = app.current_administration_id())
                      WITH CHECK (administration_id = app.current_administration_id())', t);
  END LOOP;
END $$;
--> statement-breakpoint

-- ===== Bank accounts: the ledger account is a plain asset account; IBAN and account fixed once used =====
CREATE FUNCTION app.check_bank_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ledger_accounts a WHERE a.administration_id = NEW.administration_id AND a.id = NEW.ledger_account_id
                    AND a.type = 'asset' AND a.system_role IS NULL) THEN
    RAISE EXCEPTION 'The ledger account of a bank account must be an asset account without system role' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.administration_id IS DISTINCT FROM OLD.administration_id THEN
      RAISE EXCEPTION 'Identity of a bank account cannot change' USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.iban IS DISTINCT FROM OLD.iban OR NEW.ledger_account_id IS DISTINCT FROM OLD.ledger_account_id)
       AND EXISTS (SELECT 1 FROM bank_transactions t WHERE t.administration_id = OLD.administration_id AND t.bank_account_id = OLD.id) THEN
      RAISE EXCEPTION 'IBAN and ledger account of a bank account with transactions cannot change' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER bank_accounts_check BEFORE INSERT OR UPDATE ON bank_accounts
  FOR EACH ROW EXECUTE FUNCTION app.check_bank_account();
--> statement-breakpoint

-- ===== Bank transactions: imported data never changes; only the current booking does =====
CREATE FUNCTION app.check_bank_transaction_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'journal_entry_id') <> (to_jsonb(OLD) - 'journal_entry_id') THEN
    RAISE EXCEPTION 'An imported bank transaction cannot be changed, only booked' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER bank_transactions_change BEFORE UPDATE ON bank_transactions
  FOR EACH ROW EXECUTE FUNCTION app.check_bank_transaction_change();
--> statement-breakpoint

-- ===== A transaction's bookings: at most one live entry, and journal_entry_id points to it =====
-- Every entry of a transaction books exactly its amount on the bank's ledger account (a reversal the
-- opposite), and a reversal reverses an entry of the same transaction.
CREATE FUNCTION app.check_bank_transaction_booking(p_administration_id uuid, p_transaction_id uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_tx record;
  v_live uuid;
  v_live_count int;
  v_bad int;
BEGIN
  SELECT t.amount_cents, t.journal_entry_id, b.ledger_account_id INTO v_tx
    FROM bank_transactions t JOIN bank_accounts b ON b.administration_id = t.administration_id AND b.id = t.bank_account_id
   WHERE t.administration_id = p_administration_id AND t.id = p_transaction_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bank transaction % not found', p_transaction_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*), min(e.id::text)::uuid INTO v_live_count, v_live FROM journal_entries e
   WHERE e.administration_id = p_administration_id AND e.bank_transaction_id = p_transaction_id AND e.reverses_entry_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.administration_id = e.administration_id AND r.reverses_entry_id = e.id);
  IF v_live_count > 1 THEN
    RAISE EXCEPTION 'Bank transaction % is booked more than once', p_transaction_id USING ERRCODE = 'check_violation';
  END IF;
  IF v_tx.journal_entry_id IS DISTINCT FROM v_live THEN
    RAISE EXCEPTION 'Bank transaction % does not point to its current booking', p_transaction_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO v_bad FROM journal_entries e
   WHERE e.administration_id = p_administration_id AND e.bank_transaction_id = p_transaction_id
     AND (
       (SELECT coalesce(sum(l.amount_cents), 0) FROM journal_lines l
         WHERE l.administration_id = e.administration_id AND l.entry_id = e.id AND l.ledger_account_id = v_tx.ledger_account_id)
       <> CASE WHEN e.reverses_entry_id IS NULL THEN v_tx.amount_cents ELSE -v_tx.amount_cents END
       OR (e.reverses_entry_id IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM journal_entries o WHERE o.administration_id = e.administration_id AND o.id = e.reverses_entry_id
                AND o.bank_transaction_id = p_transaction_id)));
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'A booking of bank transaction % does not match its amount on the bank account', p_transaction_id USING ERRCODE = 'check_violation';
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION app.check_bank_transaction_booked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.check_bank_transaction_booking(NEW.administration_id, NEW.id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER bank_transactions_booked AFTER INSERT OR UPDATE ON bank_transactions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_bank_transaction_booked();
--> statement-breakpoint
CREATE FUNCTION app.check_journal_bank_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.bank_transaction_id IS NOT NULL THEN
    PERFORM app.check_bank_transaction_booking(NEW.administration_id, NEW.bank_transaction_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER journal_entries_bank_transaction AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_journal_bank_transaction();
--> statement-breakpoint

-- ===== The bank's ledger account only moves through bank transactions =====
CREATE FUNCTION app.check_bank_ledger_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_entry record;
BEGIN
  IF EXISTS (SELECT 1 FROM bank_accounts b WHERE b.administration_id = NEW.administration_id AND b.ledger_account_id = NEW.ledger_account_id) THEN
    SELECT e.source_type, e.bank_transaction_id INTO v_entry FROM journal_entries e WHERE e.administration_id = NEW.administration_id AND e.id = NEW.entry_id;
    IF v_entry.source_type NOT IN ('bank_transaction', 'opening_balance', 'ledger_import', 'year_close') THEN
      RAISE EXCEPTION 'The ledger account of a bank account is only booked through its bank transactions' USING ERRCODE = 'check_violation';
    END IF;
    IF v_entry.source_type = 'bank_transaction' AND NOT EXISTS (
         SELECT 1 FROM bank_transactions t JOIN bank_accounts b ON b.administration_id = t.administration_id AND b.id = t.bank_account_id
          WHERE t.administration_id = NEW.administration_id AND t.id = v_entry.bank_transaction_id AND b.ledger_account_id = NEW.ledger_account_id) THEN
      RAISE EXCEPTION 'A bank booking can only use the ledger account of its own bank account' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_lines_bank_ledger BEFORE INSERT ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION app.check_bank_ledger_line();
