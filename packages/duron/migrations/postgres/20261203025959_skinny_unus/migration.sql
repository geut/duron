ALTER TABLE "duron"."jobs_active" ADD COLUMN "action_concurrency_limit" integer;--> statement-breakpoint
ALTER TABLE "duron"."jobs_archive" ADD COLUMN "action_concurrency_limit" integer;