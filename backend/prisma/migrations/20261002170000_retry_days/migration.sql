-- ADR 0008: the retry window in days, set by the merchant per plan and, optionally, per sign_url.
ALTER TABLE "plan" ADD COLUMN "retry_days" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "mandate" ADD COLUMN "retry_days" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "plan" ADD CONSTRAINT "plan_retry_days_check" CHECK ("retry_days" BETWEEN 0 AND 30);
ALTER TABLE "mandate" ADD CONSTRAINT "mandate_retry_days_check" CHECK ("retry_days" BETWEEN 0 AND 30);
-- Existing daily plans have no room for retries (ADR 0008, limit): one attempt.
UPDATE "plan" SET "retry_days" = 0 WHERE "period_seconds" <= 86400;
UPDATE "mandate" SET "retry_days" = 0 WHERE "expected_period" >= (SELECT "period_seconds" FROM "plan" WHERE "plan"."id" = "mandate"."plan_id");
