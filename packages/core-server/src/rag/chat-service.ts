import { redactSecrets } from '../security/sanitize.js';
import {
  collectRule,
  ESCALATION_RULE,
  MarkerFilter,
  type EscalationReason,
  type TicketRequest,
} from '../tickets/markers.js';
import type { ChatModelAdapter, ChatTurn, ChatUsage, Logger } from '../types.js';
import { buildContext, buildSystemPrompt, withReferenceMaterial, type Citation } from './prompt.js';
import type { DualSourceRetriever } from './retriever.js';

export type ChatEvent =
  | { type: 'sources'; sources: Citation[] }
  | { type: 'token'; text: string }
  /** The assistant could not answer or the visitor asked for a person: offer a support ticket. */
  | { type: 'escalate'; reason: EscalationReason }
  /** Ticket mode: the assistant is still collecting the visitor's details. */
  | { type: 'ticket_pending' }
  /** Ticket mode: the visitor confirmed. null when the request was unusable. */
  | { type: 'create_ticket'; request: TicketRequest | null }
  | { type: 'done' }
  | { type: 'error'; message: string };

export interface ChatInput {
  message: string;
  history: ChatTurn[];
  signal?: AbortSignal;
  /** Set while a support ticket is being set up in this chat (tickets must be enabled). */
  ticket?: {
    /** `identify` returned an email, so contact details are known. */
    signedIn: boolean;
    /** `identify` returned an email or userId. Only checked when `tickets.contact` is 'login'. */
    loggedIn?: boolean;
    manual: boolean;
  };
}

export interface ChatServiceOptions {
  systemPrompt?: string;
  maxContextChars: number;
  /** Ask the model to flag answers it cannot give (support tickets on, with autoOffer). */
  escalation?: boolean;
  /** Tickets are enabled; ticket mode is allowed and uses this phone rule. */
  tickets?: {
    /** tickets.contact is 'ask': ask for name and email before creating a ticket. */
    askContact: boolean;
    /** tickets.contact is 'login': what to tell a visitor who is not signed in. */
    loginRequired?: string;
  };
  /** Receives the token counts of every model call (no message text). Errors are logged only. */
  onUsage?: (usage: ChatUsage) => unknown;
}

/** An inline source citation such as [1] or [1, 2]. */
const CITATION = /\[\d+(?:\s*,\s*\d+)*\]/;

/** Shown when the model replied with nothing but an escalation marker. */
const NO_ANSWER_TEXT = "Sorry, I don't have information about that.";

/**
 * Providers require a conversation that starts with a user turn and alternates roles.
 * Consecutive turns with the same role are merged and empty turns dropped.
 */
export function normaliseHistory(history: ChatTurn[], message: string): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (const t of [...history, { role: 'user' as const, content: message }]) {
    const content = t.content.trim();
    if (!content) continue;
    const last = turns[turns.length - 1];
    if (last && last.role === t.role) last.content = `${last.content}\n\n${content}`;
    else turns.push({ role: t.role, content });
  }
  while (turns[0]?.role === 'assistant') turns.shift();
  return turns;
}

export class ChatService {
  constructor(
    private readonly chat: ChatModelAdapter,
    private readonly retriever: DualSourceRetriever,
    private readonly options: ChatServiceOptions,
    private readonly logger: Logger,
  ) {}

  get model(): ChatModelAdapter {
    return this.chat;
  }

  private recordUsage(usage: ChatUsage): void {
    this.logger.debug('LLM usage', { ...usage });
    const failed = (err: unknown) =>
      this.logger.warn('llm.onUsage threw an error', {
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    try {
      // The hook may be async (e.g. it writes to a database); a rejection must not crash Node.
      const result: unknown = this.options.onUsage?.(usage);
      if (result instanceof Promise) result.catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  /** Retrieves context, then streams the grounded answer. Errors are emitted as events. */
  async *answer(input: ChatInput): AsyncGenerator<ChatEvent> {
    try {
      const { hits } = await this.retriever.retrieve(input.message);
      const { context, citations } = buildContext(hits, this.options.maxContextChars);
      yield { type: 'sources', sources: citations };

      // In ticket mode only the collection steps are sent: the offer has already been made.
      const tickets = this.options.tickets;
      const ticketMode = tickets && input.ticket ? input.ticket : undefined;
      const mustLogIn = tickets?.loginRequired !== undefined && !ticketMode?.loggedIn;
      const rules = ticketMode
        ? [
            collectRule({
              signedIn: ticketMode.signedIn,
              manual: ticketMode.manual,
              askContact: tickets!.askContact,
              ...(mustLogIn ? { loginRequired: tickets!.loginRequired! } : {}),
            }),
          ]
        : this.options.escalation
          ? [ESCALATION_RULE]
          : [];
      // The system prompt is the same on every request so providers can cache it; the retrieved
      // reference material changes per question, so it goes into the visitor's last message.
      const system = buildSystemPrompt(this.options.systemPrompt, rules);
      const messages = normaliseHistory(input.history, input.message).map((t, i, all) =>
        i === all.length - 1 && t.role === 'user'
          ? { role: t.role, content: withReferenceMaterial(context, t.content) }
          : t,
      );
      // Markers are removed even when escalation is off, in case the model copies one from history.
      const filter = new MarkerFilter();
      let emitted = false;
      let answer = '';
      for await (const raw of this.chat.streamChat({
        system,
        messages,
        ...(input.signal ? { signal: input.signal } : {}),
        onUsage: (usage) => this.recordUsage(usage),
      })) {
        if (input.signal?.aborted) return;
        const text = raw ? filter.push(raw) : '';
        if (!text) continue;
        emitted = true;
        answer += text;
        yield { type: 'token', text };
      }
      const rest = filter.flush();
      if (rest.trim()) {
        emitted = true;
        answer += rest;
        yield { type: 'token', text: rest };
      }
      // A reply to "talk to a person" never needs a source, so a cited reply marked as handoff is
      // an answered question the model misread (e.g. "who is X?"). 'stuck' and 'no_answer' may
      // cite the partial help they give, so they are kept.
      const misreadHandoff = filter.reason === 'handoff' && CITATION.test(answer);
      const reason =
        this.options.escalation && !ticketMode && !misreadHandoff ? filter.reason : undefined;
      // Ticket markers count only in ticket mode, so a normal chat can never create a ticket.
      const request = ticketMode ? filter.ticketRequest : undefined;
      const ticketEvent: ChatEvent | undefined =
        request !== undefined
          ? { type: 'create_ticket', request }
          : ticketMode && filter.ticketPending
            ? { type: 'ticket_pending' }
            : undefined;
      if (!emitted && reason && !input.signal?.aborted) {
        emitted = true;
        yield { type: 'token', text: NO_ANSWER_TEXT };
      }
      // A bare create marker is fine: the server adds the confirmation line.
      if (!emitted && ticketEvent?.type === 'create_ticket') emitted = true;
      if (!emitted && !input.signal?.aborted) {
        this.logger.warn('The model returned an empty response', { model: this.chat.model });
        yield {
          type: 'error',
          message: "Sorry, I couldn't generate an answer just now. Please try again.",
        };
        return;
      }
      if (input.signal?.aborted) return;
      if (reason) yield { type: 'escalate', reason };
      if (ticketEvent) yield ticketEvent;
      yield { type: 'done' };
    } catch (err) {
      if (input.signal?.aborted) return;
      this.logger.error('Chat request failed', {
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
      yield {
        type: 'error',
        message: 'Sorry, something went wrong while generating a response. Please try again.',
      };
    }
  }
}
