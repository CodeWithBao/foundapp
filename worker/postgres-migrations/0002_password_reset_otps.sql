-- Password reset OTPs for Google-authenticated accounts.
-- OTP values are stored only as bcrypt hashes and each record is single-use.
CREATE TABLE IF NOT EXISTS password_reset_otps (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  otp_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= 5),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  consumed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_password_reset_otps_user_created
  ON password_reset_otps (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_password_reset_otps_expiry
  ON password_reset_otps (expires_at)
  WHERE consumed_at IS NULL;
GRANT SELECT, INSERT, UPDATE ON password_reset_otps TO unifind_runtime;
GRANT USAGE, SELECT ON SEQUENCE password_reset_otps_id_seq TO unifind_runtime;
