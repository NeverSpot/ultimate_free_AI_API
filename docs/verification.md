# Verification: incremental SSE delivery

`streamOpenAiChat` (`src/providers/openai-sse.ts`) is the shared SSE reader behind the
openai-compatible, openrouter, nvidia-nim and tokenharbor adapters. It does not cover every
adapter: the mock streams from its own generator in `src/providers/mock.ts`, and replicate still
throws `unsupported` from `stream()`. The hermetic reader tests in
`test/unit/provider-sse-stream.test.ts` push whole responses through a fake `fetchImpl`, so they
prove framing and ordering only — a reader that buffered the body until `done` would pass them
too. `test/unit/stream-pacing.test.ts` closes that gap with a real loopback socket.

## What the paced test does

- Starts `createMockUpstreamServer()` from `load/mock-upstream.ts` on `127.0.0.1:0` and reads
  the bound port from `server.address()`.
- Turns on the mock's existing `config.slowClientMode`, which pauses 100 ms between SSE frames
  (`load/mock-upstream.ts`); `config.latencyMs` is set to 0 so pacing is the only delay measured.
  No environment variable is involved.
- Streams a `stream: true` request through `streamOpenAiChat` with the real `fetch` as
  `fetchImpl`, recording `performance.now()` for every yielded chunk.
- Asserts the yielded count equals the mock's content-frame count, the timestamps are
  non-decreasing, and the first-to-last gap is at least `(n - 1) * 0.7 * 100 ms`.
- Restores the shared config singleton with `Object.assign(config, defaultConfig)` in `after`.

## Commands

```sh
export PATH="/c/Program Files/nodejs:$PATH"

npm run -s test -- test/unit/stream-pacing.test.ts
npm run -s test -- test/unit/mock-upstream.test.ts
npm run -s typecheck
npm run -s lint
npx prettier --check test/unit/stream-pacing.test.ts docs/verification.md
npm run -s test
```

`npm run verify` cannot exit 0 on this branch: `npm run -s format:check` reports five files this
change does not touch — `frontend/src/app/globals.css`, `frontend/src/app/login/page.tsx`,
`frontend/src/app/page.tsx`, `package.json` and `render.yaml` — so the commands above plus the
full suite are the gate.

## Observed run

Windows 11, Node v24.13.0, 2026-11-24, loopback only.

| run                       | chunks | first chunk | last chunk | first → last gap | threshold |
| ------------------------- | ------ | ----------- | ---------- | ---------------- | --------- |
| RED, pacing off           | 3      | —           | —          | 0.1 ms           | ≥ 140 ms  |
| GREEN, `slowClientMode`   | 3      | 29.2 ms     | 248.9 ms   | 219.7 ms         | ≥ 140 ms  |

RED failure, verbatim from `node --test`:

```
AssertionError [ERR_ASSERTION]: first-to-last chunk gap was 0.1ms, expected at least 140ms:
the response was buffered instead of streamed
```

GREEN diagnostic emitted by the test (`t.diagnostic`):

```
3 chunks; first at 29.2ms, last at 248.9ms, gap 219.7ms (minimum 140ms)
```

The test runs in about 0.36 s; the whole file in about 0.66 s.

Also green in the same session: `test/unit/mock-upstream.test.ts` 30/30 (the config singleton is
not left paced), `npm run -s typecheck`, `npm run -s lint`, `prettier --check`, and the full
`npm run -s test` suite at 637/637.

## Outstanding

The same first-to-last gap measurement against the DEPLOYED gateway, streamed through the Vercel
`/v1` proxy, is still outstanding: it needs the new build deployed. Everything above measures
`load/mock-upstream.ts` → `fetch` → `streamOpenAiChat` on loopback, which is where a buffering
regression would live, but a proxy or platform layer that buffers response bodies between the
client and the gateway can only be ruled out on a deployed instance.
