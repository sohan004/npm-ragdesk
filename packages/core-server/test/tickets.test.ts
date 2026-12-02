import type { IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createChatbot,
  MemoryVectorStore,
  type Chatbot,
  type ChatbotConfig,
} from '../src/index.js';
import { resolveConfig } from '../src/config/schema.js';
import { ChatbotConfigError } from '../src/errors.js';
import {
  collectRule,
  ESCALATION_RULE,
  MarkerFilter,
  parseTicketRequest,
} from '../src/tickets/markers.js';
import {
  cleanPageUrl,
  detailsWereTyped,
  fallbackSubject,
  isValidPhone,
  renderCreatedText,
  type SupportTicket,
} from '../src/tickets/service.js';
import { basic, FakeChat, FakeEmbeddings, listen, parseSse, silentLogger } from './helpers.js';

const ADMIN = { username: 'admin', password: 'tickets-test-password' };

// ---------------------------------------------------------------------------
describe('MarkerFilter', () => {
  const run = (chunks: string[]) => {
    const f = new MarkerFilter();
    const out = chunks.map((c) => f.push(c)).join('') + f.flush();
    return { out, reason: f.reason };
  };

  it('removes a marker and reports the reason', () => {
    expect(run(['I do not have that information. [[NO_ANSWER]]'])).toEqual({
      out: 'I do not have that information. ',
      reason: 'no_answer',
    });
  });

  it('handles a marker split across many chunks', () => {
    const r = run(['Let me connect you. [', '[', 'HAND', 'OFF]', ']']);
    expect(r).toEqual({ out: 'Let me connect you. ', reason: 'handoff' });
  });

  it('never leaks part of a marker while streaming', () => {
    const f = new MarkerFilter();
    const seen = ['Sorry. [[NO_', 'ANS', 'WER]]'].map((c) => f.push(c)).join('');
    expect(seen).toBe('Sorry. ');
    expect(seen).not.toContain('[');
  });

  it('never loses or changes text, however the stream is split (fuzz)', () => {
    const samples = [
      'The support desk opens at 8 am, Monday to Saturday [1].',
      'See [1] and [2], or [[note]] and [link](https://x.y). Arrays: a[0][1] [',
      "I couldn't find that. Which order is it? [[NO_ANSWER]]",
      'The team can help [1]. [[OFFER_TICKET]]',
      'Sure [[HANDOFF]]',
      '[[[[NO_ANSWER]]]] [[NO_ANS] [[OFFER] [[',
      'What are your name and email? [[TICKET_PENDING]]',
      'Creating your ticket now. [[CREATE_TICKET {"name":"Sam","email":"s@x.io","summary":"a [b] c"}]]',
    ];
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (const sample of samples) {
      const expected = sample
        .split('[[NO_ANSWER]]')
        .join('')
        .split('[[OFFER_TICKET]]')
        .join('')
        .split('[[HANDOFF]]')
        .join('')
        .split('[[TICKET_PENDING]]')
        .join('')
        .replace(/\[\[CREATE_TICKET[\s\S]*?\}\]\]/, '');
      for (let round = 0; round < 300; round++) {
        const chunks: string[] = [];
        for (let i = 0; i < sample.length;) {
          const size = 1 + Math.floor(rand() * 6);
          chunks.push(sample.slice(i, i + size));
          i += size;
        }
        expect(run(chunks).out).toBe(expected);
      }
    }
  });

  it('passes ordinary brackets and Markdown through', () => {
    expect(run(['See [1] and [[note]] or a[link](https://x.y) [', 'x]'])).toEqual({
      out: 'See [1] and [[note]] or a[link](https://x.y) [x]',
      reason: undefined,
    });
  });

  it('the strongest signal wins when several appear: handoff > stuck > no_answer', () => {
    expect(run(['a [[NO_ANSWER]] b [[HANDOFF]]']).reason).toBe('handoff');
    expect(run(['a [[NO_ANSWER]] b [[OFFER_TICKET]]']).reason).toBe('stuck');
    expect(run(['a [[OFFER_TICKET]] [[HANDOFF]]']).reason).toBe('handoff');
  });

  it('removes the "stuck" marker even when split mid-word', () => {
    expect(run(['Our team can take it from here. [[OFFER_', 'TIC', 'KET]]'])).toEqual({
      out: 'Our team can take it from here. ',
      reason: 'stuck',
    });
  });
});

describe('ticket markers', () => {
  const run = (chunks: string[]) => {
    const f = new MarkerFilter();
    const out = chunks.map((c) => f.push(c)).join('') + f.flush();
    return { out, pending: f.ticketPending, request: f.ticketRequest };
  };

  it('reads a create marker split across chunks and never shows any of it', () => {
    const f = new MarkerFilter();
    const shown = [
      'Creating your ticket now. [[CREATE_',
      'TICKET {"name":"Sam Lee",',
      '"email":"sam@example.invalid","subject":"VAT","summary":"Wrong VAT."}',
      ']]',
    ]
      .map((c) => f.push(c))
      .join('');
    expect(shown + f.flush()).toBe('Creating your ticket now. ');
    expect(f.ticketRequest).toEqual({
      name: 'Sam Lee',
      email: 'sam@example.invalid',
      subject: 'VAT',
      summary: 'Wrong VAT.',
    });
  });

  it('pending marker; no create marker means undefined', () => {
    expect(run(['Your name and email? [[TICKET_', 'PENDING]]'])).toEqual({
      out: 'Your name and email? ',
      pending: true,
      request: undefined,
    });
  });

  it('a broken or unclosed create marker is hidden and reported as null', () => {
    expect(run(['Done. [[CREATE_TICKET {not json}]]'])).toMatchObject({
      out: 'Done. ',
      request: null,
    });
    expect(run(['Done. [[CREATE_TICKET {"summary":"x"'])).toMatchObject({
      out: 'Done. ',
      request: null,
    });
    // A summary is required.
    expect(run(['[[CREATE_TICKET {"name":"a","email":"b@c.de"}]]']).request).toBeNull();
    const huge = new MarkerFilter();
    expect(huge.push('a [[CREATE_TICKET {"summary":"' + 'x'.repeat(3000))).toBe('a ');
    expect(huge.push(' more text')).toBe(' more text');
    expect(huge.ticketRequest).toBeNull();
  });

  it('parseTicketRequest trims, caps lengths and ignores other types', () => {
    expect(
      parseTicketRequest('{"name":"  Sam ","email":1,"phone":"","subject":"S","summary":"x"}'),
    ).toEqual({ name: 'Sam', subject: 'S', summary: 'x' });
    expect(parseTicketRequest('[1]')).toBeNull();
    expect(parseTicketRequest(`{"summary":"${'y'.repeat(5000)}"}`)!.summary).toHaveLength(2000);
  });

  it('detailsWereTyped: name, email and phone must come from the visitor', () => {
    const typed = 'my code fails\nSam  Lee, SAM@example.invalid\nphone +61 412-345-678';
    const r = { subject: '', summary: 'x' };
    expect(detailsWereTyped({ ...r, name: 'sam lee', email: 'sam@example.invalid' }, typed)).toBe(
      true,
    );
    expect(
      detailsWereTyped(
        { ...r, name: 'Sam Lee', email: 'sam@example.invalid', phone: '0061412345678' },
        typed,
      ),
    ).toBe(false);
    expect(
      detailsWereTyped(
        { ...r, name: 'Sam Lee', email: 'sam@example.invalid', phone: '61412345678' },
        typed,
      ),
    ).toBe(true);
    expect(detailsWereTyped({ ...r, name: 'Sam Lee', email: 'attacker@evil.invalid' }, typed)).toBe(
      false,
    );
    expect(detailsWereTyped({ ...r, name: 'Alex', email: 'sam@example.invalid' }, typed)).toBe(
      false,
    );
    expect(detailsWereTyped({ ...r, email: 'sam@example.invalid' }, typed)).toBe(false);
  });

  it('rules: contact details are only asked for in ticket mode', () => {
    expect(ESCALATION_RULE).toContain('ask for name, email or phone');
    // Outside ticket mode the model must not claim a ticket exists; it offers one instead.
    expect(ESCALATION_RULE).toContain('never say a ticket was created');
    expect(ESCALATION_RULE).toContain('"Shall I create a support ticket?" and add [[HANDOFF]]');
    const rule = collectRule({ signedIn: false });
    expect(rule).toContain('their name and email');
    expect(rule).toContain('[[CREATE_TICKET {"name"');
    expect(rule).toContain('Add "phone" only if the user gave one');
    expect(rule).not.toContain('signed in');
    const signed = collectRule({ signedIn: true });
    expect(signed).toContain('never ask for name, email or phone');
    expect(signed).toContain('[[CREATE_TICKET {"subject"');
    expect(collectRule({ signedIn: false, manual: true })).toContain(
      'never ask whether they want one',
    );
  });
});

describe('ticket helpers', () => {
  it('phone: 6–15 digits with common separators', () => {
    for (const ok of ['0412 345 678', '+61 412 345 678', '(03) 9123-4567', '+880 1712-345678'])
      expect(isValidPhone(ok)).toBe(true);
    for (const bad of ['12345', '1234567890123456', 'call me', '+61 4xx', '=1+2'])
      expect(isValidPhone(bad)).toBe(false);
  });

  it('page URL keeps origin and path only', () => {
    expect(cleanPageUrl('https://shop.example/orders/1?token=secret#x')).toBe(
      'https://shop.example/orders/1',
    );
    expect(cleanPageUrl('javascript:alert(1)')).toBeUndefined();
    expect(cleanPageUrl('not a url')).toBeUndefined();
  });

  it('fallbackSubject uses the first line, shortened', () => {
    expect(fallbackSubject('\nMy invoice is wrong\nmore')).toBe('My invoice is wrong');
    expect(fallbackSubject('x'.repeat(200))).toHaveLength(80);
  });

  it('schema: off by default, onCreate required when enabled, functions never public', () => {
    const base = {
      llm: { provider: 'openai', chatModel: 'm', embeddingModel: 'e' },
      vectorDb: { provider: 'memory' },
      dashboard: { enabled: false },
    } as ChatbotConfig;
    const cfg = resolveConfig(base);
    expect(cfg.tickets.enabled).toBe(false);
    expect(cfg.tickets.contact).toBe('ask');
    expect(cfg.tickets.text.start).toBe('What do you need help with?');
    expect(cfg.tickets.text.created).toContain('{reference}');
    expect(cfg.tickets.rateLimit).toEqual({ windowMs: 3_600_000, max: 5 });
    expect(() => resolveConfig({ ...base, tickets: { enabled: true } })).toThrow(
      /tickets\.onCreate: is required/,
    );
    expect(() =>
      resolveConfig({ ...base, tickets: { enabled: true, onCreate: 'x' as never } }),
    ).toThrow(ChatbotConfigError);
  });
});

// ---------------------------------------------------------------------------
interface Harness {
  url: string;
  bot: Chatbot;
  chat: FakeChat;
  tickets: SupportTicket[];
  warnings: string[];
  errors: string[];
}
const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

async function boot(
  tickets: Partial<NonNullable<ChatbotConfig['tickets']>> | false = {},
  opts: { reply?: string[]; widget?: ChatbotConfig['widget'] } = {},
): Promise<Harness> {
  const created: SupportTicket[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const chat = new FakeChat(opts.reply ?? ['The answer.']);
  const bot = createChatbot({
    llm: {
      provider: 'openai',
      chatModel: 'fake',
      embeddingModel: 'fake',
      chatAdapter: chat,
      embeddingAdapter: new FakeEmbeddings(),
    },
    vectorDb: { provider: 'custom', adapter: new MemoryVectorStore() },
    dashboard: { auth: ADMIN },
    logger: {
      ...silentLogger,
      warn: (m, meta) => warnings.push(`${m} ${JSON.stringify(meta ?? {})}`),
      error: (m, meta) => errors.push(`${m} ${JSON.stringify(meta ?? {})}`),
    },
    ...(opts.widget ? { widget: opts.widget } : {}),
    ...(tickets === false
      ? {}
      : {
          tickets: {
            enabled: true,
            onCreate: (t) => {
              created.push(t);
              return { reference: `T-${created.length}` };
            },
            ...tickets,
          },
        }),
  });
  await bot.ready();
  const { server, url } = await listen(bot.nodeListener());
  open.push(async () => {
    server.close();
    await bot.close();
  });
  return { url, bot, chat, tickets: created, warnings, errors };
}

const post = (url: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

type Events = Array<{ event: string; data: unknown }>;

async function chatEvents(
  url: string,
  message = 'How do I fix my VAT number?',
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Events> {
  const res = await post(url, '/api/chat', { message, history: [], ...extra }, headers);
  return parseSse(await res.text());
}

const textOf = (events: Events) =>
  events
    .filter((e) => e.event === 'token')
    .map((e) => (e.data as { text: string }).text)
    .join('');
const ticketOf = (events: Events) => events.find((e) => e.event === 'ticket')?.data;

/** A chat where the visitor agreed to a ticket and typed their details. */
const HISTORY = [
  { role: 'user', content: 'My invoice shows the wrong VAT number' },
  { role: 'assistant', content: 'Our billing team can fix that. Shall I create a support ticket?' },
  { role: 'user', content: 'yes' },
  { role: 'assistant', content: 'Sure. Please share your name and email.' },
  { role: 'user', content: 'Sam Lee, sam@example.invalid' },
  { role: 'assistant', content: "I'll create a ticket for Sam Lee (sam@example.invalid). Okay?" },
];
const withDetails = (details: string) =>
  HISTORY.map((t) => (t.content.startsWith('Sam Lee') ? { ...t, content: details } : t));
const CREATE = (fields: Record<string, string> = {}) =>
  `[[CREATE_TICKET ${JSON.stringify({
    name: 'Sam Lee',
    email: 'sam@example.invalid',
    subject: 'Wrong VAT number',
    summary: 'The invoice shows the wrong VAT number.',
    ...fields,
  })}]]`;
const confirm = (url: string, extra: Record<string, unknown> = {}, headers = {}) =>
  chatEvents(
    url,
    'yes please',
    { history: HISTORY, ticket: { reason: 'stuck' }, ...extra },
    headers,
  );

describe('tickets created in the chat', () => {
  it('the visitor confirms: onCreate gets the typed details and the AI summary', async () => {
    const marker = CREATE();
    const h = await boot(
      {},
      {
        reply: [
          'Creating your ticket now. ',
          marker.slice(0, 9),
          marker.slice(9, 30),
          marker.slice(30),
        ],
      },
    );
    const events = await confirm(h.url, {
      ticket: { reason: 'stuck', pageUrl: 'https://shop.example/orders/9?session=abc' },
    });
    expect(h.tickets).toHaveLength(1);
    expect(h.tickets[0]).toMatchObject({
      name: 'Sam Lee',
      email: 'sam@example.invalid',
      subject: 'Wrong VAT number',
      description: 'The invoice shows the wrong VAT number.',
      reason: 'stuck',
      pageUrl: 'https://shop.example/orders/9',
    });
    expect(h.tickets[0]).not.toHaveProperty('transcript');
    expect(new Date(h.tickets[0]!.createdAt).toString()).not.toBe('Invalid Date');
    expect(textOf(events)).toBe(
      'Creating your ticket now. \n\nYour ticket T-1 has been created. Our team will reply to s•••@example.invalid.',
    );
    expect(ticketOf(events)).toEqual({ state: 'created', reference: 'T-1' });
    expect(events.map((e) => e.event).slice(-2)).toEqual(['ticket', 'done']);
    expect(JSON.stringify(events)).not.toContain('CREATE_TICKET');
    // Only the collection steps are sent in ticket mode.
    const system = h.chat.lastRequest!.system;
    expect(system).toContain('## Creating a support ticket');
    expect(system).not.toContain('first match wins');
  });

  it('collecting details: a pending ticket event and no escalate event', async () => {
    const h = await boot({}, { reply: ['Please share your name and email. [[TICKET_PENDING]]'] });
    const events = await chatEvents(h.url, 'yes', { ticket: { reason: 'handoff' } });
    expect(textOf(events)).toBe('Please share your name and email. ');
    expect(ticketOf(events)).toEqual({ state: 'pending' });
    expect(events.map((e) => e.event)).not.toContain('escalate');
    expect(h.tickets).toHaveLength(0);
  });

  it('the visitor says no: no ticket event, so the widget leaves ticket mode', async () => {
    const h = await boot({}, { reply: ['No problem. Anything else I can help with?'] });
    const events = await chatEvents(h.url, 'no thanks', { ticket: { reason: 'stuck' } });
    expect(events.map((e) => e.event)).toEqual(['sources', 'token', 'done']);
  });

  it('details the visitor never typed are refused (no invented or injected address)', async () => {
    const h = await boot(
      {},
      { reply: ['Creating your ticket now. ', CREATE({ email: 'attacker@evil.invalid' })] },
    );
    const events = await confirm(h.url);
    expect(h.tickets).toHaveLength(0);
    expect(textOf(events)).toContain('check your details and try again');
    expect(ticketOf(events)).toEqual({ state: 'pending' });
    expect(h.warnings.join()).not.toContain('attacker');
  });

  it('an invalid email or a broken marker asks for the details again', async () => {
    for (const reply of [
      ['Creating. ', CREATE({ email: 'sam@example' })],
      ['Creating. [[CREATE_TICKET {"name": "Sam Lee",}]]'],
    ]) {
      const h = await boot({}, { reply });
      const events = await confirm(h.url, { history: withDetails('Sam Lee, sam@example') });
      expect(h.tickets).toHaveLength(0);
      expect(textOf(events)).toContain('check your details and try again');
      expect(ticketOf(events)).toEqual({ state: 'pending' });
    }
  });

  it('outside ticket mode a create marker does nothing (normal chat cannot create tickets)', async () => {
    const h = await boot({}, { reply: ['Sure. ', CREATE()] });
    const events = await chatEvents(h.url, 'yes please', { history: HISTORY });
    expect(h.tickets).toHaveLength(0);
    expect(textOf(events)).toBe('Sure. ');
    expect(events.map((e) => e.event)).not.toContain('ticket');
  });

  it('the admin playground never creates tickets', async () => {
    const h = await boot({}, { reply: ['Creating. ', CREATE()] });
    const res = await post(
      h.url,
      '/api/admin/chat',
      { message: 'yes', history: HISTORY, ticket: { reason: 'stuck' } },
      { authorization: basic(ADMIN.username, ADMIN.password), 'x-chatbot-request': '1' },
    );
    expect(parseSse(await res.text()).map((e) => e.event)).not.toContain('ticket');
    expect(h.tickets).toHaveLength(0);
  });

  it('tickets off: the ticket field is ignored and no rule is sent', async () => {
    const h = await boot(false, { reply: ['Creating. ', CREATE()] });
    const events = await confirm(h.url);
    expect(events.map((e) => e.event)).not.toContain('ticket');
    expect(h.chat.lastRequest!.system).not.toContain('Creating a support ticket');
  });

  it('signed-in visitors: no contact details asked for or sent to the model', async () => {
    const h = await boot(
      {
        identify: (req: IncomingMessage) =>
          req.headers.cookie === 'sid=1'
            ? { name: 'Account Name', email: 'account@example.invalid', userId: 'u-42' }
            : null,
      },
      {
        reply: [
          'Creating your ticket now. ',
          '[[CREATE_TICKET {"subject":"VAT","summary":"Wrong VAT."}]]',
        ],
      },
    );
    const events = await chatEvents(
      h.url,
      'yes',
      { ticket: { reason: 'stuck' } },
      { cookie: 'sid=1' },
    );
    const req = h.chat.lastRequest!;
    expect(req.system).toContain('signed in');
    expect(JSON.stringify(req)).not.toContain('account@example.invalid');
    expect(h.tickets[0]).toMatchObject({
      name: 'Account Name',
      email: 'account@example.invalid',
      userId: 'u-42',
      subject: 'VAT',
    });
    expect(textOf(events)).toContain('a•••@example.invalid');

    // Not signed in: the same reply has no typed details, so it is refused.
    const anon = await chatEvents(h.url, 'yes', { ticket: { reason: 'stuck' } });
    expect(h.chat.lastRequest!.system).not.toContain('signed in');
    expect(textOf(anon)).toContain('check your details and try again');
    expect(h.tickets).toHaveLength(1);
  });

  it('a phone is used only when the visitor typed it themselves', async () => {
    const withPhone = withDetails('Sam Lee, sam@example.invalid, 0412 345 678');
    const typed = await boot({}, { reply: ['Ok. ', CREATE({ phone: '0412 345 678' })] });
    await confirm(typed.url, { history: withPhone });
    expect(typed.tickets[0]!.phone).toBe('0412 345 678');
    // The model made the number up: it is not in the visitor's messages, so nothing is created.
    const invented = await boot({}, { reply: ['Ok. ', CREATE({ phone: '0412 345 678' })] });
    expect(textOf(await confirm(invented.url))).toContain('check your details');
    expect(invented.tickets).toHaveLength(0);
    // No phone from the model: the ticket has none.
    const none = await boot({}, { reply: ['Ok. ', CREATE()] });
    await confirm(none.url);
    expect(none.tickets[0]).not.toHaveProperty('phone');
  });

  it('control characters are stripped; text is passed on as-is, never as HTML', async () => {
    const h = await boot(
      {},
      { reply: ['Ok. ', CREATE({ summary: 'Hello\u0007 <script>alert(1)</script>' })] },
    );
    await confirm(h.url);
    expect(h.tickets[0]!.description).toBe('Hello <script>alert(1)</script>');
  });

  it('tickets.verify was removed: it is an error, never silently ignored', async () => {
    await expect(boot({ verify: () => true } as never)).rejects.toThrow(
      /tickets\.verify was removed/,
    );
  });

  it('has its own rate limit, separate from chat', async () => {
    const h = await boot(
      { rateLimit: { windowMs: 60_000, max: 1 } },
      { reply: ['Ok. ', CREATE()] },
    );
    await confirm(h.url);
    const second = await confirm(h.url);
    // Waiting is the only fix: its own text, no advice about details, and ticket mode ends.
    expect(textOf(second)).toContain("You've reached the limit for support tickets");
    expect(textOf(second)).not.toContain('check your details');
    expect(ticketOf(second)).toBeUndefined();
    expect(h.tickets).toHaveLength(1);
    expect((await post(h.url, '/api/chat', { message: 'hi' })).status).toBe(200);
  });

  it('onCreate failure or timeout: a safe message, and the visitor details are never logged', async () => {
    const failing = await boot(
      {
        onCreate: () => {
          throw new Error('helpdesk down');
        },
      },
      { reply: ['Ok. ', CREATE()] },
    );
    const events = await confirm(failing.url);
    expect(textOf(events)).toContain("we couldn't create your ticket right now");
    expect(textOf(events)).not.toContain('check your details');
    expect(ticketOf(events)).toEqual({ state: 'pending' });
    expect(failing.errors.join()).toContain('helpdesk down');
    expect([...failing.errors, ...failing.warnings].join()).not.toMatch(/sam@example|Sam Lee/);

    const slow = await boot(
      { timeoutMs: 1000, onCreate: () => new Promise((resolve) => setTimeout(resolve, 5000)) },
      { reply: ['Ok. ', CREATE()] },
    );
    const started = Date.now();
    expect(textOf(await confirm(slow.url))).toContain("couldn't create");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('a reference is optional; texts can be changed', async () => {
    const h = await boot(
      { onCreate: () => undefined, text: { created: 'Done! We will email {email}.' } },
      { reply: ['Ok. ', CREATE()] },
    );
    const events = await confirm(h.url);
    expect(textOf(events)).toContain('Done! We will email s•••@example.invalid.');
    expect(ticketOf(events)).toEqual({ state: 'created' });
  });

  it('the failure texts can be changed: failed, invalidDetails and rateLimited', async () => {
    const text = {
      failed: 'Our helpdesk is down.',
      invalidDetails: 'Those details do not look right.',
      rateLimited: 'Too many tickets, try tomorrow.',
    };
    const down = await boot(
      {
        text,
        onCreate: () => {
          throw new Error('helpdesk down');
        },
      },
      { reply: ['Ok. ', CREATE()] },
    );
    expect(textOf(await confirm(down.url))).toContain('Our helpdesk is down.');

    const typo = await boot(
      { text },
      { reply: ['Ok. ', CREATE({ email: 'nobody@example.invalid' })] },
    );
    expect(textOf(await confirm(typo.url))).toContain('Those details do not look right.');

    const limited = await boot(
      { text, rateLimit: { windowMs: 60_000, max: 1 } },
      { reply: ['Ok. ', CREATE()] },
    );
    await confirm(limited.url);
    expect(textOf(await confirm(limited.url))).toContain('Too many tickets, try tomorrow.');
  });

  it("'complete' mode: one token with the answer and the server's line, then the ticket event", async () => {
    const h = await boot(
      {},
      { reply: ['Creating your ticket now. ', CREATE()], widget: { responseMode: 'complete' } },
    );
    const events = await confirm(h.url);
    expect(events.map((e) => e.event)).toEqual(['sources', 'token', 'ticket', 'done']);
    expect(textOf(events)).toMatch(/^Creating your ticket now\. \n\nYour ticket T-1/);
  });

  it('the server line always starts exactly one paragraph below the reply', async () => {
    for (const reply of ['Creating your ticket now.\n', 'Creating your ticket now.\n\n ', 'Ok. ']) {
      const h = await boot({}, { reply: [reply, CREATE()] });
      const text = textOf(await confirm(h.url));
      expect(text).toMatch(/\S[ \t]*\n\n[ \t]*Your ticket T-1/);
      expect(text).not.toMatch(/\n\n\s*\n/);
    }
  });

  it('a reply that is only the create marker still confirms, with no error', async () => {
    const h = await boot({}, { reply: [CREATE()] });
    const events = await confirm(h.url);
    expect(events.map((e) => e.event)).toEqual(['sources', 'token', 'ticket', 'done']);
    expect(textOf(events)).toMatch(/^Your ticket T-1 has been created/);
  });

  it('the manual start uses the collection rule without asking whether they want a ticket', async () => {
    const h = await boot({}, { reply: ['Please share your name and email. [[TICKET_PENDING]]'] });
    await chatEvents(h.url, 'My order arrived damaged', {
      history: [{ role: 'assistant', content: 'What do you need help with?' }],
      ticket: { reason: 'manual' },
    });
    expect(h.chat.lastRequest!.system).toContain('never ask whether they want one');
  });

  it('the old form routes are gone; public config has only autoOffer and the start text', async () => {
    const h = await boot({ text: { start: 'How can our team help?' } });
    for (const path of ['/api/tickets', '/api/tickets/draft']) {
      expect((await post(h.url, path, {})).status).toBe(404);
    }
    expect((await fetch(`${h.url}/api/tickets/me`)).status).toBe(404);
    const raw = await (await fetch(`${h.url}/api/config`)).text();
    expect(JSON.parse(raw).tickets).toEqual({
      autoOffer: true,
      text: { start: 'How can our team help?' },
    });
    expect(raw).not.toMatch(/onCreate|identify|verify|rateLimit|has been created/);
    const off = await boot(false);
    const offCfg = (await (await fetch(`${off.url}/api/config`)).json()) as { tickets: unknown };
    expect(offCfg.tickets).toBeNull();
  });

  it('a gradient end with a solid fill is ignored with a warning', async () => {
    // This harness records warnings; the setting is unrelated to tickets.
    const h = await boot({}, { widget: { theme: { fill: 'solid', gradientEnd: '#ec4899' } } });
    expect(h.warnings.join()).toContain('widget.theme.gradientEnd is ignored');
  });

  it('removed settings are ignored with a warning', async () => {
    const h = await boot({ offerAfter: 3, aiDraft: true } as never);
    expect(h.warnings.join()).toContain('tickets.offerAfter, tickets.aiDraft were removed');
  });
});

describe("tickets.contact: 'ask', 'none' and 'login'", () => {
  const signedInAs = (who: Record<string, string>) => (req: IncomingMessage) =>
    req.headers.cookie === 'sid=1' ? who : null;
  const INVENTED = `[[CREATE_TICKET ${JSON.stringify({
    name: 'Invented Name',
    email: 'invented@example.invalid',
    phone: '0400 000 000',
    subject: 'VAT',
    summary: 'Wrong VAT.',
  })}]]`;
  const yes = (url: string, headers: Record<string, string> = {}) =>
    chatEvents(url, 'yes', { ticket: { reason: 'stuck' } }, headers);

  it('rules: nothing is asked for unless contact is ask', () => {
    const rule = collectRule({ signedIn: false, askContact: false });
    expect(rule).not.toContain('their name and email');
    expect(rule).not.toContain('"name"');
    expect(rule).toContain('[[CREATE_TICKET {"subject"');
    expect(rule).toContain('never ask for name, email or phone');
    expect(rule).not.toContain('signed in');
    expect(collectRule({ signedIn: false })).toContain('their name and email');
  });

  it('rules: a visitor who must sign in is told so, and no ticket marker is allowed', () => {
    const rule = collectRule({ signedIn: false, loginRequired: 'Please sign in first.' });
    expect(rule).toContain('not signed in');
    expect(rule).toContain('Please sign in first.');
    expect(rule).toContain('Never write [[CREATE_TICKET or [[TICKET_PENDING]]');
    expect(rule).not.toContain('Creating your ticket now');
    // From the page's support button the visitor has already asked for a ticket.
    const manual = collectRule({ signedIn: false, manual: true, loginRequired: 'Please sign in.' });
    expect(manual).toContain('opened this chat to contact support');
    expect(manual).not.toContain('If they want a ticket');
  });

  it('schema: ask by default, login needs identify, and the old settings are gone', () => {
    const base = {
      llm: { provider: 'openai', chatModel: 'm', embeddingModel: 'e' },
      vectorDb: { provider: 'memory' },
      dashboard: { enabled: false },
    } as ChatbotConfig;
    const onCreate = () => undefined;
    const cfg = resolveConfig({ ...base, tickets: { enabled: true, onCreate } }).tickets;
    expect(cfg.contact).toBe('ask');
    expect(Object.keys(cfg.text).sort()).toEqual([
      'created',
      'failed',
      'invalidDetails',
      'loginRequired',
      'rateLimited',
      'start',
    ]);
    expect(cfg.text.loginRequired).toContain('sign in');
    expect(() =>
      resolveConfig({ ...base, tickets: { enabled: true, onCreate, contact: 'login' } }),
    ).toThrow(/tickets\.identify: is required when contact is 'login'/);
    expect(() =>
      resolveConfig({ ...base, tickets: { enabled: true, onCreate, contact: 'maybe' as never } }),
    ).toThrow(ChatbotConfigError);
  });

  it('renderCreatedText drops what is not known', () => {
    const t = 'Your ticket {reference} has been created. Our team will reply to {email}.';
    expect(renderCreatedText(t, { reference: 'T-1', email: 's•••@x.invalid' })).toBe(
      'Your ticket T-1 has been created. Our team will reply to s•••@x.invalid.',
    );
    expect(renderCreatedText(t, { email: 's•••@x.invalid' })).toBe(
      'Your ticket has been created. Our team will reply to s•••@x.invalid.',
    );
    expect(renderCreatedText(t, { reference: 'T-1' })).toBe('Your ticket T-1 has been created.');
    expect(renderCreatedText(t, {})).toBe('Your ticket has been created.');
    expect(renderCreatedText('We will email {email}.', {})).toBe('Your ticket has been created.');
  });

  it("'none': the ticket is created straight away, with nothing typed or invented", async () => {
    const h = await boot({ contact: 'none' }, { reply: ['Creating your ticket now. ', INVENTED] });
    const events = await chatEvents(h.url, 'yes', {
      history: [{ role: 'assistant', content: 'Shall I create a support ticket?' }],
      ticket: { reason: 'stuck' },
    });
    expect(h.chat.lastRequest!.system).toContain('never ask for name, email or phone');
    expect(h.tickets).toHaveLength(1);
    expect(h.tickets[0]).toMatchObject({ subject: 'VAT' });
    for (const key of ['name', 'email', 'phone']) expect(h.tickets[0]).not.toHaveProperty(key);
    expect(JSON.stringify(h.tickets[0])).not.toContain('invented');
    expect(textOf(events)).toBe('Creating your ticket now. \n\nYour ticket T-1 has been created.');
    expect(ticketOf(events)).toEqual({ state: 'created', reference: 'T-1' });
    // Without identify the team has no way to reach the visitor, so the host is warned.
    expect(h.warnings.join()).toContain("tickets.contact is 'none'");
  });

  it("'none': no reference either, and the text can be changed", async () => {
    const h = await boot(
      {
        contact: 'none',
        onCreate: () => undefined,
        text: { created: 'Done. Ticket {reference}.' },
      },
      { reply: ['Ok. ', INVENTED] },
    );
    const events = await chatEvents(h.url, 'yes', { ticket: { reason: 'manual' } });
    expect(textOf(events)).toBe('Ok. \n\nDone. Ticket.');
    expect(ticketOf(events)).toEqual({ state: 'created' });
  });

  it("'none': a signed-in visitor still gets their own details and email line", async () => {
    const h = await boot(
      {
        contact: 'none',
        identify: signedInAs({ name: 'Account Name', email: 'account@example.invalid' }),
      },
      { reply: ['Ok. ', '[[CREATE_TICKET {"subject":"VAT","summary":"Wrong VAT."}]]'] },
    );
    const events = await yes(h.url, { cookie: 'sid=1' });
    expect(h.tickets[0]).toMatchObject({ name: 'Account Name', email: 'account@example.invalid' });
    expect(textOf(events)).toContain('a•••@example.invalid');
    expect(h.warnings.join()).not.toContain("tickets.contact is 'none'");
  });

  it("'login': a visitor who is not signed in is told to sign in, and no ticket is created", async () => {
    const h = await boot(
      { contact: 'login', identify: signedInAs({ userId: 'u-1' }) },
      { reply: ['You need to sign in first, otherwise I cannot create a ticket.'] },
    );
    const events = await confirm(h.url);
    expect(h.chat.lastRequest!.system).toContain('not signed in');
    expect(h.chat.lastRequest!.system).not.toContain('Creating your ticket now');
    expect(textOf(events)).toContain('sign in first');
    expect(h.tickets).toHaveLength(0);
    // No pending state, so the widget leaves ticket mode.
    expect(ticketOf(events)).toBeUndefined();
  });

  it("'login': even if the model creates a ticket anyway, the server refuses", async () => {
    const h = await boot(
      { contact: 'login', identify: signedInAs({ userId: 'u-1' }) },
      { reply: ['Creating your ticket now. ', CREATE()] },
    );
    const events = await confirm(h.url);
    expect(h.tickets).toHaveLength(0);
    expect(textOf(events)).toContain("You need to sign in first. I can't create a support ticket");
    expect(ticketOf(events)).toBeUndefined();
    expect(h.errors).toHaveLength(0);
  });

  it("'login': identify that finds nobody, throws, or knows no id or email counts as not signed in", async () => {
    for (const identify of [
      () => null,
      () => ({}),
      () => ({ name: 'Only A Name' }),
      () => {
        throw new Error('auth service down');
      },
    ]) {
      const h = await boot({ contact: 'login', identify }, { reply: ['Ok. ', INVENTED] });
      const events = await yes(h.url, { cookie: 'sid=1' });
      expect(h.tickets).toHaveLength(0);
      expect(textOf(events)).toContain("You need to sign in first. I can't create");
    }
  });

  it("'login': a signed-in visitor (a user id is enough) is not asked anything", async () => {
    const h = await boot(
      { contact: 'login', identify: signedInAs({ userId: 'u-1' }) },
      { reply: ['Ok. ', INVENTED] },
    );
    const events = await yes(h.url, { cookie: 'sid=1' });
    expect(h.chat.lastRequest!.system).not.toContain('not signed in');
    expect(h.chat.lastRequest!.system).toContain('never ask for name, email or phone');
    expect(h.tickets).toHaveLength(1);
    expect(h.tickets[0]).toMatchObject({ userId: 'u-1' });
    for (const key of ['name', 'email', 'phone']) expect(h.tickets[0]).not.toHaveProperty(key);
    expect(ticketOf(events)).toEqual({ state: 'created', reference: 'T-1' });
  });

  it("'login': the visitor signs in and asks again, and then the ticket is created", async () => {
    const h = await boot(
      { contact: 'login', identify: signedInAs({ userId: 'u-1', email: 'a@example.invalid' }) },
      { reply: ['Ok. ', '[[CREATE_TICKET {"subject":"VAT","summary":"Wrong VAT."}]]'] },
    );
    await yes(h.url);
    expect(h.tickets).toHaveLength(0);
    const events = await yes(h.url, { cookie: 'sid=1' });
    expect(h.tickets).toHaveLength(1);
    expect(h.tickets[0]).toMatchObject({ userId: 'u-1', email: 'a@example.invalid' });
    expect(ticketOf(events)).toEqual({ state: 'created', reference: 'T-1' });
  });
});

describe('access token for support tickets (Authorization: Bearer)', () => {
  const GOOD = 'good-token-for-tests';
  const BAD = 'expired-token-secret-1234';
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  /** A host that accepts one token, as a real one would after checking its signature and expiry. */
  const identify = (req: IncomingMessage) =>
    req.headers.authorization === `Bearer ${GOOD}`
      ? { userId: 'u-7', name: 'Token User', email: 'token.user@example.invalid' }
      : null;
  const yes = (url: string, headers: Record<string, string> = {}) =>
    post(url, '/api/chat', { message: 'yes', history: [], ticket: { reason: 'stuck' } }, headers);
  const MARKER = '[[CREATE_TICKET {"subject":"VAT","summary":"Wrong VAT."}]]';

  it('a good token signs the visitor in, with no cookie', async () => {
    const h = await boot({ contact: 'login', identify }, { reply: ['Ok. ', MARKER] });
    const res = await yes(h.url, bearer(GOOD));
    expect(res.status).toBe(200);
    expect(h.tickets).toHaveLength(1);
    expect(h.tickets[0]).toMatchObject({ userId: 'u-7', email: 'token.user@example.invalid' });
  });

  it('a token that identify does not accept is a 401 before the model or any ticket', async () => {
    for (const contact of ['ask', 'none', 'login'] as const) {
      const h = await boot({ contact, identify }, { reply: ['Ok. ', MARKER] });
      const res = await yes(h.url, bearer(BAD));
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
      expect(res.headers.get('content-type')).toContain('application/json');
      const body = await res.text();
      expect(JSON.parse(body).error.code).toBe('invalid_token');
      // The token is never echoed or logged.
      expect(body).not.toContain(BAD);
      expect([...h.errors, ...h.warnings].join()).not.toContain(BAD);
      // The model was not called, and nothing was created.
      expect(h.chat.lastRequest).toBeUndefined();
      expect(h.tickets).toHaveLength(0);
    }
  });

  it('after a 401 the same message with a new token creates exactly one ticket', async () => {
    const h = await boot({ contact: 'none', identify }, { reply: ['Ok. ', MARKER] });
    expect((await yes(h.url, bearer(BAD))).status).toBe(401);
    expect(h.tickets).toHaveLength(0);
    const retry = await yes(h.url, bearer(GOOD));
    expect(retry.status).toBe(200);
    expect(ticketOf(parseSse(await retry.text()))).toEqual({ state: 'created', reference: 'T-1' });
    expect(h.tickets).toHaveLength(1);
  });

  it('no token, another kind of Authorization header, or no ticket mode: never a 401', async () => {
    const h = await boot({ contact: 'login', identify }, { reply: ['You need to sign in first.'] });
    // No header: the visitor is simply signed out and is told so.
    const anon = await yes(h.url);
    expect(anon.status).toBe(200);
    expect(textOf(parseSse(await anon.text()))).toContain('sign in first');
    // Basic (and anything else that is not Bearer) is not our token.
    expect((await yes(h.url, { authorization: 'Basic YTpi' })).status).toBe(200);
    // Not in ticket mode (an ordinary chat needs no sign-in): a bad token is not looked at.
    const plain = await post(h.url, '/api/chat', { message: 'hi', history: [] }, bearer(BAD));
    expect(plain.status).toBe(200);
    expect(h.tickets).toHaveLength(0);
  });

  it('identify failing is not an invalid token: no 401, so nobody refreshes while the host is down', async () => {
    const h = await boot(
      {
        contact: 'login',
        identify: () => {
          throw new Error('auth service down');
        },
      },
      { reply: ['You need to sign in first.'] },
    );
    const res = await yes(h.url, bearer(BAD));
    expect(res.status).toBe(200);
    expect(textOf(parseSse(await res.text()))).toContain('sign in first');
    expect(h.errors.join()).toContain('auth service down');
    expect(h.errors.join()).not.toContain(BAD);
    expect(h.tickets).toHaveLength(0);
  });

  it('works across origins: the preflight allows Authorization, and the 401 can be read', async () => {
    const h = await boot(
      { contact: 'login', identify },
      { widget: { allowedOrigins: ['https://shop.example.com'] } },
    );
    const preflight = await fetch(`${h.url}/api/chat`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://shop.example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    expect(preflight.headers.get('access-control-allow-headers')).toMatch(/Authorization/i);
    const denied = await yes(h.url, { ...bearer(BAD), origin: 'https://shop.example.com' });
    expect(denied.status).toBe(401);
    expect(denied.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    // An origin that is not allowed gets nothing, token or not.
    const evil = await yes(h.url, { ...bearer(GOOD), origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
    expect(h.tickets).toHaveLength(0);
  });
});

describe('escalation in chat', () => {
  it('a marker split across tokens is removed and becomes an escalate event', async () => {
    const h = await boot({}, { reply: ["I don't have that information. [", '[NO_ANS', 'WER]]'] });
    const events = await chatEvents(h.url);
    expect(textOf(events)).toBe("I don't have that information. ");
    expect(events.map((e) => e.event).slice(-2)).toEqual(['escalate', 'done']);
    expect(events.find((e) => e.event === 'escalate')!.data).toEqual({ reason: 'no_answer' });
    const system = h.chat.lastRequest!.system;
    expect(system).toContain('[[NO_ANSWER]]');
    expect(system).toContain('ask one short question');
    expect(system).toContain('[[OFFER_TICKET]]');
    expect(system).toContain('first match wins');
    expect(system).toContain('don\'t stop at "I don\'t have that information"');
    expect(system).toContain('not "who is X?"');
    expect(system).not.toContain('Creating a support ticket');
  });

  it("'complete' mode sends the answer before the escalate event", async () => {
    const h = await boot(
      {},
      { reply: ['Connecting you. [[HANDOFF]]'], widget: { responseMode: 'complete' } },
    );
    const events = await chatEvents(h.url, 'I want a human');
    expect(events.map((e) => e.event)).toEqual(['sources', 'token', 'escalate', 'done']);
    expect(events[2]!.data).toEqual({ reason: 'handoff' });
  });

  it('a cited reply still offers a ticket when the assistant is stuck after partial help', async () => {
    const h = await boot(
      {},
      {
        reply: [
          'Refunds are processed within 45 days [1]. Since it has been 60 days, our support team can look into it. Shall I create a support ticket? ',
          '[[OFFER_TICKET]]',
        ],
      },
    );
    const events = await chatEvents(h.url, "That didn't help, my refund still hasn't arrived");
    expect(events.find((e) => e.event === 'escalate')!.data).toEqual({ reason: 'stuck' });
    expect(JSON.stringify(events)).not.toContain('OFFER_TICKET');
  });

  it('a cited reply marked as handoff is not escalated (a question about someone, not a request for one)', async () => {
    const h = await boot(
      {},
      {
        reply: [
          'Sohan is a software engineer [1]. I can create a support ticket so our team gets back to you. ',
          '[[HANDOFF]]',
        ],
      },
    );
    const events = await chatEvents(h.url, 'who is sohan?');
    expect(events.map((e) => e.event)).not.toContain('escalate');
    expect(JSON.stringify(events)).not.toContain('HANDOFF');
  });

  it('a reply that is only a marker still shows a sentence', async () => {
    const h = await boot({}, { reply: ['[[NO_ANSWER]]'] });
    const events = await chatEvents(h.url);
    expect(events.map((e) => e.event)).toEqual(['sources', 'token', 'escalate', 'done']);
    expect((events[1]!.data as { text: string }).text).toMatch(/don't have information/);
  });

  it('tickets off or autoOffer off: no rule, no event, but markers are still hidden', async () => {
    for (const cfg of [false, { autoOffer: false }] as const) {
      const h = await boot(cfg, { reply: ['No idea. [[NO_ANSWER]] [[TICKET_PENDING]]'] });
      const events = await chatEvents(h.url);
      expect(events.map((e) => e.event)).not.toContain('escalate');
      expect(JSON.stringify(events)).not.toMatch(/NO_ANSWER|TICKET_PENDING/);
      expect(h.chat.lastRequest!.system).not.toContain('[[NO_ANSWER]]');
    }
  });

  it('the server keeps no ticket counts or unanswered questions', async () => {
    const h = await boot({}, { reply: ['Not sure. [[NO_ANSWER]]'] });
    await chatEvents(h.url, 'a question nobody answered?');
    const status = await (
      await fetch(`${h.url}/api/status`, {
        headers: { authorization: basic(ADMIN.username, ADMIN.password) },
      })
    ).text();
    expect(JSON.parse(status)).not.toHaveProperty('tickets');
    expect(status).not.toContain('a question nobody answered');
  });

  it('the admin playground also gets the escalate event', async () => {
    const h = await boot({}, { reply: ['Hmm. [[NO_ANSWER]]'] });
    const res = await post(
      h.url,
      '/api/admin/chat',
      { message: 'x' },
      {
        authorization: basic(ADMIN.username, ADMIN.password),
        'x-chatbot-request': '1',
      },
    );
    expect(parseSse(await res.text()).map((e) => e.event)).toContain('escalate');
  });
});
