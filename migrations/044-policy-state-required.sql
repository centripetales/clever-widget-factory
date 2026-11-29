-- Every policy has a state (043). Run once the existing policies have been
-- given theirs; it stops if any policy is still without one.

BEGIN;

ALTER TABLE policy ALTER COLUMN state_id SET NOT NULL;

COMMIT;
