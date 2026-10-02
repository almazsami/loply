
-- CreateTable
CREATE TABLE "merchant" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "merchant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "charge_intent" (
    "id" BIGSERIAL NOT NULL,
    "network" TEXT NOT NULL,
    "charge_ref" TEXT NOT NULL,
    "mandate_id" DECIMAL(78,0) NOT NULL,
    "merchant_id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "amount" DECIMAL(78,0) NOT NULL,
    "merchant_credit" DECIMAL(78,0) NOT NULL,
    "commission" DECIMAL(78,0) NOT NULL,
    "transaction_fee" DECIMAL(78,0) NOT NULL,
    "fee_bearer" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "charge_intent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_incident" (
    "id" BIGSERIAL NOT NULL,
    "network" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "chain_event_id" BIGINT,
    "details" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_incident_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "charge_intent_network_charge_ref_key" ON "charge_intent"("network", "charge_ref");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_incident_chain_event_id_key" ON "ledger_incident"("chain_event_id");

-- AddForeignKey
ALTER TABLE "ledger_account" ADD CONSTRAINT "ledger_account_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "charge_intent" ADD CONSTRAINT "charge_intent_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- AlterTable
ALTER TABLE "ledger_transaction" ADD COLUMN     "charge_intent_id" BIGINT;

-- CreateIndex
CREATE UNIQUE INDEX "ledger_transaction_charge_intent_id_key" ON "ledger_transaction"("charge_intent_id");

-- AddForeignKey
ALTER TABLE "ledger_transaction" ADD CONSTRAINT "ledger_transaction_charge_intent_id_fkey" FOREIGN KEY ("charge_intent_id") REFERENCES "charge_intent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Guards (ledger-and-aml-spec §3.1): the split is whole and adds up; an intent is never rewritten.
ALTER TABLE "charge_intent" ADD CONSTRAINT "charge_intent_split_adds_up"
  CHECK ("amount" > 0 AND "merchant_credit" >= 0 AND "commission" >= 0 AND "transaction_fee" >= 0
         AND "amount" = "merchant_credit" + "commission" + "transaction_fee");
ALTER TABLE "charge_intent" ADD CONSTRAINT "charge_intent_fee_bearer_check" CHECK ("fee_bearer" IN ('customer', 'merchant'));
ALTER TABLE "charge_intent" ADD CONSTRAINT "charge_intent_lowercase" CHECK ("charge_ref" = lower("charge_ref") AND "token" = lower("token"));
CREATE TRIGGER "charge_intent_append_only" BEFORE UPDATE OR DELETE ON "charge_intent"
  FOR EACH ROW EXECUTE FUNCTION "ledger_is_append_only"();
CREATE TRIGGER "charge_intent_no_truncate" BEFORE TRUNCATE ON "charge_intent"
  FOR EACH STATEMENT EXECUTE FUNCTION "ledger_is_append_only"();
