import type {
  GenerateContentResponseUsageMetadata,
  GoogleGenAI,
  ThinkingLevel,
} from '@google/genai';

export type GeminiThinkingLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH';

/** Maps the shared `llm.effort` setting onto Gemini thinking levels. */
export function geminiThinkingLevel(
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max',
): GeminiThinkingLevel {
  return ({ low: 'LOW', medium: 'MEDIUM', high: 'HIGH', xhigh: 'XHIGH', max: 'XHIGH' } as const)[
    effort
  ];
}
import type {
  ChatModelAdapter,
  ChatRequest,
  EmbeddingAdapter,
  EmbeddingPurpose,
} from '../../types.js';
import { importOptional } from '../optional-import.js';
import { count, reportUsage } from './prompt-cache.js';

export async function createGeminiClient(opts: { apiKey?: string }): Promise<GoogleGenAI> {
  const mod = await importOptional('@google/genai', () => import('@google/genai'));
  // Without apiKey the SDK reads GEMINI_API_KEY / GOOGLE_API_KEY from the environment.
  return new mod.GoogleGenAI(opts.apiKey ? { apiKey: opts.apiKey } : {});
}

/**
 * Gemini API chat adapter (Google AI Studio keys). Caching is implicit on Google's side (a
 * repeated prefix is reused when it is long enough for the model), so nothing is added to the
 * request; the stable prompt layout is what makes it hit.
 */
export class GeminiChatAdapter implements ChatModelAdapter {
  readonly provider = 'gemini';
  constructor(
    private readonly client: GoogleGenAI,
    readonly model: string,
    private readonly params: {
      maxTokens: number;
      temperature?: number;
      /** Maps to thinkingConfig.thinkingLevel. Lower answers faster. */
      thinkingLevel?: GeminiThinkingLevel;
    },
  ) {}

  async *streamChat({ system, messages, signal, onUsage }: ChatRequest): AsyncIterable<string> {
    const stream = await this.client.models.generateContentStream({
      model: this.model,
      // Gemini uses the role name "model" for assistant turns.
      contents: messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      config: {
        systemInstruction: system,
        maxOutputTokens: this.params.maxTokens,
        ...(this.params.temperature !== undefined ? { temperature: this.params.temperature } : {}),
        ...(this.params.thinkingLevel
          ? { thinkingConfig: { thinkingLevel: this.params.thinkingLevel as ThinkingLevel } }
          : {}),
        ...(signal ? { abortSignal: signal } : {}),
      },
    });
    let usage: GenerateContentResponseUsageMetadata | undefined;
    for await (const chunk of stream) {
      if (signal?.aborted) return;
      const text = chunk.text;
      if (text) yield text;
      // Every chunk may carry running totals; the last one is final.
      if (chunk.usageMetadata) usage = chunk.usageMetadata;
    }
    if (usage) {
      // promptTokenCount already includes the cached tokens. Thinking tokens are billed as output.
      reportUsage(onUsage, {
        provider: this.provider,
        model: this.model,
        inputTokens: count(usage.promptTokenCount),
        cachedTokens: count(usage.cachedContentTokenCount),
        cacheWriteTokens: 0,
        outputTokens: count(usage.candidatesTokenCount) + count(usage.thoughtsTokenCount),
      });
    }
  }
}

function l2Normalise(v: number[]): number[] {
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return norm > 0 ? v.map((x) => x / norm) : v;
}

/**
 * Gemini embeddings.
 * - Gemini Embedding 2 combines several inputs in one request into a single embedding and does
 *   not accept `taskType`, so each text is sent separately with a task prefix in the text.
 * - Older models (e.g. gemini-embedding-001) use `taskType` RETRIEVAL_DOCUMENT / RETRIEVAL_QUERY.
 * - Vectors are L2-normalised, which Google requires for reduced dimensions on older models.
 */
export class GeminiEmbeddingAdapter implements EmbeddingAdapter {
  readonly provider = 'gemini';
  constructor(
    private readonly client: GoogleGenAI,
    readonly model: string,
    private readonly dimensions?: number,
  ) {}

  private get usesTextPrefixes(): boolean {
    return /gemini-embedding-2/i.test(this.model);
  }

  private prepare(text: string, purpose: EmbeddingPurpose): string {
    if (!this.usesTextPrefixes) return text;
    return purpose === 'query'
      ? `task: search result | query: ${text}`
      : `title: none | text: ${text}`;
  }

  async embed(texts: string[], purpose: EmbeddingPurpose): Promise<number[][]> {
    const results: number[][] = new Array(texts.length);
    const concurrency = 8;
    for (let i = 0; i < texts.length; i += concurrency) {
      await Promise.all(
        texts.slice(i, i + concurrency).map(async (text, j) => {
          const res = await this.client.models.embedContent({
            model: this.model,
            contents: this.prepare(text, purpose),
            config: {
              ...(this.usesTextPrefixes
                ? {}
                : { taskType: purpose === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT' }),
              ...(this.dimensions ? { outputDimensionality: this.dimensions } : {}),
            },
          });
          const values = res.embeddings?.[0]?.values;
          if (!values?.length) throw new Error('Gemini returned an empty embedding');
          results[i + j] = l2Normalise(values);
        }),
      );
    }
    return results;
  }
}
