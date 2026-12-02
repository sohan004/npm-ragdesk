import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/** Finds the bundled `public` directory for both the built package and the source tree. */
export function resolveAssetsDir(override?: string): string | null {
  if (override) return resolve(override);
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    resolve(here, '../public'),
    resolve(here, '../../public'),
    resolve(here, '../../../public'),
  ]) {
    if (existsSync(resolve(candidate, 'widget.js')) || existsSync(resolve(candidate, 'dashboard')))
      return candidate;
  }
  return null;
}

/** Resolves `relPath` under `root`, rejecting traversal and encoded separators. */
export function safeJoin(root: string, relPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const full = resolve(root, `.${decoded.startsWith('/') ? '' : '/'}${decoded}`);
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  return full === root || full.startsWith(rootWithSep) ? full : null;
}

export async function readAsset(path: string): Promise<{ body: Buffer; type: string } | null> {
  try {
    const s = await stat(path);
    if (!s.isFile()) return null;
    return {
      body: await readFile(path),
      type: MIME[extname(path).toLowerCase()] ?? 'application/octet-stream',
    };
  } catch {
    return null;
  }
}

export function sendAsset(
  res: ServerResponse,
  asset: { body: Buffer | string; type: string },
  headers: Record<string, string>,
  headOnly = false,
): void {
  const body = typeof asset.body === 'string' ? Buffer.from(asset.body) : asset.body;
  res.writeHead(200, {
    'Content-Type': asset.type,
    'Content-Length': body.length,
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(headOnly ? undefined : body);
}
