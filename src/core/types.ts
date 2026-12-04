/** Canonical, provider-agnostic request/response shapes. */

export type Role = 'system' | 'user' | 'assistant' | 'tool';

/** One function call the model asked for. `arguments` is a JSON string, per the OpenAI dialect. */
export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: Role;
  content: string | null;
  /** Assistant messages only: the calls this message requests. */
  tool_calls?: ToolCall[];
  /** `role: 'tool'` only: which call this message is the result of. */
  tool_call_id?: string;
}

export interface CanonicalRequest {
  /** A hint, not a command. The router normally picks the model. */
  model?: string;
  messages: ChatMessage[];
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  stop?: string | string[];
  response_format?: { type: 'text' | 'json_object' };
  stream?: boolean;
  user?: string;
  /** OpenAI tool definitions, forwarded to the vendor untouched. */
  tools?: unknown[];
  tool_choice?: unknown;
}

export type FinishReason = 'stop' | 'length' | 'content_filter' | 'error' | 'tool_calls';

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** Internal only. Never serialised into the OpenAI-shaped response body. */
  estimated?: boolean;
}

export interface CanonicalChoice {
  index: number;
  message: ChatMessage;
  finish_reason: FinishReason;
}

export interface CanonicalResponse {
  id: string;
  model: string;
  created: number;
  choices: CanonicalChoice[];
  usage: Usage;
}

export interface CanonicalDelta {
  role?: Role;
  content?: string | null;
  /**
   * Forwarded verbatim. Upstream sends partial fragments (arguments split across frames,
   * keyed by index) and OpenAI clients accumulate them, so reassembling here would only
   * risk corrupting the JSON. See `openai-sse.ts`.
   */
  tool_calls?: unknown[];
}

export interface CanonicalChunk {
  id: string;
  model: string;
  created: number;
  delta: CanonicalDelta;
  finish_reason: FinishReason | null;
  usage?: Usage;
}
