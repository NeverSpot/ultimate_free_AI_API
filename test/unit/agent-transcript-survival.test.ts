import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NvidiaNimAdapter } from '../../src/providers/nvidia-nim';
import { TokenHarborAdapter } from '../../src/providers/tokenharbor';
import type { CanonicalRequest } from '../../src/core/types';
import type { Credential, ProviderAdapter } from '../../src/providers/types';

/**
 * An agent loop survives a provider switch only if the transcript survives the
 * adapter.
 *
 * Request messages carry `tool_calls` (assistant) and `tool_call_id` (`role: 'tool'`
 * results). A body built from `{role, content}` alone loses both, so the vendor sees
 * tool results that belong to no call — the model cannot tell which call a result
 * answers, and most OpenAI-dialect vendors reject the request outright. The same
 * applies in reverse: a tool call the vendor returns must reach the caller, or the
 * agent loop ends with prose where a call was expected.
 */
const TOOL_CALL = {
  id: 'call_1',
  type: 'function' as const,
  function: { name: 'get_weather', arguments: '{"city":"Pune"}' },
};

const TRANSCRIPT: CanonicalRequest['messages'] = [
  { role: 'user', content: 'Weather in Pune?' },
  { role: 'assistant', content: null, tool_calls: [TOOL_CALL] },
  { role: 'tool', content: '{"temp":31}', tool_call_id: 'call_1' },
];

interface AdapterCase {
  name: string;
  build: (fetchImpl: typeof fetch) => ProviderAdapter;
  credential: Credential;
}

const CASES: readonly AdapterCase[] = [
  {
    name: 'nvidia',
    build: (fetchImpl) => new NvidiaNimAdapter({ fetchImpl }),
    credential: { id: 'nv-cred', provider: 'nvidia', secret: 'nv-secret' },
  },
  {
    name: 'tokenharbor',
    build: (fetchImpl) => new TokenHarborAdapter({ fetchImpl }),
    credential: { id: 'th-cred', provider: 'tokenharbor', secret: 'th-secret' },
  },
];

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function textReply(): Response {
  return jsonResponse({
    id: 'chatcmpl-1',
    model: 'm',
    created: 1,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

function toolReply(): Response {
  return jsonResponse({
    id: 'chatcmpl-2',
    model: 'm',
    created: 1,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: null, tool_calls: [TOOL_CALL] },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

for (const testCase of CASES) {
  test(`${testCase.name}: the request body keeps the transcript's tool fields`, async () => {
    let seen: {
      messages?: Array<Record<string, unknown>>;
      tools?: unknown;
      tool_choice?: unknown;
    } = {};
    const adapter = testCase.build((async (_url: unknown, init?: RequestInit) => {
      seen = JSON.parse(String(init?.body)) as typeof seen;
      return textReply();
    }) as typeof fetch);

    await adapter.chat(
      {
        model: 'm',
        messages: TRANSCRIPT,
        tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }],
        tool_choice: 'auto',
      },
      testCase.credential,
    );

    assert.deepEqual(seen.messages?.[1]?.tool_calls, [TOOL_CALL]);
    assert.equal(seen.messages?.[2]?.tool_call_id, 'call_1');
    // Without these two the model is never told it may call anything, so it answers
    // in prose and the agent loop stalls with no error to show for it.
    assert.deepEqual(seen.tools, [
      { type: 'function', function: { name: 'get_weather', parameters: {} } },
    ]);
    assert.equal(seen.tool_choice, 'auto');
  });

  test(`${testCase.name}: a tool call the vendor returns is surfaced, not dropped`, async () => {
    const adapter = testCase.build((async () => toolReply()) as typeof fetch);

    const response = await adapter.chat(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
      testCase.credential,
    );

    assert.deepEqual(response.choices[0]?.message.tool_calls, [TOOL_CALL]);
    assert.equal(response.choices[0]?.finish_reason, 'tool_calls');
  });
}
