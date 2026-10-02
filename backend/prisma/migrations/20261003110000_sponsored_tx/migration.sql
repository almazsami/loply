-- Checkout gas we pay for payers (ADR 0005): sponsored mandates (Polygon) and gas grants (BNB).
CREATE TABLE "sponsored_tx" (
    "id" BIGSERIAL NOT NULL,
    "mandate_id" TEXT NOT NULL,
    "merchant_id" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "payer" TEXT NOT NULL,
    "request" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "value_wei" DECIMAL(78,0),
    "from_address" TEXT,
    "nonce" INTEGER,
    "gas_limit" DECIMAL(78,0),
    "raw_tx" TEXT,
    "tx_hash" TEXT,
    "sent_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sponsored_tx_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "sponsored_tx_tx_hash_key" ON "sponsored_tx"("tx_hash");
CREATE INDEX "sponsored_tx_network_status_idx" ON "sponsored_tx"("network", "status");
CREATE INDEX "sponsored_tx_network_kind_created_at_idx" ON "sponsored_tx"("network", "kind", "created_at");
CREATE UNIQUE INDEX "sponsored_tx_mandate_id_kind_attempt_key" ON "sponsored_tx"("mandate_id", "kind", "attempt");

ALTER TABLE "sponsored_tx" ADD CONSTRAINT "sponsored_tx_mandate_id_fkey" FOREIGN KEY ("mandate_id") REFERENCES "mandate"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "sponsored_tx" ADD CONSTRAINT "sponsored_tx_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Guards: the limits of ADR 0005 hold even if the code forgets them.
ALTER TABLE "sponsored_tx" ADD CONSTRAINT "sponsored_tx_kind_check" CHECK (
  ("kind" = 'sponsor_mandate' AND "attempt" BETWEEN 1 AND 3)
  OR ("kind" = 'gas_grant' AND "attempt" = 1 AND "value_wei" > 0));
ALTER TABLE "sponsored_tx" ADD CONSTRAINT "sponsored_tx_status_check" CHECK (
  "status" IN ('requested', 'signed', 'sent', 'mined', 'reverted', 'rejected'));
ALTER TABLE "sponsored_tx" ADD CONSTRAINT "sponsored_tx_signed_check" CHECK (
  "status" IN ('requested', 'rejected') OR ("raw_tx" IS NOT NULL AND "tx_hash" IS NOT NULL AND "nonce" IS NOT NULL AND "from_address" IS NOT NULL));
-- One request in flight per link: a second one waits for the first to end.
CREATE UNIQUE INDEX "sponsored_tx_one_in_flight" ON "sponsored_tx"("mandate_id")
  WHERE "status" IN ('requested', 'signed', 'sent');

-- What was signed is never rewritten: a re-broadcast must send the very same bytes.
CREATE FUNCTION "sponsored_tx_frozen"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'sponsored_tx % cannot be deleted', OLD."id";
  END IF;
  IF (NEW."id", NEW."mandate_id", NEW."merchant_id", NEW."network", NEW."kind", NEW."attempt", NEW."payer",
      NEW."request", NEW."value_wei", NEW."created_at")
     IS DISTINCT FROM
     (OLD."id", OLD."mandate_id", OLD."merchant_id", OLD."network", OLD."kind", OLD."attempt", OLD."payer",
      OLD."request", OLD."value_wei", OLD."created_at") THEN
    RAISE EXCEPTION 'sponsored_tx % request is frozen', OLD."id";
  END IF;
  IF OLD."raw_tx" IS NOT NULL AND (NEW."raw_tx", NEW."tx_hash", NEW."nonce", NEW."from_address", NEW."gas_limit")
     IS DISTINCT FROM (OLD."raw_tx", OLD."tx_hash", OLD."nonce", OLD."from_address", OLD."gas_limit") THEN
    RAISE EXCEPTION 'sponsored_tx % is signed for good', OLD."id";
  END IF;
  IF OLD."status" IN ('mined', 'reverted', 'rejected') AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    RAISE EXCEPTION 'sponsored_tx % is % for good', OLD."id", OLD."status";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "sponsored_tx_frozen" BEFORE UPDATE OR DELETE ON "sponsored_tx"
  FOR EACH ROW EXECUTE FUNCTION "sponsored_tx_frozen"();
