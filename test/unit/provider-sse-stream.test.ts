/**
 * provider-sse-stream.test.ts
 *
 * Hermetic tests for the shared OpenAI-dialect SSE reader (`streamOpenAiChat`).
 * No network: every test injects a fake `fetchImpl` that returns a `Response`
 * whose body is a `ReadableStream` built from a byte array, so read boundaries
 * are fully under the test's control.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CanonicalChunk } from '../../src/core/types';
import { ProviderError } from '../../src/core/errors';
import { OpenAiCompatibleAdapter } from '../../src/providers/openai-compatible';
import { streamOpenAiChat } from '../../src/providers/openai-sse';
import type { Credential } from '../../src/providers/types';

const encoder = new TextEncoder();

function bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

/** A content frame as an upstream would send it. */
function contentFrame(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** A chat-completion chunk body. */
function chunkBody(id: string, content: string, extra: Record<string, unknown> = {}): string {
  return contentFrame({
    id,
    model: 'test-model',
    created: 1_731_250_000,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
    ...extra,
  });
}

/**
 * Stream that hands out exactly one part per `read()`, so a frame can be split
 * across reads at byte offsets the test picks.
 */
function pullStream(parts: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const part = parts[index];
      index += 1;
      if (part === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(part);
    },
  });
}

/** Every part merged into one enqueue: one `read()` sees the whole body. */
function singleReadStream(parts: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return pullStream([merged]);
}

/** A response whose body never produces data: the stream simply never settles. */
function silentStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({});
}

function sseResponse(body: ReadableStream<Uint8Array> | null, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function fakeFetch(response: () => Response): typeof fetch {
  return (async () => response()) as typeof fetch;
}

async function collectChunks(iterable: AsyncIterable<CanonicalChunk>): Promise<CanonicalChunk[]> {
  const chunks: CanonicalChunk[] = [];
  for await (const chunk of iterable) {
    chunks.push(chunk);
  }
  return chunks;
}

function baseOptions(body: ReadableStream<Uint8Array>): Parameters<typeof streamOpenAiChat>[0] {
  return {
    url: 'https://upstream.test/v1/chat/completions',
    headers: { Authorization: 'Bearer secret' },
    body: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }], stream: true },
    fetchImpl: fakeFetch(() => sseResponse(body)),
    providerId: 'groq',
  };
}

test('sse: two frames in one read produce two chunks in order', async () => {
  const body = singleReadStream([
    bytes(`${chunkBody('chatcmpl-a', 'Hel')}${chunkBody('chatcmpl-a', 'lo')}data: [DONE]\n\n`),
  ]);

  const chunks = await collectChunks(streamOpenAiChat(baseOptions(body)));

  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]?.delta.content, 'Hel');
  assert.equal(chunks[1]?.delta.content, 'lo');
  assert.equal(chunks[0]?.id, 'chatcmpl-a');
  assert.equal(chunks[0]?.model, 'test-model');
  assert.equal(chunks[0]?.created, 1_731_250_000);
});

test('sse: a frame split across three reads yields exactly one chunk', async () => {
  const frame = bytes(chunkBody('chatcmpl-b', 'split'));
  const parts = [frame.slice(0, 7), frame.slice(7, 19), frame.slice(19)];

  const chunks = await collectChunks(streamOpenAiChat(baseOptions(pullStream(parts))));

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.delta.content, 'split');
});

test('sse: a frame split inside a multi-byte UTF-8 character reconstructs', async () => {
  const text = 'héllo 👋';
  const frame = bytes(chunkBody('chatcmpl-c', text));
  // 0xf0 is the lead byte of the four-byte emoji; splitting after it and again
  // two bytes later cuts one character across three reads.
  const emojiStart = frame.indexOf(0xf0);
  assert.ok(emojiStart > 0);
  const parts = [
    frame.slice(0, emojiStart + 1),
    frame.slice(emojiStart + 1, emojiStart + 3),
    frame.slice(emojiStart + 3),
  ];

  const chunks = await collectChunks(streamOpenAiChat(baseOptions(pullStream(parts))));

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.delta.content, text);
});

test('sse: data: [DONE] terminates iteration and yields no chunk', async () => {
  const body = singleReadStream([
    bytes(`${chunkBody('chatcmpl-d', 'one')}data: [DONE]\n\n${chunkBody('chatcmpl-d', 'ignored')}`),
  ]);

  const chunks = await collectChunks(streamOpenAiChat(baseOptions(body)));

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.delta.content, 'one');
});

test('sse: a ": keep-alive" comment line is ignored', async () => {
  const body = singleReadStream([
    bytes(`: keep-alive\n\n${chunkBody('chatcmpl-e', 'after-comment')}data: [DONE]\n\n`),
  ]);

  const chunks = await collectChunks(streamOpenAiChat(baseOptions(body)));

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.delta.content, 'after-comment');
});

test('sse: a usage-only frame yields no chunk but the next content frame does', async () => {
  const usageFrame = contentFrame({
    id: 'chatcmpl-f',
    model: 'test-model',
    created: 1_731_250_000,
    choices: [],
    usage: { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 },
  });
  const body = singleReadStream([
    bytes(`${usageFrame}${chunkBody('chatcmpl-f', 'text')}data: [DONE]\n\n`),
  ]);

  const chunks = await collectChunks(streamOpenAiChat(baseOptions(body)));

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.delta.content, 'text');
  assert.equal(chunks[0]?.usage, undefined);
});

test('sse: a non-2xx response classifies exactly like chat()', async () => {
  const errorBody = { error: { message: 'Invalid API Key', code: 'invalid_api_key' } };
  const makeResponse = (): Response =>
    new Response(JSON.stringify(errorBody), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });

  const credential: Credential = { id: 'cred-1', provider: 'groq', secret: 'secret-value' };
  const adapter = new OpenAiCompatibleAdapter({
    id: 'groq',
    baseUrl: 'https://upstream.test/v1',
    fetchImpl: fakeFetch(makeResponse),
  });

  let chatKind: string | undefined;
  await adapter
    .chat({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }] }, credential)
    .catch((error: unknown) => {
      chatKind = error instanceof ProviderError ? error.kind : 'not-a-provider-error';
    });

  await assert.rejects(
    () =>
      collectChunks(
        streamOpenAiChat({
          ...baseOptions(silentStream()),
          fetchImpl: fakeFetch(makeResponse),
        }),
      ),
    (error: unknown) =>
      error instanceof ProviderError && error.kind === chatKind && chatKind === 'auth',
  );
});

test('sse: a mid-stream error frame raises a classified ProviderError', async () => {
  const body = singleReadStream([
    bytes(`${chunkBody('chatcmpl-g', 'partial')}data: {"error":{"message":"boom"}}\n\n`),
  ]);

  const iterator = streamOpenAiChat(baseOptions(body))[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.done, false);
  assert.equal(first.value?.delta.content, 'partial');

  await assert.rejects(
    () => iterator.next(),
    (error: unknown) =>
      error instanceof ProviderError && error.kind === 'upstream' && error.status === 500,
  );
});

test('sse: aborting the signal mid-stream stops iteration as a 499 timeout', async () => {
  const controller = new AbortController();
  const body = singleReadStream([bytes(chunkBody('chatcmpl-h', 'first'))]);

  const iterator = streamOpenAiChat({
    ...baseOptions(body),
    signal: controller.signal,
  })[Symbol.asyncIterator]();

  const first = await iterator.next();
  assert.equal(first.value?.delta.content, 'first');

  controller.abort();

  await assert.rejects(
    () => iterator.next(),
    (error: unknown) =>
      error instanceof ProviderError && error.kind === 'timeout' && error.status === 499,
  );
});

test('sse: a stream that never sends a byte times out', async () => {
  const started = Date.now();

  await assert.rejects(
    () => collectChunks(streamOpenAiChat({ ...baseOptions(silentStream()), idleTimeoutMs: 20 })),
    (error: unknown) => error instanceof ProviderError && error.kind === 'timeout',
  );

  assert.ok(Date.now() - started < 5_000);
});

test('sse: the request is a JSON POST that accepts text/event-stream', async () => {
  let seenUrl = '';
  let seenInit: RequestInit | undefined;

  const body = singleReadStream([bytes(`${chunkBody('chatcmpl-i', 'ok')}data: [DONE]\n\n`)]);

  const chunks = await collectChunks(
    streamOpenAiChat({
      ...baseOptions(body),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(url);
        seenInit = init;
        return sseResponse(body);
      }) as typeof fetch,
    }),
  );

  assert.equal(chunks.length, 1);
  assert.equal(seenUrl, 'https://upstream.test/v1/chat/completions');
  assert.equal(seenInit?.method, 'POST');
  const headers = seenInit?.headers as Record<string, string>;
  assert.equal(headers.Accept, 'text/event-stream');
  assert.equal(headers['Content-Type'], 'application/json');
  assert.equal(headers.Authorization, 'Bearer secret');
  const sentBody = JSON.parse(String(seenInit?.body)) as { stream?: boolean };
  assert.equal(sentBody.stream, true);
});

test('sse: aborting between two chunks of one read batch delivers nothing further', async () => {
  const controller = new AbortController();
  // One read carries three frames: without a per-frame abort check the reader
  // would hand the caller the remaining tokens after they are already gone.
  const body = singleReadStream([
    bytes(
      `${chunkBody('chatcmpl-j', 'one')}${chunkBody('chatcmpl-j', 'two')}${chunkBody('chatcmpl-j', 'three')}`,
    ),
  ]);

  const iterator = streamOpenAiChat({
    ...baseOptions(body),
    signal: controller.signal,
  })[Symbol.asyncIterator]();

  const first = await iterator.next();
  assert.equal(first.value?.delta.content, 'one');

  controller.abort();

  await assert.rejects(
    () => iterator.next(),
    (error: unknown) =>
      error instanceof ProviderError && error.kind === 'timeout' && error.status === 499,
  );

  // The generator is done: no 'two' or 'three' may still be sitting in the queue.
  const afterAbort = await iterator.next();
  assert.equal(afterAbort.done, true);
});
