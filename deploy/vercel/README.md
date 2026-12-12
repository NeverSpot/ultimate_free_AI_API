# Vercel multi-service topology — kept, not deployed

This `vercel.json` describes one Vercel project serving both pieces on one domain: the
gateway as a container (`runtime: container`, built from the repo `Dockerfile`) and the
frontend as a Next.js service. See `DEPLOY.md` §10 for the full contract.

| Service    | `root`     | Built from                 | Serves                            |
| ---------- | ---------- | -------------------------- | --------------------------------- |
| `gateway`  | `.`        | `Dockerfile` (container)   | `/v1`, `/v1/*`, `/healthz`        |
| `frontend` | `frontend` | Next.js (`framework: nextjs`) | everything else                |

## Why this lives here and not at the repo root

Vercel reads `vercel.json` from the **project root** and the CLI walks up from whatever
directory you deploy in, so a root-level copy used to hijack unrelated deploys (the
project's framework became `services`) and — once the project was Git-connected — queued a
container image build on **every push to `master`**, each one failing at the registry push:

```
push vcr.vercel.com/<team>/<project>/gateway:<sha> ... exited with code 125
```

Root cause is not the Dockerfile: the build succeeds and the **image push is denied**
because the project has no container-registry access provisioned. Under the previous
position this produced a failed-production email per commit for 24 days while the live API
ran on Netlify. The project was deleted on 12 Dec 2026; the file was moved out of the
build path the same day.

## Using it

The `root` values are relative to the project root, so this file is a **template**:

1. Copy it back to the repo root: `cp deploy/vercel/vercel.json vercel.json`.
2. Provision container-registry access for the project before the first deploy, or the
   push fails exactly as above.
3. Set `PORT=8080` (Vercel sends container traffic to port 80 otherwise), plus the
   variables listed in `DEPLOY.md` §10, then deploy and **remove the root copy again** so
   the next push from a subdirectory does not pick it up.

The live setup is a frontend-only Vercel project (`ultimate-free-ai-web`, `frontend/`) in
front of the Netlify API; see `DEPLOY.md` §4 and `frontend/vercel.json`.
