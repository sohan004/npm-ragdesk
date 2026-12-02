import type { ChatUsage } from '../../types.js';

/** Prompt caching settings an adapter receives. Without them an adapter sends no cache markers. */
export interface PromptCacheOptions {
  enabled: boolean;
  /** How long a cache entry lives after its last use. '1h' costs more to write (Claude only). */
  ttl: '5m' | '1h';
}

/**
 * Index of the last message before the visitor's new one, i.e. the end of the conversation so
 * far, or -1 when there is no earlier turn. Everything up to it is identical to the previous
 * request (history only grows at the end), so it is the right place for a cache breakpoint. The
 * last message holds the retrieved reference material, which changes on every turn.
 */
export function historyEnd(messages: readonly unknown[]): number {
  return messages.length >= 2 ? messages.length - 2 : -1;
}

/** Calls the host's usage hook. A failing hook must never break the answer. */
export function reportUsage(
  onUsage: ((usage: ChatUsage) => void) | undefined,
  usage: ChatUsage,
): void {
  if (!onUsage) return;
  try {
    // An async hook that rejects must not become an unhandled rejection either.
    const result: unknown = onUsage(usage);
    if (result instanceof Promise) result.catch(() => {});
  } catch {
    // Ignored on purpose: usage reporting is best effort.
  }
}

/** A provider count that is missing or not a finite non-negative number counts as zero. */
export const count = (n: unknown): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
