CREATE TABLE "native_artifact" (
	"model" text NOT NULL,
	"id" text NOT NULL,
	"payload" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"uid" text,
	"grant_id" text,
	"sub" text,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "native_artifact_model_id_pk" PRIMARY KEY("model","id")
);
--> statement-breakpoint
CREATE TABLE "native_binding" (
	"client" text NOT NULL,
	"sub" text NOT NULL,
	"revision" text NOT NULL,
	CONSTRAINT "native_binding_client_sub_pk" PRIMARY KEY("client","sub")
);
--> statement-breakpoint
CREATE TABLE "native_client" (
	"id" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"secret" text NOT NULL,
	"registration" jsonb NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_credential" (
	"id" text PRIMARY KEY NOT NULL,
	"sub" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_delivery" (
	"id" text PRIMARY KEY NOT NULL,
	"endpoint" text NOT NULL,
	"payload" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "native_identity" (
	"sub" text PRIMARY KEY NOT NULL,
	"person_id" bigint,
	"bootstrap_user_id" bigint,
	"enabled" boolean DEFAULT true NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"privileged" boolean DEFAULT false NOT NULL,
	"code_hash" text,
	"code_expires_at" timestamp with time zone,
	CONSTRAINT "native_identity_person_id_unique" UNIQUE("person_id"),
	CONSTRAINT "native_identity_bootstrap_user_id_unique" UNIQUE("bootstrap_user_id"),
	CONSTRAINT "native_identity_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "native_identity_owner" CHECK (num_nonnulls("native_identity"."person_id", "native_identity"."bootstrap_user_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "native_identity" ADD CONSTRAINT "native_identity_person_id_iam_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."iam_person"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_identity" ADD CONSTRAINT "native_identity_bootstrap_user_id_iam_user_id_fk" FOREIGN KEY ("bootstrap_user_id") REFERENCES "public"."iam_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "native_artifact_uid" ON "native_artifact" USING btree ("uid");--> statement-breakpoint
CREATE INDEX "native_artifact_grant_id" ON "native_artifact" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "native_artifact_sub" ON "native_artifact" USING btree ("sub");--> statement-breakpoint
CREATE INDEX "native_artifact_expires_at" ON "native_artifact" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "native_credential_sub" ON "native_credential" USING btree ("sub");