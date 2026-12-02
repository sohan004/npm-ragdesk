const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** docIds are server-generated UUIDs. Validating them also keeps filter expressions injection-free. */
export function isValidDocId(value: string): boolean {
  return UUID_RE.test(value);
}

/**
 * Produces a display-safe file name: no path components, control characters or characters
 * that are unsafe in file systems or markup. Clients must still escape it when rendering.
 */
export function sanitizeFileName(input: string, fallbackExt = 'txt'): string {
  const base = input.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f<>:"|?*`]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .trim();
  const limited = cleaned.length > 200 ? cleaned.slice(cleaned.length - 200) : cleaned;
  return limited || `document.${fallbackExt}`;
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, '[redacted]'],
  [/sk-[A-Za-z0-9_-]{12,}/g, '[redacted]'],
  [/AKIA[0-9A-Z]{16}/g, '[redacted]'],
  [/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[redacted]@'],
  [
    /\b(api[-_]?key|token|password|secret|authorization)(\s*[:=]\s*|"\s*:\s*")[^\s"',;]+/gi,
    '$1$2[redacted]',
  ],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [redacted]'],
];

/** Removes things that look like credentials from error text before it is logged or returned. */
export function redactSecrets(text: string, maxLength = 300): string {
  let out = text;
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out.length > maxLength ? `${out.slice(0, maxLength)}…` : out;
}
