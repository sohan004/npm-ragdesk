import type {
  ChatModelAdapter,
  ChatRequest,
  EmbeddingAdapter,
  EmbeddingPurpose,
} from '../../types.js';
import { importOptional } from '../optional-import.js';
import { count, historyEnd, reportUsage, type PromptCacheOptions } from './prompt-cache.js';

import type * as BedrockSdk from '@aws-sdk/client-bedrock-runtime';

type BedrockModule = typeof BedrockSdk;
type BedrockClient = InstanceType<BedrockModule['BedrockRuntimeClient']>;

export interface BedrockConnection {
  region?: string;
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

export async function createBedrockClient(
  opts: BedrockConnection,
): Promise<{ client: BedrockClient; mod: BedrockModule }> {
  const mod = await importOptional(
    '@aws-sdk/client-bedrock-runtime',
    () => import('@aws-sdk/client-bedrock-runtime'),
  );
  // Without explicit credentials the AWS default provider chain is used (env, profile, IAM role).
  const client = new mod.BedrockRuntimeClient({
    ...(opts.region ? { region: opts.region } : {}),
    ...(opts.credentials ? { credentials: opts.credentials } : {}),
    maxAttempts: 3,
  });
  return { client, mod };
}

/**
 * Bedrock models that accept a Converse cache point: Anthropic Claude and Amazon Nova. Other
 * models (Llama, Mistral, Titan Text ...) reject the block, so none is sent to them. Matches
 * plain model ids, regional inference profiles ("us.", "eu.", "global.") and model ARNs; an
 * application inference profile ARN does not name its model, so it is not recognised.
 */
export function bedrockSupportsCaching(modelId: string): boolean {
  return /(^|[.:/])(anthropic\.claude|amazon\.nova)/i.test(modelId);
}

/** True when Bedrock refused the request because the model does not accept cache points. */
function isCacheRejection(err: unknown): boolean {
  const e = err as { name?: unknown; message?: unknown } | null;
  return (
    e?.name === 'ValidationException' && typeof e.message === 'string' && /cache/i.test(e.message)
  );
}

/** Uses the model-agnostic Converse API, so any Bedrock chat model works. */
export class BedrockChatAdapter implements ChatModelAdapter {
  readonly provider = 'bedrock';
  /** Set once the model rejects cache points, so they are not sent again. */
  private cachingRejected = false;

  constructor(
    private readonly conn: { client: BedrockClient; mod: BedrockModule },
    readonly model: string,
    private readonly params: {
      maxTokens: number;
      temperature?: number;
      promptCache?: PromptCacheOptions;
    },
  ) {}

  private command(system: string, messages: ChatRequest['messages'], caching: boolean) {
    // Only Claude models take a 1 hour lifetime; Nova caches for 5 minutes.
    const ttl =
      this.params.promptCache?.ttl === '1h' && /anthropic\.claude/i.test(this.model)
        ? { ttl: '1h' as const }
        : {};
    const cachePoint = { cachePoint: { type: 'default' as const, ...ttl } };
    const end = caching ? historyEnd(messages) : -1;
    return new this.conn.mod.ConverseStreamCommand({
      modelId: this.model,
      system: caching ? [{ text: system }, cachePoint] : [{ text: system }],
      messages: messages.map((m, i) => ({
        role: m.role,
        content: i === end ? [{ text: m.content }, cachePoint] : [{ text: m.content }],
      })),
      inferenceConfig: {
        maxTokens: this.params.maxTokens,
        ...(this.params.temperature !== undefined ? { temperature: this.params.temperature } : {}),
      },
    });
  }

  async *streamChat({ system, messages, signal, onUsage }: ChatRequest): AsyncIterable<string> {
    const { client } = this.conn;
    const send = (caching: boolean) =>
      client.send(this.command(system, messages, caching), signal ? { abortSignal: signal } : {});
    const caching =
      Boolean(this.params.promptCache?.enabled) &&
      bedrockSupportsCaching(this.model) &&
      !this.cachingRejected;
    let response: Awaited<ReturnType<typeof send>>;
    try {
      response = await send(caching);
    } catch (err) {
      // The model id list cannot cover every model (older Claude models, application inference
      // profiles). A model that takes no cache points answers with a validation error before any
      // text, so stop sending them and ask again without.
      if (!caching || !isCacheRejection(err)) throw err;
      this.cachingRejected = true;
      response = await send(false);
    }
    if (!response.stream) return;
    let usage:
      | {
          inputTokens?: number;
          outputTokens?: number;
          cacheReadInputTokens?: number;
          cacheWriteInputTokens?: number;
        }
      | undefined;
    for await (const event of response.stream) {
      const text = event.contentBlockDelta?.delta?.text;
      if (text) yield text;
      if (event.metadata?.usage) usage = event.metadata.usage;
    }
    if (usage) {
      // inputTokens counts only the uncached part; the cached counts are reported separately.
      const read = count(usage.cacheReadInputTokens);
      const write = count(usage.cacheWriteInputTokens);
      reportUsage(onUsage, {
        provider: this.provider,
        model: this.model,
        inputTokens: count(usage.inputTokens) + read + write,
        cachedTokens: read,
        cacheWriteTokens: write,
        outputTokens: count(usage.outputTokens),
      });
    }
  }
}

/**
 * Bedrock embeddings via InvokeModel. Supports the Amazon Titan Text Embeddings and
 * Cohere Embed model families, whose request/response bodies differ.
 */
export class BedrockEmbeddingAdapter implements EmbeddingAdapter {
  readonly provider = 'bedrock';
  constructor(
    private readonly conn: { client: BedrockClient; mod: BedrockModule },
    readonly model: string,
    private readonly dimensions?: number,
  ) {}

  private get family(): 'titan' | 'cohere' {
    if (/(^|[.:/])cohere\.embed/i.test(this.model)) return 'cohere';
    if (/(^|[.:/])amazon\.titan-embed/i.test(this.model)) return 'titan';
    throw new Error(
      `Unsupported Bedrock embedding model "${this.model}". Use an amazon.titan-embed-* or cohere.embed-* model, or supply llm.embeddingAdapter.`,
    );
  }

  async embed(texts: string[], purpose: EmbeddingPurpose): Promise<number[][]> {
    if (texts.length === 0) return [];
    if (this.family === 'cohere') {
      // Embed v4 uses LEFT/RIGHT truncation and output_dimension; v3 uses START/END.
      const isV4 = /cohere\.embed-v4/i.test(this.model);
      const out: number[][] = [];
      // Cohere Embed accepts up to 96 texts per request.
      for (let i = 0; i < texts.length; i += 96) {
        const body = await this.invoke({
          texts: texts.slice(i, i + 96),
          input_type: purpose === 'query' ? 'search_query' : 'search_document',
          truncate: isV4 ? 'RIGHT' : 'END',
          ...(isV4 && this.dimensions ? { output_dimension: this.dimensions } : {}),
        });
        const embeddings = (body as { embeddings?: unknown }).embeddings;
        const list = Array.isArray(embeddings)
          ? embeddings
          : (embeddings as { float?: number[][] } | undefined)?.float;
        if (!Array.isArray(list)) throw new Error('Unexpected Cohere embedding response');
        out.push(...(list as number[][]));
      }
      return out;
    }
    // Titan embeds one text per request; run a few in parallel.
    // Only Titan Text Embeddings V2 accepts `dimensions` and `normalize`; G1 takes inputText only.
    const isV2 = /titan-embed-text-v2/i.test(this.model);
    const results: number[][] = new Array(texts.length);
    const concurrency = 8;
    for (let i = 0; i < texts.length; i += concurrency) {
      await Promise.all(
        texts.slice(i, i + concurrency).map(async (inputText, j) => {
          const body = await this.invoke(
            isV2
              ? {
                  inputText,
                  ...(this.dimensions ? { dimensions: this.dimensions } : {}),
                  normalize: true,
                }
              : { inputText },
          );
          const embedding = (body as { embedding?: number[] }).embedding;
          if (!Array.isArray(embedding)) throw new Error('Unexpected Titan embedding response');
          results[i + j] = embedding;
        }),
      );
    }
    return results;
  }

  private async invoke(payload: unknown): Promise<unknown> {
    const { client, mod } = this.conn;
    const res = await client.send(
      new mod.InvokeModelCommand({
        modelId: this.model,
        contentType: 'application/json',
        accept: 'application/json',
        body: new TextEncoder().encode(JSON.stringify(payload)),
      }),
    );
    return JSON.parse(new TextDecoder().decode(res.body));
  }
}
