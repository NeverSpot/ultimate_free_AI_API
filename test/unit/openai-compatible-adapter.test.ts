import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpenAiCompatibleAdapter, isFreeByRule } from '../../src/providers/openai-compatible';
import type { Credential } from '../../src/providers/types';
import type { CanonicalChunk, CanonicalRequest, ToolCall } from '../../src/core/types';
import { ProviderError } from '../../src/core/errors';
import { mapChatFinishReason, mapStreamFinishReason } from '../../src/providers/openai-sse';

const BASE_URL = 'https://api.groq.com/openai/v1';
const cred: Credential = { id: 'cred-1', provider: 'groq', secret: 'secret-value' };

function makeReq(overrides: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return { model: 'llama-3.3-70b', messages: [{ role: 'user', content: 'Hello' }], ...overrides };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('openai-compatible: chat maps the canonical request onto /chat/completions', async () => {
  let seenUrl = '';
  let seenHeaders: Record<string, string> | undefined;
  let seenBody: unknown;

  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: BASE_URL,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenHeaders = init?.headers as Record<string, string>;
      seenBody = JSON.parse(String(init?.body)) as unknown;
      return jsonResponse({
        id: 'chatcmpl-1',
        model: 'llama-3.3-70b',
        created: 1_731_250_000,
        choices: [
          { index: 0, message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      });
    }) as typeof fetch,
  });

  const result = await adapter.chat(makeReq(), cred);

  assert.equal(seenUrl, `${BASE_URL}/chat/completions`);
  assert.equal((seenHeaders as Record<string, string>).Authorization, 'Bearer secret-value');
  assert.deepEqual((seenBody as { messages: unknown }).messages, [
    { role: 'user', content: 'Hello' },
  ]);
  assert.equal(result.choices[0]?.message.content, 'Hi');
  assert.equal(result.choices[0]?.finish_reason, 'stop');
  assert.equal(result.usage.total_tokens, 6);
  assert.equal(result.usage.estimated, false);
});

test('openai-compatible: a 401 is an auth failure, not a caller error', async () => {
  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: BASE_URL,
    fetchImpl: (async () =>
      jsonResponse(
        { error: { message: 'Invalid API Key', code: 'invalid_api_key' } },
        401,
      )) as typeof fetch,
  });

  await assert.rejects(
    () => adapter.chat(makeReq(), cred),
    (error: unknown) => error instanceof ProviderError && error.kind === 'auth',
  );
});

test('openai-compatible: a 402 on a credit provider fails the credential over', async () => {
  const adapter = new OpenAiCompatibleAdapter({
    id: 'together',
    baseUrl: 'https://api.together.xyz/v1',
    fetchImpl: (async () =>
      jsonResponse({ error: { message: 'credit balance is zero' } }, 402)) as typeof fetch,
  });

  await assert.rejects(
    () => adapter.chat(makeReq(), cred),
    (error: unknown) => error instanceof ProviderError && error.kind === 'auth',
  );
});

test('openai-compatible: missing configuration fails loudly instead of calling upstream', async () => {
  let called = false;
  const adapter = new OpenAiCompatibleAdapter({
    id: 'cloudflare',
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts//ai/v1',
    unavailableReason: 'CLOUDFLARE_ACCOUNT_ID is not set',
    fetchImpl: (async () => {
      called = true;
      return jsonResponse({});
    }) as typeof fetch,
  });

  await assert.rejects(
    () => adapter.listModels(cred),
    (error: unknown) => error instanceof ProviderError && error.kind === 'auth',
  );
  assert.equal(called, false);
});

test('openai-compatible: listModels applies the provider free rule', async () => {
  const models = [
    { id: 'glm-4.7-flash', context_length: 200_000 },
    { id: 'glm-4.6', context_length: 200_000 },
    { id: 'glm-4.5-flash', context_length: 128_000 },
  ];

  const adapter = new OpenAiCompatibleAdapter({
    id: 'zai',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    freeRule: { kind: 'id-includes', value: 'flash' },
    fetchImpl: (async () => jsonResponse({ data: models })) as typeof fetch,
  });

  const listed = await adapter.listModels(cred);

  assert.deepEqual(
    listed.map((model) => [model.id, model.is_free]),
    [
      ['glm-4.7-flash', true],
      ['glm-4.6', null],
      ['glm-4.5-flash', true],
    ],
  );
  assert.equal(listed[0]?.provider, 'zai');
  assert.equal(listed[0]?.context_window, 200_000);
});

test('free-rule: unknown reports no evidence rather than "paid"', () => {
  assert.equal(isFreeByRule({ kind: 'unknown' }, { id: 'anything' }), null);
  assert.equal(isFreeByRule({ kind: 'all' }, { id: 'anything' }), true);
  assert.equal(isFreeByRule({ kind: 'suffix', suffix: ':free' }, { id: 'x:free' }), true);
  assert.equal(isFreeByRule({ kind: 'suffix', suffix: ':free' }, { id: 'x' }), null);
  assert.equal(
    isFreeByRule({ kind: 'id-prefix', prefixes: ['gemini-2.5-flash'] }, { id: 'gemini-2.5-pro' }),
    null,
  );
  assert.equal(
    isFreeByRule({ kind: 'pricing-zero' }, { id: 'a', pricing: { prompt: '0', completion: '0' } }),
    true,
  );
  assert.equal(
    isFreeByRule(
      { kind: 'pricing-zero' },
      { id: 'a', pricing: { prompt: '0.5', completion: '0' } },
    ),
    null,
  );
});

// --- streaming -------------------------------------------------------------

/** One upstream chunk as an SSE frame. */
function streamFrame(
  id: string,
  delta: Record<string, unknown>,
  finishReason: string | null,
): string {
  return `data: ${JSON.stringify({
    id,
    model: 'llama-3.3-70b',
    created: 1_731_250_000,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function sseResponse(frames: string, status = 200): Response {
  return new Response(frames, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

/** Two content frames then `[DONE]`: enough to prove chunks flow through the adapter. */
const STREAM_BODY = `${streamFrame('chatcmpl-s1', { role: 'assistant', content: '' }, null)}${streamFrame(
  'chatcmpl-s1',
  { content: 'Hi' },
  'stop',
)}data: [DONE]\n\n`;

async function collectChunks(iterable: AsyncIterable<CanonicalChunk>): Promise<CanonicalChunk[]> {
  const chunks: CanonicalChunk[] = [];
  for await (const chunk of iterable) {
    chunks.push(chunk);
  }
  return chunks;
}

test('openai-compatible: stream() reports streaming support and yields canonical chunks', async () => {
  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: BASE_URL,
    fetchImpl: (async () => sseResponse(STREAM_BODY)) as typeof fetch,
  });

  assert.equal(adapter.supportsStreaming, true);

  const chunks = await collectChunks(adapter.stream(makeReq(), cred));

  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]?.id, 'chatcmpl-s1');
  assert.equal(chunks[0]?.model, 'llama-3.3-70b');
  assert.equal(chunks[0]?.delta.role, 'assistant');
  // Streaming keeps an absent finish_reason null: it marks a non-final chunk.
  assert.equal(chunks[0]?.finish_reason, null);
  assert.equal(chunks[1]?.delta.content, 'Hi');
  assert.equal(chunks[1]?.finish_reason, 'stop');
});

test('openai-compatible: stream() posts the chat body with stream_options for usage', async () => {
  const seen: Array<{
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }> = [];

  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: BASE_URL,
    extraHeaders: { 'X-Title': 'gateway' },
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return sseResponse(STREAM_BODY);
    }) as typeof fetch,
  });

  await collectChunks(adapter.stream(makeReq(), cred));

  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.url, `${BASE_URL}/chat/completions`);
  assert.equal(seen[0]?.headers.Authorization, 'Bearer secret-value');
  assert.equal(seen[0]?.headers['X-Title'], 'gateway');
  assert.equal(seen[0]?.body.stream, true);
  assert.deepEqual(seen[0]?.body.stream_options, { include_usage: true });
  assert.deepEqual(seen[0]?.body.messages, [{ role: 'user', content: 'Hello' }]);
  assert.equal(seen[0]?.body.model, 'llama-3.3-70b');
});

test('openai-compatible: a 400 naming stream_options retries once without the field', async () => {
  const seen: Array<Record<string, unknown>> = [];

  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: BASE_URL,
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (seen.length === 1) {
        return jsonResponse(
          {
            error: {
              message: 'Unrecognized request argument supplied: stream_options',
              type: 'invalid_request_error',
            },
          },
          400,
        );
      }
      return sseResponse(STREAM_BODY);
    }) as typeof fetch,
  });

  const chunks = await collectChunks(adapter.stream(makeReq(), cred));

  assert.equal(chunks.length, 2);
  assert.equal(chunks[1]?.delta.content, 'Hi');
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0]?.stream_options, { include_usage: true });
  assert.equal('stream_options' in (seen[1] as Record<string, unknown>), false);
  assert.equal(seen[1]?.stream, true);

  // Only the field itself moves: the retried body is otherwise the same body.
  const { stream_options: dropped, ...firstWithout } = seen[0] as Record<string, unknown>;
  assert.equal(dropped !== undefined, true);
  assert.deepEqual(seen[1], firstWithout);
});

test('openai-compatible: a second stream_options 400 is not retried again', async () => {
  let calls = 0;

  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: BASE_URL,
    fetchImpl: (async () => {
      calls += 1;
      return jsonResponse({ error: { message: 'unknown field: stream_options' } }, 400);
    }) as typeof fetch,
  });

  await assert.rejects(
    () => collectChunks(adapter.stream(makeReq(), cred)),
    (error: unknown) => error instanceof ProviderError && error.status === 400,
  );
  assert.equal(calls, 2);
});

test('openai-compatible: a 400 unrelated to stream_options does not retry', async () => {
  let calls = 0;

  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: BASE_URL,
    fetchImpl: (async () => {
      calls += 1;
      return jsonResponse(
        { error: { message: 'The model `llama-9` does not exist', type: 'invalid_request_error' } },
        400,
      );
    }) as typeof fetch,
  });

  await assert.rejects(
    () => collectChunks(adapter.stream(makeReq(), cred)),
    (error: unknown) =>
      error instanceof ProviderError &&
      error.status === 400 &&
      error.message === 'The model `llama-9` does not exist',
  );
  assert.equal(calls, 1);
});

test('openai-compatible: a 400 naming include_usage retries once without the field', async () => {
  // Some providers reject the nested option rather than the field itself.
  const seen: Array<Record<string, unknown>> = [];

  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: BASE_URL,
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (seen.length === 1) {
        return jsonResponse(
          { error: { message: 'Invalid parameter: include_usage is not supported' } },
          400,
        );
      }
      return sseResponse(STREAM_BODY);
    }) as typeof fetch,
  });

  const chunks = await collectChunks(adapter.stream(makeReq(), cred));

  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0]?.stream_options, { include_usage: true });
  assert.equal('stream_options' in (seen[1] as Record<string, unknown>), false);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[1]?.delta.content, 'Hi');
});

test('openai-compatible: stream() rejects a 200 JSON body as an upstream 502', async () => {
  // A provider that ignores `stream: true` answers a whole completion; treating it
  // as an empty stream would report an empty assistant message as a success.
  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: BASE_URL,
    fetchImpl: (async () =>
      jsonResponse({
        id: 'chatcmpl-json',
        model: 'llama-3.3-70b',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' },
        ],
      })) as typeof fetch,
  });

  await assert.rejects(
    () => collectChunks(adapter.stream(makeReq(), cred)),
    (error: unknown) =>
      error instanceof ProviderError &&
      error.kind === 'upstream' &&
      error.status === 502 &&
      error.message === 'Upstream did not return an event stream',
  );
});

test('finish-reason mappers: streaming keeps an absent reason null, chat calls it an error', () => {
  assert.equal(mapStreamFinishReason(undefined), null);
  assert.equal(mapStreamFinishReason(null), null);
  assert.equal(mapStreamFinishReason('stop'), 'stop');
  assert.equal(mapStreamFinishReason('length'), 'length');
  assert.equal(mapStreamFinishReason('content_filter'), 'content_filter');
  assert.equal(mapStreamFinishReason('tool_calls'), 'tool_calls');
  assert.equal(mapStreamFinishReason('made_up_reason'), 'error');

  assert.equal(mapChatFinishReason(undefined), 'error');
  assert.equal(mapChatFinishReason(null), 'error');
  assert.equal(mapChatFinishReason('stop'), 'stop');
  assert.equal(mapChatFinishReason('length'), 'length');
  assert.equal(mapChatFinishReason('content_filter'), 'content_filter');
  assert.equal(mapChatFinishReason('tool_calls'), 'tool_calls');
  assert.equal(mapChatFinishReason('made_up_reason'), 'error');
});

const TOOLS_FIXTURE = [
  {
    type: 'function',
    function: {
      name: 'get_city',
      description: 'Return a capital',
      parameters: { type: 'object', properties: {} },
    },
  },
];

const TOOL_CALL_FIXTURE: ToolCall[] = [
  {
    id: 'call_1',
    type: 'function',
    function: { name: 'get_city', arguments: '{"country":"India"}' },
  },
];

test('openai-compatible: request forwards tools and preserves tool messages', async () => {
  let seenBody: Record<string, unknown> = {};
  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: BASE_URL,
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        id: 'chatcmpl-tools',
        model: 'llama-3.3-70b',
        created: 1,
        choices: [
          { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
        ],
      });
    }) as unknown as typeof fetch,
  });

  await adapter.chat(
    makeReq({
      tools: TOOLS_FIXTURE,
      tool_choice: 'auto',
      messages: [
        { role: 'user', content: 'capital of India?' },
        { role: 'assistant', content: null, tool_calls: TOOL_CALL_FIXTURE },
        { role: 'tool', content: 'New Delhi', tool_call_id: 'call_1' },
      ],
    }),
    cred,
  );

  assert.deepEqual(seenBody.tools, TOOLS_FIXTURE);
  assert.equal(seenBody.tool_choice, 'auto');
  const messages = seenBody.messages as Array<Record<string, unknown>>;
  // The regression this guards: flattening to {role, content} would drop both of these.
  assert.ok(messages[1]?.tool_calls !== undefined, 'assistant tool_calls must survive');
  assert.equal(messages[2]?.role, 'tool');
  assert.equal(messages[2]?.tool_call_id, 'call_1');
  assert.equal(messages[2]?.content, 'New Delhi');
});

test('openai-compatible: response surfaces tool_calls and the tool_calls finish reason', async () => {
  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: BASE_URL,
    fetchImpl: (async () =>
      jsonResponse({
        id: 'chatcmpl-2',
        model: 'llama-3.3-70b',
        created: 1,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: null, tool_calls: TOOL_CALL_FIXTURE },
            finish_reason: 'tool_calls',
          },
        ],
      })) as unknown as typeof fetch,
  });

  const result = await adapter.chat(makeReq(), cred);
  const choice = result.choices[0]!;
  assert.equal(choice.finish_reason, 'tool_calls');
  assert.equal(choice.message.tool_calls?.[0]?.function.name, 'get_city');
  assert.equal(choice.message.tool_calls?.[0]?.function.arguments, '{"country":"India"}');
});
