/**
 * stream-pacing.test.ts
 *
 * Proves incremental delivery, not framing. The hermetic reader tests in
 * `provider-sse-stream.test.ts` hand every frame to the reader in one `read()`, so they can
 * prove that frames are parsed and ordered but never that the reader yields before the body
 * finishes — a reader that buffered the whole response would pass them too.
 *
 * This test therefore uses a real socket: `createMockUpstreamServer()` trickles one SSE frame
 * per pause (`config.slowClientMode`), the real `fetch` reads it, and `streamOpenAiChat` is
 * consumed with a timestamp per yielded chunk. If any layer buffered the whole body, every
 * chunk would arrive at the same instant and the first-to-last gap would collapse.
 *
 * Unit tier on purpose: no database, no outbound network, one loopback socket on port 0.
 */
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  buildStreamChunks,
  config,
  createMockUpstreamServer,
  credentialHits,
  defaultConfig,
} from '../../load/mock-upstream';
import type { CanonicalChunk } from '../../src/core/types';
import { streamOpenAiChat } from '../../src/providers/openai-sse';

/** The pause `load/mock-upstream.ts` takes between frames while `slowClientMode` is on. */
const MOCK_CHUNK_DELAY_MS = 100;

/** Room for scheduler jitter; a late timer can only widen the gap, never narrow it. */
const SLACK_FACTOR = 0.7;

const MODEL = 'gpt-4o-mini';

/**
 * Count the frames the mock emits that carry `choices`, derived from the fixture itself so a
 * change to `buildStreamChunks` cannot silently leave this test measuring nothing.
 */
function expectedChunkCount(model: string): number {
  return buildStreamChunks(model).filter((frame) => {
    const data = frame.slice('data: '.length).trim();
    if (data === '[DONE]') {
      return false;
    }
    return Array.isArray((JSON.parse(data) as { choices?: unknown }).choices);
  }).length;
}

/** Listen on an ephemeral loopback port and report the port the OS actually bound. */
async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string', 'server is not bound to a port');
  return address.port;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

describe('streamOpenAiChat: delivery is incremental', () => {
  let server: Server | undefined;
  let baseUrl = '';

  before(async () => {
    config.latencyMs = 0; // pacing is the only delay under measurement
    config.slowClientMode = true;
    server = createMockUpstreamServer();
    baseUrl = `http://127.0.0.1:${await listen(server)}`;
  });

  after(async () => {
    if (server !== undefined) {
      await close(server);
    }
    // mock-upstream.test.ts shares this singleton; never leak pacing into it.
    Object.assign(config, defaultConfig);
    credentialHits.delete('pacing-test-key');
  });

  it('yields each frame as it arrives instead of after the body completes', async (t) => {
    const expected = expectedChunkCount(MODEL);
    assert.ok(
      expected >= 2,
      `fixture must emit at least two frames to measure a gap, got ${expected}`,
    );

    const chunks: CanonicalChunk[] = [];
    const timestamps: number[] = [];
    const requestedAt = performance.now();

    for await (const chunk of streamOpenAiChat({
      url: `${baseUrl}/v1/chat/completions`,
      headers: { Authorization: 'Bearer pacing-test-key' },
      body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true },
      fetchImpl: fetch,
      providerId: 'mock',
    })) {
      timestamps.push(performance.now());
      chunks.push(chunk);
    }

    assert.equal(
      chunks.length,
      expected,
      'one yielded chunk per upstream content frame, and no phantom chunks',
    );

    for (let index = 1; index < timestamps.length; index += 1) {
      const previous = timestamps[index - 1] ?? 0;
      const current = timestamps[index] ?? 0;
      assert.ok(current >= previous, `chunk ${index} arrived before chunk ${index - 1}`);
    }

    const first = timestamps[0] ?? 0;
    const last = timestamps[timestamps.length - 1] ?? 0;
    const gap = last - first;
    const minimum = (expected - 1) * SLACK_FACTOR * MOCK_CHUNK_DELAY_MS;

    // Recorded so docs/verification.md can quote a real measurement from a normal run.
    t.diagnostic(
      `${chunks.length} chunks; first at ${(first - requestedAt).toFixed(1)}ms, ` +
        `last at ${(last - requestedAt).toFixed(1)}ms, gap ${gap.toFixed(1)}ms ` +
        `(minimum ${minimum}ms)`,
    );

    assert.ok(
      gap >= minimum,
      `first-to-last chunk gap was ${gap.toFixed(1)}ms, expected at least ${minimum}ms: ` +
        'the response was buffered instead of streamed',
    );

    assert.deepEqual(
      chunks.map((chunk) => chunk.delta.content),
      ['Hello', ' world', null],
      'frames are yielded in upstream order',
    );
    assert.equal(chunks[0]?.delta.role, 'assistant', 'the first frame keeps its role delta');
    assert.deepEqual(
      chunks.map((chunk) => chunk.finish_reason),
      [null, null, 'stop'],
      'finish_reason advances monotonically and lands on the final frame',
    );
  });
});
