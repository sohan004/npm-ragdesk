import type { Cell, Sheet } from './parse';

export interface SheetSelection {
  include: boolean;
  columns: boolean[];
}

const SENSITIVE =
  /password|passwd|passcode|passphrase|secret|token|hash|salt|api_?key|private_?key|credential|session|(^|[^a-z])(pass|pwd|otp|totp|mfa|2fa|pin|cvv|cvc)($|[^a-z])/i;

export function isSensitiveName(name: Cell): boolean {
  return typeof name === 'string' && SENSITIVE.test(name);
}

export const columnLabel = (name: Cell, index: number) =>
  name === null || String(name).trim() === '' ? `Column ${index + 1}` : String(name);

export function defaultSelection(sheets: Sheet[]): SheetSelection[] {
  return sheets.map((sheet) => ({
    include: !isSensitiveName(sheet.name),
    columns: sheet.columns.map((c) => !isSensitiveName(c)),
  }));
}

const hasData = (c: Cell | undefined) =>
  c !== null && c !== undefined && !(typeof c === 'string' && c.trim() === '');

export function applySelection(sheets: Sheet[], selection: SheetSelection[]): Sheet[] {
  const out: Sheet[] = [];
  sheets.forEach((sheet, i) => {
    const sel = selection[i];
    if (!sel?.include) return;
    const keep = (_: Cell, j: number) => sel.columns[j] ?? true;
    const rows = sheet.rows.map((row) => row.filter(keep)).filter((row) => row.some(hasData));
    if (rows.length) out.push({ name: sheet.name, columns: sheet.columns.filter(keep), rows });
  });
  return out;
}
