import type { EscalationReason, TicketEvent } from './sse.js';

/** Why a ticket is being set up. 'manual' means the visitor used the page's support button. */
export type TicketReason = EscalationReason | 'manual';

export interface TicketWidgetConfig {
  /** The assistant offers a ticket itself when it is stuck or the visitor asks for a person. */
  autoOffer: boolean;
  /** The first message when the visitor uses the page's support button. */
  text: { start: string };
}

/**
 * Set while a support ticket is being set up in the chat. The assistant asks for the visitor's
 * details in the conversation; the widget only tells the server that ticket mode is on.
 */
export interface TicketMode {
  reason: TicketReason;
}

/**
 * Ticket mode after a reply:
 * - a ticket was created → off;
 * - the assistant is still collecting details → unchanged;
 * - the assistant offered a ticket ('stuck') or the visitor asked for a person ('handoff') → on;
 * - anything else (the visitor said no or moved on) → off.
 */
export function nextTicketMode(
  current: TicketMode | null,
  reply: { escalation?: EscalationReason; ticket?: TicketEvent },
  autoOffer: boolean,
): TicketMode | null {
  if (reply.ticket?.state === 'created') return null;
  if (reply.ticket?.state === 'pending' && current) return current;
  if (autoOffer && (reply.escalation === 'stuck' || reply.escalation === 'handoff'))
    return { reason: reply.escalation };
  return null;
}

/** "sam.lee@example.com" → "s•••@example.com". */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return email;
  return `${email[0]}•••${email.slice(at)}`;
}

const EMAILS = /[^\s@<>()[\],;:"'`]+@[^\s@<>()[\],;:"'`]+\.[a-z]{2,}/gi;

/**
 * Masks the email addresses the visitor typed, wherever they appear in the conversation. Used once
 * a ticket exists, so the address is neither kept in the browser nor sent to the model again with
 * later messages. Other addresses (e.g. a support address from an answer) are left alone.
 */
export function maskVisitorEmails(messages: Array<{ role: string; content: string }>): void {
  const typed = new Set(
    messages
      .filter((m) => m.role === 'user')
      .flatMap((m) => m.content.match(EMAILS) ?? [])
      .map((e) => e.toLowerCase()),
  );
  if (!typed.size) return;
  for (const m of messages) {
    m.content = m.content.replace(EMAILS, (email) =>
      typed.has(email.toLowerCase()) ? maskEmail(email) : email,
    );
  }
}
