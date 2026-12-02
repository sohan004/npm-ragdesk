import { describe, expect, it, vi } from 'vitest';
import { AnthropicChatAdapter } from '../src/adapters/llm/anthropic.js';
import { BedrockChatAdapter, BedrockEmbeddingAdapter } from '../src/adapters/llm/bedrock.js';
import { FallbackChatAdapter } from '../src/adapters/llm/fallback.js';
import { embeddingDimensionsFor } from '../src/adapters/llm/index.js';
import { GeminiChatAdapter, GeminiEmbeddingAdapter } from '../src/adapters/llm/gemini.js';
import type { ChatModelAdapter } from '../src/types.js';
import { OpenAIChatAdapter, OpenAIEmbeddingAdapter } from '../src/adapters/llm/openai.js';
import { silentLogger } from './helpers.js';

async function collect(it: AsyncIterable<string>): Promise<string> {
  let s = '';
  for await (const t of it) s += t;
  return s;
}

async function* gen<T>(items: T[]): AsyncGenerator<T> {
  for (const i of items) yield i;
}

const req = { system: 'SYS', messages: [{ role: 'user' as const, content: 'hi' }] };

describe('OpenAI adapters', () => {
  it('streams chat with system message and max_completion_tokens', async () => {
    const create = vi.fn(async () =>
      gen([
        { choices: [{ delta: { content: 'Hel' } }] },
        { choices: [{ delta: {} }] },
        { choices: [{ delta: { content: 'lo' } }] },
      ]),
    );
    const client = { chat: { completions: { create } } } as never;
    const out = await collect(
      new OpenAIChatAdapter(client, 'gpt-x', { maxTokens: 50, temperature: 0.2 }).streamChat(req),
    );
    expect(out).toBe('Hello');
    expect(create).toHaveBeenCalledWith(
      {
        model: 'gpt-x',
        stream: true,
        max_completion_tokens: 50,
        temperature: 0.2,
        messages: [
          { role: 'system', content: 'SYS' },
          { role: 'user', content: 'hi' },
        ],
      },
      undefined,
    );
  });

  it('returns embeddings in input order', async () => {
    const create = vi.fn(async () => ({
      data: [
        { index: 1, embedding: [2] },
        { index: 0, embedding: [1] },
      ],
    }));
    const e = new OpenAIEmbeddingAdapter(
      { embeddings: { create } } as never,
      'text-embedding-3-small',
      256,
    );
    expect(await e.embed(['a', 'b'], 'document')).toEqual([[1], [2]]);
    expect(create).toHaveBeenCalledWith({
      model: 'text-embedding-3-small',
      input: ['a', 'b'],
      encoding_format: 'float',
      dimensions: 256,
    });
  });
});

describe('Anthropic adapter', () => {
  const events = [
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi ' } },
    { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hidden' } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'there' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
  ];

  it('uses effort and refusal fallback, never temperature', async () => {
    const stream = vi.fn(() => gen(events));
    const warn = vi.fn();
    const client = { beta: { messages: { stream } }, messages: { stream: vi.fn() } } as never;
    const a = new AnthropicChatAdapter(
      client,
      'claude-opus-5-5',
      { maxTokens: 1024, effort: 'low', refusalFallback: true, temperature: 0.5 },
      { ...silentLogger, warn },
    );
    expect(await collect(a.streamChat(req))).toBe('Hi there');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('temperature is ignored'));
    const params = (stream.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(params).toEqual({
      model: 'claude-opus-5-5',
      max_tokens: 1024,
      system: 'SYS',
      messages: req.messages,
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    expect(params).not.toHaveProperty('temperature');
  });

  it('uses the non-beta endpoint without fallback and reports refusals', async () => {
    const stream = vi.fn(() => gen([{ type: 'message_delta', delta: { stop_reason: 'refusal' } }]));
    const client = { beta: { messages: { stream: vi.fn() } }, messages: { stream } } as never;
    const a = new AnthropicChatAdapter(
      client,
      'claude-opus-5-5',
      { maxTokens: 10, effort: 'medium', refusalFallback: false },
      silentLogger,
    );
    expect(await collect(a.streamChat(req))).toMatch(/can't help/);
    expect(stream).toHaveBeenCalledOnce();
  });
});

describe('Bedrock adapters', () => {
  class Cmd {
    constructor(readonly input: Record<string, unknown>) {}
  }
  const mod = {
    ConverseStreamCommand: class extends Cmd {},
    InvokeModelCommand: class extends Cmd {},
  } as never;

  it('streams via Converse', async () => {
    const send = vi.fn(async () => ({
      stream: gen([
        { contentBlockDelta: { delta: { text: 'A' } } },
        { messageStop: {} },
        { contentBlockDelta: { delta: { text: 'B' } } },
      ]),
    }));
    const a = new BedrockChatAdapter({ client: { send } as never, mod }, 'anthropic.claude-x', {
      maxTokens: 99,
    });
    expect(await collect(a.streamChat(req))).toBe('AB');
    const cmd = (send.mock.calls[0] as unknown[])[0] as Cmd;
    expect(cmd.input).toEqual({
      modelId: 'anthropic.claude-x',
      system: [{ text: 'SYS' }],
      messages: [{ role: 'user', content: [{ text: 'hi' }] }],
      inferenceConfig: { maxTokens: 99 },
    });
  });

  const bodyOf = (send: ReturnType<typeof vi.fn>, i = 0) =>
    JSON.parse(
      new TextDecoder().decode(
        ((send.mock.calls[i] as unknown[])[0] as Cmd).input.body as Uint8Array,
      ),
    ) as Record<string, unknown>;
  const reply = (obj: unknown) => ({ body: new TextEncoder().encode(JSON.stringify(obj)) });

  it('builds Titan V2 and G1 request bodies correctly', async () => {
    const send = vi.fn(async () => reply({ embedding: [0.1, 0.2] }));
    await new BedrockEmbeddingAdapter(
      { client: { send } as never, mod },
      'amazon.titan-embed-text-v2:0',
      512,
    ).embed(['x'], 'document');
    expect(bodyOf(send)).toEqual({ inputText: 'x', dimensions: 512, normalize: true });
    await new BedrockEmbeddingAdapter(
      { client: { send } as never, mod },
      'amazon.titan-embed-text-v1',
    ).embed(['y'], 'document');
    expect(bodyOf(send, 1)).toEqual({ inputText: 'y' });
  });

  it('builds Cohere v3 and v4 request bodies and batches by 96', async () => {
    const send = vi.fn(async (cmd: Cmd) => {
      const n = (
        JSON.parse(new TextDecoder().decode(cmd.input.body as Uint8Array)) as { texts: string[] }
      ).texts.length;
      return reply({ embeddings: Array.from({ length: n }, () => [1]) });
    });
    const v3 = new BedrockEmbeddingAdapter(
      { client: { send } as never, mod },
      'cohere.embed-english-v3',
    );
    expect(
      await v3.embed(
        Array.from({ length: 100 }, () => 't'),
        'query',
      ),
    ).toHaveLength(100);
    expect(send).toHaveBeenCalledTimes(2);
    expect(bodyOf(send)).toMatchObject({ input_type: 'search_query', truncate: 'END' });
    const v4 = new BedrockEmbeddingAdapter(
      { client: { send } as never, mod },
      'cohere.embed-v4:0',
      1024,
    );
    await v4.embed(['t'], 'document');
    expect(bodyOf(send, 2)).toEqual({
      texts: ['t'],
      input_type: 'search_document',
      truncate: 'RIGHT',
      output_dimension: 1024,
    });
  });

  it('rejects unsupported embedding models clearly', async () => {
    const e = new BedrockEmbeddingAdapter(
      { client: { send: vi.fn() } as never, mod },
      'meta.llama-x',
    );
    await expect(e.embed(['x'], 'document')).rejects.toThrow(/Unsupported Bedrock embedding model/);
  });
});

describe('Gemini adapters', () => {
  it('streams chat with model role mapping and system instruction', async () => {
    const generateContentStream = vi.fn(async () =>
      gen([{ text: 'Hel' }, { text: undefined }, { text: 'lo' }]),
    );
    const client = { models: { generateContentStream } } as never;
    const history = {
      system: 'SYS',
      messages: [
        { role: 'user' as const, content: 'hi' },
        { role: 'assistant' as const, content: 'hello' },
        { role: 'user' as const, content: 'refunds?' },
      ],
    };
    const out = await collect(
      new GeminiChatAdapter(client, 'gemini-x', { maxTokens: 300 }).streamChat(history),
    );
    expect(out).toBe('Hello');
    expect(generateContentStream).toHaveBeenCalledWith({
      model: 'gemini-x',
      contents: [
        { role: 'user', parts: [{ text: 'hi' }] },
        { role: 'model', parts: [{ text: 'hello' }] },
        { role: 'user', parts: [{ text: 'refunds?' }] },
      ],
      config: { systemInstruction: 'SYS', maxOutputTokens: 300 },
    });
  });

  it('embeds each text separately with prefixes on Gemini Embedding 2, normalised', async () => {
    const embedContent = vi.fn(async () => ({ embeddings: [{ values: [3, 4] }] }));
    const e = new GeminiEmbeddingAdapter(
      { models: { embedContent } } as never,
      'gemini-embedding-2',
      768,
    );
    expect(await e.embed(['a', 'b'], 'document')).toEqual([
      [0.6, 0.8],
      [0.6, 0.8],
    ]);
    expect(embedContent).toHaveBeenCalledTimes(2);
    expect(embedContent).toHaveBeenNthCalledWith(1, {
      model: 'gemini-embedding-2',
      contents: 'title: none | text: a',
      config: { outputDimensionality: 768 },
    });
    await e.embed(['q'], 'query');
    expect(embedContent).toHaveBeenLastCalledWith({
      model: 'gemini-embedding-2',
      contents: 'task: search result | query: q',
      config: { outputDimensionality: 768 },
    });
  });

  it('uses taskType on older embedding models', async () => {
    const embedContent = vi.fn(async () => ({ embeddings: [{ values: [1, 0] }] }));
    const e = new GeminiEmbeddingAdapter(
      { models: { embedContent } } as never,
      'gemini-embedding-001',
    );
    await e.embed(['q'], 'query');
    expect(embedContent).toHaveBeenCalledWith({
      model: 'gemini-embedding-001',
      contents: 'q',
      config: { taskType: 'RETRIEVAL_QUERY' },
    });
    await e.embed(['d'], 'document');
    expect(embedContent).toHaveBeenLastCalledWith({
      model: 'gemini-embedding-001',
      contents: 'd',
      config: { taskType: 'RETRIEVAL_DOCUMENT' },
    });
  });

  it('rejects empty embeddings', async () => {
    const e = new GeminiEmbeddingAdapter(
      { models: { embedContent: vi.fn(async () => ({ embeddings: [] })) } } as never,
      'gemini-embedding-2',
    );
    await expect(e.embed(['x'], 'document')).rejects.toThrow(/empty embedding/);
  });
});

describe('Gemini thinking level', () => {
  it('maps llm.effort to thinkingConfig.thinkingLevel', async () => {
    const { geminiThinkingLevel } = await import('../src/adapters/llm/gemini.js');
    expect(geminiThinkingLevel('low')).toBe('LOW');
    expect(geminiThinkingLevel('max')).toBe('XHIGH');
    const generateContentStream = vi.fn(async () => gen([{ text: 'ok' }]));
    const a = new GeminiChatAdapter({ models: { generateContentStream } } as never, 'g', {
      maxTokens: 10,
      thinkingLevel: 'LOW',
    });
    await collect(a.streamChat(req));
    expect(
      (generateContentStream.mock.calls[0] as unknown as [{ config: unknown }])[0].config,
    ).toMatchObject({ thinkingConfig: { thinkingLevel: 'LOW' } });
  });
});

describe('FallbackChatAdapter', () => {
  const failing = (model: string): ChatModelAdapter => ({
    provider: 'p',
    model,
    // eslint-disable-next-line require-yield
    async *streamChat() {
      throw new Error('503 high demand');
    },
  });
  const working = (model: string, text: string): ChatModelAdapter => ({
    provider: 'p',
    model,
    async *streamChat() {
      yield text;
    },
  });

  it('falls back to the next model when one fails before answering', async () => {
    const warn = vi.fn();
    const a = new FallbackChatAdapter([failing('a'), failing('b'), working('c', 'from c')], {
      ...silentLogger,
      warn,
    });
    expect(await collect(a.streamChat(req))).toBe('from c');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(a.model).toBe('a → b → c');
  });

  it('does not switch models after text has started', async () => {
    const midStream: ChatModelAdapter = {
      provider: 'p',
      model: 'mid',
      async *streamChat() {
        yield 'partial';
        throw new Error('connection reset');
      },
    };
    const a = new FallbackChatAdapter([midStream, working('b', 'never')], silentLogger);
    await expect(collect(a.streamChat(req))).rejects.toThrow('connection reset');
  });

  it('throws the last error when every model fails', async () => {
    const a = new FallbackChatAdapter([failing('a'), failing('b')], silentLogger);
    await expect(collect(a.streamChat(req))).rejects.toThrow('503 high demand');
  });
});

describe('empty model responses', () => {
  it('falls back when a model returns no text', async () => {
    const empty: ChatModelAdapter = { provider: 'p', model: 'empty', async *streamChat() {} };
    const ok: ChatModelAdapter = {
      provider: 'p',
      model: 'ok',
      async *streamChat() {
        yield 'answer';
      },
    };
    const a = new FallbackChatAdapter([empty, ok], silentLogger);
    expect(await collect(a.streamChat(req))).toBe('answer');
  });
});

describe('default embedding dimension', () => {
  it('uses 1024 for models that support reduced dimensions', () => {
    expect(embeddingDimensionsFor('gemini', 'gemini-embedding-2', undefined)).toBe(1024);
    expect(embeddingDimensionsFor('gemini', 'gemini-embedding-001', undefined)).toBe(1024);
    expect(embeddingDimensionsFor('gemini', 'models/gemini-embedding-2', undefined)).toBe(1024);
    expect(embeddingDimensionsFor('openai', 'text-embedding-3-small', undefined)).toBe(1024);
    expect(embeddingDimensionsFor('openai', 'text-embedding-3-large', undefined)).toBe(1024);
    expect(embeddingDimensionsFor('bedrock', 'amazon.titan-embed-text-v2:0', undefined)).toBe(1024);
    expect(embeddingDimensionsFor('bedrock', 'cohere.embed-v4:0', undefined)).toBe(1024);
  });

  it('keeps the native size for models that cannot reduce it', () => {
    expect(embeddingDimensionsFor('openai', 'text-embedding-ada-002', undefined)).toBeUndefined();
    expect(embeddingDimensionsFor('gemini', 'text-embedding-004', undefined)).toBeUndefined();
    expect(
      embeddingDimensionsFor('bedrock', 'amazon.titan-embed-text-v1', undefined),
    ).toBeUndefined();
    expect(embeddingDimensionsFor('bedrock', 'cohere.embed-english-v3', undefined)).toBeUndefined();
  });

  it('a configured dimension always wins', () => {
    expect(embeddingDimensionsFor('gemini', 'gemini-embedding-2', 3072)).toBe(3072);
    expect(embeddingDimensionsFor('openai', 'text-embedding-ada-002', 1536)).toBe(1536);
  });
});
