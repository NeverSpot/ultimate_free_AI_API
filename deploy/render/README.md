# Card-free deployment: Render (API) + external Postgres + Upstash + Vercel

Northflank Sandbox refuses to create a service without a payment method on file
(`Payment method required`), so this is the fallback that needs **no card anywhere**.

| Piece | Provider | Free terms | Card |
| --- | --- | --- | --- |
| API container | Render **free** web service | 512 MB, 750 h/mo, sleeps after 15 min idle, 5 GB bandwidth | no |
| Postgres | **Neon** free (or Supabase) | 0.5 GB, autosuspend; Render's own free PG expires after 30 days | no |
| Redis | **Upstash** free | 10k commands/day, 256 MB | no |
| Mail | **Brevo** SMTP | 300/day; use port **2525** because Render blocks 587/465/25 | no |
| Frontend | **Vercel Hobby** | Next.js, proxy `/v1` to Render (same-origin cookies) | no |

## 1. Postgres (Neon)

Create a project, copy the **pooled** connection string:

```
postgresql://<user>:<pass>@<endpoint>-pooler.<region>.aws.neon.tech/<db>?sslmode=require
```

Then, from this machine (Neon is reachable publicly, so no one-shot job is needed):

```bash
DATABASE_URL='postgresql://...' npm run db:migrate      # expect "db:migrate: 11 applied"
```

Re-run this after adding any migration. The gateway never migrates on boot.

## 2. Render service

Render dashboard -> **New -> Blueprint** -> select this repo. `render.yaml` at the
repo root defines the service; it prompts for every `sync: false` value on first deploy.

| Setting | Value |
| --- | --- |
| Runtime | Docker (`./Dockerfile`) |
| Plan | Free |
| Region | Singapore (closest to India) |
| Health check | `/healthz` |
| `SMTP_PORT` | **2525** (587 is blocked; 465 requires `SMTP_SECURE=true`) |

Environment values to paste when prompted: `ADMIN_TOKEN`, `MASTER_ENCRYPTION_KEY`,
`JWT_SECRET`, `DATABASE_URL`, `REDIS_URL`, `SMTP_USER` (`c4bfeb001@smtp-brevo.com`),
`SMTP_PASS`, `MAIL_FROM`, `CORS_ORIGIN`, `FRONTEND_URL`, `OAUTH_CALLBACK_BASE`.

## 3. Keep it awake (750-hour budget)

A free service sleeps after 15 minutes idle and takes ~60 s to wake, which ruins the
first OTP request. A 5-minute HTTP ping to `/healthz` keeps it warm:

```
750 h/month allowance  -  ~730 h (a month of 5-min pings)  =  ~20 h headroom
```

Use UptimeRobot (free, 5-min interval) or a GitHub Action cron (`*/5 * * * *`).
This is within Render's published limits, but it is the whole allowance: one free
service only, and no room for a second always-on service.

## 4. Frontend on Vercel

`frontend/vercel.json` rewrites `/v1/*` and `/healthz` to the Render host, so the
browser — and the Next server that reads the `jwt` cookie in `/keys` — stay same-origin.
Replace `REPLACE-WITH-GATEWAY.northflank.app` with `https://<service>.onrender.com`.

Set the Vercel project **Root Directory** to `frontend`, and do not let it read the
multi-service config now kept at `deploy/vercel/vercel.json` (that one declares a container
service for a different topology).

## 5. Verify

```bash
curl -fsS https://<service>.onrender.com/healthz
curl -fsS -H "Authorization: Bearer $ADMIN_TOKEN" https://<service>.onrender.com/v1/models | head -c 200
curl -sS -X POST https://<service>.onrender.com/v1/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"username":"smoke1","email":"you+smoke@gmail.com","password":"Str0ng-Passw0rd-1"}'
```

Expect `202 {"otp_required":true}` and a real Brevo mail within ~10 s. Then
`POST /v1/auth/register/verify` and `/v1/auth/login`.

## 6. Honest limits of this setup

- **60 s cold start** if the keep-warm ping ever lapses; the first request after that fails.
- **5 GB/month bandwidth** on Hobby — SSE token streams count; fine for beta, not for launch.
- **No persistent disk** — everything is in Neon, which is correct for this app.
- **Free Postgres on Render expires after 30 days**, which is why Neon is used instead.
- **Dynamic egress IP**, so Brevo's IP allowlist must stay deactivated.
- Vercel **Hobby is non-commercial** by its fair-use policy; move to Pro or a VM before
  charging customers.

## 7. When a card becomes available

The Northflank route in `deploy/northflank/README.md` is strictly better: always-on,
0.5 vCPU / 1 GB, native Postgres, $0 inside the $20 credit. The CLI is already
installed here (`northflank` 0.16.0); only `northflank login` and a billing method
are missing.
