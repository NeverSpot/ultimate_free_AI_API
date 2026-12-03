import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CREDIT_PROVIDERS_ENV,
  PROVIDER_SPECS,
  isProviderEnabled,
} from '../../src/providers/catalog';
import { defaultAdapters } from '../../src/providers/defaults';
import { loadCredentialPool } from '../../src/credentials/pool';
import { isFreeByRule } from '../../src/providers/openai-compatible';

test('catalog: provider ids and env vars are unique', () => {
  const ids = PROVIDER_SPECS.map((spec) => spec.id);
  const envVars = PROVIDER_SPECS.map((spec) => spec.keyEnvVar);

  assert.equal(new Set(ids).size, ids.length, 'duplicate provider id in the catalog');
  assert.equal(new Set(envVars).size, envVars.length, 'two providers share an env var');
});

test('catalog: aliases never shadow a real provider id', () => {
  const ids = new Set(PROVIDER_SPECS.map((spec) => spec.id));
  for (const spec of PROVIDER_SPECS) {
    for (const alias of spec.aliases ?? []) {
      assert.equal(ids.has(alias), false, `alias "${alias}" collides with a provider id`);
    }
  }
});

test('catalog: credit providers stay dark unless explicitly enabled', () => {
  const creditSpecs = PROVIDER_SPECS.filter((spec) => spec.tier === 'credit');
  assert.ok(creditSpecs.length > 0, 'the catalog must carry the credit-backed providers');

  for (const spec of creditSpecs) {
    assert.equal(isProviderEnabled(spec, {} as NodeJS.ProcessEnv), false);

    // Even with a key present, an un-opted-in host must not pool it.
    const pool = loadCredentialPool({ [spec.keyEnvVar]: 'key-value' } as NodeJS.ProcessEnv);
    assert.deepEqual(pool.getCandidates(spec.id), [], `${spec.id} must not be pooled by default`);

    const optedIn = loadCredentialPool({
      [spec.keyEnvVar]: 'key-value',
      [CREDIT_PROVIDERS_ENV]: '1',
    } as NodeJS.ProcessEnv);
    assert.equal(optedIn.getCandidates(spec.id).length, 1);
  }
});

test('catalog: free-tier providers are pooled without any opt-in', () => {
  for (const spec of PROVIDER_SPECS.filter((row) => row.tier === 'free')) {
    const pool = loadCredentialPool({ [spec.keyEnvVar]: 'key-value' } as NodeJS.ProcessEnv);
    assert.equal(pool.getCandidates(spec.id).length, 1, `${spec.id} must be pooled by default`);
  }
});

test('catalog: every enabled row has exactly one adapter', () => {
  const adapters = defaultAdapters({ [CREDIT_PROVIDERS_ENV]: '1' } as NodeJS.ProcessEnv);
  assert.equal(adapters.length, PROVIDER_SPECS.length);

  const disabled = defaultAdapters({} as NodeJS.ProcessEnv);
  assert.equal(
    disabled.length,
    PROVIDER_SPECS.filter((spec) => spec.tier === 'free').length,
    'a host without the opt-in must not build credit adapters',
  );
});

test('catalog: a placeholder base URL without its env var is reported, not silently called', () => {
  const cloudflare = PROVIDER_SPECS.find((spec) => spec.id === 'cloudflare');
  assert.ok(cloudflare);
  assert.equal(cloudflare.requiresEnv, 'CLOUDFLARE_ACCOUNT_ID');

  const [adapter] = defaultAdapters({} as NodeJS.ProcessEnv).filter(
    (candidate) => candidate.id === 'cloudflare',
  );
  assert.ok(adapter);
  return assert.rejects(
    () => adapter.listModels({ id: 'c1', provider: 'cloudflare', secret: 'secret' }),
    /CLOUDFLARE_ACCOUNT_ID/,
  );
});

/** Rows that publish a model list but no free flag to read: same invariants, one table. */
const NO_FREE_SIGNAL_ROWS = [
  { id: 'deeprelay', baseUrl: 'https://api.deeprelay.ai/v1', keyEnvVar: 'DEEPRELAY_KEYS' },
  { id: 'hiapi', baseUrl: 'https://api.hiapi.ai/v1', keyEnvVar: 'HIAPI_KEYS' },
] as const;

for (const row of NO_FREE_SIGNAL_ROWS) {
  test(`catalog: ${row.id} is a paid, opt-in row with no free signal`, () => {
    const spec = PROVIDER_SPECS.find((candidate) => candidate.id === row.id);
    assert.ok(spec);
    assert.equal(spec.tier, 'credit');
    assert.equal(spec.wire, 'openai');
    assert.equal(spec.baseUrl, row.baseUrl);
    assert.equal(spec.keyEnvVar, row.keyEnvVar);
    assert.equal(spec.freeRule.kind, 'unknown', `${row.id} publishes no free tier to read`);
  });

  test(`catalog: the ${row.id} adapter lists OpenAI-dialect models with no free claim`, async () => {
    const realFetch = globalThis.fetch;
    let seenUrl = '';
    // Stub before the adapter is built: `OpenAiCompatibleAdapter` captures `fetch` at
    // construction, so a stub installed afterwards would leave the real network in place.
    globalThis.fetch = (async (url: string | URL | Request) => {
      seenUrl = String(url);
      return new Response(
        JSON.stringify({ data: [{ id: 'some-model', context_length: 131072 }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const adapter = defaultAdapters({ [CREDIT_PROVIDERS_ENV]: '1' } as NodeJS.ProcessEnv).find(
        (candidate) => candidate.id === row.id,
      );
      assert.ok(adapter, `an opted-in host must build a ${row.id} adapter`);

      const models = await adapter.listModels({ id: 'c1', provider: row.id, secret: 'k' });
      assert.equal(seenUrl, `${row.baseUrl}/models`);
      assert.equal(models.length, 1);
      assert.equal(models[0]?.is_free, null, 'no free signal is null, never true');
      assert.equal(models[0]?.context_window, 131072);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}

/**
 * Ids harvested from the live catalogs of providers this gateway pools. Every one of
 * them is a real, non-chat model that a price-based or `all` free rule would otherwise
 * admit — `fastino/gliner2-pii` on NVIDIA answers 422 to a chat request, and the
 * `google/lyria-*` pair are music generators that OpenRouter prices at zero.
 */
const NON_CHAT_IDS_IN_LIVE_CATALOGS = [
  'fastino/gliner2-pii',
  'nvidia/embed-qa-4',
  'nvidia/llama-3.2-nv-embedqa-1b-v1',
  'nvidia/ai-synthetic-video-detector',
  'nvidia/nemotron-3.5-content-safety',
  'Qwen/Qwen3-Embedding-0.6B',
  'meta-llama/Llama-Guard-4-12B',
  'mistral/mistral-ocr-4',
  'scaledown/extract',
  'sentence-transformers/clip-ViT-B-32-multilingual-v1',
  'google/lyria-3-pro-preview',
  'google/lyria-3-clip-preview',
  // Speech and audio families, found leaking through a provider's `all` rule.
  'canopylabs/orpheus-arabic-saudi',
  'canopylabs/orpheus-v1-english',
  'whisper-large-v3-turbo',
  'whisper-large-v3',
  'voxtral-mini-tts-3',
  'voxtral-small-2507',
  'mistral-moderation-2603',
];

const CHAT_IDS_IN_LIVE_CATALOGS = [
  'deepseek-ai/deepseek-v4.1-flash',
  'recursive/flint-v1.1:free',
  'nvidia/nemotron-3.5-lightning',
];

test('catalog: even the loosest free rule never admits a non-chat model', () => {
  // `all` is the loosest rule in the catalog: it marks every row of a provider free.
  // If it can leak a non-chat id, so can pricing-zero, which is how the pool picked
  // `fastino/gliner2-pii` and broke chat completions with an upstream 422.
  for (const id of NON_CHAT_IDS_IN_LIVE_CATALOGS) {
    assert.equal(
      isFreeByRule({ kind: 'all' }, { id }),
      null,
      `${id} cannot serve a chat completion and must never be a free candidate`,
    );
  }

  for (const id of CHAT_IDS_IN_LIVE_CATALOGS) {
    assert.equal(isFreeByRule({ kind: 'all' }, { id }), true, `${id} is a chat model`);
  }
});
