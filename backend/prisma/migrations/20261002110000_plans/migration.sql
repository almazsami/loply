-- CreateTable
CREATE TABLE "idempotency_record" (
    "merchant_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "status" INTEGER NOT NULL,
    "response" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "idempotency_record_pkey" PRIMARY KEY ("merchant_id","key")
);

-- CreateTable
CREATE TABLE "plan" (
    "id" TEXT NOT NULL,
    "merchant_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "price_cents" BIGINT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "period" TEXT NOT NULL,
    "period_seconds" INTEGER NOT NULL,
    "max_charges" INTEGER,
    "fee_bearer" TEXT NOT NULL,
    "metadata" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archived_at" TIMESTAMP(3),

    CONSTRAINT "plan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plan_price" (
    "plan_id" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "token_address" TEXT NOT NULL,
    "decimals" INTEGER NOT NULL,
    "price" DECIMAL(78,0) NOT NULL,
    "commission" DECIMAL(78,0) NOT NULL,
    "transaction_fee" DECIMAL(78,0) NOT NULL,
    "amount" DECIMAL(78,0) NOT NULL,
    "merchant_credit" DECIMAL(78,0) NOT NULL,
    "cap" DECIMAL(78,0) NOT NULL,

    CONSTRAINT "plan_price_pkey" PRIMARY KEY ("plan_id","network","token")
);

-- CreateIndex
CREATE INDEX "plan_merchant_id_created_at_idx" ON "plan"("merchant_id", "created_at");

-- AddForeignKey
ALTER TABLE "plan" ADD CONSTRAINT "plan_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "plan_price" ADD CONSTRAINT "plan_price_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plan"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- Guards (api-spec §3.1): a plan's price, period and tariff never change once created, so a
-- customer is never charged more than the terms they signed for. Only name, metadata, archive.
ALTER TABLE "plan" ADD CONSTRAINT "plan_terms_check" CHECK (
  "price_cents" > 0 AND "currency" = 'USD'
  AND "period" IN ('daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'custom')
  AND "period_seconds" >= 86400
  AND ("max_charges" IS NULL OR "max_charges" BETWEEN 1 AND 65535)
  AND "fee_bearer" IN ('customer', 'merchant'));

ALTER TABLE "plan_price" ADD CONSTRAINT "plan_price_split_check" CHECK (
  "price" > 0 AND "commission" >= 0 AND "transaction_fee" >= 0 AND "merchant_credit" > 0
  AND "amount" = "merchant_credit" + "commission" + "transaction_fee"
  AND "amount" <= "cap" AND "cap" >= "price");

CREATE FUNCTION "plan_terms_frozen"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'plan % cannot be deleted: archive it', OLD."id";
  END IF;
  IF (NEW."id", NEW."merchant_id", NEW."price_cents", NEW."currency", NEW."period", NEW."period_seconds",
      NEW."max_charges", NEW."fee_bearer", NEW."created_at")
     IS DISTINCT FROM
     (OLD."id", OLD."merchant_id", OLD."price_cents", OLD."currency", OLD."period", OLD."period_seconds",
      OLD."max_charges", OLD."fee_bearer", OLD."created_at") THEN
    RAISE EXCEPTION 'plan % terms are frozen: create a new plan', OLD."id";
  END IF;
  IF OLD."archived_at" IS NOT NULL AND NEW."archived_at" IS DISTINCT FROM OLD."archived_at" THEN
    RAISE EXCEPTION 'plan % is archived for good', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "plan_terms_frozen" BEFORE UPDATE OR DELETE ON "plan"
  FOR EACH ROW EXECUTE FUNCTION "plan_terms_frozen"();

CREATE FUNCTION "plan_price_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "plan_price_append_only" BEFORE UPDATE OR DELETE ON "plan_price"
  FOR EACH ROW EXECUTE FUNCTION "plan_price_append_only"();
CREATE TRIGGER "plan_no_truncate" BEFORE TRUNCATE ON "plan"
  FOR EACH STATEMENT EXECUTE FUNCTION "plan_price_append_only"();
CREATE TRIGGER "plan_price_no_truncate" BEFORE TRUNCATE ON "plan_price"
  FOR EACH STATEMENT EXECUTE FUNCTION "plan_price_append_only"();

-- A stored answer is never rewritten: a replay must return what the first request got.
ALTER TABLE "idempotency_record" ADD CONSTRAINT "idempotency_record_key_check" CHECK (length("key") BETWEEN 1 AND 255);
CREATE TRIGGER "idempotency_record_append_only" BEFORE UPDATE ON "idempotency_record"
  FOR EACH ROW EXECUTE FUNCTION "plan_price_append_only"();
