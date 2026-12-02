import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TYPING_SPEED,
  estimateRevealSeconds,
  hideIncompleteMarkdown,
  Typewriter,
} from '../src/typewriter.js';

const FAST = { base: 2000, catchUp: 10 };

describe('Typewriter', () => {
  it('reveals text progressively, word by word, then settles', async () => {
    const frames: string[] = [];
    const tw = new Typewriter((visible) => frames.push(visible), { instant: false, speed: FAST });
    const text = 'The quick brown fox jumps over the lazy dog. '.repeat(10);
    tw.push(text);
    await tw.drain();
    expect(frames.length).toBeGreaterThan(5);
    expect(frames.at(-1)).toBe(text);
    // Each frame shows more than the last, and frames end on word boundaries (except the last).
    for (let i = 1; i < frames.length; i++)
      expect(frames[i]!.length).toBeGreaterThan(frames[i - 1]!.length);
    for (const f of frames.slice(0, -1)) expect(text[f.length]).toMatch(/\s/);
  });

  it('keeps up with a large backlog', async () => {
    const tw = new Typewriter(() => {}, { instant: false, speed: FAST });
    const started = performance.now();
    tw.push('word '.repeat(400)); // 2000 characters arriving at once
    await tw.drain();
    // FAST needs about 0.24 s for 2,000 characters; allow generous slack for slow CI machines.
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('shows text immediately in instant mode', async () => {
    const frames: string[] = [];
    const typingFlags: boolean[] = [];
    const tw = new Typewriter((v, typing) => (frames.push(v), typingFlags.push(typing)), {
      instant: true,
    });
    tw.push('Hello ');
    tw.push('world');
    await tw.drain();
    expect(frames).toEqual(['Hello ', 'Hello world']);
    expect(typingFlags.every((t) => t === false)).toBe(true);
  });

  it('flush shows everything at once', () => {
    const frames: string[] = [];
    const tw = new Typewriter((v) => frames.push(v), { instant: false, speed: FAST });
    tw.push('a long answer that would normally animate');
    tw.flush();
    expect(frames.at(-1)).toBe('a long answer that would normally animate');
    expect(tw.visibleLength).toBe(41);
  });
});

describe('hideIncompleteMarkdown', () => {
  it('hides an unfinished bold marker, backtick or link at the end', () => {
    expect(hideIncompleteMarkdown('Refunds take **30 da')).toBe('Refunds take ');
    expect(hideIncompleteMarkdown('Refunds take **30 days**')).toBe('Refunds take **30 days**');
    expect(hideIncompleteMarkdown('Run `npm ins')).toBe('Run ');
    expect(hideIncompleteMarkdown('See [our pol')).toBe('See ');
    expect(hideIncompleteMarkdown('See [policy](https://exa')).toBe('See ');
    expect(hideIncompleteMarkdown('See [policy](https://example.com) now')).toBe(
      'See [policy](https://example.com) now',
    );
    expect(hideIncompleteMarkdown('As stated [1]')).toBe('As stated [1]');
  });
});

describe('typing speed', () => {
  it('uses a moderate default pace', () => {
    expect(DEFAULT_TYPING_SPEED).toEqual({ base: 60, catchUp: 0.7 });
    expect(estimateRevealSeconds(200)).toBeGreaterThan(1.4);
    expect(estimateRevealSeconds(200)).toBeLessThan(2);
    expect(estimateRevealSeconds(660)).toBeGreaterThan(2.7);
    expect(estimateRevealSeconds(660)).toBeLessThan(3.3);
    expect(estimateRevealSeconds(2000)).toBeLessThan(5);
  });

  it('reveals at roughly the expected real-time pace with the default speed', async () => {
    const tw = new Typewriter(() => {}, { instant: false });
    const started = performance.now();
    tw.push('word '.repeat(40)); // 200 characters
    await tw.drain();
    const seconds = (performance.now() - started) / 1000;
    expect(seconds).toBeGreaterThan(1);
    expect(seconds).toBeLessThan(3);
  });
});
