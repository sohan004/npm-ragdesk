import { renderMarkdown } from '@chatbot/widget-ui/markdown';
import { useRef, useState, type FormEvent } from 'react';
import { api, type ChatSource } from '../api';
import { Button, Card } from './ui';

interface Turn {
  role: 'user' | 'assistant';
  content: string;
  sources?: ChatSource[];
  error?: string;
  escalation?: 'no_answer' | 'stuck' | 'handoff';
}

function Sources({ sources }: { sources: ChatSource[] }) {
  if (sources.length === 0)
    return <p className="mt-2 text-xs text-slate-500">No sources matched this question.</p>;
  return (
    <details className="mt-2 text-xs" open>
      <summary className="cursor-pointer font-medium text-slate-600 dark:text-slate-300">
        Sources ({sources.length})
      </summary>
      <ol className="mt-1 space-y-1.5">
        {sources.map((s) => (
          <li
            key={s.index}
            className="rounded-md border border-slate-200 p-2 dark:border-slate-700"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-semibold">[{s.index}]</span>
              <span className="font-medium">{s.title}</span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  s.type === 'managed'
                    ? 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/50 dark:text-indigo-300'
                    : 'bg-teal-100 text-teal-800 dark:bg-teal-900/50 dark:text-teal-300'
                }`}
              >
                {s.type === 'managed' ? 'Uploaded document' : 'External collection'}
              </span>
              {typeof s.score === 'number' && (
                <span className="text-slate-500">score {s.score.toFixed(3)}</span>
              )}
            </div>
            {s.snippet && (
              <p className="mt-1 line-clamp-3 text-slate-600 dark:text-slate-400">{s.snippet}</p>
            )}
          </li>
        ))}
      </ol>
    </details>
  );
}

export function Playground({ maxLength }: { maxLength: number }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);

  const scroll = () =>
    requestAnimationFrame(() => list.current?.scrollTo({ top: list.current.scrollHeight }));

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const message = input.trim();
    if (!message || busy) return;
    const history = turns
      .filter((t) => !t.error && t.content)
      .map(({ role, content }) => ({ role, content }));
    setInput('');
    setBusy(true);
    setTurns((t) => [...t, { role: 'user', content: message }, { role: 'assistant', content: '' }]);
    scroll();
    const patchLast = (patch: (t: Turn) => Turn) =>
      setTurns((all) => [...all.slice(0, -1), patch(all[all.length - 1]!)]);
    controller.current = new AbortController();
    try {
      await api.chat(
        message,
        history,
        {
          onSources: (sources) => patchLast((t) => ({ ...t, sources })),
          onToken: (text) => {
            patchLast((t) => ({ ...t, content: t.content + text }));
            scroll();
          },
          onError: (msg) => patchLast((t) => ({ ...t, error: msg })),
          onEscalate: (reason) => patchLast((t) => ({ ...t, escalation: reason })),
        },
        controller.current.signal,
      );
    } catch (err) {
      if ((err as Error).name !== 'AbortError')
        patchLast((t) => ({ ...t, error: (err as Error).message }));
    } finally {
      controller.current = null;
      setBusy(false);
      scroll();
    }
  };

  return (
    <Card
      title="Test playground"
      className="flex h-[640px] flex-col"
      actions={
        <Button variant="ghost" onClick={() => setTurns([])} disabled={busy || turns.length === 0}>
          Clear
        </Button>
      }
    >
      <p className="-mt-2 mb-3 text-sm text-slate-500 dark:text-slate-400">
        Ask questions using the configured system prompt. Answers show which document or collection
        was used.
      </p>
      <div ref={list} className="flex-1 space-y-3 overflow-y-auto pr-1" aria-live="polite">
        {turns.length === 0 && (
          <p className="mt-8 text-center text-sm text-slate-400">
            Send a message to test your chatbot.
          </p>
        )}
        {turns.map((t, i) =>
          t.role === 'user' ? (
            <div
              key={i}
              className="ml-auto max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-indigo-600 px-3 py-2 text-sm text-white"
            >
              {t.content}
            </div>
          ) : (
            <div
              key={i}
              className="max-w-[92%] rounded-2xl rounded-bl-sm bg-slate-100 px-3 py-2 text-sm dark:bg-slate-800"
            >
              {t.content ? (
                // renderMarkdown HTML-escapes all input before emitting an allow-list of tags.
                <div
                  className="md"
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(t.content) }}
                />
              ) : (
                !t.error && <span className="text-slate-500">Thinking…</span>
              )}
              {t.error && <p className="mt-1 text-rose-600 dark:text-rose-400">{t.error}</p>}
              {t.escalation && (
                <p className="mt-2 rounded-md bg-amber-100 px-2 py-1 text-xs text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                  {t.escalation === 'no_answer'
                    ? 'Not answered yet: the assistant is still trying to help.'
                    : t.escalation === 'stuck'
                      ? 'The assistant suggested the support team: visitors see a "Create a support ticket" button here.'
                      : 'Asked for a person: visitors see a "Create a support ticket" button here.'}
                </p>
              )}
              {t.sources && <Sources sources={t.sources} />}
            </div>
          ),
        )}
      </div>
      <form onSubmit={send} className="mt-3 flex gap-2">
        <input
          className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"
          placeholder="Ask a question…"
          aria-label="Test message"
          maxLength={maxLength}
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        {busy ? (
          <Button onClick={() => controller.current?.abort()}>Stop</Button>
        ) : (
          <Button type="submit" variant="primary" disabled={!input.trim()}>
            Send
          </Button>
        )}
      </form>
    </Card>
  );
}
