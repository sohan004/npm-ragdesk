import { createHash, timingSafeEqual } from 'node:crypto';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Parses an `Authorization: Basic` header. Returns null when absent or malformed. */
export function parseBasicAuth(
  header: string | undefined,
): { username: string; password: string } | null {
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!match?.[1]) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx < 0) return null;
  return { username: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
}

/**
 * Timing-safe credential check. Both values are hashed to a fixed length so neither the
 * comparison time nor a length mismatch leaks information, and both comparisons always run.
 */
export function verifyBasicAuth(
  header: string | undefined,
  expected: { username: string; password: string },
): boolean {
  const given = parseBasicAuth(header);
  const userOk = timingSafeEqual(sha256(given?.username ?? ''), sha256(expected.username));
  const passOk = timingSafeEqual(sha256(given?.password ?? ''), sha256(expected.password));
  return given !== null && userOk && passOk;
}
