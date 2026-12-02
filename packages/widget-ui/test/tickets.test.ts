import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { maskEmail, maskVisitorEmails, nextTicketMode } from '../src/tickets.js';
import { ChatWidget, type WidgetConfig } from '../src/widget.js';

const config = (
  tickets: Partial<NonNullable<WidgetConfig['tickets']>> | null = {},
): WidgetConfig => ({
  aiName: 'Acme Bot',
  logoUrl: null,
  subtitle: null,
  placeholder: 'Ask me…',
  showSources: false,
  responseMode: 'complete',
  theme: {
    mode: 'light',
    primaryColor: '#2563eb',
    position: 'bottom-right',
    borderRadius: 12,
    showBranding: false,
  },
  initialMessage: { enabled: false, text: 'Hi', delayMs: 0, showOnce: true },
  limits: { maxMessageLength: 500, maxHistoryMessages: 10 },
  tickets:
    tickets === null
      ? null
      : { autoOffer: true, text: { start: 'What do you need help with?' }, ...tickets },
});

type Reason = 'no_answer' | 'stuck' | 'handoff';
function sseResponse(events: Array<[string, unknown]>): Response {
  const body = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const reply = (
  answer: string,
  extra: { reason?: Reason; ticket?: { state: string; reference?: string } } = {},
) =>
  sseResponse([
    ['token', { text: answer }],
    ...(extra.reason ? ([['escalate', { reason: extra.reason }]] as Array<[string, unknown]>) : []),
    ...(extra.ticket ? ([['ticket', extra.ticket]] as Array<[string, unknown]>) : []),
    ['done', {}],
  ]);
const offer = () =>
  reply('Our billing team can fix that. Shall I create a support ticket?', { reason: 'stuck' });
const askDetails = () =>
  reply('Sure. Please share your name and email.', { ticket: { state: 'pending' } });
const recap = () =>
  reply("I'll create a ticket for Sam Lee (sam@example.invalid). Shall I create the ticket?", {
    ticket: { state: 'pending' },
  });
const created = () =>
  reply(
    'Creating your ticket now.\n\nYour ticket T-1 has been created. Our team will reply to s•••@example.invalid.',
    { ticket: { state: 'created', reference: 'T-1' } },
  );

/** Replies in order, one per chat request, and records every call. */
function server(...replies: Array<() => Response>) {
  const calls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init, body: JSON.parse(String(init.body ?? '{}')) });
      const next = replies.shift();
      return next ? next() : new Response('{}', { status: 404 });
    }),
  );
  return calls;
}

const $$ = (w: ChatWidget, sel: string) => w.host.shadowRoot!.querySelectorAll(sel);
const texts = (w: ChatWidget) => [...$$(w, '.cb-msg')].map((n) => n.textContent ?? '');
const STORAGE = 'chatbot-widget:v1:/api';
const stored = () => JSON.parse(localStorage.getItem(STORAGE) ?? '{}');

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = '';
});
afterEach(() => vi.unstubAllGlobals());

// ---------------------------------------------------------------------------
describe('ticket mode rules', () => {
  it('an offer or a request for a person turns it on; "still trying" does not', () => {
    expect(nextTicketMode(null, { escalation: 'stuck' }, true)).toEqual({ reason: 'stuck' });
    expect(nextTicketMode(null, { escalation: 'handoff' }, true)).toEqual({ reason: 'handoff' });
    expect(nextTicketMode(null, { escalation: 'no_answer' }, true)).toBeNull();
    expect(nextTicketMode(null, { escalation: 'stuck' }, false)).toBeNull();
  });

  it('stays on while details are collected, ends when created or when the visitor moves on', () => {
    const on = { reason: 'stuck' as const };
    expect(nextTicketMode(on, { ticket: { state: 'pending' } }, true)).toBe(on);
    expect(nextTicketMode(on, { ticket: { state: 'created' } }, true)).toBeNull();
    expect(nextTicketMode(on, {}, true)).toBeNull();
    expect(nextTicketMode(on, { escalation: 'handoff' }, true)).toEqual({ reason: 'handoff' });
    // A pending event without ticket mode (should not happen) does not turn it on.
    expect(nextTicketMode(null, { ticket: { state: 'pending' } }, true)).toBeNull();
  });

  it('masks only the addresses the visitor typed', () => {
    expect(maskEmail('sam.lee@example.com')).toBe('s•••@example.com');
    const messages = [
      { role: 'assistant', content: 'Write to help@shop.example any time.' },
      { role: 'user', content: 'Sam, SAM@Example.invalid' },
      { role: 'assistant', content: 'A ticket for Sam (sam@example.invalid). Okay?' },
    ];
    maskVisitorEmails(messages);
    expect(messages.map((m) => m.content)).toEqual([
      'Write to help@shop.example any time.',
      'Sam, S•••@Example.invalid',
      'A ticket for Sam (s•••@example.invalid). Okay?',
    ]);
  });
});

describe('support tickets in the chat', () => {
  const mount = (cfg = config()) => {
    const w = new ChatWidget('/api', cfg).mount();
    w.open();
    return w;
  };

  it('full flow: offer, details in the chat, created; no buttons or forms anywhere', async () => {
    const calls = server(offer, askDetails, recap, created, () => reply('You are welcome!'));
    const w = mount();
    await w.send('my invoice shows the wrong VAT number');
    expect(calls[0]!.body).not.toHaveProperty('ticket');
    expect(calls[0]!.init.credentials).toBe('omit');

    await w.send('yes');
    expect(calls[1]!.body.ticket).toEqual({ reason: 'stuck', pageUrl: `${location.origin}/` });
    // Same-origin cookies, so the host can recognise a signed-in visitor.
    expect(calls[1]!.init.credentials).toBe('same-origin');

    await w.send('Sam Lee, sam@example.invalid');
    await w.send('yes please');
    expect(calls[3]!.body.ticket).toEqual({ reason: 'stuck', pageUrl: `${location.origin}/` });
    expect(texts(w).at(-1)).toContain('Your ticket T-1 has been created');

    // After the ticket: ticket mode is off and the typed email is masked everywhere.
    await w.send('thanks');
    expect(calls[4]!.body).not.toHaveProperty('ticket');
    const history = JSON.stringify(calls[4]!.body.history);
    expect(history).not.toContain('sam@example.invalid');
    expect(history).toContain('s•••@example.invalid');
    expect(localStorage.getItem(STORAGE)).not.toContain('sam@example.invalid');
    expect(stored()).not.toHaveProperty('ticket');

    expect($$(w, 'button.cb-chip, form.cb-tk, .cb-tk-actions, input')).toHaveLength(0);
    expect($$(w, '.cb-messages button')).toHaveLength(0);
  });

  it('"still trying" replies do not start ticket mode', async () => {
    const calls = server(
      () => reply('Which invoice is it?', { reason: 'no_answer' }),
      () => reply('Ok.'),
    );
    const w = mount();
    await w.send('my invoice is wrong');
    await w.send('the March one');
    expect(calls[1]!.body).not.toHaveProperty('ticket');
  });

  it('the visitor says no: the next message is a normal one', async () => {
    const calls = server(
      offer,
      () => reply('No problem.'),
      () => reply('Ok.'),
    );
    const w = mount();
    await w.send('my invoice is wrong');
    await w.send('no thanks');
    expect(calls[1]!.body).toHaveProperty('ticket');
    await w.send('what are your hours?');
    expect(calls[2]!.body).not.toHaveProperty('ticket');
  });

  it('ticket mode survives a reload and ends with "new conversation"', async () => {
    server(offer);
    const w = mount();
    await w.send('my invoice is wrong');
    expect(stored().ticket).toEqual({ reason: 'stuck' });

    document.body.innerHTML = '';
    const calls = server(askDetails);
    const again = mount();
    await again.send('yes');
    expect(calls[0]!.body.ticket).toMatchObject({ reason: 'stuck' });

    again.reset();
    const after = server(() => reply('Hi!'));
    await again.send('hello');
    expect(after[0]!.body).not.toHaveProperty('ticket');
  });

  it('an error keeps ticket mode so the visitor can try again', async () => {
    const calls = server(offer, () => new Response('{}', { status: 503 }), askDetails);
    const w = mount();
    await w.send('my invoice is wrong');
    await w.send('yes');
    expect(texts(w).at(-1)).toMatch(/unavailable/);
    await w.send('yes');
    expect(calls[2]!.body).toHaveProperty('ticket');
  });

  it('tickets off or autoOffer off: offers never start ticket mode', async () => {
    for (const cfg of [config(null), config({ autoOffer: false })]) {
      localStorage.clear();
      document.body.innerHTML = '';
      const calls = server(offer, () => reply('Ok.'));
      const w = mount(cfg);
      await w.send('my invoice is wrong');
      await w.send('yes');
      expect(calls[1]!.body).not.toHaveProperty('ticket');
      expect(calls[1]!.init.credentials).toBe('omit');
    }
  });

  it('the page support button starts a ticket in the chat without a model call', async () => {
    const calls = server(() =>
      reply('Please share your name and email.', { ticket: { state: 'pending' } }),
    );
    const w = new ChatWidget('/api', config({ autoOffer: false })).mount();
    const button = document.createElement('button');
    button.setAttribute('data-chatbot-support', '');
    document.body.append(button);
    button.click();
    expect(w.opened).toBe(true);
    expect(calls).toHaveLength(0);
    expect(texts(w)).toEqual(['What do you need help with?']);
    // A second click does not repeat the question.
    button.click();
    expect(texts(w)).toHaveLength(1);

    await w.send('my order arrived damaged');
    expect(calls[0]!.body.ticket).toMatchObject({ reason: 'manual' });
    expect(calls[0]!.body.history).toEqual([
      { role: 'assistant', content: 'What do you need help with?' },
    ]);
  });

  it('the support button does nothing when tickets are off', () => {
    const calls = server();
    const w = new ChatWidget('/api', config(null)).mount();
    w.contactSupport();
    expect(w.opened).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('configured start text is shown as text, never as HTML', () => {
    server();
    const w = new ChatWidget(
      '/api',
      config({ text: { start: '<img src=x onerror=alert(1)> Need help?' } }),
    ).mount();
    w.contactSupport();
    expect($$(w, '.cb-msg img')).toHaveLength(0);
    expect(texts(w)[0]).toContain('Need help?');
  });
});
