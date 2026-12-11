-- Payments against a credit sale: each payment is its own financial record
-- (money in, on the method received) that points to the sale it pays for.
-- What is still owed is worked out from the payments, never stored.
-- Run before deploying cwf-financial-records and the MCP server.
BEGIN;

ALTER TABLE financial_records
  ADD COLUMN payment_for UUID REFERENCES financial_records(id) ON DELETE RESTRICT;

CREATE INDEX idx_financial_records_payment_for
  ON financial_records(payment_for) WHERE payment_for IS NOT NULL;

COMMIT;
