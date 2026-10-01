-- CreateTable
CREATE TABLE "chain_cursor" (
    "network" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "block_number" BIGINT NOT NULL,
    "block_hash" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chain_cursor_pkey" PRIMARY KEY ("network","kind")
);

-- CreateTable
CREATE TABLE "chain_halt" (
    "network" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "details" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chain_halt_pkey" PRIMARY KEY ("network")
);

-- CreateTable
CREATE TABLE "chain_incident" (
    "id" BIGSERIAL NOT NULL,
    "network" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "details" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chain_incident_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chain_event" (
    "id" BIGSERIAL NOT NULL,
    "network" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "block_hash" TEXT NOT NULL,
    "block_number" BIGINT NOT NULL,
    "tx_hash" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attribution" TEXT,
    "mandate_id" DECIMAL(78,0),
    "token" TEXT,
    "amount" DECIMAL(78,0),
    "payload" JSONB NOT NULL,
    "seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finalized_at" TIMESTAMP(3),
    "reverted_at" TIMESTAMP(3),

    CONSTRAINT "chain_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "chain_incident_network_created_at_idx" ON "chain_incident"("network", "created_at");

-- CreateIndex
CREATE INDEX "chain_event_network_status_block_number_idx" ON "chain_event"("network", "status", "block_number");

-- CreateIndex
CREATE UNIQUE INDEX "chain_event_network_event_id_block_hash_key" ON "chain_event"("network", "event_id", "block_hash");

-- Guards the database itself enforces, whatever the code does (hand-written).
-- At most one copy of an event is final: the ledger posts per final row, so a second one would pay twice.
CREATE UNIQUE INDEX "chain_event_one_final_per_event" ON "chain_event"("network", "event_id") WHERE "status" = 'final';
ALTER TABLE "chain_event" ADD CONSTRAINT "chain_event_status_check" CHECK ("status" IN ('seen', 'final', 'reverted_by_reorg'));
ALTER TABLE "chain_event" ADD CONSTRAINT "chain_event_amount_check" CHECK ("amount" IS NULL OR ("amount" >= 0 AND "amount" = trunc("amount")));
ALTER TABLE "chain_cursor" ADD CONSTRAINT "chain_cursor_kind_check" CHECK ("kind" IN ('seen', 'final'));
