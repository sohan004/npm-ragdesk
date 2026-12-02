export interface TypingSpeed {
  /** Characters per second when there is little text waiting. */
  base: number;
  /** Extra characters per second for each character still waiting (catch-up). */
  catchUp: number;
}

/**
 * Default pace, time-based so it is the same on 60 Hz and 144 Hz screens.
 * About 1.7 s for a 200-character answer, 3 s for 660 characters, 4.5 s for 2,000.
 */
export const DEFAULT_TYPING_SPEED: TypingSpeed = { base: 60, catchUp: 0.7 };

/**
 * Seconds needed to reveal `chars` characters that are all waiting at once.
 * Solves dB/dt = -(base + catchUp * B) for the backlog B.
 */
export function estimateRevealSeconds(
  chars: number,
  speed: TypingSpeed = DEFAULT_TYPING_SPEED,
): number {
  return Math.log(1 + (speed.catchUp * chars) / speed.base) / speed.catchUp;
}

/**
 * Smoothly reveals streamed text. Models often send large chunks (or a whole answer within a
 * few hundred milliseconds), which looks like the text "jumps" in. The typewriter shows the
 * received text progressively at a steady, time-based pace, speeding up when a lot of text is
 * waiting so long answers still finish in a few seconds.
 */
export class Typewriter {
  private target = '';
  /** Fractional number of characters revealed so far. */
  private progress = 0;
  /** Length of the text actually rendered (always ends on a word boundary while typing). */
  private shown = 0;
  private frame = 0;
  private lastTime = 0;
  private waiters: Array<() => void> = [];
  private readonly speed: TypingSpeed;

  constructor(
    /** Called with the visible text; `typing` is true while more may still appear. */
    private readonly render: (visible: string, typing: boolean) => void,
    private readonly options: { instant: boolean; speed?: TypingSpeed },
  ) {
    this.speed = options.speed ?? DEFAULT_TYPING_SPEED;
  }

  /** Adds newly received text. */
  push(text: string): void {
    if (!text) return;
    this.target += text;
    if (this.options.instant) {
      // No typing effect in instant mode ('complete' responses, reduced motion): no cursor either.
      this.progress = this.shown = this.target.length;
      this.render(this.target, false);
      this.settle();
      return;
    }
    if (!this.frame) {
      this.lastTime = 0;
      this.frame = requestAnimationFrame(this.tick);
    }
  }

  /** Resolves once everything received so far is visible. */
  drain(): Promise<void> {
    if (this.shown >= this.target.length && !this.frame) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Shows everything immediately (used when the visitor stops generation or on errors). */
  flush(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.progress = this.shown = this.target.length;
    this.render(this.target, true);
    this.settle();
  }

  get visibleLength(): number {
    return this.shown;
  }

  private readonly tick = (now: number): void => {
    this.frame = 0;
    // Time since the previous frame, capped so a background tab does not jump ahead at once.
    const dt = this.lastTime ? Math.min(0.1, Math.max(0, (now - this.lastTime) / 1000)) : 1 / 60;
    this.lastTime = now;
    const backlog = this.target.length - this.progress;
    if (backlog <= 0) {
      this.settle();
      return;
    }
    this.progress = Math.min(
      this.target.length,
      this.progress + (this.speed.base + this.speed.catchUp * backlog) * dt,
    );
    let next = Math.floor(this.progress);
    if (next < this.target.length) {
      // Only show whole words: cut back to the last space so text never flickers mid-word.
      const space = this.target.lastIndexOf(' ', next);
      const newline = this.target.lastIndexOf('\n', next);
      next = Math.max(space, newline, 0);
    }
    if (next > this.shown) {
      this.shown = next;
      this.render(this.target.slice(0, next), true);
    }
    if (this.progress < this.target.length) {
      this.frame = requestAnimationFrame(this.tick);
    } else {
      if (this.shown < this.target.length) {
        this.shown = this.target.length;
        this.render(this.target, true);
      }
      this.settle();
    }
  };

  private settle(): void {
    if (this.progress < this.target.length) return;
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }
}

/**
 * While text is still being revealed, hides an unfinished Markdown construct at the end so raw
 * syntax (`**`, a lone backtick, or a half-written link) never flashes on screen.
 */
export function hideIncompleteMarkdown(text: string): string {
  let out = text;
  if ((out.match(/\*\*/g)?.length ?? 0) % 2 === 1) out = out.slice(0, out.lastIndexOf('**'));
  if (!out.includes('```') && (out.match(/`/g)?.length ?? 0) % 2 === 1) {
    out = out.slice(0, out.lastIndexOf('`'));
  }
  // An unfinished link like "[label" or "[label](https://exa" at the very end.
  const link = /\[[^\]\n]*(\]\([^)\s]*)?$/.exec(out);
  if (link && !/^\[\d{1,2}\]$/.test(link[0])) out = out.slice(0, link.index);
  return out;
}
