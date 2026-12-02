import type { IncomingMessage, ServerResponse } from 'node:http';

export type OriginRule = string | RegExp;

/** Normalises an origin (scheme://host[:port]); returns null if it is not a valid http(s) origin. */
export function normaliseOrigin(value: string): string | null {
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function isSameOrigin(req: IncomingMessage, origin: string): boolean {
  const host = req.headers.host;
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

export function isOriginAllowed(origin: string, rules: readonly OriginRule[]): boolean {
  const normalised = normaliseOrigin(origin);
  if (!normalised) return false;
  for (const rule of rules) {
    if (rule instanceof RegExp) {
      rule.lastIndex = 0; // guard against stateful global regexes
      if (rule.test(normalised)) return true;
    } else if (rule === '*') {
      return true;
    } else if (normaliseOrigin(rule) === normalised) {
      return true;
    }
  }
  return false;
}

export type CorsDecision = 'no-origin' | 'same-origin' | 'allowed' | 'denied';

/** Strict CORS for public endpoints. Echoes the specific allowed origin; no credentials. */
export function applyCors(
  req: IncomingMessage,
  res: ServerResponse,
  rules: readonly OriginRule[],
  methods: string,
): CorsDecision {
  const origin = req.headers.origin;
  res.setHeader('Vary', 'Origin');
  if (!origin) return 'no-origin';
  if (isSameOrigin(req, origin)) return 'same-origin';
  if (!isOriginAllowed(origin, rules)) return 'denied';
  res.setHeader('Access-Control-Allow-Origin', normaliseOrigin(origin) ?? origin);
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '600');
  return 'allowed';
}
