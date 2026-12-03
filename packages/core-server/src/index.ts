export { Chatbot, createChatbot, type ChatbotStatus } from './chatbot.js';
export type {
  SupportTicket,
  TicketCreateHandler,
  TicketCreateResult,
  TicketIdentifyHandler,
  TicketIdentity,
} from './tickets/service.js';
export type { EscalationReason, TicketReason } from './tickets/markers.js';
export {
  defineConfig,
  resolveConfig,
  DEFAULT_MANAGED_COLLECTION,
  type ChatbotConfig,
  type ResolvedChatbotConfig,
} from './config/schema.js';
export type { PublicWidgetConfig } from './config/public-config.js';
export { ChatbotConfigError, ChatbotError } from './errors.js';
export { createConsoleLogger, type LogLevel } from './logger.js';
export { chunkText } from './ingestion/chunker.js';
export type { TableContent, TextContent } from './ingestion/content.js';
export { DEFAULT_SYSTEM_PROMPT } from './rag/prompt.js';
export type { Citation } from './rag/prompt.js';
export type { ChatEvent } from './rag/chat-service.js';
export { MemoryVectorStore } from './adapters/vector/memory.js';
export type {
  AdminAuthorizer,
  ChatModelAdapter,
  ChatRequest,
  ChatTurn,
  ChatUsage,
  DistanceMetric,
  DocumentSummary,
  EmbeddingAdapter,
  EmbeddingPurpose,
  ExternalCollectionConfig,
  ExternalCollectionStatus,
  LLMAdapter,
  Logger,
  ManagedCollectionInit,
  SearchHit,
  StoredChunk,
  VectorStoreAdapter,
} from './types.js';
export { VERSION } from './version.js';
