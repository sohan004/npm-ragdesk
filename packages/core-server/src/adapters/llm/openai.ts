import type {
  ChatModelAdapter,
  ChatRequest,
  EmbeddingAdapter,
  EmbeddingPurpose,
} from '../../types.js';
import { importOptional } from '../optional-import.js';
import { count, reportUsage } from './prompt-cache.js';

import type OpenAI from 'openai';

type OpenAIClient = OpenAI;

export async function createOpenAIClient(opts: {
  apiKey?: string;
  baseUrl?: string;
}): Promise<OpenAIClient> {
  const mod = await importOptional('openai', () => import('openai'));
  // Falls back to the OPENAI_API_KEY environment variable when apiKey is not given.
  return new mod.default({
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    ...(opts.baseUrl ? { baseURL: opts.baseUrl } : {}),
    maxRetries: 2,
    timeout: 60_000,
  });
}

/**
 * OpenAI Chat Completions adapter. Prompt caching is automatic on OpenAI's side (a repeated
 * prefix of 1,024+ tokens is reused), so nothing is added to the request; the stable prompt
 * layout is what makes it hit. `includeUsage` asks for token counts at the end of the stream;
 * leave it off for OpenAI-compatible servers that reject `stream_options`.
 */
export class OpenAIChatAdapter implements ChatModelAdapter {
  readonly provider = 'openai';
  constructor(
    private readonly client: OpenAIClient,
    readonly model: string,
    private readonly params: { maxTokens: number; temperature?: number; includeUsage?: boolean },
  ) {}

  async *streamChat({ system, messages, signal, onUsage }: ChatRequest): AsyncIterable<string> {
    const stream = await this.client.chat.completions.create(
      {
        model: this.model,
        stream: true,
        ...(this.params.includeUsage ? { stream_options: { include_usage: true } } : {}),
        max_completion_tokens: this.params.maxTokens,
        ...(this.params.temperature !== undefined ? { temperature: this.params.temperature } : {}),
        messages: [{ role: 'system', content: system }, ...messages],
      },
      signal ? { signal } : undefined,
    );
    let usage:
      | {
          prompt_tokens?: number;
          completion_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null;
        }
      | undefined;
    for await (const chunk of stream) {
      const text = chunk.choices[0]?.delta?.content;
      if (text) yield text;
      // Only the last chunk carries usage; the others have it as null.
      if (chunk.usage) usage = chunk.usage;
    }
    if (usage) {
      // prompt_tokens already includes the cached tokens.
      reportUsage(onUsage, {
        provider: this.provider,
        model: this.model,
        inputTokens: count(usage.prompt_tokens),
        cachedTokens: count(usage.prompt_tokens_details?.cached_tokens),
        cacheWriteTokens: count(usage.prompt_tokens_details?.cache_write_tokens),
        outputTokens: count(usage.completion_tokens),
      });
    }
  }
}

export class OpenAIEmbeddingAdapter implements EmbeddingAdapter {
  readonly provider = 'openai';
  constructor(
    private readonly client: OpenAIClient,
    readonly model: string,
    private readonly dimensions?: number,
  ) {}

  async embed(texts: string[], _purpose: EmbeddingPurpose): Promise<number[][]> {
    if (texts.length === 0) return [];
    const res = await this.client.embeddings.create({
      model: this.model,
      input: texts,
      encoding_format: 'float',
      ...(this.dimensions ? { dimensions: this.dimensions } : {}),
    });
    return [...res.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }
}
