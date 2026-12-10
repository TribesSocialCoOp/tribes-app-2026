CREATE TABLE "post_dek_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"post_id" text NOT NULL,
	"tribe_id" text NOT NULL,
	"tribe_key_id" text NOT NULL,
	"wrapped_key" text NOT NULL,
	"wrap_iv" text NOT NULL,
	"granted_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT NOW()
);
--> statement-breakpoint
ALTER TABLE "media_files" ADD COLUMN "post_id" text;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "kind" text DEFAULT 'post' NOT NULL;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "source_post_id" text;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "share_caption" text;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "encryption_mode" text;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "post_dek_grants" ADD CONSTRAINT "post_dek_grants_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_dek_grants" ADD CONSTRAINT "post_dek_grants_tribe_id_tribes_id_fk" FOREIGN KEY ("tribe_id") REFERENCES "public"."tribes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_dek_grants" ADD CONSTRAINT "post_dek_grants_tribe_key_id_tribe_keys_id_fk" FOREIGN KEY ("tribe_key_id") REFERENCES "public"."tribe_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_dek_grants" ADD CONSTRAINT "post_dek_grants_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_post_dek_grants_post" ON "post_dek_grants" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "idx_post_dek_grants_tribe" ON "post_dek_grants" USING btree ("tribe_id");--> statement-breakpoint
CREATE UNIQUE INDEX "post_dek_grants_post_tribe_unique" ON "post_dek_grants" USING btree ("post_id","tribe_id");--> statement-breakpoint
ALTER TABLE "media_files" ADD CONSTRAINT "media_files_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posts" ADD CONSTRAINT "posts_source_post_id_posts_id_fk" FOREIGN KEY ("source_post_id") REFERENCES "public"."posts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_media_files_post" ON "media_files" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "idx_posts_source" ON "posts" USING btree ("source_post_id") WHERE kind = 'share';--> statement-breakpoint
ALTER TABLE "posts" ADD CONSTRAINT "posts_share_shape" CHECK (("posts"."kind" = 'post' AND "posts"."source_post_id" IS NULL) OR ("posts"."kind" = 'share' AND "posts"."tribe_id" IS NOT NULL AND ("posts"."source_post_id" IS NOT NULL OR "posts"."is_removed" = true)));