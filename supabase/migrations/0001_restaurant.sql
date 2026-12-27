-- Empty online schema only. Do not import local users, sessions, orders or data.
CREATE SCHEMA IF NOT EXISTS restaurant;
REVOKE ALL ON SCHEMA restaurant FROM PUBLIC;

CREATE TABLE IF NOT EXISTS restaurant.restaurant_state (
  id text PRIMARY KEY,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  payload text NOT NULL,
  updated_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurant.staff_users (
  id text PRIMARY KEY,
  username text UNIQUE NOT NULL,
  name text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin', 'warehouse', 'chef', 'waiter')),
  active smallint NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  password_hash text NOT NULL,
  auth_version integer NOT NULL DEFAULT 0 CHECK (auth_version >= 0),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS restaurant.staff_sessions (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES restaurant.staff_users(id) ON DELETE CASCADE,
  auth_version integer NOT NULL DEFAULT 0 CHECK (auth_version >= 0),
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS staff_sessions_user_idx ON restaurant.staff_sessions(user_id);
CREATE INDEX IF NOT EXISTS staff_sessions_expiry_idx ON restaurant.staff_sessions(expires_at);
CREATE TABLE IF NOT EXISTS restaurant.staff_login_limits (
  key text PRIMARY KEY,
  attempts integer NOT NULL,
  window_start bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurant.member_users (
  id text PRIMARY KEY,
  username text UNIQUE NOT NULL,
  name text NOT NULL,
  password_hash text NOT NULL,
  auth_version integer NOT NULL DEFAULT 0 CHECK (auth_version >= 0),
  favorites_json text NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(favorites_json::jsonb) = 'array'),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS restaurant.member_sessions (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES restaurant.member_users(id) ON DELETE CASCADE,
  auth_version integer NOT NULL CHECK (auth_version >= 0),
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS member_sessions_user_idx ON restaurant.member_sessions(user_id);
CREATE INDEX IF NOT EXISTS member_sessions_expiry_idx ON restaurant.member_sessions(expires_at);
CREATE TABLE IF NOT EXISTS restaurant.member_auth_limits (
  key text PRIMARY KEY,
  attempts integer NOT NULL,
  window_start bigint NOT NULL
);

ALTER TABLE restaurant.restaurant_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant.staff_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant.staff_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant.staff_login_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant.member_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant.member_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant.member_auth_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA restaurant FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA restaurant FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA restaurant FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA restaurant REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA restaurant REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA restaurant REVOKE ALL ON FUNCTIONS FROM PUBLIC;

-- Supabase creates these roles; ordinary local PostgreSQL may not have them.
DO $permissions$
DECLARE api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA restaurant FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA restaurant FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA restaurant FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA restaurant FROM %I', api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA restaurant REVOKE ALL ON TABLES FROM %I', api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA restaurant REVOKE ALL ON SEQUENCES FROM %I', api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA restaurant REVOKE ALL ON FUNCTIONS FROM %I', api_role);
    END IF;
  END LOOP;
END
$permissions$;
