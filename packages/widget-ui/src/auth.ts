/**
 * The visitor's access token, kept in memory only (never in localStorage, sessionStorage or a
 * cookie), and the recovery step when the server does not accept it.
 *
 * The host page or the mobile app owns the token: it calls `ChatbotWidget.setAuth(token)` and
 * refreshes it before it expires. If a token is rejected anyway (the app was in the background, the
 * session ended), `recover()` asks the host for a new one with the `auth` event and waits a short
 * time for the answer. Only one such request is open at a time, a host that does not answer is not
 * asked again straight away, and the caller retries each message at most once.
 */

/** How long to wait for the host to answer an `auth` event. */
export const AUTH_WAIT_MS = 10_000;
/** After a host did not answer in time, it is not asked again for this long. */
export const AUTH_COOLDOWN_MS = 30_000;

/** What a bearer token may look like: printable ASCII only, so it can never break a header. */
const TOKEN = /^[!-~]{1,8192}$/;

export class AuthSession {
  #token: string | null = null;
  /** Settles the open request for a new token (resolves it with `token`). */
  #settle: ((token: string | null) => void) | null = null;
  #pending: Promise<string | null> | null = null;
  #cooldownUntil = 0;

  /**
   * @param ask Tells the host that a new token is needed (the `auth` event). Returns false when
   *   nobody is listening, so the caller does not wait for an answer that cannot come.
   */
  constructor(private readonly ask: () => boolean) {}

  /** The current token, for the Authorization header. */
  get token(): string | null {
    return this.#token;
  }

  /**
   * Stores a new token, or clears it with null. Returns false (and changes nothing) when the value
   * is not a usable token. A request waiting for a token is answered with it.
   */
  set(token: string | null): boolean {
    if (token !== null && (typeof token !== 'string' || !TOKEN.test(token))) return false;
    this.#token = token;
    this.#settle?.(token);
    return true;
  }

  /**
   * The server did not accept `used`. Resolves with the token to try next, or null when the next
   * try should go without one (nobody to ask, no answer in time, the host signed out, or the visitor
   * stopped waiting).
   */
  async recover(used: string, signal?: AbortSignal): Promise<string | null> {
    // Another request already got a new token (or the host signed out): no need to ask again.
    if (this.#token !== used) return this.#token;
    let pending = this.#pending;
    if (!pending) {
      if (Date.now() < this.#cooldownUntil) return null;
      pending = this.#pending = new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => {
          this.#cooldownUntil = Date.now() + AUTH_COOLDOWN_MS;
          done(null);
        }, AUTH_WAIT_MS);
        const done = (token: string | null) => {
          clearTimeout(timer);
          this.#settle = null;
          this.#pending = null;
          resolve(token);
        };
        this.#settle = done;
      });
      // The request is open before the host is asked, so an answer given at once is not missed.
      if (!this.ask()) this.#settle?.(null);
    }
    if (!signal) return pending;
    return new Promise<string | null>((resolve) => {
      if (signal.aborted) return resolve(null);
      signal.addEventListener('abort', () => resolve(null), { once: true });
      void pending.then(resolve);
    });
  }
}
