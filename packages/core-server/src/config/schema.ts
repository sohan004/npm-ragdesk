import { z } from 'zod';
import { ChatbotConfigError } from '../errors.js';
import type { TicketCreateHandler, TicketIdentifyHandler } from '../tickets/service.js';
import type {
  AdminAuthorizer,
  ChatModelAdapter,
  ChatUsage,
  EmbeddingAdapter,
  Logger,
  VectorStoreAdapter,
} from '../types.js';

export const DEFAULT_MANAGED_COLLECTION = 'chatbot_managed_docs';

const nonEmpty = z.string().trim().min(1);
const fn = <T>(label: string) =>
  z.custom<T>((v) => typeof v === 'function', { message: `${label} must be a function` });
const objectWith = <T>(label: string, method: string) =>
  z.custom<T>(
    (v) =>
      typeof v === 'object' &&
      v !== null &&
      typeof (v as Record<string, unknown>)[method] === 'function',
    { message: `${label} must implement ${method}()` },
  );

/** CSS colour: hex, rgb()/hsl() functional notation or a plain named colour. Blocks CSS injection. */
const CSS_COLOUR =
  /^(#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|(rgb|rgba|hsl|hsla)\([0-9.,%\s/]+\)|[a-z]{3,20})$/i;

/** http(s) absolute URL or a root-relative path (not protocol-relative). */
const safeUrl = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (v) => {
      if (v.startsWith('/') && !v.startsWith('//')) return true;
      try {
        const u = new URL(v);
        return u.protocol === 'https:' || u.protocol === 'http:';
      } catch {
        return false;
      }
    },
    { message: 'must be an http(s) URL or a root-relative path' },
  );

const awsCredentials = z.object({
  accessKeyId: nonEmpty,
  secretAccessKey: nonEmpty,
  sessionToken: z.string().optional(),
});

const embeddingSchema = z.object({
  provider: z.enum(['openai', 'bedrock', 'gemini']),
  apiKey: z.string().optional(),
  baseUrl: z.string().url().optional(),
  region: z.string().optional(),
  credentials: awsCredentials.optional(),
  model: nonEmpty,
  /**
   * Requested output dimension. Defaults to 1024 for models that support reduced vectors (Gemini
   * gemini-embedding-*, OpenAI text-embedding-3, Titan v2, Cohere v4); other models keep their size.
   */
  dimensions: z.number().int().positive().max(20000).optional(),
});

const llmSchema = z
  .object({
    provider: z.enum(['openai', 'anthropic', 'bedrock', 'gemini']),
    apiKey: z.string().optional(),
    baseUrl: z.string().url().optional(),
    region: z.string().optional(),
    credentials: awsCredentials.optional(),
    chatModel: nonEmpty,
    /** Same-provider models to try, in order, if chatModel fails before answering (e.g. 503, 429). */
    fallbackChatModels: z.array(nonEmpty).max(3).default([]),
    embeddingModel: z.string().trim().min(1).optional(),
    embeddingDimensions: z.number().int().positive().max(20000).optional(),
    /** Separate embedding provider. Required for Anthropic, which has no embeddings API. */
    embedding: embeddingSchema.optional(),
    systemPrompt: z.string().max(20000).optional(),
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().positive().max(128000).default(1024),
    /** Anthropic effort / Gemini thinking level. Lower is faster and cheaper. */
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('low'),
    /** Anthropic only: server-side refusal fallback (first-party API). */
    refusalFallback: z.boolean().default(true),
    /**
     * Prompt caching. The instructions and the earlier conversation are sent first and unchanged,
     * so providers can reuse them at a lower price and answer sooner. Anthropic and Bedrock
     * (Claude, Nova) get explicit cache points; OpenAI and Gemini cache automatically.
     * Prompts shorter than the model's minimum are not cached; that is harmless.
     */
    promptCache: z
      .object({
        enabled: z.boolean().default(true),
        /** '1h' keeps entries longer for quiet sites but costs more to write (Claude only). */
        ttl: z.enum(['5m', '1h']).default('5m'),
      })
      .prefault({}),
    /** Called after every model call with its token counts (no message text). */
    onUsage: fn<(usage: ChatUsage) => unknown>('llm.onUsage').optional(),
    /** Fully custom adapters. When set, they replace the built-in provider for that role. */
    chatAdapter: objectWith<ChatModelAdapter>('llm.chatAdapter', 'streamChat').optional(),
    embeddingAdapter: objectWith<EmbeddingAdapter>('llm.embeddingAdapter', 'embed').optional(),
  })
  .superRefine((llm, ctx) => {
    if (llm.embeddingAdapter || llm.embedding) return;
    if (llm.provider === 'anthropic') {
      ctx.addIssue({
        code: 'custom',
        path: ['embedding'],
        message:
          'Anthropic does not provide an embeddings API. Set llm.embedding (openai, gemini or bedrock) or llm.embeddingAdapter.',
      });
    } else if (!llm.embeddingModel) {
      ctx.addIssue({ code: 'custom', path: ['embeddingModel'], message: 'is required' });
    }
  });

const externalCollectionSchema = z
  .object({
    name: nonEmpty.max(255),
    description: z.string().max(500).optional(),
    vectorField: z.string().trim().min(1).max(255).optional(),
    /** Field holding the chunk text the model answers from. */
    contentField: nonEmpty.max(255).default('content'),
    /**
     * Extra fields sent to the model as labelled lines above the text, e.g. ['title', 'question'].
     * Each value is cut to 300 characters. Do not list personal or internal-only fields.
     */
    contextFields: z.array(nonEmpty.max(255)).max(10).optional(),
    /** @deprecated Removed: it was never used. Accepted so old configs start, with a warning. */
    outputFields: z.unknown().optional(),
    /** Chunks taken from this collection per question. */
    topK: z.number().int().min(1).max(50).default(3),
    /** Skip hits below this similarity for this collection. Overrides retrieval.minScore. */
    minScore: z.number().min(-1).max(1).optional(),
    namespace: z.string().max(255).optional(),
    metric: z.enum(['cosine', 'dot', 'euclidean']).optional(),
  })
  .refine((c) => !c.contextFields?.includes(c.contentField), {
    message: 'must not include contentField, which is always sent',
    path: ['contextFields'],
  });

const managedCollectionSchema = z
  .object({
    name: z
      .string()
      .regex(
        /^[A-Za-z][A-Za-z0-9_-]{0,62}$/,
        'must start with a letter and use letters, digits, _ or -',
      )
      .default(DEFAULT_MANAGED_COLLECTION),
    /** Chunks taken from the managed collection per question. */
    topK: z.number().int().min(1).max(50).default(4),
    /** Skip hits below this similarity for this collection. Overrides retrieval.minScore. */
    minScore: z.number().min(-1).max(1).optional(),
  })
  .prefault({});

const vectorCommon = {
  managedCollection: managedCollectionSchema,
  externalCollections: z.array(externalCollectionSchema).max(20).default([]),
};

const vectorDbSchema = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('qdrant'),
    url: z.string().url(),
    apiKey: z.string().optional(),
    ...vectorCommon,
  }),
  z.object({
    provider: z.literal('pinecone'),
    apiKey: nonEmpty,
    /** Serverless spec used when the managed index has to be created. */
    cloud: z.enum(['aws', 'gcp', 'azure']).default('aws'),
    region: nonEmpty.default('us-east-1'),
    /** Control-plane URL override (e.g. Pinecone Local for development). */
    controllerHostUrl: z.string().url().optional(),
    ...vectorCommon,
  }),
  z.object({
    provider: z.literal('milvus'),
    address: nonEmpty,
    token: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
    ssl: z.boolean().optional(),
    database: z.string().optional(),
    ...vectorCommon,
  }),
  z.object({
    /** In-process store for local development and tests. Data is lost on restart. */
    provider: z.literal('memory'),
    ...vectorCommon,
  }),
  z.object({
    provider: z.literal('custom'),
    adapter: objectWith<VectorStoreAdapter>('vectorDb.adapter', 'searchManaged'),
    ...vectorCommon,
  }),
]);

const basePath = z
  .string()
  .regex(/^\/[A-Za-z0-9/_-]*$/, 'must start with / and contain only URL-safe characters')
  .transform((p) => (p.length > 1 ? p.replace(/\/+$/, '') : p));

const dashboardSchema = z
  .object({
    enabled: z.boolean().default(true),
    basePath: basePath.default('/chatbot-admin'),
    auth: z
      .object({
        username: z.string().min(1).optional(),
        password: z.string().min(1).optional(),
        authorize: fn<AdminAuthorizer>('dashboard.auth.authorize').optional(),
      })
      .optional(),
  })
  .prefault({})
  .superRefine((d, ctx) => {
    if (!d.enabled) return;
    const a = d.auth;
    const hasBasic = Boolean(a?.username && a?.password);
    if (a && Boolean(a.username) !== Boolean(a.password)) {
      ctx.addIssue({
        code: 'custom',
        path: ['auth'],
        message: 'username and password must be set together',
      });
    }
    if (!hasBasic && !a?.authorize) {
      ctx.addIssue({
        code: 'custom',
        path: ['auth'],
        message:
          'the dashboard is enabled but has no authentication. Set auth.username/auth.password, auth.authorize, or dashboard.enabled=false',
      });
    }
  });

const widgetSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** The company: its logo sits at the top of the home screen. */
    brand: z
      .object({
        /** Company name, used as the logo's alt text. */
        name: z.string().trim().min(1).max(60).optional(),
        /** Logo shown at the top of the home screen (28px high, up to 160px wide). Use a white or single-colour logo. */
        logoUrl: safeUrl.optional(),
      })
      .prefault({}),
    /** The AI assistant. */
    assistant: z
      .object({
        /** Default 'Assistant'. */
        name: z.string().trim().min(1).max(60).optional(),
        /** Shown in the chat header, next to answers, on the recent-conversation card and in the greeting. */
        avatarUrl: safeUrl.optional(),
        /** Line under the name in the chat header, e.g. "Online · replies instantly". */
        statusText: z.string().trim().min(1).max(60).optional(),
      })
      .prefault({}),
    /** @deprecated Use assistant.name. */
    aiName: z.string().trim().min(1).max(60).optional(),
    /** @deprecated Use assistant.avatarUrl. */
    logoUrl: safeUrl.optional(),
    /** @deprecated Use assistant.statusText or home.subtitle. */
    subtitle: z.string().trim().min(1).max(120).optional(),
    /** The home screen shown when the chat opens. */
    home: z
      .object({
        /** false: the chat opens straight into the conversation. */
        enabled: z.boolean().default(true),
        title: z.string().trim().min(1).max(80).default('Hello! How can we help today?'),
        /** Title when the visitor already has a conversation. */
        returningTitle: z.string().trim().min(1).max(80).default('Welcome back! How can we help?'),
        subtitle: z.string().trim().min(1).max(140).optional(),
        /** Heading of the questions card. */
        questionsTitle: z.string().trim().min(1).max(40).default('Popular questions'),
        /** Questions on the home screen; a click asks it in the chat. Empty: no card. */
        questions: z.array(z.string().trim().min(1).max(120)).max(5).default([]),
      })
      .prefault({}),
    placeholder: z.string().max(120).default('Type your message…'),
    /** Show source titles and [n] markers under answers. Off by default for a cleaner widget. */
    showSources: z.boolean().default(false),
    /** Show a "new conversation" button in the chat header (the home screen has "Start a new chat"). */
    showResetButton: z.boolean().default(false),
    /** Show the time under each message and "Today"/"Yesterday"/date dividers. */
    showTimestamps: z.boolean().default(true),
    /**
     * 'stream': answers appear word by word as they are generated.
     * 'complete': the full answer appears at once when it is finished (typing indicator until then).
     * Applies to the widget and the admin playground.
     */
    responseMode: z.enum(['stream', 'complete']).default('stream'),
    /** The round button that opens the chat. */
    launcher: z
      .object({
        /** Custom icon image (http(s) URL or root-relative path). Falls back to the default icon. */
        iconUrl: safeUrl.optional(),
        /** Optional label next to the icon, e.g. "Chat with us" (makes the button a pill). */
        text: z.string().trim().min(1).max(40).optional(),
        /** Button height in pixels. */
        size: z.number().int().min(40).max(80).default(56),
        /**
         * Hide the built-in button and open the chat from your own button instead, using
         * `data-chatbot-open` / `data-chatbot-toggle` attributes or `window.ChatbotWidget.open()`.
         */
        hidden: z.boolean().default(false),
      })
      .prefault({}),
    theme: z
      .object({
        mode: z.enum(['light', 'dark', 'auto']).default('auto'),
        /** Brand colour: links, focus rings and the solid fill, or the start of the gradient. */
        primaryColor: z
          .string()
          .trim()
          .regex(CSS_COLOUR, 'must be a CSS colour')
          .default('#2563eb'),
        /** How the header, launcher, send button and visitor bubbles are filled. */
        fill: z.enum(['gradient', 'solid']).default('gradient'),
        /** End colour of the gradient. Default: a shade of primaryColor. Ignored when fill is 'solid'. */
        gradientEnd: z.string().trim().regex(CSS_COLOUR, 'must be a CSS colour').optional(),
        /** Text and icon colour on the fill. Default: black or white, whichever reads best. */
        textColor: z.string().trim().regex(CSS_COLOUR, 'must be a CSS colour').optional(),
        /**
         * Dark mode gradient of the home screen and chat header. Default: deep shades of primaryColor.
         */
        darkGradient: z
          .object({
            start: z.string().trim().regex(CSS_COLOUR, 'must be a CSS colour'),
            end: z.string().trim().regex(CSS_COLOUR, 'must be a CSS colour'),
          })
          .optional(),
        position: z.enum(['bottom-right', 'bottom-left']).default('bottom-right'),
        borderRadius: z.number().int().min(0).max(32).default(22),
        showBranding: z.boolean().default(false),
      })
      .prefault({}),
    initialMessage: z
      .object({
        enabled: z.boolean().default(true),
        text: z.string().trim().min(1).max(300).default('Hi there! Have a question? I can help.'),
        delayMs: z.number().int().min(0).max(120000).default(3000),
        showOnce: z.boolean().default(true),
      })
      .prefault({}),
    /** Origins allowed to call the public chat/config API. Same-origin requests are always allowed. */
    allowedOrigins: z.array(z.union([z.string().trim().min(1), z.instanceof(RegExp)])).default([]),
  })
  .prefault({});

const rateLimitSchema = z.object({
  windowMs: z.number().int().min(1000).max(86_400_000),
  max: z.number().int().min(1).max(100_000),
});

const securitySchema = z
  .object({
    /** Trust X-Forwarded-For. `true` = one proxy hop, a number = that many hops. */
    trustProxy: z.union([z.boolean(), z.number().int().min(0).max(10)]).default(false),
    chatRateLimit: rateLimitSchema.default({ windowMs: 60_000, max: 20 }),
    adminRateLimit: rateLimitSchema.default({ windowMs: 60_000, max: 120 }),
    authFailureLimit: rateLimitSchema.default({ windowMs: 15 * 60_000, max: 10 }),
    maxBodyBytes: z
      .number()
      .int()
      .min(1024)
      .max(5_000_000)
      .default(64 * 1024),
    maxMessageLength: z.number().int().min(1).max(32_000).default(2000),
    maxHistoryMessages: z.number().int().min(0).max(100).default(10),
    maxUploadBytes: z
      .number()
      .int()
      .min(1024)
      .max(200 * 1024 * 1024)
      .default(10 * 1024 * 1024),
    maxConcurrentIngestions: z.number().int().min(1).max(16).default(2),
  })
  .prefault({});

const ingestionSchema = z
  .object({
    chunkSize: z.number().int().min(100).max(8000).default(1000),
    chunkOverlap: z.number().int().min(0).max(4000).default(200),
    embeddingBatchSize: z.number().int().min(1).max(2048).default(64),
    /** Most data rows one CSV, XLSX or SQL upload may hold, across all its sheets. Each row is embedded. */
    maxTableRows: z.number().int().min(1).max(1_000_000).default(20_000),
  })
  .prefault({})
  .refine((i) => i.chunkOverlap < i.chunkSize, {
    message: 'chunkOverlap must be smaller than chunkSize',
    path: ['chunkOverlap'],
  });

const retrievalSchema = z
  .object({
    /**
     * 'per-source': every collection contributes exactly its own topK chunks.
     * 'global': all hits are ranked together by score and only the best maxContextChunks are kept.
     */
    mode: z.enum(['per-source', 'global']).default('per-source'),
    /** 'global' mode only: total chunks sent to the model (default 6). Ignored in 'per-source'. */
    maxContextChunks: z.number().int().min(1).max(100).optional(),
    /** Safety limit for retrieved text in both modes. Trimmed fairly across sources. */
    maxContextChars: z.number().int().min(500).max(400_000).default(8000),
    minScore: z.number().min(-1).max(1).default(0),
  })
  .prefault({});

const ticketText = (fallback: string) => z.string().trim().min(1).max(300).default(fallback);

const ticketsSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Receives each ticket. Save it wherever your team works: helpdesk, database, email. */
    onCreate: fn<TicketCreateHandler>('tickets.onCreate').optional(),
    /** Returns the signed-in visitor's details so they need not type them. */
    identify: fn<TicketIdentifyHandler>('tickets.identify').optional(),
    /**
     * Let the assistant offer a ticket, in its own words, when it is truly stuck or the visitor
     * asks for a person. With false, tickets only start from your page (data-chatbot-support).
     */
    autoOffer: z.boolean().default(true),
    /**
     * What the visitor must give before a ticket is created:
     * - 'ask' (default): the assistant asks for a name and email in the chat, unless `identify`
     *   already knows them.
     * - 'none': nothing is asked. The ticket goes straight to `onCreate` with whatever `identify`
     *   knows. Use `userId` or the request in `onCreate` to find the visitor.
     * - 'login': only signed-in visitors can create a ticket (`identify` returns an email or a
     *   userId). Others are told to sign in first. Nothing is asked either. Needs `identify`.
     */
    contact: z.enum(['ask', 'none', 'login']).default('ask'),
    /** Tickets created per IP. Separate from the chat limit. */
    rateLimit: rateLimitSchema.default({ windowMs: 60 * 60_000, max: 5 }),
    /** Longest time onCreate may take. */
    timeoutMs: z.number().int().min(1000).max(120_000).default(15_000),
    text: z
      .object({
        /** First message when the visitor uses your page's support button (no model call). */
        start: ticketText('What do you need help with?'),
        /**
         * Added by the server once onCreate succeeded. {reference} and {email} (masked) are filled
         * in when known: without a reference the placeholder is dropped, and without an email the
         * sentence that contains {email} is dropped.
         */
        created: ticketText(
          'Your ticket {reference} has been created. Our team will reply to {email}.',
        ),
        /** onCreate failed or timed out: nothing the visitor can fix, so no advice about details. */
        failed: ticketText(
          "Sorry, we couldn't create your ticket right now. Please try again in a moment.",
        ),
        /** contact: 'ask' only: the details were invalid or do not match what the visitor typed. */
        invalidDetails: ticketText(
          "Sorry, I couldn't create your ticket. Please check your details and try again.",
        ),
        /** The visitor reached the ticket limit (rateLimit). Ticket mode ends: waiting is the only fix. */
        rateLimited: ticketText(
          "You've reached the limit for support tickets for now. Please try again later.",
        ),
        /** contact: 'login': told to a visitor who is not signed in when they agree to a ticket. */
        loginRequired: ticketText(
          "You need to sign in first. I can't create a support ticket until you do.",
        ),
      })
      .prefault({}),
  })
  .prefault({})
  .superRefine((t, ctx) => {
    if (t.enabled && !t.onCreate) {
      ctx.addIssue({
        code: 'custom',
        path: ['onCreate'],
        message: 'is required when tickets are enabled',
      });
    }
    if (t.enabled && t.contact === 'login' && !t.identify) {
      ctx.addIssue({
        code: 'custom',
        path: ['identify'],
        message: "is required when contact is 'login' (it tells the server who is signed in)",
      });
    }
  });

export const chatbotConfigSchema = z.object({
  llm: llmSchema,
  vectorDb: vectorDbSchema,
  dashboard: dashboardSchema,
  widget: widgetSchema,
  security: securitySchema,
  ingestion: ingestionSchema,
  retrieval: retrievalSchema,
  tickets: ticketsSchema,
  /** URL prefix for the API routes (relative to where the middleware is mounted). */
  apiBasePath: basePath.default('/api'),
  logger: objectWith<Logger>('logger', 'warn').optional(),
  logLevel: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  /** Override the directory holding the bundled dashboard and widget assets. */
  assetsDir: z.string().optional(),
});

/** Configuration accepted by `createChatbot`. Optional fields have safe defaults. */
export type ChatbotConfig = z.input<typeof chatbotConfigSchema>;
/** Configuration after validation and defaults. */
export type ResolvedChatbotConfig = z.output<typeof chatbotConfigSchema>;
export type ResolvedWidgetConfig = ResolvedChatbotConfig['widget'];
export type ResolvedVectorDbConfig = ResolvedChatbotConfig['vectorDb'];
export type ResolvedLlmConfig = ResolvedChatbotConfig['llm'];
export type ResolvedTicketsConfig = ResolvedChatbotConfig['tickets'];

/** Validates config and applies defaults. Throws `ChatbotConfigError` listing every problem. */
export function resolveConfig(config: ChatbotConfig): ResolvedChatbotConfig {
  const result = chatbotConfigSchema.safeParse(config);
  if (!result.success) {
    throw new ChatbotConfigError(
      result.error.issues.map(
        (i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`,
      ),
    );
  }
  const cfg = result.data;
  if (cfg.dashboard.enabled && cfg.apiBasePath === cfg.dashboard.basePath) {
    throw new ChatbotConfigError(['dashboard.basePath must differ from apiBasePath']);
  }
  return cfg;
}

/** Identity helper that gives editor type checking for config objects. */
export function defineConfig(config: ChatbotConfig): ChatbotConfig {
  return config;
}
