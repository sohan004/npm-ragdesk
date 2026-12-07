import { useEffect, useRef, useState, type DragEvent } from 'react';
import { api, formatBytes, formatDate, type DocumentSummary } from '../api';
import { extensionOf, parseFile, type Sheet } from '../parse';
import { applySelection, columnLabel, defaultSelection, type SheetSelection } from '../select';
import { Button, Card, ErrorNote } from './ui';

interface UploadItem {
  id: string;
  name: string;
  size: number;
  state: 'queued' | 'reading' | 'review' | 'uploading' | 'processing' | 'done' | 'error';
  progress: number;
  message?: string;
  sheets?: Sheet[];
}

function TableReview({
  sheets,
  onDone,
}: {
  sheets: Sheet[];
  onDone: (chosen: Sheet[] | null) => void;
}) {
  const [selection, setSelection] = useState<SheetSelection[]>(() => defaultSelection(sheets));
  const chosen = applySelection(sheets, selection);
  const rowCount = chosen.reduce((n, s) => n + s.rows.length, 0);

  const toggle = (i: number, column?: number) =>
    setSelection((sel) =>
      sel.map((s, k) => {
        if (k !== i) return s;
        if (column === undefined) return { ...s, include: !s.include };
        return { ...s, columns: s.columns.map((c, j) => (j === column ? !c : c)) };
      }),
    );

  return (
    <div className="mt-3 space-y-3">
      <p className="text-xs text-slate-600 dark:text-slate-400">
        Choose what to index. Chat visitors can be shown anything indexed, so leave out personal and
        secret data. Tables and columns that look like passwords, tokens or sessions start unticked.
      </p>
      <ul className="max-h-80 space-y-2 overflow-y-auto pr-1">
        {sheets.map((sheet, i) => (
          <li key={i} className="rounded-md bg-slate-50 p-2 dark:bg-slate-800/60">
            <label className="flex items-center gap-2 font-medium">
              <input type="checkbox" checked={selection[i]!.include} onChange={() => toggle(i)} />
              <span className="truncate" title={sheet.name}>
                {sheet.name || `Table ${i + 1}`}
              </span>
              <span className="shrink-0 text-xs font-normal text-slate-500">
                {sheet.rows.length} {sheet.rows.length === 1 ? 'row' : 'rows'}
              </span>
            </label>
            <fieldset
              disabled={!selection[i]!.include}
              className="mt-1 flex flex-wrap gap-x-3 gap-y-1 pl-6 text-xs disabled:opacity-50"
            >
              <legend className="sr-only">Columns of {sheet.name || `table ${i + 1}`}</legend>
              {sheet.columns.map((column, j) => (
                <label key={j} className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={selection[i]!.columns[j]}
                    onChange={() => toggle(i, j)}
                  />
                  {columnLabel(column, j)}
                </label>
              ))}
            </fieldset>
          </li>
        ))}
      </ul>
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" className="text-xs" onClick={() => onDone(null)}>
          Cancel
        </Button>
        <Button
          variant="primary"
          className="text-xs"
          disabled={rowCount === 0}
          onClick={() => onDone(chosen)}
        >
          {rowCount === 0 ? 'Nothing selected' : `Index ${rowCount} rows`}
        </Button>
      </div>
    </div>
  );
}

export function Uploader({
  maxBytes,
  accepted,
  onUploaded,
}: {
  maxBytes: number;
  accepted: string[];
  onUploaded: (doc: DocumentSummary) => void;
}) {
  const [items, setItems] = useState<UploadItem[]>([]);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const queue = useRef<Array<{ item: UploadItem; file: File }>>([]);
  const running = useRef(false);
  const reviews = useRef(new Map<string, (chosen: Sheet[] | null) => void>());

  const update = (id: string, patch: Partial<UploadItem>) =>
    setItems((list) => list.map((i) => (i.id === id ? { ...i, ...patch } : i)));

  const pump = async () => {
    if (running.current) return;
    running.current = true;
    while (queue.current.length) {
      const { item, file } = queue.current.shift()!;
      update(item.id, { state: 'reading' });
      try {
        let content = await parseFile(file);
        if (content.kind === 'table' && extensionOf(file.name) === '.sql') {
          const { sheets } = content;
          const chosen = await new Promise<Sheet[] | null>((resolve) => {
            reviews.current.set(item.id, resolve);
            update(item.id, { state: 'review', sheets });
          });
          reviews.current.delete(item.id);
          update(item.id, { sheets: undefined });
          if (!chosen) {
            update(item.id, { state: 'error', message: 'Cancelled' });
            continue;
          }
          content = { ...content, sheets: chosen };
        }
        update(item.id, { state: 'uploading' });
        const doc = await api.sendContent(content, maxBytes, (p) =>
          update(item.id, { progress: p, state: p >= 1 ? 'processing' : 'uploading' }),
        );
        update(item.id, {
          state: 'done',
          progress: 1,
          message: `${doc.chunkCount} chunks indexed`,
        });
        onUploaded(doc);
      } catch (e) {
        update(item.id, { state: 'error', message: (e as Error).message });
      }
    }
    running.current = false;
  };

  const addFiles = (files: FileList | File[]) => {
    const next: UploadItem[] = [];
    for (const file of Array.from(files)) {
      const ext = extensionOf(file.name);
      const item: UploadItem = {
        id: crypto.randomUUID(),
        name: file.name,
        size: file.size,
        state: 'queued',
        progress: 0,
      };
      if (!accepted.includes(ext))
        Object.assign(item, { state: 'error', message: 'Unsupported file type' });
      else if (file.size > maxBytes)
        Object.assign(item, { state: 'error', message: `Larger than ${formatBytes(maxBytes)}` });
      else queue.current.push({ item, file });
      next.push(item);
    }
    setItems((list) => [...next, ...list].filter((x, k) => k < 20 || x.state === 'review'));
    void pump();
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  };

  return (
    <Card title="Upload documents">
      <div
        role="button"
        tabIndex={0}
        aria-label="Upload files: drop files here or press Enter to browse"
        onClick={() => input.current?.click()}
        onKeyDown={(e) =>
          (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), input.current?.click())
        }
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-4 py-10 text-center transition focus-visible:outline-2 focus-visible:outline-indigo-500 ${
          dragging
            ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40'
            : 'border-slate-300 hover:border-indigo-400 dark:border-slate-700'
        }`}
      >
        <svg
          className="mb-2 h-8 w-8 text-slate-400"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M12 16V4m0 0-4 4m4-4 4 4M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"
          />
        </svg>
        <p className="font-medium">Drag and drop files, or click to browse</p>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          PDF, DOCX, TXT, MD, CSV, XLSX or SQL dump · up to {formatBytes(maxBytes)} each
        </p>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept={accepted.join(',')}
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = '';
          }}
        />
      </div>
      {items.length > 0 && (
        <ul className="mt-4 space-y-2" aria-live="polite">
          {items.map((i) => (
            <li
              key={i.id}
              className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-800"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium" title={i.name}>
                  {i.name}
                </span>
                <span
                  className={`shrink-0 text-xs ${
                    i.state === 'error'
                      ? 'text-rose-600 dark:text-rose-400'
                      : i.state === 'done'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-slate-500'
                  }`}
                >
                  {i.state === 'reading' && 'Reading file…'}
                  {i.state === 'review' && 'Choose tables'}
                  {i.state === 'uploading' && `Uploading ${Math.round(i.progress * 100)}%`}
                  {i.state === 'processing' && 'Processing…'}
                  {i.state === 'queued' && 'Queued'}
                  {(i.state === 'done' || i.state === 'error') && i.message}
                </span>
              </div>
              {i.state === 'review' && i.sheets && (
                <TableReview sheets={i.sheets} onDone={(c) => reviews.current.get(i.id)?.(c)} />
              )}
              {(i.state === 'reading' || i.state === 'uploading' || i.state === 'processing') && (
                <div className="mt-2 h-1.5 overflow-hidden rounded bg-slate-200 dark:bg-slate-800">
                  <div
                    className={`h-full bg-indigo-500 transition-all ${i.state === 'uploading' ? '' : 'animate-pulse'}`}
                    style={{ width: `${Math.max(5, i.progress * 100)}%` }}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function DeleteButton({ onConfirm }: { onConfirm: () => Promise<void> }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  if (busy) return <span className="text-xs text-slate-500">Deleting…</span>;
  return (
    <Button
      variant={armed ? 'danger' : 'ghost'}
      className="text-xs"
      onClick={async () => {
        if (!armed) return setArmed(true);
        setBusy(true);
        try {
          await onConfirm();
        } finally {
          setBusy(false);
          setArmed(false);
        }
      }}
    >
      {armed ? 'Confirm delete' : 'Delete'}
    </Button>
  );
}

export function DocumentsTable({
  documents,
  loading,
  error,
  onDelete,
}: {
  documents: DocumentSummary[];
  loading: boolean;
  error?: string;
  onDelete: (doc: DocumentSummary) => Promise<void>;
}) {
  return (
    <Card title={`Documents (${documents.length})`}>
      {error && <ErrorNote>{error}</ErrorNote>}
      {loading && documents.length === 0 ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : documents.length === 0 ? (
        <p className="text-sm text-slate-500 dark:text-slate-400">No documents uploaded yet.</p>
      ) : (
        <div className="-mx-5 overflow-x-auto">
          <table className="w-full min-w-[480px] text-left text-sm">
            <thead className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500 dark:border-slate-800">
              <tr>
                <th className="px-5 py-2 font-medium">File name</th>
                <th className="px-3 py-2 text-right font-medium">Chunks</th>
                <th className="px-3 py-2 font-medium">Uploaded</th>
                <th className="px-5 py-2">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {documents.map((d) => (
                <tr key={d.docId}>
                  <td className="max-w-[260px] truncate px-5 py-2.5 font-medium" title={d.fileName}>
                    {d.fileName}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{d.chunkCount}</td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-slate-600 dark:text-slate-400">
                    {formatDate(d.createdAt)}
                  </td>
                  <td className="px-5 py-2.5 text-right">
                    <DeleteButton onConfirm={() => onDelete(d)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
