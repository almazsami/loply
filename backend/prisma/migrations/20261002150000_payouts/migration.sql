-- CreateTable
CREATE TABLE "payout" (
    "id" TEXT NOT NULL,
    "merchant_id" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "token_address" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "amount" DECIMAL(78,0) NOT NULL,
    "address" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "from_address" TEXT,
    "nonce" INTEGER,
    "raw_tx" TEXT,
    "tx_hash" TEXT,
    "ledger_tx_id" BIGINT,
    "sent_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payout_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payout_tx_hash_key" ON "payout"("tx_hash");

-- CreateIndex
CREATE UNIQUE INDEX "payout_ledger_tx_id_key" ON "payout"("ledger_tx_id");

-- CreateIndex
CREATE INDEX "payout_network_status_idx" ON "payout"("network", "status");

-- CreateIndex
CREATE UNIQUE INDEX "payout_merchant_id_idempotency_key_key" ON "payout"("merchant_id", "idempotency_key");


ALTER TABLE "payout" ADD CONSTRAINT "payout_merchant_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "payout" ADD CONSTRAINT "payout_ledger_tx_fkey" FOREIGN KEY ("ledger_tx_id") REFERENCES "ledger_transaction"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "payout" ADD CONSTRAINT "payout_check" CHECK (
  "amount" > 0 AND "status" IN ('reserving', 'requested', 'rejected', 'signed', 'sent', 'completed', 'failed')
  AND ("status" IN ('reserving', 'requested', 'rejected') OR ("raw_tx" IS NOT NULL AND "tx_hash" IS NOT NULL AND "nonce" IS NOT NULL AND "from_address" IS NOT NULL)));
-- One payout transaction in flight per network and payout address: nonces never collide.
CREATE UNIQUE INDEX "payout_one_in_flight" ON "payout"("network", "from_address") WHERE "status" IN ('signed', 'sent');

CREATE FUNCTION "payout_frozen"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payout % cannot be deleted', OLD."id";
  END IF;
  IF (NEW."id", NEW."merchant_id", NEW."idempotency_key", NEW."network", NEW."token", NEW."token_address", NEW."asset",
      NEW."amount", NEW."address", NEW."created_at")
     IS DISTINCT FROM
     (OLD."id", OLD."merchant_id", OLD."idempotency_key", OLD."network", OLD."token", OLD."token_address", OLD."asset",
      OLD."amount", OLD."address", OLD."created_at") THEN
    RAISE EXCEPTION 'payout % terms are frozen', OLD."id";
  END IF;
  IF OLD."raw_tx" IS NOT NULL AND (NEW."raw_tx", NEW."tx_hash", NEW."nonce", NEW."from_address")
     IS DISTINCT FROM (OLD."raw_tx", OLD."tx_hash", OLD."nonce", OLD."from_address") THEN
    RAISE EXCEPTION 'payout % transaction is frozen', OLD."id";
  END IF;
  IF OLD."ledger_tx_id" IS NOT NULL AND NEW."ledger_tx_id" IS DISTINCT FROM OLD."ledger_tx_id" THEN
    RAISE EXCEPTION 'payout % is booked for good', OLD."id";
  END IF;
  IF OLD."status" IN ('rejected', 'completed', 'failed') AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    RAISE EXCEPTION 'payout % is % for good', OLD."id", OLD."status";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "payout_frozen" BEFORE UPDATE OR DELETE ON "payout"
  FOR EACH ROW EXECUTE FUNCTION "payout_frozen"();
