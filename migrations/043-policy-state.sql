-- A policy says what to do in a state. The state is a row in states, so it can
-- be searched like any other; a state a policy points to is not an observation.
-- Several policies can share one. The column is required by migration 044, once
-- the existing policies have been given their states through the app.

BEGIN;

ALTER TABLE policy ADD COLUMN state_id uuid REFERENCES states(id) ON DELETE RESTRICT;
CREATE INDEX policy_state_idx ON policy (state_id);

COMMIT;
