import type { IncomingMessage } from 'node:http';

/** A single turn of conversation history. `system` is deliberately not allowed from clients. */
export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Token counts for one model call, in the same terms for every provider. Contains no message
 * text or personal data, so it is safe to log or store.
 */
export interface ChatUsage {
  provider: string;
  /** The model that answered (with fallback models, the one that actually ran). */
  model: string;
  /** All prompt tokens, including the ones read from or written to the cache. */
  inputTokens: number;
  /** Prompt tokens served from the provider's prompt cache (billed at a reduced rate). */
  cachedTokens: number;
  /** Prompt tokens written to the cache (Anthropic and Bedrock bill these at a premium). */
  cacheWriteTokens: number;
  /** Generated tokens, including hidden reasoning tokens where the provider bills them. */
  outputTokens: number;
}

export interface ChatRequest {
  /**
   * Instructions that are identical on every request (persona, rules). Keep them free of
   * per-request text so providers can cache them.
   */
  system: string;
  /**
   * The conversation, ending with the visitor's message. Earlier turns only ever grow at the
   * end, so adapters may cache everything before the last message. Retrieved reference material
   * is part of the last message.
   */
  messages: ChatTurn[];
  signal?: AbortSignal;
  /** Called once, after the answer, when the provider reported its token counts. */
  onUsage?: (usage: ChatUsage) => void;
}

/** Streams chat completions from a language model. */
export interface ChatModelAdapter {
  readonly provider: string;
  readonly model: string;
  /** Yields text deltas as they arrive. Must honour `signal` for cancellation. */
  streamChat(request: ChatRequest): AsyncIterable<string>;
}

export type EmbeddingPurpose = 'document' | 'query';

/** Produces dense vector embeddings. */
export interface EmbeddingAdapter {
  readonly provider: string;
  readonly model: string;
  embed(texts: string[], purpose: EmbeddingPurpose): Promise<number[][]>;
}

/**
 * Unified LLM adapter: chat + embeddings. Providers without an embeddings API
 * (Anthropic) are composed with a separate embedding adapter.
 */
export interface LLMAdapter {
  readonly chat: ChatModelAdapter;
  readonly embeddings: EmbeddingAdapter;
}

/** A chunk of a managed document, ready to be written to the vector store. */
export interface StoredChunk {
  id: string;
  vector: number[];
  content: string;
  docId: string;
  fileName: string;
  chunkIndex: number;
  chunkCount: number;
  createdAt: string;
}

export interface SearchHitSource {
  type: 'managed' | 'external';
  collection: string;
  docId?: string;
  fileName?: string;
  chunkIndex?: number;
  /** External hits: values of the collection's contextFields, sent to the model as labels. */
  context?: Record<string, string>;
}

export interface SearchHit {
  id: string;
  /** Similarity score, higher is better (distance metrics are normalised by adapters). */
  score: number;
  content: string;
  source: SearchHitSource;
}

export interface DocumentSummary {
  docId: string;
  fileName: string;
  chunkCount: number;
  createdAt: string;
}

export type DistanceMetric = 'cosine' | 'dot' | 'euclidean';

export interface ExternalCollectionConfig {
  /** Collection name (Qdrant/Milvus) or index name (Pinecone). */
  name: string;
  description?: string;
  /** Named vector (Qdrant) or vector field (Milvus). Ignored by Pinecone. */
  vectorField?: string;
  /** Payload / metadata field that contains the chunk text. */
  contentField: string;
  /** Extra payload fields sent to the model as labelled lines above the text (e.g. title, question). */
  contextFields?: string[];
  topK: number;
  /** Per-collection similarity threshold; falls back to retrieval.minScore. */
  minScore?: number;
  /** Pinecone namespace. */
  namespace?: string;
  /** Override the detected distance metric used to normalise scores. */
  metric?: DistanceMetric;
}

export interface ExternalCollectionStatus {
  name: string;
  description?: string;
  status: 'connected' | 'unreachable' | 'dimension_mismatch' | 'unknown';
  metric?: DistanceMetric;
  dimension?: number;
  error?: string;
  topK: number;
  /** Configured contentField/contextFields not found in a sample record. */
  missingFields?: string[];
  /**
   * Set by adapters: field names seen in a sample record or the collection schema, when they can
   * be read cheaply. Used to fill missingFields; not exposed by the status API.
   */
  payloadFields?: string[];
}

export interface ManagedCollectionInit {
  name: string;
  dimension: number;
}

/** Vector database adapter. Implementations must never mutate external collections. */
export interface VectorStoreAdapter {
  readonly provider: string;
  /** Ensures the package-managed collection exists with the right dimension, indexes and load state. */
  initManagedCollection(init: ManagedCollectionInit): Promise<void>;
  upsertChunks(chunks: StoredChunk[]): Promise<void>;
  searchManaged(vector: number[], topK: number): Promise<SearchHit[]>;
  listDocuments(): Promise<DocumentSummary[]>;
  /** Deletes all chunks for a document. Returns the number of chunks removed (best effort). */
  deleteDocument(docId: string): Promise<number>;
  countVectors(): Promise<number>;
  checkExternalCollection(
    collection: ExternalCollectionConfig,
    dimension: number,
  ): Promise<ExternalCollectionStatus>;
  searchExternal(
    collection: ExternalCollectionConfig,
    vector: number[],
    metric: DistanceMetric | undefined,
  ): Promise<SearchHit[]>;
  close?(): Promise<void>;
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** Custom admin authorisation hook. Return true to allow the request. */
export type AdminAuthorizer = (req: IncomingMessage) => boolean | Promise<boolean>;
