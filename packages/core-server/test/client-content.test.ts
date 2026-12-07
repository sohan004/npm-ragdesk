import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryVectorStore } from '../src/adapters/vector/memory.js';
import { createChatbot, type Chatbot } from '../src/chatbot.js';
import { cleanText, tableToChunks, type TableContent } from '../src/ingestion/content.js';
import { basic, FakeChat, FakeEmbeddings, lastMessage, listen, silentLogger } from './helpers.js';

const ADMIN = {
  authorization: basic('admin', 'correct horse battery'),
  'x-chatbot-request': '1',
  'content-type': 'application/json',
};

const sheet = (
  rows: TableContent['sheets'][number]['rows'],
  columns: TableContent['sheets'][number]['columns'] = ['Product', 'Price', 'Stock'],
  name = 'Products',
) => ({ name, columns, rows });

describe('cleanText', () => {
  it('removes control characters and lone surrogates but keeps tabs and line breaks', () => {
    expect(cleanText('a\u0000b\u0007c\td\ne\u009f')).toBe('abc\td\ne');
    expect(cleanText('x\ud800y')).toBe('x�y');
    expect(cleanText('ok 😀')).toBe('ok 😀');
  });
});

describe('tableToChunks', () => {
  const opts = { chunkSize: 200, maxRows: 1000 };

  it('writes each row with its column names and leaves out empty cells and rows', () => {
    const chunks = tableToChunks(
      [
        sheet([
          ['Kettle', 49.5, 12],
          ['Toaster', null, ''],
          [null, '', '  '],
        ]),
      ],
      opts,
    );
    expect(chunks).toEqual([
      'Sheet: Products\nRow 1: Product: Kettle | Price: 49.5 | Stock: 12\nRow 2: Product: Toaster',
    ]);
  });

  it('names missing columns and sheets', () => {
    const [chunk] = tableToChunks([sheet([['a', 'b', 'c', 'd']], ['One', '', 'Three'], '')], opts);
    expect(chunk).toBe('Sheet: Sheet 1\nRow 1: One: a | Column 2: b | Three: c | Column 4: d');
  });

  it('packs rows into chunks no longer than chunkSize and never splits a short row', () => {
    const rows = Array.from({ length: 40 }, (_, i) => [`Item ${i + 1}`, i * 10, i]);
    const chunks = tableToChunks([sheet(rows)], opts);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(opts.chunkSize);
      expect(c.startsWith('Sheet: Products\nRow ')).toBe(true);
    }
    const lines = chunks.flatMap((c) => c.split('\n').slice(1));
    expect(lines).toHaveLength(40);
    expect(lines[39]).toBe('Row 40: Product: Item 40 | Price: 390 | Stock: 39');
  });

  it('splits a row longer than one chunk and labels every piece', () => {
    const long = 'word '.repeat(120).trim();
    const chunks = tableToChunks(
      [
        sheet([
          ['Short', 1, 1],
          ['Long', long, 2],
        ]),
      ],
      opts,
    );
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(opts.chunkSize);
    expect(chunks[1]).toMatch(/^Sheet: Products\nRow 2: Product: Long/);
    expect(chunks[2]).toMatch(/^Sheet: Products\nRow 2 \(continued\): /);
  });

  it('keeps sheets apart', () => {
    const chunks = tableToChunks(
      [sheet([['A', 1, 1]]), sheet([['B', 2, 2]], undefined, 'Archive')],
      opts,
    );
    expect(chunks).toEqual([
      'Sheet: Products\nRow 1: Product: A | Price: 1 | Stock: 1',
      'Sheet: Archive\nRow 1: Product: B | Price: 2 | Stock: 2',
    ]);
  });

  it('rejects more rows than maxRows across all sheets', () => {
    const rows = [['a'], ['b'], ['c']];
    expect(() => tableToChunks([sheet(rows), sheet(rows)], { chunkSize: 200, maxRows: 5 })).toThrow(
      /6 rows; the limit is 5/,
    );
  });
});

describe('POST /docs/text and /docs/table', () => {
  let bot: Chatbot;
  let server: Server;
  let url: string;
  const llm = new FakeChat();
  const embeddings = new FakeEmbeddings();

  beforeAll(async () => {
    bot = createChatbot({
      llm: {
        provider: 'openai',
        chatModel: 'fake',
        embeddingModel: 'fake',
        chatAdapter: llm,
        embeddingAdapter: embeddings,
      },
      vectorDb: { provider: 'custom', adapter: new MemoryVectorStore() },
      dashboard: { auth: { username: 'admin', password: 'correct horse battery' } },
      security: { maxUploadBytes: 8 * 1024 },
      ingestion: { chunkSize: 200, chunkOverlap: 40, maxTableRows: 50 },
      logger: silentLogger,
    });
    await bot.ready();
    ({ server, url } = await listen(bot.nodeListener()));
  });

  afterAll(async () => {
    server.close();
    await bot.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = ADMIN) =>
    fetch(`${url}/api/docs/${path}`, {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  it('stores extracted text under the sanitised file name', async () => {
    const res = await post('text', {
      fileName: '../reports/<refunds>.pdf',
      text: 'Refunds are paid within 14 days.\u0000\n\nReturns need a receipt.',
    });
    expect(res.status).toBe(201);
    const { document } = (await res.json()) as {
      document: { fileName: string; chunkCount: number };
    };
    expect(document).toMatchObject({ fileName: 'refunds.pdf', chunkCount: 1 });
  });

  it('stores table rows and answers from them', async () => {
    const res = await post('table', {
      fileName: 'stock.xlsx',
      sheets: [
        sheet([
          ['Kettle', 49.5, 12],
          ['Toaster', 35, 0],
        ]),
      ],
    });
    expect(res.status).toBe(201);
    const { document } = (await res.json()) as {
      document: { fileName: string; chunkCount: number };
    };
    expect(document).toMatchObject({ fileName: 'stock.xlsx', chunkCount: 1 });

    const chat = await fetch(`${url}/api/admin/chat`, {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ message: 'What is the price of the kettle?', history: [] }),
    });
    expect(chat.status).toBe(200);
    await chat.text();
    expect(lastMessage(llm.lastRequest!)).toContain('Product: Kettle | Price: 49.5 | Stock: 12');
  });

  it('stores tables read from a SQL dump', async () => {
    const res = await post('table', {
      fileName: 'shop.sql',
      sheets: [{ name: 'products', columns: ['name', 'price'], rows: [['Radio', 20]] }],
    });
    expect(res.status).toBe(201);
    const { document } = (await res.json()) as { document: { fileName: string } };
    expect(document.fileName).toBe('shop.sql');
  });

  it('reports the new limits in the status', async () => {
    const status = (await (await fetch(`${url}/api/status`, { headers: ADMIN })).json()) as {
      limits: { tableExtensions: string[]; maxTableRows: number };
    };
    expect(status.limits).toMatchObject({
      tableExtensions: ['.csv', '.xlsx', '.sql'],
      maxTableRows: 50,
    });
  });

  it('rejects requests without admin credentials or the CSRF header', async () => {
    const body = { fileName: 'a.txt', text: 'hello' };
    const { authorization: _auth, ...noAuth } = ADMIN;
    expect((await post('text', body, noAuth)).status).toBe(401);
    const { 'x-chatbot-request': _csrf, ...noCsrf } = ADMIN;
    expect((await post('text', body, noCsrf)).status).toBe(403);
  });

  it('rejects bad content', async () => {
    // Wrong extension for the route.
    expect((await post('text', { fileName: 'stock.csv', text: 'a' })).status).toBe(415);
    expect((await post('text', { fileName: 'run.exe', text: 'a' })).status).toBe(415);
    expect((await post('table', { fileName: 'notes.txt', sheets: [sheet([['a']])] })).status).toBe(
      415,
    );
    // Nothing to store.
    expect((await post('text', { fileName: 'blank.md', text: '  \n\u0000 ' })).status).toBe(422);
    expect(
      (await post('table', { fileName: 'empty.csv', sheets: [sheet([[null, '']])] })).status,
    ).toBe(422);
    // Malformed bodies.
    expect((await post('text', { fileName: 'a.txt' })).status).toBe(400);
    expect((await post('text', { fileName: '', text: 'a' })).status).toBe(400);
    expect((await post('table', { fileName: 'a.csv', sheets: [] })).status).toBe(400);
    expect(
      (
        await post('table', {
          fileName: 'a.csv',
          sheets: [sheet([[{ $gt: 1 } as unknown as string]])],
        })
      ).status,
    ).toBe(400);
    expect((await post('text', 'not json')).status).toBe(400);
    expect(
      (
        await post(
          'text',
          { fileName: 'a.txt', text: 'a' },
          { ...ADMIN, 'content-type': 'text/plain' },
        )
      ).status,
    ).toBe(415);
    // Limits.
    expect((await post('text', { fileName: 'big.txt', text: 'a'.repeat(9 * 1024) })).status).toBe(
      413,
    );
    const rows = Array.from({ length: 51 }, () => ['x']);
    expect((await post('table', { fileName: 'many.csv', sheets: [sheet(rows)] })).status).toBe(413);
    expect((await fetch(`${url}/api/docs/text`, { headers: ADMIN })).status).toBe(405);
  });
});
