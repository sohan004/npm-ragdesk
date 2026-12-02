import type { IncomingMessage, ServerResponse } from 'node:http';
import busboy from 'busboy';
import { ChatbotError } from '../errors.js';

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

export function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof ChatbotError && err.expose) {
    sendJson(res, err.status, { error: { code: err.code, message: err.message } });
    return;
  }
  const status = err instanceof ChatbotError ? err.status : 500;
  sendJson(res, status, {
    error: { code: 'internal_error', message: 'An unexpected error occurred.' },
  });
}

function contentType(req: IncomingMessage): string {
  return String(req.headers['content-type'] ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase();
}

/**
 * Reads a JSON body with a hard size cap. If a framework already parsed the body
 * (e.g. express.json()), that value is used instead of re-reading the stream.
 */
export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  if (contentType(req) !== 'application/json') {
    throw new ChatbotError(415, 'unsupported_media_type', 'Content-Type must be application/json.');
  }
  const preParsed = (req as IncomingMessage & { body?: unknown }).body;
  if (
    preParsed !== undefined &&
    typeof preParsed === 'object' &&
    preParsed !== null &&
    !Buffer.isBuffer(preParsed)
  ) {
    if (JSON.stringify(preParsed).length > maxBytes)
      throw new ChatbotError(413, 'payload_too_large', 'Request body is too large.');
    return preParsed;
  }
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > maxBytes)
    throw new ChatbotError(413, 'payload_too_large', 'Request body is too large.');

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) {
      req.resume();
      throw new ChatbotError(413, 'payload_too_large', 'Request body is too large.');
    }
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ChatbotError(400, 'invalid_json', 'Request body is not valid JSON.');
  }
}

export interface MultipartFile {
  fileName: string;
  mimeType: string;
  data: Buffer;
}

/** Streams a single-file multipart upload into memory with strict limits. */
export function readSingleFile(
  req: IncomingMessage,
  maxBytes: number,
  fieldName = 'file',
): Promise<MultipartFile> {
  if (contentType(req) !== 'multipart/form-data') {
    return Promise.reject(
      new ChatbotError(415, 'unsupported_media_type', 'Content-Type must be multipart/form-data.'),
    );
  }
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > maxBytes + 64 * 1024) {
    return Promise.reject(tooLarge(maxBytes));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      req.unpipe(bb);
      req.resume();
      reject(err);
    };
    let bb: busboy.Busboy;
    try {
      bb = busboy({
        headers: req.headers,
        limits: { fileSize: maxBytes, files: 1, fields: 5, parts: 6, fieldSize: 1024 },
        defParamCharset: 'utf8',
      });
    } catch {
      reject(new ChatbotError(400, 'invalid_multipart', 'Malformed multipart request.'));
      return;
    }
    let result: MultipartFile | undefined;
    bb.on('file', (name, stream, info) => {
      if (name !== fieldName) {
        stream.resume();
        fail(
          new ChatbotError(400, 'unexpected_field', `Upload the file in the "${fieldName}" field.`),
        );
        return;
      }
      const chunks: Buffer[] = [];
      stream.on('data', (d: Buffer) => chunks.push(d));
      stream.on('limit', () => fail(tooLarge(maxBytes)));
      stream.on('end', () => {
        if (!(stream as unknown as { truncated?: boolean }).truncated) {
          result = {
            fileName: info.filename ?? '',
            mimeType: info.mimeType ?? '',
            data: Buffer.concat(chunks),
          };
        }
      });
    });
    bb.on('filesLimit', () =>
      fail(new ChatbotError(400, 'too_many_files', 'Upload one file at a time.')),
    );
    bb.on('partsLimit', () =>
      fail(new ChatbotError(400, 'too_many_parts', 'Too many form parts.')),
    );
    bb.on('error', () =>
      fail(new ChatbotError(400, 'invalid_multipart', 'Malformed multipart request.')),
    );
    bb.on('close', () => {
      if (settled) return;
      settled = true;
      if (!result)
        reject(new ChatbotError(400, 'missing_file', `No file found in the "${fieldName}" field.`));
      else resolve(result);
    });
    req.on('aborted', () => fail(new ChatbotError(400, 'aborted', 'Upload aborted.')));
    req.pipe(bb);
  });
}

function tooLarge(maxBytes: number): ChatbotError {
  return new ChatbotError(
    413,
    'file_too_large',
    `File exceeds the ${Math.floor(maxBytes / (1024 * 1024)) || 1} MB limit.`,
  );
}

export interface SseWriter {
  signal: AbortSignal;
  send(event: string, data: unknown): void;
  end(): void;
}

/** Server-Sent Events writer with heartbeats and disconnect detection. */
export function startSse(
  res: ServerResponse,
  extraHeaders: Record<string, string> = {},
): SseWriter {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...extraHeaders,
  });
  res.flushHeaders?.();
  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 15_000);
  heartbeat.unref();
  // 'close' on the response fires when the client disconnects (or after we end).
  res.on('close', () => {
    clearInterval(heartbeat);
    if (!res.writableEnded) controller.abort();
  });
  return {
    signal: controller.signal,
    send(event: string, data: unknown) {
      if (res.writableEnded || controller.signal.aborted) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end() {
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    },
  };
}
