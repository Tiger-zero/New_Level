CREATE TABLE backup_settings (
  singleton boolean PRIMARY KEY CHECK (singleton),
  instance_id uuid NOT NULL DEFAULT gen_random_uuid(),
  admin_id uuid REFERENCES users ON DELETE SET NULL,
  awaiting_admin boolean NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  scheduled_time text NOT NULL DEFAULT '03:00' CHECK (scheduled_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  time_zone text NOT NULL DEFAULT 'Asia/Shanghai',
  keep_days integer NOT NULL DEFAULT 7 CHECK (keep_days BETWEEN 1 AND 365),
  attempted_on date
);

-- The old users table has no creation order. Never guess between legacy accounts.
INSERT INTO backup_settings(singleton,admin_id,awaiting_admin)
  SELECT true, CASE WHEN count(*)=1 THEN min(id::text)::uuid END, count(*)=0 FROM users;

-- New workspaces initialize exactly one account through the CLI or setup form.
-- A multi-row first insert and deletion of an administrator both fail closed.
CREATE FUNCTION assign_first_admin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE backup_settings
  SET admin_id=(SELECT min(id::text)::uuid FROM users HAVING count(*)=1), awaiting_admin=false
  WHERE awaiting_admin AND EXISTS (SELECT 1 FROM users);
  RETURN NULL;
END;
$$;
CREATE TRIGGER first_admin AFTER INSERT ON users FOR EACH STATEMENT EXECUTE FUNCTION assign_first_admin();

-- Only a successful entry in this installation's ledger authorizes expiry.
CREATE TABLE backup_runs (
  id text PRIMARY KEY,
  instance_id uuid NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  automatic boolean NOT NULL,
  ok boolean NOT NULL,
  message text NOT NULL,
  manifest_hash text,
  expired_at timestamptz,
  CHECK (NOT ok OR manifest_hash IS NOT NULL)
);
CREATE INDEX backup_run_time ON backup_runs(instance_id,finished_at DESC);
