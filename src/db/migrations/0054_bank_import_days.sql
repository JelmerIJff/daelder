-- What a bank file held per day: [{date, count, cents}], over every transaction of it from the start of the bookkeeping,
-- stored or already known (B282). Null for an import from before this was kept: those rows stay as they are, and the
-- days of such an import are still read from the transactions it stored itself.

ALTER TABLE "bank_imports" ADD COLUMN "days" jsonb;
--> statement-breakpoint
ALTER TABLE "bank_imports" ADD CONSTRAINT "bank_imports_days_check" CHECK ("days" IS NULL OR jsonb_typeof("days") = 'array');
