# Real SMTP delivery

The API ships with `MAIL_TRANSPORT=console`, which writes the password-reset code to the server
log and nowhere else. Turning on real delivery is a configuration change plus DNS work; this
runbook is the whole procedure. It is the same on a laptop and on the deploy box. It is not a
CI step: `npm run mail:check` opens a network connection, so offline CI cannot run it.

The canonical place to mention this is the mail block of `.env.example`:

```dotenv
# See docs/real-smtp.md before switching MAIL_TRANSPORT away from console.
```

That file is deliberately not edited here, so keep the pointer in your own `.env` comments.

## What to set

Put this in `.env` (never commit `.env`). The `SMTP_*` values are read only when
`MAIL_TRANSPORT=smtp`.

```dotenv
MAIL_TRANSPORT=smtp
MAIL_FROM="Ultimate Free AI <no-reply@yourdomain.tld>"
SMTP_HOST=smtp.yourprovider.tld
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-smtp-user
SMTP_PASS=your-smtp-password
```

- `MAIL_TRANSPORT` is `console` | `smtp` | `resend`. Production refuses to boot with `console`.
- `MAIL_FROM` is the envelope sender. It must be on a domain you control (see below), not
  `localhost`.
- `SMTP_PORT` / `SMTP_SECURE`: port 587 means STARTTLS (`SMTP_SECURE=false`); port 465 means
  implicit TLS (`SMTP_SECURE=true`).
- `SMTP_USER` / `SMTP_PASS` must be set together or not at all, or the boot check fails.
- `RESEND_API_KEY` replaces all the `SMTP_*` values when `MAIL_TRANSPORT=resend`.

## Provider matrix

| Provider | `MAIL_TRANSPORT` | Endpoint | Auth | Notes |
| --- | --- | --- | --- | --- |
| Resend | `resend` | HTTPS API, no SMTP | `RESEND_API_KEY` | Verify your sending domain in the dashboard first. `mail:check` only confirms the key is **present** for this transport and makes no network call, so a revoked key still reports OK — use `mail:check -- you@example.com` to prove delivery. |
| Generic SMTP mailbox (Brevo, Postmark, Mailgun, Fastmail, ...) | `smtp` | `smtp.<provider>.tld:587` STARTTLS | `SMTP_USER` / `SMTP_PASS` | 465 with `SMTP_SECURE=true` also works. Pick the provider that signs your domain. |
| Gmail | `smtp` | `smtp.gmail.com:587` | app password | The account password will not work: turn on 2FA, then create an app password. Low volume only. |
| Mailpit (local) | `smtp` | `127.0.0.1:1025`, no TLS | none | Captures mail in-process for tests. Never use it outside development. |

## DNS is not optional

`MAIL_FROM` must be on a domain you control, and that domain must publish **SPF**, **DKIM** and a
**DMARC** record. Miss any of them and Gmail, Outlook and friends will reject the connection,
spam-fold the message, or both. Setting a real `MAIL_FROM` is what makes the DNS records apply:
`no-reply@localhost` can never pass authentication.

A fresh domain also has **no sending reputation**, so even with SPF, DKIM and DMARC correct the
first messages may still land in spam. Send small volumes of mail people actually want, ask
recipients to mark it "not spam", and let reputation build. Do not treat a clean `verify: OK` as
proof that inbox placement is solved.

## Verify before switching

Two commands. For `smtp` both are safe as a deploy gate, because `verify` opens a real
connection and exits non-zero when it fails. For `resend`, only the send form proves anything:
its `verify` makes no network call, so it cannot fail on a bad key.

Console config, checking the wiring only:

```bash
npm run mail:check
```

```text
mail:check transport=console from=(log only)
[mail:console] verify: no transport to check; codes go to this log
mail:check verify: OK
mail:check send: skipped (pass a recipient: npm run mail:check -- you@example.com)
```

SMTP config against the local catcher, verifying and then sending a real message. The SMTP
variables must be in the environment for this to print `transport=smtp`:

```bash
MAIL_TRANSPORT=smtp SMTP_HOST=127.0.0.1 SMTP_PORT=1025 SMTP_SECURE=false SMTP_USER= SMTP_PASS= \
  MAIL_FROM="Ultimate Free AI <no-reply@example.com>" npm run mail:check -- you@example.com
```

```text
mail:check transport=smtp from=Ultimate Free AI <no-reply@example.com>
mail:check verify: OK
mail:check send: OK → you@example.com
```

### Run a catcher

On a machine with a working Docker daemon, use the compose profile. This is the supported path on
the deploy box:

```bash
docker compose --profile mail up -d mailpit
```

Where the compose profile is not usable, the equivalent one-liner is:

```bash
docker run --rm -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit:v1.21
```

Both bind to `127.0.0.1` deliberately. The catcher keeps reset codes in the clear and its API is
unauthenticated, so it must never be published on a public interface — do not widen these mappings
on the deploy box. Note that a plain `docker run` still needs a Docker daemon; it is not a
daemon-free option, and the compose profile remains the supported path. The web UI is at
<http://localhost:8025>.

Point the app at the catcher:

```bash
MAIL_TRANSPORT=smtp SMTP_HOST=127.0.0.1 SMTP_PORT=1025 SMTP_SECURE=false SMTP_USER= SMTP_PASS= \
  MAIL_FROM="Ultimate Free AI <no-reply@example.com>" npm run mail:check -- you@example.com
```

### Read the message back

A zero exit code only proves the client handed the message off. Read it out of the catcher and
assert the code:

```bash
curl -s http://localhost:8025/api/v1/messages
```

The JSON holds a `messages` array; the first entry's `Subject` is the reset subject and its `To`
is the recipient you passed. Confirm the reset code in the body matches what you expect before
declaring delivery working.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `535 Authentication failed` | wrong password, or a normal password instead of an app password | regenerate credentials; Gmail needs 2FA + app password |
| `550 relay denied` | `SMTP_USER` does not own `MAIL_FROM` | send from an address the account is allowed to use |
| `ETIMEDOUT` / no greeting | outbound 587 blocked by the host | use 465 with `SMTP_SECURE=true`, or the provider's API |
| `ENOTFOUND` | wrong `SMTP_HOST` | copy the hostname from the provider's SMTP page |
| mail arrives in spam | no SPF/DKIM/DMARC, or `no-reply@localhost` | publish DNS records and set a real `MAIL_FROM` |
| `verify: OK` but nothing arrives | provider-side suppression or a typo'd recipient | check the provider's logs/suppression list |
| `EADDRINUSE` on 1025 (or 8025) | another mail catcher is already running | stop the stray catcher: `docker compose --profile mail down`, or kill the extra `docker run` |

## Console is not real delivery

With `MAIL_TRANSPORT=console` the reset code is written only to the server log. Nothing is sent,
so **password reset is not usable by real users** until a real transport is configured here. Treat
`console` as a development convenience, finish the DNS and the `npm run mail:check` steps above,
then flip `MAIL_TRANSPORT` to `smtp` or `resend`.
