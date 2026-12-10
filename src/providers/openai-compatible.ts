import { newRequestId } from '../core/ids';
import type { CanonicalChunk, CanonicalRequest, CanonicalResponse, Usage } from '../core/types';
import type { Credential, ModelInfo, ProviderAdapter, ProviderId } from './types';
import { ProviderError } from '../core/errors';
import { ERROR_PROFILES, classifyStatus, parseErrorBody } from '../resilience/classify';
import type { FreeModelRule, ToolSupportRule } from './catalog';
import { mapChatFinishReason, streamOpenAiChat } from './openai-sse';

/**
 * One adapter for every provider that speaks the OpenAI `/chat/completions` dialect.
 *
 * Most of the free-tier catalog is that dialect with a different host, so the
 * alternative was fifteen near-identical copies of this file. What genuinely
 * differs between providers is only *how free is expressed*, and that is the
 * `freeRule` argument: the mapping code stays shared, the evidence rule does not.
 */

export interface OpenAiCompatibleOptions {
  id: ProviderId;
  baseUrl: string;
  /** How `listModels` decides `is_free`. Defaults to "no signal" (`null`). */
  freeRule?: FreeModelRule;
  /**
   * Evidence that a model calls tools. Vendors on the OpenAI wire publish no
   * capability flag, so without this every tool-bearing request to this provider
   * fails closed with `no_capable_model`.
   */
  toolsRule?: ToolSupportRule;
  /** Provider-specific headers, e.g. an app name some providers require. */
  extraHeaders?: Readonly<Record<string, string>>;
  fetchImpl?: typeof fetch;
  /**
   * Set when required configuration is missing (a Cloudflare account id, say).
   * Every call then fails with a clear auth error instead of a confusing 404.
   */
  unavailableReason?: string;
}

interface ChatCompletionResponse {
  id?: string;
  created?: number;
  model?: string;
  choices?: Array<{
    index?: number;
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

/** Every shape a `/models` response has been seen to take across these providers. */
interface ModelListResponse {
  data?: Array<{
    id?: string;
    name?: string;
    context_length?: number | null;
    context_window?: number | null;
    pricing?: Record<string, unknown>;
  }>;
}

function num(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Positive evidence only: `true` when pricing is exactly zero, else `null`. */
function isZeroPriced(pricing: Record<string, unknown> | undefined): boolean | null {
  if (!pricing) {
    return null;
  }
  if (num(pricing.prompt) !== 0 || num(pricing.completion) !== 0) {
    return null;
  }
  for (const [key, value] of Object.entries(pricing)) {
    if (key === 'prompt' || key === 'completion') {
      continue;
    }
    const price = num(value);
    if (price !== null && price > 0) {
      return null;
    }
  }
  return true;
}

/**
 * Model families that are never chat completions, whatever the vendor's price says.
 *
 * A zero price is a billing fact, not a capability fact. NVIDIA lists
 * `fastino/gliner2-pii` (a PII extractor) with no price signal, and OpenRouter
 * prices `google/lyria-*` (music generation) at zero; both were entering the free
 * pool and were then selected for chat completions, which the vendor rejects with
 * a 422/400 that the caller sees as a broken gateway. None of these families can
 * answer a chat request, so they are reported as "no evidence" (`null`) and never
 * become free candidates.
 */
const NON_CHAT_ID_PREFIXES = ['google/lyria'];
const NON_CHAT_ID_SUBSTRINGS = [
  'embed',
  'clip',
  'detector',
  'guard',
  'calibration',
  'translate',
  'rerank',
  'safety',
  'gliner',
  'extract',
  'ocr',
  'whisper',
  'tts',
  'orpheus',
  'voxtral',
  'moderation',
];

/** True when the id names a model that cannot serve a chat completion. */
export function isNonChatModelId(id: string): boolean {
  const lower = id.toLowerCase();
  return (
    NON_CHAT_ID_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
    NON_CHAT_ID_SUBSTRINGS.some((substring) => lower.includes(substring))
  );
}

/**
 * Apply a provider's free rule to one catalog row.
 *
 * `null` means "no evidence", never "paid": reporting `false` would let the router
 * permanently skip a provider whose free allowance is real but unpublishable.
 */
export function isFreeByRule(
  rule: FreeModelRule,
  model: { id: string; pricing?: Record<string, unknown> },
): boolean | null {
  if (isNonChatModelId(model.id)) {
    return null;
  }
  switch (rule.kind) {
    case 'all':
      return true;
    case 'suffix':
      return model.id.endsWith(rule.suffix) ? true : null;
    case 'id-includes':
      return model.id.toLowerCase().includes(rule.value) ? true : null;
    case 'id-prefix':
      return rule.prefixes.some((prefix) => model.id.toLowerCase().startsWith(prefix))
        ? true
        : null;
    case 'pricing-zero':
      return isZeroPriced(model.pricing);
    case 'unknown':
      return null;
  }
}

/**
 * Apply a provider's tool-support rule to one model id.
 *
 * `null` means "not measured": the router refuses to send a tool-bearing request
 * there rather than risk prose where the caller expected a tool call.
 */
export function isToolCapableByRule(
  rule: ToolSupportRule | undefined,
  modelId: string,
): boolean | null {
  if (rule === undefined) {
    return null;
  }
  switch (rule.kind) {
    case 'all':
      return true;
    case 'ids':
      return rule.ids.includes(modelId) ? true : null;
    case 'unknown':
      return null;
  }
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/** OpenAI-compatible adapter parameterised by provider id, host and free rule. */
export class OpenAiCompatibleAdapter implements ProviderAdapter {
  readonly id: ProviderId;
  readonly supportsStreaming = true;

  private readonly baseUrl: string;
  private readonly freeRule: FreeModelRule;
  private readonly toolsRule: ToolSupportRule | undefined;
  private readonly extraHeaders: Readonly<Record<string, string>>;
  private readonly fetchImpl: typeof fetch;
  private readonly unavailableReason: string | undefined;

  constructor(options: OpenAiCompatibleOptions) {
    this.id = options.id;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.freeRule = options.freeRule ?? { kind: 'unknown' };
    this.toolsRule = options.toolsRule;
    this.extraHeaders = options.extraHeaders ?? {};
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.unavailableReason = options.unavailableReason;
  }

  private guard(): void {
    if (this.unavailableReason !== undefined) {
      throw new ProviderError('auth', this.unavailableReason, { provider: this.id });
    }
  }

  private headers(cred: Credential, withBody: boolean): Record<string, string> {
    return {
      ...(withBody ? { 'Content-Type': 'application/json' } : {}),
      Authorization: `Bearer ${cred.secret}`,
      ...this.extraHeaders,
    };
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      if (isAbortError(error)) {
        throw new ProviderError('timeout', 'Request aborted by caller', {
          provider: this.id,
          cause: error,
        });
      }
      throw error;
    }
  }

  private fail(status: number, text: string, headers: Headers): never {
    const parsed = parseErrorBody(status, text);
    throw classifyStatus(status, parsed, headers, {
      provider: this.id,
      profile: ERROR_PROFILES[this.id],
    });
  }

  /**
   * The one request body both paths send: `chat()` and `stream()` differ only in the
   * `stream` flag, so building it twice would let the two drift apart.
   */
  private requestBody(req: CanonicalRequest, stream: boolean): Record<string, unknown> {
    return {
      model: req.model ?? '',
      // Tool fields must survive: flattening to {role, content} silently drops the
      // model's requested calls and the `role: 'tool'` results, which ends the agent
      // loop with no error at all.
      messages: req.messages.map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.tool_calls !== undefined ? { tool_calls: m.tool_calls } : {}),
        ...(m.tool_call_id !== undefined ? { tool_call_id: m.tool_call_id } : {}),
      })),
      temperature: req.temperature,
      top_p: req.top_p,
      max_tokens: req.max_tokens,
      stop: req.stop,
      response_format: req.response_format,
      stream,
      user: req.user,
      ...(req.tools !== undefined ? { tools: req.tools } : {}),
      ...(req.tool_choice !== undefined ? { tool_choice: req.tool_choice } : {}),
    };
  }

  async chat(
    req: CanonicalRequest,
    cred: Credential,
    signal?: AbortSignal,
  ): Promise<CanonicalResponse> {
    this.guard();
    if (signal?.aborted) {
      throw new ProviderError('timeout', 'Request aborted by caller', { provider: this.id });
    }

    const body = this.requestBody(req, false);

    const response = await this.send(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.headers(cred, true),
      body: JSON.stringify(body),
      signal,
    });

    const text = await response.text();
    if (!response.ok) {
      this.fail(response.status, text, response.headers);
    }

    let data: ChatCompletionResponse;
    try {
      data = JSON.parse(text) as ChatCompletionResponse;
    } catch {
      throw new ProviderError('upstream', 'Invalid JSON response from provider', {
        status: response.status,
        provider: this.id,
      });
    }

    const choice = data.choices?.[0];
    if (!choice?.message) {
      throw new ProviderError('upstream', 'No choices in response', {
        status: response.status,
        provider: this.id,
      });
    }

    const usage: Usage = data.usage
      ? {
          prompt_tokens: data.usage.prompt_tokens ?? 0,
          completion_tokens: data.usage.completion_tokens ?? 0,
          total_tokens:
            data.usage.total_tokens ??
            (data.usage.prompt_tokens ?? 0) + (data.usage.completion_tokens ?? 0),
          estimated: false,
        }
      : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, estimated: true };

    return {
      id: newRequestId(),
      model: data.model ?? req.model ?? '',
      created: data.created ?? Math.floor(Date.now() / 1000),
      choices: [
        {
          index: choice.index ?? 0,
          message: {
            role: (choice.message.role as 'system' | 'user' | 'assistant') ?? 'assistant',
            content: choice.message.content ?? null,
            ...(choice.message.tool_calls !== undefined
              ? { tool_calls: choice.message.tool_calls }
              : {}),
          },
          finish_reason: mapChatFinishReason(choice.finish_reason),
        },
      ],
      usage,
    };
  }

  /**
   * Stream a chat completion by delegating to the shared OpenAI-dialect reader.
   *
   * What this adapter owns is only what it sends: the same URL, headers and body as
   * `chat()`, plus `stream` and `stream_options`. Everything that comes back — framing,
   * chunk mapping, idle timeout, abort and error classification — belongs to the reader.
   */
  async *stream(
    req: CanonicalRequest,
    cred: Credential,
    signal?: AbortSignal,
  ): AsyncIterable<CanonicalChunk> {
    this.guard();

    const body = { ...this.requestBody(req, true), stream_options: { include_usage: true } };
    // The retry body must differ by exactly one field, so it is serialised here rather
    // than rebuilt from the request a second time.
    const withoutStreamOptions = JSON.stringify(this.requestBody(req, true));
    let streamOptionsRejected = false;

    /**
     * `stream_options` is optional in the dialect but not universal, and a provider that
     * rejects it answers 400. The reader classifies that failure like any other, but only
     * this layer knows the field is optional, so the one retry lives here.
     *
     * Providers name the offending parameter inconsistently — the field itself, or the
     * nested `include_usage` it carries — so either name marks the retry as worth one
     * attempt. Any other 400 stays a caller error and is never retried.
     */
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await this.fetchImpl(input, init);
      if (streamOptionsRejected || response.status !== 400) {
        return response;
      }
      const text = await response
        .clone()
        .text()
        .catch(() => '');
      if (!text.includes('stream_options') && !text.includes('include_usage')) {
        return response;
      }
      streamOptionsRejected = true;
      return this.fetchImpl(input, { ...init, body: withoutStreamOptions });
    };

    yield* streamOpenAiChat({
      url: `${this.baseUrl}/chat/completions`,
      headers: this.headers(cred, true),
      body,
      fetchImpl,
      providerId: this.id,
      signal,
    });
  }

  async listModels(cred: Credential): Promise<ModelInfo[]> {
    this.guard();

    const response = await this.send(`${this.baseUrl}/models`, {
      method: 'GET',
      headers: this.headers(cred, false),
    });

    const text = await response.text();
    if (!response.ok) {
      this.fail(response.status, text, response.headers);
    }

    let data: ModelListResponse;
    try {
      data = JSON.parse(text) as ModelListResponse;
    } catch {
      throw new ProviderError('upstream', 'Invalid JSON model list from provider', {
        status: response.status,
        provider: this.id,
      });
    }

    const rows = Array.isArray(data.data) ? data.data : [];
    const models: ModelInfo[] = [];
    for (const row of rows) {
      if (typeof row.id !== 'string' || row.id === '') {
        continue;
      }
      models.push({
        id: row.id,
        provider: this.id,
        context_window: row.context_length ?? row.context_window ?? null,
        is_free: isFreeByRule(this.freeRule, { id: row.id, pricing: row.pricing }),
        supports_tools: isToolCapableByRule(this.toolsRule, row.id),
      });
    }
    return models;
  }
}
