-- auth_db: owned exclusively by auth-service (Part 23). Credentials and keys only —
-- the customer's profile (name, addresses) belongs to user-service (Part 4).

CREATE TABLE users (
  id             TEXT        PRIMARY KEY,                  -- usr_<uuid v7>, the JWT "sub"
  email          TEXT        NOT NULL,                     -- stored lower-cased and trimmed
  password_hash  TEXT        NOT NULL,                     -- scrypt$N$r$p$salt$hash (Part 23.1)
  roles          TEXT[]      NOT NULL DEFAULT '{customer}',
  status         TEXT        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'LOCKED', 'DELETED')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  password_changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_uq ON users (email);

-- Refresh tokens (Part 23.3): only a SHA-256 of the token is stored. One login = one family;
-- every refresh rotates the token inside the family. A ROTATED token presented again = theft
-- (reuse detection) → the whole family is revoked.
CREATE TABLE refresh_tokens (
  id           TEXT        PRIMARY KEY,                    -- rtk_<uuid v7>
  family_id    TEXT        NOT NULL,
  user_id      TEXT        NOT NULL REFERENCES users (id),
  token_hash   BYTEA       NOT NULL,
  status       TEXT        NOT NULL CHECK (status IN ('ACTIVE', 'ROTATED', 'REVOKED')),
  expires_at   TIMESTAMPTZ NOT NULL,                       -- this token
  family_expires_at TIMESTAMPTZ NOT NULL,                  -- absolute: re-login after this, however active
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  rotated_at   TIMESTAMPTZ,
  revoked_reason TEXT
);
CREATE UNIQUE INDEX refresh_tokens_hash_uq ON refresh_tokens (token_hash);
CREATE INDEX refresh_tokens_family_idx ON refresh_tokens (family_id);
CREATE INDEX refresh_tokens_expiry_idx ON refresh_tokens (family_expires_at);

-- Signing keys (Part 23.2). PENDING keys are already published in the JWKS but not yet used to
-- sign, so every verifier's cache knows them before the first token arrives. RETIRED keys stay
-- published until every token they signed has expired.
CREATE TABLE signing_keys (
  kid            TEXT        PRIMARY KEY,
  state          TEXT        NOT NULL CHECK (state IN ('PENDING', 'ACTIVE', 'RETIRED')),
  public_jwk     JSONB       NOT NULL,
  private_jwk_enc BYTEA      NOT NULL,                     -- AES-256-GCM with AUTH_KEY_ENCRYPTION_KEY
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at   TIMESTAMPTZ,
  retired_at     TIMESTAMPTZ
);
CREATE UNIQUE INDEX signing_keys_one_active ON signing_keys ((state)) WHERE state = 'ACTIVE';

-- Service clients (Part 23.5): OAuth 2.0 client credentials. The secret is 32 random bytes,
-- so a fast hash (SHA-256) is enough; passwords are different (23.1).
CREATE TABLE service_clients (
  client_id    TEXT        PRIMARY KEY,                    -- e.g. order-service
  secret_hash  BYTEA       NOT NULL,
  scopes       TEXT[]      NOT NULL,
  status       TEXT        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
