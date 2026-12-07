import { describe, expect, it } from 'vitest';
import { parseFile, ParseError } from '../src/parse';
import { applySelection, defaultSelection, isSensitiveName } from '../src/select';
import { detectDialect, parseSqlDump } from '../src/sql';

const MYSQL_DUMP = `-- MySQL dump 10.13  Distrib 8.0.36, for Linux (x86_64)
/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET NAMES utf8mb4 */;
DROP TABLE IF EXISTS \`products\`;
CREATE TABLE \`products\` (
  \`id\` int NOT NULL AUTO_INCREMENT,
  \`code\` varchar(10) DEFAULT NULL,
  \`name\` varchar(255) NOT NULL COMMENT 'shown; to users',
  \`price\` decimal(10,2) DEFAULT NULL,
  \`active\` tinyint(1) DEFAULT '1',
  \`uuid\` binary(16) DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`code\` (\`code\`),
  KEY \`idx_name\` (\`name\`),
  CONSTRAINT \`fk\` FOREIGN KEY (\`id\`) REFERENCES \`other\` (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
LOCK TABLES \`products\` WRITE;
/*!40000 ALTER TABLE \`products\` DISABLE KEYS */;
INSERT INTO \`products\` VALUES (1,'007','Kettle, \\'steel\\'; 2L',49.50,1,_binary '\\0\\0abc'),(2,'010','Toaster\\nwide',-35,0,0x0A0B),(3,NULL,'Fan \\\\ \\"quiet\\"',NULL,1,NULL);
INSERT IGNORE INTO \`products\` (\`name\`, \`code\`) VALUES ('Radio','020');
/*!40000 ALTER TABLE \`products\` ENABLE KEYS */;
UNLOCK TABLES;
DELIMITER ;;
CREATE TRIGGER t BEFORE INSERT ON products FOR EACH ROW BEGIN SET NEW.name = 'x'; END ;;
DELIMITER ;
# a hash comment
INSERT INTO empty_values VALUES ();
`;

const PG_DUMP = `--
-- PostgreSQL database dump
--
\\restrict abc123
SET statement_timeout = 0;
SELECT pg_catalog.set_config('search_path', '', false);
CREATE FUNCTION public.touch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$BEGIN NEW.updated := now(); RETURN NEW; END;$$;
CREATE TABLE public.customers (
    id integer NOT NULL,
    "Full Name" text,
    city text,
    password_hash text,
    CONSTRAINT customers_pkey PRIMARY KEY (id)
);
COPY public.customers (id, "Full Name", city, password_hash) FROM stdin;
1	Ada Lovelace	Melbourne	$2b$12$abc
2	Grace\\tHopper	\\N	$2b$12$def
3	Line\\nbreak \\\\ slash	Sydney	\\N
\\.
CREATE TABLE sales.orders (id bigint, total numeric, placed date, tags text[], note text);
INSERT INTO sales.orders VALUES (1, 12.5, '2026-03-01'::date, ARRAY['a','b'], E'it''s\\x41'), (2, 1.50, NULL, '{}', 'C:\\temp');
INSERT INTO sales.orders (id, note) VALUES (3, $tag$has ; semicolon$tag$) ON CONFLICT DO NOTHING;
/* a /* nested */ comment */
ALTER TABLE ONLY public.customers ADD CONSTRAINT x PRIMARY KEY (id);
`;

describe('detectDialect', () => {
  it('tells mysqldump and pg_dump output apart', () => {
    expect(detectDialect(MYSQL_DUMP)).toBe('mysql');
    expect(detectDialect(PG_DUMP)).toBe('postgres');
    expect(detectDialect("INSERT INTO t VALUES (1, 'a');")).toBe('postgres');
  });
});

describe('parseSqlDump', () => {
  it('reads a mysqldump file: columns from CREATE TABLE, rows from every INSERT', () => {
    expect(parseSqlDump(MYSQL_DUMP)).toEqual([
      {
        name: 'products',
        columns: ['id', 'code', 'name', 'price', 'active', 'uuid'],
        rows: [
          [1, '007', "Kettle, 'steel'; 2L", '49.50', 1, null],
          [2, '010', 'Toaster\nwide', -35, 0, null],
          [3, null, 'Fan \\ "quiet"', null, 1, null],
          [null, '020', 'Radio'],
        ],
      },
    ]);
  });

  it('reads a pg_dump file: COPY blocks, casts, arrays, E strings and dollar quotes', () => {
    expect(parseSqlDump(PG_DUMP)).toEqual([
      {
        name: 'customers',
        columns: ['id', 'Full Name', 'city', 'password_hash'],
        rows: [
          ['1', 'Ada Lovelace', 'Melbourne', '$2b$12$abc'],
          ['2', 'Grace\tHopper', null, '$2b$12$def'],
          ['3', 'Line\nbreak \\ slash', 'Sydney', null],
        ],
      },
      {
        name: 'sales.orders',
        columns: ['id', 'total', 'placed', 'tags', 'note'],
        rows: [
          [1, 12.5, '2026-03-01', "ARRAY['a','b']", "it'sA"],
          [2, '1.50', null, '{}', 'C:\\temp'],
          [3, null, null, null, 'has ; semicolon'],
        ],
      },
    ]);
  });

  it('names columns it cannot see and keeps tables apart case-insensitively', () => {
    const sheets = parseSqlDump(
      "INSERT INTO Notes VALUES ('a', 1);\ninsert into notes values ('b', 2, true);",
    );
    expect(sheets).toEqual([
      {
        name: 'Notes',
        columns: [null, null, null],
        rows: [
          ['a', 1],
          ['b', 2, true],
        ],
      },
    ]);
  });

  it('explains dumps without rows and reports broken SQL with its line', () => {
    expect(() => parseSqlDump('CREATE TABLE t (a int);')).toThrow('holds no rows');
    expect(() => parseSqlDump('SELECT 1;')).toThrow('No tables with rows');
    expect(() => parseSqlDump("CREATE TABLE t (a int);\nINSERT INTO t VALUES ('open);")).toThrow(
      'SQL line 2: string is never closed.',
    );
    expect(() => parseSqlDump('COPY t FROM stdin WITH (FORMAT csv);\n1\n\\.\n')).toThrow(
      'text format',
    );
  });

  it('is reached through parseFile for .sql files', async () => {
    const parsed = await parseFile(new File(['INSERT INTO t (a) VALUES (1);'], 'dump.SQL'));
    expect(parsed).toEqual({
      kind: 'table',
      fileName: 'dump.SQL',
      sheets: [{ name: 't', columns: ['a'], rows: [[1]] }],
    });
    await expect(parseFile(new File(['-- nothing'], 'empty.sql'))).rejects.toBeInstanceOf(
      ParseError,
    );
  });
});

describe('table and column selection', () => {
  it('flags names that usually hold secrets, without catching ordinary words', () => {
    for (const name of ['password', 'password_hash', 'remember_token', 'api_key', 'user_pass'])
      expect(isSensitiveName(name)).toBe(true);
    for (const name of ['passenger', 'passport_country', 'footprint', 'name', null])
      expect(isSensitiveName(name)).toBe(false);
  });

  it('starts with sensitive tables and columns unticked and drops what is left out', () => {
    const sheets = [
      { name: 'users', columns: ['name', 'password'], rows: [['Ada', 'x']] },
      { name: 'sessions', columns: ['id'], rows: [['s1']] },
      { name: 'devices', columns: ['token'], rows: [['t']] },
    ];
    const selection = defaultSelection(sheets);
    expect(selection).toEqual([
      { include: true, columns: [true, false] },
      { include: false, columns: [true] },
      { include: true, columns: [false] },
    ]);
    expect(applySelection(sheets, selection)).toEqual([
      { name: 'users', columns: ['name'], rows: [['Ada']] },
    ]);
  });
});
