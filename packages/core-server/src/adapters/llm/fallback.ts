import { errorMessage } from '../../errors.js';
import { redactSecrets } from '../../security/sanitize.js';
import type { ChatModelAdapter, ChatRequest, Logger } from '../../types.js';

/**
 * Tries each chat model in order. A model is skipped only if it fails before producing any
 * text (e.g. 503 "high demand", 429 rate limit, model not found); once text has streamed, an
 * error is passed through so a half-finished answer is never mixed with another model's.
 */
export class FallbackChatAdapter implements ChatModelAdapter {
  readonly provider: string;
  readonly model: string;

  constructor(
    private readonly adapters: ChatModelAdapter[],
    private readonly logger: Logger,
  ) {
    if (adapters.length === 0) throw new Error('FallbackChatAdapter needs at least one adapter');
    this.provider = adapters[0]!.provider;
    this.model = adapters.map((a) => a.model).join(' → ');
  }

  async *streamChat(request: ChatRequest): AsyncIterable<string> {
    let lastError: unknown;
    for (const [i, adapter] of this.adapters.entries()) {
      let started = false;
      try {
        for await (const text of adapter.streamChat(request)) {
          if (!text) continue;
          started = true;
          yield text;
        }
        if (started || request.signal?.aborted) return;
        // An empty answer (e.g. the model spent its whole budget thinking) is treated as a failure.
        throw new Error(`Model "${adapter.model}" returned an empty response`);
      } catch (err) {
        if (started || request.signal?.aborted) throw err;
        lastError = err;
        const next = this.adapters[i + 1];
        if (next) {
          this.logger.warn(
            `Chat model "${adapter.model}" failed; falling back to "${next.model}"`,
            {
              error: redactSecrets(errorMessage(err), 200),
            },
          );
        }
      }
    }
    throw lastError;
  }
}
