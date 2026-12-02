import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH_COOLDOWN_MS, AUTH_WAIT_MS, AuthSession } from '../src/auth.js';
import { ChatWidget, type WidgetConfig } from '../src/widget.js';

const JWT_LIKE = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1LTEifQ.c2lnbmF0dXJl';

describe('AuthSession', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('keeps a usable token and refuses anything that could break a header', () => {
    const auth = new AuthSession(() => true);
    expect(auth.set(JWT_LIKE)).toBe(true);
    expect(auth.token).toBe(JWT_LIKE);
    for (const bad of [
      '',
      'two words',
      'line\nbreak',
      'tab\t',
      'café',
      'x'.repeat(8193),
      5 as never,
    ]) {
      expect(auth.set(bad)).toBe(false);
      // A refused value changes nothing.
      expect(auth.token).toBe(JWT_LIKE);
    }
    expect(auth.set('x'.repeat(8192))).toBe(true);
    expect(auth.set(null)).toBe(true);
    expect(auth.token).toBeNull();
  });

  it('nobody listening: no waiting and no token', async () => {
    const auth = new AuthSession(() => false);
    auth.set('old');
    let settled = false;
    void auth.recover('old').then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    await expect(auth.recover('old')).resolves.toBeNull();
    // No timer is left behind.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('asks once and resolves with the token the host sets, even when it answers at once', async () => {
    let asked = 0;
    const auth: AuthSession = new AuthSession(() => {
      asked++;
      auth.set('fresh');
      return true;
    });
    auth.set('old');
    await expect(auth.recover('old')).resolves.toBe('fresh');
    expect(asked).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers later: waits for setAuth, not for the timeout', async () => {
    const auth = new AuthSession(() => true);
    auth.set('old');
    const result = auth.recover('old');
    await vi.advanceTimersByTimeAsync(AUTH_WAIT_MS - 1);
    auth.set('fresh');
    await expect(result).resolves.toBe('fresh');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('no answer in time: null, and the host is not asked again for a while', async () => {
    const ask = vi.fn(() => true);
    const auth = new AuthSession(ask);
    auth.set('old');
    const first = auth.recover('old');
    await vi.advanceTimersByTimeAsync(AUTH_WAIT_MS);
    await expect(first).resolves.toBeNull();
    expect(ask).toHaveBeenCalledTimes(1);
    // During the cool-down it is not asked, and there is no waiting.
    await expect(auth.recover('old')).resolves.toBeNull();
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(AUTH_COOLDOWN_MS);
    const again = auth.recover('old');
    expect(ask).toHaveBeenCalledTimes(2);
    auth.set('fresh');
    await expect(again).resolves.toBe('fresh');
  });

  it('several rejected requests share one question', async () => {
    const ask = vi.fn(() => true);
    const auth = new AuthSession(ask);
    auth.set('old');
    const results = Promise.all([auth.recover('old'), auth.recover('old'), auth.recover('old')]);
    expect(ask).toHaveBeenCalledTimes(1);
    auth.set('fresh');
    await expect(results).resolves.toEqual(['fresh', 'fresh', 'fresh']);
  });

  it('a request rejected after the token was already replaced does not ask again', async () => {
    const ask = vi.fn(() => true);
    const auth = new AuthSession(ask);
    auth.set('new');
    await expect(auth.recover('old')).resolves.toBe('new');
    auth.set(null);
    await expect(auth.recover('new')).resolves.toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });

  it('signing out while waiting, or the visitor leaving, ends the wait with no token', async () => {
    const auth = new AuthSession(() => true);
    auth.set('old');
    const signedOut = auth.recover('old');
    auth.set(null);
    await expect(signedOut).resolves.toBeNull();

    auth.set('old2');
    const controller = new AbortController();
    const left = auth.recover('old2', controller.signal);
    controller.abort();
    await expect(left).resolves.toBeNull();
    // The question stays open for others until it is answered or times out.
    auth.set('fresh');
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
const config = (): WidgetConfig => ({
  brand: { name: 'Acme Store', logoUrl: null },
  assistant: { name: 'Support Assistant', avatarUrl: null, statusText: 'Online' },
  home: null,
  placeholder: 'Type your message…',
  showSources: false,
  showResetButton: false,
  showTimestamps: false,
  theme: {
    mode: 'light',
    primaryColor: '#6200ee',
    position: 'bottom-right',
    borderRadius: 22,
    showBranding: false,
  },
  initialMessage: { enabled: false, text: '', delayMs: 1000, showOnce: true },
  limits: { maxMessageLength: 200, maxHistoryMessages: 6 },
  tickets: { autoOffer: true, text: { start: 'What do you need help with?' } },
});

const $ = <T extends Element = HTMLElement>(w: ChatWidget, sel: string): T | null =>
  w.host.shadowRoot!.querySelector<T>(sel);

function sse(events: Array<[string, unknown]>): Response {
  const body = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const reply = (text: string) =>
  sse([
    ['token', { text }],
    ['done', {}],
  ]);
const unauthorised = () =>
  new Response(
    JSON.stringify({
      error: { code: 'invalid_token', message: 'The access token was not accepted.' },
    }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  );

interface Call {
  headers: Record<string, string>;
  credentials: RequestCredentials | undefined;
  body: { message: string; ticket?: { reason: string } };
}

describe('access token in the widget', () => {
  let calls: Call[];
  /** One response per request, in order; the last one is repeated. */
  let script: Array<() => Response | Promise<Response>>;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
    vi.useFakeTimers();
    calls = [];
    script = [() => reply('Ok.')];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        calls.push({
          headers: { ...(init.headers as Record<string, string>) },
          credentials: init.credentials,
          body: JSON.parse(String(init.body)),
        });
        const next = script[Math.min(calls.length - 1, script.length - 1)]!;
        return next();
      }),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A widget in ticket mode (the visitor started from the page's support button). */
  const ticketWidget = () => {
    const w = new ChatWidget('https://x/api', config()).mount();
    w.contactSupport();
    return w;
  };
  const say = async (w: ChatWidget, text: string, advance = 0) => {
    $<HTMLTextAreaElement>(w, 'textarea')!.value = text;
    $<HTMLFormElement>(w, 'form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.advanceTimersByTimeAsync(advance);
    await vi.runAllTimersAsync();
  };
  const bubbles = (w: ChatWidget) =>
    [...w.host.shadowRoot!.querySelectorAll('.cb-msg')].map((n) => n.textContent ?? '');
  const authOf = (c: Call) => c.headers.Authorization;

  it('goes only with ticket-mode requests, and always to this API only', async () => {
    const w = new ChatWidget('https://x/api', config()).mount();
    w.setAuth(JWT_LIKE);
    await say(w, 'hello');
    expect(calls).toHaveLength(1);
    expect(authOf(calls[0]!)).toBeUndefined();
    expect(calls[0]!.credentials).toBe('omit');

    w.contactSupport();
    await say(w, 'My invoice is wrong');
    expect(calls).toHaveLength(2);
    expect(authOf(calls[1]!)).toBe(`Bearer ${JWT_LIKE}`);
    expect(calls[1]!.credentials).toBe('same-origin');
    expect(calls[1]!.body.ticket?.reason).toBe('manual');
  });

  it('no token set: ticket requests carry none; setAuth(null) takes it away again', async () => {
    const w = ticketWidget();
    await say(w, 'first');
    expect(authOf(calls[0]!)).toBeUndefined();
    w.setAuth(JWT_LIKE);
    w.setAuth(null);
    await say(w, 'second');
    expect(authOf(calls[1]!)).toBeUndefined();
  });

  it('is kept in memory only: never in the stored conversation or storage', async () => {
    const w = ticketWidget();
    w.setAuth(JWT_LIKE);
    await say(w, 'My invoice is wrong');
    const everything = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
    expect(everything).not.toContain(JWT_LIKE);
    expect(w.host.shadowRoot!.innerHTML).not.toContain(JWT_LIKE);
    expect(document.cookie).not.toContain(JWT_LIKE);
  });

  it('an unusable token is ignored with a warning (the old one stays)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const w = ticketWidget();
    w.setAuth(JWT_LIKE);
    w.setAuth('has a space');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toContain('has a space');
    await say(w, 'hi');
    expect(authOf(calls[0]!)).toBe(`Bearer ${JWT_LIKE}`);
  });

  it('rejected token: asks the host once, then sends the same message again with the new token', async () => {
    script = [unauthorised, () => reply('Creating your ticket now.')];
    const w = ticketWidget();
    const asked = vi.fn(() => w.setAuth('new-token'));
    w.on('auth', asked);
    w.setAuth('old-token');
    await say(w, 'My invoice is wrong');
    expect(asked).toHaveBeenCalledTimes(1);
    expect(calls.map(authOf)).toEqual(['Bearer old-token', 'Bearer new-token']);
    expect(calls[1]!.body).toEqual(calls[0]!.body);
    // One question from the visitor, one answer, no error and no duplicate.
    const shown = bubbles(w);
    expect(shown.filter((t) => t === 'My invoice is wrong')).toHaveLength(1);
    expect(shown.some((t) => t.includes('Creating your ticket now.'))).toBe(true);
    expect($(w, '.cb-msg-error')).toBeNull();
    expect($(w, '.cb-typing')).toBeNull();
  });

  it('the host may answer a moment later', async () => {
    script = [unauthorised, () => reply('Done.')];
    const w = ticketWidget();
    w.on('auth', () => {
      setTimeout(() => w.setAuth('new-token'), 4000);
    });
    w.setAuth('old-token');
    await say(w, 'My invoice is wrong', 4000);
    expect(calls.map(authOf)).toEqual(['Bearer old-token', 'Bearer new-token']);
  });

  it('a new token that is rejected too is not tried again: the message goes without a token', async () => {
    script = [unauthorised, unauthorised, () => reply('You need to sign in first.')];
    const w = ticketWidget();
    const asked = vi.fn(() => w.setAuth('also-bad'));
    w.on('auth', asked);
    w.setAuth('old-token');
    await say(w, 'My invoice is wrong');
    expect(asked).toHaveBeenCalledTimes(1);
    expect(calls.map(authOf)).toEqual(['Bearer old-token', 'Bearer also-bad', undefined]);
    expect(bubbles(w).some((t) => t.includes('You need to sign in first.'))).toBe(true);
  });

  it('nobody to ask: no waiting, the message goes straight on without a token', async () => {
    script = [unauthorised, () => reply('You need to sign in first.')];
    const w = ticketWidget();
    w.setAuth('old-token');
    await say(w, 'My invoice is wrong');
    expect(calls.map(authOf)).toEqual(['Bearer old-token', undefined]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('no answer in ten seconds: goes on without a token, and does not ask again for a while', async () => {
    script = [unauthorised, () => reply('You need to sign in first.')];
    const w = ticketWidget();
    const asked = vi.fn();
    w.on('auth', asked);
    w.setAuth('old-token');
    await say(w, 'first', AUTH_WAIT_MS);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(calls.map(authOf)).toEqual(['Bearer old-token', undefined]);
    expect(bubbles(w).some((t) => t.includes('You need to sign in first.'))).toBe(true);

    // The token is still the old one; the next message tries it, is rejected, and is not held up.
    script = [unauthorised, () => reply('Still signed out.')];
    calls.length = 0;
    w.contactSupport(); // the first reply ended ticket mode
    await say(w, 'second');
    expect(asked).toHaveBeenCalledTimes(1);
    expect(calls.map(authOf)).toEqual(['Bearer old-token', undefined]);
  });

  it('token replaced while the request was in flight: sent again at once, nobody is asked', async () => {
    const w = ticketWidget();
    const asked = vi.fn();
    w.on('auth', asked);
    w.setAuth('old-token');
    script = [
      () => {
        w.setAuth('fresh-token'); // the host refreshed it just now
        return unauthorised();
      },
      () => reply('Done.'),
    ];
    await say(w, 'My invoice is wrong');
    expect(asked).not.toHaveBeenCalled();
    expect(calls.map(authOf)).toEqual(['Bearer old-token', 'Bearer fresh-token']);
  });

  it('the visitor resets the chat while it waits: nothing is sent again', async () => {
    script = [unauthorised, () => reply('Should never be asked.')];
    const w = ticketWidget();
    w.on('auth', () => undefined);
    w.setAuth('old-token');
    $<HTMLTextAreaElement>(w, 'textarea')!.value = 'My invoice is wrong';
    $<HTMLFormElement>(w, 'form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.advanceTimersByTimeAsync(1000);
    w.reset();
    await vi.advanceTimersByTimeAsync(AUTH_WAIT_MS);
    await vi.runAllTimersAsync();
    expect(calls).toHaveLength(1);
  });

  it('other errors are not retried, and a 401 without a token is not either', async () => {
    script = [() => new Response('{}', { status: 500 })];
    const w = ticketWidget();
    const asked = vi.fn();
    w.on('auth', asked);
    w.setAuth('old-token');
    await say(w, 'first');
    expect(calls).toHaveLength(1);
    expect(asked).not.toHaveBeenCalled();
    expect($(w, '.cb-msg-error')).not.toBeNull();

    const w2 = ticketWidget();
    w2.on('auth', asked);
    calls.length = 0;
    script = [unauthorised];
    await say(w2, 'second');
    expect(calls).toHaveLength(1);
    expect(asked).not.toHaveBeenCalled();
  });

  it('a listener that throws does not stop the recovery', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    script = [unauthorised, () => reply('Done.')];
    const w = ticketWidget();
    w.on('auth', () => {
      throw new Error('boom');
    });
    w.on('auth', () => w.setAuth('new-token'));
    w.setAuth('old-token');
    await say(w, 'My invoice is wrong');
    expect(calls.map(authOf)).toEqual(['Bearer old-token', 'Bearer new-token']);
  });
});
