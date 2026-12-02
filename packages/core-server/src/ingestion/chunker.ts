export interface ChunkOptions {
  chunkSize: number;
  overlap: number;
}

const SEPARATORS = ['\n\n', '\n', '. ', '? ', '! ', '; ', ', ', ' ', ''];

/** Normalises line endings and excess whitespace so chunk boundaries are stable. */
export function normaliseText(text: string): string {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Splits text into pieces no longer than `size`, preferring the coarsest separator available
 * (paragraph, line, sentence, word, then characters). Separators stay attached to the
 * preceding piece so no text is lost.
 */
function splitRecursive(text: string, size: number, separators: string[]): string[] {
  if (text.length <= size) return [text];
  const sepIndex = separators.findIndex((s) => s === '' || text.includes(s));
  const sep = separators[sepIndex] ?? '';
  const rest = separators.slice(sepIndex + 1);
  if (sep === '') {
    const out: string[] = [];
    for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
    return out;
  }
  const parts = text.split(sep);
  const pieces: string[] = [];
  parts.forEach((part, i) => {
    const withSep = i < parts.length - 1 ? part + sep : part;
    if (!withSep) return;
    if (withSep.length <= size) pieces.push(withSep);
    else pieces.push(...splitRecursive(withSep, size, rest));
  });
  return pieces;
}

/** Takes up to `overlap` trailing characters, starting at a word boundary where possible. */
function tail(text: string, overlap: number): string {
  if (overlap <= 0 || text.length === 0) return '';
  if (text.length <= overlap) return text;
  const slice = text.slice(text.length - overlap);
  const boundary = slice.search(/\s\S/);
  return boundary >= 0 && boundary < slice.length - 1 ? slice.slice(boundary + 1) : slice;
}

/**
 * Recursive character text splitter. Guarantees every chunk is at most `chunkSize` characters
 * and that consecutive chunks share up to `overlap` characters of context.
 */
export function chunkText(input: string, { chunkSize, overlap }: ChunkOptions): string[] {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0)
    throw new RangeError('chunkSize must be a positive integer');
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= chunkSize) {
    throw new RangeError('overlap must be a non-negative integer smaller than chunkSize');
  }
  const text = normaliseText(input);
  if (!text) return [];

  const pieces = splitRecursive(text, chunkSize, SEPARATORS);
  const chunks: string[] = [];
  let current = '';
  let currentHasNew = false;

  for (const piece of pieces) {
    if (current.length + piece.length <= chunkSize) {
      current += piece;
      currentHasNew = true;
      continue;
    }
    if (currentHasNew && current.trim()) chunks.push(current.trim());
    let carry = tail(current, overlap);
    if (carry.length + piece.length > chunkSize)
      carry = carry.slice(carry.length - (chunkSize - piece.length));
    current = carry + piece;
    currentHasNew = true;
  }
  if (currentHasNew && current.trim()) chunks.push(current.trim());
  return chunks;
}
