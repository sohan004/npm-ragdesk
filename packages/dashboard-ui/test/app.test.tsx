import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';

const status = {
  status: 'ok',
  version: '0.1.0',
  uptimeSeconds: 5,
  llm: {
    provider: 'openai',
    chatModel: 'gpt-test',
    embeddingProvider: 'openai',
    embeddingModel: 'embed-test',
    embeddingDimension: 1536,
  },
  managedCollection: {
    name: 'chatbot_managed_docs',
    provider: 'qdrant',
    ready: true,
    documentCount: 1,
    vectorCount: 12,
  },
  externalCollections: [
    {
      name: 'company_kb',
      description: 'Company knowledge base',
      status: 'connected',
      topK: 4,
      metric: 'cosine',
    },
  ],
  limits: {
    maxUploadBytes: 10 * 1024 * 1024,
    acceptedExtensions: ['.pdf', '.docx', '.txt', '.md'],
    maxMessageLength: 4000,
  },
};
const docs = {
  documents: [
    {
      docId: '3f2b8c1e-8d4a-4f6b-9c2d-1a2b3c4d5e6f',
      fileName: '<b>evil</b>.pdf',
      chunkCount: 12,
      createdAt: '2026-11-20T04:00:00.000Z',
    },
  ],
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Dashboard App', () => {
  beforeEach(() => sessionStorage.clear());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows the login form on 401 and sends Basic credentials with the CSRF header', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      if (!h.Authorization) return json({ error: { message: 'Authentication required.' } }, 401);
      expect(h['X-Chatbot-Request']).toBe('1');
      return url.endsWith('/docs') ? json(docs) : json(status);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await screen.findByText('Sign in to manage documents.');
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'admin' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByText('gpt-test');
    const authHeader = (fetchMock.mock.calls.at(-1)![1]!.headers as Record<string, string>)
      .Authorization;
    expect(authHeader).toBe(`Basic ${btoa('admin:secret')}`);
  });

  it('renders status, external collections and documents (escaping file names)', async () => {
    sessionStorage.setItem('chatbot-admin:auth', `Basic ${btoa('a:b')}`);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url.endsWith('/docs') ? json(docs) : json(status))),
    );
    const { container } = render(<App />);
    await screen.findByText('company_kb');
    expect(screen.getByText('Company knowledge base')).toBeTruthy();
    expect(screen.getByText('embed-test')).toBeTruthy();
    await screen.findByText('<b>evil</b>.pdf');
    expect(container.querySelector('td b')).toBeNull();
  });

  it('requires a confirmation click before deleting', async () => {
    sessionStorage.setItem('chatbot-admin:auth', `Basic ${btoa('a:b')}`);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE')
        return json({ docId: docs.documents[0]!.docId, deletedChunks: 12 });
      return url.endsWith('/docs') ? json(docs) : json(status);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(screen.queryByText('<b>evil</b>.pdf')).toBeNull());
    expect(
      fetchMock.mock.calls.some(
        ([u, i]) =>
          i?.method === 'DELETE' && String(u).endsWith(`/docs/${docs.documents[0]!.docId}`),
      ),
    ).toBe(true);
  });
});
