-- Block 42: password reset + change password.

-- 1. Session revocation counter. A session JWT carries the version it was minted
--    with; bumping this column invalidates every outstanding token for that user
--    at once. `default 0` also keeps tokens minted *before* this migration valid
--    (a missing `tv` claim compares equal to 0), so deploying this signs nobody
--    out — see the tv handling in src/http/middleware/jwt-auth.ts.
alter table users add column if not exists token_version integer not null default 0;

-- 2. Reset codes. Deliberately mirrors email_verifications (040_auth_oauth_otp.sql):
--    the code is stored as HMAC-SHA256(pepper, email:code) and never in plaintext,
--    and the resend cooldown is enforced by a conditional upsert instead of a
--    read-then-write race. There is no password_hash column here: nothing
--    pre-verified is held in this table.
create table if not exists password_reset_codes (
  email text primary key,                    -- lowercased at the edge
  code_hash text not null,                   -- HMAC-SHA256(pepper, email:code)
  attempts integer not null default 0,
  expires_at timestamptz not null,
  last_sent_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists idx_password_reset_codes_expires_at on password_reset_codes (expires_at);

-- 3. Per-IP fixed-window counters for the two unauthenticated endpoints. One row
--    per bucket (e.g. 'pw-forgot:ip:1.2.3.4'), advanced by a single atomic upsert,
--    so there is no read-then-write race. Kept in Postgres rather than Redis: Redis
--    is not wired into the auth path (see docs, D3).
create table if not exists auth_rate_limits (
  bucket text primary key,
  window_started_at timestamptz not null,
  count integer not null
);

create index if not exists idx_auth_rate_limits_window_started_at on auth_rate_limits (window_started_at);
