import type { ChatModelAdapter, ChatRequest, Logger } from '../../types.js';
import { importOptional } from '../optional-import.js';
import { count, historyEnd, reportUsage, type PromptCacheOptions } from './prompt-cache.js';

import type Anthropic from '@anthropic-ai/sdk';

type AnthropicClient = Anthropic;
export type AnthropicEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export async function createAnthropicClient(opts: {
  apiKey?: string;
  baseUrl?: string;
}): Promise<AnthropicClient> {
  const mod = await importOptional('@anthropic-ai/sdk', () => import('@anthropic-ai/sdk'));
  // Falls back to ANTHROPIC_API_KEY / other SDK credential sources when apiKey is not given.
  return new mod.default({
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    ...(opts.baseUrl ? { baseURL: opts.baseUrl } : {}),
    maxRetries: 2,
  });
}

const REFUSAL_TEXT =
  "I'm sorry, but I can't help with that request. Please try rephrasing your question.";

/**
 * Anthropic Messages API adapter.
 * - Current Claude models reject sampling parameters (`temperature`), so it is not sent.
 * - Response depth is controlled with `output_config.effort` instead.
 * - Optional server-side refusal fallback (first-party API only).
 * - Prompt caching: breakpoints after the system prompt and after the earlier conversation, so
 *   the instructions are shared by every visitor and each turn re-reads the turns before it.
 *   Prompts shorter than the model's minimum are simply not cached by the API.
 */
export class AnthropicChatAdapter implements ChatModelAdapter {
  readonly provider = 'anthropic';

  constructor(
    private readonly client: AnthropicClient,
    readonly model: string,
    private readonly params: {
      maxTokens: number;
      effort: AnthropicEffort;
      refusalFallback: boolean;
      temperature?: number;
      promptCache?: PromptCacheOptions;
    },
    logger: Logger,
  ) {
    if (params.temperature !== undefined) {
      logger.warn(
        'llm.temperature is ignored for Anthropic: current Claude models do not accept sampling parameters. Use llm.effort instead.',
      );
    }
  }

  async *streamChat({ system, messages, signal, onUsage }: ChatRequest): AsyncIterable<string> {
    const options = signal ? { signal } : undefined;
    const cache = this.params.promptCache?.enabled
      ? {
          type: 'ephemeral' as const,
          // 5 minutes is the API default, so it is left out.
          ...(this.params.promptCache.ttl === '1h' ? { ttl: '1h' as const } : {}),
        }
      : undefined;
    const end = cache ? historyEnd(messages) : -1;
    const base = {
      model: this.model,
      max_tokens: this.params.maxTokens,
      system: cache ? [{ type: 'text' as const, text: system, cache_control: cache }] : system,
      messages: messages.map((m, i) =>
        i === end
          ? {
              role: m.role,
              content: [{ type: 'text' as const, text: m.content, cache_control: cache }],
            }
          : m,
      ),
      output_config: { effort: this.params.effort },
    };

    const stream = this.params.refusalFallback
      ? this.client.beta.messages.stream(
          { ...base, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' },
          options,
        )
      : this.client.messages.stream(base, options);

    let emitted = false;
    let refused = false;
    // input_tokens excludes the cached tokens here; the cached ones are added up below.
    const used = { input: 0, read: 0, write: 0, output: 0, seen: false };
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        emitted = true;
        yield event.delta.text;
      } else if (event.type === 'message_start') {
        // Some Anthropic-compatible gateways omit usage; that must never break the answer.
        const u = event.message?.usage;
        if (u) {
          used.seen = true;
          used.input = count(u.input_tokens);
          used.read = count(u.cache_read_input_tokens);
          used.write = count(u.cache_creation_input_tokens);
          used.output = count(u.output_tokens);
        }
      } else if (event.type === 'message_delta') {
        if (event.delta.stop_reason === 'refusal') refused = true;
        // The counts here are cumulative for the whole message.
        const u = event.usage;
        if (u) {
          used.input = count(u.input_tokens) || used.input;
          used.read = count(u.cache_read_input_tokens) || used.read;
          used.write = count(u.cache_creation_input_tokens) || used.write;
          used.output = count(u.output_tokens) || used.output;
        }
      }
    }
    if (used.seen) {
      reportUsage(onUsage, {
        provider: this.provider,
        model: this.model,
        inputTokens: used.input + used.read + used.write,
        cachedTokens: used.read,
        cacheWriteTokens: used.write,
        outputTokens: used.output,
      });
    }
    if (refused) yield emitted ? `\n\n${REFUSAL_TEXT}` : REFUSAL_TEXT;
  }
}
