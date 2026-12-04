import { newRequestId } from '../core/ids';
import type { CanonicalChunk, CanonicalDelta, FinishReason, Role, Usage } from '../core/types';
import { ProviderError } from '../core/errors';
import { ERROR_PROFILES, classifyStatus, parseErrorBody } from '../resilience/classify';

/**
 * Shared reader for the OpenAI `/chat/completions` SSE dialect.
 *
 * Every adapter that speaks this dialect differs only in host, headers and request
 * body, so the transport, framing, chunk mapping and error classification live here
 * once. Adapters keep ownership of what they send; this module owns what comes back.
 *
 * The reader is deliberately a plain async generator over the injected `fetchImpl`:
 * it touches no global state, which is what makes it testable without a network and
 * what lets the pacing proof drive it directly.
 */

/** How long one body read may go without data before the stream is declared stalled. */
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

/** Status the gateway uses for "the caller hung up" everywhere else (execute, mock). */
const CLIENT_ABORT_STATUS = 499;

/** Status used when an upstream stream simply stops producing bytes. */
const IDLE_TIMEOUT_STATUS = 504;

/** Status used when a 2xx body turns out not to be an event stream at all. */
const NOT_A_STREAM_STATUS = 502;

const STREAM_REQUEST_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  Accept: 'text/event-stream',
};

export interface OpenAiSseOptions {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  fetchImpl: typeof fetch;
  providerId: string;
  signal?: AbortSignal;
  /** Default 60_000 ms, per the streaming spec. */
  idleTimeoutMs?: number;
  /** Default `Math.floor(Date.now() / 1000)`, matching `chat()`. */
  nowSeconds?: () => number;
  /** Default `newRequestId`; used only when a frame carries no id of its own. */
  requestId?: () => string;
}

interface StreamDelta {
  role?: string;
  content?: string | null;
  /** Partial, index-keyed fragments forwarded exactly as the vendor sent them. */
  tool_calls?: unknown[];
}

interface StreamChoice {
  delta?: StreamDelta;
  finish_reason?: string | null;
}

interface StreamUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

interface StreamFrame {
  id?: string;
  model?: string;
  created?: number;
  choices?: StreamChoice[];
  usage?: StreamUsage;
  error?: unknown;
}

/** One `reader.read()` result. Local because the DOM lib is absent and Node's alias is unexported. */
type StreamReadResult<T> = { done: false; value: T } | { done: true; value?: T | undefined };

/** A blank line separates frames; upstreams mix CRLF, LF and bare CR. */
const FRAME_SEPARATOR = /\r\n\r\n|\n\n|\r\r/;

function defaultNowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * Read `aborted` through a call: TypeScript narrows `signal.aborted` to the false branch
 * after the generator's pre-flight check and cannot see that an abort can land while the
 * generator is suspended at a `yield`, so a direct `=== true` there fails to compile.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortError(providerId: string, cause?: unknown): ProviderError {
  return new ProviderError('timeout', 'Client disconnected', {
    status: CLIENT_ABORT_STATUS,
    provider: providerId,
    cause,
  });
}

function idleError(idleTimeoutMs: number, providerId: string): ProviderError {
  return new ProviderError('timeout', `Upstream stream idle for ${idleTimeoutMs}ms`, {
    status: IDLE_TIMEOUT_STATUS,
    provider: providerId,
  });
}

/**
 * A 2xx that is not an event stream: an HTML interstitial, or a provider that ignored
 * `stream: true` and answered one JSON completion. Both would otherwise read as a
 * stream with no frames and finish as an empty, "successful" completion.
 */
function nonEventStreamError(providerId: string): ProviderError {
  return new ProviderError('upstream', 'Upstream did not return an event stream', {
    status: NOT_A_STREAM_STATUS,
    provider: providerId,
  });
}

/**
 * Turn an upstream error status plus body into the same `ProviderError` kinds `chat()`
 * produces: same parser, same classifier, same per-provider profile.
 *
 * Bounded and pure apart from the clock default inside `classifyStatus`; the raw body
 * never reaches a caller.
 */
export function classifyStreamFailure(
  status: number,
  text: string,
  headers: Headers,
  providerId: string,
): ProviderError {
  const parsed = parseErrorBody(status, text);
  return classifyStatus(status, parsed, headers, {
    provider: providerId,
    profile: ERROR_PROFILES[providerId],
  });
}

/**
 * A mid-stream `{"error": ...}` frame carries no HTTP status, so recover the most
 * specific one available and fall back to a generic upstream failure (500).
 */
function frameErrorStatus(error: unknown, fallback: number): number {
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    for (const key of ['status', 'code'] as const) {
      const value = record[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 400) {
        return value;
      }
    }
  }
  return fallback >= 400 ? fallback : 500;
}

/**
 * Map an upstream `finish_reason` for one streamed frame.
 *
 * An absent reason is not a failure in a stream: every chunk but the last omits it,
 * so `null` survives and means "not finished yet".
 */
export function mapStreamFinishReason(reason: string | null | undefined): FinishReason | null {
  switch (reason) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    case 'tool_calls':
      return 'tool_calls';
    case null:
    case undefined:
      return null;
    default:
      return 'error';
  }
}

/**
 * The non-streaming reading of the same field, shared with the adapters so the two
 * paths cannot drift: a finished completion with no `finish_reason` is malformed, so
 * an absent or unknown value is `error`, exactly as `chat()` has always reported it.
 */
export function mapChatFinishReason(reason: string | null | undefined): FinishReason {
  return mapStreamFinishReason(reason) ?? 'error';
}

function mapRole(role: string | undefined): Role | undefined {
  return role === 'system' || role === 'user' || role === 'assistant' || role === 'tool'
    ? role
    : undefined;
}

/** Same mapping `chat()` applies wherever a frame does carry usage. */
function mapUsage(usage: StreamUsage): Usage {
  const promptTokens = usage.prompt_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: usage.total_tokens ?? promptTokens + completionTokens,
    estimated: false,
  };
}

/** Concatenate the `data:` lines of one frame; comments and other fields are ignored. */
function frameData(frame: string): string | undefined {
  let data: string | undefined;
  for (const line of frame.split(/\r\n|\n|\r/)) {
    if (!line.startsWith('data:')) {
      continue;
    }
    const value = line.slice('data:'.length).replace(/^ /, '');
    data = data === undefined ? value : `${data}\n${value}`;
  }
  return data;
}

/** Split every complete frame off the buffer, keeping the unterminated tail. */
function takeFrames(buffer: string): { frames: string[]; rest: string } {
  const frames: string[] = [];
  let rest = buffer;
  for (;;) {
    const match = FRAME_SEPARATOR.exec(rest);
    if (match === null) {
      return { frames, rest };
    }
    frames.push(rest.slice(0, match.index));
    rest = rest.slice(match.index + match[0].length);
  }
}

interface ReadGuard {
  idleTimeoutMs: number;
  providerId: string;
  signal?: AbortSignal;
}

/**
 * One body read, bounded by the idle timeout and interruptible by the caller's signal.
 *
 * `fetch` does not guarantee a prompt rejection when its body stalls, so the timer is
 * what keeps a dead upstream from pinning a request open forever.
 */
function readGuarded(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  guard: ReadGuard,
): Promise<StreamReadResult<Uint8Array>> {
  return new Promise<StreamReadResult<Uint8Array>>((resolve, reject) => {
    let settled = false;

    const finish = (settle: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      guard.signal?.removeEventListener('abort', onAbort);
      settle();
    };

    const onAbort = (): void => {
      finish(() => reject(abortError(guard.providerId)));
    };

    const timer = setTimeout(() => {
      finish(() => reject(idleError(guard.idleTimeoutMs, guard.providerId)));
    }, guard.idleTimeoutMs);

    if (guard.signal?.aborted === true) {
      onAbort();
      return;
    }
    guard.signal?.addEventListener('abort', onAbort, { once: true });

    reader.read().then(
      (result) => {
        finish(() => resolve(result));
      },
      (error: unknown) => {
        finish(() => reject(error));
      },
    );
  });
}

/** Normalise whatever a read rejects with into a classified failure. */
function asStreamReadError(
  error: unknown,
  providerId: string,
  signal?: AbortSignal,
): ProviderError {
  if (error instanceof ProviderError) {
    return error;
  }
  if (signal?.aborted === true || isAbortError(error)) {
    return abortError(providerId, error);
  }
  return new ProviderError('upstream', 'Stream read failed', {
    provider: providerId,
    cause: error,
  });
}

/**
 * Send the request and hand back an ok response, or throw the classified failure.
 *
 * A transport error is rethrown untouched (an abort becomes the 499 timeout), exactly
 * as `chat()` behaves, so `execute` classifies it the same way it does today.
 */
async function openStream(opts: OpenAiSseOptions): Promise<Response> {
  let response: Response;
  try {
    response = await opts.fetchImpl(opts.url, {
      method: 'POST',
      headers: { ...STREAM_REQUEST_HEADERS, ...opts.headers },
      body: JSON.stringify(opts.body),
      signal: opts.signal,
    });
  } catch (error) {
    if (opts.signal?.aborted === true || isAbortError(error)) {
      throw abortError(opts.providerId, error);
    }
    throw error;
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw classifyStreamFailure(response.status, text, response.headers, opts.providerId);
  }

  // The request asked for `text/event-stream`, so any other content type on a 2xx is
  // evidence the upstream answered something else. Only evidence when present: some
  // providers omit the header and stream correctly, so its absence proves nothing.
  const contentType = response.headers.get('content-type');
  if (contentType !== null && !contentType.toLowerCase().includes('text/event-stream')) {
    await response.body?.cancel().catch(() => undefined);
    throw nonEventStreamError(opts.providerId);
  }

  return response;
}

/**
 * Stream a chat completion, yielding canonical chunks as upstream frames arrive.
 *
 * Frames without `choices` (usage-only keep-alives) produce nothing on purpose:
 * inventing a chunk for them would give the client a content-free delta it never
 * asked for, and the SSE layer already treats the first chunk as the commit point.
 */
export async function* streamOpenAiChat(opts: OpenAiSseOptions): AsyncIterable<CanonicalChunk> {
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const nowSeconds = opts.nowSeconds ?? defaultNowSeconds;
  const makeId = opts.requestId ?? newRequestId;
  const providerId = opts.providerId;

  if (opts.signal?.aborted === true) {
    throw abortError(providerId);
  }

  const response = await openStream(opts);
  const body = response.body;
  if (body === null) {
    throw new ProviderError('upstream', 'Streaming response has no body', {
      status: response.status,
      provider: providerId,
    });
  }

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let finished = false;
  let fallbackId: string | undefined;
  /** The finish chunk waiting for a usage trailer; see the hold below. */
  let pending: CanonicalChunk | undefined;
  /** Whether any `data:` line arrived: a 2xx with none was never an event stream. */
  let sawDataFrame = false;

  try {
    while (!finished) {
      let result: StreamReadResult<Uint8Array>;
      try {
        result = await readGuarded(reader, { idleTimeoutMs, providerId, signal: opts.signal });
      } catch (error) {
        throw asStreamReadError(error, providerId, opts.signal);
      }

      buffer += result.done ? decoder.decode() : decoder.decode(result.value, { stream: true });

      const split = takeFrames(buffer);
      buffer = split.rest;
      if (result.done) {
        // A stream that ends without a blank line still delivered its last frame.
        if (buffer.trim() !== '') {
          split.frames.push(buffer);
        }
        buffer = '';
      }

      for (const frame of split.frames) {
        // One read commonly carries several tokens; a disconnect must not deliver
        // the frames already sitting in the buffer after the caller is gone.
        // `isAborted` is used rather than a direct comparison because TypeScript
        // remembers the false branch of the pre-flight check and cannot see that an
        // abort can land while the generator is suspended at a `yield`.
        if (isAborted(opts.signal)) {
          throw abortError(providerId);
        }

        const data = frameData(frame);
        if (data === undefined || data.trim() === '') {
          continue;
        }
        sawDataFrame = true;
        if (data.trim() === '[DONE]') {
          finished = true;
          break;
        }

        let payload: StreamFrame;
        try {
          payload = JSON.parse(data) as StreamFrame;
        } catch {
          throw new ProviderError('upstream', 'Invalid JSON in stream frame', {
            status: response.status,
            provider: providerId,
          });
        }

        // Gateways commonly serialise an optional field as `null`; presence alone is
        // not a failure, only a non-null error is.
        if (payload.error !== undefined && payload.error !== null) {
          throw classifyStreamFailure(
            frameErrorStatus(payload.error, response.status),
            JSON.stringify({ error: payload.error }),
            response.headers,
            providerId,
          );
        }

        // `usage: null` is a common way to say "not included"; treat it as absent.
        const usage =
          payload.usage !== undefined && payload.usage !== null
            ? mapUsage(payload.usage)
            : undefined;

        const choice = payload.choices?.[0];
        if (choice === undefined) {
          // The usage trailer carries no choices, so it produces no chunk of its own:
          // its counts belong to the final chunk still being held. With nothing held
          // there is nothing to attach them to, and inventing a chunk would hand the
          // caller a content-free delta it never asked for.
          if (usage !== undefined && pending !== undefined) {
            pending.usage = usage;
          }
          continue;
        }

        let id = payload.id;
        if (typeof id !== 'string' || id === '') {
          fallbackId ??= makeId();
          id = fallbackId;
        }

        const delta: CanonicalDelta = { content: choice.delta?.content ?? null };
        // Decision: forward verbatim. Upstream splits the arguments JSON across frames,
        // keyed by index, and OpenAI clients accumulate it themselves; reassembling here
        // would only risk corrupting it.
        if (choice.delta?.tool_calls !== undefined) {
          delta.tool_calls = choice.delta.tool_calls;
        }
        const role = mapRole(choice.delta?.role);
        if (role !== undefined) {
          delta.role = role;
        }

        const chunk: CanonicalChunk = {
          id,
          model: typeof payload.model === 'string' ? payload.model : '',
          created: typeof payload.created === 'number' ? payload.created : nowSeconds(),
          delta,
          finish_reason: mapStreamFinishReason(choice.finish_reason),
        };
        if (usage !== undefined) {
          chunk.usage = usage;
        }

        if (chunk.finish_reason !== null) {
          // Hold the final chunk instead of yielding it: the frame that follows a
          // finish_reason commonly carries the usage counts, and attaching them here
          // is what lets the ledger record real tokens rather than zeros. Only this
          // chunk is delayed; every content chunk still leaves as it arrives.
          if (pending !== undefined) {
            yield pending;
          }
          pending = chunk;
          continue;
        }

        yield chunk;
      }

      if (finished || result.done) {
        // An abort that lands while the final chunk is held wins: the caller hung up,
        // so they get the 499 and never a chunk after they are gone.
        if (isAborted(opts.signal)) {
          throw abortError(providerId);
        }
        if (pending !== undefined) {
          const finalChunk = pending;
          pending = undefined;
          yield finalChunk;
        }
        if (!finished && !sawDataFrame) {
          // Backstop for a body with no content-type at all: no `data:` line means no
          // event stream, and an empty stream must never look like a success.
          throw nonEventStreamError(providerId);
        }
        break;
      }
    }
  } finally {
    // A caller that breaks out early must not leave the upstream connection open.
    try {
      await reader.cancel();
    } catch {
      // The body may already be torn down; nothing left to release.
    }
  }
}
