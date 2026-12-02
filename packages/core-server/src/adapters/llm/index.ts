import type { ResolvedLlmConfig } from '../../config/schema.js';
import type { ChatModelAdapter, EmbeddingAdapter, LLMAdapter, Logger } from '../../types.js';
import { AnthropicChatAdapter, createAnthropicClient } from './anthropic.js';
import { BedrockChatAdapter, BedrockEmbeddingAdapter, createBedrockClient } from './bedrock.js';
import { FallbackChatAdapter } from './fallback.js';
import {
  createGeminiClient,
  GeminiChatAdapter,
  GeminiEmbeddingAdapter,
  geminiThinkingLevel,
} from './gemini.js';
import { createOpenAIClient, OpenAIChatAdapter, OpenAIEmbeddingAdapter } from './openai.js';

async function createProviderChatAdapter(
  llm: ResolvedLlmConfig,
  model: string,
  logger: Logger,
): Promise<ChatModelAdapter> {
  const params = {
    maxTokens: llm.maxTokens,
    ...(llm.temperature !== undefined ? { temperature: llm.temperature } : {}),
  };
  switch (llm.provider) {
    case 'openai':
      // OpenAI-compatible servers (baseUrl) may reject stream_options, so usage is asked for
      // only from OpenAI itself.
      return new OpenAIChatAdapter(await createOpenAIClient(llm), model, {
        ...params,
        includeUsage: !llm.baseUrl,
      });
    case 'anthropic':
      return new AnthropicChatAdapter(
        await createAnthropicClient(llm),
        model,
        {
          ...params,
          effort: llm.effort,
          refusalFallback: llm.refusalFallback,
          promptCache: llm.promptCache,
        },
        logger,
      );
    case 'bedrock':
      return new BedrockChatAdapter(await createBedrockClient(llm), model, {
        ...params,
        promptCache: llm.promptCache,
      });
    case 'gemini':
      return new GeminiChatAdapter(await createGeminiClient(llm), model, {
        ...params,
        thinkingLevel: geminiThinkingLevel(llm.effort),
      });
  }
}

async function createChatAdapter(
  llm: ResolvedLlmConfig,
  logger: Logger,
): Promise<ChatModelAdapter> {
  if (llm.chatAdapter) return llm.chatAdapter;
  const models = [llm.chatModel, ...llm.fallbackChatModels.filter((m) => m !== llm.chatModel)];
  const adapters = await Promise.all(models.map((m) => createProviderChatAdapter(llm, m, logger)));
  return adapters.length === 1 ? adapters[0]! : new FallbackChatAdapter(adapters, logger);
}

/** Dimension used when none is configured, for models that can return reduced vectors. */
export const DEFAULT_EMBEDDING_DIMENSIONS = 1024;

/**
 * Models that accept a reduced output dimension of 1024. Other models (e.g. text-embedding-ada-002,
 * Titan G1, Cohere v3, text-embedding-004) keep their native size.
 */
const REDUCIBLE: Record<'openai' | 'bedrock' | 'gemini', RegExp> = {
  openai: /^text-embedding-3-(small|large)\b/i,
  gemini: /(^|\/)gemini-embedding-/i,
  bedrock: /(^|[.:/])(amazon\.titan-embed-text-v2|cohere\.embed-v4)/i,
};

/**
 * The dimension to request: the configured one, else 1024 for models that support it (smaller
 * storage, faster search, the same embedding price and nearly the same retrieval quality), else
 * undefined to keep the model's native size.
 */
export function embeddingDimensionsFor(
  provider: 'openai' | 'bedrock' | 'gemini',
  model: string,
  configured: number | undefined,
): number | undefined {
  if (configured) return configured;
  return REDUCIBLE[provider].test(model) ? DEFAULT_EMBEDDING_DIMENSIONS : undefined;
}

async function createEmbeddingAdapter(llm: ResolvedLlmConfig): Promise<EmbeddingAdapter> {
  if (llm.embeddingAdapter) return llm.embeddingAdapter;
  const e = llm.embedding ?? {
    provider: llm.provider as 'openai' | 'bedrock' | 'gemini',
    apiKey: llm.apiKey,
    baseUrl: llm.baseUrl,
    region: llm.region,
    credentials: llm.credentials,
    model: llm.embeddingModel as string,
    dimensions: llm.embeddingDimensions,
  };
  const dimensions = embeddingDimensionsFor(e.provider, e.model, e.dimensions);
  if (e.provider === 'openai') {
    return new OpenAIEmbeddingAdapter(await createOpenAIClient(e), e.model, dimensions);
  }
  if (e.provider === 'gemini') {
    return new GeminiEmbeddingAdapter(await createGeminiClient(e), e.model, dimensions);
  }
  return new BedrockEmbeddingAdapter(await createBedrockClient(e), e.model, dimensions);
}

export async function createLLMAdapter(
  llm: ResolvedLlmConfig,
  logger: Logger,
): Promise<LLMAdapter> {
  const [chat, embeddings] = await Promise.all([
    createChatAdapter(llm, logger),
    createEmbeddingAdapter(llm),
  ]);
  return { chat, embeddings };
}

export {
  AnthropicChatAdapter,
  BedrockChatAdapter,
  BedrockEmbeddingAdapter,
  GeminiChatAdapter,
  GeminiEmbeddingAdapter,
  OpenAIChatAdapter,
  OpenAIEmbeddingAdapter,
};
