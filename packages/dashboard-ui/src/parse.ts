/**
 * Reads files in the browser so only their text or rows are sent to the server, never the file.
 * Each parser is loaded only when a file of its type is first dropped, to keep the dashboard small.
 */

export type Cell = string | number | boolean | null;

export interface Sheet {
  name: string;
  columns: Cell[];
  rows: Cell[][];
}

export type ParsedFile =
  | { kind: 'text'; fileName: string; text: string }
  | { kind: 'table'; fileName: string; sheets: Sheet[] };

/** Extensions this module can read. */
export const PARSEABLE_EXTENSIONS = [
  '.pdf',
  '.docx',
  '.txt',
  '.text',
  '.md',
  '.markdown',
  '.csv',
  '.xlsx',
  '.sql',
];

export class ParseError extends Error {}

export function extensionOf(name: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1];
  return ext ? `.${ext.toLowerCase()}` : '';
}

export async function parseFile(file: File): Promise<ParsedFile> {
  const ext = extensionOf(file.name);
  switch (ext) {
    case '.pdf':
      return { kind: 'text', fileName: file.name, text: await readPdf(file) };
    case '.docx':
      return { kind: 'text', fileName: file.name, text: await readDocx(file) };
    case '.txt':
    case '.text':
    case '.md':
    case '.markdown':
      return { kind: 'text', fileName: file.name, text: await readUtf8(file) };
    case '.csv':
      return { kind: 'table', fileName: file.name, sheets: await readCsv(file) };
    case '.xlsx':
      return { kind: 'table', fileName: file.name, sheets: await readXlsx(file) };
    case '.sql':
      return { kind: 'table', fileName: file.name, sheets: await readSql(file) };
    default:
      throw new ParseError('Unsupported file type');
  }
}

async function readUtf8(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.includes(0)) throw new ParseError('Text files must not contain binary data.');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ParseError('Text files must be UTF-8 encoded.');
  }
}

async function readPdf(file: File): Promise<string> {
  const pdfjs = await import('pdfjs-dist');
  const { default: workerUrl } = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
  try {
    const doc = await task.promise;
    const pages: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if (!('str' in item)) continue;
        text += item.str + (item.hasEOL ? '\n' : '');
      }
      pages.push(text);
      page.cleanup();
    }
    return pages.join('\n\n');
  } catch (err) {
    if ((err as { name?: string }).name === 'PasswordException')
      throw new ParseError('This PDF is password protected.');
    throw new ParseError('Could not read the PDF file. It may be corrupt.');
  } finally {
    await task.destroy();
  }
}

async function readDocx(file: File): Promise<string> {
  const mammoth = await import('mammoth');
  const extract = mammoth.extractRawText ?? mammoth.default.extractRawText;
  try {
    return (await extract({ arrayBuffer: await file.arrayBuffer() })).value;
  } catch {
    throw new ParseError('Could not read the DOCX file. It may be corrupt.');
  }
}

async function readCsv(file: File): Promise<Sheet[]> {
  const { default: Papa } = await import('papaparse');
  // Values stay strings (dynamicTyping off) so codes like 007 keep their leading zeros.
  const result = Papa.parse<string[]>(await readUtf8(file), { skipEmptyLines: 'greedy' });
  const fatal = result.errors.find((e) => e.type === 'Quotes');
  if (fatal) throw new ParseError(`CSV row ${(fatal.row ?? 0) + 1}: ${fatal.message}`);
  return toSheets([{ name: '', data: result.data }]);
}

async function readXlsx(file: File): Promise<Sheet[]> {
  const { default: readXlsxFile } = await import('read-excel-file/browser');
  let sheets;
  try {
    sheets = await readXlsxFile(file);
  } catch {
    throw new ParseError('Could not read the XLSX file. It may be corrupt or password protected.');
  }
  return toSheets(
    sheets.map((s) => ({ name: s.sheet, data: s.data.map((row) => row.map(fromExcel)) })),
  );
}

async function readSql(file: File): Promise<Sheet[]> {
  const { parseSqlDump } = await import('./sql');
  return parseSqlDump(await readUtf8(file));
}

function fromExcel(value: string | number | boolean | Date | null): Cell {
  if (!(value instanceof Date)) return value;
  if (Number.isNaN(value.getTime())) return null;
  const iso = value.toISOString();
  // Excel stores plain dates as midnight: show those without a time.
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.replace('.000Z', 'Z');
}

const isEmpty = (c: Cell) => c === null || (typeof c === 'string' && c.trim() === '');

/** The first row with data in each sheet is its header. Sheets with no rows below it are dropped. */
export function toSheets(raw: Array<{ name: string; data: Cell[][] }>): Sheet[] {
  const sheets: Sheet[] = [];
  for (const { name, data } of raw) {
    const start = data.findIndex((row) => row.some((c) => !isEmpty(c)));
    if (start < 0) continue;
    const rows = data.slice(start + 1).filter((row) => row.some((c) => !isEmpty(c)));
    if (rows.length === 0) continue;
    sheets.push({ name, columns: data[start]!, rows });
  }
  if (sheets.length === 0) throw new ParseError('No rows with data were found in this table.');
  return sheets;
}
