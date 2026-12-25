-- Owner-scoped receipts survive retries even after history is pruned.
CREATE TABLE page_actions (
  owner_id uuid NOT NULL REFERENCES users,
  request_id uuid NOT NULL,
  fingerprint text NOT NULL,
  page_id uuid NOT NULL REFERENCES pages,
  PRIMARY KEY(owner_id,request_id)
);
