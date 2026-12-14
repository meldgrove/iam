ALTER TABLE "native_credential" ADD COLUMN "label" varchar(80);--> statement-breakpoint
ALTER TABLE "native_credential" ADD COLUMN "last_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "native_identity" ADD COLUMN "display_name" varchar(200);