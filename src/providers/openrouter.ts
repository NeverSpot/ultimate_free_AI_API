import { newRequestId } from '../core/ids';
import type { CanonicalChunk, CanonicalRequest, CanonicalResponse, Usage } from '../core/types';
import type { Credential, ModelInfo, ProviderAdapter, ProviderId } from './types';
import { ProviderError } from '../core/errors';
import { ERROR_PROFILES, classifyStatus, parseErrorBody } from '../resilience/classify';
import { mapChatFinishReason, streamOpenAiChat } from './openai-sse';
import { isNonChatModelId } from './openai-compatible';

/** The one OpenRouter endpoint. OpenAI-compatible. */
const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';

interface OpenRouterChatCompletionRequest {
  model: string;
  messages: Array<{
    role: string;
    content: string | null;
    tool_calls?: Array<{
      id: string;
      type: 'function';
      function: { name: string; arguments: string };
    }>;
    tool_call_id?: string;
  }>;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  stop?: string | string[];
  response_format?: { type: 'text' | 'json_object' };
  stream?: boolean;
  user?: string;
  tools?: unknown[];
  tool_choice?: unknown;
}

interface OpenRouterChatCompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: string;
      content: string | null;
      reasoning?: string | null;
      refusal?: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }>;
    };
    finish_reason: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cost?: number;
    is_byok?: boolean;
    cost_details?: Record<string, number>;
  };
}

interface OpenRouterModelListResponse {
  data: Array<{
    id: string;
    name?: string;
    created?: number;
    context_length?: number | null;
    pricing?: Record<string, unknown>;
    /** Present on every model OpenRouter serves; contains 'tools'/'tool_choice'. */
    supported_parameters?: unknown;
  }>;
}

/** Coerces a live pricing value (string or number) to a number, or `null` if unparseable. */
function num(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    if (value.trim() === '') {
      return null;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * OpenRouter's free rule: positive evidence only.
 *
 * `true` iff prompt and completion are exactly `0` and every other *numeric* pricing
 * field is `<= 0`; otherwise `null`. Never `false`: `"-1"` is a variable-pricing
 * sentinel meaning unknown, not free.
 */
function isFreePricing(pricing: Record<string, unknown> | undefined): boolean | null {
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
    // Non-numeric fields (`overrides`, labels) are not prices: they neither prove nor deny.
    const price = num(value);
    if (price !== null && price > 0) {
      return null;
    }
  }

  return true;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/** OpenRouter provider adapter (OpenAI-compatible). */
export class OpenRouterAdapter implements ProviderAdapter {
  readonly id: ProviderId = 'openrouter';
  readonly supportsStreaming = true;

  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}) {
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private buildRequestBody(req: CanonicalRequest): OpenRouterChatCompletionRequest {
    const messages = req.messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.tool_calls !== undefined ? { tool_calls: m.tool_calls } : {}),
      ...(m.tool_call_id !== undefined ? { tool_call_id: m.tool_call_id } : {}),
    }));

    return {
      model: req.model ?? '',
      messages,
      temperature: req.temperature,
      top_p: req.top_p,
      max_tokens: req.max_tokens,
      stop: req.stop,
      response_format: req.response_format,
      stream: req.stream,
      user: req.user,
      ...(req.tools !== undefined ? { tools: req.tools } : {}),
      ...(req.tool_choice !== undefined ? { tool_choice: req.tool_choice } : {}),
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

  /** The headers both paths send; the reader adds `Accept` itself. */
  private headers(cred: Credential): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cred.secret}`,
    };
  }

  async chat(
    req: CanonicalRequest,
    cred: Credential,
    signal?: AbortSignal,
  ): Promise<CanonicalResponse> {
    if (signal?.aborted) {
      throw new ProviderError('timeout', 'Request aborted by caller', {
        provider: this.id,
      });
    }

    const body = this.buildRequestBody(req);

    const response = await this.send(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.headers(cred),
      body: JSON.stringify(body),
      signal,
    });

    const text = await response.text();
    const parsed = parseErrorBody(response.status, text);

    if (!response.ok) {
      throw classifyStatus(response.status, parsed, response.headers, {
        provider: this.id,
        profile: ERROR_PROFILES[this.id],
      });
    }

    let data: OpenRouterChatCompletionResponse;
    try {
      data = JSON.parse(text) as OpenRouterChatCompletionResponse;
    } catch {
      throw new ProviderError('upstream', 'Invalid JSON response from provider', {
        status: response.status,
        provider: this.id,
      });
    }

    const choice = data.choices[0];
    if (!choice) {
      throw new ProviderError('upstream', 'No choices in response', {
        status: response.status,
        provider: this.id,
      });
    }

    const usage: Usage = data.usage
      ? {
          prompt_tokens: data.usage.prompt_tokens,
          completion_tokens: data.usage.completion_tokens,
          total_tokens: data.usage.total_tokens,
          estimated: false,
        }
      : {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          estimated: true,
        };

    return {
      id: newRequestId(),
      model: data.model,
      created: data.created ?? Math.floor(Date.now() / 1000),
      choices: [
        {
          index: choice.index,
          message: {
            role: choice.message.role as 'system' | 'user' | 'assistant',
            // Reasoning-only replies carry `content: null`; keep it null, never "".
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
   * Stream a chat completion through the shared OpenAI-dialect reader.
   *
   * The reader owns the POST, framing, abort and error classification; this adapter
   * contributes only what `chat()` sends, with `stream` hard-set to `true`.
   */
  async *stream(
    req: CanonicalRequest,
    cred: Credential,
    signal?: AbortSignal,
  ): AsyncIterable<CanonicalChunk> {
    yield* streamOpenAiChat({
      url: `${this.baseUrl}/chat/completions`,
      headers: this.headers(cred),
      body: { ...this.buildRequestBody(req), stream: true },
      fetchImpl: this.fetchImpl,
      providerId: this.id,
      signal,
    });
  }

  async listModels(cred: Credential): Promise<ModelInfo[]> {
    const response = await this.send(`${this.baseUrl}/models`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cred.secret}`,
      },
    });

    const text = await response.text();
    const parsed = parseErrorBody(response.status, text);

    if (!response.ok) {
      throw classifyStatus(response.status, parsed, response.headers, {
        provider: this.id,
        profile: ERROR_PROFILES[this.id],
      });
    }

    const data = JSON.parse(text) as OpenRouterModelListResponse;

    return data.data.map((model) => ({
      id: model.id,
      provider: this.id,
      context_window: model.context_length ?? null,
      is_free: isNonChatModelId(model.id) ? null : isFreePricing(model.pricing),
      supports_tools: Array.isArray(model.supported_parameters)
        ? model.supported_parameters.includes('tools')
        : null,
    }));
  }
}
