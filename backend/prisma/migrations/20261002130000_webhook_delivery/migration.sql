-- CreateTable
CREATE TABLE "webhook_delivery" (
    "event_id" TEXT NOT NULL,
    "merchant_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3) NOT NULL,
    "last_status_code" INTEGER,
    "last_error" TEXT,
    "delivered_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "webhook_delivery_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "webhook_attempt" (
    "id" BIGSERIAL NOT NULL,
    "event_id" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "status_code" INTEGER,
    "error" TEXT,

    CONSTRAINT "webhook_attempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "webhook_delivery_status_next_attempt_at_idx" ON "webhook_delivery"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "webhook_delivery_merchant_id_idx" ON "webhook_delivery"("merchant_id");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_attempt_event_id_attempt_key" ON "webhook_attempt"("event_id", "attempt");


ALTER TABLE "webhook_delivery" ADD CONSTRAINT "webhook_delivery_event_fkey" FOREIGN KEY ("event_id") REFERENCES "webhook_event"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "webhook_attempt" ADD CONSTRAINT "webhook_attempt_event_fkey" FOREIGN KEY ("event_id") REFERENCES "webhook_event"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "webhook_delivery" ADD CONSTRAINT "webhook_delivery_status_check" CHECK (
  "status" IN ('pending', 'delivering', 'delivered', 'failed', 'no_endpoint') AND "attempts" >= 0);
CREATE TRIGGER "webhook_attempt_append_only" BEFORE UPDATE OR DELETE ON "webhook_attempt"
  FOR EACH ROW EXECUTE FUNCTION "plan_price_append_only"();
