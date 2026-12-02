import type {
  DocumentSummary,
  ExternalCollectionConfig,
  ExternalCollectionStatus,
  ManagedCollectionInit,
  SearchHit,
  StoredChunk,
  VectorStoreAdapter,
} from '../../types.js';
import { externalHit, managedHit } from './shared.js';

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * In-process vector store for local development and tests. Not persistent and not intended
 * for production. External collections can be seeded via `seedExternal`.
 */
export class MemoryVectorStore implements VectorStoreAdapter {
  readonly provider = 'memory';
  private collection = '';
  private dimension = 0;
  private readonly chunks = new Map<string, StoredChunk>();
  private readonly external = new Map<
    string,
    Array<{ id: string; vector: number[]; payload: Record<string, unknown> }>
  >();

  async initManagedCollection({ name, dimension }: ManagedCollectionInit): Promise<void> {
    this.collection = name;
    this.dimension = dimension;
  }

  async upsertChunks(chunks: StoredChunk[]): Promise<void> {
    for (const c of chunks) {
      if (c.vector.length !== this.dimension) throw new Error('Vector dimension mismatch');
      this.chunks.set(c.id, c);
    }
  }

  async searchManaged(vector: number[], topK: number): Promise<SearchHit[]> {
    return [...this.chunks.values()]
      .map((c) => managedHit(this.collection, c.id, cosine(vector, c.vector), { ...c }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  async listDocuments(): Promise<DocumentSummary[]> {
    const docs = new Map<string, DocumentSummary>();
    for (const c of this.chunks.values()) {
      const d = docs.get(c.docId);
      if (d) d.chunkCount += 1;
      else
        docs.set(c.docId, {
          docId: c.docId,
          fileName: c.fileName,
          chunkCount: 1,
          createdAt: c.createdAt,
        });
    }
    return [...docs.values()];
  }

  async deleteDocument(docId: string): Promise<number> {
    let n = 0;
    for (const [id, c] of this.chunks) {
      if (c.docId === docId) {
        this.chunks.delete(id);
        n++;
      }
    }
    return n;
  }

  async countVectors(): Promise<number> {
    return this.chunks.size;
  }

  seedExternal(
    name: string,
    rows: Array<{ id: string; vector: number[]; payload: Record<string, unknown> }>,
  ): void {
    this.external.set(name, rows);
  }

  async checkExternalCollection(
    c: ExternalCollectionConfig,
    dimension: number,
  ): Promise<ExternalCollectionStatus> {
    const rows = this.external.get(c.name);
    if (!rows)
      return { name: c.name, status: 'unreachable', error: 'Collection not found', topK: c.topK };
    const dim = rows[0]?.vector.length;
    if (dim !== undefined && dim !== dimension) {
      return {
        name: c.name,
        status: 'dimension_mismatch',
        dimension: dim,
        topK: c.topK,
        metric: 'cosine',
      };
    }
    return {
      name: c.name,
      status: 'connected',
      dimension: dim ?? dimension,
      metric: 'cosine',
      topK: c.topK,
      ...(rows[0] ? { payloadFields: Object.keys(rows[0].payload) } : {}),
    };
  }

  async searchExternal(c: ExternalCollectionConfig, vector: number[]): Promise<SearchHit[]> {
    const rows = this.external.get(c.name);
    if (!rows) throw new Error(`External collection "${c.name}" not found`);
    return rows
      .map((r) => ({ r, score: cosine(vector, r.vector) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, c.topK)
      .map(({ r, score }) => externalHit(c, r.id, score, r.payload));
  }
}
