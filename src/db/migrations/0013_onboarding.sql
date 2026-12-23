-- Onboarding: the legal form of an administration and whether its owner went through the first setup.
-- Only the sole proprietorship is supported; another legal form needs its own ledger schema and year
-- closing first, so the database refuses it.
ALTER TABLE "administrations" ADD COLUMN "legal_form" text DEFAULT 'sole_proprietorship' NOT NULL, ADD COLUMN "onboarded_at" timestamp with time zone;
ALTER TABLE "administrations" ADD CONSTRAINT "administrations_legal_form_check" CHECK ("legal_form" = 'sole_proprietorship');
--> statement-breakpoint
-- Administrations that exist already are in use: their owners do not see the setup.
UPDATE "administrations" SET "onboarded_at" = now();
