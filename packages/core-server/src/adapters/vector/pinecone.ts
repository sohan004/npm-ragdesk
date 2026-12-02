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
  externalHit,
  managedHit,
  normaliseScore,
  toMetric,
} from './shared.js';

import type * as PineconeSdk from '@pinecone-database/pinecone';

type PineconeModule = typeof PineconeSdk;
type PineconeClient = InstanceType<PineconeModule['Pinecone']>;
type PineconeIndex = ReturnType<PineconeClient['index']>;

/** Pinecone index names allow only lowercase letters, digits and hyphens (max 45 chars). */
export function toPineconeIndexName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 45);
}

/** Reads the dense vector dimension/metric from either the v9 schema or the legacy model shape. */
function denseVectorInfo(model: unknown): { dimension?: number; metric?: DistanceMetric } {
  // SDK model objects expose some fields through getters that can throw on partial responses.
  const read = (obj: unknown, key: string): unknown => {
    try {
      return obj && typeof obj === 'object' ? (obj as Record<string, unknown>)[key] : undefined;
    } catch {
      return undefined;
    }
  };
  const dimension = read(model, 'dimension');
  if (typeof dimension === 'number') return { dimension, metric: toMetric(read(model, 'metric')) };
  const fields = read(read(model, 'schema'), 'fields');
  for (const field of Object.values((fields as Record<string, unknown> | undefined) ?? {})) {
    const d = read(field, 'dimension');
    if (typeof d === 'number') return { dimension: d, metric: toMetric(read(field, 'metric')) };
  }
  return {};
}

export async function createPineconeAdapter(
  opts: { apiKey: string; cloud: string; region: string; controllerHostUrl?: string },
  logger: Logger,
): Promise<PineconeVectorStore> {
  const mod = await importOptional(
    '@pinecone-database/pinecone',
    () => import('@pinecone-database/pinecone'),
  );
  const client = new mod.Pinecone({
    apiKey: opts.apiKey,
    ...(opts.controllerHostUrl ? { controllerHostUrl: opts.controllerHostUrl } : {}),
  });
  return new PineconeVectorStore(client, opts, logger);
}

/**
 * Managed documents live in a dedicated serverless index. Record IDs are `${docId}#${chunkIndex}`
 * so a document's chunks can be listed by ID prefix and deleted without metadata filters.
 */
export class PineconeVectorStore implements VectorStoreAdapter {
  readonly provider = 'pinecone';
  private indexName = '';
  private index: PineconeIndex | undefined;

  constructor(
    private readonly client: PineconeClient,
    private readonly spec: { cloud: string; region: string; controllerHostUrl?: string },
    private readonly logger: Logger,
  ) {}

  /**
   * Opens an index handle. With a plain-HTTP control plane (Pinecone Local) the data-plane host
   * is resolved explicitly so requests also use HTTP; otherwise the SDK resolves it over HTTPS.
   */
  private async openIndex(name: string, namespace?: string): Promise<PineconeIndex> {
    const ns = namespace ? { namespace } : {};
    if (!this.spec.controllerHostUrl?.startsWith('http://'))
      return this.client.index({ name, ...ns });
    const host = String((await this.client.describeIndex(name)).host ?? '');
    const url = /^https?:\/\//.test(host) ? host : `http://${host}`;
    return this.client.index({ name, host: url, ...ns });
  }

  private get managed(): PineconeIndex {
    if (!this.index) throw new Error('Pinecone managed index is not initialised');
    return this.index;
  }

  async initManagedCollection({ name, dimension }: ManagedCollectionInit): Promise<void> {
    this.indexName = toPineconeIndexName(name);
    const existing = await this.client.listIndexes();
    const found = (existing.indexes ?? []).find((i) => i.name === this.indexName);
    if (!found) {
      this.logger.info(
        `Creating Pinecone serverless index "${this.indexName}" (dimension ${dimension}, cosine)`,
      );
      await this.client.createIndex({
        name: this.indexName,
        dimension,
        metric: 'cosine',
        spec: { serverless: { cloud: this.spec.cloud, region: this.spec.region } },
        waitUntilReady: true,
        suppressConflicts: true,
      });
    } else {
      const info = denseVectorInfo(await this.client.describeIndex(this.indexName));
      if (info.dimension !== undefined && info.dimension !== dimension) {
        throw new Error(
          `Pinecone index "${this.indexName}" has dimension ${info.dimension} but the embedding model produces ${dimension}.`,
        );
      }
    }
    this.index = await this.openIndex(this.indexName);
  }

  async upsertChunks(chunks: StoredChunk[]): Promise<void> {
    for (const batch of batches(chunks, 100)) {
      await this.managed.upsert({
        records: batch.map((c) => ({
          id: `${c.docId}#${c.chunkIndex}`,
          values: c.vector,
          metadata: chunkPayload(c),
        })),
      });
    }
  }

  async searchManaged(vector: number[], topK: number): Promise<SearchHit[]> {
    const res = await this.managed.query({ vector, topK, includeMetadata: true });
    return (res.matches ?? []).map((m) =>
      managedHit(this.indexName, m.id, m.score ?? 0, (m.metadata ?? {}) as Record<string, unknown>),
    );
  }

  private async listIds(prefix?: string): Promise<string[]> {
    const ids: string[] = [];
    let paginationToken: string | undefined;
    do {
      const page = await this.managed.listPaginated({
        ...(prefix ? { prefix } : {}),
        limit: 100,
        ...(paginationToken ? { paginationToken } : {}),
      });
      for (const v of page.vectors ?? []) if (v.id) ids.push(v.id);
      paginationToken = page.pagination?.next;
    } while (paginationToken);
    return ids;
  }

  async listDocuments(): Promise<DocumentSummary[]> {
    const counts = new Map<string, number>();
    for (const id of await this.listIds()) {
      const docId = id.split('#')[0] ?? id;
      counts.set(docId, (counts.get(docId) ?? 0) + 1);
    }
    const docs: DocumentSummary[] = [];
    for (const group of batches([...counts.keys()], 100)) {
      const res = await this.managed.fetch({ ids: group.map((d) => `${d}#0`) });
      for (const docId of group) {
        const md = (res.records?.[`${docId}#0`]?.metadata ?? {}) as Record<string, unknown>;
        docs.push({
          docId,
          fileName: String(md.fileName ?? 'unknown'),
          chunkCount: counts.get(docId) ?? 0,
          createdAt: String(md.createdAt ?? ''),
        });
      }
    }
    return docs;
  }

  async deleteDocument(docId: string): Promise<number> {
    assertDocId(docId);
    const ids = await this.listIds(`${docId}#`);
    for (const group of batches(ids, 1000)) await this.managed.deleteMany({ ids: group });
    return ids.length;
  }

  async countVectors(): Promise<number> {
    const stats = await this.managed.describeIndexStats();
    return stats.totalRecordCount ?? 0;
  }

  async checkExternalCollection(
    c: ExternalCollectionConfig,
    dimension: number,
  ): Promise<ExternalCollectionStatus> {
    const info = denseVectorInfo(await this.client.describeIndex(c.name));
    const metric = c.metric ?? info.metric;
    const base = {
      name: c.name,
      topK: c.topK,
      ...(metric ? { metric } : {}),
      ...(info.dimension ? { dimension: info.dimension } : {}),
    };
    if (info.dimension !== undefined && info.dimension !== dimension)
      return { ...base, status: 'dimension_mismatch' };
    return { ...base, status: 'connected', ...(await this.sampleMetadataFields(c)) };
  }

  /**
   * Field names of one stored record (names only; values are not kept). Listing IDs works on
   * serverless indexes only; anything else is skipped.
   */
  private async sampleMetadataFields(
    c: ExternalCollectionConfig,
  ): Promise<{ payloadFields?: string[] }> {
    try {
      const index = await this.openIndex(c.name, c.namespace);
      const id = (await index.listPaginated({ limit: 1 })).vectors?.[0]?.id;
      if (!id) return {};
      const metadata = (await index.fetch({ ids: [id] })).records[id]?.metadata;
      return { payloadFields: Object.keys(metadata ?? {}) };
    } catch {
      return {};
    }
  }

  async searchExternal(
    c: ExternalCollectionConfig,
    vector: number[],
    metric: DistanceMetric | undefined,
  ): Promise<SearchHit[]> {
    const index = await this.openIndex(c.name, c.namespace);
    const res = await index.query({ vector, topK: c.topK, includeMetadata: true });
    return (res.matches ?? []).map((m) =>
      externalHit(
        c,
        m.id,
        normaliseScore(m.score ?? 0, metric),
        (m.metadata ?? {}) as Record<string, unknown>,
      ),
    );
  }
}
