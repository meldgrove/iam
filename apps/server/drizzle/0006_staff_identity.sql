CREATE TABLE "iam_staff_revision" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"previous_id" uuid,
	"active" boolean DEFAULT true NOT NULL,
	"policy" jsonb NOT NULL,
	"links" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "iam_session" ADD COLUMN "staff_revision" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "iam_staff_active" ON "iam_staff_revision" USING btree ("active") WHERE "iam_staff_revision"."active" = true;