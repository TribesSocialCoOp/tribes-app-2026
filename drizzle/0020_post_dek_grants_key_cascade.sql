ALTER TABLE "post_dek_grants" DROP CONSTRAINT "post_dek_grants_tribe_key_id_tribe_keys_id_fk";
--> statement-breakpoint
ALTER TABLE "post_dek_grants" ADD CONSTRAINT "post_dek_grants_tribe_key_id_tribe_keys_id_fk" FOREIGN KEY ("tribe_key_id") REFERENCES "public"."tribe_keys"("id") ON DELETE cascade ON UPDATE no action;