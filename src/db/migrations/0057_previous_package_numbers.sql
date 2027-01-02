-- What an auditfile says about an entry that is imported from it (B288): the journal (jrnID and desc) and the number of the
-- transaction (nr), and on a line the reference of its document (docRef). Null on every entry that is made here, on an
-- opening balance, and on an entry that was imported before this was kept: booked entries never change. The triggers
-- journal_entries_immutable and journal_lines_immutable (0024) refuse every update, whatever the column, so also of these.

ALTER TABLE "journal_entries" ADD COLUMN "previous_journal_id" text;
--> statement-breakpoint
ALTER TABLE "journal_entries" ADD COLUMN "previous_journal_description" text;
--> statement-breakpoint
ALTER TABLE "journal_entries" ADD COLUMN "previous_transaction_nr" text;
--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_previous_package_check" CHECK (
	("previous_journal_id" IS NULL AND "previous_journal_description" IS NULL AND "previous_transaction_nr" IS NULL)
	OR ("ledger_import_id" IS NOT NULL AND "previous_journal_id" IS NOT NULL AND "previous_transaction_nr" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "journal_lines" ADD COLUMN "previous_doc_ref" text;
