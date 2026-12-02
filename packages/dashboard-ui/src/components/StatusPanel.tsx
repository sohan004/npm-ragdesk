import { useState } from 'react';
import { api, type ExternalCollectionStatus, type SystemStatus } from '../api';
import { Badge, Button, Card, ErrorNote } from './ui';

function Stat({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
        {label}
      </p>
      <p className="mt-1 truncate text-2xl font-semibold tabular-nums" title={String(value)}>
        {value}
      </p>
      {hint && (
        <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400" title={hint}>
          {hint}
        </p>
      )}
    </div>
  );
}

export function StatusCards({ status }: { status: SystemStatus }) {
  const m = status.managedCollection;
  return (
    <div className="space-y-3">
      {status.error && <ErrorNote>Initialisation failed: {status.error}</ErrorNote>}
      {m.error && <ErrorNote>Managed collection error: {m.error}</ErrorNote>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Documents" value={m.documentCount ?? '—'} hint={`Collection: ${m.name}`} />
        <Stat label="Vectors" value={m.vectorCount ?? '—'} hint={`Vector DB: ${m.provider}`} />
        <Stat
          label="Chat model"
          value={status.llm.chatModel}
          hint={`Provider: ${status.llm.provider}`}
        />
        <Stat
          label="Embeddings"
          value={status.llm.embeddingModel ?? '—'}
          hint={`${status.llm.embeddingProvider ?? ''}${status.llm.embeddingDimension ? ` · ${status.llm.embeddingDimension} dimensions` : ''}`}
        />
      </div>
    </div>
  );
}

export function ExternalCollections({ initial }: { initial: ExternalCollectionStatus[] }) {
  const [items, setItems] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const recheck = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setItems((await api.refreshExternal()).externalCollections);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      title="External collections"
      actions={
        items.length > 0 && (
          <Button onClick={recheck} disabled={busy}>
            {busy ? 'Checking…' : 'Re-check'}
          </Button>
        )
      }
    >
      <p className="-mt-2 mb-3 text-sm text-slate-500 dark:text-slate-400">
        Read-only collections configured by the host application. They are searched alongside your
        uploaded documents and cannot be modified here.
      </p>
      {error && <ErrorNote>{error}</ErrorNote>}
      {items.length === 0 ? (
        <p className="text-sm text-slate-500 dark:text-slate-400">
          No external collections are configured.
        </p>
      ) : (
        <ul className="divide-y divide-slate-200 dark:divide-slate-800">
          {items.map((c) => (
            <li key={c.name} className="flex flex-wrap items-start justify-between gap-2 py-3">
              <div className="min-w-0">
                <p className="font-medium">{c.name}</p>
                {c.description && (
                  <p className="text-sm text-slate-600 dark:text-slate-400">{c.description}</p>
                )}
                <p className="mt-0.5 text-xs text-slate-500">
                  top {c.topK}
                  {c.metric ? ` · ${c.metric}` : ''}
                  {c.dimension ? ` · ${c.dimension} dimensions` : ''}
                </p>
                {c.error && (
                  <p className="mt-1 text-xs text-rose-600 dark:text-rose-400">{c.error}</p>
                )}
                {c.missingFields?.length ? (
                  <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
                    Field not found in a sample record: {c.missingFields.join(', ')}. Check
                    contentField and contextFields.
                  </p>
                ) : null}
              </div>
              <Badge value={c.status} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
