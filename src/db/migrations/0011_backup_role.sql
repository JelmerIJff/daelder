-- Phase 7: pg_dump runs under the backup role and must also read the migration history, so a
-- restored database knows which migrations it already has.
GRANT USAGE ON SCHEMA drizzle TO frugalbird_backup;
--> statement-breakpoint
GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO frugalbird_backup;
--> statement-breakpoint
GRANT SELECT ON ALL SEQUENCES IN SCHEMA drizzle TO frugalbird_backup;
