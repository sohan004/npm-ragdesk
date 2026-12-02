/** Error carrying an HTTP status and a message that is safe to show to clients. */
export class ChatbotError extends Error {
  readonly status: number;
  readonly code: string;
  readonly expose: boolean;

  constructor(
    status: number,
    code: string,
    message: string,
    options?: { cause?: unknown; expose?: boolean },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ChatbotError';
    this.status = status;
    this.code = code;
    this.expose = options?.expose ?? status < 500;
  }
}

export class ChatbotConfigError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid chatbot configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ChatbotConfigError';
    this.issues = issues;
  }
}

/**
 * Error text including nested causes, e.g. "fetch failed: connect ECONNREFUSED 127.0.0.1:6333".
 * Network errors from fetch hide the useful detail in `cause`.
 */
export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return typeof err === 'string' ? err : 'Unknown error';
  const parts = [err.message];
  let cause: unknown = err.cause;
  for (let depth = 0; cause instanceof Error && depth < 3; depth++) {
    if (cause.message && !parts.includes(cause.message)) parts.push(cause.message);
    cause = cause.cause;
  }
  return parts.join(': ');
}
