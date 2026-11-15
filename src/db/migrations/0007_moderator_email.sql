DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'moderators'
      AND column_name = 'login_id'
  ) THEN
    ALTER TABLE "moderators" RENAME COLUMN "login_id" TO "email";
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'moderators_login_id_unique'
  ) THEN
    ALTER TABLE "moderators" RENAME CONSTRAINT "moderators_login_id_unique" TO "moderators_email_unique";
  END IF;

  ALTER TABLE "moderators" ALTER COLUMN "email" TYPE varchar(255);
END $$;
