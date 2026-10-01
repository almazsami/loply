-- Security review 2026-09-29, finding 8: the trigger returned NEW, which is NULL on DELETE and
-- silently cancelled deleting any row; and TRUNCATE bypassed it.
CREATE OR REPLACE FUNCTION "chain_event_final_is_immutable"() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'final' THEN
    RAISE EXCEPTION 'chain_event % is final and cannot change', OLD."id";
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION "chain_event_no_truncate"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'chain_event cannot be truncated';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "chain_event_no_truncate" BEFORE TRUNCATE ON "chain_event"
  FOR EACH STATEMENT EXECUTE FUNCTION "chain_event_no_truncate"();
