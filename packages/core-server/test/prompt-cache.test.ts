/**
 * Prompt caching and token usage.
 *
 * Providers cache by exact prefix, so these tests check three things:
 * 1. what each adapter puts on the wire (cache markers in the right places, and nowhere else),
 * 2. that the real provider SDKs accept and serialise those requests, and that usage is read
 *    back correctly (a local server stands in for the provider),
 * 3. that the prompt layout is stable: the system prompt never changes between questions and the
 *    conversation only grows at its end.
 */
import type { IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnthropicChatAdapter } from '../src/adapters/llm/anthropic.js';
import { BedrockChatAdapter, bedrockSupportsCaching } from '../src/adapters/llm/bedrock.js';
import { FallbackChatAdapter } from '../src/adapters/llm/fallback.js';
import { GeminiChatAdapter } from '../src/adapters/llm/gemini.js';
import { createLLMAdapter } from '../src/adapters/llm/index.js';
import { OpenAIChatAdapter } from '../src/adapters/llm/openai.js';
import { count, historyEnd, reportUsage } from '../src/adapters/llm/prompt-cache.js';
import { createChatbot } from '../src/chatbot.js';
import { resolveConfig, type ChatbotConfig } from '../src/config/schema.js';
import type { ChatModelAdapter, ChatRequest, ChatTurn, ChatUsage } from '../src/types.js';
import { basic, FakeEmbeddings, listen, parseSse, silentLogger } from './helpers.js';

async function collect(it: AsyncIterable<string>): Promise<string> {
  let s = '';
  for await (const t of it) s += t;
  return s;
}

async function* gen<T>(items: T[]): AsyncGenerator<T> {
  for (const i of items) yield i;
}

/** earlier turn, its answer, then the new question carrying the reference material. */
const conversation: ChatTurn[] = [
  { role: 'user', content: 'q1' },
  { role: 'assistant', content: 'a1' },
  { role: 'user', content: '<reference_material>ref</reference_material>\n\nq2' },
];
const firstTurn: ChatTurn[] = [conversation[2]!];
const on = { enabled: true, ttl: '5m' as const };

const countOf = (value: unknown, needle: string) =>
  (JSON.stringify(value).match(new RegExp(needle, 'g')) ?? []).length;

describe('helpers', () => {
  it('historyEnd points at the last message before the new one', () => {
    expect(historyEnd([])).toBe(-1);
    expect(historyEnd(['q'])).toBe(-1);
    expect(historyEnd(['q', 'a', 'q'])).toBe(1);
    expect(historyEnd(['q', 'a', 'q', 'a', 'q'])).toBe(3);
  });

  it('count turns anything that is not a positive number into zero', () => {
    expect(count(7)).toBe(7);
    for (const bad of [undefined, null, NaN, Infinity, -3, '5', {}]) expect(count(bad)).toBe(0);
  });

  it('reportUsage never throws and ignores a missing hook', () => {
    const usage: ChatUsage = {
      provider: 'p',
      model: 'm',
      inputTokens: 1,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1,
    };
    expect(() => reportUsage(undefined, usage)).not.toThrow();
    expect(() =>
      reportUsage(() => {
        throw new Error('host bug');
      }, usage),
    ).not.toThrow();
  });

  it('reportUsage swallows a rejected promise from an async hook', async () => {
    const usage: ChatUsage = {
      provider: 'p',
      model: 'm',
      inputTokens: 1,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1,
    };
    // A plain function: vi.fn() would attach its own handler and hide an unhandled rejection.
    let called = 0;
    const hook = async () => {
      called++;
      throw new Error('db down');
    };
    reportUsage(hook, usage);
    await new Promise((r) => setTimeout(r, 20)); // an unhandled rejection would fail the run
    expect(called).toBe(1);
  });
});

describe('Anthropic adapter (mocked client)', () => {
  const textEvent = (text: string) => ({
    type: 'content_block_delta',
    delta: { type: 'text_delta', text },
  });
  function make(events: unknown[], promptCache?: { enabled: boolean; ttl: '5m' | '1h' }) {
    const stream = vi.fn(() => gen(events));
    const client = { beta: { messages: { stream: vi.fn() } }, messages: { stream } } as never;
    const adapter = new AnthropicChatAdapter(
      client,
      'claude-sonnet-5-5',
      {
        maxTokens: 100,
        effort: 'low',
        refusalFallback: false,
        ...(promptCache ? { promptCache } : {}),
      },
      silentLogger,
    );
    const sent = () => (stream.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    return { adapter, sent };
  }

  it('sends no cache markers unless prompt caching is enabled', async () => {
    for (const promptCache of [undefined, { enabled: false, ttl: '5m' as const }]) {
      const { adapter, sent } = make([textEvent('x')], promptCache);
      await collect(adapter.streamChat({ system: 'SYS', messages: conversation }));
      expect(sent().system).toBe('SYS');
      expect(sent().messages).toEqual(conversation);
      expect(JSON.stringify(sent())).not.toContain('cache_control');
    }
  });

  it('marks the system prompt and the end of the earlier conversation, nothing else', async () => {
    const { adapter, sent } = make([textEvent('x')], on);
    await collect(adapter.streamChat({ system: 'SYS', messages: conversation }));
    expect(sent().system).toEqual([
      { type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } },
    ]);
    const messages = sent().messages as Array<{ role: string; content: unknown }>;
    expect(messages[0]).toEqual(conversation[0]); // before the breakpoint: untouched
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'a1', cache_control: { type: 'ephemeral' } }],
    });
    // The new question and its reference material change every turn, so they are never cached.
    expect(messages[2]).toEqual(conversation[2]);
    expect(countOf(sent(), 'cache_control')).toBe(2);
  });

  it('on the first turn only the system prompt is marked', async () => {
    const { adapter, sent } = make([textEvent('x')], on);
    await collect(adapter.streamChat({ system: 'SYS', messages: firstTurn }));
    expect(sent().messages).toEqual(firstTurn);
    expect(countOf(sent(), 'cache_control')).toBe(1);
  });

  it('never changes the text it sends, only wraps it', async () => {
    const { adapter, sent } = make([textEvent('x')], on);
    await collect(adapter.streamChat({ system: 'SYS', messages: conversation }));
    const messages = sent().messages as Array<{ content: unknown }>;
    const flat = messages.map((m) =>
      typeof m.content === 'string' ? m.content : (m.content as Array<{ text: string }>)[0]!.text,
    );
    expect(flat).toEqual(conversation.map((m) => m.content));
  });

  it("passes the 1 hour lifetime only when asked; 5 minutes is the API's default", async () => {
    const hour = make([textEvent('x')], { enabled: true, ttl: '1h' });
    await collect(hour.adapter.streamChat({ system: 'SYS', messages: conversation }));
    expect(countOf(hour.sent(), '"ttl":"1h"')).toBe(2);
    const five = make([textEvent('x')], on);
    await collect(five.adapter.streamChat({ system: 'SYS', messages: conversation }));
    expect(JSON.stringify(five.sent())).not.toContain('ttl');
  });

  it('reports usage as total, cached and written input tokens plus output', async () => {
    const onUsage = vi.fn();
    const { adapter } = make(
      [
        {
          type: 'message_start',
          message: {
            usage: {
              input_tokens: 12,
              cache_read_input_tokens: 300,
              cache_creation_input_tokens: 100,
              output_tokens: 1,
            },
          },
        },
        textEvent('Hi'),
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } },
      ],
      on,
    );
    expect(await collect(adapter.streamChat({ system: 'S', messages: firstTurn, onUsage }))).toBe(
      'Hi',
    );
    expect(onUsage).toHaveBeenCalledOnce();
    expect(onUsage).toHaveBeenCalledWith({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      inputTokens: 412,
      cachedTokens: 300,
      cacheWriteTokens: 100,
      outputTokens: 42,
    });
  });

  it('treats null cache counts (models without caching) as zero and keeps cumulative values', async () => {
    const onUsage = vi.fn();
    const { adapter } = make([
      {
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 50,
            cache_read_input_tokens: null,
            cache_creation_input_tokens: null,
            output_tokens: 1,
          },
        },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: {
          input_tokens: null,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
          output_tokens: 9,
        },
      },
    ]);
    await collect(adapter.streamChat({ system: 'S', messages: firstTurn, onUsage }));
    expect(onUsage.mock.calls[0]![0]).toMatchObject({
      inputTokens: 50,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 9,
    });
  });

  it('does not report usage the provider never sent, and survives a failing hook', async () => {
    const onUsage = vi.fn();
    const none = make([textEvent('ok')]);
    await collect(none.adapter.streamChat({ system: 'S', messages: firstTurn, onUsage }));
    expect(onUsage).not.toHaveBeenCalled();

    const throwing = make([
      { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } },
      textEvent('still answers'),
    ]);
    const out = await collect(
      throwing.adapter.streamChat({
        system: 'S',
        messages: firstTurn,
        onUsage: () => {
          throw new Error('host bug');
        },
      }),
    );
    expect(out).toBe('still answers');
  });

  it('survives a gateway that sends no usage block at all', async () => {
    const onUsage = vi.fn();
    const { adapter } = make([
      { type: 'message_start' },
      { type: 'message_start', message: {} },
      textEvent('fine'),
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    ]);
    expect(await collect(adapter.streamChat({ system: 'S', messages: firstTurn, onUsage }))).toBe(
      'fine',
    );
    expect(onUsage).not.toHaveBeenCalled();
  });

  it('still reports a refusal and its usage', async () => {
    const onUsage = vi.fn();
    const { adapter } = make([
      { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 1 } } },
      { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 2 } },
    ]);
    expect(
      await collect(adapter.streamChat({ system: 'S', messages: firstTurn, onUsage })),
    ).toMatch(/can't help/);
    expect(onUsage).toHaveBeenCalledOnce();
  });
});

describe('Bedrock adapter (mocked client)', () => {
  class Cmd {
    constructor(readonly input: Record<string, unknown>) {}
  }
  const mod = { ConverseStreamCommand: class extends Cmd {} } as never;
  const point = { cachePoint: { type: 'default' } };

  function make(
    modelId: string,
    promptCache?: { enabled: boolean; ttl: '5m' | '1h' },
    events: unknown[] = [{ contentBlockDelta: { delta: { text: 'ok' } } }],
  ) {
    const send = vi.fn(async () => ({ stream: gen(events) }));
    const adapter = new BedrockChatAdapter({ client: { send } as never, mod }, modelId, {
      maxTokens: 50,
      ...(promptCache ? { promptCache } : {}),
    });
    const input = () => ((send.mock.calls[0] as unknown[])[0] as Cmd).input;
    return { adapter, input };
  }

  it.each([
    'anthropic.claude-sonnet-5-5-v1:0',
    'us.anthropic.claude-haiku-5-5-v1:0',
    'amazon.nova-micro-v1:0',
    'eu.amazon.nova-pro-v1:0',
  ])('adds cache points after the system prompt and the earlier conversation (%s)', async (id) => {
    const { adapter, input } = make(id, on);
    await collect(adapter.streamChat({ system: 'SYS', messages: conversation }));
    expect(input().system).toEqual([{ text: 'SYS' }, point]);
    expect(input().messages).toEqual([
      { role: 'user', content: [{ text: 'q1' }] },
      { role: 'assistant', content: [{ text: 'a1' }, point] },
      { role: 'user', content: [{ text: conversation[2]!.content }] },
    ]);
    expect(countOf(input(), 'cachePoint')).toBe(2);
  });

  it('on the first turn only the system prompt gets a cache point', async () => {
    const { adapter, input } = make('amazon.nova-micro-v1:0', on);
    await collect(adapter.streamChat({ system: 'SYS', messages: firstTurn }));
    expect(countOf(input(), 'cachePoint')).toBe(1);
  });

  it.each([
    'meta.llama3-70b-instruct-v1:0',
    'mistral.mistral-large-2402-v1:0',
    'amazon.titan-text-express-v1',
    'cohere.command-r-v1:0',
  ])('sends no cache point to a model that would reject it (%s)', async (id) => {
    const { adapter, input } = make(id, on);
    await collect(adapter.streamChat({ system: 'SYS', messages: conversation }));
    expect(JSON.stringify(input())).not.toContain('cachePoint');
    expect(input().system).toEqual([{ text: 'SYS' }]);
  });

  it('sends no cache point when caching is off or not configured', async () => {
    for (const cfg of [undefined, { enabled: false, ttl: '5m' as const }]) {
      const { adapter, input } = make('anthropic.claude-sonnet-5-5-v1:0', cfg);
      await collect(adapter.streamChat({ system: 'SYS', messages: conversation }));
      expect(JSON.stringify(input())).not.toContain('cachePoint');
    }
  });

  it('asks for the 1 hour lifetime on Claude only', async () => {
    const claude = make('anthropic.claude-sonnet-5-5-v1:0', { enabled: true, ttl: '1h' });
    await collect(claude.adapter.streamChat({ system: 'SYS', messages: conversation }));
    expect(countOf(claude.input(), '"ttl":"1h"')).toBe(2);
    const nova = make('amazon.nova-micro-v1:0', { enabled: true, ttl: '1h' });
    await collect(nova.adapter.streamChat({ system: 'SYS', messages: conversation }));
    expect(JSON.stringify(nova.input())).not.toContain('ttl');
  });

  it('reports usage from the stream metadata', async () => {
    const onUsage = vi.fn();
    const { adapter } = make('anthropic.claude-sonnet-5-5-v1:0', on, [
      { contentBlockDelta: { delta: { text: 'ok' } } },
      {
        metadata: {
          usage: {
            inputTokens: 20,
            outputTokens: 9,
            totalTokens: 589,
            cacheReadInputTokens: 500,
            cacheWriteInputTokens: 60,
          },
        },
      },
    ]);
    await collect(adapter.streamChat({ system: 'S', messages: firstTurn, onUsage }));
    expect(onUsage).toHaveBeenCalledWith({
      provider: 'bedrock',
      model: 'anthropic.claude-sonnet-5-5-v1:0',
      inputTokens: 580,
      cachedTokens: 500,
      cacheWriteTokens: 60,
      outputTokens: 9,
    });
  });

  describe('a model that rejects cache points', () => {
    const rejection = () =>
      Object.assign(new Error("This model doesn't support the cachePoint field."), {
        name: 'ValidationException',
      });
    function makeRejecting(error: Error) {
      const send = vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue({ stream: gen([{ contentBlockDelta: { delta: { text: 'ok' } } }]) });
      const adapter = new BedrockChatAdapter(
        { client: { send } as never, mod },
        'anthropic.claude-3-haiku-20240307-v1:0',
        { maxTokens: 50, promptCache: on },
      );
      const sentInput = (i: number) => ((send.mock.calls[i] as unknown[])[0] as Cmd).input;
      return { adapter, send, sentInput };
    }

    it('is asked again without cache points, and remembers not to send them', async () => {
      const { adapter, send, sentInput } = makeRejecting(rejection());
      expect(await collect(adapter.streamChat({ system: 'SYS', messages: conversation }))).toBe(
        'ok',
      );
      expect(send).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(sentInput(0))).toContain('cachePoint');
      expect(JSON.stringify(sentInput(1))).not.toContain('cachePoint');
      // The retry keeps the conversation exactly as it was.
      expect(sentInput(1).messages).toEqual(
        conversation.map((m) => ({ role: m.role, content: [{ text: m.content }] })),
      );
      // The next request goes out without cache points straight away.
      await collect(adapter.streamChat({ system: 'SYS', messages: conversation }));
      expect(send).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(sentInput(2))).not.toContain('cachePoint');
    });

    it('does not retry other validation errors or other failures', async () => {
      for (const err of [
        Object.assign(new Error('maxTokens is too large'), { name: 'ValidationException' }),
        Object.assign(new Error('cache capacity exceeded'), { name: 'ThrottlingException' }),
      ]) {
        const { adapter, send } = makeRejecting(err);
        await expect(
          collect(adapter.streamChat({ system: 'SYS', messages: conversation })),
        ).rejects.toThrow(err.message);
        expect(send).toHaveBeenCalledOnce();
      }
    });

    it('is not retried when caching was never requested', async () => {
      const send = vi.fn().mockRejectedValue(rejection());
      const adapter = new BedrockChatAdapter(
        { client: { send } as never, mod },
        'anthropic.claude-sonnet-5-5-v1:0',
        { maxTokens: 50 },
      );
      await expect(
        collect(adapter.streamChat({ system: 'SYS', messages: conversation })),
      ).rejects.toThrow(/cachePoint/);
      expect(send).toHaveBeenCalledOnce();
    });
  });

  it('recognises the model ids that support cache points', () => {
    for (const id of [
      'anthropic.claude-sonnet-5-5-v1:0',
      'us.anthropic.claude-opus-5-5-v1:0',
      'global.anthropic.claude-haiku-5-5-v1:0',
      'amazon.nova-micro-v1:0',
      'us.amazon.nova-lite-v1:0',
      'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-5-5-v1:0',
    ]) {
      expect(bedrockSupportsCaching(id), id).toBe(true);
    }
    for (const id of [
      'meta.llama3-70b-instruct-v1:0',
      'mistral.mistral-large-2402-v1:0',
      'amazon.titan-text-express-v1',
      // An application inference profile does not name its model, so it cannot be recognised.
      'arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/abc123',
    ]) {
      expect(bedrockSupportsCaching(id), id).toBe(false);
    }
  });
});

describe('OpenAI adapter (mocked client)', () => {
  const chunks = [
    { choices: [{ delta: { content: 'Hel' } }], usage: null },
    { choices: [{ delta: { content: 'lo' } }], usage: null },
    {
      choices: [],
      usage: {
        prompt_tokens: 2048,
        completion_tokens: 7,
        prompt_tokens_details: { cached_tokens: 1920, cache_write_tokens: 64 },
      },
    },
  ];

  it('asks for usage only when told to, and reads cached tokens from it', async () => {
    const onUsage = vi.fn();
    const create = vi.fn(async () => gen(chunks));
    const client = { chat: { completions: { create } } } as never;
    const a = new OpenAIChatAdapter(client, 'gpt-x', { maxTokens: 10, includeUsage: true });
    expect(await collect(a.streamChat({ system: 'S', messages: firstTurn, onUsage }))).toBe(
      'Hello',
    );
    expect(
      ((create.mock.calls[0] as unknown[])[0] as Record<string, unknown>).stream_options,
    ).toEqual({ include_usage: true });
    // prompt_tokens already includes the cached ones.
    expect(onUsage).toHaveBeenCalledWith({
      provider: 'openai',
      model: 'gpt-x',
      inputTokens: 2048,
      cachedTokens: 1920,
      cacheWriteTokens: 64,
      outputTokens: 7,
    });
  });

  it('sends no stream_options by default, for OpenAI-compatible servers that reject them', async () => {
    const create = vi.fn(async () => gen(chunks.slice(0, 2)));
    const client = { chat: { completions: { create } } } as never;
    const onUsage = vi.fn();
    await collect(
      new OpenAIChatAdapter(client, 'm', { maxTokens: 10 }).streamChat({
        system: 'S',
        messages: firstTurn,
        onUsage,
      }),
    );
    expect(JSON.stringify((create.mock.calls[0] as unknown[])[0])).not.toContain('stream_options');
    expect(onUsage).not.toHaveBeenCalled();
  });

  it('copes with a response that has no prompt_tokens_details', async () => {
    const onUsage = vi.fn();
    const create = vi.fn(async () =>
      gen([{ choices: [], usage: { prompt_tokens: 30, completion_tokens: 4 } }]),
    );
    await collect(
      new OpenAIChatAdapter({ chat: { completions: { create } } } as never, 'm', {
        maxTokens: 1,
        includeUsage: true,
      }).streamChat({ system: 'S', messages: firstTurn, onUsage }),
    );
    expect(onUsage.mock.calls[0]![0]).toMatchObject({
      inputTokens: 30,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 4,
    });
  });
});

describe('Gemini adapter (mocked client)', () => {
  const stream = (items: unknown[]) =>
    ({ models: { generateContentStream: vi.fn(async () => gen(items)) } }) as never;

  it('reads cached tokens and counts thinking tokens as output', async () => {
    const onUsage = vi.fn();
    const a = new GeminiChatAdapter(
      stream([
        { text: 'Hi ', usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 1 } },
        {
          text: 'there',
          usageMetadata: {
            promptTokenCount: 5000,
            cachedContentTokenCount: 4096,
            candidatesTokenCount: 20,
            thoughtsTokenCount: 30,
          },
        },
      ]),
      'gemini-x',
      { maxTokens: 10 },
    );
    expect(await collect(a.streamChat({ system: 'S', messages: firstTurn, onUsage }))).toBe(
      'Hi there',
    );
    expect(onUsage).toHaveBeenCalledOnce();
    expect(onUsage).toHaveBeenCalledWith({
      provider: 'gemini',
      model: 'gemini-x',
      inputTokens: 5000,
      cachedTokens: 4096,
      cacheWriteTokens: 0,
      outputTokens: 50,
    });
  });

  it('adds no cache settings to the request and reports nothing without usageMetadata', async () => {
    const onUsage = vi.fn();
    const client = stream([{ text: 'ok' }]);
    await collect(
      new GeminiChatAdapter(client, 'gemini-x', { maxTokens: 10 }).streamChat({
        system: 'S',
        messages: firstTurn,
        onUsage,
      }),
    );
    const call = (
      client as unknown as { models: { generateContentStream: ReturnType<typeof vi.fn> } }
    ).models.generateContentStream.mock.calls[0]![0];
    expect(JSON.stringify(call)).not.toMatch(/cache/i);
    expect(onUsage).not.toHaveBeenCalled();
  });
});

describe('FallbackChatAdapter and usage', () => {
  const usageFor = (model: string): ChatUsage => ({
    provider: 'fake',
    model,
    inputTokens: 10,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 2,
  });

  it('forwards the hook and reports the model that actually answered', async () => {
    const failing: ChatModelAdapter = {
      provider: 'fake',
      model: 'primary',
      // eslint-disable-next-line require-yield
      async *streamChat() {
        throw new Error('503');
      },
    };
    const working: ChatModelAdapter = {
      provider: 'fake',
      model: 'backup',
      async *streamChat(req: ChatRequest) {
        yield 'answer';
        req.onUsage?.(usageFor('backup'));
      },
    };
    const onUsage = vi.fn();
    const adapter = new FallbackChatAdapter([failing, working], silentLogger);
    expect(await collect(adapter.streamChat({ system: 'S', messages: firstTurn, onUsage }))).toBe(
      'answer',
    );
    expect(onUsage).toHaveBeenCalledOnce();
    expect(onUsage.mock.calls[0]![0].model).toBe('backup');
  });
});

/** The parts of a provider request body these tests look at. */
interface WireBody {
  model: string;
  system?: unknown;
  stream_options?: unknown;
  messages: Array<{ role: string; content: unknown }>;
}

/** A local server that stands in for a provider: it records requests and replies with a stream. */
async function fakeProvider(reply: (req: IncomingMessage) => string) {
  const bodies: WireBody[] = [];
  const paths: string[] = [];
  const { server, url } = await listen((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      paths.push(req.url ?? '');
      bodies.push(JSON.parse(Buffer.concat(parts).toString('utf8')) as WireBody);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(reply(req));
    });
  });
  return { url, bodies, paths, close: () => server.close() };
}

const anthropicSse = (usage: Record<string, number>) =>
  [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { ...usage, output_tokens: 1 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' there' } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 9 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]
    .map(([event, data]) => `event: ${event as string}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');

const openaiSse = () =>
  [
    {
      id: 'c1',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: 'Hello' } }],
    },
    {
      id: 'c1',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: ' there' } }],
    },
    {
      id: 'c1',
      object: 'chat.completion.chunk',
      choices: [],
      usage: {
        prompt_tokens: 2048,
        completion_tokens: 9,
        total_tokens: 2057,
        prompt_tokens_details: { cached_tokens: 1920 },
      },
    },
  ]
    .map((c) => `data: ${JSON.stringify(c)}\n\n`)
    .join('') + 'data: [DONE]\n\n';

function llmConfig(extra: Record<string, unknown>) {
  return resolveConfig({
    llm: {
      embeddingAdapter: new FakeEmbeddings(),
      chatModel: 'test-model',
      apiKey: 'test-placeholder',
      ...extra,
    },
    vectorDb: { provider: 'memory' },
    dashboard: { enabled: false },
  } as unknown as ChatbotConfig).llm;
}

describe('real provider SDKs against a local server', () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    while (stops.length) stops.pop()!();
    vi.unstubAllEnvs();
  });

  describe.each([false, true])('Anthropic (refusalFallback: %s)', (refusalFallback) => {
    const usage = {
      input_tokens: 12,
      cache_read_input_tokens: 300,
      cache_creation_input_tokens: 100,
    };

    it('sends cache_control the SDK accepts and reads the usage back', async () => {
      const p = await fakeProvider(() => anthropicSse(usage));
      stops.push(p.close);
      const { chat } = await createLLMAdapter(
        llmConfig({ provider: 'anthropic', baseUrl: p.url, refusalFallback }),
        silentLogger,
      );
      const onUsage = vi.fn();
      const text = await collect(
        chat.streamChat({ system: 'SYS', messages: conversation, onUsage }),
      );
      expect(text).toBe('Hello there');
      const body = p.bodies[0]!;
      expect(p.paths[0]).toMatch(/^\/v1\/messages/);
      expect(body.model).toBe('test-model');
      expect(body.system).toEqual([
        { type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } },
      ]);
      expect(body.messages[0]).toEqual({ role: 'user', content: 'q1' });
      expect(body.messages[1]).toEqual({
        role: 'assistant',
        content: [{ type: 'text', text: 'a1', cache_control: { type: 'ephemeral' } }],
      });
      expect(body.messages[2]).toEqual({ role: 'user', content: conversation[2]!.content });
      expect(countOf(body, 'cache_control')).toBe(2);
      expect(onUsage).toHaveBeenCalledOnce();
      expect(onUsage).toHaveBeenCalledWith({
        provider: 'anthropic',
        model: 'test-model',
        inputTokens: 412,
        cachedTokens: 300,
        cacheWriteTokens: 100,
        outputTokens: 9,
      });
    });

    it('sends no cache_control when llm.promptCache.enabled is false', async () => {
      const p = await fakeProvider(() => anthropicSse(usage));
      stops.push(p.close);
      const { chat } = await createLLMAdapter(
        llmConfig({
          provider: 'anthropic',
          baseUrl: p.url,
          refusalFallback,
          promptCache: { enabled: false },
        }),
        silentLogger,
      );
      await collect(chat.streamChat({ system: 'SYS', messages: conversation }));
      expect(p.bodies[0]!.system).toBe('SYS');
      expect(JSON.stringify(p.bodies[0])).not.toContain('cache_control');
    });

    it('passes the configured 1 hour lifetime through', async () => {
      const p = await fakeProvider(() => anthropicSse(usage));
      stops.push(p.close);
      const { chat } = await createLLMAdapter(
        llmConfig({
          provider: 'anthropic',
          baseUrl: p.url,
          refusalFallback,
          promptCache: { ttl: '1h' },
        }),
        silentLogger,
      );
      await collect(chat.streamChat({ system: 'SYS', messages: conversation }));
      expect(countOf(p.bodies[0], '"ttl":"1h"')).toBe(2);
    });
  });

  it('OpenAI itself is asked for usage; cached tokens are read back', async () => {
    const p = await fakeProvider(openaiSse);
    stops.push(p.close);
    // No llm.baseUrl: this is the official-OpenAI configuration. The SDK reads the address from
    // the environment, which here points at the local server.
    vi.stubEnv('OPENAI_BASE_URL', p.url);
    const { chat } = await createLLMAdapter(
      llmConfig({ provider: 'openai', embeddingModel: 'e' }),
      silentLogger,
    );
    const onUsage = vi.fn();
    expect(await collect(chat.streamChat({ system: 'SYS', messages: conversation, onUsage }))).toBe(
      'Hello there',
    );
    expect(p.bodies[0]!.stream_options).toEqual({ include_usage: true });
    // The system prompt is the first message and the conversation follows unchanged.
    expect(p.bodies[0]!.messages).toEqual([{ role: 'system', content: 'SYS' }, ...conversation]);
    expect(JSON.stringify(p.bodies[0])).not.toContain('cache');
    expect(onUsage).toHaveBeenCalledWith({
      provider: 'openai',
      model: 'test-model',
      inputTokens: 2048,
      cachedTokens: 1920,
      cacheWriteTokens: 0,
      outputTokens: 9,
    });
  });

  it('an OpenAI-compatible server (llm.baseUrl) is not sent stream_options', async () => {
    const p = await fakeProvider(openaiSse);
    stops.push(p.close);
    const { chat } = await createLLMAdapter(
      llmConfig({ provider: 'openai', embeddingModel: 'e', baseUrl: p.url }),
      silentLogger,
    );
    await collect(chat.streamChat({ system: 'SYS', messages: conversation }));
    expect(JSON.stringify(p.bodies[0])).not.toContain('stream_options');
  });
});

describe('llm.promptCache and llm.onUsage config', () => {
  const base = {
    llm: { provider: 'openai', chatModel: 'x', embeddingModel: 'x' },
    vectorDb: { provider: 'memory' },
    dashboard: { enabled: false },
  } as const;
  const llm = (extra: Record<string, unknown>) =>
    resolveConfig({ ...base, llm: { ...base.llm, ...extra } } as ChatbotConfig).llm;

  it('is on by default with a 5 minute lifetime', () => {
    expect(llm({}).promptCache).toEqual({ enabled: true, ttl: '5m' });
  });

  it('accepts on/off and the two lifetimes, and fills in the rest', () => {
    expect(llm({ promptCache: { enabled: false } }).promptCache).toEqual({
      enabled: false,
      ttl: '5m',
    });
    expect(llm({ promptCache: { ttl: '1h' } }).promptCache).toEqual({ enabled: true, ttl: '1h' });
  });

  it('rejects anything else', () => {
    expect(() => llm({ promptCache: { ttl: '2h' } })).toThrow();
    expect(() => llm({ promptCache: { enabled: 'yes' } })).toThrow();
    expect(() => llm({ onUsage: 'log it' })).toThrow(/llm\.onUsage must be a function/);
    expect(() => llm({ onUsage: () => {} })).not.toThrow();
  });
});

/** Records every request and reports fixed usage, like a provider would. */
class Recorder implements ChatModelAdapter {
  readonly provider = 'fake';
  readonly model = 'fake-chat';
  requests: ChatRequest[] = [];
  constructor(private readonly reportsUsage = true) {}
  async *streamChat(req: ChatRequest): AsyncIterable<string> {
    this.requests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
    yield 'Sure.';
    if (this.reportsUsage) {
      req.onUsage?.({
        provider: 'fake',
        model: 'fake-chat',
        inputTokens: 100,
        cachedTokens: 60,
        cacheWriteTokens: 0,
        outputTokens: 5,
      });
    }
  }
}

describe('prompt layout through the HTTP API', () => {
  const ADMIN = { username: 'admin', password: 'cache-test-password' };
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (closers.length) await closers.pop()!();
  });

  async function boot(chat: ChatModelAdapter, extra: Partial<ChatbotConfig> = {}) {
    const bot = createChatbot({
      llm: {
        provider: 'openai',
        chatModel: 'fake',
        embeddingModel: 'fake',
        chatAdapter: chat,
        embeddingAdapter: new FakeEmbeddings(),
        ...extra.llm,
      },
      vectorDb: { provider: 'memory' },
      dashboard: { auth: ADMIN },
      logger: silentLogger,
      ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'llm')),
    } as ChatbotConfig);
    await bot.ready();
    const { server, url } = await listen(bot.nodeListener());
    closers.push(async () => {
      server.close();
      await bot.close();
    });
    const form = new FormData();
    for (const [name, text] of [
      ['cats.txt', 'Cats purr when they are happy and relaxed.'],
      ['tax.txt', 'Invoices are issued monthly and are due within thirty days.'],
    ] as const) {
      form.set('file', new Blob([text], { type: 'text/plain' }), name);
      const res = await fetch(`${url}/api/docs/upload`, {
        method: 'POST',
        headers: {
          authorization: basic(ADMIN.username, ADMIN.password),
          'x-chatbot-request': '1',
        },
        body: form,
      });
      expect(res.status).toBe(201);
    }
    return url;
  }

  const chatOnce = async (url: string, body: Record<string, unknown>) => {
    const res = await fetch(`${url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return parseSse(await res.text());
  };

  it('keeps the system prompt identical whatever is asked', async () => {
    const chat = new Recorder();
    const url = await boot(chat, { llm: { systemPrompt: 'You are Acme support.' } as never });
    await chatOnce(url, { message: 'Why do cats purr?', history: [] });
    await chatOnce(url, { message: 'When are invoices due?', history: [] });
    await chatOnce(url, { message: 'zzz qqq unrelated', history: [] });
    const [a, b, c] = chat.requests;
    expect(a!.system).toBe(b!.system);
    expect(a!.system).toBe(c!.system);
    expect(a!.system.startsWith('You are Acme support.')).toBe(true);
    expect(a!.system).not.toContain('<source');
    // What did change is the reference material in the last message.
    expect(a!.messages.at(-1)!.content).toContain('Cats purr');
    expect(b!.messages.at(-1)!.content).toContain('Invoices are issued monthly');
    expect(a!.messages.at(-1)!.content).not.toBe(b!.messages.at(-1)!.content);
    expect(c!.messages.at(-1)!.content).toContain('<reference_material>');
  });

  it('puts the reference material above the question, in the last user message only', async () => {
    const chat = new Recorder();
    const url = await boot(chat);
    const history = [
      { role: 'user', content: 'hello there' },
      { role: 'assistant', content: 'Hi! How can I help?' },
    ];
    await chatOnce(url, { message: 'Why do cats purr?', history });
    const { messages } = chat.requests[0]!;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages.slice(0, 2)).toEqual(history);
    const last = messages.at(-1)!.content;
    expect(last.startsWith('<reference_material>\n')).toBe(true);
    expect(last.endsWith('</reference_material>\n\nWhy do cats purr?')).toBe(true);
    for (const m of messages.slice(0, -1)) expect(m.content).not.toContain('reference_material');
  });

  it('each turn is an exact prefix extension of the previous one (what a cache needs)', async () => {
    const chat = new Recorder();
    const url = await boot(chat);
    const history: ChatTurn[] = [];
    const turns = ['Why do cats purr?', 'When are invoices due?', 'And what about cats again?'];
    for (const q of turns) {
      await chatOnce(url, { message: q, history });
      history.push({ role: 'user', content: q }, { role: 'assistant', content: 'Sure.' });
    }
    const [t1, t2, t3] = chat.requests;
    // Everything before the new question is what the client sent, so it matches the previous
    // request's history exactly, apart from the reference that only the last message carries.
    expect(t2!.messages.slice(0, 2)).toEqual([
      { role: 'user', content: turns[0] },
      { role: 'assistant', content: 'Sure.' },
    ]);
    expect(t3!.messages.slice(0, 4)).toEqual([
      ...t2!.messages.slice(0, 2),
      { role: 'user', content: turns[1] },
      { role: 'assistant', content: 'Sure.' },
    ]);
    expect(t1!.system).toBe(t3!.system);
    expect(t3!.messages).toHaveLength(5);
  });

  it('merges a trailing visitor message from history with the new one before adding the reference', async () => {
    const chat = new Recorder();
    const url = await boot(chat);
    await chatOnce(url, {
      message: 'Why do cats purr?',
      history: [{ role: 'user', content: 'first' }],
    });
    const { messages } = chat.requests[0]!;
    expect(messages).toHaveLength(1);
    expect(
      messages[0]!.content.endsWith('</reference_material>\n\nfirst\n\nWhy do cats purr?'),
    ).toBe(true);
  });

  it('says so when nothing relevant was found, still in the last message', async () => {
    const chat = new Recorder();
    const url = await boot(chat, { retrieval: { minScore: 0.9999 } });
    await chatOnce(url, { message: 'qqqq', history: [] });
    expect(chat.requests[0]!.system).not.toContain('No relevant reference material');
    const last = chat.requests[0]!.messages.at(-1)!.content;
    expect(last).toContain('No relevant reference material was found');
    expect(last.endsWith('</reference_material>\n\nqqqq')).toBe(true);
  });

  it('ticket mode adds its rule to the system prompt, which stays the same across questions', async () => {
    const chat = new Recorder();
    const url = await boot(chat, {
      tickets: { enabled: true, onCreate: () => ({ reference: 'T-TEST0001' }) },
    } as never);
    await chatOnce(url, { message: 'Why do cats purr?', history: [] });
    const normal = chat.requests[0]!.system;
    const ticket = { reason: 'handoff', pageUrl: 'https://example.invalid/' };
    await chatOnce(url, { message: 'yes please', history: [], ticket });
    await chatOnce(url, { message: 'my name is Test User', history: [], ticket });
    const [, t1, t2] = chat.requests;
    expect(t1!.system).toBe(t2!.system);
    expect(t1!.system).toContain('Creating a support ticket');
    expect(normal).not.toContain('Creating a support ticket');
    // Same persona and guardrails in both modes; only the trailing rule differs.
    const shared = normal.slice(0, normal.indexOf('## Support tickets'));
    expect(shared.length).toBeGreaterThan(200);
    expect(t1!.system.startsWith(shared)).toBe(true);
    expect(t1!.system).not.toContain('<source');
  });

  it('passes usage to llm.onUsage, and a failing hook never breaks the answer', async () => {
    const seen: ChatUsage[] = [];
    const chat = new Recorder();
    const url = await boot(chat, {
      llm: {
        onUsage: (u: ChatUsage) => {
          seen.push(u);
          throw new Error('host bug');
        },
      } as never,
    });
    const events = await chatOnce(url, { message: 'Why do cats purr?', history: [] });
    expect(events.at(-1)?.event).toBe('done');
    expect(events.filter((e) => e.event === 'token').length).toBeGreaterThan(0);
    expect(seen).toEqual([
      {
        provider: 'fake',
        model: 'fake-chat',
        inputTokens: 100,
        cachedTokens: 60,
        cacheWriteTokens: 0,
        outputTokens: 5,
      },
    ]);
    // Counts only: no message text and nothing identifying the visitor.
    expect(JSON.stringify(seen)).not.toMatch(/cats|purr/i);
  });

  it('an async hook that rejects does not crash the process or the answer', async () => {
    const warnings: string[] = [];
    const url = await boot(new Recorder(), {
      llm: {
        onUsage: async () => {
          throw new Error('db down');
        },
      } as never,
      logger: { ...silentLogger, warn: (m: string) => void warnings.push(m) },
    });
    const events = await chatOnce(url, { message: 'Why do cats purr?', history: [] });
    await new Promise((r) => setTimeout(r, 20)); // an unhandled rejection would fail the run
    expect(events.at(-1)?.event).toBe('done');
    expect(warnings.some((w) => w.includes('llm.onUsage threw an error'))).toBe(true);
  });

  it('works without a hook and with a provider that reports no usage', async () => {
    const seen: ChatUsage[] = [];
    const url = await boot(new Recorder(false), {
      llm: { onUsage: (u: ChatUsage) => void seen.push(u) } as never,
    });
    const events = await chatOnce(url, { message: 'Why do cats purr?', history: [] });
    expect(events.at(-1)?.event).toBe('done');
    expect(seen).toEqual([]);
    const url2 = await boot(new Recorder());
    expect((await chatOnce(url2, { message: 'hi', history: [] })).at(-1)?.event).toBe('done');
  });
});
