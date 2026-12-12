-- A part that has history is removed, not erased: removed_at is when, NULL = in use.
-- Run before deploying cwf-core, the MCP server and the other search lambdas.
BEGIN;

ALTER TABLE parts ADD COLUMN removed_at timestamptz NULL;

COMMIT;
