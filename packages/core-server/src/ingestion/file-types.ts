import { ChatbotError } from '../errors.js';

export type SupportedFileType = 'pdf' | 'docx' | 'txt' | 'md';

const EXTENSIONS: Record<string, SupportedFileType> = {
  pdf: 'pdf',
  docx: 'docx',
  txt: 'txt',
  text: 'txt',
  md: 'md',
  markdown: 'md',
};

/** Declared MIME types we accept per type. Browsers are inconsistent, so octet-stream is tolerated. */
const MIME_TYPES: Record<SupportedFileType, string[]> = {
  pdf: ['application/pdf', 'application/x-pdf'],
  docx: [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/zip',
  ],
  txt: ['text/plain'],
  md: ['text/markdown', 'text/x-markdown', 'text/plain'],
};
const GENERIC_MIME = ['application/octet-stream', ''];

export const ACCEPTED_EXTENSIONS = Object.keys(EXTENSIONS).map((e) => `.${e}`);

export function detectFileType(fileName: string): SupportedFileType | null {
  const ext = /\.([A-Za-z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase();
  return ext ? (EXTENSIONS[ext] ?? null) : null;
}

/**
 * Validates an upload by extension, declared MIME type and content signature (magic bytes).
 * The declared MIME type alone is client controlled and is never trusted on its own.
 */
export function validateFile(fileName: string, mimeType: string, data: Buffer): SupportedFileType {
  const type = detectFileType(fileName);
  if (!type) {
    throw new ChatbotError(
      415,
      'unsupported_file_type',
      'Unsupported file type. Allowed: PDF, DOCX, TXT, MD.',
    );
  }
  const mime = (mimeType || '').split(';')[0]!.trim().toLowerCase();
  if (!GENERIC_MIME.includes(mime) && !MIME_TYPES[type].includes(mime)) {
    throw new ChatbotError(
      415,
      'mime_mismatch',
      `File content type "${mime}" does not match a .${type} file.`,
    );
  }
  if (data.length === 0) throw new ChatbotError(400, 'empty_file', 'The uploaded file is empty.');

  switch (type) {
    case 'pdf':
      if (!data.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
        throw new ChatbotError(415, 'invalid_signature', 'The file is not a valid PDF.');
      }
      break;
    case 'docx':
      if (
        !(data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04) ||
        !data.includes(Buffer.from('word/'))
      ) {
        throw new ChatbotError(415, 'invalid_signature', 'The file is not a valid DOCX document.');
      }
      break;
    case 'txt':
    case 'md':
      if (data.includes(0))
        throw new ChatbotError(
          415,
          'invalid_signature',
          'Text files must not contain binary data.',
        );
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(data);
      } catch {
        throw new ChatbotError(415, 'invalid_encoding', 'Text files must be UTF-8 encoded.');
      }
      break;
  }
  return type;
}
