import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { extensionOf, parseFile, ParseError, toSheets } from '../src/parse';

// DOCX and PDF need the browser builds of mammoth and pdf.js, so they are checked in a real
// browser instead (see the pull request notes).

/** Builds a stored (uncompressed) ZIP from file names and contents. */
function zip(files: Record<string, string>): Uint8Array<ArrayBuffer> {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    local.push(header, nameBuf, data);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);
    offset += header.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  const out = Buffer.concat([...local, centralBuf, end]);
  return new Uint8Array(
    out.buffer.slice(out.byteOffset, out.byteOffset + out.length) as ArrayBuffer,
  );
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A minimal XLSX: one worksheet per entry, strings inline, numbers as numbers. */
function makeXlsx(sheets: Record<string, Array<Array<string | number>>>): Uint8Array<ArrayBuffer> {
  const names = Object.keys(sheets);
  const col = (i: number) => String.fromCharCode(65 + i);
  const files: Record<string, string> = {
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${names
      .map(
        (_, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join('')}</Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names
      .map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
      .join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
      )
      .join('')}</Relationships>`,
  };
  names.forEach((name, i) => {
    const rows = sheets[name]!.map(
      (row, r) =>
        `<row r="${r + 1}">${row
          .map((v, c) =>
            typeof v === 'number'
              ? `<c r="${col(c)}${r + 1}"><v>${v}</v></c>`
              : `<c r="${col(c)}${r + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`,
          )
          .join('')}</row>`,
    ).join('');
    files[`xl/worksheets/sheet${i + 1}.xml`] =
      `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
  });
  return zip(files);
}

const file = (parts: BlobPart[], name: string) => new File(parts, name);

describe('parseFile', () => {
  it('reads CSV as strings, keeping leading zeros, quoted commas and the header row', async () => {
    const csv = 'Code,Name,Note\r\n007,"Kettle, steel",\r\n\r\n010,Toaster,"two\nlines"\r\n';
    expect(await parseFile(file([csv], 'stock.CSV'))).toEqual({
      kind: 'table',
      fileName: 'stock.CSV',
      sheets: [
        {
          name: '',
          columns: ['Code', 'Name', 'Note'],
          rows: [
            ['007', 'Kettle, steel', ''],
            ['010', 'Toaster', 'two\nlines'],
          ],
        },
      ],
    });
  });

  it('reads every XLSX sheet that has data', async () => {
    const xlsx = makeXlsx({
      Products: [
        ['Product', 'Price'],
        ['Kettle', 49.5],
      ],
      Empty: [],
      Archive: [
        ['Product', 'Price'],
        ['Radio', 20],
      ],
    });
    const parsed = await parseFile(file([xlsx], 'stock.xlsx'));
    expect(parsed).toEqual({
      kind: 'table',
      fileName: 'stock.xlsx',
      sheets: [
        { name: 'Products', columns: ['Product', 'Price'], rows: [['Kettle', 49.5]] },
        { name: 'Archive', columns: ['Product', 'Price'], rows: [['Radio', 20]] },
      ],
    });
  });

  it('reads UTF-8 text and rejects binary or other encodings', async () => {
    expect(await parseFile(file(['# Hours\n\nনয়টা থেকে পাঁচটা'], 'faq.md'))).toEqual({
      kind: 'text',
      fileName: 'faq.md',
      text: '# Hours\n\nনয়টা থেকে পাঁচটা',
    });
    await expect(parseFile(file([new Uint8Array([104, 0, 105])], 'a.txt'))).rejects.toThrow(
      'binary data',
    );
    await expect(parseFile(file([new Uint8Array([0xff, 0xfe, 0x41])], 'a.txt'))).rejects.toThrow(
      'UTF-8',
    );
  });

  it('rejects unsupported and broken files', async () => {
    await expect(parseFile(file(['MZ'], 'run.exe'))).rejects.toBeInstanceOf(ParseError);
    await expect(parseFile(file(['not a zip'], 'a.xlsx'))).rejects.toThrow('XLSX');
    await expect(parseFile(file(['Name\n'], 'header-only.csv'))).rejects.toThrow('No rows');
  });
});

describe('toSheets', () => {
  it('uses the first row with data as the header and drops empty rows and sheets', () => {
    expect(
      toSheets([
        {
          name: 'S',
          data: [
            [null, ''],
            ['A', 'B'],
            [' ', null],
            [1, 2],
          ],
        },
        { name: 'Only header', data: [['A']] },
      ]),
    ).toEqual([{ name: 'S', columns: ['A', 'B'], rows: [[1, 2]] }]);
  });

  it('finds extensions case-insensitively', () => {
    expect(extensionOf('Report.Final.PDF')).toBe('.pdf');
    expect(extensionOf('noext')).toBe('');
  });
});
