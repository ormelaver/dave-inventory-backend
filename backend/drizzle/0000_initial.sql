CREATE TABLE "resource_edges" (
	"tenant_id" text NOT NULL,
	"src_arn" text NOT NULL,
	"kind" text NOT NULL,
	"dst_arn" text NOT NULL,
	CONSTRAINT "resource_edges_tenant_id_src_arn_kind_dst_arn_pk" PRIMARY KEY("tenant_id","src_arn","kind","dst_arn")
);
--> statement-breakpoint
CREATE TABLE "resources" (
	"tenant_id" text NOT NULL,
	"arn" text NOT NULL,
	"type" text NOT NULL,
	"region" text NOT NULL,
	"slice_region" text NOT NULL,
	"aws_account_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"tags" jsonb NOT NULL,
	"attributes" jsonb NOT NULL,
	"version" integer NOT NULL,
	"last_modified" timestamp with time zone,
	"source" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_scan_id" uuid,
	"last_heard_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"deleted_reason" text,
	"deleted_by" text,
	"absent_since" timestamp with time zone,
	CONSTRAINT "resources_tenant_id_arn_pk" PRIMARY KEY("tenant_id","arn")
);
--> statement-breakpoint
CREATE TABLE "scan_slices" (
	"tenant_id" text NOT NULL,
	"scan_id" uuid NOT NULL,
	"type" text NOT NULL,
	"region" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"pages" integer DEFAULT 0 NOT NULL,
	"resources" integer DEFAULT 0 NOT NULL,
	"next_cursor" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "scan_slices_tenant_id_scan_id_type_region_pk" PRIMARY KEY("tenant_id","scan_id","type","region")
);
--> statement-breakpoint
CREATE TABLE "scans" (
	"tenant_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"trigger" text NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"slices_total" integer NOT NULL,
	"slices_succeeded" integer DEFAULT 0 NOT NULL,
	"slices_denied" integer DEFAULT 0 NOT NULL,
	"slices_failed" integer DEFAULT 0 NOT NULL,
	"resources_seen" integer DEFAULT 0 NOT NULL,
	"deletions" integer DEFAULT 0 NOT NULL,
	"delete_mode" text,
	"deletions_note" text,
	CONSTRAINT "scans_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "slice_coverage" (
	"tenant_id" text NOT NULL,
	"type" text NOT NULL,
	"region" text NOT NULL,
	"last_success_scan_id" uuid,
	"last_success_at" timestamp with time zone,
	"last_attempt_scan_id" uuid NOT NULL,
	"last_attempt_at" timestamp with time zone NOT NULL,
	"last_attempt_status" text NOT NULL,
	"last_attempt_error" text,
	CONSTRAINT "slice_coverage_tenant_id_type_region_pk" PRIMARY KEY("tenant_id","type","region")
);
--> statement-breakpoint
CREATE INDEX "resources_live_by_slice" ON "resources" USING btree ("tenant_id","type","slice_region") WHERE "resources"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "scans_one_running_per_tenant" ON "scans" USING btree ("tenant_id") WHERE "scans"."status" = 'running';