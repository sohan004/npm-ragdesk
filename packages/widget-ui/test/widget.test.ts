import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderMarkdown } from '../src/markdown.js';
import { SseParser } from '../src/sse.js';
import { ChatWidget, type WidgetConfig } from '../src/widget.js';
import { resolveApiBase } from '../src/main.js';

const config = (over: Partial<WidgetConfig> = {}): WidgetConfig => ({
  aiName: 'Acme Bot',
  logoUrl: null,
  subtitle: 'We reply instantly',
  placeholder: 'Ask me…',
  showSources: true,
  theme: {
    mode: 'light',
    primaryColor: '#ff0000',
    position: 'bottom-left',
    borderRadius: 12,
    showBranding: true,
  },
  initialMessage: { enabled: true, text: 'Hi! Need help?', delayMs: 1000, showOnce: true },
  limits: { maxMessageLength: 100, maxHistoryMessages: 4 },
  ...over,
});

function sseResponse(events: Array<[string, unknown]>): Response {
  const body = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
  const bytes = new TextEncoder().encode(body);
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      // Split mid-event to exercise the incremental parser.
      c.enqueue(bytes.slice(0, 17));
      c.enqueue(bytes.slice(17));
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('renderMarkdown', () => {
  it('escapes HTML and blocks script injection', () => {
    const payloads = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '[click](javascript:alert(1))',
      '[x](JaVaScRiPt:alert(1))',
      '[x](data:text/html,<script>alert(1)</script>)',
      '"><svg onload=alert(1)>',
      '```\n</code></pre><script>alert(1)</script>\n```',
      '**<b onmouseover=alert(1)>bold</b>**',
    ];
    for (const p of payloads) {
      const html = renderMarkdown(p);
      const div = document.createElement('div');
      div.innerHTML = html;
      expect(
        div.querySelector('script, img, svg, iframe, [onerror], [onload], [onmouseover]'),
      ).toBeNull();
      for (const a of div.querySelectorAll('a'))
        expect(a.getAttribute('href')).toMatch(/^(https?:|mailto:)/);
    }
  });

  it('renders common Markdown', () => {
    const html = renderMarkdown(
      '# Title\n\n**bold** and *italic* with `code` and [link](https://example.com?a=1&b=2) [1]\n\n- one\n- two\n\n1. first\n\n```js\nconst x = 1 < 2;\n```',
    );
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('href="https://example.com/?a=1&amp;b=2"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toContain('<ul><li>one</li><li>two</li></ul>');
    expect(html).toContain('<ol><li>first</li></ol>');
    expect(html).toContain('<pre><code class="language-js">const x = 1 &lt; 2;</code></pre>');
    expect(html).toContain('<sup class="cb-cite">[1]</sup>');
  });

  it('renders an unterminated code fence while streaming', () => {
    expect(renderMarkdown('Here:\n```py\nprint(1)')).toContain(
      '<pre><code class="language-py">print(1)</code></pre>',
    );
  });
});

describe('SseParser', () => {
  it('parses events split across chunks and ignores comments', () => {
    const p = new SseParser();
    expect(p.push(': ping\n\nevent: tok')).toEqual([]);
    expect(p.push('en\ndata: {"text":"a"}\n\nevent: done\r\ndata: {}\r\n\r\n')).toEqual([
      { event: 'token', data: '{"text":"a"}' },
      { event: 'done', data: '{}' },
    ]);
  });
});

describe('resolveApiBase', () => {
  it('derives the API base from the script src', () => {
    const s = document.createElement('script');
    s.src = 'https://bot.example.com/support/api/widget.js';
    expect(resolveApiBase(s)).toBe('https://bot.example.com/support/api');
    s.dataset.apiBase = 'https://other.example.com/x/api/';
    expect(resolveApiBase(s)).toBe('https://other.example.com/x/api');
    s.dataset.apiBase = 'javascript:alert(1)';
    expect(resolveApiBase(s)).toBeNull();
  });
});

describe('ChatWidget', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const shadow = (w: ChatWidget) => w.host.shadowRoot!;

  it('renders inside a shadow root with theme settings', () => {
    const w = new ChatWidget('https://x/api', config()).mount();
    const root = shadow(w).querySelector('.cb-root') as HTMLElement;
    expect(root.dataset.position).toBe('bottom-left');
    expect(root.dataset.theme).toBe('light');
    expect(root.style.getPropertyValue('--cb-primary')).toBe('#ff0000');
    expect(root.style.getPropertyValue('--cb-radius')).toBe('12px');
    expect(shadow(w).querySelector('.cb-branding')?.textContent).toContain('Powered by');
    expect(document.body.querySelector('.cb-root')).toBeNull(); // isolated from the light DOM
  });

  it('sets the fill: gradient end and readable text, or a flat colour when solid', () => {
    const vars = (theme: Partial<WidgetConfig['theme']>) => {
      const w = new ChatWidget(
        'https://x/api',
        config({ theme: { ...config().theme, ...theme } }),
      ).mount();
      const root = shadow(w).querySelector('.cb-root') as HTMLElement;
      const get = (k: string) => root.style.getPropertyValue(k);
      const out = { end: get('--cb-accent'), text: get('--cb-on-primary') };
      w.host.remove();
      return out;
    };
    expect(vars({ primaryColor: '#22c55e' }).text).toBe('#111827');
    expect(vars({ primaryColor: '#6200ee', gradientEnd: '#ec4899' })).toEqual({
      end: '#ec4899',
      text: '#ffffff',
    });
    expect(vars({ primaryColor: '#6200ee', fill: 'solid', gradientEnd: '#ec4899' }).end).toBe(
      '#6200ee',
    );
    expect(vars({ primaryColor: '#6200ee', textColor: '#fde68a' }).text).toBe('#fde68a');
  });

  it('shows the greeting once after the delay while closed, and opens on click', () => {
    const w = new ChatWidget('https://x/api', config()).mount();
    expect(w.greetingVisible).toBe(false);
    vi.advanceTimersByTime(999);
    expect(w.greetingVisible).toBe(false);
    vi.advanceTimersByTime(1);
    expect(w.greetingVisible).toBe(true);
    (shadow(w).querySelector('.cb-greeting button') as HTMLButtonElement).click();
    expect(w.opened).toBe(true);
    expect(w.greetingVisible).toBe(false);

    // showOnce: a second widget in the same session does not greet again.
    document.body.innerHTML = '';
    sessionStorage.removeItem('chatbot-widget:v1:https://x/api:open');
    const w2 = new ChatWidget('https://x/api', config()).mount();
    vi.advanceTimersByTime(5000);
    expect(w2.greetingVisible).toBe(false);
  });

  it('does not show the greeting if the chat is opened first, and launcher dismisses it', () => {
    const w = new ChatWidget(
      'https://x/api',
      config({ initialMessage: { enabled: true, text: 'Hi', delayMs: 1000, showOnce: false } }),
    ).mount();
    w.open();
    vi.advanceTimersByTime(2000);
    expect(w.greetingVisible).toBe(false);
    w.close();

    document.body.innerHTML = '';
    sessionStorage.clear();
    const w2 = new ChatWidget(
      'https://x/api',
      config({ initialMessage: { enabled: true, text: 'Hi', delayMs: 10, showOnce: false } }),
    ).mount();
    vi.advanceTimersByTime(20);
    expect(w2.greetingVisible).toBe(true);
    (shadow(w2).querySelector('.cb-launcher') as HTMLButtonElement).click();
    expect(w2.opened).toBe(true);
    expect(w2.greetingVisible).toBe(false);
  });

  it('respects initialMessage.enabled = false', () => {
    const w = new ChatWidget(
      'https://x/api',
      config({ initialMessage: { enabled: false, text: 'Hi', delayMs: 0, showOnce: false } }),
    ).mount();
    vi.advanceTimersByTime(100);
    expect(w.greetingVisible).toBe(false);
  });

  it('falls back to a sparkle avatar when the logo fails', () => {
    const w = new ChatWidget('https://x/api', config({ logoUrl: 'https://x/missing.png' })).mount();
    const img = shadow(w).querySelector('img.cb-avatar') as HTMLImageElement;
    img.dispatchEvent(new Event('error'));
    expect(shadow(w).querySelector('span.cb-avatar svg')).not.toBeNull();
  });

  it('streams a reply, sends history, renders sources and persists the session', async () => {
    vi.useRealTimers();
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        ['sources', { sources: [{ index: 1, type: 'managed', title: 'faq.pdf' }] }],
        ['token', { text: 'Refunds take ' }],
        ['token', { text: '**30 days** [1]' }],
        ['done', {}],
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    await w.send('How long do refunds take?');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://x/api/chat',
      expect.objectContaining({ method: 'POST', credentials: 'omit' }),
    );
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string) as {
      message: string;
      history: unknown[];
    };
    expect(body).toEqual({ message: 'How long do refunds take?', history: [] });

    const assistant = [...shadow(w).querySelectorAll('.cb-msg-assistant')].at(-1)!;
    expect(assistant.querySelector('strong')?.textContent).toBe('30 days');
    expect(assistant.querySelector('.cb-sources li')?.textContent).toBe('faq.pdf');

    const stored = JSON.parse(localStorage.getItem('chatbot-widget:v1:https://x/api')!) as {
      messages: Array<{ role: string }>;
    };
    expect(stored.messages.map((m) => m.role)).toEqual(['user', 'assistant']);

    // A new page load restores the conversation and sends it as history.
    document.body.innerHTML = '';
    fetchMock.mockResolvedValue(
      sseResponse([
        ['token', { text: 'ok' }],
        ['done', {}],
      ]),
    );
    const w2 = new ChatWidget('https://x/api', config()).mount();
    expect(shadow(w2).querySelectorAll('.cb-msg-user')).toHaveLength(1);
    await w2.send('And exchanges?');
    const body2 = JSON.parse(fetchMock.mock.calls[1]![1].body as string) as {
      history: Array<{ role: string; content: string }>;
    };
    expect(body2.history).toEqual([
      { role: 'user', content: 'How long do refunds take?' },
      { role: 'assistant', content: 'Refunds take **30 days** [1]' },
    ]);
  });

  it('renders user text as text, never HTML', async () => {
    vi.useRealTimers();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse([['done', {}]])));
    const w = new ChatWidget('https://x/api', config()).mount();
    await w.send('<img src=x onerror=alert(1)>');
    expect(shadow(w).querySelector('.cb-msg-user img')).toBeNull();
    expect(shadow(w).querySelector('.cb-msg-user')?.textContent).toBe(
      '<img src=x onerror=alert(1)>',
    );
  });

  it('shows a friendly error on rate limiting', async () => {
    vi.useRealTimers();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 429 })));
    const w = new ChatWidget('https://x/api', config()).mount();
    await w.send('hi');
    expect(shadow(w).querySelector('.cb-msg-error')?.textContent).toMatch(/too quickly/);
  });

  it('ignores corrupt stored sessions and supports reset', () => {
    localStorage.setItem('chatbot-widget:v1:https://x/api', '{not json');
    const w = new ChatWidget('https://x/api', config()).mount();
    expect(shadow(w).querySelectorAll('.cb-msg-user')).toHaveLength(0);
    expect(localStorage.getItem('chatbot-widget:v1:https://x/api')).toBeNull();
    w.reset();
  });
});

describe('widget display options', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
  });

  it('hides the reset button unless enabled', () => {
    const hidden = new ChatWidget('https://x/api', config()).mount();
    expect(
      hidden.host.shadowRoot!.querySelector('[aria-label="Start a new conversation"]'),
    ).toBeNull();
    document.body.innerHTML = '';
    const shown = new ChatWidget('https://x/api', config({ showResetButton: true })).mount();
    expect(
      shown.host.shadowRoot!.querySelector('[aria-label="Start a new conversation"]'),
    ).not.toBeNull();
  });

  it('removes [n] markers when sources are hidden', () => {
    expect(renderMarkdown('See example.com [1] and [2].', { citations: false })).toBe(
      '<p>See example.com and.</p>',
    );
    expect(renderMarkdown('See it [1].')).toContain('<sup class="cb-cite">[1]</sup>');
    expect(renderMarkdown('[docs](https://example.com)', { citations: false })).toContain(
      '<a href="https://example.com/"',
    );
  });

  it('keeps ordered list numbering when items are separated by other lines', () => {
    const html = renderMarkdown('1. First\n\nlink one\n\n2. Second\n\nlink two\n\n3. Third');
    expect(html).toContain('<ol><li>First</li></ol>');
    expect(html).toContain('<ol start="2"><li>Second</li></ol>');
    expect(html).toContain('<ol start="3"><li>Third</li></ol>');
  });
});

describe('list item notes', () => {
  it('keeps indented lines inside the list item they belong to', () => {
    const html = renderMarkdown(
      '1. **Refunds**\n   Return within 30 days.\n2. **Shipping**\n   3 to 5 days.',
    );
    expect(html).toBe(
      '<ol><li><strong>Refunds</strong><span class="cb-li-note">Return within 30 days.</span></li>' +
        '<li><strong>Shipping</strong><span class="cb-li-note">3 to 5 days.</span></li></ol>',
    );
  });

  it('escapes HTML in notes', () => {
    expect(renderMarkdown('- item\n  <img src=x onerror=alert(1)>')).not.toContain('<img');
  });
});

describe('assistant avatar', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
  });

  it('shows a small avatar next to assistant messages', () => {
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    const row = w.host.shadowRoot!.querySelector('.cb-row')!;
    expect(row.querySelector('.cb-avatar-sm')).not.toBeNull();
    expect(row.querySelector('.cb-msg-assistant')?.textContent).toBe('Hi! Need help?');
  });
});

describe('scrolling', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
  });
  afterEach(() => vi.unstubAllGlobals());

  /** happy-dom has no layout, so give the message list fixed scroll metrics. */
  function fakeLayout(list: HTMLElement, scrollHeight: number, clientHeight = 400) {
    Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => scrollHeight });
    Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => clientHeight });
  }

  it('does not pull the visitor down while they read earlier messages', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          ['token', { text: 'more text' }],
          ['done', {}],
        ]),
      ),
    );
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    const list = w.host.shadowRoot!.querySelector('.cb-messages') as HTMLElement;
    fakeLayout(list, 2000);
    const sending = w.send('hi'); // sending jumps to the bottom
    expect(list.scrollTop).toBe(2000);
    list.scrollTop = 100; // visitor scrolls up to read
    list.dispatchEvent(new Event('scroll'));
    await sending;
    expect(list.scrollTop).toBe(100);
  });

  it('keeps following new text while the visitor is at the bottom', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          ['token', { text: 'answer' }],
          ['done', {}],
        ]),
      ),
    );
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    const list = w.host.shadowRoot!.querySelector('.cb-messages') as HTMLElement;
    fakeLayout(list, 1000);
    const sending = w.send('hi');
    fakeLayout(list, 1500); // answer grows
    await sending;
    expect(list.scrollTop).toBe(1500);
  });
});

describe('answer animation', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows a blinking cursor while streaming and removes it when finished', async () => {
    let push: (chunk: string) => void = () => {};
    let close: () => void = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder();
        push = (s) => c.enqueue(enc.encode(s));
        close = () => c.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream, { status: 200 })));
    const w = new ChatWidget('https://x/api', config()).mount();
    const root = w.host.shadowRoot!;
    const sending = w.send('hi');
    push(
      `event: token\ndata: ${JSON.stringify({ text: 'Refunds are available within thirty days of purchase. '.repeat(5) })}\n\n`,
    );
    await vi.waitFor(() => expect(root.querySelector('.cb-caret')).not.toBeNull());
    expect(root.querySelector('.cb-row.cb-enter')).not.toBeNull();
    expect(root.querySelector('.cb-group-user.cb-enter .cb-msg-user')).not.toBeNull();
    push('event: done\ndata: {}\n\n');
    close();
    await sending;
    expect(root.querySelector('.cb-caret')).toBeNull();
    expect([...root.querySelectorAll('.cb-msg-assistant')].at(-1)!.textContent).toContain(
      'thirty days',
    );
  });

  it("shows the whole answer at once with a fade in 'complete' mode", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          ['token', { text: 'Full **answer** here.' }],
          ['done', {}],
        ]),
      ),
    );
    const w = new ChatWidget('https://x/api', config({ responseMode: 'complete' })).mount();
    await w.send('hi');
    const last = [...w.host.shadowRoot!.querySelectorAll('.cb-msg-assistant')].at(-1)!;
    expect(last.classList.contains('cb-reveal')).toBe(true);
    expect(last.querySelector('strong')?.textContent).toBe('answer');
    expect(last.querySelector('.cb-caret')).toBeNull();
  });
});

describe('timestamps', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the time under sent and received messages and a Today divider', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          ['token', { text: 'Hello!' }],
          ['done', {}],
        ]),
      ),
    );
    const w = new ChatWidget('https://x/api', config({ showTimestamps: true })).mount();
    w.open();
    await w.send('hi');
    const root = w.host.shadowRoot!;
    const times = [...root.querySelectorAll('time.cb-time')];
    expect(times).toHaveLength(3); // welcome message + user + assistant
    expect(root.querySelector('.cb-group-user time.cb-time')).not.toBeNull();
    expect(root.querySelector('.cb-col time.cb-time')).not.toBeNull();
    for (const t of times) {
      expect(Number.isNaN(Date.parse(t.getAttribute('datetime')!))).toBe(false);
      expect(t.textContent).toMatch(/\d{1,2}[:.]\d{2}/);
    }
    expect(root.querySelector('.cb-divider')?.textContent).toBe('Today');
  });

  it('keeps times after a reload and adds a divider when the day changes', async () => {
    const yesterday = Date.now() - 24 * 60 * 60 * 1000;
    localStorage.setItem(
      'chatbot-widget:v1:https://x/api',
      JSON.stringify({
        savedAt: Date.now(),
        messages: [
          { role: 'user', content: 'old question', at: yesterday },
          { role: 'assistant', content: 'old answer', at: yesterday },
        ],
      }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          ['token', { text: 'new answer' }],
          ['done', {}],
        ]),
      ),
    );
    const w = new ChatWidget('https://x/api', config({ showTimestamps: true })).mount();
    const root = w.host.shadowRoot!;
    // Welcome message (falls back to the first message's time) + the two old messages.
    expect(root.querySelectorAll('time.cb-time')).toHaveLength(3);
    expect(root.querySelector('time.cb-time')!.getAttribute('datetime')).toBe(
      new Date(yesterday).toISOString(),
    );
    expect([...root.querySelectorAll('.cb-divider')].map((d) => d.textContent)).toEqual([
      'Yesterday',
    ]);
    await w.send('new question');
    expect([...root.querySelectorAll('.cb-divider')].map((d) => d.textContent)).toEqual([
      'Yesterday',
      'Today',
    ]);
    const saved = JSON.parse(localStorage.getItem('chatbot-widget:v1:https://x/api')!) as {
      messages: Array<{ at?: number }>;
    };
    expect(saved.messages.every((m) => typeof m.at === 'number')).toBe(true);
  });

  it('gives the welcome message the time the chat was first opened, kept after a reload', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-23T09:00:00Z'));
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          sseResponse([
            ['token', { text: 'Hello!' }],
            ['done', {}],
          ]),
        ),
      );
      const first = new ChatWidget('https://x/api', config({ showTimestamps: true })).mount();
      const welcomeTime = () =>
        first.host.shadowRoot!.querySelector('.cb-col time.cb-time')?.getAttribute('datetime');
      // Not opened yet: the welcome message has no time.
      expect(welcomeTime()).toBeUndefined();
      vi.setSystemTime(new Date('2026-11-23T09:10:00Z'));
      first.open();
      expect(welcomeTime()).toBe('2026-11-23T09:10:00.000Z');
      vi.setSystemTime(new Date('2026-11-23T09:15:00Z'));
      await first.send('hi');
      first.host.remove();

      // After a reload it keeps the time it was first shown, not the first message's time.
      const second = new ChatWidget('https://x/api', config({ showTimestamps: true })).mount();
      expect(
        second.host.shadowRoot!.querySelector('.cb-col time.cb-time')?.getAttribute('datetime'),
      ).toBe('2026-11-23T09:10:00.000Z');

      // Starting a new conversation gives it a new time.
      vi.setSystemTime(new Date('2026-11-23T10:00:00Z'));
      second.open();
      second.reset();
      expect(
        second.host.shadowRoot!.querySelector('.cb-col time.cb-time')?.getAttribute('datetime'),
      ).toBe('2026-11-23T10:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles older saved conversations without times', () => {
    localStorage.setItem(
      'chatbot-widget:v1:https://x/api',
      JSON.stringify({
        savedAt: Date.now(),
        messages: [{ role: 'user', content: 'no time here' }],
      }),
    );
    const w = new ChatWidget('https://x/api', config({ showTimestamps: true })).mount();
    const root = w.host.shadowRoot!;
    expect(root.querySelector('.cb-msg-user')?.textContent).toBe('no time here');
    expect(root.querySelectorAll('time.cb-time')).toHaveLength(0);
  });

  it('shows no times or dividers when disabled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          ['token', { text: 'ok' }],
          ['done', {}],
        ]),
      ),
    );
    const w = new ChatWidget('https://x/api', config({ showTimestamps: false })).mount();
    await w.send('hi');
    expect(w.host.shadowRoot!.querySelectorAll('time.cb-time, .cb-divider')).toHaveLength(0);
  });
});

describe('scroll after the answer finishes', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
  });
  afterEach(() => vi.unstubAllGlobals());

  it('stays scrolled to the very bottom after the timestamp is added', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          ['token', { text: 'An answer.' }],
          ['done', {}],
        ]),
      ),
    );
    const w = new ChatWidget('https://x/api', config({ showTimestamps: true })).mount();
    w.open();
    const list = w.host.shadowRoot!.querySelector('.cb-messages') as HTMLElement;
    // No layout in happy-dom: make the content height grow with every element added.
    Object.defineProperty(list, 'scrollHeight', {
      configurable: true,
      get: () => list.querySelectorAll('*').length * 20,
    });
    Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => 100 });
    await w.send('hi');
    expect(w.host.shadowRoot!.querySelector('.cb-col time.cb-time')).not.toBeNull();
    expect(list.scrollTop).toBe(list.scrollHeight);
  });

  it('also scrolls to an error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 500 })));
    const w = new ChatWidget('https://x/api', config()).mount();
    w.open();
    const list = w.host.shadowRoot!.querySelector('.cb-messages') as HTMLElement;
    Object.defineProperty(list, 'scrollHeight', {
      configurable: true,
      get: () => list.querySelectorAll('*').length * 20,
    });
    Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => 100 });
    await w.send('hi');
    expect(w.host.shadowRoot!.querySelector('.cb-msg-error')).not.toBeNull();
    expect(list.scrollTop).toBe(list.scrollHeight);
  });
});

describe("'complete' mode never shows a typing cursor", () => {
  afterEach(() => vi.unstubAllGlobals());
  it('watches every intermediate DOM state', async () => {
    localStorage.clear();
    document.body.innerHTML = '';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          ['token', { text: 'Whole answer in one piece.' }],
          ['done', {}],
        ]),
      ),
    );
    const w = new ChatWidget('https://x/api', config({ responseMode: 'complete' })).mount();
    let caretSeen = false;
    const observer = new MutationObserver(() => {
      if (w.host.shadowRoot!.querySelector('.cb-caret')) caretSeen = true;
    });
    observer.observe(w.host.shadowRoot!, { subtree: true, childList: true });
    await w.send('hi');
    await new Promise((r) => setTimeout(r, 0));
    observer.disconnect();
    expect(caretSeen).toBe(false);
  });
});

describe('citation marker lists', () => {
  it('removes [1, 2, 3] and [1][2] when sources are hidden', () => {
    expect(
      renderMarkdown('I do not have that information [1, 2, 3, 4, 5, 6].', { citations: false }),
    ).toBe('<p>I do not have that information.</p>');
    expect(renderMarkdown('Yes [1][2].', { citations: false })).toBe('<p>Yes.</p>');
  });

  it('shows them compactly when sources are shown', () => {
    expect(renderMarkdown('Yes [1, 2].')).toBe('<p>Yes <sup class="cb-cite">[1,2]</sup>.</p>');
  });

  it('leaves ordinary bracketed text and links alone', () => {
    expect(
      renderMarkdown('Array [a, b] and [docs](https://example.com)', { citations: false }),
    ).toContain('[a, b]');
    expect(renderMarkdown('[docs](https://example.com)', { citations: false })).toContain(
      '<a href="https://example.com/"',
    );
  });
});

describe('custom launcher', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
  });
  const launcherOf = (w: ChatWidget) =>
    w.host.shadowRoot!.querySelector('.cb-launcher') as HTMLButtonElement | null;
  const launcher = (over: Partial<NonNullable<WidgetConfig['launcher']>>) => ({
    launcher: { iconUrl: null, text: null, size: 56, hidden: false, ...over },
  });

  it('uses the default icon when nothing is configured (and with older servers)', () => {
    const w = new ChatWidget('https://x/api', config()).mount();
    expect(launcherOf(w)!.querySelector('.cb-launcher-icon svg')).not.toBeNull();
    expect(launcherOf(w)!.classList.contains('cb-launcher-pill')).toBe(false);
  });

  it('shows a custom icon and falls back to the default if it fails', () => {
    const w = new ChatWidget(
      'https://x/api',
      config(launcher({ iconUrl: 'https://x/icon.png' })),
    ).mount();
    const img = launcherOf(w)!.querySelector('img.cb-launcher-img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('https://x/icon.png');
    img.dispatchEvent(new Event('error'));
    expect(launcherOf(w)!.querySelector('.cb-launcher-icon svg')).not.toBeNull();
  });

  it('hides the launcher while the chat is open and brings it back on close', () => {
    const w = new ChatWidget(
      'https://x/api',
      config(launcher({ iconUrl: 'https://x/icon.png' })),
    ).mount();
    const root = w.host.shadowRoot!.querySelector('.cb-root') as HTMLElement;
    const css = w.host.shadowRoot!.querySelector('style')!.textContent!;
    // The hiding itself is CSS, keyed on data-open.
    expect(css).toMatch(/\.cb-root\[data-open\] \.cb-launcher \{[^}]*visibility: hidden/);
    w.open();
    expect(root.hasAttribute('data-open')).toBe(true);
    expect(launcherOf(w)!.getAttribute('aria-expanded')).toBe('true');
    // Same look while it animates away: no swap to a close icon.
    expect(launcherOf(w)!.querySelector('img.cb-launcher-img')).not.toBeNull();
    expect(launcherOf(w)!.getAttribute('aria-label')).toBe('Open chat with Acme Bot');
    w.close();
    expect(root.hasAttribute('data-open')).toBe(false);
    expect(launcherOf(w)!.getAttribute('aria-expanded')).toBe('false');
  });

  it('shows a text label as a pill (rendered as text, not HTML)', () => {
    const w = new ChatWidget(
      'https://x/api',
      config(launcher({ text: 'Chat <b>with</b> us' })),
    ).mount();
    const b = launcherOf(w)!;
    expect(b.classList.contains('cb-launcher-pill')).toBe(true);
    expect(b.querySelector('.cb-launcher-text')!.textContent).toBe('Chat <b>with</b> us');
    expect(b.querySelector('b')).toBeNull();
  });

  it('applies the size', () => {
    const w = new ChatWidget('https://x/api', config(launcher({ size: 72 }))).mount();
    const root = w.host.shadowRoot!.querySelector('.cb-root') as HTMLElement;
    expect(root.style.getPropertyValue('--cb-launcher-size')).toBe('72px');
  });

  it('hidden: no built-in button; the page opens the chat with data attributes and focus returns', () => {
    document.body.innerHTML =
      '<button id="mine" data-chatbot-toggle>Help</button><a id="open" href="#" data-chatbot-open><span>Open</span></a><button id="shut" data-chatbot-close>x</button>';
    const w = new ChatWidget('https://x/api', config(launcher({ hidden: true }))).mount();
    expect(launcherOf(w)).toBeNull();
    expect((w.host.shadowRoot!.querySelector('.cb-root') as HTMLElement).dataset.launcher).toBe(
      'hidden',
    );
    document.querySelector<HTMLElement>('#open span')!.click(); // click inside the trigger
    expect(w.opened).toBe(true);
    document.getElementById('shut')!.click();
    expect(w.opened).toBe(false);
    const mine = document.getElementById('mine')!;
    mine.click();
    expect(w.opened).toBe(true);
    w.host
      .shadowRoot!.querySelector('textarea')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }),
      );
    expect(w.opened).toBe(false);
    expect(document.activeElement).toBe(mine);
  });
});

describe('panel resize', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
  });

  const rightConfig = () => config({ theme: { ...config().theme, position: 'bottom-right' } });
  const parts = (w: ChatWidget) => {
    const s = w.host.shadowRoot!;
    return {
      root: s.querySelector('.cb-root') as HTMLElement,
      handle: s.querySelector('.cb-resize') as HTMLElement,
    };
  };
  const drag = (handle: HTMLElement, from: number, to: number) => {
    handle.dispatchEvent(
      new PointerEvent('pointerdown', { clientX: from, button: 0, pointerId: 1, bubbles: true }),
    );
    handle.dispatchEvent(
      new PointerEvent('pointermove', { clientX: to, pointerId: 1, bubbles: true }),
    );
    handle.dispatchEvent(
      new PointerEvent('pointerup', { clientX: to, pointerId: 1, bubbles: true }),
    );
  };
  const key = (handle: HTMLElement, k: string) =>
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));

  it('widens the panel when the left edge is dragged left, and remembers the width', () => {
    const w = new ChatWidget('https://x/api', rightConfig()).mount();
    const { root, handle } = parts(w);
    expect(handle.getAttribute('role')).toBe('separator');
    expect(handle.getAttribute('aria-valuenow')).toBe('380');
    drag(handle, 600, 500);
    expect(root.style.getPropertyValue('--cb-panel-width')).toBe('480px');
    expect(handle.getAttribute('aria-valuenow')).toBe('480');

    document.body.innerHTML = '';
    const again = new ChatWidget('https://x/api', rightConfig()).mount();
    expect(parts(again).root.style.getPropertyValue('--cb-panel-width')).toBe('480px');
  });

  it('mirrors the direction for a bottom-left widget', () => {
    const w = new ChatWidget('https://x/api', config()).mount(); // bottom-left
    const { root, handle } = parts(w);
    drag(handle, 400, 460);
    expect(root.style.getPropertyValue('--cb-panel-width')).toBe('440px');
  });

  it('keeps the width within the limits', () => {
    const w = new ChatWidget('https://x/api', rightConfig()).mount();
    const { root, handle } = parts(w);
    drag(handle, 600, 900);
    expect(root.style.getPropertyValue('--cb-panel-width')).toBe('320px');
    drag(handle, 900, -2000);
    expect(root.style.getPropertyValue('--cb-panel-width')).toBe(
      `${Math.min(720, window.innerWidth - 40)}px`,
    );
  });

  it('resizes with the keyboard and resets on double-click', () => {
    const w = new ChatWidget('https://x/api', rightConfig()).mount();
    const { root, handle } = parts(w);
    key(handle, 'ArrowLeft');
    expect(root.style.getPropertyValue('--cb-panel-width')).toBe('400px');
    key(handle, 'Home');
    expect(root.style.getPropertyValue('--cb-panel-width')).toBe('320px');
    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(root.style.getPropertyValue('--cb-panel-width')).toBe('');
    expect(handle.getAttribute('aria-valuenow')).toBe('380');
    expect(localStorage.getItem('chatbot-widget:v1:https://x/api:width')).toBeNull();
  });

  it('ignores a corrupt saved width', () => {
    localStorage.setItem('chatbot-widget:v1:https://x/api:width', 'abc');
    const w = new ChatWidget('https://x/api', rightConfig()).mount();
    expect(parts(w).root.style.getPropertyValue('--cb-panel-width')).toBe('');
  });
});

describe('moving the launcher', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
  });

  const rightConfig = () => config({ theme: { ...config().theme, position: 'bottom-right' } });
  const parts = (w: ChatWidget) => {
    const s = w.host.shadowRoot!;
    return {
      root: s.querySelector('.cb-root') as HTMLElement,
      launcher: s.querySelector('.cb-launcher') as HTMLButtonElement,
    };
  };
  const pointer = (target: HTMLElement, type: string, x: number, y: number) =>
    target.dispatchEvent(
      new PointerEvent(type, { clientX: x, clientY: y, button: 0, pointerId: 7, bubbles: true }),
    );
  /** Drags from (0, 0); the test DOM has no layout, so the launcher box sits at the origin. */
  const drag = (target: HTMLElement, x: number, y: number) => {
    pointer(target, 'pointerdown', 0, 0);
    pointer(target, 'pointermove', x / 2, y / 2);
    pointer(target, 'pointermove', x, y);
    pointer(target, 'pointerup', x, y);
    target.click(); // the click a browser fires after the pointerup
  };

  it('snaps to the nearest corner on release, without opening the chat, and remembers it', () => {
    const w = new ChatWidget('https://x/api', rightConfig()).mount();
    const { root, launcher } = parts(w);
    drag(launcher, 100, 100);
    expect(root.dataset.position).toBe('top-left');
    expect(w.opened).toBe(false);
    expect(root.style.transform).toBe('');
    expect(root.hasAttribute('data-dragging')).toBe(false);

    drag(launcher, window.innerWidth - 50, window.innerHeight - 50);
    expect(root.dataset.position).toBe('bottom-right');
    drag(launcher, window.innerWidth - 50, 40);
    expect(root.dataset.position).toBe('top-right');

    document.body.innerHTML = '';
    const again = new ChatWidget('https://x/api', rightConfig()).mount();
    expect(parts(again).root.dataset.position).toBe('top-right');
  });

  it('still opens on a plain click or a tiny wobble', () => {
    const w = new ChatWidget('https://x/api', rightConfig()).mount();
    const { root, launcher } = parts(w);
    pointer(launcher, 'pointerdown', 0, 0);
    pointer(launcher, 'pointermove', 3, 2);
    pointer(launcher, 'pointerup', 3, 2);
    launcher.click();
    expect(w.opened).toBe(true);
    expect(root.dataset.position).toBe('bottom-right');
  });

  it('moves between corners with Alt + arrow keys', () => {
    const w = new ChatWidget('https://x/api', rightConfig()).mount();
    const { root, launcher } = parts(w);
    const key = (k: string, altKey = true) =>
      launcher.dispatchEvent(new KeyboardEvent('keydown', { key: k, altKey, bubbles: true }));
    key('ArrowUp');
    expect(root.dataset.position).toBe('top-right');
    key('ArrowLeft');
    expect(root.dataset.position).toBe('top-left');
    key('ArrowDown', false); // without Alt: nothing
    expect(root.dataset.position).toBe('top-left');
  });

  it('ignores a saved corner when there is no launcher, or an invalid one', () => {
    localStorage.setItem('chatbot-widget:v1:https://x/api:corner', 'top-left');
    const hidden = new ChatWidget(
      'https://x/api',
      config({ launcher: { iconUrl: null, text: null, size: 56, hidden: true } }),
    ).mount();
    expect(parts(hidden).root.dataset.position).toBe('bottom-left');

    document.body.innerHTML = '';
    localStorage.setItem('chatbot-widget:v1:https://x/api:corner', 'middle');
    const w = new ChatWidget('https://x/api', rightConfig()).mount();
    expect(parts(w).root.dataset.position).toBe('bottom-right');
  });
});
