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

import type * as MilvusSdk from '@zilliz/milvus2-sdk-node';

type MilvusModule = typeof MilvusSdk;
type MilvusClient = InstanceType<MilvusModule['MilvusClient']>;

export interface MilvusConnection {
  address: string;
  token?: string;
  username?: string;
  password?: string;
  ssl?: boolean;
  database?: string;
}

const MANAGED_OUTPUT = [
  'id',
  'content',
  'docId',
  'fileName',
  'chunkIndex',
  'chunkCount',
  'createdAt',
];
/** Milvus caps offset + limit for query() at 16384. */
const MAX_QUERY_WINDOW = 16_384;

export async function createMilvusAdapter(
  opts: MilvusConnection,
  logger: Logger,
): Promise<MilvusVectorStore> {
  const mod = await importOptional(
    '@zilliz/milvus2-sdk-node',
    () => import('@zilliz/milvus2-sdk-node'),
  );
  const client = new mod.MilvusClient({
    address: opts.address,
    ...(opts.token ? { token: opts.token } : {}),
    ...(opts.username ? { username: opts.username } : {}),
    ...(opts.password ? { password: opts.password } : {}),
    ...(opts.ssl !== undefined ? { ssl: opts.ssl } : {}),
    ...(opts.database ? { database: opts.database } : {}),
  });
  return new MilvusVectorStore(client, mod, logger);
}

function check(
  status: { error_code?: string | number; reason?: string } | undefined,
  action: string,
): void {
  if (
    status &&
    status.error_code !== undefined &&
    status.error_code !== 'Success' &&
    status.error_code !== 0
  ) {
    throw new Error(`Milvus ${action} failed: ${status.reason || String(status.error_code)}`);
  }
}

export class MilvusVectorStore implements VectorStoreAdapter {
  readonly provider = 'milvus';
  private collection = '';
  /**
   * Scalar fields of external collections without dynamic fields. Milvus rejects a search that
   * asks for a field outside the schema, so unknown fields are not requested.
   */
  private readonly schemaFields = new Map<string, Set<string>>();

  constructor(
    private readonly client: MilvusClient,
    private readonly mod: MilvusModule,
    private readonly logger: Logger,
  ) {}

  async initManagedCollection({ name, dimension }: ManagedCollectionInit): Promise<void> {
    this.collection = name;
    const { DataType } = this.mod;
    const has = await this.client.hasCollection({ collection_name: name });
    check(has.status, 'hasCollection');
    if (!has.value) {
      this.logger.info(`Creating Milvus collection "${name}" (dimension ${dimension}, COSINE)`);
      const created = await this.client.createCollection({
        collection_name: name,
        description: 'Documents managed by rag-ai-chatbot',
        // Strong consistency so the admin list reflects uploads and deletes immediately.
        consistency_level: 'Strong',
        fields: [
          { name: 'id', data_type: DataType.VarChar, is_primary_key: true, max_length: 64 },
          { name: 'vector', data_type: DataType.FloatVector, dim: dimension },
          { name: 'content', data_type: DataType.VarChar, max_length: 65_535 },
          { name: 'docId', data_type: DataType.VarChar, max_length: 64 },
          { name: 'fileName', data_type: DataType.VarChar, max_length: 1024 },
          { name: 'chunkIndex', data_type: DataType.Int64 },
          { name: 'chunkCount', data_type: DataType.Int64 },
          { name: 'createdAt', data_type: DataType.VarChar, max_length: 64 },
        ],
      });
      check(created, 'createCollection');
      const index = await this.client.createIndex({
        collection_name: name,
        field_name: 'vector',
        index_type: 'AUTOINDEX',
        metric_type: 'COSINE',
      });
      check(index, 'createIndex');
    } else {
      const dim = await this.vectorDimension(name, 'vector');
      if (dim !== undefined && dim !== dimension) {
        throw new Error(
          `Milvus collection "${name}" has dimension ${dim} but the embedding model produces ${dimension}.`,
        );
      }
    }
    const loaded = await this.client.loadCollectionSync({ collection_name: name });
    check(loaded, 'loadCollection');
  }

  private async vectorDimension(collection: string, field: string): Promise<number | undefined> {
    const desc = await this.client.describeCollection({ collection_name: collection });
    check(desc.status, 'describeCollection');
    const f =
      desc.schema.fields.find((x) => x.name === field) ??
      desc.schema.fields.find((x) => /Vector/.test(String(x.data_type)));
    const dimParam = f?.type_params?.find((p) => p.key === 'dim')?.value;
    const raw = (f as { dim?: unknown } | undefined)?.dim ?? dimParam;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }

  async upsertChunks(chunks: StoredChunk[]): Promise<void> {
    for (const batch of batches(chunks, 256)) {
      const res = await this.client.insert({
        collection_name: this.collection,
        data: batch.map((c) => ({ id: c.id, vector: c.vector, ...chunkPayload(c) })),
      });
      check(res.status, 'insert');
    }
  }

  async searchManaged(vector: number[], topK: number): Promise<SearchHit[]> {
    const res = await this.client.search({
      collection_name: this.collection,
      data: vector,
      anns_field: 'vector',
      limit: topK,
      output_fields: MANAGED_OUTPUT,
    });
    check(res.status, 'search');
    return (res.results as Array<Record<string, unknown>>).map((r) =>
      managedHit(this.collection, String(r.id), Number(r.score ?? 0), r),
    );
  }

  async listDocuments(): Promise<DocumentSummary[]> {
    const docs: DocumentSummary[] = [];
    const pageSize = 1000;
    for (let offset = 0; offset + pageSize <= MAX_QUERY_WINDOW; offset += pageSize) {
      const res = await this.client.query({
        collection_name: this.collection,
        filter: 'chunkIndex == 0',
        output_fields: ['docId', 'fileName', 'chunkCount', 'createdAt'],
        limit: pageSize,
        offset,
      });
      check(res.status, 'query');
      for (const r of res.data as Array<Record<string, unknown>>) {
        docs.push({
          docId: String(r.docId),
          fileName: String(r.fileName),
          chunkCount: Number(r.chunkCount ?? 0),
          createdAt: String(r.createdAt),
        });
      }
      if (res.data.length < pageSize) break;
    }
    return docs;
  }

  async deleteDocument(docId: string): Promise<number> {
    // docId is a validated UUID, so it is safe to embed in the filter expression.
    assertDocId(docId);
    const res = await this.client.delete({
      collection_name: this.collection,
      filter: `docId == "${docId}"`,
    });
    check(res.status, 'delete');
    return Number(res.delete_cnt ?? 0);
  }

  async countVectors(): Promise<number> {
    const res = await this.client.count({ collection_name: this.collection });
    check(res.status, 'count');
    return Number(res.data ?? 0);
  }

  async checkExternalCollection(
    c: ExternalCollectionConfig,
    dimension: number,
  ): Promise<ExternalCollectionStatus> {
    const has = await this.client.hasCollection({ collection_name: c.name });
    check(has.status, 'hasCollection');
    if (!has.value)
      return { name: c.name, topK: c.topK, status: 'unreachable', error: 'Collection not found' };
    const field = c.vectorField ?? 'vector';
    const dim = await this.vectorDimension(c.name, field);
    const payloadFields = await this.scalarFields(c.name);
    let metric = c.metric;
    if (!metric) {
      const idx = await this.client.describeIndex({ collection_name: c.name, field_name: field });
      const params = idx.index_descriptions?.[0]?.params ?? [];
      metric = toMetric(params.find((p) => p.key === 'metric_type')?.value);
    }
    // Searching requires the collection to be loaded. Loading is a read-only operation.
    const state = await this.client.getLoadState({ collection_name: c.name });
    if (String(state.state) !== 'LoadStateLoaded') {
      return {
        name: c.name,
        topK: c.topK,
        status: 'unreachable',
        error: 'Collection is not loaded in Milvus',
      };
    }
    const base = {
      name: c.name,
      topK: c.topK,
      ...(metric ? { metric } : {}),
      ...(dim ? { dimension: dim } : {}),
    };
    if (dim !== undefined && dim !== dimension) return { ...base, status: 'dimension_mismatch' };
    return { ...base, status: 'connected', ...(payloadFields ? { payloadFields } : {}) };
  }

  /** Scalar field names from the schema, or undefined when dynamic fields allow any name. */
  private async scalarFields(collection: string): Promise<string[] | undefined> {
    const desc = await this.client.describeCollection({ collection_name: collection });
    check(desc.status, 'describeCollection');
    if (desc.schema.enable_dynamic_field) {
      this.schemaFields.delete(collection);
      return undefined;
    }
    const names = desc.schema.fields
      .filter((x) => !/Vector/.test(String(x.data_type)))
      .map((x) => x.name);
    this.schemaFields.set(collection, new Set(names));
    return names;
  }

  async searchExternal(
    c: ExternalCollectionConfig,
    vector: number[],
    metric: DistanceMetric | undefined,
  ): Promise<SearchHit[]> {
    const res = await this.client.search({
      collection_name: c.name,
      data: vector,
      anns_field: c.vectorField ?? 'vector',
      limit: c.topK,
      output_fields: this.requestableFields(c),
    });
    check(res.status, 'search');
    return (res.results as Array<Record<string, unknown>>).map((r) =>
      externalHit(c, String(r.id), normaliseScore(Number(r.score ?? 0), metric), r),
    );
  }

  private requestableFields(c: ExternalCollectionConfig): string[] {
    const known = this.schemaFields.get(c.name);
    const wanted = externalFields(c);
    return known ? wanted.filter((f) => known.has(f)) : wanted;
  }

  async close(): Promise<void> {
    await this.client.closeConnection();
  }
}
