import type {
  DistanceMetric,
  ExternalCollectionConfig,
  SearchHit,
  StoredChunk,
} from '../../types.js';

/**
 * Converts raw scores into "higher is more similar" so results from different collections
 * can be merged. Cosine and dot product are already similarities; Euclidean distance is mapped
 * into (0, 1].
 */
export function normaliseScore(raw: number, metric: DistanceMetric | undefined): number {
  if (!Number.isFinite(raw)) return 0;
  if (metric === 'euclidean') return 1 / (1 + Math.max(0, raw));
  return raw;
}

export function toMetric(value: unknown): DistanceMetric | undefined {
  const v = String(value ?? '').toLowerCase();
  if (v === 'cosine') return 'cosine';
  if (v === 'dot' || v === 'dotproduct' || v === 'ip') return 'dot';
  if (v === 'euclid' || v === 'euclidean' || v === 'l2') return 'euclidean';
  return undefined;
}

export function managedHit(
  collection: string,
  id: string,
  score: number,
  payload: Record<string, unknown>,
): SearchHit {
  return {
    id,
    score,
    content: String(payload.content ?? ''),
    source: {
      type: 'managed',
      collection,
      docId: String(payload.docId ?? ''),
      fileName: String(payload.fileName ?? ''),
      chunkIndex: Number(payload.chunkIndex ?? 0),
    },
  };
}

/** Longest value kept for one context field. */
export const MAX_CONTEXT_FIELD_CHARS = 300;

/** Turns a payload value into plain text: arrays of primitives are joined, objects become JSON. */
export function payloadText(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint')
    return String(raw);
  if (Array.isArray(raw) && raw.every((v) => v === null || typeof v !== 'object'))
    return raw.filter((v) => v !== null && v !== undefined).join(', ');
  try {
    return JSON.stringify(raw) ?? '';
  } catch {
    return '';
  }
}

/** Payload fields to request from the database for an external collection. */
export function externalFields(c: ExternalCollectionConfig): string[] {
  return [...new Set([c.contentField, ...(c.contextFields ?? [])])];
}

/**
 * Builds an external hit. Content is '' when the payload has no text in contentField; the
 * retriever drops such hits and warns, so adapters must not filter them out themselves.
 */
export function externalHit(
  c: ExternalCollectionConfig,
  id: string,
  score: number,
  payload: Record<string, unknown>,
): SearchHit {
  const content = payloadText(payload[c.contentField]);
  const context: Record<string, string> = {};
  for (const field of c.contextFields ?? []) {
    if (field === c.contentField) continue;
    const value = payloadText(payload[field]).replace(/\s+/g, ' ').trim();
    if (!value) continue;
    context[field] =
      value.length > MAX_CONTEXT_FIELD_CHARS
        ? `${value.slice(0, MAX_CONTEXT_FIELD_CHARS)}…`
        : value;
  }
  return {
    id,
    score,
    content,
    source: {
      type: 'external',
      collection: c.name,
      ...(Object.keys(context).length ? { context } : {}),
    },
  };
}

export function chunkPayload(c: StoredChunk): Record<string, string | number> {
  return {
    content: c.content,
    docId: c.docId,
    fileName: c.fileName,
    chunkIndex: c.chunkIndex,
    chunkCount: c.chunkCount,
    createdAt: c.createdAt,
  };
}

export function assertDocId(docId: string): void {
  if (!/^[0-9a-f-]{36}$/i.test(docId)) throw new Error('Invalid docId');
}

export function batches<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
