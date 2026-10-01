-- A final event is history: the ledger has acted on it. A deep reorg is handled by a halt and a
-- person, never by rewriting the row.
CREATE FUNCTION "chain_event_final_is_immutable"() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'final' THEN
    RAISE EXCEPTION 'chain_event % is final and cannot change', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "chain_event_final_is_immutable" BEFORE UPDATE OR DELETE ON "chain_event"
  FOR EACH ROW EXECUTE FUNCTION "chain_event_final_is_immutable"();
