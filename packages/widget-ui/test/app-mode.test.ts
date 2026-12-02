import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatWidget, type WidgetConfig } from '../src/widget.js';

const config = (over: Partial<WidgetConfig> = {}): WidgetConfig => ({
  brand: { name: 'Acme Store', logoUrl: null },
  assistant: { name: 'Support Assistant', avatarUrl: null, statusText: 'Online' },
  home: { title: 'Hello!', returningTitle: 'Welcome back!', subtitle: 'Ask about orders.' },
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
  tickets: { autoOffer: true, text: { start: 'I need help from a person' } },
  ...over,
});

const $ = <T extends Element = HTMLElement>(w: ChatWidget, sel: string): T | null =>
  w.host.shadowRoot!.querySelector<T>(sel);

function sse(events: Array<[string, unknown]>): Response {
  const body = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('app mode (a mobile app WebView)', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('opens by itself, with no launcher and no greeting popup', () => {
    const w = new ChatWidget('https://x/api', config(), { appMode: true }).mount();
    expect(w.opened).toBe(true);
    expect($(w, '.cb-root')!.dataset.mode).toBe('app');
    expect($(w, '.cb-launcher')).toBeNull();
    vi.advanceTimersByTime(5000);
    expect(w.greetingVisible).toBe(false);
    expect($(w, '.cb-panel')!.hidden).toBe(false);
  });

  it('does not raise the keyboard when it opens', () => {
    const w = new ChatWidget('https://x/api', config({ home: null }), { appMode: true });
    document.body.append(w.host);
    w.mount();
    expect(w.host.shadowRoot!.activeElement).toBeNull();
  });

  it('opens even if the visitor closed the chat earlier in the browser session', () => {
    sessionStorage.setItem('chatbot-widget:v1:https://x/api:open', '0');
    const w = new ChatWidget('https://x/api', config(), { appMode: true }).mount();
    expect(w.opened).toBe(true);
  });

  it('close tells the app and keeps the page showing the chat', () => {
    const w = new ChatWidget('https://x/api', config(), { appMode: true }).mount();
    const closed = vi.fn();
    w.on('close', closed);
    $<HTMLButtonElement>(w, '.cb-home .cb-icon-btn')!.click();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(w.opened).toBe(true);
    expect($(w, '.cb-panel')!.hidden).toBe(false);
    w.close();
    expect(closed).toHaveBeenCalledTimes(2);
  });

  it('a listener can be removed, and one that throws does not stop the others', () => {
    const w = new ChatWidget('https://x/api', config(), { appMode: true }).mount();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const first = vi.fn();
    const second = vi.fn(() => {
      throw new Error('boom');
    });
    const third = vi.fn();
    const off = w.on('close', first);
    w.on('close', second);
    w.on('close', third);
    off();
    w.close();
    expect(first).not.toHaveBeenCalled();
    expect(third).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });

  it('tells the app when a ticket is created, without passing any details', async () => {
    const fetchMock = vi.fn(async () =>
      sse([
        ['token', { text: 'Your ticket T-1 has been created.' }],
        ['ticket', { state: 'created', reference: 'T-1' }],
        ['done', {}],
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);
    const w = new ChatWidget('https://x/api', config({ home: null }), { appMode: true }).mount();
    const created = vi.fn();
    w.on('ticket', created);
    const input = $<HTMLTextAreaElement>(w, 'textarea')!;
    input.value = 'Please make a ticket';
    $<HTMLFormElement>(w, 'form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.runAllTimersAsync();
    expect(created).toHaveBeenCalledTimes(1);
    expect(created.mock.calls[0]).toEqual([]);
  });

  it('the normal widget is unchanged: launcher, greeting, close hides the panel, no events', () => {
    const w = new ChatWidget('https://x/api', config()).mount();
    expect($(w, '.cb-launcher')).not.toBeNull();
    expect($(w, '.cb-root')!.dataset.mode).toBeUndefined();
    expect(w.opened).toBe(false);
    vi.advanceTimersByTime(1500);
    expect(w.greetingVisible).toBe(true);
    const closed = vi.fn();
    w.on('close', closed);
    w.open();
    w.close();
    expect(w.opened).toBe(false);
    expect($(w, '.cb-panel')!.hidden).toBe(true);
    expect(closed).not.toHaveBeenCalled();
  });
});
