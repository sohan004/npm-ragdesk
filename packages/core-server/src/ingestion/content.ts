import { z } from 'zod';
import { ChatbotError } from '../errors.js';
import { chunkText } from './chunker.js';
import { detectFileType, type SupportedFileType } from './file-types.js';

/**
 * Content a client extracted from a file itself, so the file never reaches the server.
 * The server cannot check a file signature here: everything below treats the content as untrusted.
 */

export type TableFileType = 'csv' | 'xlsx' | 'sql';

const TABLE_EXTENSIONS: Record<string, TableFileType> = { csv: 'csv', xlsx: 'xlsx', sql: 'sql' };
export const TABLE_ACCEPTED_EXTENSIONS = Object.keys(TABLE_EXTENSIONS).map((e) => `.${e}`);

export const MAX_TABLE_COLUMNS = 500;
const MAX_SHEETS = 100;

const fileName = z.string().trim().min(1, 'fileName is required.').max(255);

export const textContentBody = z.object({
  fileName,
  text: z.string(),
});
export type TextContent = z.infer<typeof textContentBody>;

const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const tableContentBody = z.object({
  fileName,
  sheets: z
    .array(
      z.object({
        name: z.string().max(200).default(''),
        columns: z.array(cell).max(MAX_TABLE_COLUMNS, `At most ${MAX_TABLE_COLUMNS} columns.`),
        rows: z.array(
          z.array(cell).max(MAX_TABLE_COLUMNS, `At most ${MAX_TABLE_COLUMNS} columns.`),
        ),
      }),
    )
    .min(1, 'At least one sheet is required.')
    .max(MAX_SHEETS, `At most ${MAX_SHEETS} sheets.`),
});
export type TableContent = z.infer<typeof tableContentBody>;
type Cell = z.infer<typeof cell>;

/** Parses a request body against a schema, as a 400 with the first problem found. */
export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? ` (${issue.path.join('.')})` : '';
    throw new ChatbotError(
      400,
      'invalid_request',
      `${issue?.message ?? 'Invalid request body.'}${where}`,
    );
  }
  return result.data;
}

export function textFileType(name: string): SupportedFileType {
  const type = detectFileType(name);
  if (!type) {
    throw new ChatbotError(
      415,
      'unsupported_file_type',
      'Unsupported file type. Allowed: PDF, DOCX, TXT, MD.',
    );
  }
  return type;
}

export function tableFileType(name: string): TableFileType {
  const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
  const type = ext ? TABLE_EXTENSIONS[ext] : undefined;
  if (!type)
    throw new ChatbotError(
      415,
      'unsupported_file_type',
      'Unsupported file type. Allowed: CSV, XLSX, SQL.',
    );
  return type;
}

// C0/C1 control characters except tab and newline, and UTF-16 halves without their pair
// (JSON can carry them; embedding APIs reject them).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Removes characters that are never meaningful in extracted text. Keeps tabs and line breaks. */
export function cleanText(text: string): string {
  return text.replace(CONTROL, '').replace(LONE_SURROGATE, '�');
}

/** One cell as a single line of text; empty cells give ''. */
function cellText(value: Cell): string {
  if (value === null) return '';
  return cleanText(String(value)).replace(/\s+/g, ' ').trim();
}

export interface TableChunkOptions {
  chunkSize: number;
  maxRows: number;
}

/**
 * Turns sheets into chunks that never split a row from its column names.
 * Each row becomes `Row N: Column: value | Column: value` (empty cells left out), N counting
 * data rows from 1 below the header. Rows are packed into chunks of at most `chunkSize`
 * characters under a `Sheet: name` line; a row too long for one chunk is split, and every
 * piece keeps the sheet line and row number.
 */
export function tableToChunks(sheets: TableContent['sheets'], opts: TableChunkOptions): string[] {
  const totalRows = sheets.reduce((n, s) => n + s.rows.length, 0);
  if (totalRows > opts.maxRows) {
    throw new ChatbotError(
      413,
      'too_many_rows',
      `The table has ${totalRows} rows; the limit is ${opts.maxRows}.`,
    );
  }

  const chunks: string[] = [];
  sheets.forEach((sheet, sheetIndex) => {
    const sheetName = cellText(sheet.name) || `Sheet ${sheetIndex + 1}`;
    // Keep the heading short so a row always has room in a chunk.
    const heading = `Sheet: ${sheetName.slice(0, Math.floor(opts.chunkSize / 4))}`;
    const room = opts.chunkSize - heading.length - 1;
    const columns = sheet.columns.map(cellText);
    const columnName = (i: number) => columns[i] || `Column ${i + 1}`;

    let current = '';
    const flush = () => {
      if (current) chunks.push(`${heading}\n${current}`);
      current = '';
    };

    sheet.rows.forEach((row, rowIndex) => {
      const fields = row
        .map((value, i) => {
          const text = cellText(value);
          return text ? `${columnName(i)}: ${text}` : '';
        })
        .filter(Boolean);
      if (fields.length === 0) return;
      const line = `Row ${rowIndex + 1}: ${fields.join(' | ')}`;

      if (line.length > room) {
        flush();
        const label = `Row ${rowIndex + 1} (continued): `;
        const pieces = chunkText(line, { chunkSize: room - label.length, overlap: 0 });
        pieces.forEach((piece, i) => chunks.push(`${heading}\n${i === 0 ? '' : label}${piece}`));
        return;
      }
      if (current && current.length + 1 + line.length > room) flush();
      current = current ? `${current}\n${line}` : line;
    });
    flush();
  });
  return chunks;
}
