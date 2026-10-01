
-- CreateTable
CREATE TABLE "ledger_account" (
    "id" BIGSERIAL NOT NULL,
    "code" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "normal_side" TEXT NOT NULL,
    "merchant_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_transaction" (
    "id" BIGSERIAL NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "chain_event_id" BIGINT,
    "details" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_transaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entry" (
    "id" BIGSERIAL NOT NULL,
    "transaction_id" BIGINT NOT NULL,
    "account_id" BIGINT NOT NULL,
    "side" TEXT NOT NULL,
    "amount" DECIMAL(78,0) NOT NULL,

    CONSTRAINT "ledger_entry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ledger_account_code_key" ON "ledger_account"("code");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_transaction_idempotency_key_key" ON "ledger_transaction"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_transaction_chain_event_id_key" ON "ledger_transaction"("chain_event_id");

-- CreateIndex
CREATE INDEX "ledger_entry_account_id_idx" ON "ledger_entry"("account_id");

-- CreateIndex
CREATE INDEX "ledger_entry_transaction_id_idx" ON "ledger_entry"("transaction_id");

-- AddForeignKey
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "ledger_transaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "ledger_account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------
-- Guards (docs/specs/ledger-and-aml-spec.md §5). The code is not trusted to keep money right on
-- its own: every rule below is enforced by the database.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE "ledger_account" ADD CONSTRAINT "ledger_account_normal_side_check" CHECK ("normal_side" IN ('D', 'C'));
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_side_check" CHECK ("side" IN ('D', 'C'));
-- numeric(78,0) already has no fraction; a zero or negative entry is meaningless.
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "ledger_transaction" ADD CONSTRAINT "ledger_transaction_chain_event_id_fkey"
  FOREIGN KEY ("chain_event_id") REFERENCES "chain_event"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- Entries may be added only by the database transaction that created the ledger transaction:
-- a later, separately balanced pair cannot be slipped into an old record.
ALTER TABLE "ledger_transaction" ADD COLUMN "created_txid" BIGINT NOT NULL DEFAULT txid_current();

-- History is never rewritten: a mistake is fixed by a compensating transaction.
CREATE FUNCTION "ledger_is_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ledger_account_append_only" BEFORE UPDATE OR DELETE ON "ledger_account"
  FOR EACH ROW EXECUTE FUNCTION "ledger_is_append_only"();
CREATE TRIGGER "ledger_transaction_append_only" BEFORE UPDATE OR DELETE ON "ledger_transaction"
  FOR EACH ROW EXECUTE FUNCTION "ledger_is_append_only"();
CREATE TRIGGER "ledger_entry_append_only" BEFORE UPDATE OR DELETE ON "ledger_entry"
  FOR EACH ROW EXECUTE FUNCTION "ledger_is_append_only"();
CREATE TRIGGER "ledger_account_no_truncate" BEFORE TRUNCATE ON "ledger_account"
  FOR EACH STATEMENT EXECUTE FUNCTION "ledger_is_append_only"();
CREATE TRIGGER "ledger_transaction_no_truncate" BEFORE TRUNCATE ON "ledger_transaction"
  FOR EACH STATEMENT EXECUTE FUNCTION "ledger_is_append_only"();
CREATE TRIGGER "ledger_entry_no_truncate" BEFORE TRUNCATE ON "ledger_entry"
  FOR EACH STATEMENT EXECUTE FUNCTION "ledger_is_append_only"();

-- Money moves only on facts that can no longer change.
CREATE FUNCTION "ledger_transaction_source_is_final"() RETURNS trigger AS $$
DECLARE
  event_status TEXT;
BEGIN
  IF NEW."chain_event_id" IS NOT NULL THEN
    SELECT "status" INTO event_status FROM "chain_event" WHERE "id" = NEW."chain_event_id";
    IF event_status IS DISTINCT FROM 'final' THEN
      RAISE EXCEPTION 'ledger transaction may only follow a final chain_event (% is %)', NEW."chain_event_id", event_status;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ledger_transaction_source_is_final" BEFORE INSERT ON "ledger_transaction"
  FOR EACH ROW EXECUTE FUNCTION "ledger_transaction_source_is_final"();

-- An entry joins a transaction of its own asset, opened in the same database transaction.
CREATE FUNCTION "ledger_entry_fits_transaction"() RETURNS trigger AS $$
DECLARE
  tx_asset TEXT;
  tx_created BIGINT;
  account_asset TEXT;
BEGIN
  SELECT "asset", "created_txid" INTO tx_asset, tx_created FROM "ledger_transaction" WHERE "id" = NEW."transaction_id";
  SELECT "asset" INTO account_asset FROM "ledger_account" WHERE "id" = NEW."account_id";
  IF tx_created IS DISTINCT FROM txid_current() THEN
    RAISE EXCEPTION 'ledger transaction % is closed: entries are added only when it is created', NEW."transaction_id";
  END IF;
  IF account_asset IS DISTINCT FROM tx_asset THEN
    RAISE EXCEPTION 'account asset % does not match transaction asset %', account_asset, tx_asset;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ledger_entry_fits_transaction" BEFORE INSERT ON "ledger_entry"
  FOR EACH ROW EXECUTE FUNCTION "ledger_entry_fits_transaction"();

-- Checked at commit, when every entry of the transaction is in: debits equal credits, at least
-- one of each. Once per ledger transaction is enough: entries cannot join it later (see above).
CREATE FUNCTION "ledger_transaction_is_balanced"() RETURNS trigger AS $$
DECLARE
  debit NUMERIC;
  credit NUMERIC;
BEGIN
  SELECT COALESCE(SUM("amount") FILTER (WHERE "side" = 'D'), 0), COALESCE(SUM("amount") FILTER (WHERE "side" = 'C'), 0)
    INTO debit, credit FROM "ledger_entry" WHERE "transaction_id" = NEW."id";
  IF debit = 0 OR debit <> credit THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced: debit %, credit %', NEW."id", debit, credit;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER "ledger_transaction_is_balanced" AFTER INSERT ON "ledger_transaction"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "ledger_transaction_is_balanced"();

-- Checked at commit: no account ends up below zero on its normal side. The account row is locked
-- first, so two transactions spending the same balance are checked one after the other, and the
-- second one sees what the first committed.
CREATE FUNCTION "ledger_account_not_negative"() RETURNS trigger AS $$
DECLARE
  normal TEXT;
  balance NUMERIC;
BEGIN
  SELECT "normal_side" INTO normal FROM "ledger_account" WHERE "id" = NEW."account_id" FOR UPDATE;
  SELECT COALESCE(SUM(CASE WHEN "side" = normal THEN "amount" ELSE -"amount" END), 0)
    INTO balance FROM "ledger_entry" WHERE "account_id" = NEW."account_id";
  IF balance < 0 THEN
    RAISE EXCEPTION 'ledger account % would go negative (%)', NEW."account_id", balance;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER "ledger_account_not_negative" AFTER INSERT ON "ledger_entry"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "ledger_account_not_negative"();
