// Real-provider example (OpenAI or Gemini + a local Milvus, or Qdrant with VECTOR_DB=qdrant). Needs a .env file in the repository root.
// After `pnpm build`, run: pnpm --filter @chatbot/example-express-server start (TICKET_CONTACT=ask|none|login changes what a ticket needs)
import express from 'express';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createChatbot } from 'rag-ai-chatbot';

const provider = process.env.LLM_PROVIDER ?? 'openai';
const PROVIDERS = {
  openai: { keyVar: 'OPENAI_API_KEY', defaultEmbedding: 'text-embedding-3-small' },
  gemini: { keyVar: 'GEMINI_API_KEY', defaultEmbedding: 'gemini-embedding-2' },
};
const selected = PROVIDERS[provider];
if (!selected) {
  console.error(`LLM_PROVIDER must be one of: ${Object.keys(PROVIDERS).join(', ')}`);
  process.exit(1);
}

const missing = [selected.keyVar, 'CHAT_MODEL', 'ADMIN_USER', 'ADMIN_PASSWORD'].filter(
  (name) => !process.env[name],
);
if (missing.length > 0) {
  console.error(`Missing in .env: ${missing.join(', ')}. See .env.example.`);
  process.exit(1);
}

/** Demo ticket store (lost on restart). */
const demoTickets = [];

// What a visitor must give before a ticket is created: 'ask' (the assistant asks for a name and
// email), 'none' (nothing is asked) or 'login' (only signed-in visitors). Set TICKET_CONTACT to try them.
const contact = process.env.TICKET_CONTACT ?? 'login';
if (!['ask', 'none', 'login'].includes(contact)) {
  console.error("TICKET_CONTACT must be 'ask', 'none' or 'login'.");
  process.exit(1);
}

// ---- Demo sign-in (NOT for production) ----------------------------------------------------------
// A made-up user, a session cookie and short-lived access tokens, all kept in memory, so you can try
// tickets.identify and ChatbotWidget.setAuth. A real app checks its own sign-in system instead.
const DEMO_USER = {
  name: 'Demo User',
  email: 'demo.user@example.invalid',
  userId: 'demo-user-1',
};
const TOKEN_LIFETIME_MS = 5 * 60_000;
const sessions = new Set(); // ids in the demo_session cookie
const accessTokens = new Map(); // access token -> expiry time (ms)

const sessionOf = (req) => {
  const match = /(?:^|;\s*)demo_session=([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie ?? '');
  return match && sessions.has(match[1]) ? match[1] : null;
};
const noStore = { 'Cache-Control': 'no-store' };

const chatbot = createChatbot({
  llm: {
    provider,
    apiKey: process.env[selected.keyVar],
    chatModel: process.env.CHAT_MODEL,
    // Token counts only (no message text), so it is safe to log. In a real app, send these to
    // your metrics system to watch cost and the prompt cache hit rate.
    onUsage: (u) =>
      console.info(
        `LLM usage ${u.provider}/${u.model}: input ${u.inputTokens} (cached ${u.cachedTokens}, written ${u.cacheWriteTokens}), output ${u.outputTokens}`,
      ),
    fallbackChatModels: (process.env.FALLBACK_CHAT_MODELS ?? '')
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean),
    embeddingModel: process.env.EMBEDDING_MODEL || selected.defaultEmbedding,
    // Matches the sample data in ./sample-faq.md (a made-up shop, not a real company).
    systemPrompt: [
      'You are the support assistant for Example Store, an online shop.',
      'Answer from the reference material about refunds, shipping, opening hours and warranty.',
      'Keep answers short and friendly. If you are not sure, say so instead of guessing.',
    ].join(' '),
  },
  // VECTOR_DB=milvus (default: a local Milvus on localhost:19530, no auth) or qdrant.
  // One collection per provider and dimension: a collection keeps the dimension it was created with.
  vectorDb:
    process.env.VECTOR_DB === 'qdrant'
      ? {
          provider: 'qdrant',
          url: process.env.QDRANT_URL ?? 'http://localhost:6333',
          apiKey: process.env.QDRANT_API_KEY || undefined,
          managedCollection: { name: `chatbot_managed_docs_${provider}_1024` },
        }
      : {
          provider: 'milvus',
          address: 'localhost:19530',
          managedCollection: { name: `chatbot_managed_docs_${provider}_1024` },
        },
  dashboard: { auth: { username: process.env.ADMIN_USER, password: process.env.ADMIN_PASSWORD } },
  widget: {
    // Brand images are served from ./public/brand (below): a white wordmark for the purple
    // header, and a mark on light purple for the assistant (the widget crops it to a circle).
    // Replace both with your own images.
    brand: { name: 'Example Store', logoUrl: '/brand/example-logo-white.svg' },
    assistant: {
      name: 'Example Store Support',
      avatarUrl: '/brand/example-avatar.svg',
      statusText: 'Online · replies instantly',
    },
    home: {
      subtitle: 'Ask about refunds, shipping, opening hours and warranty.',
      questions: [
        'How do I return an item?',
        'How long does delivery take?',
        'What are your opening hours?',
        'What does the warranty cover?',
      ],
    },
    theme: {
      mode: 'light',
      primaryColor: '#6200ee',
    },
    // RESPONSE_MODE=stream (word by word) or complete (whole answer at once).
    responseMode: process.env.RESPONSE_MODE === 'complete' ? 'complete' : 'stream',
  },
  tickets: {
    enabled: true,
    contact,
    // Who is this? Here: the demo user, when the request carries a demo access token that has not
    // expired. A real app checks its own token (signature, expiry, audience) or session cookie.
    identify: (req) => {
      const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
      const expiresAt = bearer ? accessTokens.get(bearer[1]) : undefined;
      return expiresAt !== undefined && expiresAt > Date.now() ? DEMO_USER : null;
    },
    // Demo only: tickets are kept in memory. In a real app, save them to your helpdesk,
    // database or support inbox here. Never log the visitor's details.
    onCreate: (ticket) => {
      const reference = `T-${randomUUID().slice(0, 8).toUpperCase()}`;
      demoTickets.push({ reference, ...ticket });
      // Only which fields arrived, never their values.
      const fields = ['name', 'email', 'phone', 'userId'].filter((key) => ticket[key]);
      console.info(
        `Support ticket ${reference} created (${ticket.reason}); fields: ${fields.join(', ') || 'none'}.`,
      );
      return { reference };
    },
  },
});

const app = express();
app.disable('x-powered-by');
app.use('/brand', express.static(fileURLToPath(new URL('./public/brand', import.meta.url))));

// Demo sign-in endpoints (same origin only; no CORS).
app.post('/demo/sign-in', (_req, res) => {
  const id = randomBytes(16).toString('hex');
  sessions.add(id);
  res.set({ ...noStore, 'Set-Cookie': `demo_session=${id}; Path=/; HttpOnly; SameSite=Lax` });
  res.json({ ok: true });
});
app.post('/demo/sign-out', (req, res) => {
  const id = sessionOf(req);
  if (id) sessions.delete(id);
  res.set({ ...noStore, 'Set-Cookie': 'demo_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
  res.json({ ok: true });
});
// Hands the signed-in session a 5-minute access token: what a mobile app gets from its own backend.
app.post('/demo/token', (req, res) => {
  res.set(noStore);
  if (!sessionOf(req)) return res.status(401).json({ error: 'not signed in' });
  const token = randomBytes(24).toString('base64url');
  accessTokens.set(token, Date.now() + TOKEN_LIFETIME_MS);
  res.json({ token, expiresInSeconds: TOKEN_LIFETIME_MS / 1000 });
});
// Makes every token issued so far expire now, to see the widget ask for a new one.
app.post('/demo/expire', (_req, res) => {
  for (const token of accessTokens.keys()) accessTokens.set(token, 0);
  res.set(noStore).json({ ok: true });
});

app.use(chatbot.middleware());
app.get('/', (_req, res) => {
  res.type('html').send(`<!doctype html>
<meta name="viewport" content="width=device-width">
<title>rag-ai-chatbot demo</title>
<body style="font-family: system-ui, sans-serif; padding: 16px; max-width: 640px">
<h1>rag-ai-chatbot demo</h1>
<p><a href="/chatbot-admin/">Admin dashboard</a> · <a href="/api/embed">Mobile embed page</a></p>
<p>Tickets: <b>contact = ${contact}</b> (set TICKET_CONTACT to ask, none or login).</p>
<p>Demo visitor: <b id="state">checking…</b></p>
<p>
  <button id="sign-in">Sign in</button>
  <button id="sign-out">Sign out</button>
  <button id="expire" title="Makes the current access token expire, so the next ticket request needs a new one">Expire token</button>
</p>
<pre id="notes" style="white-space: pre-wrap; font-size: 12px"></pre>
<script>
  const $ = (id) => document.getElementById(id);
  const note = (text) => { $('notes').textContent = new Date().toLocaleTimeString() + '  ' + text + '\\n' + $('notes').textContent; };
  const post = (path) => fetch(path, { method: 'POST' });
  let signedIn = false;
  const show = () => { $('state').textContent = signedIn ? 'signed in (Demo User)' : 'signed out'; };

  // Asks the demo server for a fresh access token and gives it to the widget (in memory only).
  async function giveToken() {
    const res = await post('/demo/token');
    signedIn = res.ok;
    window.ChatbotWidget?.setAuth(res.ok ? (await res.json()).token : null);
    show();
    return res.ok;
  }

  $('sign-in').onclick = async () => { await post('/demo/sign-in'); await giveToken(); note('signed in, token given to the widget'); };
  $('sign-out').onclick = async () => { await post('/demo/sign-out'); signedIn = false; window.ChatbotWidget?.setAuth(null); show(); note('signed out, token removed'); };
  $('expire').onclick = async () => { await post('/demo/expire'); note('the current token has expired (the widget does not know yet)'); };

  function ready() {
    // The server did not accept the token: get a new one (the widget waits about 10 seconds).
    ChatbotWidget.on('auth', async () => { note('auth event: asking for a new token'); note((await giveToken()) ? 'new token given' : 'no new token: the session has ended, so the visitor is signed out'); });
    ChatbotWidget.on('ticket', () => note('ticket event: a support ticket was created'));
    giveToken();
    setInterval(() => { if (signedIn) giveToken(); }, 4 * 60 * 1000); // refresh before the 5 minutes are up
  }
  if (window.ChatbotWidget) ready(); else window.addEventListener('chatbot:ready', ready, { once: true });
</script>
<script src="/api/widget.js" async></script>`);
});

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, () => {
  console.info(
    `Provider: ${provider} / ${process.env.CHAT_MODEL}${process.env.FALLBACK_CHAT_MODELS ? ` (fallback: ${process.env.FALLBACK_CHAT_MODELS})` : ''}`,
  );
  console.info(`Site:  http://localhost:${port}/`);
  console.info(`Admin: http://localhost:${port}/chatbot-admin/`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => chatbot.close().finally(() => process.exit(0))));
}
