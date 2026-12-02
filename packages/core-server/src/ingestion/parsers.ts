import { ChatbotError } from '../errors.js';
import type { SupportedFileType } from './file-types.js';

async function parsePdf(data: Buffer): Promise<string> {
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(data) });
  try {
    const result = await parser.getText();
    return result.text;
  } finally {
    await parser.destroy();
  }
}

async function parseDocx(data: Buffer): Promise<string> {
  const mammoth = await import('mammoth');
  const extract =
    mammoth.extractRawText ??
    (mammoth as unknown as { default: typeof mammoth }).default.extractRawText;
  const result = await extract({ buffer: data });
  return result.value;
}

/** Extracts plain text from a validated upload. */
export async function extractText(type: SupportedFileType, data: Buffer): Promise<string> {
  try {
    switch (type) {
      case 'pdf':
        return await parsePdf(data);
      case 'docx':
        return await parseDocx(data);
      case 'txt':
      case 'md':
        return new TextDecoder('utf-8').decode(data);
    }
  } catch (err) {
    throw new ChatbotError(
      422,
      'parse_failed',
      `Could not read the ${type.toUpperCase()} file. It may be corrupt or password protected.`,
      {
        cause: err,
      },
    );
  }
}
