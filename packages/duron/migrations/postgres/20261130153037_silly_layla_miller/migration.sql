CREATE INDEX IF NOT EXISTS "idx_jobs_active_created_at_id" ON "duron"."jobs_active" ("created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_jobs_active_started_at_id" ON "duron"."jobs_active" ("started_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_jobs_active_status_c_id" ON "duron"."jobs_active" ("status" COLLATE "C","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_jobs_archive_created_at_id" ON "duron"."jobs_archive" ("created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_jobs_archive_started_at_id" ON "duron"."jobs_archive" ("started_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_jobs_archive_status_c_id" ON "duron"."jobs_archive" ("status" COLLATE "C","id");