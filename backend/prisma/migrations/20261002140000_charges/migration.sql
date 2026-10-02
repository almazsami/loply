-- DropForeignKey
ALTER TABLE "webhook_attempt" DROP CONSTRAINT "webhook_attempt_event_fkey";

-- DropForeignKey
ALTER TABLE "webhook_delivery" DROP CONSTRAINT "webhook_delivery_event_fkey";

-- CreateTable
CREATE TABLE "charge" (
    "id" TEXT NOT NULL,
    "merchant_id" TEXT NOT NULL,
    "mandate_id" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "cycle" INTEGER NOT NULL,
    "due_at" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3),
    "first_failed_at" TIMESTAMP(3),
    "last_reason" TEXT,
    "amount" DECIMAL(78,0) NOT NULL,
    "merchant_credit" DECIMAL(78,0) NOT NULL,
    "commission" DECIMAL(78,0) NOT NULL,
    "transaction_fee" DECIMAL(78,0) NOT NULL,
    "ledger_tx_id" BIGINT,
    "tx_hash" TEXT,
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "charge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "charge_attempt" (
    "id" BIGSERIAL NOT NULL,
    "charge_id" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "charge_intent_id" BIGINT,
    "charge_ref" TEXT,
    "amount" DECIMAL(78,0) NOT NULL,
    "nonce" INTEGER,
    "gas_limit" DECIMAL(78,0),
    "raw_tx" TEXT,
    "tx_hash" TEXT,
    "sent_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "charge_attempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gas_spend" (
    "id" BIGSERIAL NOT NULL,
    "network" TEXT NOT NULL,
    "tx_hash" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "gas_used" DECIMAL(78,0) NOT NULL,
    "effective_gas_price" DECIMAL(78,0) NOT NULL,
    "fee_wei" DECIMAL(78,0) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gas_spend_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "charge_ledger_tx_id_key" ON "charge"("ledger_tx_id");

-- CreateIndex
CREATE INDEX "charge_network_status_next_attempt_at_idx" ON "charge"("network", "status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "charge_merchant_id_created_at_idx" ON "charge"("merchant_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "charge_mandate_id_cycle_key" ON "charge"("mandate_id", "cycle");

-- CreateIndex
CREATE UNIQUE INDEX "charge_attempt_charge_intent_id_key" ON "charge_attempt"("charge_intent_id");

-- CreateIndex
CREATE UNIQUE INDEX "charge_attempt_tx_hash_key" ON "charge_attempt"("tx_hash");

-- CreateIndex
CREATE INDEX "charge_attempt_network_status_idx" ON "charge_attempt"("network", "status");

-- CreateIndex
CREATE UNIQUE INDEX "gas_spend_tx_hash_key" ON "gas_spend"("tx_hash");

-- CreateIndex
CREATE INDEX "gas_spend_network_created_at_idx" ON "gas_spend"("network", "created_at");

-- AddForeignKey
ALTER TABLE "charge_attempt" ADD CONSTRAINT "charge_attempt_charge_id_fkey" FOREIGN KEY ("charge_id") REFERENCES "charge"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


ALTER TABLE "charge" ADD CONSTRAINT "charge_mandate_fkey" FOREIGN KEY ("mandate_id") REFERENCES "mandate"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "charge" ADD CONSTRAINT "charge_merchant_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "charge" ADD CONSTRAINT "charge_ledger_tx_fkey" FOREIGN KEY ("ledger_tx_id") REFERENCES "ledger_transaction"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "charge_attempt" ADD CONSTRAINT "charge_attempt_intent_fkey" FOREIGN KEY ("charge_intent_id") REFERENCES "charge_intent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Guards (api-spec §3.3; mandate-contract-spec §6a).
ALTER TABLE "charge" ADD CONSTRAINT "charge_status_check" CHECK ("status" IN
  ('scheduled', 'processing', 'confirming', 'aml_pending', 'completed', 'failed', 'blocked', 'overdue', 'cancelled'));
ALTER TABLE "charge" ADD CONSTRAINT "charge_split_check" CHECK (
  "amount" > 0 AND "merchant_credit" > 0 AND "commission" >= 0 AND "transaction_fee" >= 0
  AND "amount" = "merchant_credit" + "commission" + "transaction_fee" AND "cycle" >= 0 AND "failures" >= 0);
ALTER TABLE "charge_attempt" ADD CONSTRAINT "charge_attempt_status_check" CHECK ("status" IN
  ('preview_failed', 'preparing', 'signed', 'sent', 'mined', 'failed_onchain', 'reverted', 'dropped', 'abandoned'));
ALTER TABLE "charge_attempt" ADD CONSTRAINT "charge_attempt_amount_check" CHECK ("amount" > 0);
-- A signed transaction is complete: bytes, hash, nonce, gas limit and the intent it pays.
ALTER TABLE "charge_attempt" ADD CONSTRAINT "charge_attempt_signed_check" CHECK (
  "status" IN ('preview_failed', 'preparing', 'abandoned')
  OR ("raw_tx" IS NOT NULL AND "tx_hash" IS NOT NULL AND "nonce" IS NOT NULL AND "gas_limit" IS NOT NULL
      AND "charge_intent_id" IS NOT NULL AND "charge_ref" IS NOT NULL));
-- At most one transaction in flight per network: the keeper signs the next only after the last one
-- is resolved, so nonces never collide.
CREATE UNIQUE INDEX "charge_attempt_one_in_flight" ON "charge_attempt"("network") WHERE "status" IN ('preparing', 'signed', 'sent');
-- At most one open charge per mandate: a second one would be a double charge.
CREATE UNIQUE INDEX "charge_one_open_per_mandate" ON "charge"("mandate_id")
  WHERE "status" IN ('scheduled', 'processing', 'confirming', 'aml_pending', 'failed');

CREATE FUNCTION "charge_terms_frozen"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'charge % cannot be deleted', OLD."id";
  END IF;
  IF (NEW."id", NEW."merchant_id", NEW."mandate_id", NEW."network", NEW."cycle", NEW."due_at", NEW."amount",
      NEW."merchant_credit", NEW."commission", NEW."transaction_fee", NEW."created_at")
     IS DISTINCT FROM
     (OLD."id", OLD."merchant_id", OLD."mandate_id", OLD."network", OLD."cycle", OLD."due_at", OLD."amount",
      OLD."merchant_credit", OLD."commission", OLD."transaction_fee", OLD."created_at") THEN
    RAISE EXCEPTION 'charge % terms are frozen', OLD."id";
  END IF;
  IF OLD."ledger_tx_id" IS NOT NULL AND NEW."ledger_tx_id" IS DISTINCT FROM OLD."ledger_tx_id" THEN
    RAISE EXCEPTION 'charge % is booked for good', OLD."id";
  END IF;
  IF OLD."status" IN ('completed', 'blocked', 'cancelled') AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    RAISE EXCEPTION 'charge % is % for good', OLD."id", OLD."status";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "charge_terms_frozen" BEFORE UPDATE OR DELETE ON "charge"
  FOR EACH ROW EXECUTE FUNCTION "charge_terms_frozen"();

CREATE FUNCTION "charge_attempt_tx_frozen"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'charge attempt % cannot be deleted', OLD."id";
  END IF;
  IF (NEW."id", NEW."charge_id", NEW."network", NEW."amount", NEW."created_at") IS DISTINCT FROM
     (OLD."id", OLD."charge_id", OLD."network", OLD."amount", OLD."created_at") THEN
    RAISE EXCEPTION 'charge attempt % is frozen', OLD."id";
  END IF;
  -- Once set, the signed transaction and what it pays never change.
  IF (OLD."raw_tx" IS NOT NULL AND (NEW."raw_tx", NEW."tx_hash", NEW."nonce", NEW."gas_limit")
        IS DISTINCT FROM (OLD."raw_tx", OLD."tx_hash", OLD."nonce", OLD."gas_limit"))
     OR (OLD."charge_intent_id" IS NOT NULL AND NEW."charge_intent_id" IS DISTINCT FROM OLD."charge_intent_id")
     OR (OLD."charge_ref" IS NOT NULL AND NEW."charge_ref" IS DISTINCT FROM OLD."charge_ref") THEN
    RAISE EXCEPTION 'charge attempt % transaction is frozen', OLD."id";
  END IF;
  -- Outcomes are final; only the in-flight states move forward.
  IF OLD."status" IN ('preview_failed', 'mined', 'failed_onchain', 'reverted', 'dropped', 'abandoned')
     AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    RAISE EXCEPTION 'charge attempt % is % for good', OLD."id", OLD."status";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "charge_attempt_tx_frozen" BEFORE UPDATE OR DELETE ON "charge_attempt"
  FOR EACH ROW EXECUTE FUNCTION "charge_attempt_tx_frozen"();

CREATE TRIGGER "gas_spend_append_only" BEFORE UPDATE OR DELETE ON "gas_spend"
  FOR EACH ROW EXECUTE FUNCTION "plan_price_append_only"();

-- DropForeignKey
ALTER TABLE "charge" DROP CONSTRAINT "charge_ledger_tx_fkey";

-- DropForeignKey
ALTER TABLE "charge" DROP CONSTRAINT "charge_mandate_fkey";

-- DropForeignKey
ALTER TABLE "charge" DROP CONSTRAINT "charge_merchant_fkey";

-- DropForeignKey
ALTER TABLE "charge_attempt" DROP CONSTRAINT "charge_attempt_intent_fkey";

-- CreateTable
CREATE TABLE "keeper_halt_clear" (
    "id" BIGSERIAL NOT NULL,
    "network" TEXT NOT NULL,
    "cleared_up_to" BIGINT NOT NULL,
    "cleared_by" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "keeper_halt_clear_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "keeper_halt_clear_network_cleared_up_to_idx" ON "keeper_halt_clear"("network", "cleared_up_to");
CREATE TRIGGER "keeper_halt_clear_append_only" BEFORE UPDATE OR DELETE ON "keeper_halt_clear"
  FOR EACH ROW EXECUTE FUNCTION "plan_price_append_only"();
