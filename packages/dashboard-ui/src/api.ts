import { streamChat, type ChatSource, type StreamHandlers } from '@chatbot/widget-ui/sse';
import type { ParsedFile } from './parse';

export type { ChatSource };

export interface ExternalCollectionStatus {
  name: string;
  description?: string;
  status: 'connected' | 'unreachable' | 'dimension_mismatch' | 'unknown';
  metric?: string;
  dimension?: number;
  error?: string;
  topK: number;
  /** Configured contentField/contextFields not found in a sample record. */
  missingFields?: string[];
}

export interface SystemStatus {
  status: 'initialising' | 'ok' | 'degraded' | 'error';
  version: string;
  uptimeSeconds: number;
  error?: string;
  llm: {
    provider: string;
    chatModel: string;
    embeddingProvider?: string;
    embeddingModel?: string;
    embeddingDimension?: number;
  };
  managedCollection: {
    name: string;
    provider: string;
    ready: boolean;
    documentCount?: number;
    vectorCount?: number;
    error?: string;
  };
  externalCollections: ExternalCollectionStatus[];
  limits: {
    maxUploadBytes: number;
    acceptedExtensions: string[];
    /** Missing from servers older than the CSV and XLSX support. */
    tableExtensions?: string[];
    maxTableRows?: number;
    maxMessageLength: number;
  };
}

export interface DocumentSummary {
  docId: string;
  fileName: string;
  chunkCount: number;
  createdAt: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const CREDENTIALS_KEY = 'chatbot-admin:auth';

/** Reads the API base injected by the server; falls back to /api in local dev. */
export function apiBase(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="chatbot-api-base"]')?.content;
  return meta && !meta.startsWith('__') ? meta : '/api';
}

/**
 * Basic Auth credentials are kept in sessionStorage (cleared when the tab closes) and sent
 * explicitly as a header. The server never asks the browser to cache them.
 */
export const auth = {
  get(): string | null {
    try {
      return sessionStorage.getItem(CREDENTIALS_KEY);
    } catch {
      return null;
    }
  },
  set(username: string, password: string): void {
    const bytes = new TextEncoder().encode(`${username}:${password}`);
    const token = btoa(String.fromCharCode(...bytes));
    try {
      sessionStorage.setItem(CREDENTIALS_KEY, `Basic ${token}`);
    } catch {
      /* storage unavailable: credentials last for this page only */
      memoryToken = `Basic ${token}`;
    }
  },
  clear(): void {
    memoryToken = null;
    try {
      sessionStorage.removeItem(CREDENTIALS_KEY);
    } catch {
      /* ignore */
    }
  },
};
let memoryToken: string | null = null;

function headers(extra: Record<string, string> = {}): Record<string, string> {
  const token = auth.get() ?? memoryToken;
  return { 'X-Chatbot-Request': '1', ...(token ? { Authorization: token } : {}), ...extra };
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${apiBase()}${path}`, {
    ...init,
    credentials: 'same-origin',
    headers: headers((init.headers as Record<string, string>) ?? {}),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
  if (!res.ok)
    throw new ApiError(res.status, body.error?.message ?? `Request failed (${res.status})`);
  return body as T;
}

export const api = {
  status: () => request<SystemStatus>('/status'),
  refreshExternal: () =>
    request<{ externalCollections: ExternalCollectionStatus[] }>('/status/refresh', {
      method: 'POST',
    }),
  documents: () => request<{ documents: DocumentSummary[] }>('/docs').then((r) => r.documents),
  deleteDocument: (docId: string) =>
    request<{ docId: string; deletedChunks: number }>(`/docs/${encodeURIComponent(docId)}`, {
      method: 'DELETE',
    }),

  /**
   * Sends the text or rows read from a file in the browser (the file itself is not sent),
   * with progress reporting (fetch has no upload progress events).
   */
  sendContent(
    content: ParsedFile,
    maxBytes: number,
    onProgress: (fraction: number) => void,
  ): Promise<DocumentSummary> {
    const { kind, ...payload } = content;
    const body = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    if (body.size > maxBytes) {
      return Promise.reject(
        new ApiError(
          413,
          `The content read from this file is larger than ${formatBytes(maxBytes)}.`,
        ),
      );
    }
    return send(`/docs/${kind}`, body, onProgress);
  },

  chat(
    message: string,
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
    handlers: StreamHandlers,
    signal: AbortSignal,
  ) {
    return streamChat(`${apiBase()}/admin/chat`, { message, history }, handlers, {
      signal,
      headers: headers(),
      credentials: 'same-origin',
    });
  },
};

function send(
  path: string,
  body: Blob,
  onProgress: (fraction: number) => void,
): Promise<DocumentSummary> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${apiBase()}${path}`);
    xhr.withCredentials = true;
    for (const [k, v] of Object.entries(headers({ 'Content-Type': 'application/json' })))
      xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onerror = () => reject(new ApiError(0, 'Network error during upload.'));
    xhr.onload = () => {
      let res: { document?: DocumentSummary; error?: { message?: string } } = {};
      try {
        res = JSON.parse(xhr.responseText) as typeof res;
      } catch {
        /* ignore */
      }
      if (xhr.status >= 200 && xhr.status < 300 && res.document) resolve(res.document);
      else reject(new ApiError(xhr.status, res.error?.message ?? `Upload failed (${xhr.status})`));
    };
    xhr.send(body);
  });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleString('en-AU', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
}
