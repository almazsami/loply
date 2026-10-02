-- ADR 0009: a merchant may leave the network open; the payer picks it on the checkout page. Until the
-- on-chain mandate is bound, network, token and the expected price and cap stay empty.
ALTER TABLE "mandate" ALTER COLUMN "network" DROP NOT NULL,
ALTER COLUMN "token" DROP NOT NULL,
ALTER COLUMN "expected_price" DROP NOT NULL,
ALTER COLUMN "expected_cap" DROP NOT NULL;

-- The four are set together or not at all, and a bound mandate always has them.
ALTER TABLE "mandate" DROP CONSTRAINT "mandate_terms_check";
ALTER TABLE "mandate" ADD CONSTRAINT "mandate_terms_check" CHECK (
  (("network" IS NULL AND "token" IS NULL AND "expected_price" IS NULL AND "expected_cap" IS NULL)
   OR ("network" IS NOT NULL AND "token" IS NOT NULL AND "expected_price" > 0 AND "expected_cap" >= "expected_price"))
  AND "expected_period" >= 86400 AND "expected_max_cycles" BETWEEN 0 AND 65535 AND "charges_done" >= 0);
ALTER TABLE "mandate" ADD CONSTRAINT "mandate_bound_network_check" CHECK (
  "chain_mandate_id" IS NULL OR "network" IS NOT NULL);

-- A redeployed contract counts mandate ids from 1 again: the contract is part of the on-chain key.
-- Every mandate bound so far is on the first testnet deployment (no mainnet contract exists).
ALTER TABLE "mandate" ADD COLUMN "contract_address" TEXT;
UPDATE "mandate" SET "contract_address" = '0x671c297d970e37d12214bf7723b7892c544732d0'
  WHERE "chain_mandate_id" IS NOT NULL AND "network" IN ('bsc-testnet', 'polygon-amoy');
ALTER TABLE "mandate" ADD CONSTRAINT "mandate_contract_check" CHECK (
  ("chain_mandate_id" IS NULL) = ("contract_address" IS NULL)
  AND ("contract_address" IS NULL OR "contract_address" = lower("contract_address")));
DROP INDEX "mandate_network_chain_mandate_id_key";
CREATE UNIQUE INDEX "mandate_network_contract_address_chain_mandate_id_key"
  ON "mandate"("network", "contract_address", "chain_mandate_id");

-- Terms stay frozen. The only exception: an open-network mandate gets its network, token, price and
-- cap once, in the same update that binds it to an on-chain mandate.
CREATE OR REPLACE FUNCTION "mandate_binding_frozen"() RETURNS trigger AS $$
DECLARE
  filling boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'mandate % cannot be deleted', OLD."id";
  END IF;
  filling := OLD."network" IS NULL AND OLD."status" = 'pending' AND OLD."chain_mandate_id" IS NULL
    AND NEW."chain_mandate_id" IS NOT NULL;
  IF (NEW."id", NEW."merchant_id", NEW."plan_id", NEW."checkout_ref", NEW."checkout_token",
      NEW."expected_period", NEW."expected_max_cycles", NEW."created_at")
     IS DISTINCT FROM
     (OLD."id", OLD."merchant_id", OLD."plan_id", OLD."checkout_ref", OLD."checkout_token",
      OLD."expected_period", OLD."expected_max_cycles", OLD."created_at")
     OR (NOT filling AND (NEW."network", NEW."token", NEW."expected_price", NEW."expected_cap")
         IS DISTINCT FROM (OLD."network", OLD."token", OLD."expected_price", OLD."expected_cap")) THEN
    RAISE EXCEPTION 'mandate % terms are frozen', OLD."id";
  END IF;
  IF OLD."chain_mandate_id" IS NOT NULL AND
     (NEW."chain_mandate_id", NEW."contract_address", NEW."payer_address", NEW."activated_at", NEW."first_charge_at")
     IS DISTINCT FROM
     (OLD."chain_mandate_id", OLD."contract_address", OLD."payer_address", OLD."activated_at", OLD."first_charge_at") THEN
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
