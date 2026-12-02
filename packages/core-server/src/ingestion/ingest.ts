import { randomUUID } from 'node:crypto';
import { ChatbotError } from '../errors.js';
import { sanitizeFileName } from '../security/sanitize.js';
import type {
  DocumentSummary,
  EmbeddingAdapter,
  Logger,
  StoredChunk,
  VectorStoreAdapter,
} from '../types.js';
import { chunkText } from './chunker.js';
import { validateFile } from './file-types.js';
import { extractText } from './parsers.js';

export interface IngestOptions {
  chunkSize: number;
  chunkOverlap: number;
  embeddingBatchSize: number;
}

export interface UploadedFile {
  fileName: string;
  mimeType: string;
  data: Buffer;
}

/** Limits concurrent ingestion jobs so large uploads cannot exhaust memory or provider quotas. */
export class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly max: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

export class IngestionService {
  constructor(
    private readonly store: VectorStoreAdapter,
    private readonly embeddings: EmbeddingAdapter,
    private readonly options: IngestOptions,
    private readonly logger: Logger,
  ) {}

  /** Validates, parses, chunks, embeds and stores a file. Rolls back partial writes on failure. */
  async ingest(file: UploadedFile): Promise<DocumentSummary> {
    const type = validateFile(file.fileName, file.mimeType, file.data);
    const fileName = sanitizeFileName(file.fileName, type);
    const text = await extractText(type, file.data);
    const pieces = chunkText(text, {
      chunkSize: this.options.chunkSize,
      overlap: this.options.chunkOverlap,
    });
    if (pieces.length === 0) {
      throw new ChatbotError(
        422,
        'no_text',
        'No extractable text was found in this file. Scanned PDFs need OCR before upload.',
      );
    }

    const docId = randomUUID();
    const createdAt = new Date().toISOString();
    let written = false;
    try {
      for (let start = 0; start < pieces.length; start += this.options.embeddingBatchSize) {
        const batch = pieces.slice(start, start + this.options.embeddingBatchSize);
        const vectors = await this.embeddings.embed(batch, 'document');
        if (vectors.length !== batch.length)
          throw new Error('Embedding provider returned an unexpected number of vectors');
        const chunks: StoredChunk[] = batch.map((content, i) => ({
          id: randomUUID(),
          vector: vectors[i]!,
          content,
          docId,
          fileName,
          chunkIndex: start + i,
          chunkCount: pieces.length,
          createdAt,
        }));
        written = true;
        await this.store.upsertChunks(chunks);
      }
    } catch (err) {
      if (written) {
        await this.store.deleteDocument(docId).catch((cleanupErr: unknown) =>
          this.logger.error('Failed to roll back partially ingested document', {
            docId,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          }),
        );
      }
      throw err;
    }
    this.logger.info('Document ingested', { docId, chunks: pieces.length, type });
    return { docId, fileName, chunkCount: pieces.length, createdAt };
  }
}
