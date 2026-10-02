-- CreateTable
CREATE TABLE "mandate" (
    "id" TEXT NOT NULL,
    "merchant_id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "customer_ref" TEXT NOT NULL,
    "success_url" TEXT,
    "metadata" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "checkout_token" TEXT NOT NULL,
    "checkout_ref" TEXT NOT NULL,
    "link_expires_at" TIMESTAMP(3) NOT NULL,
    "expected_price" DECIMAL(78,0) NOT NULL,
    "expected_cap" DECIMAL(78,0) NOT NULL,
    "expected_period" INTEGER NOT NULL,
    "expected_max_cycles" INTEGER NOT NULL,
    "chain_mandate_id" DECIMAL(78,0),
    "payer_address" TEXT,
    "activated_at" TIMESTAMP(3),
    "first_charge_at" TIMESTAMP(3),
    "next_charge_at" TIMESTAMP(3),
    "charges_done" INTEGER NOT NULL DEFAULT 0,
    "cancelled_at" TIMESTAMP(3),
    "cancelled_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "mandate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_event_done" (
    "chain_event_id" BIGINT NOT NULL,
    "outcome" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_event_done_pkey" PRIMARY KEY ("chain_event_id")
);

-- CreateTable
CREATE TABLE "webhook_event" (
    "id" TEXT NOT NULL,
    "merchant_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "dedup_key" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mandate_checkout_token_key" ON "mandate"("checkout_token");

-- CreateIndex
CREATE UNIQUE INDEX "mandate_checkout_ref_key" ON "mandate"("checkout_ref");

-- CreateIndex
CREATE INDEX "mandate_merchant_id_created_at_idx" ON "mandate"("merchant_id", "created_at");

-- CreateIndex
CREATE INDEX "mandate_status_next_charge_at_idx" ON "mandate"("status", "next_charge_at");

-- CreateIndex
CREATE UNIQUE INDEX "mandate_network_chain_mandate_id_key" ON "mandate"("network", "chain_mandate_id");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_event_dedup_key_key" ON "webhook_event"("dedup_key");

-- CreateIndex
CREATE INDEX "webhook_event_merchant_id_created_at_idx" ON "webhook_event"("merchant_id", "created_at");


-- Guards (api-spec §3.2; mandate-contract-spec §6a).
ALTER TABLE "mandate" ADD CONSTRAINT "mandate_status_check" CHECK (
  "status" IN ('pending', 'active', 'overdue', 'cancelled', 'exhausted', 'expired'));
ALTER TABLE "mandate" ADD CONSTRAINT "mandate_bound_check" CHECK (
  ("status" = 'pending' OR "status" = 'expired' OR "status" = 'cancelled')
  OR ("chain_mandate_id" IS NOT NULL AND "payer_address" IS NOT NULL AND "activated_at" IS NOT NULL));
ALTER TABLE "mandate" ADD CONSTRAINT "mandate_terms_check" CHECK (
  "expected_price" > 0 AND "expected_cap" >= "expected_price" AND "expected_period" >= 86400
  AND "expected_max_cycles" BETWEEN 0 AND 65535 AND "charges_done" >= 0);

-- Binding and terms never change once set: a mandate cannot be moved to another plan, merchant
-- or on-chain mandate.
CREATE FUNCTION "mandate_binding_frozen"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'mandate % cannot be deleted', OLD."id";
  END IF;
  IF (NEW."id", NEW."merchant_id", NEW."plan_id", NEW."network", NEW."token", NEW."checkout_ref",
      NEW."checkout_token", NEW."expected_price", NEW."expected_cap", NEW."expected_period",
      NEW."expected_max_cycles", NEW."created_at")
     IS DISTINCT FROM
     (OLD."id", OLD."merchant_id", OLD."plan_id", OLD."network", OLD."token", OLD."checkout_ref",
      OLD."checkout_token", OLD."expected_price", OLD."expected_cap", OLD."expected_period",
      OLD."expected_max_cycles", OLD."created_at") THEN
    RAISE EXCEPTION 'mandate % terms are frozen', OLD."id";
  END IF;
  IF OLD."chain_mandate_id" IS NOT NULL AND
     (NEW."chain_mandate_id", NEW."payer_address", NEW."activated_at", NEW."first_charge_at")
     IS DISTINCT FROM (OLD."chain_mandate_id", OLD."payer_address", OLD."activated_at", OLD."first_charge_at") THEN
    RAISE EXCEPTION 'mandate % is bound for good', OLD."id";
  END IF;
  IF OLD."status" IN ('cancelled', 'exhausted', 'expired') AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    RAISE EXCEPTION 'mandate % is % for good', OLD."id", OLD."status";
  END IF;
  IF NEW."charges_done" < OLD."charges_done" THEN
    RAISE EXCEPTION 'mandate % charge count cannot go back', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "mandate_binding_frozen" BEFORE UPDATE OR DELETE ON "mandate"
  FOR EACH ROW EXECUTE FUNCTION "mandate_binding_frozen"();

-- The outbox is append-only: an event that happened stays as it was sent.
CREATE TRIGGER "webhook_event_append_only" BEFORE UPDATE OR DELETE ON "webhook_event"
  FOR EACH ROW EXECUTE FUNCTION "plan_price_append_only"();
CREATE TRIGGER "billing_event_done_append_only" BEFORE UPDATE OR DELETE ON "billing_event_done"
  FOR EACH ROW EXECUTE FUNCTION "plan_price_append_only"();

-- AddForeignKey
ALTER TABLE "mandate" ADD CONSTRAINT "mandate_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "mandate" ADD CONSTRAINT "mandate_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plan"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "billing_event_done" ADD CONSTRAINT "billing_event_done_chain_event_id_fkey" FOREIGN KEY ("chain_event_id") REFERENCES "chain_event"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
