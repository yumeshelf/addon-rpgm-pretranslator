export type ProviderId = 'openai' | 'ollama' | 'google-gtx' | 'google-v2' | 'deepl' | 'bergamot';

export type ProviderBatchResult =
  | { readonly status: 'ok'; readonly translations: readonly string[] }
  | { readonly status: 'bisect'; readonly reason: string };

export type ProviderErrorCode =
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'TRANSIENT'
  | 'BAD_REQUEST'
  | 'SSRF_BLOCKED'
  | 'TIMEOUT'
  | 'UNSUPPORTED_LANGUAGE_PAIR'
  | 'MODEL_VERIFICATION_FAILED';

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly code: ProviderErrorCode,
    public readonly retryable: boolean,
    public readonly retryAfterMs?: number,
    options?: { readonly cause?: unknown }
  ) {
    super(message, options);
    this.name = 'ProviderError';
  }
}

export interface TranslationProvider {
  readonly id: ProviderId;
  readonly maxItemsPerBatch: number;
  readonly maxCharsPerBatch: number;
  readonly interChunkDelayMs?: number;
  readonly supportsGlossary?: boolean;
  translateBatch(
    items: readonly string[],
    options: {
      readonly targetLang: string;
      readonly sourceLang?: string;
      readonly glossary?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    }
  ): Promise<ProviderBatchResult>;
  readonly dispose?: () => void;
}
