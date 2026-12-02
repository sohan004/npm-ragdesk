import type { ResolvedVectorDbConfig } from '../../config/schema.js';
import type { Logger, VectorStoreAdapter } from '../../types.js';
import { MemoryVectorStore } from './memory.js';
import { createMilvusAdapter } from './milvus.js';
import { createPineconeAdapter } from './pinecone.js';
import { createQdrantAdapter } from './qdrant.js';

export async function createVectorStore(
  cfg: ResolvedVectorDbConfig,
  logger: Logger,
): Promise<VectorStoreAdapter> {
  switch (cfg.provider) {
    case 'qdrant':
      return createQdrantAdapter(cfg, logger);
    case 'pinecone':
      return createPineconeAdapter(cfg, logger);
    case 'milvus':
      return createMilvusAdapter(cfg, logger);
    case 'memory':
      logger.warn(
        'Using the in-memory vector store. Documents are lost on restart; do not use in production.',
      );
      return new MemoryVectorStore();
    case 'custom':
      return cfg.adapter;
  }
}

export { MemoryVectorStore };
