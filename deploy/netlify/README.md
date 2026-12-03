# Deploying Ultimate Free AI on Netlify

Two Netlify projects, both on the free plan, no credit card.

| Project | ID | Base dir | Runs | Default URL |
|---|---|---|---|---|
| `ultimate-free-ai-api` | `233ccad0-a480-4254-8c30-bde2bd2dca1a` | repo root | Netlify Server -> `dist/index.js` (Fastify) | https://ultimate-free-ai-api.netlify.app |
| `ultimate-free-ai-web` | `670047ca-9682-4413-8cb1-5de709e03641` | `frontend` | Next.js runtime | https://ultimate-free-ai-web.netlify.app |

Each folder carries its own link: `.netlify/state.json` at the root points at the API
project, `frontend/.netlify/state.json` points at the web project. Both are git-ignored.

## Why two projects and not one

Netlify Server cannot share a project with a full-stack framework. Netlify's own docs:

> If your project uses a full-stack framework, its adapter usually creates a function
> for every path, so requests never reach your server.

The Next.js adapter claims every path, so `/v1/*` would never reach Fastify.

## Why there is no `/v1` proxy between them

Netlify's rewrite proxy has a hard 30-second connection limit, and it cannot be raised.
Netlify staff, 2023: "There's a 30 sec connection limit for a proxy and the connection
should close within that limit. There's no way to increase this." A chat completion
streams for longer than 30 s, so proxying `/v1` would truncate every stream.

Consequence: the browser must call the API origin directly, so the `jwt` cookie is
cross-subdomain. `frontend/src/app/keys/page.tsx` reads that cookie server-side and
`src/lib/api.ts` sends `credentials: 'include'`, so the two hosts **must share a
registrable domain**. Two `*.netlify.app` hosts cannot: `netlify.app` is a public
suffix and browsers reject `Domain=netlify.app`.

## Required: one domain with two subdomains

| Host | Points at | Netlify project |
|---|---|---|
| `app.<domain>` | CNAME `ultimate-free-ai-web.netlify.app` | web |
| `api.<domain>` | CNAME `ultimate-free-ai-api.netlify.app` | api |

Then set `COOKIE_DOMAIN=<domain>` on the API project. With it set, the session cookie
becomes `Domain=<domain>; SameSite=Lax` instead of host-only `SameSite=Strict`
(implemented in `src/http/plugins/session-cookie.ts`, covered by
`test/unit/session-cookie.test.ts`). `SameSite=Lax` still blocks cross-site POSTs and
keeps `HttpOnly` + `Secure`.

A free `dpdns.org` subdomain from DigitalPlat works; only A/CNAME records are needed,
so the `_`-record restriction that blocks Resend DKIM on FreeDNS does not apply.

## Environment variables - API project (scope: Functions)

Import the local `.env` (values are never printed), then fix the four that are
environment-specific:

| Variable | Action |
|---|---|
| `PORT` | **unset** - Netlify assigns it |
| `NODE_ENV` | set to `production` |
| `FRONTEND_URL` | `https://app.<domain>` |
| `CORS_ORIGIN` | `https://app.<domain>` |
| `COOKIE_DOMAIN` | `<domain>` (only once the domain is live) |
| `DATABASE_URL` | keep Supabase; for production use `sslmode=verify-full` (local `.env` uses `no-verify` because of this workstation's TLS inspection) |
| `MAIL_TRANSPORT`, `SMTP_*`, `MAIL_FROM` | keep Brevo values; port 587 is fine on Netlify (unlike Render) |

Everything else (`ADMIN_TOKEN`, `MASTER_ENCRYPTION_KEY`, `JWT_SECRET`, `REDIS_URL`,
provider keys, OAuth client ids/secrets) comes from the import unchanged.

## Environment variables - web project (scope: Builds)

| Variable | Value |
|---|---|
| `NEXT_PUBLIC_API_URL` | `https://api.<domain>/v1` |

`NEXT_PUBLIC_*` is inlined at build time, so it must be set before the build runs.

## Deploy

```bash
# API (from the repo root)
netlify deploy --prod

# Web (from frontend/)
cd frontend && netlify deploy --prod
```

## Verify

```bash
curl -s https://api.<domain>/healthz
# {"status":"ok","checks":{"redis":"ok","postgres":"ok"},...}

curl -sN -H 'Accept: text/event-stream' -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"model":"...","stream":true,"messages":[{"role":"user","content":"hi"}]}' \
  https://api.<domain>/v1/chat/completions
# incrementally arriving `data:` frames, then `data: [DONE]`
```

## Limits that shape the design (Netlify Server, Early Access, Nov 2026)

- Free plan: **1 instance**, `small` only (1 GB / 1 shared vCPU), scales to zero after
  **5 minutes** idle; open connections count as activity.
- Request duration up to **30 minutes** (SSE fits), but status and headers must be sent
  within **20 seconds**.
- Outbound connections are closed after **60 seconds idle** - keep the Postgres pool
  `idleTimeoutMillis` under 60 s.
- Regions: `cmh` (US-East Ohio) or `fra` (Frankfurt). We use `fra`, the closer of the
  two to India.
- Early Access: limits and billing can change; free during the preview.
