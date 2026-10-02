
-- AlterTable
ALTER TABLE "ledger_transaction" ADD COLUMN     "treasury_sweep_id" BIGINT;

-- CreateTable
CREATE TABLE "treasury_sweep" (
    "id" BIGSERIAL NOT NULL,
    "network" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "from_address" TEXT NOT NULL,
    "to_address" TEXT NOT NULL,
    "amount" DECIMAL(78,0) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "treasury_sweep_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "treasury_sweep_network_asset_idx" ON "treasury_sweep"("network", "asset");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_transaction_treasury_sweep_id_key" ON "ledger_transaction"("treasury_sweep_id");

-- AddForeignKey
ALTER TABLE "ledger_transaction" ADD CONSTRAINT "ledger_transaction_treasury_sweep_id_fkey" FOREIGN KEY ("treasury_sweep_id") REFERENCES "treasury_sweep"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- Guards: a sweep is a whole positive amount, addresses are lowercase, and a plan is never rewritten.
ALTER TABLE "treasury_sweep" ADD CONSTRAINT "treasury_sweep_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "treasury_sweep" ADD CONSTRAINT "treasury_sweep_lowercase"
  CHECK ("token" = lower("token") AND "from_address" = lower("from_address") AND "to_address" = lower("to_address"));
CREATE TRIGGER "treasury_sweep_append_only" BEFORE UPDATE OR DELETE ON "treasury_sweep"
  FOR EACH ROW EXECUTE FUNCTION "ledger_is_append_only"();
CREATE TRIGGER "treasury_sweep_no_truncate" BEFORE TRUNCATE ON "treasury_sweep"
  FOR EACH STATEMENT EXECUTE FUNCTION "ledger_is_append_only"();

-- CreateTable
CREATE TABLE "treasury_sweep_cancel" (
    "sweep_id" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "treasury_sweep_cancel_pkey" PRIMARY KEY ("sweep_id")
);

-- AddForeignKey
ALTER TABLE "treasury_sweep_cancel" ADD CONSTRAINT "treasury_sweep_cancel_sweep_id_fkey" FOREIGN KEY ("sweep_id") REFERENCES "treasury_sweep"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE TRIGGER "treasury_sweep_cancel_append_only" BEFORE UPDATE OR DELETE ON "treasury_sweep_cancel"
  FOR EACH ROW EXECUTE FUNCTION "ledger_is_append_only"();
CREATE TRIGGER "treasury_sweep_cancel_no_truncate" BEFORE TRUNCATE ON "treasury_sweep_cancel"
  FOR EACH STATEMENT EXECUTE FUNCTION "ledger_is_append_only"();
