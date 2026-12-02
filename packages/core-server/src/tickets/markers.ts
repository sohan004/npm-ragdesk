/**
 * Signals the model adds to a reply (removed before the visitor sees it):
 * - no_answer: it could not answer yet and is still trying (asking for details, partial help).
 * - stuck: it has run out of ways to help and has just offered a support ticket.
 * - handoff: the visitor asked for a person.
 */
export type EscalationReason = 'no_answer' | 'stuck' | 'handoff';
/** Why a ticket was created. 'manual' means the visitor started from the page's support button. */
export type TicketReason = EscalationReason | 'manual';

export const MARKERS: Record<EscalationReason, string> = {
  no_answer: '[[NO_ANSWER]]',
  stuck: '[[OFFER_TICKET]]',
  handoff: '[[HANDOFF]]',
};

/** The model is still collecting the visitor's details for a ticket. */
export const PENDING_MARKER = '[[TICKET_PENDING]]';
/** The visitor confirmed; followed by a JSON object and closed with "]]". */
export const CREATE_MARKER = '[[CREATE_TICKET';

/** When several markers appear in one reply, the strongest wins. */
const PRIORITY: EscalationReason[] = ['handoff', 'stuck', 'no_answer'];

/**
 * Extra rules appended to the guardrails when tickets are enabled. The model does its best to
 * solve the problem and only offers a support ticket, in its own words, when it is truly stuck.
 * Contact details are asked for only in ticket mode, where `collectRule` replaces this rule.
 */
export const ESCALATION_RULE = `## Support tickets
Try to solve it yourself. Mention support only as below.
If you didn't fully answer, end with exactly one marker (first match wins):
1. User asks for a human or support team (not "who is X?"): offer a ticket. ${MARKERS.handoff}
2. Still can't answer and you already asked a question in this chat, or user says your help failed: say how support can fix their specific issue and offer a ticket, e.g. "Support can update that order's delivery address. Shall I create a ticket?" ${MARKERS.stuck}
3. Can't answer yet or request is vague: don't stop at "I don't have that information"; share anything useful, ask one short question about their situation, don't mention support. Asking isn't answering, so still add the marker, e.g. "I couldn't find anything on gift wrapping. Is it for an existing order?" ${MARKERS.no_answer}
No marker for full answers, greetings, thanks or small talk. Marker goes last and is never mentioned. Never greet mid-chat or ask for name, email or phone.
You can't create tickets or pass on requests yourself: never say a ticket was created, that a request was noted or that support will contact the user. If they ask for a ticket, ask "Shall I create a support ticket?" and add ${MARKERS.handoff}`;

export interface CollectRuleOptions {
  /** The host identified the visitor by email (tickets.identify), so nothing is asked for. */
  signedIn: boolean;
  /** The visitor started from the page's support button, so they already want a ticket. */
  manual?: boolean;
  /** false (tickets.contact is not 'ask'): no contact details are asked for. Default true. */
  askContact?: boolean;
  /**
   * tickets.contact is 'login' and the visitor is not signed in: no ticket can be created. The
   * text is what the assistant tells them (tickets.text.loginRequired).
   */
  loginRequired?: string;
}

/**
 * Sent only while a ticket is being set up (after the assistant offered one, or the visitor used
 * the page's support button). It overrides the support-ticket markers above for these turns.
 */
export function collectRule({
  signedIn,
  manual = false,
  askContact = true,
  loginRequired,
}: CollectRuleOptions): string {
  if (loginRequired !== undefined) {
    return `## Creating a support ticket
The user is not signed in, and a support ticket can only be created for a signed-in user. ${manual ? 'They opened this chat to contact support and their message says what they need help with, so tell' : 'If they want a ticket, tell'} them in one or two short sentences that they need to sign in first, otherwise you can't create a support ticket. You may use these words: "${loginRequired}"
Don't ask for their name, email or phone and don't ask for details. Never write ${CREATE_MARKER} or ${PENDING_MARKER}. If the user says no or asks about something else, help them normally.
Never greet, cite or mention documents or resources when nothing was found. Never say a ticket was created.`;
  }
  // Contact details are asked for only when the host wants them and does not already know them.
  const collect = askContact && !signedIn;
  const fields = collect
    ? '"name":"…","email":"…","phone":"…","subject":"…","summary":"…"'
    : '"subject":"…","summary":"…"';
  const steps = collect
    ? `- You don't have their name and email yet: ask for both in one short message, plus the problem if they haven't said it. ${PENDING_MARKER}
- Something is missing, or the email looks wrong (no "@" or no domain like ".com"): ask only for that. ${PENDING_MARKER}
- You have their name and email and the problem: show each detail exactly as given, add one line about the problem, and ask "Shall I create the ticket?" ${PENDING_MARKER}`
    : `- You don't know their problem yet: ask what they need help with. ${PENDING_MARKER}`;
  const copy = collect
    ? `Copy the details exactly as the user typed them, only from the user's own messages. Add "phone" only if the user gave one. `
    : '';
  const context = [
    signedIn
      ? 'The user is signed in, so the support team already has their contact details: never ask for name, email or phone.\n'
      : !askContact
        ? "The support team doesn't need their contact details: never ask for name, email or phone.\n"
        : '',
    manual
      ? 'The user opened this chat to contact support, so they already agreed to a ticket: never ask whether they want one.\n'
      : '',
  ].join('');
  return `## Creating a support ticket
${context}A support ticket is being set up in this chat. Every reply that still needs something from the user ends with ${PENDING_MARKER}. The problem is whatever the user said they need help with; a short phrase like "my order arrived damaged" is enough, so never ask for more detail. Use the first step that matches:
- The user says no, changes their mind, or asks about something else: help them normally, with no ticket marker.
${steps}
- ${collect ? 'The user confirms your summary' : 'The user agrees and you know their problem'}: reply only "Creating your ticket now." and end with
  ${CREATE_MARKER} {${fields}}]]
  ${copy}subject: at most 10 words. summary: up to 3 sentences on what the user needs, without contact details.
Never greet, cite or mention documents or resources when nothing was found. Never say the ticket was created and never make up a reference number; the system confirms it.`;
}

/** Details the model put in the create marker. Checked again by the server before use. */
export interface TicketRequest {
  name?: string;
  email?: string;
  phone?: string;
  subject: string;
  summary: string;
}

const str = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;

/** Parses the JSON body of a create marker; null when it is not usable. */
export function parseTicketRequest(json: string): TicketRequest | null {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  const summary = str(d.summary, 2000);
  if (!summary) return null;
  const name = str(d.name, 100);
  const email = str(d.email, 254);
  const phone = str(d.phone, 40);
  return {
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    subject: str(d.subject, 150) ?? '',
    summary,
  };
}

const FIXED = [
  ...(Object.entries(MARKERS) as Array<[EscalationReason, string]>),
  ['pending', PENDING_MARKER] as const,
] as Array<[EscalationReason | 'pending', string]>;
const PREFIXES = [...FIXED.map(([, m]) => m), CREATE_MARKER];
/** A create marker longer than this is dropped rather than held back forever. */
const MAX_CREATE = 2000;
/** "[[CREATE_TICKET … }]]", allowing spaces before the closing brackets. */
const CREATE_RE = /\[\[CREATE_TICKET\s*(\{[\s\S]*?\})\s*\]\]/;

/**
 * Removes markers from a streamed answer. Text that could be the start of a marker is held back
 * until it is clear, so a marker split across chunks never reaches the visitor. A create marker
 * is held until its closing "]]".
 */
export class MarkerFilter {
  private pending = '';
  private seen = new Set<EscalationReason | 'pending'>();
  /** Raw JSON of the last create marker, if any. */
  private createJson: string | undefined;
  private createSeen = false;

  /** The strongest escalation marker seen so far, if any. */
  get reason(): EscalationReason | undefined {
    return PRIORITY.find((r) => this.seen.has(r));
  }

  /** True when the model marked the reply as still collecting ticket details. */
  get ticketPending(): boolean {
    return this.seen.has('pending');
  }

  /** The parsed create request; null when a create marker was present but unusable. */
  get ticketRequest(): TicketRequest | null | undefined {
    if (!this.createSeen) return undefined;
    return this.createJson ? parseTicketRequest(this.createJson) : null;
  }

  push(chunk: string): string {
    this.pending += chunk;
    this.strip(false);
    const keep = this.heldBack();
    const out = this.pending.slice(0, this.pending.length - keep);
    this.pending = this.pending.slice(this.pending.length - keep);
    return out;
  }

  /** Returns whatever is still held back once the stream has ended. */
  flush(): string {
    this.strip(true);
    const out = this.pending;
    this.pending = '';
    return out;
  }

  /** Length of the suffix that could still grow into a marker. */
  private heldBack(): number {
    const open = this.pending.indexOf(CREATE_MARKER);
    if (open >= 0) return this.pending.length - open;
    const start = this.pending.lastIndexOf('[[');
    if (start < 0) return this.pending.endsWith('[') ? 1 : 0;
    const tail = this.pending.slice(start);
    return PREFIXES.some((m) => m.startsWith(tail) && tail.length < m.length) ? tail.length : 0;
  }

  private strip(final: boolean): void {
    for (const [reason, marker] of FIXED) {
      if (!this.pending.includes(marker)) continue;
      this.seen.add(reason);
      this.pending = this.pending.split(marker).join('');
    }
    for (;;) {
      const m = CREATE_RE.exec(this.pending);
      if (!m) break;
      this.createSeen = true;
      this.createJson = m[1];
      this.pending = this.pending.slice(0, m.index) + this.pending.slice(m.index + m[0].length);
    }
    // An unclosed create marker that grew too long, or is still open at the end, is dropped.
    const open = this.pending.indexOf(CREATE_MARKER);
    if (open >= 0 && (final || this.pending.length - open > MAX_CREATE)) {
      this.createSeen = true;
      this.createJson = undefined;
      this.pending = this.pending.slice(0, open);
    }
  }
}
