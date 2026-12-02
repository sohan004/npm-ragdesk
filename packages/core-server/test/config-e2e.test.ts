/**
 * End-to-end checks for every configuration option: each test boots a real HTTP server with a
 * specific config and verifies the option's observable effect (not just that it validates).
 * The LLM is faked so results are deterministic; real providers are covered elsewhere.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryVectorStore } from '../src/adapters/vector/memory.js';
import { createChatbot, type Chatbot } from '../src/chatbot.js';
import type { PublicWidgetConfig } from '../src/config/public-config.js';
import type { ChatbotConfig } from '../src/config/schema.js';
import type {
  EmbeddingPurpose,
  ExternalCollectionConfig,
  Logger,
  ManagedCollectionInit,
  SearchHit,
  StoredChunk,
} from '../src/types.js';
import {
  basic,
  FakeChat,
  FakeEmbeddings,
  lastMessage,
  listen,
  parseSse,
  silentLogger,
} from './helpers.js';

const ADMIN = { username: 'admin', password: 'e2e-test-password' };
const AUTH = basic(ADMIN.username, ADMIN.password);
const MUTATE = { authorization: AUTH, 'x-chatbot-request': '1' };

/** Records what the store is asked to do. */
class SpyStore extends MemoryVectorStore {
  init?: ManagedCollectionInit;
  managedTopK: number[] = [];
  externalTopK: Record<string, number> = {};
  upserted: StoredChunk[] = [];
  override async initManagedCollection(init: ManagedCollectionInit) {
    this.init = init;
    return super.initManagedCollection(init);
  }
  override async searchManaged(vector: number[], topK: number): Promise<SearchHit[]> {
    this.managedTopK.push(topK);
    return super.searchManaged(vector, topK);
  }
  override async searchExternal(
    c: ExternalCollectionConfig,
    vector: number[],
  ): Promise<SearchHit[]> {
    this.externalTopK[c.name] = c.topK;
    return super.searchExternal(c, vector);
  }
  override async upsertChunks(chunks: StoredChunk[]) {
    this.upserted.push(...chunks);
    return super.upsertChunks(chunks);
  }
}

/** Embeddings that record batch sizes and can be slowed down to observe concurrency. */
class SpyEmbeddings extends FakeEmbeddings {
  batches: number[] = [];
  inFlight = 0;
  maxInFlight = 0;
  constructor(private readonly delayMs = 0) {
    super();
  }
  override async embed(texts: string[], purpose?: EmbeddingPurpose): Promise<number[][]> {
    if (purpose === 'document') this.batches.push(texts.length);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      return await super.embed(texts);
    } finally {
      this.inFlight--;
    }
  }
}

interface Harness {
  url: string;
  bot: Chatbot;
  chat: FakeChat;
  embeddings: SpyEmbeddings;
  store: SpyStore;
}
const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

async function boot(
  overrides: Partial<ChatbotConfig> & { embedDelayMs?: number; reply?: string[] } = {},
): Promise<Harness> {
  const { embedDelayMs, reply, ...config } = overrides;
  const chat = new FakeChat(reply ?? ['The answer.']);
  const embeddings = new SpyEmbeddings(embedDelayMs);
  const store = new SpyStore();
  const bot = createChatbot({
    llm: {
      provider: 'openai',
      chatModel: 'fake',
      embeddingModel: 'fake',
      chatAdapter: chat,
      embeddingAdapter: embeddings,
      ...config.llm,
    },
    vectorDb: {
      provider: 'custom',
      adapter: store,
      ...(config.vectorDb as object),
    } as ChatbotConfig['vectorDb'],
    dashboard: config.dashboard ?? { auth: ADMIN },
    logger: silentLogger,
    ...Object.fromEntries(
      Object.entries(config).filter(([k]) => !['llm', 'vectorDb', 'dashboard'].includes(k)),
    ),
  } as ChatbotConfig);
  await bot.ready();
  const { server, url } = await listen(bot.nodeListener());
  open.push(async () => {
    server.close();
    await bot.close();
  });
  return { url, bot, chat, embeddings, store };
}

const post = (url: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

async function ask(
  url: string,
  message: string,
  history: unknown[] = [],
  path = '/api/chat',
  headers: Record<string, string> = {},
) {
  const res = await post(url, path, { message, history }, headers);
  return { status: res.status, events: res.status === 200 ? parseSse(await res.text()) : [], res };
}

function upload(
  url: string,
  name: string,
  text: string,
  headers: Record<string, string> = MUTATE,
  path = '/api/docs/upload',
) {
  const form = new FormData();
  form.append('file', new Blob([text], { type: 'text/plain' }), name);
  return fetch(`${url}${path}`, { method: 'POST', headers, body: form });
}

const LONG_DOC = Array.from(
  { length: 40 },
  (_, i) => `Paragraph ${i} explains refunds, shipping and warranty rule number ${i}.`,
).join('\n\n');

// ---------------------------------------------------------------------------
describe('llm', () => {
  it('systemPrompt reaches the model before the fixed safety rules', async () => {
    const h = await boot({
      llm: {
        provider: 'openai',
        chatModel: 'f',
        embeddingModel: 'f',
        systemPrompt: 'You are Zed, the E2E bot.',
      },
    });
    await ask(h.url, 'hello');
    const system = h.chat.lastRequest!.system;
    expect(system.startsWith('You are Zed, the E2E bot.')).toBe(true);
    expect(system.indexOf('You are Zed')).toBeLessThan(system.indexOf('## Rules'));
  });

  it('uses the built-in prompt when systemPrompt is not set', async () => {
    const h = await boot();
    await ask(h.url, 'hello');
    expect(h.chat.lastRequest!.system).toContain('helpful, friendly support assistant');
    expect(h.chat.lastRequest!.system).toContain('Keep answers short');
  });
});

// ---------------------------------------------------------------------------
describe('vectorDb', () => {
  it('managedCollection.name and the detected dimension are used for the collection', async () => {
    const h = await boot({
      vectorDb: {
        provider: 'custom',
        adapter: new SpyStore(),
        managedCollection: { name: 'my_docs' },
      } as never,
    });
    // A fresh SpyStore was passed via config; check via the status endpoint instead.
    const status = (await (
      await fetch(`${h.url}/api/status`, { headers: { authorization: AUTH } })
    ).json()) as { managedCollection: { name: string } };
    expect(status.managedCollection.name).toBe('my_docs');
  });

  it('managedCollection.topK limits each managed search', async () => {
    const store = new SpyStore();
    const h = await boot({
      vectorDb: { provider: 'custom', adapter: store, managedCollection: { topK: 2 } } as never,
    });
    await ask(h.url, 'refunds');
    expect(store.managedTopK).toEqual([2]);
    expect(store.init?.dimension).toBe(64);
  });

  it('externalCollections are searched with their own topK, described in status, and failures degrade gracefully', async () => {
    const store = new SpyStore();
    const [v] = await new FakeEmbeddings().embed(['warranty lasts two years']);
    store.seedExternal('kb', [
      { id: 'k1', vector: v!, payload: { body: 'Warranty lasts two years.' } },
    ]);
    const h = await boot({
      vectorDb: {
        provider: 'custom',
        adapter: store,
        externalCollections: [
          { name: 'kb', description: 'Knowledge base', contentField: 'body', topK: 7 },
          { name: 'offline', contentField: 'body' },
        ],
      } as never,
      widget: { showSources: true },
    });
    const { events } = await ask(h.url, 'how long is the warranty');
    expect(store.externalTopK).toEqual({ kb: 7 });
    const sources = (
      events.find((e) => e.event === 'sources')!.data as { sources: Array<{ title: string }> }
    ).sources;
    expect(sources.map((s) => s.title)).toContain('kb');
    expect(lastMessage(h.chat.lastRequest!)).toContain('Warranty lasts two years.');
    const status = (await (
      await fetch(`${h.url}/api/status`, { headers: { authorization: AUTH } })
    ).json()) as {
      status: string;
      externalCollections: Array<{ name: string; status: string; description?: string }>;
    };
    expect(status.status).toBe('degraded');
    expect(status.externalCollections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'kb', status: 'connected', description: 'Knowledge base' }),
        expect.objectContaining({ name: 'offline', status: 'unreachable' }),
      ]),
    );
  });

  it("the 'memory' provider works end to end", async () => {
    const bot = createChatbot({
      llm: {
        provider: 'openai',
        chatModel: 'f',
        embeddingModel: 'f',
        chatAdapter: new FakeChat(['ok']),
        embeddingAdapter: new FakeEmbeddings(),
      },
      vectorDb: { provider: 'memory' },
      dashboard: { auth: ADMIN },
      logger: silentLogger,
    });
    const { server, url } = await listen(bot.nodeListener());
    open.push(async () => void server.close());
    expect((await upload(url, 'a.txt', 'memory store text')).status).toBe(201);
    expect((await ask(url, 'memory')).events.at(-1)?.event).toBe('done');
  });
});

// ---------------------------------------------------------------------------
describe('dashboard', () => {
  it('enabled: false removes the dashboard and the whole admin API', async () => {
    const h = await boot({ dashboard: { enabled: false } });
    expect((await fetch(`${h.url}/chatbot-admin/`)).status).toBe(404);
    for (const [method, path] of [
      ['GET', '/api/status'],
      ['GET', '/api/docs'],
      ['POST', '/api/docs/upload'],
      ['POST', '/api/admin/chat'],
    ]) {
      expect((await fetch(`${h.url}${path}`, { method, headers: MUTATE })).status).toBe(404);
    }
    expect((await ask(h.url, 'public chat still works')).status).toBe(200);
  });

  it('basePath moves the dashboard', async () => {
    const assets = makeAssets();
    const h = await boot({
      dashboard: { basePath: '/control-panel', auth: ADMIN },
      assetsDir: assets,
    });
    expect((await fetch(`${h.url}/control-panel/`)).status).toBe(200);
    expect((await fetch(`${h.url}/chatbot-admin/`)).status).toBe(404);
  });

  it('auth.authorize and Basic auth must both pass when both are set', async () => {
    const h = await boot({
      dashboard: { auth: { ...ADMIN, authorize: (req) => req.headers['x-team'] === 'support' } },
    });
    expect((await fetch(`${h.url}/api/docs`, { headers: { authorization: AUTH } })).status).toBe(
      401,
    );
    expect((await fetch(`${h.url}/api/docs`, { headers: { 'x-team': 'support' } })).status).toBe(
      401,
    );
    expect(
      (await fetch(`${h.url}/api/docs`, { headers: { authorization: AUTH, 'x-team': 'support' } }))
        .status,
    ).toBe(200);
  });

  it('an authorize hook that throws denies access instead of crashing', async () => {
    const h = await boot({
      dashboard: {
        auth: {
          authorize: () => {
            throw new Error('session store down');
          },
        },
      },
    });
    expect((await fetch(`${h.url}/api/docs`)).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
describe('widget', () => {
  it('enabled: false removes widget.js, /config and /chat', async () => {
    const h = await boot({ widget: { enabled: false }, assetsDir: makeAssets() });
    expect((await fetch(`${h.url}/api/widget.js`)).status).toBe(404);
    expect((await fetch(`${h.url}/api/config`)).status).toBe(404);
    expect((await post(h.url, '/api/chat', { message: 'x' })).status).toBe(404);
  });

  it('every display option is delivered to the widget exactly as configured', async () => {
    const h = await boot({
      widget: {
        brand: { name: 'Zed Store', logoUrl: '/brand.svg' },
        assistant: { name: 'Zed', avatarUrl: 'https://example.com/logo.png', statusText: 'Sub' },
        home: {
          title: 'Hi',
          returningTitle: 'Hi again',
          subtitle: 'Ask away',
          questionsTitle: 'Try asking',
          questions: ['Where is my order?'],
        },
        placeholder: 'Ask Zed…',
        showSources: true,
        showResetButton: false,
        showTimestamps: false,
        responseMode: 'complete',
        launcher: { iconUrl: '/chat-icon.svg', text: 'Need help?', size: 64, hidden: true },
        theme: {
          mode: 'dark',
          primaryColor: 'hsl(270, 80%, 50%)',
          fill: 'gradient',
          gradientEnd: '#ec4899',
          textColor: '#fefefe',
          darkGradient: { start: '#3a1394', end: '#0e0830' },
          position: 'bottom-left',
          borderRadius: 4,
          showBranding: true,
        },
        initialMessage: { enabled: false, text: 'Yo', delayMs: 500, showOnce: false },
      },
      security: { maxMessageLength: 123, maxHistoryMessages: 3 },
    });
    const cfg = await (await fetch(`${h.url}/api/config`)).json();
    expect(cfg).toEqual({
      brand: { name: 'Zed Store', logoUrl: '/brand.svg' },
      assistant: { name: 'Zed', avatarUrl: 'https://example.com/logo.png', statusText: 'Sub' },
      home: {
        title: 'Hi',
        returningTitle: 'Hi again',
        subtitle: 'Ask away',
        questions: { title: 'Try asking', items: ['Where is my order?'] },
      },
      placeholder: 'Ask Zed…',
      showSources: true,
      showResetButton: false,
      showTimestamps: false,
      responseMode: 'complete',
      launcher: { iconUrl: '/chat-icon.svg', text: 'Need help?', size: 64, hidden: true },
      theme: {
        mode: 'dark',
        primaryColor: 'hsl(270, 80%, 50%)',
        fill: 'gradient',
        gradientEnd: '#ec4899',
        textColor: '#fefefe',
        darkGradient: { start: '#3a1394', end: '#0e0830' },
        position: 'bottom-left',
        borderRadius: 4,
        showBranding: true,
      },
      initialMessage: { enabled: false, text: 'Yo', delayMs: 500, showOnce: false },
      limits: { maxMessageLength: 123, maxHistoryMessages: 3 },
      tickets: null,
    });
  });

  it('defaults: home screen on, no brand logo, generic assistant', async () => {
    const h = await boot({});
    const cfg = (await (await fetch(`${h.url}/api/config`)).json()) as PublicWidgetConfig;
    expect(cfg.brand).toEqual({ name: null, logoUrl: null });
    expect(cfg.assistant).toEqual({ name: 'Assistant', avatarUrl: null, statusText: null });
    expect(cfg.home).toEqual({
      title: 'Hello! How can we help today?',
      returningTitle: 'Welcome back! How can we help?',
      subtitle: null,
      questions: null,
    });
    expect(cfg.showResetButton).toBe(false);
    expect(cfg.theme.borderRadius).toBe(22);
    expect(cfg.theme.darkGradient).toBeNull();
    expect(cfg).not.toHaveProperty('aiName');
  });

  it('home.questions: sends the questions card, and rejects more than five', async () => {
    const h = await boot({
      widget: { home: { questions: [' Where is my order? ', 'How much is delivery?'] } },
    });
    const cfg = (await (await fetch(`${h.url}/api/config`)).json()) as PublicWidgetConfig;
    expect(cfg.home?.questions).toEqual({
      title: 'Popular questions',
      items: ['Where is my order?', 'How much is delivery?'],
    });
    await expect(
      boot({ widget: { home: { questions: ['a', 'b', 'c', 'd', 'e', 'f'] } } }),
    ).rejects.toThrow();
  });

  it('home.enabled: false sends no home screen', async () => {
    const h = await boot({ widget: { home: { enabled: false } } });
    const cfg = (await (await fetch(`${h.url}/api/config`)).json()) as PublicWidgetConfig;
    expect(cfg.home).toBeNull();
  });

  it('still honours the deprecated aiName, logoUrl and subtitle, with a warning', async () => {
    const warnings: string[] = [];
    const h = await boot({
      widget: { aiName: 'Old', logoUrl: '/old.png', subtitle: 'Old sub' },
      logger: { ...silentLogger, warn: (m: string) => warnings.push(m) },
    });
    const cfg = (await (await fetch(`${h.url}/api/config`)).json()) as PublicWidgetConfig;
    expect(cfg.assistant).toEqual({ name: 'Old', avatarUrl: '/old.png', statusText: 'Old sub' });
    expect(warnings.filter((m) => m.includes('is deprecated'))).toHaveLength(3);
  });

  it('rejects unsafe logo URLs and odd colours', async () => {
    const bad: Array<Partial<ChatbotConfig>['widget']> = [
      { brand: { logoUrl: 'javascript:alert(1)' } },
      { theme: { darkGradient: { start: 'red;x', end: '#000' } } },
    ];
    for (const widget of bad) await expect(boot({ widget })).rejects.toThrow();
  });

  it('allowedOrigins accepts exact origins and regular expressions, and rejects others', async () => {
    const h = await boot({
      widget: { allowedOrigins: ['https://shop.example.com', /^https:\/\/[a-z]+\.partner\.org$/] },
    });
    const check = async (origin: string) =>
      (await fetch(`${h.url}/api/config`, { headers: { origin } })).status;
    expect(await check('https://shop.example.com')).toBe(200);
    expect(await check('https://blog.partner.org')).toBe(200);
    expect(await check('https://evil.example.com')).toBe(403);
    expect(await check('https://blog.partner.org.evil.com')).toBe(403);
  });
});

// ---------------------------------------------------------------------------
describe('security', () => {
  it('trustProxy decides whether X-Forwarded-For separates visitors', async () => {
    const run = async (trustProxy: boolean) => {
      const h = await boot({
        security: { trustProxy, chatRateLimit: { windowMs: 60_000, max: 1 } },
      });
      const a = await post(
        h.url,
        '/api/chat',
        { message: 'a' },
        { 'x-forwarded-for': '203.0.113.1' },
      );
      await a.text();
      const b = await post(
        h.url,
        '/api/chat',
        { message: 'b' },
        { 'x-forwarded-for': '203.0.113.2' },
      );
      await b.text();
      return b.status;
    };
    expect(await run(true)).toBe(200); // different visitors behind a trusted proxy
    expect(await run(false)).toBe(429); // header ignored: both are the same socket address
  });

  it('chatRateLimit and adminRateLimit are enforced separately', async () => {
    const h = await boot({
      security: {
        chatRateLimit: { windowMs: 60_000, max: 2 },
        adminRateLimit: { windowMs: 60_000, max: 3 },
      },
    });
    const chats = [];
    for (let i = 0; i < 3; i++) {
      const r = await post(h.url, '/api/chat', { message: `m${i}` });
      await r.text();
      chats.push(r.status);
    }
    expect(chats).toEqual([200, 200, 429]);
    const admin = [];
    for (let i = 0; i < 4; i++)
      admin.push((await fetch(`${h.url}/api/docs`, { headers: { authorization: AUTH } })).status);
    expect(admin).toEqual([200, 200, 200, 429]);
  });

  it('authFailureLimit locks out an IP after repeated wrong passwords', async () => {
    const h = await boot({ security: { authFailureLimit: { windowMs: 60_000, max: 2 } } });
    const statuses = [];
    for (let i = 0; i < 3; i++)
      statuses.push(
        (await fetch(`${h.url}/api/docs`, { headers: { authorization: basic('admin', 'wrong') } }))
          .status,
      );
    expect(statuses).toEqual([401, 401, 429]);
    expect((await fetch(`${h.url}/api/docs`, { headers: { authorization: AUTH } })).status).toBe(
      429,
    );
  });

  it('maxBodyBytes, maxMessageLength and maxUploadBytes are enforced', async () => {
    const h = await boot({
      security: { maxBodyBytes: 2048, maxMessageLength: 50, maxUploadBytes: 2048 },
    });
    expect((await post(h.url, '/api/chat', { message: 'x'.repeat(51) })).status).toBe(400);
    expect((await post(h.url, '/api/chat', { message: 'ok', pad: 'y'.repeat(3000) })).status).toBe(
      413,
    );
    expect((await upload(h.url, 'big.txt', 'z'.repeat(3000))).status).toBe(413);
    expect((await upload(h.url, 'small.txt', 'small file')).status).toBe(201);
  });

  it('maxHistoryMessages limits the conversation sent to the model', async () => {
    const h = await boot({ security: { maxHistoryMessages: 2 } });
    const history = Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: `turn ${i}`,
    }));
    await ask(h.url, 'latest', history);
    const sent = h.chat.lastRequest!.messages;
    // The last 2 history messages plus the new one, which carries the reference material.
    expect(sent.slice(0, -1).map((m) => m.content)).toEqual(['turn 4', 'turn 5']);
    expect(sent.at(-1)!.content.endsWith('\n\nlatest')).toBe(true);
    expect(JSON.stringify(sent)).not.toContain('turn 3');
  });

  it('maxConcurrentIngestions limits parallel processing of uploads', async () => {
    const h = await boot({ security: { maxConcurrentIngestions: 1 }, embedDelayMs: 50 });
    const results = await Promise.all(
      [1, 2, 3].map((i) => upload(h.url, `f${i}.txt`, `document ${i} text`)),
    );
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(h.embeddings.maxInFlight).toBe(1);
  });
});

// ---------------------------------------------------------------------------
describe('ingestion', () => {
  it('chunkSize and chunkOverlap shape the stored chunks', async () => {
    const h = await boot({ ingestion: { chunkSize: 300, chunkOverlap: 60 } });
    const res = await upload(h.url, 'long.txt', LONG_DOC);
    const { document } = (await res.json()) as { document: { chunkCount: number } };
    expect(document.chunkCount).toBe(h.store.upserted.length);
    expect(document.chunkCount).toBeGreaterThan(5);
    for (const c of h.store.upserted) expect(c.content.length).toBeLessThanOrEqual(300);
    // Consecutive chunks share text (overlap).
    const [a, b] = h.store.upserted;
    expect(b!.content.slice(0, 20).trim().length).toBeGreaterThan(0);
    expect(a!.content).toContain(b!.content.split(' ').slice(0, 3).join(' '));
    // Every chunk carries its metadata.
    for (const c of h.store.upserted)
      expect(c).toMatchObject({ fileName: 'long.txt', chunkCount: document.chunkCount });
  });

  it('embeddingBatchSize caps how many chunks are embedded per request', async () => {
    const h = await boot({ ingestion: { chunkSize: 200, chunkOverlap: 0, embeddingBatchSize: 3 } });
    await upload(h.url, 'long.txt', LONG_DOC);
    expect(h.embeddings.batches.length).toBeGreaterThan(2);
    expect(Math.max(...h.embeddings.batches)).toBeLessThanOrEqual(3);
  });
});

// ---------------------------------------------------------------------------
describe('retrieval', () => {
  async function withDocs(retrieval: ChatbotConfig['retrieval'], managedTopK = 20) {
    const h = await boot({
      retrieval,
      ingestion: { chunkSize: 200, chunkOverlap: 0 },
      vectorDb: {
        provider: 'custom',
        adapter: new SpyStore(),
        managedCollection: { topK: managedTopK },
      } as never,
    });
    for (let i = 0; i < 4; i++) await upload(h.url, `doc${i}.txt`, LONG_DOC);
    await ask(h.url, 'refunds shipping warranty rule');
    return lastMessage(h.chat.lastRequest!);
  }
  const sourceCount = (system: string) => (system.match(/<source id=/g) ?? []).length;

  it("'per-source' (default) sends exactly the collection's topK", async () => {
    expect(sourceCount(await withDocs({}, 3))).toBe(3);
    expect(sourceCount(await withDocs({}, 7))).toBe(7);
  });

  it("'global' mode: maxContextChunks limits how many chunks reach the model", async () => {
    expect(sourceCount(await withDocs({ mode: 'global', maxContextChunks: 1 }))).toBe(1);
    expect(sourceCount(await withDocs({ mode: 'global', maxContextChunks: 3 }))).toBe(3);
    expect(sourceCount(await withDocs({ mode: 'global' }))).toBe(6); // default cap
  });

  it("'per-source' with maxContextChunks set logs a warning and ignores it", async () => {
    const warnings: string[] = [];
    const bot = createChatbot({
      llm: { provider: 'openai', chatModel: 'x', embeddingModel: 'x' },
      vectorDb: { provider: 'memory' },
      dashboard: { enabled: false },
      retrieval: { maxContextChunks: 2 },
      logger: { ...silentLogger, warn: (m: string) => void warnings.push(m) },
    });
    expect(warnings.some((w) => w.includes('maxContextChunks is ignored'))).toBe(true);
    await bot.close();
  });

  it('maxContextChars caps the context size', async () => {
    const small = await withDocs({ mode: 'global', maxContextChunks: 50, maxContextChars: 600 });
    const large = await withDocs({ mode: 'global', maxContextChunks: 50, maxContextChars: 20_000 });
    // The visitor's message starts with the reference block; measure only that block.
    const ctx = (s: string) => s.slice(0, s.indexOf('</reference_material>'));
    const text = (s: string) =>
      ctx(s)
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, '').length;
    expect(text(small)).toBeLessThanOrEqual(600);
    expect(ctx(small).length).toBeLessThan(900); // document text plus source tags
    expect(ctx(large).length).toBeGreaterThan(ctx(small).length);
  });

  it('managed + external over HTTP: per-source honours both topKs, global caps the total', async () => {
    async function run(retrieval: ChatbotConfig['retrieval']) {
      const store = new SpyStore();
      const texts = ['kb one', 'kb two', 'kb three', 'kb four', 'kb five'];
      const vectors = await new FakeEmbeddings().embed(texts);
      store.seedExternal(
        'kb',
        texts.map((t, i) => ({ id: `k${i}`, vector: vectors[i]!, payload: { body: t } })),
      );
      const h = await boot({
        retrieval,
        ingestion: { chunkSize: 200, chunkOverlap: 0 },
        vectorDb: {
          provider: 'custom',
          adapter: store,
          managedCollection: { topK: 2 },
          externalCollections: [{ name: 'kb', contentField: 'body', topK: 3 }],
        } as never,
      });
      await upload(h.url, 'doc.txt', LONG_DOC);
      await ask(h.url, 'kb refunds');
      const ctx = lastMessage(h.chat.lastRequest!);
      return {
        total: sourceCount(ctx),
        kb: (ctx.match(/<source id="\d+" title="kb">/g) ?? []).length,
      };
    }
    expect(await run({})).toEqual({ total: 5, kb: 3 });
    expect((await run({ mode: 'global', maxContextChunks: 2 })).total).toBe(2);
  });

  it('contentField and contextFields: labels reach the model, other fields do not', async () => {
    const store = new SpyStore();
    const [v] = await new FakeEmbeddings().embed(['gift cards expire']);
    store.seedExternal('faq', [
      {
        id: 'f1',
        vector: v!,
        payload: {
          answer: 'Gift cards never expire.',
          question: 'Do gift\ncards expire?',
          category: 'Billing',
          email: 'private@example.invalid',
        },
      },
    ]);
    const lines: string[] = [];
    const h = await boot({
      logger: { debug() {}, info() {}, warn: (m) => lines.push(m), error() {} },
      vectorDb: {
        provider: 'custom',
        adapter: store,
        externalCollections: [
          {
            name: 'faq',
            contentField: 'answer',
            contextFields: ['question', 'category', 'url'],
            outputFields: ['email'],
          },
        ],
      } as never,
    });
    await ask(h.url, 'gift cards expire');
    const system = lastMessage(h.chat.lastRequest!);
    expect(system).toContain(
      '<source id="1" title="faq">\nquestion: Do gift cards expire?\ncategory: Billing\nGift cards never expire.\n</source>',
    );
    expect(system).not.toContain('private@example.invalid');
    expect(lines.some((l) => l.includes('outputFields was removed'))).toBe(true);
    // 'url' is configured but the records lack it: reported at startup and in status.
    expect(
      lines.some((l) => l.includes('External collection "faq": a sample record has no "url"')),
    ).toBe(true);
    const status = (await (
      await fetch(`${h.url}/api/status`, { headers: { authorization: AUTH } })
    ).json()) as { externalCollections: Array<Record<string, unknown>> };
    expect(status.externalCollections[0]).toMatchObject({ name: 'faq', missingFields: ['url'] });
    expect(status.externalCollections[0]).not.toHaveProperty('payloadFields');
  });

  it('a wrong contentField is reported at startup and once at query time', async () => {
    const store = new SpyStore();
    const [v] = await new FakeEmbeddings().embed(['parking']);
    store.seedExternal('kb', [{ id: 'k1', vector: v!, payload: { text: 'Parking is free.' } }]);
    const lines: string[] = [];
    const h = await boot({
      logger: { debug() {}, info() {}, warn: (m) => lines.push(m), error() {} },
      vectorDb: {
        provider: 'custom',
        adapter: store,
        externalCollections: [{ name: 'kb' }],
      } as never,
    });
    expect(
      lines.some((l) =>
        l.includes('"kb": a sample record has no "content" field. Without "content"'),
      ),
    ).toBe(true);
    await ask(h.url, 'parking');
    await ask(h.url, 'parking again');
    expect(
      lines.filter((l) => l.includes('"kb" returned 1 of 1 results with no text')),
    ).toHaveLength(1);
    expect(lastMessage(h.chat.lastRequest!)).not.toContain('title="kb"');
  });

  it('minScore drops weak matches', async () => {
    const system = await withDocs({ minScore: 0.9999 });
    expect(sourceCount(system)).toBe(0);
    expect(system).toContain('No relevant reference material was found');
  });
});

// ---------------------------------------------------------------------------
describe('top-level options', () => {
  it('apiBasePath moves every API route', async () => {
    const h = await boot({ apiBasePath: '/bot', assetsDir: makeAssets() });
    expect((await fetch(`${h.url}/bot/config`)).status).toBe(200);
    expect((await fetch(`${h.url}/bot/widget.js`)).status).toBe(200);
    expect((await ask(h.url, 'hi', [], '/bot/chat')).status).toBe(200);
    expect((await fetch(`${h.url}/bot/docs`, { headers: { authorization: AUTH } })).status).toBe(
      200,
    );
    expect((await fetch(`${h.url}/api/config`)).status).toBe(404);
    const index = await (await fetch(`${h.url}/chatbot-admin/`)).text();
    expect(index).toContain('content="/bot"');
  });

  it('a custom logger receives log messages', async () => {
    const lines: string[] = [];
    const logger: Logger = {
      debug: () => {},
      info: (m) => lines.push(`info ${m}`),
      warn: (m) => lines.push(`warn ${m}`),
      error: (m) => lines.push(`error ${m}`),
    };
    const h = await boot({
      logger,
      vectorDb: {
        provider: 'custom',
        adapter: new SpyStore(),
        externalCollections: [{ name: 'missing', contentField: 'x' }],
      } as never,
    });
    await upload(h.url, 'a.txt', 'log me');
    expect(lines.some((l) => l.startsWith('info Chatbot ready'))).toBe(true);
    expect(lines.some((l) => l.startsWith('warn External collection "missing"'))).toBe(true);
    expect(lines.some((l) => l.startsWith('info Document ingested'))).toBe(true);
  });

  it('assetsDir serves a custom widget and dashboard', async () => {
    const dir = makeAssets('/* custom widget build */');
    const h = await boot({ assetsDir: dir });
    expect(await (await fetch(`${h.url}/api/widget.js`)).text()).toBe('/* custom widget build */');
  });
});

function makeAssets(widget = '/* widget */'): string {
  const dir = mkdtempSync(join(tmpdir(), 'chatbot-e2e-'));
  mkdirSync(join(dir, 'dashboard'), { recursive: true });
  writeFileSync(
    join(dir, 'dashboard', 'index.html'),
    '<meta name="chatbot-api-base" content="__CHATBOT_API_BASE__">',
  );
  writeFileSync(join(dir, 'widget.js'), widget);
  return dir;
}

describe('widget.theme fill', () => {
  const themeOf = async (h: { url: string }) =>
    ((await (await fetch(`${h.url}/api/config`)).json()) as { theme: Record<string, unknown> })
      .theme;

  it('defaults to a gradient with automatic end and text colours', async () => {
    const theme = await themeOf(await boot());
    expect(theme).toMatchObject({ fill: 'gradient', gradientEnd: null, textColor: null });
  });

  it('a solid fill never sends a gradient end', async () => {
    const theme = await themeOf(
      await boot({ widget: { theme: { fill: 'solid', gradientEnd: '#ec4899' } } }),
    );
    expect(theme).toMatchObject({ fill: 'solid', gradientEnd: null });
  });

  it('rejects colours that are not CSS colours', async () => {
    const { resolveConfig } = await import('../src/config/schema.js');
    const base = {
      llm: { provider: 'openai' as const, chatModel: 'x', embeddingModel: 'y' },
      vectorDb: { provider: 'memory' as const },
      dashboard: { enabled: false },
    };
    for (const theme of [
      { gradientEnd: 'red; } body { display:none' },
      { textColor: 'url(https://evil.example/x)' },
      { fill: 'stripes' },
    ]) {
      expect(() => resolveConfig({ ...base, widget: { theme } } as never)).toThrow();
    }
    expect(() =>
      resolveConfig({
        ...base,
        widget: {
          theme: { fill: 'gradient', gradientEnd: 'rgb(236, 72, 153)', textColor: 'white' },
        },
      }),
    ).not.toThrow();
  });
});

describe('widget.launcher', () => {
  it('defaults to the built-in round button', async () => {
    const h = await boot();
    const cfg = (await (await fetch(`${h.url}/api/config`)).json()) as { launcher: unknown };
    expect(cfg.launcher).toEqual({ iconUrl: null, text: null, size: 56, hidden: false });
  });

  it('rejects unsafe icon URLs and out-of-range sizes', async () => {
    const { resolveConfig } = await import('../src/config/schema.js');
    const base = {
      llm: { provider: 'openai' as const, chatModel: 'x', embeddingModel: 'y' },
      vectorDb: { provider: 'memory' as const },
      dashboard: { enabled: false },
    };
    expect(() =>
      resolveConfig({ ...base, widget: { launcher: { iconUrl: 'javascript:alert(1)' } } }),
    ).toThrow();
    expect(() =>
      resolveConfig({ ...base, widget: { launcher: { iconUrl: '//evil.example/x.png' } } }),
    ).toThrow();
    expect(() => resolveConfig({ ...base, widget: { launcher: { size: 20 } } })).toThrow();
    expect(() =>
      resolveConfig({ ...base, widget: { launcher: { text: 'x'.repeat(41) } } }),
    ).toThrow();
    expect(() =>
      resolveConfig({
        ...base,
        widget: { launcher: { iconUrl: 'https://cdn.example.com/i.svg', size: 72 } },
      }),
    ).not.toThrow();
  });
});
