import { describe, expect, it } from 'vitest';
import { dayLabel, formatFull, formatTime, isSameDay } from '../src/time.js';

const at = (y: number, m: number, d: number, h = 12, min = 0) =>
  new Date(y, m - 1, d, h, min).getTime();

describe('time helpers', () => {
  it('labels today, yesterday and older dates', () => {
    const now = at(2026, 11, 20, 15);
    expect(dayLabel(at(2026, 11, 20, 0, 5), now, 'en-AU')).toBe('Today');
    expect(dayLabel(at(2026, 11, 19, 23, 59), now, 'en-AU')).toBe('Yesterday');
    expect(dayLabel(at(2026, 11, 3), now, 'en-AU')).toBe('3 Nov');
    expect(dayLabel(at(2025, 12, 24), now, 'en-AU')).toBe('24 Dec 2025');
  });

  it('compares calendar days, not 24-hour windows', () => {
    expect(isSameDay(at(2026, 11, 20, 0, 1), at(2026, 11, 20, 23, 59))).toBe(true);
    expect(isSameDay(at(2026, 11, 20, 23, 59), at(2026, 11, 21, 0, 1))).toBe(false);
  });

  it('formats a 12-hour clock time, even in 24-hour locales', () => {
    expect(formatTime(at(2026, 11, 20, 10, 42), 'en-AU')).toMatch(/^10:42\s?am$/i);
    expect(formatTime(at(2026, 11, 20, 22, 5), 'en-GB')).toMatch(/^10:05\s?pm$/i);
    expect(formatTime(at(2026, 11, 20, 0, 30), 'en-GB')).toMatch(/^12:30\s?am$/i);
    expect(formatFull(at(2026, 11, 20, 21, 42), 'en-GB')).toMatch(/9:42\s?pm$/i);
  });
});
