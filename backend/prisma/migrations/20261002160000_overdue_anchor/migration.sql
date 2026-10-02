-- AlterTable
ALTER TABLE "mandate" ADD COLUMN     "billing_anchor_at" TIMESTAMP(3),
ADD COLUMN     "billing_anchor_cycle" INTEGER NOT NULL DEFAULT 0;


-- ADR 0007: the calendar anchor of existing mandates is their first charge.
UPDATE "mandate" SET "billing_anchor_at" = "first_charge_at" WHERE "first_charge_at" IS NOT NULL AND "billing_anchor_at" IS NULL;
ALTER TABLE "mandate" ADD CONSTRAINT "mandate_anchor_check" CHECK ("billing_anchor_cycle" >= 0);
-- `blocked` (AML, ADR 0007 decision 2): stopped, not final - a person may resume it after review.
ALTER TABLE "mandate" DROP CONSTRAINT "mandate_status_check";
ALTER TABLE "mandate" ADD CONSTRAINT "mandate_status_check" CHECK (
  "status" IN ('pending', 'active', 'overdue', 'blocked', 'cancelled', 'exhausted', 'expired'));
