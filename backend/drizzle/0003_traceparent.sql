ALTER TABLE "outbox" ADD COLUMN "traceparent" text;--> statement-breakpoint
ALTER TABLE "pending_checks" ADD COLUMN "traceparent" text;