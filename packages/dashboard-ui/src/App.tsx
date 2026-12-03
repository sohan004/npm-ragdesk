import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, auth, type DocumentSummary, type SystemStatus } from './api';
import { DocumentsTable, Uploader } from './components/Documents';
import { PARSEABLE_EXTENSIONS } from './parse';
import { Login } from './components/Login';
import { Playground } from './components/Playground';
import { ExternalCollections, StatusCards } from './components/StatusPanel';
import { Badge, Button, ErrorNote } from './components/ui';

type View =
  | { kind: 'loading' }
  | { kind: 'login'; error?: string }
  | { kind: 'forbidden' }
  | { kind: 'ready' }
  | { kind: 'error'; message: string };

export function App() {
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [status, setStatus] = useState<SystemStatus>();
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [docsLoading, setDocsLoading] = useState(false);
  const [docsError, setDocsError] = useState<string>();

  const handleError = useCallback((err: unknown) => {
    if (err instanceof ApiError && err.status === 401) {
      const hadCredentials = Boolean(auth.get());
      auth.clear();
      setView({
        kind: 'login',
        ...(hadCredentials ? { error: 'Incorrect username or password.' } : {}),
      });
    } else if (err instanceof ApiError && err.status === 403) setView({ kind: 'forbidden' });
    else if (err instanceof ApiError && err.status === 429)
      setView({ kind: 'login', error: 'Too many attempts. Please wait a few minutes.' });
    else setView({ kind: 'error', message: (err as Error).message });
  }, []);

  const loadDocuments = useCallback(async () => {
    setDocsLoading(true);
    setDocsError(undefined);
    try {
      setDocuments(await api.documents());
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) handleError(err);
      else setDocsError((err as Error).message);
    } finally {
      setDocsLoading(false);
    }
  }, [handleError]);

  const load = useCallback(async () => {
    try {
      const s = await api.status();
      setStatus(s);
      setView({ kind: 'ready' });
      if (s.managedCollection.ready) void loadDocuments();
    } catch (err) {
      handleError(err);
    }
  }, [handleError, loadDocuments]);

  useEffect(() => {
    void load();
  }, [load]);

  if (view.kind === 'loading') return <p className="p-8 text-sm text-slate-500">Loading…</p>;
  if (view.kind === 'login')
    return <Login onLogin={() => void load()} {...(view.error ? { error: view.error } : {})} />;
  if (view.kind === 'forbidden')
    return (
      <main className="mx-auto max-w-md p-8">
        <ErrorNote>You are not authorised to access the chatbot admin dashboard.</ErrorNote>
      </main>
    );
  if (view.kind === 'error' || !status)
    return (
      <main className="mx-auto max-w-md space-y-3 p-8">
        <ErrorNote>{view.kind === 'error' ? view.message : 'Unable to load status.'}</ErrorNote>
        <Button onClick={() => void load()}>Retry</Button>
      </main>
    );

  const refreshStatus = () => api.status().then(setStatus).catch(handleError);

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white/90 backdrop-blur dark:border-slate-800 dark:bg-slate-900/90">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <h1 className="text-lg font-semibold">Chatbot admin</h1>
            <Badge value={status.status} />
          </div>
          <div className="flex items-center gap-2">
            <span className="hidden text-xs text-slate-500 sm:inline">v{status.version}</span>
            <Button onClick={() => void load()}>Refresh</Button>
            {auth.get() && (
              <Button
                variant="ghost"
                onClick={() => {
                  auth.clear();
                  setView({ kind: 'login' });
                }}
              >
                Sign out
              </Button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6">
        <StatusCards status={status} />
        <div className="grid gap-6 lg:grid-cols-5">
          <div className="space-y-6 lg:col-span-3">
            {status.managedCollection.ready ? (
              <>
                <Uploader
                  maxBytes={status.limits.maxUploadBytes}
                  accepted={PARSEABLE_EXTENSIONS.filter((e) =>
                    [
                      ...status.limits.acceptedExtensions,
                      ...(status.limits.tableExtensions ?? []),
                    ].includes(e),
                  )}
                  onUploaded={(doc) => {
                    // Optimistic insert: some vector databases index asynchronously.
                    setDocuments((d) => [doc, ...d.filter((x) => x.docId !== doc.docId)]);
                    void refreshStatus();
                  }}
                />
                <DocumentsTable
                  documents={documents}
                  loading={docsLoading}
                  {...(docsError ? { error: docsError } : {})}
                  onDelete={async (doc) => {
                    try {
                      await api.deleteDocument(doc.docId);
                      setDocuments((d) => d.filter((x) => x.docId !== doc.docId));
                      void refreshStatus();
                    } catch (err) {
                      setDocsError((err as Error).message);
                    }
                  }}
                />
              </>
            ) : (
              <ErrorNote>
                The managed collection is not ready yet. Check the server logs, then refresh.
              </ErrorNote>
            )}
            <ExternalCollections
              key={status.externalCollections.map((c) => c.status).join()}
              initial={status.externalCollections}
            />
          </div>
          <div className="lg:col-span-2">
            <Playground maxLength={status.limits.maxMessageLength} />
          </div>
        </div>
      </main>
    </div>
  );
}
