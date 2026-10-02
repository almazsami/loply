-- AlterTable
ALTER TABLE "merchant" ADD COLUMN     "period_tolerance_seconds" INTEGER NOT NULL DEFAULT 432000,
ADD COLUMN     "webhook_url" TEXT;

-- CreateTable
CREATE TABLE "merchant_key" (
    "id" TEXT NOT NULL,
    "merchant_id" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "merchant_key_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "merchant_key_merchant_id_purpose_idx" ON "merchant_key"("merchant_id", "purpose");

-- AddForeignKey
ALTER TABLE "merchant_key" ADD CONSTRAINT "merchant_key_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- Guards (stage 5): only known purposes; the tolerance can never make the on-chain period longer.
ALTER TABLE "merchant_key" ADD CONSTRAINT "merchant_key_purpose_check" CHECK ("purpose" IN ('api', 'webhook'));
ALTER TABLE "merchant" ADD CONSTRAINT "merchant_period_tolerance_check" CHECK ("period_tolerance_seconds" >= 0);
