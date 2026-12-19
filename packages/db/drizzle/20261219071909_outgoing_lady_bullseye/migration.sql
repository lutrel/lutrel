ALTER TABLE "keys" DROP CONSTRAINT "keys_passwordKekSalt_key";--> statement-breakpoint
ALTER TABLE "keys" DROP COLUMN "passwordKekParams";--> statement-breakpoint
ALTER TABLE "keys" DROP COLUMN "passwordKekSalt";