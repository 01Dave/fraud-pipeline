-- Phase 1 schema. Safe to run more than once.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fraud_ingest') THEN
    CREATE ROLE fraud_ingest LOGIN PASSWORD 'ingest_dev';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fraud_worker') THEN
    CREATE ROLE fraud_worker LOGIN PASSWORD 'worker_dev';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS bank_keys (
  bank_id text PRIMARY KEY,
  secret text NOT NULL,
  revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS transactions (
  id text PRIMARY KEY,
  bank_id text NOT NULL REFERENCES bank_keys,
  customer_code text NOT NULL,
  recipient_id text NOT NULL,
  device_id text NOT NULL,
  amount_kobo bigint NOT NULL CHECK (amount_kobo > 0),
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS tx_customer_time ON transactions (customer_code, occurred_at);
CREATE INDEX IF NOT EXISTS tx_recipient_time ON transactions (recipient_id, occurred_at);

CREATE TABLE IF NOT EXISTS customer_profiles (
  customer_code text PRIMARY KEY,
  count integer NOT NULL DEFAULT 0,
  mean_amount double precision NOT NULL DEFAULT 0,
  mean_log double precision NOT NULL DEFAULT 0,
  m2_log double precision NOT NULL DEFAULT 0,
  max_amount bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS customer_recipients (
  customer_code text,
  recipient_id text,
  first_seen_at timestamptz NOT NULL,
  PRIMARY KEY (customer_code, recipient_id)
);
CREATE TABLE IF NOT EXISTS customer_devices (
  customer_code text,
  device_id text,
  PRIMARY KEY (customer_code, device_id)
);
CREATE TABLE IF NOT EXISTS watchlist (
  recipient_id text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS cases (
  id bigserial PRIMARY KEY,
  customer_code text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CONFIRMED_FRAUD','FALSE_ALARM')),
  score integer NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_case ON cases (customer_code) WHERE status = 'OPEN';

CREATE TABLE IF NOT EXISTS scores (
  transaction_id text PRIMARY KEY REFERENCES transactions,
  rule_set_version integer NOT NULL,
  total integer NOT NULL,
  signs jsonb NOT NULL,
  case_id bigint REFERENCES cases,
  scored_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS failed_payments (
  id bigserial PRIMARY KEY,
  body text NOT NULL,
  reason text NOT NULL,
  failed_at timestamptz NOT NULL DEFAULT now()
);

-- Simulator labels: neither service login is granted this schema.
CREATE SCHEMA IF NOT EXISTS sim;
CREATE TABLE IF NOT EXISTS sim.labels (
  transaction_id text PRIMARY KEY,
  is_fraud boolean NOT NULL,
  kind text NOT NULL
);

GRANT USAGE ON SCHEMA public TO fraud_ingest, fraud_worker;
GRANT SELECT ON bank_keys TO fraud_ingest;
GRANT SELECT, INSERT ON transactions TO fraud_ingest;
GRANT SELECT ON transactions, watchlist TO fraud_worker;
GRANT SELECT, INSERT, UPDATE ON customer_profiles, customer_recipients, customer_devices, cases TO fraud_worker;
GRANT SELECT, INSERT ON scores, failed_payments TO fraud_worker;
GRANT USAGE ON SEQUENCE cases_id_seq, failed_payments_id_seq TO fraud_worker;

-- Phase 2: sign-in, sessions and the audit log.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fraud_console') THEN
    CREATE ROLE fraud_console LOGIN PASSWORD 'console_dev';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS users (
  id serial PRIMARY KEY,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('analyst','supervisor','rules_manager','administrator')),
  totp_secret text NOT NULL,
  last_totp_step bigint NOT NULL DEFAULT 0,
  failures integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  active boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users,
  verified boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  user_id integer,
  event text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'
);
CREATE OR REPLACE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN RAISE EXCEPTION 'the audit log cannot be changed'; END $$;
CREATE OR REPLACE TRIGGER audit_log_fixed BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

GRANT USAGE ON SCHEMA public TO fraud_console;
GRANT SELECT, UPDATE ON users TO fraud_console;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO fraud_console;
GRANT SELECT, INSERT ON audit_log TO fraud_console;
GRANT USAGE ON SEQUENCE audit_log_id_seq TO fraud_console;

-- Phase 2, step 2: working a case.
ALTER TABLE cases ADD COLUMN IF NOT EXISTS owner_id integer REFERENCES users;
CREATE TABLE IF NOT EXISTS decisions (
  id bigserial PRIMARY KEY,
  case_id bigint NOT NULL REFERENCES cases,
  user_id integer NOT NULL REFERENCES users,
  outcome text NOT NULL CHECK (outcome IN ('CONFIRMED_FRAUD','FALSE_ALARM')),
  comment text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON transactions, scores TO fraud_console;
GRANT SELECT, UPDATE ON cases TO fraud_console;
GRANT SELECT, INSERT, UPDATE ON customer_profiles, customer_recipients, customer_devices, watchlist TO fraud_console;
GRANT SELECT, INSERT ON decisions TO fraud_console;
GRANT USAGE ON SEQUENCE decisions_id_seq TO fraud_console;
