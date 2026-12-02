import { redactSecrets } from '../security/sanitize.js';
import type {
  EmbeddingAdapter,
  ExternalCollectionConfig,
  ExternalCollectionStatus,
  Logger,
  SearchHit,
  VectorStoreAdapter,
} from '../types.js';

/** Total chunks kept in 'global' mode when retrieval.maxContextChunks is not set. */
export const DEFAULT_GLOBAL_MAX_CONTEXT_CHUNKS = 6;

export type RetrievalMode = 'per-source' | 'global';

export interface RetrieverOptions {
  mode: RetrievalMode;
  managedTopK: number;
  /** Threshold for the managed collection; falls back to minScore. */
  managedMinScore?: number;
  /** 'global' mode only. */
  maxContextChunks?: number;
  /** Default similarity threshold for every collection. */
  minScore: number;
}

export interface RetrievalResult {
  /** Hits in the order they should be placed in the context (see {@link interleaveBySource}). */
  hits: SearchHit[];
  /** Sources that failed during this query (reported, not thrown). */
  failures: Array<{ source: string; error: string }>;
}

/**
 * Sorts best-first, drops hits without text, under the threshold or duplicated, keeps at most
 * `limit`.
 */
function prepareSourceHits(
  hits: SearchHit[],
  minScore: number,
  limit: number,
): { hits: SearchHit[]; empty: number } {
  const seen = new Set<string>();
  const out: SearchHit[] = [];
  let empty = 0;
  for (const hit of [...hits].sort((a, b) => b.score - a.score)) {
    if (!hit.content.trim()) {
      empty++;
      continue;
    }
    if (hit.score < minScore) continue;
    const key = hit.content.trim().slice(0, 200);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(hit);
    if (out.length >= limit) break;
  }
  return { hits: out, empty };
}

/**
 * Orders hits round by round: the best hit of every source first (best score first within the
 * round), then every source's second hit, and so on. When the context budget runs out, the
 * hits that are dropped are the lower-ranked ones, so no source is pushed out entirely.
 */
export function interleaveBySource(hits: SearchHit[]): SearchHit[] {
  const groups = new Map<string, SearchHit[]>();
  for (const hit of [...hits].sort((a, b) => b.score - a.score)) {
    const list = groups.get(hit.source.collection);
    if (list) list.push(hit);
    else groups.set(hit.source.collection, [hit]);
  }
  const lists = [...groups.values()];
  const out: SearchHit[] = [];
  for (let round = 0; out.length < hits.length; round++) {
    const roundHits = lists.flatMap((l) => {
      const hit = l[round];
      return hit ? [hit] : [];
    });
    out.push(...roundHits.sort((a, b) => b.score - a.score));
  }
  return out;
}

/** Searches the managed collection and every healthy external collection in parallel. */
export class DualSourceRetriever {
  /** Collections already warned about results without text (warned once per process). */
  private readonly warnedEmpty = new Set<string>();

  constructor(
    private readonly store: VectorStoreAdapter,
    private readonly embeddings: EmbeddingAdapter,
    private readonly managedCollection: string,
    private readonly externals: ExternalCollectionConfig[],
    private readonly externalStatus: () => Map<string, ExternalCollectionStatus>,
    private readonly options: RetrieverOptions,
    private readonly logger: Logger,
  ) {}

  async retrieve(query: string): Promise<RetrievalResult> {
    const [vector] = await this.embeddings.embed([query], 'query');
    if (!vector) throw new Error('Embedding provider returned no vector for the query');

    const statuses = this.externalStatus();
    const active = this.externals.filter((c) => {
      const s = statuses.get(c.name)?.status;
      return s === 'connected' || s === 'unknown' || s === undefined;
    });

    const { minScore } = this.options;
    const tasks: Array<{
      source: string;
      topK: number;
      minScore: number;
      run: () => Promise<SearchHit[]>;
    }> = [
      {
        source: this.managedCollection,
        topK: this.options.managedTopK,
        minScore: this.options.managedMinScore ?? minScore,
        run: () => this.store.searchManaged(vector, this.options.managedTopK),
      },
      ...active.map((c) => ({
        source: c.name,
        topK: c.topK,
        minScore: c.minScore ?? minScore,
        run: () => this.store.searchExternal(c, vector, c.metric ?? statuses.get(c.name)?.metric),
      })),
    ];

    const contentFieldOf = new Map(this.externals.map((c) => [c.name, c.contentField]));
    const settled = await Promise.allSettled(tasks.map((t) => t.run()));
    const perSource: SearchHit[][] = [];
    const failures: RetrievalResult['failures'] = [];
    settled.forEach((r, i) => {
      const task = tasks[i]!;
      if (r.status === 'fulfilled') {
        const { hits, empty } = prepareSourceHits(r.value, task.minScore, task.topK);
        perSource.push(hits);
        if (empty && !this.warnedEmpty.has(task.source)) {
          this.warnedEmpty.add(task.source);
          const field = contentFieldOf.get(task.source);
          this.logger.warn(
            `"${task.source}" returned ${empty} of ${r.value.length} results with no text` +
              (field ? ` in "${field}". Check contentField for this collection.` : '.'),
          );
        }
      } else {
        const error = redactSecrets(
          r.reason instanceof Error ? r.reason.message : String(r.reason),
        );
        failures.push({ source: task.source, error });
        this.logger.warn(`Search failed for "${task.source}"`, { error });
      }
    });

    let selected = perSource.flat();
    if (this.options.mode === 'global') {
      // Rank every hit together; a more relevant source may take more of the slots.
      selected = selected
        .sort((a, b) => b.score - a.score)
        .slice(0, this.options.maxContextChunks ?? DEFAULT_GLOBAL_MAX_CONTEXT_CHUNKS);
    }
    return { hits: interleaveBySource(selected), failures };
  }
}
