import { newRequestId } from '../core/ids';
import type { CanonicalChunk, CanonicalRequest, CanonicalResponse, Usage } from '../core/types';
import type { Credential, ModelInfo, ProviderAdapter, ProviderId } from './types';
import { ProviderError } from '../core/errors';
import { ERROR_PROFILES, classifyStatus, parseErrorBody } from '../resilience/classify';
import { mapChatFinishReason, streamOpenAiChat } from './openai-sse';

/** The one Token Harbor endpoint. OpenAI-compatible. */
const DEFAULT_BASE_URL = 'https://tokenharbor.ai/v1';

const FREE_SUFFIX = ':free';

interface TokenHarborChatCompletionRequest {
  model: string;
  messages: Array<{
    role: string;
    content: string | null;
    /** Assistant messages: the calls this message requests. */
    tool_calls?: Array<{
      id: string;
      type: 'function';
      function: { name: string; arguments: string };
    }>;
    /** `role: 'tool'` messages: which call this result answers. */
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

interface TokenHarborChatCompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: string;
      content: string | null;
      /** The calls the model requested; dropping them ends an agent loop silently. */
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
  };
}

interface TokenHarborModelListResponse {
  object: string;
  data: Array<{
    id: string;
    object: string;
    created: number;
    owned_by: string;
    label?: string;
    blurb?: string;
    tier?: string;
    pricing?: Record<string, unknown>;
    context_length?: number | null;
    tool_call?: boolean;
  }>;
}

/** Token Harbor provider adapter (OpenAI-compatible). */
export class TokenHarborAdapter implements ProviderAdapter {
  readonly id: ProviderId = 'tokenharbor';
  readonly supportsStreaming = true;

  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}) {
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private buildRequestBody(req: CanonicalRequest): TokenHarborChatCompletionRequest {
    const messages = req.messages.map((m) => ({
      role: m.role,
      content: m.content,
      // Tool fields must survive: flattening to {role, content} drops the calls this
      // assistant message requested and the `role: 'tool'` results that answer them,
      // which ends the agent loop with no error at all.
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

    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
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

    let data: TokenHarborChatCompletionResponse;
    try {
      data = JSON.parse(text) as TokenHarborChatCompletionResponse;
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
            content: choice.message.content,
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
    const response = await this.fetchImpl(`${this.baseUrl}/models`, {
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

    const data = JSON.parse(text) as TokenHarborModelListResponse;

    return data.data.map((model) => ({
      id: model.id,
      provider: this.id,
      owned_by: model.owned_by,
      context_window: model.context_length ?? null,
      is_free: model.id.endsWith(FREE_SUFFIX) ? true : null,
      // The vendor publishes a per-model `tool_call` flag and means it: every model
      // on this wire declares true. Only a positive declaration counts, so a missing
      // or false flag stays "not measured" and a tool request fails closed.
      supports_tools: model.tool_call === true ? true : null,
    }));
  }
}
