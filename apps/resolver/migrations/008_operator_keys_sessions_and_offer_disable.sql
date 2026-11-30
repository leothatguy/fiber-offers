-- Named operator keys with a scope, sign-in sessions kept by the resolver, and
-- an operator's switch to stop an offer being paid.

-- Keys made by the holder of RESOLVER_API_KEY, which stays the root key and is
-- never stored. Only a hash of each key is kept; the key itself is shown once,
-- when it is made. A key is never deleted: a revoked one stays listed.
CREATE TABLE IF NOT EXISTS fiber_api_keys (
  key_id text PRIMARY KEY CHECK (key_id ~ '^key_[a-z2-7]{16}$'),
  name text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('read', 'manage', 'admin')),
  secret_hash text NOT NULL,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by text,
  last_used_at timestamptz
);

-- A session is opened by signing in with a key and is valid only while that
-- key is. Its name and scope are read from the key, not copied here. A
-- session opened with RESOLVER_API_KEY has key_id 'key_env' and a fingerprint
-- of the value it was opened with, so changing the variable ends it.
CREATE TABLE IF NOT EXISTS fiber_operator_sessions (
  session_id text PRIMARY KEY CHECK (session_id ~ '^ses_[a-z2-7]{16}$'),
  key_id text NOT NULL,
  key_fingerprint text,
  secret_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

-- Expired sessions are cleared when a new one is opened.
CREATE INDEX IF NOT EXISTS fiber_operator_sessions_expires_idx
  ON fiber_operator_sessions (expires_at);

-- Who stopped an offer, when and why. `disabled` stays the one flag every
-- payment path reads: true when the offer is revoked or switched off here.
ALTER TABLE fiber_offers ADD COLUMN IF NOT EXISTS operator_disabled jsonb;
