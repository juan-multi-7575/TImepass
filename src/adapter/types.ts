export interface GeminiOptions {
  model?: 'flash' | 'pro' | 'thinking';
  chatId?: string;
  newChat?: boolean;
  driver?: 'extension' | 'cdp';
  stealth?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  onChunk?: (chunk: StreamChunk) => void;
}

export interface StreamChunk {
  delta: string;
  accumulatedText: string;
}

export interface GeminiResponse {
  chatId: string;
  text: string;
  html?: string;
  images?: string[];
  /** True when the observer timed out before Gemini finished generating. */
  partial?: boolean;
}

/** A best-effort snapshot of the latest Gemini response, not original source. */
export interface GeminiRichResponse {
  version: 1;
  chatId: string;
  generating: boolean;
  text: string;
  markdown: string;
  html: string;
  outline: unknown;
  warnings: string[];
  nodeCount: number;
}
