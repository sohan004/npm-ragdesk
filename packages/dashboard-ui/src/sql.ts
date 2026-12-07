import { ParseError, type Cell, type Sheet } from './parse';

export type SqlDialect = 'mysql' | 'postgres';

type Tok =
  | { t: 'word' | 'ident' | 'dq' | 'num' | 'punct' | 'bin'; v: string; s: number; e: number }
  | { t: 'str'; v: string; s: number; e: number; prefix: string };

export function detectDialect(sql: string): SqlDialect {
  const head = sql.slice(0, 256 * 1024);
  let mysql = 0;
  let postgres = 0;
  if (/MySQL dump|MariaDB dump/i.test(head)) mysql += 3;
  if (/\/\*!\d{5}/.test(head)) mysql += 2;
  if (/\bENGINE\s*=|\bLOCK TABLES\b|`/i.test(head)) mysql += 1;
  if (/PostgreSQL database dump/i.test(head)) postgres += 3;
  if (/\bCOPY\s+[^;]*\bFROM\s+stdin\s*;/i.test(head)) postgres += 2;
  if (/\bSET\s+search_path\b|::[a-z]|\$\$/i.test(head)) postgres += 1;
  return mysql > postgres ? 'mysql' : 'postgres';
}

const WORD = /[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/y;
const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const HEX = /0[xX][0-9a-fA-F]*/y;
const DOLLAR_TAG = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;
const DELIMITER_CMD = /delimiter[ \t]+(\S+)[^\n]*/iy;
const STRING_PREFIXES = new Set(['E', 'N', 'X', 'B']);

class Lexer {
  pos = 0;
  private delimiter = ';';

  constructor(
    readonly src: string,
    private readonly dialect: SqlDialect,
  ) {}

  statement(): Tok[] | null {
    const toks: Tok[] = [];
    for (;;) {
      this.skipSpaceAndComments();
      if (this.pos >= this.src.length) return toks.length ? toks : null;
      if (toks.length === 0) {
        DELIMITER_CMD.lastIndex = this.pos;
        const cmd = DELIMITER_CMD.exec(this.src);
        if (cmd) {
          this.delimiter = cmd[1]!;
          this.pos = DELIMITER_CMD.lastIndex;
          continue;
        }
        if (this.src[this.pos] === '\\') {
          this.skipLine();
          continue;
        }
      }
      if (this.src.startsWith(this.delimiter, this.pos)) {
        this.pos += this.delimiter.length;
        if (toks.length) return toks;
        continue;
      }
      toks.push(this.token());
    }
  }

  skipLine(): void {
    const nl = this.src.indexOf('\n', this.pos);
    this.pos = nl < 0 ? this.src.length : nl + 1;
  }

  lineAt(pos: number): number {
    let line = 1;
    for (let i = this.src.indexOf('\n'); i >= 0 && i < pos; i = this.src.indexOf('\n', i + 1))
      line++;
    return line;
  }

  private fail(message: string, at: number): never {
    throw new ParseError(`SQL line ${this.lineAt(at)}: ${message}`);
  }

  private skipSpaceAndComments(): void {
    const src = this.src;
    for (;;) {
      const c = src.charCodeAt(this.pos);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 0xfeff) {
        this.pos++;
      } else if (src.startsWith('--', this.pos)) {
        const next = src[this.pos + 2];
        if (this.dialect === 'mysql' && next !== undefined && !/\s/.test(next)) return;
        this.skipLine();
      } else if (c === 35 && this.dialect === 'mysql') {
        this.skipLine();
      } else if (src.startsWith('/*', this.pos)) {
        const start = this.pos;
        let depth = 0;
        do {
          if (src.startsWith('/*', this.pos)) {
            depth++;
            this.pos += 2;
          } else if (src.startsWith('*/', this.pos)) {
            depth--;
            this.pos += 2;
          } else if (this.pos >= src.length) {
            this.fail('comment is never closed.', start);
          } else this.pos++;
          if (this.dialect === 'mysql' && depth > 1) depth = 1;
        } while (depth > 0);
      } else return;
    }
  }

  private token(): Tok {
    const src = this.src;
    const s = this.pos;
    const c = src[s]!;

    if (c === "'") return this.quoted(s, '', this.dialect === 'mysql');
    if (c === '`') {
      const v = this.delimited(s, '`', false);
      return { t: 'ident', v, s, e: this.pos };
    }
    if (c === '"') {
      const v = this.delimited(s, '"', this.dialect === 'mysql');
      return { t: 'dq', v, s, e: this.pos };
    }
    if (c === '$') {
      DOLLAR_TAG.lastIndex = s;
      const tag = DOLLAR_TAG.exec(src)?.[0];
      if (tag && this.dialect === 'postgres') {
        const end = src.indexOf(tag, s + tag.length);
        if (end < 0) this.fail('dollar-quoted string is never closed.', s);
        this.pos = end + tag.length;
        return { t: 'str', v: src.slice(s + tag.length, end), s, e: this.pos, prefix: '' };
      }
    }
    if (c >= '0' && c <= '9') {
      HEX.lastIndex = s;
      if (HEX.exec(src) && HEX.lastIndex > s + 1) {
        this.pos = HEX.lastIndex;
        return { t: 'bin', v: src.slice(s, this.pos), s, e: this.pos };
      }
    }
    if ((c >= '0' && c <= '9') || (c === '.' && /\d/.test(src[s + 1] ?? ''))) {
      NUMBER.lastIndex = s;
      NUMBER.exec(src);
      this.pos = NUMBER.lastIndex;
      return { t: 'num', v: src.slice(s, this.pos), s, e: this.pos };
    }
    WORD.lastIndex = s;
    if (WORD.exec(src)) {
      this.pos = WORD.lastIndex;
      const v = src.slice(s, this.pos);
      const prefix = v.toUpperCase();
      if (src[this.pos] === "'" && STRING_PREFIXES.has(prefix)) {
        const tok = this.quoted(this.pos, prefix, this.dialect === 'mysql' || prefix === 'E');
        return { ...tok, s };
      }
      return { t: 'word', v, s, e: this.pos };
    }
    if (src.startsWith('::', s)) {
      this.pos += 2;
      return { t: 'punct', v: '::', s, e: this.pos };
    }
    this.pos++;
    return { t: 'punct', v: c, s, e: this.pos };
  }

  private quoted(s: number, prefix: string, backslash: boolean): Tok & { t: 'str' } {
    const v = this.delimited(s, "'", backslash);
    return { t: 'str', v, s, e: this.pos, prefix };
  }

  private delimited(s: number, quote: string, backslash: boolean): string {
    const src = this.src;
    let out = '';
    let i = s + 1;
    let run = i;
    for (;;) {
      if (i >= src.length) this.fail(`${quote === "'" ? 'string' : 'name'} is never closed.`, s);
      const ch = src[i]!;
      if (ch === quote) {
        out += src.slice(run, i);
        if (src[i + 1] === quote) {
          out += quote;
          i += 2;
          run = i;
          continue;
        }
        this.pos = i + 1;
        return out;
      }
      if (ch === '\\' && backslash) {
        out += src.slice(run, i);
        const [text, used] =
          this.dialect === 'mysql' ? mysqlEscape(src, i) : postgresEscape(src, i);
        out += text;
        i += used;
        run = i;
        continue;
      }
      i++;
    }
  }
}

const MYSQL_ESCAPES: Record<string, string> = {
  '0': '\0',
  b: '\b',
  n: '\n',
  r: '\r',
  t: '\t',
  Z: '\x1a',
  '%': '\\%',
  _: '\\_',
};

function mysqlEscape(src: string, i: number): [string, number] {
  const next = src[i + 1] ?? '';
  return [MYSQL_ESCAPES[next] ?? next, 2];
}

const C_ESCAPES: Record<string, string> = {
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
};

function postgresEscape(src: string, i: number): [string, number] {
  const next = src[i + 1] ?? '';
  if (C_ESCAPES[next]) return [C_ESCAPES[next], 2];
  const oct = /^[0-7]{1,3}/.exec(src.slice(i + 1, i + 4))?.[0];
  if (oct) return [String.fromCharCode(parseInt(oct, 8)), 1 + oct.length];
  const hex =
    next === 'x'
      ? /^[0-9a-fA-F]{1,2}/.exec(src.slice(i + 2, i + 4))?.[0]
      : next === 'u'
        ? /^[0-9a-fA-F]{4}/.exec(src.slice(i + 2, i + 6))?.[0]
        : next === 'U'
          ? /^[0-9a-fA-F]{8}/.exec(src.slice(i + 2, i + 10))?.[0]
          : undefined;
  if (hex) {
    const code = parseInt(hex, 16);
    return [code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd', 2 + hex.length];
  }
  return [next, 2];
}

interface Table {
  name: string;
  columns: Cell[];
  index: Map<string, number>;
  rows: Cell[][];
}

const isWord = (tok: Tok | undefined, ...words: string[]) =>
  tok?.t === 'word' && words.includes(tok.v.toUpperCase());
const isPunct = (tok: Tok | undefined, p: string) => tok?.t === 'punct' && tok.v === p;
const isName = (tok: Tok | undefined) => tok?.t === 'word' || tok?.t === 'ident' || tok?.t === 'dq';

const TABLE_CONSTRAINTS = new Set([
  'CONSTRAINT',
  'PRIMARY',
  'FOREIGN',
  'UNIQUE',
  'KEY',
  'INDEX',
  'FULLTEXT',
  'SPATIAL',
  'CHECK',
  'EXCLUDE',
  'LIKE',
  'PERIOD',
]);

class DumpReader {
  readonly tables = new Map<string, Table>();
  private readonly lexer: Lexer;

  constructor(
    private readonly src: string,
    private readonly dialect: SqlDialect,
  ) {
    this.lexer = new Lexer(src, dialect);
  }

  read(): void {
    for (let toks = this.lexer.statement(); toks; toks = this.lexer.statement()) {
      const first = toks[0]!;
      if (isWord(first, 'CREATE')) this.create(toks);
      else if (isWord(first, 'INSERT', 'REPLACE')) this.insert(toks);
      else if (isWord(first, 'COPY')) this.copy(toks);
    }
  }

  private name(toks: Tok[], i: number): { name: string; next: number } | null {
    const parts: string[] = [];
    while (isName(toks[i])) {
      parts.push(toks[i]!.v);
      i++;
      if (!isPunct(toks[i], '.')) break;
      i++;
    }
    if (parts.length === 0) return null;
    if (parts.length > 1 && parts[0]!.toLowerCase() === 'public') parts.shift();
    return { name: parts.join('.'), next: i };
  }

  private table(name: string): Table {
    const key = name.toLowerCase();
    let table = this.tables.get(key);
    if (!table) {
      table = { name, columns: [], index: new Map(), rows: [] };
      this.tables.set(key, table);
    }
    return table;
  }

  private addColumn(table: Table, name: string): number {
    const key = name.toLowerCase();
    let at = table.index.get(key);
    if (at === undefined) {
      at = table.columns.length;
      table.columns.push(name);
      table.index.set(key, at);
    }
    return at;
  }

  private group(toks: Tok[], open: number): { items: Tok[][]; next: number } {
    const items: Tok[][] = [];
    let current: Tok[] = [];
    let depth = 0;
    for (let i = open + 1; i < toks.length; i++) {
      const tok = toks[i]!;
      if (isPunct(tok, '(') || isPunct(tok, '[')) depth++;
      else if (isPunct(tok, ')') || isPunct(tok, ']')) {
        if (depth === 0) {
          if (current.length || items.length) items.push(current);
          return { items, next: i + 1 };
        }
        depth--;
      } else if (depth === 0 && isPunct(tok, ',')) {
        items.push(current);
        current = [];
        continue;
      }
      current.push(tok);
    }
    throw new ParseError(`SQL line ${this.lexer.lineAt(toks[open]!.s)}: "(" is never closed.`);
  }

  private columnList(toks: Tok[], i: number): { columns: string[]; next: number } | null {
    if (!isPunct(toks[i], '(')) return null;
    const { items, next } = this.group(toks, i);
    if (!items.every((item) => item.length === 1 && isName(item[0]))) return null;
    return { columns: items.map((item) => item[0]!.v), next };
  }

  private create(toks: Tok[]): void {
    let i = 1;
    while (i < toks.length && !isWord(toks[i], 'TABLE')) {
      if (!isWord(toks[i], 'OR', 'REPLACE', 'GLOBAL', 'LOCAL', 'TEMPORARY', 'TEMP', 'UNLOGGED'))
        return;
      i++;
    }
    i++;
    if (isWord(toks[i], 'IF') && isWord(toks[i + 1], 'NOT') && isWord(toks[i + 2], 'EXISTS'))
      i += 3;
    const named = this.name(toks, i);
    if (!named || !isPunct(toks[named.next], '(')) return;
    const table = this.table(named.name);
    for (const def of this.group(toks, named.next).items) {
      const head = def[0];
      if (!isName(head)) continue;
      if (head!.t === 'word' && TABLE_CONSTRAINTS.has(head!.v.toUpperCase())) continue;
      this.addColumn(table, head!.v);
    }
  }

  private insert(toks: Tok[]): void {
    let i = 1;
    while (isWord(toks[i], 'IGNORE', 'LOW_PRIORITY', 'DELAYED', 'HIGH_PRIORITY')) i++;
    if (isWord(toks[i], 'INTO')) i++;
    const named = this.name(toks, i);
    if (!named) return;
    i = named.next;
    if (isWord(toks[i], 'AS') && isName(toks[i + 1])) i += 2;
    const list = this.columnList(toks, i);
    if (list) i = list.next;
    if (!isWord(toks[i], 'VALUES', 'VALUE')) return;
    i++;

    const table = this.table(named.name);
    const targets = list?.columns.map((c) => this.addColumn(table, c));
    for (;;) {
      if (isWord(toks[i], 'ROW')) i++;
      if (!isPunct(toks[i], '(')) break;
      const { items, next } = this.group(toks, i);
      i = next;
      const row: Cell[] = [];
      items.forEach((item, n) => {
        const at = targets ? targets[n] : n;
        if (at === undefined) return;
        while (!targets && table.columns.length <= at) table.columns.push(null);
        row[at] = this.value(item);
      });
      for (let k = 0; k < row.length; k++) if (row[k] === undefined) row[k] = null;
      table.rows.push(row);
      if (!isPunct(toks[i], ',')) break;
      i++;
    }
  }

  private copy(toks: Tok[]): void {
    const named = this.name(toks, 1);
    if (!named) return;
    let i = named.next;
    const list = this.columnList(toks, i);
    if (list) i = list.next;
    if (!isWord(toks[i], 'FROM') || !isWord(toks[i + 1], 'STDIN')) return;
    if (toks.slice(i + 2).some((t) => isWord(t, 'CSV', 'BINARY'))) {
      throw new ParseError(
        `SQL line ${this.lexer.lineAt(toks[0]!.s)}: only COPY in text format (as pg_dump writes it) can be read.`,
      );
    }

    const table = this.table(named.name);
    const targets = list?.columns.map((c) => this.addColumn(table, c));
    this.lexer.skipLine();
    const src = this.src;
    while (this.lexer.pos < src.length) {
      const start = this.lexer.pos;
      this.lexer.skipLine();
      const line = src.slice(start, this.lexer.pos).replace(/\r?\n$/, '');
      if (line === '\\.') break;
      const row: Cell[] = [];
      line.split('\t').forEach((field, n) => {
        const at = targets ? targets[n] : n;
        if (at === undefined) return;
        while (!targets && table.columns.length <= at) table.columns.push(null);
        row[at] = field === '\\N' ? null : copyField(field);
      });
      for (let k = 0; k < row.length; k++) if (row[k] === undefined) row[k] = null;
      table.rows.push(row);
    }
  }

  private value(toks: Tok[]): Cell {
    const cast = toks.findIndex((t) => isPunct(t, '::'));
    if (cast > 0) toks = toks.slice(0, cast);
    if (toks.length === 0) return null;
    const [a, b] = toks;
    if (toks.length === 1) {
      switch (a!.t) {
        case 'str':
          return a!.prefix === 'X' ? null : a!.v;
        case 'dq':
          if (this.dialect === 'mysql') return a!.v;
          break;
        case 'num':
          return numberCell(a!.v);
        case 'bin':
          return null;
        case 'word': {
          const w = a!.v.toUpperCase();
          if (w === 'NULL' || w === 'DEFAULT') return null;
          if (w === 'TRUE') return true;
          if (w === 'FALSE') return false;
          break;
        }
      }
    }
    if (toks.length === 2) {
      if ((isPunct(a, '-') || isPunct(a, '+')) && b!.t === 'num') {
        return numberCell(a!.v === '-' ? `-${b!.v}` : b!.v);
      }
      if (a!.t === 'word' && a!.v.startsWith('_') && b!.t === 'str') {
        return a!.v.toLowerCase() === '_binary' ? null : b!.v;
      }
    }
    return this.src.slice(toks[0]!.s, toks[toks.length - 1]!.e);
  }
}

function numberCell(text: string): Cell {
  const n = Number(text);
  return Number.isFinite(n) && String(n) === text ? n : text;
}

function copyField(field: string): string {
  if (!field.includes('\\')) return field;
  let out = '';
  for (let i = 0; i < field.length;) {
    if (field[i] !== '\\') {
      out += field[i++];
      continue;
    }
    const [text, used] = postgresEscape(field, i);
    out += text;
    i += used;
  }
  return out;
}

const hasData = (c: Cell | undefined) =>
  c !== null && c !== undefined && !(typeof c === 'string' && c.trim() === '');

export function parseSqlDump(sql: string, dialect: SqlDialect = detectDialect(sql)): Sheet[] {
  const reader = new DumpReader(sql, dialect);
  reader.read();
  const sheets: Sheet[] = [];
  for (const table of reader.tables.values()) {
    const rows = table.rows.filter((row) => row.some(hasData));
    if (rows.length) sheets.push({ name: table.name, columns: table.columns, rows });
  }
  if (sheets.length === 0) {
    throw new ParseError(
      reader.tables.size
        ? 'This SQL file defines tables but holds no rows. Export it with its data (INSERT or COPY).'
        : 'No tables with rows were found in this SQL file.',
    );
  }
  return sheets;
}
