// Demo mode: no API keys, no database. Uses an in-memory vector store and a fake
// "LLM" that quotes the best-matching document, so you can try the dashboard and
// widget end to end. Answers are NOT real AI answers.
// After `pnpm build`, run: pnpm --filter @chatbot/example-express-server demo
import express from 'express';
import { createChatbot } from 'rag-ai-chatbot';

// Bag-of-words embedding: similar words give similar vectors.
const embeddingAdapter = {
  provider: 'demo',
  model: 'bag-of-words-256',
  async embed(texts) {
    return texts.map((text) => {
      const v = new Array(256).fill(0);
      for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        let h = 0;
        for (const ch of word) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
        v[h % 256] += 1;
      }
      if (!v.some((x) => x !== 0)) v[0] = 1;
      return v;
    });
  },
};

// Streams the top retrieved chunk back, word by word, like a real model would stream.
const chatAdapter = {
  provider: 'demo',
  model: 'quote-best-match',
  async *streamChat({ messages, signal }) {
    // The retrieved reference material is at the top of the visitor's last message.
    // `system` is the same on every request and does not contain it.
    const last = String(messages.at(-1)?.content ?? '');
    const match = /<source id="1"[^>]*>\n([\s\S]*?)\n<\/source>/.exec(last);
    const text = match
      ? `(Demo mode, no real AI.) The closest match in your documents is:\n\n> ${match[1].slice(0, 400).trim().replace(/\n+/g, ' ')}\n\nSource [1]`
      : '(Demo mode, no real AI.) No documents matched. Upload some in the admin dashboard first.';
    for (const word of text.split(/(?<= )/)) {
      if (signal?.aborted) return;
      yield word;
      await new Promise((r) => setTimeout(r, 20));
    }
  },
};

const chatbot = createChatbot({
  llm: {
    provider: 'openai',
    chatModel: 'demo',
    embeddingModel: 'demo',
    chatAdapter,
    embeddingAdapter,
  },
  vectorDb: { provider: 'memory' },
  dashboard: {
    auth: { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'demo-only-password' },
  },
  widget: {
    assistant: { name: 'Demo Assistant', statusText: 'Demo mode' },
    initialMessage: {
      text: 'Hi! Upload documents in the admin dashboard, then ask me about them.',
      delayMs: 1500,
    },
  },
});

const app = express();
app.disable('x-powered-by');
app.use(chatbot.middleware());
app.get('/', (_req, res) => {
  res
    .type('html')
    .send(
      '<!doctype html><meta name="viewport" content="width=device-width"><title>Demo site</title>' +
        '<h1>Demo host website</h1><p>The chat widget is in the bottom-right corner.</p>' +
        '<p><a href="/chatbot-admin/">Open the admin dashboard</a></p>' +
        '<script src="/api/widget.js" async></script>',
    );
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
  console.info(`Demo site:       http://localhost:${port}/`);
  console.info(`Admin dashboard: http://localhost:${port}/chatbot-admin/`);
  if (!process.env.ADMIN_PASSWORD)
    console.info('Admin login:     admin / demo-only-password (demo only)');
});
