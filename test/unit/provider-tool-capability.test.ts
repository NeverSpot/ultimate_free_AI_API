import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OpenAiCompatibleAdapter,
  isToolCapableByRule,
} from '../../src/providers/openai-compatible';
import { clearFreeModelCache, resolveFreeCandidates } from '../../src/routing/free-model';
import { createProviderRegistry } from '../../src/providers/registry';
import { NvidiaNimAdapter } from '../../src/providers/nvidia-nim';
import { TokenHarborAdapter } from '../../src/providers/tokenharbor';
import type { Credential } from '../../src/providers/types';

/**
 * A tool-bearing request fails closed (`no_capable_model`, HTTP 424) unless the
 * adapter says a model can call tools. Only OpenRouter's wire carries that flag, so
 * before this rule every OpenAI-compatible provider — Groq, NVIDIA, Mistral — was
 * invisible to agent clients even though their models call tools fine.
 */
const GROQ_RULE = { kind: 'ids', ids: ['openai/gpt-oss-120b'] } as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const MODEL_LIST = {
  object: 'list',
  data: [
    { id: 'openai/gpt-oss-120b', object: 'model', created: 1, owned_by: 'groq' },
    { id: 'allam-2-7b', object: 'model', created: 1, owned_by: 'groq' },
  ],
};

function listingAdapter(): OpenAiCompatibleAdapter {
  return new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    freeRule: { kind: 'all' },
    toolsRule: GROQ_RULE,
    fetchImpl: (async () => jsonResponse(MODEL_LIST)) as typeof fetch,
  });
}

const credential: Credential = { id: 'groq-cred', provider: 'groq', secret: 'secret-value' };

test('isToolCapableByRule: listed ids are capable, everything else stays unknown', () => {
  assert.equal(isToolCapableByRule(GROQ_RULE, 'openai/gpt-oss-120b'), true);
  assert.equal(isToolCapableByRule(GROQ_RULE, 'allam-2-7b'), null);
  assert.equal(isToolCapableByRule({ kind: 'all' }, 'anything'), true);
  assert.equal(isToolCapableByRule({ kind: 'unknown' }, 'anything'), null);
  assert.equal(isToolCapableByRule(undefined, 'openai/gpt-oss-120b'), null);
});

test('openai-compatible: listModels marks curated tool models and leaves the rest unknown', async () => {
  const models = await listingAdapter().listModels(credential);

  const byId = new Map(models.map((model) => [model.id, model]));
  assert.equal(byId.get('openai/gpt-oss-120b')?.supports_tools, true);
  assert.equal(byId.get('allam-2-7b')?.supports_tools, null);
});

test('nvidia: listModels reads the same rule through the legacy adapter', async () => {
  const adapter = new NvidiaNimAdapter({
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    toolsRule: { kind: 'ids', ids: ['minimaxai/minimax-m3.1-flash'] },
    fetchImpl: (async () =>
      jsonResponse({
        object: 'list',
        data: [
          { id: 'minimaxai/minimax-m3.1-flash', object: 'model', created: 1, owned_by: 'nvidia' },
          {
            id: 'mistralai/mistral-large-4-1t-a52b',
            object: 'model',
            created: 1,
            owned_by: 'nvidia',
          },
        ],
      })) as typeof fetch,
  });

  const models = await adapter.listModels({ id: 'nv', provider: 'nvidia', secret: 's' });
  const byId = new Map(models.map((model) => [model.id, model]));
  assert.equal(byId.get('minimaxai/minimax-m3.1-flash')?.supports_tools, true);
  assert.equal(byId.get('mistralai/mistral-large-4-1t-a52b')?.supports_tools, null);
});

test('tokenharbor: the vendor-declared tool_call flag decides capability', async () => {
  const adapter = new TokenHarborAdapter({
    fetchImpl: (async () =>
      jsonResponse({
        object: 'list',
        data: [
          { id: 'deepseek-v4.1-flash:free', owned_by: 'tokenharbor', tool_call: true },
          { id: 'claude-sonnet-4.6', owned_by: 'tokenharbor', tool_call: true },
          { id: 'legacy-chat', owned_by: 'tokenharbor', tool_call: false },
          { id: 'silent-model', owned_by: 'tokenharbor' },
        ],
      })) as typeof fetch,
  });

  const models = await adapter.listModels({ id: 'th', provider: 'tokenharbor', secret: 's' });
  const byId = new Map(models.map((model) => [model.id, model]));
  assert.equal(byId.get('deepseek-v4.1-flash:free')?.supports_tools, true);
  assert.equal(byId.get('claude-sonnet-4.6')?.supports_tools, true);
  // No flag and an explicit false are both "not capable": only a positive declaration counts.
  assert.equal(byId.get('legacy-chat')?.supports_tools, null);
  assert.equal(byId.get('silent-model')?.supports_tools, null);
});

test('free-model: a tool request keeps a curated tool model instead of failing closed', async () => {
  clearFreeModelCache();
  const registry = createProviderRegistry([listingAdapter()]);

  const withTools = await resolveFreeCandidates(registry, [credential], { requireTools: true });
  assert.deepEqual(
    withTools.map((candidate) => candidate.modelId),
    ['openai/gpt-oss-120b'],
  );

  clearFreeModelCache();
  const withoutTools = await resolveFreeCandidates(registry, [credential], {});
  assert.deepEqual(withoutTools.map((candidate) => candidate.modelId).sort(), [
    'allam-2-7b',
    'openai/gpt-oss-120b',
  ]);
});
