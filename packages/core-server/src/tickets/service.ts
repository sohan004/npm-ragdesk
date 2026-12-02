import type { IncomingMessage } from 'node:http';
import { ChatbotError, errorMessage } from '../errors.js';
import { redactSecrets } from '../security/sanitize.js';
import type { Logger } from '../types.js';
import type { TicketReason, TicketRequest } from './markers.js';

/** Contact details the host already knows for the signed-in visitor. */
export interface TicketIdentity {
  name?: string;
  email?: string;
  phone?: string;
  /** Your own user id, passed through to the ticket. */
  userId?: string;
}

/**
 * What `tickets.onCreate` receives. Plain text only; nothing in it has been rendered as HTML.
 * Name, email and phone were typed by the visitor in the chat (or come from `tickets.identify`);
 * subject and description are the assistant's summary of the conversation.
 */
export interface SupportTicket {
  /**
   * Missing only when `tickets.contact` is not 'ask' and `identify` has no name for the visitor.
   * Then use `userId` or the request passed to `onCreate` to find them.
   */
  name?: string;
  /** Missing only when `tickets.contact` is not 'ask' and `identify` has no email for the visitor. */
  email?: string;
  phone?: string;
  /** From `tickets.identify` when it returned the visitor's details. */
  userId?: string;
  subject: string;
  description: string;
  reason: TicketReason;
  /** Page the visitor was on (origin and path only; query strings are dropped). */
  pageUrl?: string;
  /** ISO 8601 timestamp. */
  createdAt: string;
}

export interface TicketCreateResult {
  /** Shown to the visitor, e.g. "A1234". */
  reference?: string;
}

export type TicketCreateHandler = (
  ticket: SupportTicket,
  req: IncomingMessage,
) => TicketCreateResult | void | Promise<TicketCreateResult | void>;
export type TicketIdentifyHandler = (
  req: IncomingMessage,
) => TicketIdentity | null | undefined | Promise<TicketIdentity | null | undefined>;

/** 6–15 digits, with an optional leading + and spaces, dashes, dots or brackets between them. */
export function isValidPhone(value: string): boolean {
  if (!/^\+?[\d\s\-().]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, '').length;
  return digits >= 6 && digits <= 15;
}

/** Keeps origin and path only, so tokens in query strings or fragments are never forwarded. */
export function cleanPageUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    return `${u.origin}${u.pathname}`.slice(0, 500);
  } catch {
    return undefined;
  }
}

/** Collapses control characters (except newlines and tabs) so text is safe to store anywhere. */
export function plainText(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
}

/** A subject from the visitor's own words when no AI draft is available. */
export function fallbackSubject(description: string): string {
  const firstLine =
    description
      .split('\n')
      .find((l) => l.trim())
      ?.trim() ?? 'Support request';
  return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine;
}

export interface TicketServiceOptions {
  onCreate: TicketCreateHandler;
  identify?: TicketIdentifyHandler;
  timeoutMs: number;
  /** false (tickets.contact is not 'ask'): typed details are ignored; only `identify` supplies them. */
  requireContact: boolean;
}

/** Deliberately simple: something@something.tld, no spaces. The helpdesk does the real check. */
const EMAIL = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[^\s@<>()[\],;:"]{2,}$/;

export interface TicketInput {
  name: string;
  email: string;
  phone?: string;
  subject?: string;
  description: string;
  reason: TicketReason;
  pageUrl?: string;
}

/** What `create` returns: the host's reference and the email the team will reply to, if known. */
export interface TicketCreated extends TicketCreateResult {
  email?: string;
}

/** Lower-case, single-spaced, for comparing what the model copied with what the visitor typed. */
const squash = (v: string) => v.toLowerCase().replace(/\s+/g, ' ').trim();
const digitsOf = (v: string) => v.replace(/\D/g, '');

/**
 * Checks that the contact details in the assistant's create request were typed by the visitor in
 * their own messages, so the model can never invent, alter or inject an address.
 */
export function detailsWereTyped(request: TicketRequest, userText: string): boolean {
  const typed = squash(userText);
  if (!request.name || !typed.includes(squash(request.name))) return false;
  if (!request.email || !typed.includes(squash(request.email))) return false;
  if (request.phone && !digitsOf(userText).includes(digitsOf(request.phone))) return false;
  return true;
}

/**
 * Fills in `tickets.text.created`. A missing reference drops the placeholder (and the space before
 * it); a missing email drops every sentence that contains {email}. If nothing is left, a plain
 * English line is used.
 */
export function renderCreatedText(
  template: string,
  parts: { reference?: string | undefined; email?: string | undefined },
): string {
  let text = template;
  if (parts.email) {
    text = text.replaceAll('{email}', parts.email);
  } else {
    text = text
      .split(/(?<=[.!?])\s+/)
      .filter((sentence) => !sentence.includes('{email}'))
      .join(' ');
  }
  text = parts.reference
    ? text.replaceAll('{reference}', parts.reference)
    : text.replace(/\s?\{reference\}/g, '');
  return text.trim() || 'Your ticket has been created.';
}

export class TicketService {
  constructor(
    private readonly options: TicketServiceOptions,
    private readonly logger: Logger,
  ) {}

  /** Details the host knows for this visitor. Errors are logged and treated as "unknown". */
  async identify(req: IncomingMessage): Promise<TicketIdentity | undefined> {
    return (await this.lookup(req)).identity;
  }

  /**
   * Like `identify`, but also says whether `tickets.identify` failed (threw), so a failure of the
   * host's own sign-in service is not mistaken for a visitor who is signed out.
   */
  async lookup(req: IncomingMessage): Promise<{ identity?: TicketIdentity; failed: boolean }> {
    if (!this.options.identify) return { failed: false };
    try {
      const who = await this.options.identify(req);
      if (!who) return { failed: false };
      const out: TicketIdentity = {};
      for (const key of ['name', 'email', 'phone', 'userId'] as const) {
        const v = who[key];
        if (typeof v === 'string' && v.trim()) out[key] = plainText(v).slice(0, 254);
      }
      return { identity: out, failed: false };
    } catch (err) {
      this.logger.error('tickets.identify threw an error', {
        error: redactSecrets(errorMessage(err)),
      });
      return { failed: true };
    }
  }

  /**
   * Builds the ticket (identity wins over typed details) and hands it to `onCreate`. Pass
   * `known` when `identify` already ran for this request.
   */
  async create(
    input: TicketInput,
    req: IncomingMessage,
    known?: TicketIdentity,
  ): Promise<TicketCreated> {
    const who = known ?? (await this.identify(req));
    const verified = Boolean(who?.email);
    const invalid = (message: string) =>
      new ChatbotError(400, 'invalid_request', message, { expose: true });

    // Without requireContact nothing typed is trusted or used: the model was never asked for it.
    const strict = this.options.requireContact;
    const name = (
      strict ? (verified && who?.name) || plainText(input.name) : (who?.name ?? '')
    ).slice(0, 100);
    const email = (
      strict ? (verified && who?.email) || plainText(input.email) : (who?.email ?? '')
    ).slice(0, 254);
    if (strict && !name) throw invalid('name is required');
    if ((strict || email) && !EMAIL.test(email)) throw invalid('email is invalid');
    const description = plainText(input.description);
    if (!description) throw invalid('description is required');

    const typedPhone = strict && input.phone ? plainText(input.phone) : '';
    if (typedPhone && !isValidPhone(typedPhone)) throw invalid('phone is invalid');
    const phone = who?.phone || typedPhone || undefined;

    const ticket: SupportTicket = {
      ...(name ? { name } : {}),
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
      ...(who?.userId ? { userId: who.userId } : {}),
      subject: plainText(input.subject ?? '') || fallbackSubject(description),
      description,
      reason: input.reason,
      ...(cleanPageUrl(input.pageUrl) ? { pageUrl: cleanPageUrl(input.pageUrl) } : {}),
      createdAt: new Date().toISOString(),
    };

    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve(this.options.onCreate(ticket, req)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`onCreate did not finish within ${this.options.timeoutMs} ms`)),
            this.options.timeoutMs,
          );
        }),
      ]);
      const reference =
        result && typeof result.reference === 'string' && result.reference.trim()
          ? plainText(result.reference).slice(0, 100)
          : undefined;
      this.logger.info('Support ticket created', { reason: ticket.reason });
      return {
        ...(reference ? { reference } : {}),
        ...(email ? { email } : {}),
      };
    } catch (err) {
      // Only the error message is logged, never the visitor's details.
      this.logger.error('tickets.onCreate failed', { error: redactSecrets(errorMessage(err)) });
      throw new ChatbotError(502, 'ticket_failed', 'The ticket could not be created.', {
        expose: true,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
