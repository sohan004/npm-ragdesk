import type { IncomingMessage } from 'node:http';

/**
 * Resolves the client IP. X-Forwarded-For is only honoured when `trustProxy` is set, and then
 * only the entry appended by the trusted hop(s) is used. The left-most value is client
 * controlled and is never trusted.
 */
export function getClientIp(req: IncomingMessage, trustProxy: boolean | number): string {
  const socketIp = req.socket?.remoteAddress ?? 'unknown';
  const hops = trustProxy === true ? 1 : trustProxy === false ? 0 : trustProxy;
  if (hops <= 0) return socketIp;
  const header = req.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return socketIp;
  const chain = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (chain.length === 0) return socketIp;
  return chain[Math.max(0, chain.length - hops)] ?? socketIp;
}
