-- Cancel by link (ADR 0005, decision 2): a signed one-time message, or the address suffix with a
-- limit of attempts.
CREATE TABLE "cancel_challenge" (
    "id" TEXT NOT NULL,
    "mandate_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cancel_challenge_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "cancel_challenge_mandate_id_idx" ON "cancel_challenge"("mandate_id");
ALTER TABLE "cancel_challenge" ADD CONSTRAINT "cancel_challenge_mandate_id_fkey" FOREIGN KEY ("mandate_id") REFERENCES "mandate"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "cancel_challenge" ADD CONSTRAINT "cancel_challenge_id_check" CHECK ("id" ~ '^0x[0-9a-f]{64}$');

CREATE TABLE "cancel_attempt" (
    "id" BIGSERIAL NOT NULL,
    "mandate_id" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cancel_attempt_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "cancel_attempt_mandate_id_method_idx" ON "cancel_attempt"("mandate_id", "method");
ALTER TABLE "cancel_attempt" ADD CONSTRAINT "cancel_attempt_mandate_id_fkey" FOREIGN KEY ("mandate_id") REFERENCES "mandate"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "cancel_attempt" ADD CONSTRAINT "cancel_attempt_method_check" CHECK ("method" IN ('signature', 'address_suffix'));

-- A challenge is used once; attempts are history and never change.
CREATE FUNCTION "cancel_challenge_once"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'cancel_challenge % cannot be deleted', OLD."id";
  END IF;
  IF OLD."used_at" IS NOT NULL OR (NEW."id", NEW."mandate_id", NEW."expires_at", NEW."created_at")
     IS DISTINCT FROM (OLD."id", OLD."mandate_id", OLD."expires_at", OLD."created_at") THEN
    RAISE EXCEPTION 'cancel_challenge % is used or frozen', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "cancel_challenge_once" BEFORE UPDATE OR DELETE ON "cancel_challenge"
  FOR EACH ROW EXECUTE FUNCTION "cancel_challenge_once"();

CREATE FUNCTION "cancel_attempt_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'cancel_attempt is append only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "cancel_attempt_append_only" BEFORE UPDATE OR DELETE ON "cancel_attempt"
  FOR EACH ROW EXECUTE FUNCTION "cancel_attempt_append_only"();
