import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatWidget, type WidgetConfig } from '../src/widget.js';

const config = (over: Partial<WidgetConfig> = {}): WidgetConfig => ({
  brand: { name: 'Acme Store', logoUrl: null },
  assistant: {
    name: 'Support Assistant',
    avatarUrl: null,
    statusText: 'Online · replies instantly',
  },
  home: {
    title: 'Hello! How can we help today?',
    returningTitle: 'Welcome back! How can we help?',
    subtitle: 'Ask about orders.',
  },
  placeholder: 'Type your message…',
  showSources: false,
  showResetButton: false,
  showTimestamps: true,
  theme: {
    mode: 'light',
    primaryColor: '#6200ee',
    position: 'bottom-right',
    borderRadius: 22,
    showBranding: false,
  },
  initialMessage: { enabled: true, text: 'Hi! Need help?', delayMs: 1000, showOnce: true },
  limits: { maxMessageLength: 200, maxHistoryMessages: 6 },
  ...over,
});

function sseResponse(text: string): Response {
  const body = `event: token\ndata: ${JSON.stringify({ text })}\n\nevent: done\ndata: {}\n\n`;
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const $ = <T extends Element = HTMLElement>(w: ChatWidget, sel: string): T | null =>
  w.host.shadowRoot!.querySelector<T>(sel);
const $$ = (w: ChatWidget, sel: string) => [
  ...w.host.shadowRoot!.querySelectorAll<HTMLElement>(sel),
];
const click = (w: ChatWidget, sel: string) => $<HTMLButtonElement>(w, sel)!.click();
const lastAnswer = (w: ChatWidget) => $$(w, '.cb-msg-assistant').at(-1)?.textContent;
const sentBody = (mock: ReturnType<typeof vi.fn>, call: number) =>
  JSON.parse(mock.mock.calls[call]![1].body as string) as { message: string; history: unknown[] };

describe('home screen', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
  });
  afterEach(() => vi.unstubAllGlobals());

  it('first visit: greeting and one call to action, nothing else', () => {
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    expect(w.currentView).toBe('home');
    expect($(w, '.cb-home-title')?.textContent).toBe('Hello! How can we help today?');
    expect($(w, '.cb-home-sub')?.textContent).toBe('Ask about orders.');
    expect($(w, '.cb-recent')).toBeNull();
    expect($(w, '.cb-home input, .cb-home textarea')).toBeNull();
    expect($$(w, '.cb-home button').map((b) => b.className)).toEqual(['cb-icon-btn', 'cb-start']);
    expect($(w, '.cb-start')?.textContent).toBe('Start a conversation');
    expect($(w, '.cb-start .cb-start-icon svg')).not.toBeNull();
    expect($(w, '.cb-chat')!.hidden).toBe(true);
    expect($(w, '.cb-panel')!.dataset.view).toBe('home');
    expect(w.host.shadowRoot!.activeElement).toBe($(w, '.cb-start'));
  });

  it('"Start a conversation" opens the chat with the welcome message and focuses the input', () => {
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    click(w, '.cb-start');
    expect(w.currentView).toBe('chat');
    expect(lastAnswer(w)).toBe('Hi! Need help?');
    expect(w.host.shadowRoot!.activeElement).toBe($(w, '.cb-input'));
  });

  it('with history: welcome back and a recent card; "Start a new chat" clears the conversation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse('**Two** days.')));
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    click(w, '.cb-start');
    await w.send('Delivery time?');
    expect(lastAnswer(w)).toBe('Two days.');

    click(w, '.cb-back');
    expect(w.currentView).toBe('home');
    expect($(w, '.cb-home-title')?.textContent).toBe('Welcome back! How can we help?');
    expect($(w, '.cb-recent-name')?.textContent).toBe('Support Assistant');
    expect($(w, '.cb-recent-preview')?.textContent).toBe('Two days.');
    expect($(w, '.cb-recent-time')).not.toBeNull();
    expect($(w, '.cb-start-title')?.textContent).toBe('Start a new chat');
    // Figma: recent conversation, then the start button.
    expect([...$(w, '.cb-home-body')!.children].map((c) => c.className)).toEqual([
      'cb-card cb-recent',
      'cb-start',
    ]);

    click(w, '.cb-recent');
    expect(w.currentView).toBe('chat');
    expect($$(w, '.cb-msg-user')).toHaveLength(1);

    click(w, '.cb-back');
    click(w, '.cb-start');
    expect(w.currentView).toBe('chat');
    expect($$(w, '.cb-msg-user')).toHaveLength(0);
    expect(localStorage.getItem('chatbot-widget:v1:https://x/api')).toBeNull();
  });

  it('hides the recent time when timestamps are off', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse('Hi.')));
    const w = new ChatWidget('https://x/api', config({ showTimestamps: false })).mount();
    w.open();
    await w.send('Hello');
    click(w, '.cb-back');
    expect($(w, '.cb-recent')).not.toBeNull();
    expect($(w, '.cb-recent-time')).toBeNull();
  });

  it('popular questions: under the start button, and a question is asked in the chat', async () => {
    const mock = vi.fn().mockResolvedValue(sseResponse('Two days.'));
    vi.stubGlobal('fetch', mock);
    const w = new ChatWidget(
      'https://x/api',
      config({
        home: {
          ...config().home!,
          questions: {
            title: 'Popular questions',
            items: ['Where is my order?', 'Delivery cost?'],
          },
        },
      }),
    ).mount();
    w.open();
    expect([...$(w, '.cb-home-body')!.children].map((c) => c.className)).toEqual([
      'cb-start',
      'cb-card cb-questions',
    ]);
    expect($(w, '.cb-questions .cb-card-label')?.textContent).toBe('Popular questions');
    expect($$(w, '.cb-question').map((b) => b.textContent)).toEqual([
      'Where is my order?',
      'Delivery cost?',
    ]);
    expect($(w, '.cb-home input, .cb-home textarea')).toBeNull();
    expect($(w, '.cb-start')).not.toBeNull();

    $$(w, '.cb-question')[0]!.click();
    expect(w.currentView).toBe('chat');
    await vi.waitFor(() => expect(lastAnswer(w)).toBe('Two days.'));
    expect(sentBody(mock, 0).message).toBe('Where is my order?');
    expect($$(w, '.cb-msg-user').map((m) => m.textContent)).toEqual(['Where is my order?']);
  });

  it('no questions (or an older server): no questions card', () => {
    const w = new ChatWidget(
      'https://x/api',
      config({ home: { ...config().home!, questions: null } }),
    ).mount();
    w.open();
    expect($(w, '.cb-questions')).toBeNull();
    expect($(w, '.cb-start')).not.toBeNull();
  });

  it('reopens on the view the visitor left, within the browser session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse('Hi.')));
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    await w.send('Hello');
    w.close();
    w.open();
    expect(w.currentView).toBe('chat');
    click(w, '.cb-back');
    w.close();
    w.open();
    expect(w.currentView).toBe('home');
  });

  it('home off (older servers): opens straight into the chat, without a back button', () => {
    const w = new ChatWidget('https://x/api', config({ home: null })).mount();
    w.open();
    expect(w.currentView).toBe('chat');
    expect($(w, '.cb-home')).toBeNull();
    expect($(w, '.cb-back')).toBeNull();
  });

  it('brand logo at the top, falling back to the assistant mark when it fails', () => {
    const w = new ChatWidget(
      'https://x/api',
      config({ brand: { name: 'Acme Store', logoUrl: 'https://x/logo.svg' } }),
    ).mount();
    w.open();
    const logo = $<HTMLImageElement>(w, 'img.cb-brand-logo')!;
    expect(logo.alt).toBe('Acme Store');
    expect($(w, '.cb-home-mark')).toBeNull();
    logo.dispatchEvent(new Event('error'));
    expect($(w, 'img.cb-brand-logo')).toBeNull();
    expect($(w, '.cb-home-mark')).not.toBeNull();
  });

  it('chat header: name, status line, back button and no reset button by default', () => {
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    expect($(w, '.cb-title')?.textContent).toBe('Support Assistant');
    expect($(w, '.cb-status-text')?.textContent).toBe('Online · replies instantly');
    expect($(w, '.cb-status-dot, .cb-online')).toBeNull();
    expect($(w, '.cb-back')).not.toBeNull();
    expect($(w, '[aria-label="Start a new conversation"]')).toBeNull();
  });

  it('shows "Name · time" above assistant messages', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse('Hi.')));
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    await w.send('Hello');
    const meta = $$(w, '.cb-meta').at(-1)!;
    expect(meta.textContent).toMatch(/^Support Assistant · .+/);
    expect(meta.querySelector('time.cb-time')).not.toBeNull();
  });

  it('accepts the older aiName/logoUrl/subtitle config', () => {
    const w = new ChatWidget(
      'https://x/api',
      config({
        assistant: undefined,
        aiName: 'Old Bot',
        logoUrl: 'https://x/bot.png',
        subtitle: 'Old status',
        home: null,
      }),
    ).mount();
    w.open();
    expect($(w, '.cb-title')?.textContent).toBe('Old Bot');
    expect($(w, '.cb-status-text')?.textContent).toBe('Old status');
    expect($<HTMLImageElement>(w, '.cb-header img.cb-avatar')?.src).toBe('https://x/bot.png');
  });

  it('offers to try again after a failed request, resending the same message', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(sseResponse('Back online.'));
    vi.stubGlobal('fetch', fetchMock);
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    await w.send('Are you there?');
    expect($(w, '.cb-msg-error')).not.toBeNull();
    click(w, '.cb-retry');
    await vi.waitFor(() => expect(lastAnswer(w)).toBe('Back online.'));
    expect($(w, '.cb-msg-error')).toBeNull();
    expect($$(w, '.cb-msg-user').map((m) => m.textContent)).toEqual(['Are you there?']);
    expect(sentBody(fetchMock, 1).message).toBe('Are you there?');
  });

  it('sets the dark gradient and readable text colours', () => {
    const w = new ChatWidget(
      'https://x/api',
      config({
        theme: { ...config().theme, darkGradient: { start: '#3a1394', end: '#0e0830' } },
      }),
    ).mount();
    const root = $(w, '.cb-root')!;
    expect(root.style.getPropertyValue('--cb-dark-start')).toBe('#3a1394');
    expect(root.style.getPropertyValue('--cb-dark-end')).toBe('#0e0830');
    expect(root.style.getPropertyValue('--cb-on-dark')).toBe('#ffffff');
    expect(root.style.getPropertyValue('--cb-ink')).not.toBe('');
  });
});
