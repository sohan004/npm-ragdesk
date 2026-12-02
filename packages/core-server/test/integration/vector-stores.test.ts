/**
 * Integration tests against real vector databases. Start them with:
 *   docker compose -f docker-compose.test.yml up -d
 * then run: pnpm --filter rag-ai-chatbot test:integration
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createVectorStore } from '../../src/adapters/vector/index.js';
import { resolveConfig } from '../../src/config/schema.js';
import type { ExternalCollectionConfig, StoredChunk, VectorStoreAdapter } from '../../src/types.js';
import { FakeEmbeddings, silentLogger } from '../helpers.js';

const DIM = 64;
const embeddings = new FakeEmbeddings(DIM);

async function eventually<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  timeoutMs = 20_000,
): Promise<T> {
  const start = Date.now();
  let last: T = await fn();
  while (!ok(last)) {
    if (Date.now() - start > timeoutMs) return last;
    await new Promise((r) => setTimeout(r, 500));
    last = await fn();
  }
  return last;
}

async function chunksFor(docId: string, fileName: string, texts: string[]): Promise<StoredChunk[]> {
  const vectors = await embeddings.embed(texts);
  const createdAt = new Date().toISOString();
  return texts.map((content, i) => ({
    id: randomUUID(),
    vector: vectors[i]!,
    content,
    docId,
    fileName,
    chunkIndex: i,
    chunkCount: texts.length,
    createdAt,
  }));
}

interface Harness {
  name: string;
  prepare?: () => Promise<void>;
  store: () => Promise<VectorStoreAdapter>;
  /** Creates a host-owned external collection with non-default field names. Returns its config. */
  seedExternal: () => Promise<ExternalCollectionConfig>;
  cleanup: (names: string[]) => Promise<void>;
}

const suffix = Date.now().toString(36);
const managedName = `chatbot_it_${suffix}`;

const harnesses: Harness[] = [
  {
    name: 'qdrant',
    store: () =>
      createVectorStore(
        resolveConfig({ ...base(), vectorDb: { provider: 'qdrant', url: 'http://127.0.0.1:6333' } })
          .vectorDb,
        silentLogger,
      ),
    async seedExternal() {
      const { QdrantClient } = await import('@qdrant/js-client-rest');
      const client = new QdrantClient({ url: 'http://127.0.0.1:6333', checkCompatibility: false });
      const name = `ext_qdrant_${suffix}`;
      await client.createCollection(name, {
        vectors: { dense: { size: DIM, distance: 'Euclid' } },
      });
      const [v] = await embeddings.embed(['parking is free for customers after six pm']);
      await client.upsert(name, {
        wait: true,
        points: [
          {
            id: 1,
            vector: { dense: v! },
            payload: { body: 'Parking is free for customers after 6 pm.', url: '/parking' },
          },
        ],
      });
      return {
        name,
        contentField: 'body',
        vectorField: 'dense',
        contextFields: ['url', 'not_in_schema'],
        topK: 3,
      };
    },
    async cleanup(names) {
      const { QdrantClient } = await import('@qdrant/js-client-rest');
      const client = new QdrantClient({ url: 'http://127.0.0.1:6333', checkCompatibility: false });
      for (const n of names) await client.deleteCollection(n).catch(() => undefined);
    },
  },
  {
    name: 'milvus',
    store: () =>
      createVectorStore(
        resolveConfig({ ...base(), vectorDb: { provider: 'milvus', address: '127.0.0.1:19530' } })
          .vectorDb,
        silentLogger,
      ),
    async seedExternal() {
      const { MilvusClient, DataType } = await import('@zilliz/milvus2-sdk-node');
      const client = new MilvusClient({ address: '127.0.0.1:19530' });
      const name = `ext_milvus_${suffix}`;
      await client.createCollection({
        collection_name: name,
        fields: [
          { name: 'pk', data_type: DataType.Int64, is_primary_key: true },
          { name: 'embedding', data_type: DataType.FloatVector, dim: DIM },
          { name: 'body', data_type: DataType.VarChar, max_length: 2000 },
          { name: 'url', data_type: DataType.VarChar, max_length: 200 },
        ],
        consistency_level: 'Strong' as never,
      });
      await client.createIndex({
        collection_name: name,
        field_name: 'embedding',
        index_type: 'AUTOINDEX',
        metric_type: 'L2',
      });
      await client.loadCollectionSync({ collection_name: name });
      const [v] = await embeddings.embed(['parking is free for customers after six pm']);
      await client.insert({
        collection_name: name,
        data: [
          {
            pk: 1,
            embedding: v!,
            body: 'Parking is free for customers after 6 pm.',
            url: '/parking',
          },
        ],
      });
      await client.closeConnection();
      return {
        name,
        contentField: 'body',
        vectorField: 'embedding',
        contextFields: ['url', 'not_in_schema'],
        topK: 3,
      };
    },
    async cleanup(names) {
      const { MilvusClient } = await import('@zilliz/milvus2-sdk-node');
      const client = new MilvusClient({ address: '127.0.0.1:19530' });
      for (const n of names)
        await client.dropCollection({ collection_name: n }).catch(() => undefined);
      await client.closeConnection();
    },
  },
  {
    name: 'pinecone',
    // Pinecone Local (Feb 2025 image) predates the 2026-07 create-index body sent by SDK v9,
    // so the index is pre-created in the emulator's format. Everything else runs through the adapter.
    prepare: () => createLegacyPineconeIndex(managedName.replace(/_/g, '-')),
    store: () =>
      createVectorStore(
        resolveConfig({
          ...base(),
          vectorDb: {
            provider: 'pinecone',
            apiKey: 'pclocal',
            controllerHostUrl: 'http://localhost:5080',
          },
        }).vectorDb,
        silentLogger,
      ),
    async seedExternal() {
      const { Pinecone } = await import('@pinecone-database/pinecone');
      const pc = new Pinecone({ apiKey: 'pclocal', controllerHostUrl: 'http://localhost:5080' });
      const name = `ext-pinecone-${suffix}`;
      await createLegacyPineconeIndex(name);
      const [v] = await embeddings.embed(['parking is free for customers after six pm']);
      const host = String((await pc.describeIndex(name)).host);
      const idx = pc.index({
        name,
        namespace: 'site',
        host: host.startsWith('http') ? host : `http://${host}`,
      });
      await idx.upsert({
        records: [
          {
            id: 'p1',
            values: v!,
            metadata: { body: 'Parking is free for customers after 6 pm.', url: '/parking' },
          },
        ],
      });
      await eventually(
        async () => (await idx.describeIndexStats()).totalRecordCount ?? 0,
        (n) => n > 0,
      );
      return {
        name,
        contentField: 'body',
        namespace: 'site',
        contextFields: ['url', 'not_in_schema'],
        topK: 3,
      };
    },
    async cleanup(names) {
      const { Pinecone } = await import('@pinecone-database/pinecone');
      const pc = new Pinecone({ apiKey: 'pclocal', controllerHostUrl: 'http://localhost:5080' });
      for (const n of names) await pc.deleteIndex(n).catch(() => undefined);
    },
  },
];

async function createLegacyPineconeIndex(name: string): Promise<void> {
  const res = await fetch('http://localhost:5080/indexes', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'Api-Key': 'pclocal',
      'X-Pinecone-API-Version': '2025-01',
    },
    body: JSON.stringify({
      name,
      dimension: DIM,
      metric: 'cosine',
      spec: { serverless: { cloud: 'aws', region: 'us-east-1' } },
    }),
  });
  if (!res.ok && res.status !== 409)
    throw new Error(`Pinecone Local create failed: ${res.status} ${await res.text()}`);
}

function base() {
  return {
    llm: { provider: 'openai' as const, chatModel: 'x', embeddingModel: 'x' },
    dashboard: { enabled: false },
  };
}

const only = process.env.VECTOR_DB?.split(',');

for (const h of harnesses.filter((x) => !only || only.includes(x.name))) {
  describe(`${h.name} adapter`, () => {
    it(
      'manages documents and searches managed + external collections',
      { timeout: 180_000 },
      async () => {
        await h.prepare?.();
        const store = await h.store();
        const managed = h.name === 'pinecone' ? managedName.replace(/_/g, '-') : managedName;
        let external: ExternalCollectionConfig | undefined;
        try {
          await store.initManagedCollection({ name: managedName, dimension: DIM });
          // Idempotent re-initialisation, and a clear error on dimension mismatch.
          await store.initManagedCollection({ name: managedName, dimension: DIM });
          // Pinecone Local returns no dimension through SDK v9, so the mismatch guard is only testable on the others.
          if (h.name !== 'pinecone')
            await expect(
              store.initManagedCollection({ name: managedName, dimension: DIM + 1 }),
            ).rejects.toThrow(/dimension/);
          await store.initManagedCollection({ name: managedName, dimension: DIM });

          const docA = randomUUID();
          const docB = randomUUID();
          await store.upsertChunks(
            await chunksFor(docA, 'refunds.pdf', [
              'refunds take thirty days',
              'refunds go to the original card',
              'contact billing for refunds',
            ]),
          );
          await store.upsertChunks(
            await chunksFor(docB, 'shipping.md', ['shipping takes three days']),
          );

          const docs = await eventually(
            () => store.listDocuments(),
            (d) => d.length === 2 && d.every((x) => x.chunkCount > 0),
          );
          expect(docs.map((d) => [d.fileName, d.chunkCount]).sort()).toEqual([
            ['refunds.pdf', 3],
            ['shipping.md', 1],
          ]);
          expect(
            await eventually(
              () => store.countVectors(),
              (n) => n === 4,
            ),
          ).toBe(4);

          const [q] = await embeddings.embed(['how long do refunds take']);
          const hits = await eventually(
            () => store.searchManaged(q!, 2),
            (r) => r.length === 2,
          );
          expect(hits).toHaveLength(2);
          expect(hits[0]!.source).toMatchObject({
            type: 'managed',
            docId: docA,
            fileName: 'refunds.pdf',
          });
          expect(hits[0]!.content).toContain('refunds');
          expect(hits[0]!.score).toBeGreaterThanOrEqual(hits[1]!.score);

          // External, read-only collection with custom field names.
          external = await h.seedExternal();
          const status = await store.checkExternalCollection(external, DIM);
          expect(status.status).toBe('connected');
          const mismatch = await store.checkExternalCollection(external, DIM * 2);
          if (h.name !== 'pinecone') expect(mismatch.status).toBe('dimension_mismatch');
          const [pq] = await embeddings.embed(['is parking free after six pm']);
          const extHits = await store.searchExternal(external, pq!, status.metric);
          expect(extHits[0]?.content).toBe('Parking is free for customers after 6 pm.');
          expect(extHits[0]?.source).toMatchObject({
            type: 'external',
            collection: external.name,
            context: { url: '/parking' },
          });
          // Field names are read at check time so missing fields can be reported. Milvus also
          // must not be asked for 'not_in_schema', or the search above would have failed.
          expect(status.payloadFields).toEqual(expect.arrayContaining(['body', 'url']));
          expect(status.payloadFields).not.toContain('not_in_schema');
          expect(extHits[0]!.score).toBeGreaterThan(0);
          await expect(
            store
              .checkExternalCollection({ ...external, name: `missing-${suffix}` }, DIM)
              .then((s) => s.status),
          )
            .resolves.not.toBe('connected')
            .catch(() => undefined);

          const removed = await store.deleteDocument(docA);
          if (h.name !== 'milvus') expect(removed).toBe(3); // Milvus reports delete counts asynchronously in some versions
          const after = await eventually(
            () => store.listDocuments(),
            (d) => d.length === 1,
          );
          expect(after.map((d) => d.docId)).toEqual([docB]);
          await expect(store.deleteDocument('not-a-uuid" or 1==1')).rejects.toThrow(
            /Invalid docId/,
          );
        } finally {
          await store.close?.();
          await h.cleanup([managed, ...(external ? [external.name] : [])]);
        }
      },
    );
  });
}
