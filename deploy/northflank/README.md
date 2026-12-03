# Deploying the gateway on Northflank Sandbox (free, no card)

Northflank's free **Sandbox** plan is the only card-free host that keeps a container
**always on** (no sleeping, no cold start):

- 2 services, 2 jobs, 1 database
- up to **$20/month** of resources on Northflank Cloud, billed per second
- no credit card required

Pricing used below: `$0.01667` per vCPU-hour, `$0.00833` per GB-hour.
0.5 vCPU + 1 GB always on = (0.5 x 730 x 0.01667) + (1 x 730 x 0.00833) = **~$12.16/mo**.
A minimal Postgres addon = **~$4.60/mo**. Total **~$16.8/mo**, inside the free allowance.

Redis and mail are **not** run here: Redis is Upstash (already wired through `REDIS_URL`),
mail is Brevo SMTP.

---

## 1. What you need before starting

| Item | Where it comes from |
| --- | --- |
| `ADMIN_TOKEN` | `openssl rand -hex 32` |
| `MASTER_ENCRYPTION_KEY` | `openssl rand -hex 32` (losing this destroys stored provider keys) |
| `JWT_SECRET` | `openssl rand -hex 32` |
| `REDIS_URL` | Upstash console, `rediss://default:<token>@<db>.upstash.io:6379` |
| `SMTP_*`, `MAIL_FROM` | Brevo: host `smtp-relay.brevo.com`, user `c4bfeb001@smtp-brevo.com`, password = SMTP key |
| Frontend URL | the Vercel deployment, e.g. `https://ultimate-free-ai.vercel.app` |

## 2. Create the database (do this first)

Northflank -> project -> **Add new** -> **Database** -> **PostgreSQL** -> smallest plan
allowed on Sandbox. Copy the **internal** connection string:

```
postgresql://<user>:<pass>@<db>.northflank.app:5432/<db>
```

Use the internal hostname, not the public one: the service reaches it over the private
network with no egress cost.

## 3. Create the gateway service

**Add new** -> **Service** -> **Combined service** (build + deploy) -> connect GitHub repo
`NeverSpot/ultimate_free_AI_API` -> branch `deploy/readiness` (or `master` once merged).

| Setting | Value |
| --- | --- |
| Build type | **Dockerfile** (`/Dockerfile`) |
| Port | `8080` (HTTP) |
| Health check path | `/healthz` |
| Instance size | **0.5 vCPU / 1 GB** (keeps you under the $20 allowance) |
| Instances | 1 (the migration job assumes a single writer) |

The image already contains `dist/`, `node_modules/`, `package.json` and `migrations/`,
and runs as UID 1000 with `tini` as PID 1.

## 4. Environment variables

Set every row below in the service's **Environment** tab. `NODE_ENV=production` is not
optional: `src/config/env.ts` refuses to boot with the `console` mail transport, a short
`JWT_SECRET`, or a half-configured SMTP pair.

```ini
NODE_ENV=production
PORT=8080
LOG_LEVEL=info
SSE_HEADERS_ENABLED=true

DATABASE_URL=postgresql://<user>:<pass>@<db>.northflank.app:5432/<db>
REDIS_URL=rediss://default:<token>@<db>.upstash.io:6379

ADMIN_TOKEN=<openssl rand -hex 32>
MASTER_ENCRYPTION_KEY=<openssl rand -hex 32>
JWT_SECRET=<openssl rand -hex 32>

CORS_ORIGIN=https://<frontend-host>
FRONTEND_URL=https://<frontend-host>
OAUTH_CALLBACK_BASE=https://<gateway-public-host>
OTP_DEV_RETURN_CODE=false

MAIL_TRANSPORT=smtp
SMTP_HOST=smtp-relay.brevo.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=c4bfeb001@smtp-brevo.com
SMTP_PASS=<brevo smtp key>
MAIL_FROM="Ultimate Free AI <rishuraj718@gmail.com>"

# Optional: leave empty to disable that provider entirely.
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
```

If the host blocks outbound 587 (Render does; Northflank does not), Brevo also accepts
**2525** with STARTTLS - verified working - or **465** with implicit TLS
(`SMTP_PORT=465`, `SMTP_SECURE=true`).

## 5. Run the migrations (one-shot job)

The gateway never migrates on boot, by design. Create a **Job** (2 free jobs):

| Setting | Value |
| --- | --- |
| Image | the same gateway image (Northflank can reuse the service's build) |
| Command | `node dist/db/migrate.js` |
| Env | `DATABASE_URL` only |

Run it after the first deploy and after every migration is added. It is idempotent:
already-applied versions print `skip <n> (already applied)` and it exits `0`.

Order matters: deploy service -> run job -> expect the applied/skipped summary ->
restart the service (auth routes 500 until the schema exists).

## 6. Verify

```bash
# liveness + dependency probes
curl -fsS https://<gateway-host>/healthz

# registry reachable
curl -fsS -H "Authorization: Bearer $ADMIN_TOKEN" https://<gateway-host>/v1/models | head -c 300

# CORS for the frontend origin
curl -s -o /dev/null -w '%{http_code}\n' -H 'Origin: https://<frontend-host>' https://<gateway-host>/v1/models

# real signup: expect 202 {otp_required:true}, and a real Brevo mail
curl -sS -X POST https://<gateway-host>/v1/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"username":"smoke1","email":"you+smoke@gmail.com","password":"Str0ng-Passw0rd-1"}'
```

Then check Brevo -> Transactional -> Logs for `delivered`, and complete
`POST /v1/auth/register/verify`.

## 7. Frontend

Deploy `frontend/` to Vercel (free, no card) with:

```
NEXT_PUBLIC_API_URL=https://<gateway-host>/v1
```

It is baked in at build time - changing the API host means a rebuild, not a restart.

## 8. Known constraints of this setup

- **$20 cap:** adding a second always-on service (e.g. a Next.js server instead of Vercel)
  plus the database will exceed the free allowance. Keep one service + one database.
- **No volumes on Sandbox:** all state lives in Postgres, which is how this app is built.
- **No cold starts:** the service stays warm; a deploy or restart is the only gap.
- **`/healthz` returns 503 when Redis is unreachable** - intentional, so a broken ledger
  never silently admits unaccounted traffic. Point your uptime monitor at it.
- **Redis is remote:** ~70-100 ms per op against Upstash, and a chat request issues 4-6
  ops, so expect +300-600 ms.

## 9. If Northflank does not work out

| Host | Card | Sleeps | Catch |
| --- | --- | --- | --- |
| **Render free** | no | 15 min idle, ~60 s wake | blocks outbound 25/465/587 (use Brevo **2525**), 5 GB/mo bandwidth, free Postgres dies after 30 days -> pair with Supabase/Neon |
| Railway free | no (trial) | after 5-10 min | only $1/mo of credit, too small |
| Back4App Containers | no | container lives 60 min per deploy | demo only |
| Koyeb | **yes** ($29 hold) | 1 h | card wall since Feb 2026 |
| Oracle Always Free | **yes** | never | card verification required |
| Hugging Face Docker Space | - | 48 h idle | Docker Spaces need PRO since July 2026 |
