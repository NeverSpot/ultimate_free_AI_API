# Providers — verified 2026-11-11

Base URLs and model-discovery shapes confirmed by live `GET /v1/models` against the
account keys in `.env`. Re-verify before Block 4 — free tiers change monthly and the
registry must discover limits at runtime, never trust this file.

| Provider | Base URL | Models | Free | Auth header |
|---|---|---|---|---|
| NVIDIA NIM | `https://integrate.api.nvidia.com/v1` | 84 | no free flag — credit-based | `Authorization: Bearer <key>` |
| OpenRouter | `https://openrouter.ai/api/v1` | 433 | 16 with `pricing.prompt == "0"` or `:free` suffix | `Authorization: Bearer <key>` |
| Token Harbor | `https://tokenharbor.ai/v1` | 82 | 4 with `:free` suffix | `Authorization: Bearer <key>` |

## Discovery differences that will bite in Block 4

1. **Free is expressed differently by each provider, and a missing signal means `null`.**
   OpenRouter marks free models a `:free` id suffix *and* zero pricing. Token Harbor marks
   them with a `:free` suffix. NVIDIA has no free signal at all — access is credit-based, so
   `is_free` must be `null` (unknown), **not `false`**. Reporting `false` would make the
   router permanently skip a usable provider.
2. **Model counts differ by two orders of magnitude** (84 vs 433 vs 82). The registry
   table needs an index on `(provider, model_id)` and must tolerate ~600 rows on refresh.
3. **Ids are namespaced inconsistently.** NVIDIA uses `vendor/model` (`01-ai/yi-large`),
   OpenRouter uses `vendor/model`, Token Harbor uses bare names with a `:free` suffix
   (`deepseek-v4.1-flash:free`). The adapter must not assume a `/` in the id.

## Correction found during verification

The OpenCode provider config at `~/.config/opencode/opencode.json` points Token Harbor at
`https://api.tokenharbor.com/v1`. **That host is a parked domain** — it returns
`302 -> hugedomains.com`. The live endpoint is `https://tokenharbor.ai/v1`.
Hermes's own `config.yaml` already uses the correct host. Do not copy the base URL out of
the OpenCode config.

## Verified error envelopes (NVIDIA NIM, probed twice — by the worker and by Hermes)

NVIDIA does **not** return a uniform error shape. The adapter must handle all three:

| Case | Status | Body |
|---|---|---|
| Bad key | 401 | `{"status":401,"title":"Unauthorized","detail":"Invalid JWT serialization: Missing dot delimiter(s)"}` |
| **Unknown model** | **404** | **`404 page not found` — plain text, not JSON** |
| Empty `messages` | 400 | `{"message":"Validation: The 'messages' field cannot be empty...","type":"Bad Request","code":400}` |
| Malformed JSON | 400 | `{"error":{"message":"request body is not valid JSON","type":"invalid_request_error","param":null,"code":"invalid_json"}}` |

The plain-text 404 is the trap: calling `response.json()` on it throws, and a naive adapter
reports `upstream` instead of `model_gone`. `NvidiaNimAdapter` catches the parse failure and
maps 404 explicitly before falling back.

Confirmed independently: an unknown model (`definitely/not-a-real-model`) returns
`404` + `404 page not found`. So `404 -> model_gone` is correct for NVIDIA, but the
classification is only valid because the body is non-JSON — do not assume the same for the
other two providers, which return structured JSON errors.

## Correction — Token Harbor's `/models` is richer than first recorded

An earlier note in this file claimed Token Harbor has "no pricing field". **That was wrong.**
Each entry carries:

```
id, object, created, owned_by, label, blurb, tier,
pricing { input_usd_per_1m, output_usd_per_1m, cache_read_usd_per_1m, cache_write_usd_per_1m },
supports_prompt_cache, context_length, tool_call, function_call
```

Two fields matter beyond `id`:

- **`context_length`** is real (free models report 1,000,000–1,048,576), so `context_window`
  need not be `null` for this provider.
- **`tier`** is a coarse quality signal — `low`, `mid`, `high`. The four free models split
  `mimo-v2.5:free` → `mid`; the three DeepSeek/MiMo flash models → `low`. This is a free
  input to task-fit ranking in Block 13 and should be persisted in the registry.

## The rate-limit model is NOT uniform — this reshapes Block 6

Every one of Token Harbor's four `:free` models carries this in its `blurb`:

> *"Free-tier only — uses your rolling **7-day allowance**, then returns a rate-limit error.
> Never billed. Drop the ':free' suffix to use the paid route."*

Consequences that invalidate a naive RPM design:

1. **The window is a week, not a minute.** A ledger keyed only on `rpm` will let the gateway
   hammer a 7-day bucket until it empties, then sit dead for days with no idea why.
2. **`Retry-After` is misleading.** On free-allowance exhaustion Token Harbor returns
   `Retry-After: 3600` while the allowance actually resets days later (a probe saw the body
   name a reset date five days out). Honouring 3600 s would retry far too early, burning
   another 429 each minute.
3. **429 is overloaded.** The same status covers ordinary rate limiting and
   `free_tier_limit_reached`. They need different responses — back off seconds vs park for
   days — and the only discriminator is the `type` string in the body.

**Therefore the ledger must be multi-window** (`rpm`, `rpd`, `rpw`) with a per-(provider,
model) policy for which windows apply, and 429 handling must inspect `error.type`, not just
the status code. This is a Block 6 requirement, discovered here.

## Verified error envelopes — Token Harbor

Uniform JSON, unlike NVIDIA:

| Case | Status | Body |
|---|---|---|
| Bad / missing key | 401 | `{"error":{"message":"No valid API key found...","type":"invalid_api_key","code":"invalid_api_key"}}` |
| Unknown model | 404 | `{"error":{"message":"Model '...' is not available...","type":"model_not_found","code":"model_not_found"}}` |
| Empty `messages` | 400 | `{"error":{"message":"messages is required and must be a non-empty array.","type":"invalid_request_error","code":"invalid_request_error"}}` |
| Free allowance spent | 429 | `{"error":{"type":"free_tier_limit_reached"}}` + `Retry-After: 3600` |

No `detail` or `title` keys — the envelope is always `{error:{message,type,code}}`.

## Verified — OpenRouter (433 models)

| Case | Status | Body |
|---|---|---|
| Bad key | 401 | `{"error":{"message":"User not found.","code":401}}` |
| **Unknown model** | **400** | `"<id> is not a valid model ID"` |
| Malformed body | 400 | standard `invalid_request_error` |

**`error.code` is a NUMBER and there is no `error.type`** — the opposite of Token Harbor, and a
different shape again from NVIDIA's plain-text 404. Three providers, three error formats.

### Three findings that change later blocks

1. **`pricing` values are STRINGS**, not numbers — `prompt: "0.00000028"`, `completion: "0"`.
   Comparing `pricing.prompt === 0` misclassifies all 433 models. Free means
   `Number(prompt) === 0 && Number(completion) === 0` on every pricing field.
2. **`"-1"` is a variable-pricing sentinel, not free** — 8 models carry it
   (`openrouter/auto`, `openrouter/auto-code`, `typesafe/jev-router`, `nvidia/switchyard`, …).
   A `<= 0` test would wrongly mark them free.
3. **Unknown model ids return `400`, not `404`.** So `model_gone` is only reachable by matching
   the message `/is not a valid model ID/i` — brittle if OpenRouter rewords it. Documented as a
   known fragility rather than hidden.

Live split: **16 free / 417 null**.

### There are NO `x-ratelimit-*` headers

Not on 200, 400 or 401. `Retry-After` appears only on 429, and no 429 was produced on this
account. The real quota surface is **`GET /auth/key`**:

```
is_free_tier: true, usage: 0,
free_model_daily_requests: { used: 1, limit: 50, remaining: 49 },
rate_limit: { requests: -1, interval: "10s", note: "deprecated and safe to ignore" }
```

**This is the first provider that can be asked its remaining budget directly**, and it is a
daily window (`limit: 50`), not a per-minute one — reinforcing the multi-window ledger
requirement from the Token Harbor finding. Block 6 should poll `/auth/key` for OpenRouter
rather than inferring limits from 429s. Note `rate_limit.requests: -1` is deprecated and must
be ignored, not parsed as a zero limit.

---

## Free-tier expansion — 16 providers added (2026-11-19)

The catalog now lives in `src/providers/catalog.ts`; it is the single row-per-provider table
that `providers/defaults.ts` (adapters), `credentials/pool.ts` (env vars) and
`GET /v1/providers` (keys screen) all read. Adding a provider is one row plus, only when the
provider does not speak the OpenAI dialect, one adapter file.

**Base URLs below are taken from vendor documentation, not from a live probe.** The three
original providers were verified against real keys; these sixteen were not, because none of
them has a key in this repository. Treat every endpoint as *documented, not observed*, and
the first real call as the test.

### Recurring free allowances — pooled by default

| Provider | Env var | Base URL | Free signal |
|---|---|---|---|
| Groq | `GROQ_KEYS` | `https://api.groq.com/openai/v1` | whole catalog (`freeRule: all`) |
| Cerebras | `CEREBRAS_KEYS` | `https://api.cerebras.ai/v1` | whole catalog |
| SambaNova | `SAMBANOVA_KEYS` | `https://api.sambanova.ai/v1` | whole catalog |
| Z.ai (Zhipu) | `ZAI_KEYS` | `https://api.z.ai/api/paas/v4` | model id contains `flash` |
| Mistral AI | `MISTRAL_KEYS` | `https://api.mistral.ai/v1` | whole catalog |
| Google AI Studio | `GOOGLE_AI_KEYS` | `https://generativelanguage.googleapis.com/v1beta/openai` | id prefix allowlist (Gemini Flash, Gemma) |
| Cloudflare Workers AI | `CLOUDFLARE_AI_KEYS` + `CLOUDFLARE_ACCOUNT_ID` | `https://api.cloudflare.com/client/v4/accounts/{id}/ai/v1` | whole catalog (Neurons/day) |
| Cohere | `COHERE_KEYS` | `https://api.cohere.ai/compatibility/v1` | whole catalog (trial key) |
| AIML API | `AIMLAPI_KEYS` | `https://api.aimlapi.com/v1` | **none** — `is_free: null`, never auto-routed |

`all` means "this provider meters an allowance rather than a per-token price, so every model
it lists is reachable inside that allowance". It is still evidence from the catalog (`is_free`
is set by the adapter, not by marketing copy), but it is coarser than OpenRouter's zero-pricing
rule: a provider that later adds paid models without a marker would be mis-read.

### Finite signup credit — off unless `ENABLE_CREDIT_PROVIDERS=1`

| Provider | Env var | Base URL |
|---|---|---|
| Together AI | `TOGETHER_KEYS` | `https://api.together.xyz/v1` |
| Fireworks AI | `FIREWORKS_KEYS` | `https://api.fireworks.ai/inference/v1` |
| DeepInfra | `DEEPINFRA_KEYS` | `https://api.deepinfra.com/v1/openai` |
| Novita AI | `NOVITA_KEYS` | `https://api.novita.ai/openai` |
| Hyperbolic | `HYPERBOLIC_KEYS` | `https://api.hyperbolic.xyz/v1` |
| Hugging Face | `HUGGINGFACE_KEYS` | `https://router.huggingface.co/v1` |
| Replicate | `REPLICATE_KEYS` | `https://api.replicate.com/v1` (own adapter) |

Two mechanisms keep a finite balance from being silently spent:

1. The env var is ignored and no adapter is built unless the operator sets
   `ENABLE_CREDIT_PROVIDERS=1`.
2. `402` is in these providers' `authStatuses`, so an empty balance retires the credential and
   fails over instead of backing off and retrying a key that can never work again.

### Paid subscription — same opt-in gate (DeepRelay, 2026-11-23)

| Provider | Env var | Base URL | Free signal |
|---|---|---|---|
| DeepRelay | `DEEPRELAY_KEYS` | `https://api.deeprelay.ai/v1` | **none** — `is_free: null`, never auto-routed for a "free" request |

DeepRelay is the first row with no free tier at all: a $0.99/month Base plan (500M input / 50M
output tokens a month, 125M input in any rolling 7 days) with pay-as-you-go rates past the cap,
across 18 chat, 20 image, 12 video and 1 embedding model. It sits in the `credit` tier because
that tier is the *opt-in gate*, not a statement that the money is a signup gift: a key that can
be spent must stay unpooled until an operator sets `ENABLE_CREDIT_PROVIDERS=1`. `402` retires
the credential like the other opt-in rows, because an empty per-key balance cannot recover on
retry.

**Endpoints probed 2026-11-23, without a key.** `GET https://api.deeprelay.ai/v1/models` answers
`200` with 51 rows when no `Authorization` header is sent, and `401` as soon as any bearer token
is supplied; `POST /v1/chat/completions` answers `401` the same way. So the host, the `/v1` path
and the bearer scheme are real, and a bad key classifies as `auth` instead of a 404 — but no chat
call has ever completed from here, because this repository holds no `DEEPRELAY_KEYS` value.

**The catalog mixes modalities.** Those 51 rows are 18 chat, 20 image, 12 video and 1 embedding,
each carrying `modality`/`category`, a nested `pricing` object (`input_per_1m_tokens_cents`,
`per_video_second_cents`, …) and no `free` flag of any kind. The generic adapter maps every row
as a chat model with `is_free: null`, so all 51 reach the registry and the 33 non-chat ids are
listed like chat models. Nothing routes to them — `null` is never chosen for a free request —
and a chat call naming one fails upstream with a 4xx classified as `client`. Filtering discovery
by `category === 'chat'` needs a per-provider adapter option that does not exist; it was left
out rather than widening shared behaviour for the nineteen providers that cannot be tested here.

Image and video are separate endpoints (`/v1/images/generations`, async `/v1/videos` jobs) that
this gateway does not route at all — only chat and model discovery are wired.

### Pay-as-you-go with a signup credit (HiAPI, 2026-11-23)

| Provider | Env var | Base URL | Free signal |
|---|---|---|---|
| HiAPI | `HIAPI_KEYS` | `https://api.hiapi.ai/v1` | **none** — `is_free: null`; the only free money is a one-off 200-credit signup bonus (2,000 credits = $1, so about $0.10) |

HiAPI is media-first with a text side: its public catalog lists 173 models, 18 of them text and
155 image, video or audio behind an async `/v1/tasks` job API. Text models answer either
`/v1/chat/completions` or `/v1/responses`, and this gateway speaks only Chat Completions — so of
the 16 online text models, the 7 that are Responses-only (`deepseek-v4-pro`, `deepseek-v4.1-flash`,
`deepseek-v4-flash-vision-exp`, the four `gpt-6*`/`gpt-6.1-*` ids) are unreachable through this
row. These 9 are callable: `claude-opus-5-5`, `claude-opus-5-5@aws`, `deepseek-v4-flash`,
`glm-5.3`, `grok-4.6`, `grok-4.7`, `kimi-k3`, `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed`. Two
more, `claude-haiku-5-5` and `claude-sonnet-4-6`, are `coming_soon` in the vendor catalog and
must not be called.

**Probed 2026-11-23, without a key.** `GET https://api.hiapi.ai/v1/models` answers `401` with and
without an `Authorization` header, and `POST /v1/chat/completions` answers `401` as well — the
routes exist and reject any key this repository does not hold. The list this row will really see
is therefore unobserved: everything above comes from the public catalog at
<https://hiapi.ai/docs/models.json> (173 entries, 171 `online`), not from `/v1/models`.

**Same filter caveat as DeepRelay.** That catalog is 92% media, and `/v1/models` is likely to list
the same ids, so the registry may hold image, video and audio ids as chat models. `tier: 'credit'`
plus `freeRule: 'unknown'` keep all of them out of free routing, and a chat call naming one fails
upstream as a `client` error.

Replicate does not speak `/chat/completions`: `ReplicateAdapter` posts to
`/models/{owner}/{name}/predictions` with `Prefer: wait=60`, joins the canonical messages into
one `prompt` plus `system_prompt`, and reports usage as `estimated` because the response has no
token counts. A model whose input schema is not text-in/text-out returns 422 — an honest
failure rather than a wrong answer.

## Failure classification, verified live 2026-11-23

Two upstream shapes were read as `client`, which is terminal: the caller was blamed and no other
candidate was tried. Both are now classified by what they actually mean.

| Upstream answer | Kind | What the router does |
|---|---|---|
| Token Harbor `402` "Your Pass allowance for this period is used up, ..." | `exhausted` | parks that credential for the RPW window, then fails over |
| Token Harbor `429` "Your free allowance for ':free' models is used up, ..." | `exhausted` | same; matched from the message when the body carries no `type`/`code` signal |
| NVIDIA `410` "... has reached its end of life ..." | `model_gone` | fails over without parking anything or tripping a breaker |
| Token Harbor `402` "... isn't included in your current subscription" | `client` | terminal, and correctly so: that model is outside the plan |

`model_gone` is no longer in `TERMINAL_KINDS` in `core/execute.ts`. A retired model says nothing
about the credential or the provider, so the next candidate — another provider serving the same
model, or the next free model — gets the request. Nothing is parked and the breaker records no
failure, so a provider that retires one model does not lose its other routes.

Evidence: with `tokenharbor/deepseek-v4.1-flash` (spent Pass) followed by `groq/openai/gpt-oss-20b`,
`execute()` made both attempts, answered `"PONG"` from Groq, parked the Token Harbor credential for
7 days, and recorded one breaker success with zero failures.

### Known gaps to close with real keys

- **Google's free allowlist is configuration, not evidence.** It cannot be read from
  `/models`, so it will rot. Re-check it against the pricing page when models change.
- **`/models` on the OpenAI-compatible Gemini endpoint is unverified**; if it 404s, discovery
  reports a failure for `google` and routing falls back to explicitly named models.
- **Cloudflare encodes the account id in the path**, so one host supports one account. With no
  `CLOUDFLARE_ACCOUNT_ID` the adapter fails with an auth error naming the variable, rather than
  calling `.../accounts//ai/v1`.
- **Cohere's compatibility endpoint** covers chat but not every Cohere parameter; tool calling
  is not mapped.
- Mistral's free plan and Z.ai's Flash-only free tier are both documented per-model and can
  change without a version bump.
