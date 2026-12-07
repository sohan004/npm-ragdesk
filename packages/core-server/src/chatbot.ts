import type { IncomingMessage, ServerResponse } from 'node:http';
import { createLLMAdapter } from './adapters/llm/index.js';
import { createVectorStore } from './adapters/vector/index.js';
import { buildPublicConfig, type PublicWidgetConfig } from './config/public-config.js';
import { resolveConfig, type ChatbotConfig, type ResolvedChatbotConfig } from './config/schema.js';
import { ChatbotConfigError, ChatbotError, errorMessage } from './errors.js';
import { createRequestHandler, type NextFunction } from './http/router.js';
import { ACCEPTED_EXTENSIONS } from './ingestion/file-types.js';
import {
  TABLE_ACCEPTED_EXTENSIONS,
  type TableContent,
  type TextContent,
} from './ingestion/content.js';
import { IngestionService, Semaphore, type UploadedFile } from './ingestion/ingest.js';
import { createConsoleLogger } from './logger.js';
import { ChatService, type ChatEvent, type ChatInput } from './rag/chat-service.js';
import { DualSourceRetriever } from './rag/retriever.js';
import { redactSecrets } from './security/sanitize.js';
import type { TicketReason, TicketRequest } from './tickets/markers.js';
import {
  detailsWereTyped,
  TicketService,
  type TicketCreated,
  type TicketIdentity,
} from './tickets/service.js';
import type {
  DocumentSummary,
  ExternalCollectionStatus,
  LLMAdapter,
  Logger,
  VectorStoreAdapter,
} from './types.js';
import { VERSION } from './version.js';

const INIT_RETRY_MAX_MS = 30_000;

interface Runtime {
  llm: LLMAdapter;
  store: VectorStoreAdapter;
  dimension: number;
  ingestion: IngestionService;
  chatService: ChatService;
}

export interface ChatbotStatus {
  status: 'initialising' | 'ok' | 'degraded' | 'error';
  version: string;
  uptimeSeconds: number;
  error?: string;
  llm: {
    provider: string;
    chatModel: string;
    embeddingProvider?: string;
    embeddingModel?: string;
    embeddingDimension?: number;
  };
  managedCollection: {
    name: string;
    provider: string;
    ready: boolean;
    documentCount?: number;
    vectorCount?: number;
    error?: string;
  };
  externalCollections: ExternalCollectionStatus[];
  limits: {
    maxUploadBytes: number;
    /** Files `POST /docs/upload` takes, and whose text `POST /docs/text` takes. */
    acceptedExtensions: string[];
    /** Files whose rows `POST /docs/table` takes. */
    tableExtensions: string[];
    maxTableRows: number;
    maxMessageLength: number;
  };
}

export class Chatbot {
  readonly config: ResolvedChatbotConfig;
  readonly logger: Logger;
  private runtime: Runtime | undefined;
  private initPromise: Promise<void> | undefined;
  private initError: string | undefined;
  private lastInitAttempt = 0;
  private initFailures = 0;
  private readonly startedAt = Date.now();
  private readonly externalStatus = new Map<string, ExternalCollectionStatus>();
  private readonly ingestLimiter: Semaphore;
  private handler: ((req: IncomingMessage, res: ServerResponse) => Promise<boolean>) | undefined;
  private closed = false;
  private readonly tickets: TicketService | undefined;

  constructor(config: ChatbotConfig) {
    const rawTickets = config.tickets as Record<string, unknown> | undefined;
    if (rawTickets?.verify !== undefined) {
      // Silently ignoring a security hook would leave tickets unprotected, so this is an error.
      throw new ChatbotConfigError([
        "tickets.verify was removed. Check your CAPTCHA or session in your own middleware before chatbot.middleware(), and use tickets.contact: 'login' to allow only signed-in visitors.",
      ]);
    }
    this.config = resolveConfig(config);
    this.logger = this.config.logger ?? createConsoleLogger(this.config.logLevel);
    this.ingestLimiter = new Semaphore(this.config.security.maxConcurrentIngestions);
    const t = this.config.tickets;
    this.tickets =
      t.enabled && t.onCreate
        ? new TicketService(
            {
              onCreate: t.onCreate,
              ...(t.identify ? { identify: t.identify } : {}),
              timeoutMs: t.timeoutMs,
              requireContact: t.contact === 'ask',
            },
            this.logger,
          )
        : undefined;
    if (this.tickets && t.contact === 'none' && !t.identify) {
      this.logger.warn(
        "tickets.contact is 'none' and tickets.identify is not set: tickets will have no name or email. Use the request passed to onCreate to find the visitor.",
      );
    }
    for (const c of this.config.vectorDb.externalCollections) {
      this.externalStatus.set(c.name, {
        name: c.name,
        ...(c.description ? { description: c.description } : {}),
        status: 'unknown',
        topK: c.topK,
      });
    }
    if (
      this.config.retrieval.mode === 'per-source' &&
      this.config.retrieval.maxContextChunks !== undefined
    ) {
      this.logger.warn(
        'retrieval.maxContextChunks is ignored in "per-source" mode, where each collection sends its own topK. Set retrieval.mode to "global" to use it.',
      );
    }
    for (const c of this.config.vectorDb.externalCollections) {
      if (c.outputFields !== undefined) {
        this.logger.warn(
          `vectorDb.externalCollections["${c.name}"].outputFields was removed and is ignored. Use contextFields to send extra fields to the model.`,
        );
      }
    }
    const oldTicketKeys = ['offerAfter', 'aiDraft', 'maxTranscriptMessages'].filter(
      (k) => (config.tickets as Record<string, unknown> | undefined)?.[k] !== undefined,
    );
    if (oldTicketKeys.length) {
      this.logger.warn(
        `tickets.${oldTicketKeys.join(', tickets.')} ${oldTicketKeys.length > 1 ? 'were' : 'was'} removed and ${oldTicketKeys.length > 1 ? 'are' : 'is'} ignored: the assistant now collects ticket details in the chat.`,
      );
    }
    const changedTicketKeys = [
      rawTickets?.fields !== undefined ? 'tickets.fields' : '',
      (rawTickets?.text as Record<string, unknown> | undefined)?.createdNoReference !== undefined
        ? 'tickets.text.createdNoReference'
        : '',
      (rawTickets?.text as Record<string, unknown> | undefined)?.checkDetails !== undefined
        ? 'tickets.text.checkDetails'
        : '',
    ].filter(Boolean);
    if (changedTicketKeys.length) {
      this.logger.warn(
        `${changedTicketKeys.join(', ')} ${changedTicketKeys.length > 1 ? 'were' : 'was'} removed and ${changedTicketKeys.length > 1 ? 'are' : 'is'} ignored. Phone is only used if the visitor gives one; use tickets.text.created (with {reference} and {email}) and tickets.text.failed.`,
      );
    }
    const w = this.config.widget;
    const renamed: Array<[keyof typeof w, string]> = [
      ['aiName', 'widget.assistant.name'],
      ['logoUrl', 'widget.assistant.avatarUrl'],
      [
        'subtitle',
        'widget.assistant.statusText (chat header) or widget.home.subtitle (home screen)',
      ],
    ];
    for (const [key, replacement] of renamed) {
      if (w[key] !== undefined) {
        this.logger.warn(`widget.${key} is deprecated and will be removed: use ${replacement}.`);
      }
    }
    if (this.config.widget.theme.fill === 'solid' && this.config.widget.theme.gradientEnd) {
      this.logger.warn('widget.theme.gradientEnd is ignored because widget.theme.fill is "solid".');
    }
    if (this.config.vectorDb.provider === 'memory' && process.env.NODE_ENV === 'production') {
      this.logger.warn(
        'vectorDb.provider "memory" is not persistent and should not be used in production.',
      );
    }
  }

  get managedCollectionName(): string {
    return this.config.vectorDb.managedCollection.name;
  }

  /**
   * Connects providers, resolves the embedding dimension and creates/loads the managed
   * collection. Safe to call repeatedly; failed attempts are retried after a cool-down.
   */
  init(): Promise<void> {
    if (this.runtime) return Promise.resolve();
    if (this.initPromise) return this.initPromise;
    if (this.initError && Date.now() - this.lastInitAttempt < this.retryDelayMs())
      return Promise.resolve();
    this.lastInitAttempt = Date.now();
    this.initPromise = this.doInit()
      .then(() => {
        this.initFailures = 0;
      })
      .catch((err: unknown) => {
        this.initFailures++;
        this.initError = redactSecrets(errorMessage(err));
        const retryInSeconds = Math.round(this.retryDelayMs() / 1000);
        this.logger.error(`Chatbot initialisation failed; retrying in ${retryInSeconds}s`, {
          error: this.initError,
        });
        // Retry in the background too, so a brief outage at startup heals on its own.
        if (!this.closed) setTimeout(() => void this.init(), this.retryDelayMs()).unref();
      })
      .finally(() => {
        this.initPromise = undefined;
      });
    return this.initPromise;
  }

  /** Exponential back-off between initialisation attempts: 2s, 4s, 8s … capped at 30s. */
  private retryDelayMs(): number {
    return Math.min(INIT_RETRY_MAX_MS, 1000 * 2 ** Math.max(1, this.initFailures));
  }

  private async doInit(): Promise<void> {
    const cfg = this.config;
    const llm = await createLLMAdapter(cfg.llm, this.logger);
    const store = await createVectorStore(cfg.vectorDb, this.logger);

    const configured = cfg.llm.embedding?.dimensions ?? cfg.llm.embeddingDimensions;
    const [probe] = await llm.embeddings.embed(['dimension probe'], 'query');
    if (!probe?.length) throw new Error('The embedding model returned an empty vector');
    if (configured && configured !== probe.length) {
      throw new Error(
        `Configured embedding dimension ${configured} does not match the model output (${probe.length})`,
      );
    }
    const dimension = probe.length;

    await store.initManagedCollection({ name: this.managedCollectionName, dimension });
    await this.checkExternals(store, dimension);

    const ingestion = new IngestionService(store, llm.embeddings, cfg.ingestion, this.logger);
    const retriever = new DualSourceRetriever(
      store,
      llm.embeddings,
      this.managedCollectionName,
      cfg.vectorDb.externalCollections,
      () => this.externalStatus,
      {
        mode: cfg.retrieval.mode,
        managedTopK: cfg.vectorDb.managedCollection.topK,
        ...(cfg.vectorDb.managedCollection.minScore !== undefined
          ? { managedMinScore: cfg.vectorDb.managedCollection.minScore }
          : {}),
        ...(cfg.retrieval.maxContextChunks !== undefined
          ? { maxContextChunks: cfg.retrieval.maxContextChunks }
          : {}),
        minScore: cfg.retrieval.minScore,
      },
      this.logger,
    );
    const chatService = new ChatService(
      llm.chat,
      retriever,
      {
        ...(cfg.llm.systemPrompt ? { systemPrompt: cfg.llm.systemPrompt } : {}),
        maxContextChars: cfg.retrieval.maxContextChars,
        escalation: Boolean(this.tickets) && cfg.tickets.autoOffer,
        ...(cfg.llm.onUsage ? { onUsage: cfg.llm.onUsage } : {}),
        ...(this.tickets
          ? {
              tickets: {
                askContact: cfg.tickets.contact === 'ask',
                ...(cfg.tickets.contact === 'login'
                  ? { loginRequired: cfg.tickets.text.loginRequired }
                  : {}),
              },
            }
          : {}),
      },
      this.logger,
    );
    this.runtime = { llm, store, dimension, ingestion, chatService };
    this.initError = undefined;
    this.logger.info('Chatbot ready', {
      chat: `${llm.chat.provider}/${llm.chat.model}`,
      embeddings: `${llm.embeddings.provider}/${llm.embeddings.model}`,
      dimension,
      vectorDb: store.provider,
    });
  }

  /** Checks every external collection; failures become warnings, never startup errors. */
  private async checkExternals(store: VectorStoreAdapter, dimension: number): Promise<void> {
    const externals = this.config.vectorDb.externalCollections;
    const results = await Promise.allSettled(
      externals.map((c) => store.checkExternalCollection(c, dimension)),
    );
    results.forEach((r, i) => {
      const c = externals[i]!;
      const description = c.description ? { description: c.description } : {};
      if (r.status === 'fulfilled') {
        const { payloadFields, ...status } = r.value;
        const missingFields = payloadFields
          ? [c.contentField, ...(c.contextFields ?? [])].filter((f) => !payloadFields.includes(f))
          : [];
        this.externalStatus.set(c.name, {
          ...status,
          ...description,
          ...(missingFields.length ? { missingFields } : {}),
        });
        if (missingFields.length && status.status === 'connected') {
          const content = missingFields.includes(c.contentField)
            ? ` Without "${c.contentField}" (contentField) its results cannot be used.`
            : '';
          this.logger.warn(
            `External collection "${c.name}": a sample record has no ${missingFields.map((f) => `"${f}"`).join(', ')} field.${content}`,
            { fieldsFound: payloadFields },
          );
        }
        if (r.value.status === 'dimension_mismatch') {
          this.logger.warn(
            `External collection "${c.name}" has dimension ${r.value.dimension}, expected ${dimension}. It will be skipped.`,
          );
        } else if (r.value.status !== 'connected') {
          this.logger.warn(`External collection "${c.name}" is unavailable and will be skipped`, {
            error: r.value.error,
          });
        }
      } else {
        const error = redactSecrets(errorMessage(r.reason));
        this.externalStatus.set(c.name, {
          name: c.name,
          ...description,
          status: 'unreachable',
          error,
          topK: c.topK,
        });
        this.logger.warn(`External collection "${c.name}" is unreachable and will be skipped`, {
          error,
        });
      }
    });
  }

  /** Re-checks external collections (e.g. after one comes back online). */
  async refreshExternalCollections(): Promise<ExternalCollectionStatus[]> {
    const rt = await this.requireRuntime();
    await this.checkExternals(rt.store, rt.dimension);
    return [...this.externalStatus.values()];
  }

  private async requireRuntime(): Promise<Runtime> {
    // These messages are safe for clients, so they are exposed despite the 5xx status.
    if (this.closed) {
      throw new ChatbotError(503, 'closed', 'The chatbot has been shut down.', { expose: true });
    }
    if (!this.runtime) await this.init();
    if (!this.runtime) {
      throw new ChatbotError(
        503,
        'not_ready',
        'The chatbot is not available right now. Please try again shortly.',
        { expose: true },
      );
    }
    return this.runtime;
  }

  /** Resolves when the chatbot is ready; rejects if initialisation failed. */
  async ready(): Promise<void> {
    await this.requireRuntime();
  }

  getPublicConfig(): PublicWidgetConfig {
    return buildPublicConfig(
      this.config.widget,
      {
        maxMessageLength: this.config.security.maxMessageLength,
        maxHistoryMessages: this.config.security.maxHistoryMessages,
      },
      this.config.tickets,
    );
  }

  private requireTickets(): TicketService {
    if (!this.tickets) {
      throw new ChatbotError(404, 'not_found', 'Not found.', { expose: true });
    }
    return this.tickets;
  }

  /** Details `tickets.identify` returns for this request (empty when unknown). */
  async identifyVisitor(req: IncomingMessage): Promise<TicketIdentity> {
    return (await this.requireTickets().identify(req)) ?? {};
  }

  /** As `identifyVisitor`, and whether `tickets.identify` itself failed (it threw). */
  async checkVisitor(req: IncomingMessage): Promise<{ identity: TicketIdentity; failed: boolean }> {
    const { identity, failed } = await this.requireTickets().lookup(req);
    return { identity: identity ?? {}, failed };
  }

  /**
   * Creates the ticket the assistant set up in the chat. Unless `identify` knows the visitor, the
   * name, email and phone must appear in the visitor's own messages (`userText`), so the model
   * can never invent or swap them. Throws a 400 ChatbotError when they don't match or are invalid.
   */
  async createTicketFromChat(
    request: TicketRequest,
    ctx: { reason: TicketReason; userText: string; identity?: TicketIdentity; pageUrl?: string },
    req: IncomingMessage,
  ): Promise<TicketCreated> {
    const service = this.requireTickets();
    const tk = this.config.tickets;
    if (tk.contact === 'login' && !(ctx.identity?.email || ctx.identity?.userId)) {
      throw new ChatbotError(401, 'login_required', 'Sign in to create a support ticket.', {
        expose: true,
      });
    }
    const signedIn = Boolean(ctx.identity?.email);
    // Unless contact is 'ask' nothing typed is used, so the model can't make up details either.
    const asked = tk.contact === 'ask';
    const typed = asked && !signedIn;
    if (typed && !detailsWereTyped(request, ctx.userText)) {
      throw new ChatbotError(400, 'details_mismatch', 'The ticket details do not match.', {
        expose: true,
      });
    }
    return service.create(
      {
        name: asked ? (request.name ?? '') : '',
        email: asked ? (request.email ?? '') : '',
        ...(asked && request.phone ? { phone: request.phone } : {}),
        subject: request.subject,
        description: request.summary,
        reason: ctx.reason,
        ...(ctx.pageUrl ? { pageUrl: ctx.pageUrl } : {}),
      },
      req,
      ctx.identity,
    );
  }

  async getStatus(): Promise<ChatbotStatus> {
    if (!this.runtime && !this.initError) await this.init();
    const rt = this.runtime;
    const cfg = this.config;
    const embeddingModel =
      rt?.llm.embeddings.model ?? cfg.llm.embedding?.model ?? cfg.llm.embeddingModel;
    const base: ChatbotStatus = {
      status: 'initialising',
      version: VERSION,
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      llm: {
        provider: rt?.llm.chat.provider ?? cfg.llm.provider,
        chatModel: rt?.llm.chat.model ?? cfg.llm.chatModel,
        ...(rt ? { embeddingProvider: rt.llm.embeddings.provider } : {}),
        ...(embeddingModel ? { embeddingModel } : {}),
        ...(rt ? { embeddingDimension: rt.dimension } : {}),
      },
      managedCollection: {
        name: this.managedCollectionName,
        provider: cfg.vectorDb.provider,
        ready: Boolean(rt),
      },
      externalCollections: [...this.externalStatus.values()],
      limits: {
        maxUploadBytes: cfg.security.maxUploadBytes,
        acceptedExtensions: ACCEPTED_EXTENSIONS,
        tableExtensions: TABLE_ACCEPTED_EXTENSIONS,
        maxTableRows: cfg.ingestion.maxTableRows,
        maxMessageLength: cfg.security.maxMessageLength,
      },
    };
    if (!rt) {
      return {
        ...base,
        status: this.initError ? 'error' : 'initialising',
        ...(this.initError ? { error: this.initError } : {}),
      };
    }
    try {
      const [docs, vectors] = await Promise.all([
        rt.store.listDocuments(),
        rt.store.countVectors(),
      ]);
      base.managedCollection.documentCount = docs.length;
      base.managedCollection.vectorCount = vectors;
      const allExternalOk = base.externalCollections.every((c) => c.status === 'connected');
      return { ...base, status: allExternalOk ? 'ok' : 'degraded' };
    } catch (err) {
      const error = redactSecrets(errorMessage(err));
      return {
        ...base,
        status: 'degraded',
        managedCollection: { ...base.managedCollection, error },
      };
    }
  }

  async listDocuments(): Promise<DocumentSummary[]> {
    const rt = await this.requireRuntime();
    const docs = await rt.store.listDocuments();
    return docs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async ingestFile(file: UploadedFile): Promise<DocumentSummary> {
    const rt = await this.requireRuntime();
    return this.ingestLimiter.run(() => rt.ingestion.ingest(file));
  }

  /** Stores text a client extracted from a PDF, DOCX, TXT or MD file itself. */
  async ingestText(content: TextContent): Promise<DocumentSummary> {
    const rt = await this.requireRuntime();
    return this.ingestLimiter.run(() => rt.ingestion.ingestText(content));
  }

  /** Stores rows a client read from a CSV, XLSX or SQL dump file itself. */
  async ingestTable(content: TableContent): Promise<DocumentSummary> {
    const rt = await this.requireRuntime();
    return this.ingestLimiter.run(() => rt.ingestion.ingestTable(content));
  }

  async deleteDocument(docId: string): Promise<number> {
    const rt = await this.requireRuntime();
    return rt.store.deleteDocument(docId);
  }

  /** Streams a grounded answer. Throws 503 if the chatbot is not ready. */
  async chat(input: ChatInput): Promise<AsyncGenerator<ChatEvent>> {
    const rt = await this.requireRuntime();
    return rt.chatService.answer(input);
  }

  /** Framework-agnostic Node handler. Resolves `true` when the request was handled. */
  get handle(): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
    this.handler ??= createRequestHandler(this);
    return this.handler;
  }

  /** Node `http.createServer` compatible listener; unmatched routes get a 404. */
  nodeListener(): (req: IncomingMessage, res: ServerResponse) => void {
    return (req, res) => {
      this.handle(req, res)
        .then((handled) => {
          if (!handled && !res.headersSent) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not found');
          }
        })
        .catch((err: unknown) => {
          this.logger.error('Unhandled request error', { error: redactSecrets(errorMessage(err)) });
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
    };
  }

  /** Express / Connect compatible middleware. Unmatched routes fall through to `next()`. */
  middleware(): (req: IncomingMessage, res: ServerResponse, next: NextFunction) => void {
    return (req, res, next) => {
      this.handle(req, res)
        .then((handled) => {
          if (!handled) next();
        })
        .catch(next);
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.runtime?.store.close?.();
  }
}

/** Creates a chatbot and starts initialising it in the background. */
export function createChatbot(config: ChatbotConfig): Chatbot {
  const bot = new Chatbot(config);
  void bot.init();
  return bot;
}
