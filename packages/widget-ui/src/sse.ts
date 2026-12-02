export interface SseMessage {
  event: string;
  data: string;
}

/** Incremental parser for a text/event-stream body (handles chunks split anywhere). */
export class SseParser {
  private buffer = '';

  push(chunk: string): SseMessage[] {
    this.buffer += chunk.replace(/\r\n?/g, '\n');
    const messages: SseMessage[] = [];
    let idx: number;
    while ((idx = this.buffer.indexOf('\n\n')) >= 0) {
      const block = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon >= 0 ? line.slice(0, colon) : line;
        const value = colon >= 0 ? line.slice(colon + 1).replace(/^ /, '') : '';
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (data.length) messages.push({ event, data: data.join('\n') });
    }
    return messages;
  }
}

export type EscalationReason = 'no_answer' | 'stuck' | 'handoff';
const ESCALATION_REASONS: readonly EscalationReason[] = ['no_answer', 'stuck', 'handoff'];

/** Ticket progress: still collecting the visitor's details, or created (with the host's reference). */
export interface TicketEvent {
  state: 'pending' | 'created';
  reference?: string;
}

export interface ChatSource {
  index: number;
  type: 'managed' | 'external';
  title: string;
  collection?: string;
  score?: number;
  snippet?: string;
}

export interface StreamHandlers {
  onSources?(sources: ChatSource[]): void;
  onToken(text: string): void;
  onError?(message: string): void;
  /**
   * 'no_answer': not answered yet (still trying). 'stuck': the assistant suggested the support
   * team. 'handoff': the visitor asked for a person.
   */
  onEscalate?(reason: EscalationReason): void;
  /** Sent while a support ticket is being set up in the chat. */
  onTicket?(ticket: TicketEvent): void;
  onDone?(): void;
}

export class ChatRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** POSTs a chat request and dispatches the SSE events as they stream in. */
export async function streamChat(
  url: string,
  body: unknown,
  handlers: StreamHandlers,
  init: {
    signal?: AbortSignal;
    headers?: Record<string, string>;
    credentials?: RequestCredentials;
  } = {},
): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...init.headers },
    body: JSON.stringify(body),
    credentials: init.credentials ?? 'omit',
    ...(init.signal ? { signal: init.signal } : {}),
  });
  if (!res.ok || !res.body) {
    let message =
      res.status === 429
        ? 'You are sending messages too quickly. Please wait a moment.'
        : 'The assistant is unavailable right now.';
    try {
      const err = (await res.json()) as { error?: { message?: string } };
      if (err.error?.message && res.status < 500) message = err.error.message;
    } catch {
      /* keep default */
    }
    throw new ChatRequestError(res.status, message);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (const msg of parser.push(decoder.decode(value, { stream: true }))) {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(msg.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (msg.event === 'token' && typeof data.text === 'string') handlers.onToken(data.text);
      else if (msg.event === 'sources' && Array.isArray(data.sources))
        handlers.onSources?.(data.sources as ChatSource[]);
      else if (msg.event === 'error')
        handlers.onError?.(String(data.message ?? 'Something went wrong.'));
      else if (
        msg.event === 'escalate' &&
        ESCALATION_REASONS.includes(data.reason as EscalationReason)
      )
        handlers.onEscalate?.(data.reason as EscalationReason);
      else if (msg.event === 'ticket' && (data.state === 'pending' || data.state === 'created'))
        handlers.onTicket?.({
          state: data.state,
          ...(typeof data.reference === 'string' ? { reference: data.reference } : {}),
        });
      else if (msg.event === 'done') handlers.onDone?.();
    }
  }
}
