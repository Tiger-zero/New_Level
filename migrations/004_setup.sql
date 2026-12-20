-- Only a new workspace gets a pending row. Completing setup consumes it
-- permanently, even if all accounts are later removed.
CREATE TABLE pending_setup (
  singleton boolean PRIMARY KEY CHECK (singleton),
  token_hash bytea
);
INSERT INTO pending_setup (singleton)
SELECT true WHERE NOT EXISTS (SELECT 1 FROM users);
