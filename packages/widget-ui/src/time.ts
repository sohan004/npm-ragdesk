/**
 * Message time helpers. Times are shown in the visitor's own time zone and locale format,
 * because the widget runs on websites with visitors anywhere.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function isSameDay(a: number, b: number): boolean {
  return startOfDay(a) === startOfDay(b);
}

/** Short clock time, always 12-hour, e.g. "10:42 am" (the am/pm style follows the visitor's locale). */
export function formatTime(ts: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(ts);
}

/** Full date and time for the tooltip, 12-hour, e.g. "Friday, 20 November 2026 at 10:42 am". */
export function formatFull(ts: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'full',
    timeStyle: 'short',
    hour12: true,
  }).format(ts);
}

/** Divider label: "Today", "Yesterday", or a date (with the year only if it differs). */
export function dayLabel(ts: number, now: number = Date.now(), locale?: string): string {
  const diffDays = Math.round((startOfDay(now) - startOfDay(ts)) / DAY_MS);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  const sameYear = new Date(ts).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(ts);
}
