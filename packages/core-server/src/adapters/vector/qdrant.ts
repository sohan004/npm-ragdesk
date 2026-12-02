import type {
  DistanceMetric,
  DocumentSummary,
  ExternalCollectionConfig,
  ExternalCollectionStatus,
  Logger,
  ManagedCollectionInit,
  SearchHit,
  StoredChunk,
  VectorStoreAdapter,
} from '../../types.js';
import { importOptional } from '../optional-import.js';
import {
  assertDocId,
  batches,
  chunkPayload,
  externalFields,
  externalHit,
  managedHit,
  normaliseScore,
  toMetric,
} from './shared.js';

import type { QdrantClient } from '@qdrant/js-client-rest';

export async function createQdrantAdapter(
  opts: { url: string; apiKey?: string },
  logger: Logger,
): Promise<QdrantVectorStore> {
  const mod = await importOptional(
    '@qdrant/js-client-rest',
    () => import('@qdrant/js-client-rest'),
  );
  const client = new mod.QdrantClient({
    url: opts.url,
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    checkCompatibility: false,
  });
  return new QdrantVectorStore(client, logger);
}

/** Reads the vector size and distance for an (optionally named) vector from collection info. */
function vectorParams(
  info: Awaited<ReturnType<QdrantClient['getCollection']>>,
  vectorField?: string,
): { size?: number; distance?: string } {
  const vectors = info.config?.params?.vectors as unknown;
  if (!vectors || typeof vectors !== 'object') return {};
  const v = vectors as Record<string, unknown>;
  if (typeof v.size === 'number') return { size: v.size, distance: String(v.distance) };
  const named = (vectorField ? v[vectorField] : Object.values(v)[0]) as
    { size?: number; distance?: string } | undefined;
  return named ? { size: named.size, distance: named.distance } : {};
}

export class QdrantVectorStore implements VectorStoreAdapter {
  readonly provider = 'qdrant';
  private collection = '';

  constructor(
    private readonly client: QdrantClient,
    private readonly logger: Logger,
  ) {}

  async initManagedCollection({ name, dimension }: ManagedCollectionInit): Promise<void> {
    this.collection = name;
    const { exists } = await this.client.collectionExists(name);
    if (!exists) {
      this.logger.info(`Creating Qdrant collection "${name}" (dimension ${dimension}, cosine)`);
      await this.client.createCollection(name, {
        vectors: { size: dimension, distance: 'Cosine' },
      });
    } else {
      const { size } = vectorParams(await this.client.getCollection(name));
      if (size !== undefined && size !== dimension) {
        throw new Error(
          `Qdrant collection "${name}" has dimension ${size} but the embedding model produces ${dimension}. Use a new managedCollection.name or the original embedding model.`,
        );
      }
    }
    // Idempotent: creating an existing payload index is a no-op in Qdrant.
    await this.client.createPayloadIndex(name, {
      field_name: 'docId',
      field_schema: 'keyword',
      wait: true,
    });
    await this.client.createPayloadIndex(name, {
      field_name: 'chunkIndex',
      field_schema: 'integer',
      wait: true,
    });
  }

  async upsertChunks(chunks: StoredChunk[]): Promise<void> {
    for (const batch of batches(chunks, 128)) {
      await this.client.upsert(this.collection, {
        wait: true,
        points: batch.map((c) => ({ id: c.id, vector: c.vector, payload: chunkPayload(c) })),
      });
    }
  }

  async searchManaged(vector: number[], topK: number): Promise<SearchHit[]> {
    const res = await this.client.query(this.collection, {
      query: vector,
      limit: topK,
      with_payload: true,
    });
    return res.points.map((p) =>
      managedHit(this.collection, String(p.id), p.score, p.payload ?? {}),
    );
  }

  async listDocuments(): Promise<DocumentSummary[]> {
    const docs: DocumentSummary[] = [];
    let offset: string | number | undefined;
    do {
      const page = await this.client.scroll(this.collection, {
        filter: { must: [{ key: 'chunkIndex', match: { value: 0 } }] },
        with_payload: ['docId', 'fileName', 'chunkCount', 'createdAt'],
        with_vector: false,
        limit: 256,
        ...(offset !== undefined ? { offset } : {}),
      });
      for (const p of page.points) {
        const pl = p.payload ?? {};
        docs.push({
          docId: String(pl.docId),
          fileName: String(pl.fileName),
          chunkCount: Number(pl.chunkCount ?? 0),
          createdAt: String(pl.createdAt),
        });
      }
      const next = page.next_page_offset;
      offset = typeof next === 'string' || typeof next === 'number' ? next : undefined;
    } while (offset !== undefined);
    return docs;
  }

  async deleteDocument(docId: string): Promise<number> {
    assertDocId(docId);
    const filter = { must: [{ key: 'docId', match: { value: docId } }] };
    const { count } = await this.client.count(this.collection, { filter, exact: true });
    if (count > 0) await this.client.delete(this.collection, { filter, wait: true });
    return count;
  }

  async countVectors(): Promise<number> {
    return (await this.client.count(this.collection, { exact: true })).count;
  }

  async checkExternalCollection(
    c: ExternalCollectionConfig,
    dimension: number,
  ): Promise<ExternalCollectionStatus> {
    const info = await this.client.getCollection(c.name);
    const { size, distance } = vectorParams(info, c.vectorField);
    const metric = c.metric ?? toMetric(distance);
    const base = {
      name: c.name,
      topK: c.topK,
      ...(metric ? { metric } : {}),
      ...(size ? { dimension: size } : {}),
    };
    if (size !== undefined && size !== dimension) return { ...base, status: 'dimension_mismatch' };
    return { ...base, status: 'connected', ...(await this.samplePayloadFields(c.name)) };
  }

  /** Field names of one stored point (names only; values are not kept). */
  private async samplePayloadFields(name: string): Promise<{ payloadFields?: string[] }> {
    try {
      const res = await this.client.scroll(name, {
        limit: 1,
        with_payload: true,
        with_vector: false,
      });
      const payload = res.points[0]?.payload;
      return payload ? { payloadFields: Object.keys(payload) } : {};
    } catch {
      return {};
    }
  }

  async searchExternal(
    c: ExternalCollectionConfig,
    vector: number[],
    metric: DistanceMetric | undefined,
  ): Promise<SearchHit[]> {
    const res = await this.client.query(c.name, {
      query: vector,
      limit: c.topK,
      with_payload: externalFields(c),
      ...(c.vectorField ? { using: c.vectorField } : {}),
    });
    return res.points.map((p) =>
      externalHit(c, String(p.id), normaliseScore(p.score, metric), p.payload ?? {}),
    );
  }
}
