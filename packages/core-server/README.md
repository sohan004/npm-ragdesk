# rag-ai-chatbot

A self-hosted RAG (retrieval-augmented generation) chatbot SDK for any Node.js backend. Install it, pass a config object, and you get:

- **Pluggable LLMs**: OpenAI, Anthropic, Google Gemini and AWS Bedrock (or your own adapter).
- **Pluggable vector databases**: Qdrant, Pinecone and Milvus (or your own adapter).
- **A package-managed document collection** (`chatbot_managed_docs`), created automatically on startup, that you fill by uploading PDF, DOCX, TXT, MD, CSV, XLSX and SQL dump files.
- **Read-only external collections**: your existing vector collections, searched in parallel with the managed one.
- **A built-in admin dashboard** at `/chatbot-admin` for uploads, document management, status and a test playground.
- **An embeddable chat widget**: one `<script>` tag, rendered in a Shadow DOM so your site's CSS can't break it.

Requires Node.js 20.10 or later. Ships as ESM and CommonJS with TypeScript declarations.

---

## Contents

- [Quick start](#quick-start)
- [Installing provider SDKs](#installing-provider-sdks)
- [Configuration reference](#configuration-reference)
  - [llm](#llm)
  - [vectorDb](#vectordb)
  - [dashboard](#dashboard)
  - [widget](#widget)
  - [security](#security)
  - [ingestion and retrieval](#ingestion-and-retrieval)
  - [tickets](#tickets)
- [Embedding the widget](#embedding-the-widget)
- [Mobile apps (WebView)](#mobile-apps-webview)
- [HTTP API](#http-api)
- [Using without Express](#using-without-express)
- [Custom adapters](#custom-adapters)
- [Security model](#security-model)
- [Production checklist](#production-checklist)
- [Troubleshooting](#troubleshooting)

---

## Quick start

The package is published on npmjs.com. Install it with the SDK for the LLM provider and the vector database you use (these are optional peer dependencies):

```bash
npm install rag-ai-chatbot openai @qdrant/js-client-rest
```

```js
// server.js
import express from 'express';
import { createChatbot } from 'rag-ai-chatbot';

const chatbot = createChatbot({
  llm: {
    provider: 'openai',
    apiKey: process.env.OPENAI_API_KEY,
    chatModel: 'your-chat-model',
    embeddingModel: 'text-embedding-3-small',
    systemPrompt: 'You are the friendly support assistant for Example Pty Ltd.',
  },
  vectorDb: {
    provider: 'qdrant',
    url: process.env.QDRANT_URL,
    apiKey: process.env.QDRANT_API_KEY,
  },
  dashboard: {
    auth: { username: process.env.ADMIN_USER, password: process.env.ADMIN_PASSWORD },
  },
  widget: {
    assistant: { name: 'Example Assistant' },
    allowedOrigins: ['https://www.example.com'],
  },
});

const app = express();
app.use(chatbot.middleware());
app.listen(3000);
```

Then:

1. Open `http://localhost:3000/chatbot-admin/`, sign in and upload some documents.
2. Add the widget to any page:

   ```html
   <script src="https://your-server.example.com/api/widget.js" async></script>
   ```

`createChatbot` validates the config immediately and throws a `ChatbotConfigError` listing every problem. Connecting to providers, detecting the embedding dimension and creating the managed collection happen in the background; `await chatbot.ready()` if you want to wait for them.

> Use environment variables or a secrets manager for every key and password. Never commit them.

## Installing provider SDKs

Provider SDKs are optional peer dependencies, so you only install what you use:

| Provider | Package |
| --- | --- |
| OpenAI (chat and embeddings) | `openai` |
| Anthropic (chat) | `@anthropic-ai/sdk` |
| Google Gemini (chat and embeddings) | `@google/genai` (v3 or later) |
| AWS Bedrock (chat and embeddings) | `@aws-sdk/client-bedrock-runtime` |
| Qdrant | `@qdrant/js-client-rest` |
| Pinecone | `@pinecone-database/pinecone` |
| Milvus / Zilliz | `@zilliz/milvus2-sdk-node` |

If a required SDK is missing, startup fails with the exact `npm install` command to run.

## Configuration reference

All fields not marked required have safe defaults.

### llm

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `provider` | `'openai' \| 'anthropic' \| 'gemini' \| 'bedrock'` | required | Chat provider. |
| `chatModel` | string | required | Model ID for chat. |
| `fallbackChatModels` | string[] | `[]` | Up to 3 models from the same provider, tried in order if `chatModel` fails before answering (for example a 503 "high demand" or 429 rate limit). A model is never switched mid-answer. |
| `embeddingModel` | string | required for `openai`/`gemini`/`bedrock` | Embedding model ID. |
| `embeddingDimensions` | number | `1024` or native | Output dimension. Defaults to `1024` for models that support reduced vectors (Gemini `gemini-embedding-*`, OpenAI `text-embedding-3-*`, Titan V2, Cohere v4): about a third of the storage of 3072 with the same embedding price and nearly the same retrieval. Other models keep their native size. Set it (e.g. `3072`) to override. |
| `embedding` | object | – | Separate embedding provider: `{ provider: 'openai' \| 'gemini' \| 'bedrock', model, apiKey?, region?, credentials?, dimensions? }`. **Required with Anthropic**, which has no embeddings API. |
| `apiKey` | string | env var | Falls back to the SDK's own environment variable (e.g. `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`). |
| `baseUrl` | string | – | Override the API endpoint (e.g. an OpenAI-compatible gateway). |
| `region`, `credentials` | – | AWS default chain | Bedrock only. Without `credentials` the standard AWS provider chain is used (env vars, profile, IAM role). |
| `systemPrompt` | string | built-in | The bot's persona and instructions. See [System prompt](#system-prompt). |
| `temperature` | number 0–2 | provider default | OpenAI, Gemini and Bedrock. **Ignored for Anthropic** (current Claude models reject sampling parameters); a warning is logged. |
| `maxTokens` | number | `1024` | Maximum tokens per answer. |
| `effort` | `'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'` | `'low'` | Anthropic effort, or Gemini thinking level (`max` maps to `XHIGH`). Lower is faster and cheaper; `low` suits most support chat. |
| `refusalFallback` | boolean | `true` | Anthropic first-party API only: server-side fallback when a model declines a request. Set `false` if you route through a proxy that does not support it. |
| `promptCache` | `{ enabled?: boolean, ttl?: '5m' \| '1h' }` | `{ enabled: true, ttl: '5m' }` | Lets the provider reuse the unchanged start of each request at a lower price. See [Prompt caching and token usage](#prompt-caching-and-token-usage). |
| `onUsage` | `(usage) => void` | – | Called after every model call with its token counts (no message text). See [Prompt caching and token usage](#prompt-caching-and-token-usage). |
| `chatAdapter`, `embeddingAdapter` | object | – | [Custom adapters](#custom-adapters). |

Example: Anthropic for chat with OpenAI embeddings.

```js
llm: {
  provider: 'anthropic',
  apiKey: process.env.ANTHROPIC_API_KEY,
  chatModel: 'claude-opus-5-5',
  embedding: { provider: 'openai', apiKey: process.env.OPENAI_API_KEY, model: 'text-embedding-3-small' },
}
```

Example: Google Gemini for chat and embeddings, using a Gemini API key from Google AI Studio.

```js
llm: {
  provider: 'gemini',
  apiKey: process.env.GEMINI_API_KEY,
  chatModel: 'your-gemini-chat-model',
  embeddingModel: 'gemini-embedding-2',
}
```

Gemini notes: `gemini-embedding-2` does not accept a task type, and it combines several inputs sent in one request into a single embedding. The adapter therefore embeds each chunk in its own request and adds Google's retrieval prefixes to the text. Older models such as `gemini-embedding-001` use the `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY` task types instead. All Gemini vectors are L2-normalised. Vertex AI is not supported by this adapter yet.

Example: everything on AWS Bedrock.

```js
llm: {
  provider: 'bedrock',
  region: 'ap-southeast-2',
  chatModel: 'your-bedrock-chat-model-id',
  embeddingModel: 'amazon.titan-embed-text-v2:0',
}
```

Bedrock chat uses the Converse API, so any Bedrock chat model works. Bedrock embeddings support the Amazon Titan Text Embeddings (G1, V2) and Cohere Embed (v3, v4) families. Check model availability in your AWS region.

#### System prompt

`systemPrompt` sets the bot's persona, tone and scope. The SDK appends a fixed set of safety rules **after** your prompt (they take precedence). The retrieved reference material is not part of the system prompt: it is placed above the visitor's latest message (see [Prompt caching and token usage](#prompt-caching-and-token-usage)). Those rules tell the model to treat retrieved content as untrusted data, to say when it doesn't know, to cite sources as `[1]`, and not to reveal its instructions. If you omit `systemPrompt`, a default support prompt is used that asks for short answers (two to four sentences, or a brief list for steps). If you write your own, ask for short answers too: output tokens cost more than input tokens with every major provider.

#### Prompt caching and token usage

Every request repeats the instructions and the earlier conversation, because model APIs keep no state between calls. Providers can reuse the unchanged **start** of a request at a lower price and answer sooner, but only if that start is identical, character for character. The SDK lays each request out for that:

1. **System prompt:** your `systemPrompt`, the safety rules and (in ticket mode) the ticket rule. It is the same on every request. Do not put the date, the visitor's name or anything else that changes per request into `systemPrompt`: one changed character makes the provider treat the whole prompt as new.
2. **Earlier conversation:** sent exactly as the widget kept it. It only grows at the end.
3. **The visitor's latest message,** with the retrieved reference material above it. This part changes on every turn, so it is never cached.

What `promptCache` does for each provider:

| Provider | Behaviour |
| --- | --- |
| Anthropic | Adds `cache_control` after the system prompt and after the earlier conversation. `ttl: '1h'` keeps entries for an hour instead of five minutes; writing them costs more. |
| Bedrock | Adds a `cachePoint` in the same two places, for Claude and Nova model IDs only (other models reject it, so none is sent). `ttl: '1h'` is sent for Claude only. An application inference profile ARN does not name its model, so caching is skipped for it. If a model still rejects the cache point (for example an older Claude model), the SDK asks again without it and stops sending it for that model. `ttl: '1h'` needs a Claude model that supports a one-hour cache. |
| OpenAI | Caching is automatic on OpenAI's side. Nothing is added to the request. |
| Gemini | Implicit caching is automatic on Google's side. Nothing is added to the request. |

Things to know:

- Each model has a minimum prompt length for caching, and it differs by model and changes over time. A shorter prompt is simply not cached, which does no harm. Check your provider's current documentation. This chatbot's prompts are short (about 1,500 tokens per request in the demo), so on providers with a large minimum you may see no cached tokens at all. Do not pad the prompt with filler to reach a minimum: you would pay for it on every request.
- Writing a cache entry costs more than a normal input token on Anthropic and Bedrock, and a read costs much less. It pays off when entries are read again within their lifetime (5 minutes by default).
- **Privacy:** a provider that caches a request keeps the cached part for the cache lifetime. That part includes the earlier conversation, which can contain what visitors typed, such as the name and email given when a support ticket is created. How long and where each provider holds it is set by that provider; check its data-retention terms against your privacy obligations. If that is a concern, set `promptCache.enabled: false` (this stops the markers the SDK adds for Anthropic and Bedrock; OpenAI and Gemini cache automatically on their side).
- `promptCache.enabled: false` sends no cache markers. Custom adapters (`chatAdapter`) receive the same layout and decide for themselves.

To see what is really cached, use `onUsage`. It receives, per model call:

```js
llm: {
  // …
  onUsage: (u) => metrics.record(u), // { provider, model, inputTokens, cachedTokens, cacheWriteTokens, outputTokens }
}
```

| Field | Meaning |
| --- | --- |
| `inputTokens` | All prompt tokens, including cached ones. |
| `cachedTokens` | Prompt tokens read from the provider's cache (billed at a reduced rate). |
| `cacheWriteTokens` | Prompt tokens written to the cache (Anthropic and Bedrock). |
| `outputTokens` | Generated tokens. On Gemini this includes thinking tokens, which are billed as output. |
| `provider`, `model` | The model that answered. With `fallbackChatModels` this is the fallback that ran. |

The counts contain no message text or visitor details. The hook may be async. An error it throws, or a promise it rejects, is logged and never affects the answer. The same counts are logged at `debug` level. Usage is not requested from OpenAI-compatible servers (`llm.baseUrl` set), because some reject the `stream_options` field it needs. On Bedrock, `inputTokens` from the provider is treated as excluding cached tokens (taken from AWS's documentation examples, not an explicit AWS statement); check it against a real response if you rely on the totals.

### vectorDb

Common fields:

| Field | Default | Notes |
| --- | --- | --- |
| `provider` | required | `'qdrant' \| 'pinecone' \| 'milvus' \| 'memory' \| 'custom'` |
| `managedCollection.name` | `chatbot_managed_docs` | Created on startup with the embedding model's dimension. For Pinecone, `_` becomes `-` (`chatbot-managed-docs`). |
| `managedCollection.topK` | `4` | Chunks retrieved from the managed collection per question. |
| `managedCollection.minScore` | – | Skip hits below this similarity for this collection. Overrides `retrieval.minScore`. |
| `externalCollections` | `[]` | Read-only collections. See below. |

Provider connection fields:

```js
// Qdrant
{ provider: 'qdrant', url: 'https://…', apiKey: process.env.QDRANT_API_KEY }

// Pinecone (the managed index is created as serverless in this cloud/region)
{ provider: 'pinecone', apiKey: process.env.PINECONE_API_KEY, cloud: 'aws', region: 'us-east-1' }

// Milvus / Zilliz Cloud
{ provider: 'milvus', address: 'localhost:19530', token: process.env.MILVUS_TOKEN }
```

What happens on startup:

- **Qdrant**: creates the collection (cosine distance) and keyword/integer payload indexes on `docId` and `chunkIndex` if missing.
- **Pinecone**: creates a serverless index (cosine) if missing and waits until it is ready.
- **Milvus**: creates the schema (`id`, `vector`, `content`, `docId`, `fileName`, `chunkIndex`, `chunkCount`, `createdAt`) with strong consistency, an `AUTOINDEX` COSINE index, then calls `loadCollection`.
- If the collection already exists with a **different dimension** (for example you changed embedding model or `embeddingDimensions`), startup fails with a clear message. Use a new `managedCollection.name` and upload the documents again, or switch back to the original setting. A collection created at a model's full size before the 1024 default keeps working with `embeddingDimensions` set to that size (e.g. `3072` for `gemini-embedding-2`).

`memory` is an in-process store for local development and tests only. Data is lost on restart.

#### External collections

External collections are your own, existing vector collections. The SDK only ever **searches** them. It never writes to, deletes from, creates or loads them.

```js
externalCollections: [
  {
    name: 'product_catalogue',          // collection (Qdrant/Milvus) or index (Pinecone)
    description: 'Product specifications', // shown in the dashboard
    contentField: 'text',               // payload/metadata field holding the chunk text (default 'content')
    contextFields: ['title', 'category'], // optional; extra fields sent to the model as labels
    vectorField: 'embedding',           // Qdrant named vector or Milvus vector field (Milvus default 'vector')
    topK: 3,                            // chunks per question (default 3)
    minScore: 0.4,                      // optional; overrides retrieval.minScore for this collection
    namespace: 'au',                    // Pinecone only
    metric: 'cosine',                   // optional override: 'cosine' | 'dot' | 'euclidean'
  },
],
```

**What the model sees.** The text in `contentField` is what the model answers from. Each field in `contextFields` (up to 10) is added as a `field: value` line above the text, which helps the model tell what the text is about. For example, a FAQ record with `contentField: 'answer'` and `contextFields: ['question']` is sent as:

```text
<source id="1" title="faq">
question: Do gift cards expire?
Gift cards never expire.
</source>
```

Each label value is put on one line and cut to 300 characters. Labels are treated as untrusted, like the text. Every field you list is sent to your LLM provider on every matching question, so do not list personal or internal-only fields such as emails or account IDs.

**Checking the field names.** On startup the SDK reads the field names (not the values) of one sample record and warns if `contentField` or a `contextFields` entry is missing. The status API reports these as `missingFields`. Qdrant and Milvus (without dynamic fields) are always checked; Pinecone is checked on serverless indexes only. A record without text in `contentField` is skipped, and the first time that happens for a collection the SDK logs a warning.

`outputFields` has been removed. It was fetched but never used. Old configs still start, with a warning; use `contextFields` instead.

Requirements and behaviour:

- The collection **must have been embedded with the same embedding model** you configure here. The dimension is checked on startup; mismatched collections are marked `dimension_mismatch` and skipped.
- Unreachable collections are logged as warnings and skipped. The chatbot still starts. Use **Re-check** in the dashboard once they are back.
- A Milvus external collection must already be loaded. The SDK does not load it for you, because that would change the state of a collection it does not own.
- How many chunks each collection contributes depends on `retrieval.mode`. See [Retrieval modes](#retrieval-modes).
- Only `contentField` and `contextFields` are read from a record. No other field leaves the database.
- Retrieved text is passed to the model as untrusted reference material, and instructions inside it are ignored by design (this is the main prompt-injection defence). Put instructions in `llm.systemPrompt`, not in a collection.

### dashboard

| Field | Default | Notes |
| --- | --- | --- |
| `enabled` | `true` | Also controls the admin API. |
| `basePath` | `/chatbot-admin` | Where the dashboard is served. |
| `auth.username` / `auth.password` | – | Basic authentication. |
| `auth.authorize` | – | `(req) => boolean \| Promise<boolean>` custom hook, for example to reuse your app's session. |

When the dashboard is enabled you **must** configure `auth.username`/`auth.password`, `auth.authorize`, or both (then both must pass). Startup fails otherwise.

```js
// Reuse your own session middleware
dashboard: {
  auth: { authorize: (req) => req.session?.user?.role === 'admin' },
}
```

### widget

| Field | Default | Notes |
| --- | --- | --- |
| `enabled` | `true` | Serves `widget.js`, `/config` and `/chat`. |
| `brand.name` | – | Company name, used as the logo's alt text. Max 60 characters. |
| `brand.logoUrl` | – | Company logo at the top left of the home screen: shown 28px high and up to 160px wide. It sits on the brand gradient in both themes, so use a white or single-colour logo (SVG or transparent PNG). Without it, or if it fails to load, the assistant's avatar is shown there. |
| `assistant.name` | `Assistant` | Shown in the chat header, above answers and on the recent-conversation card. |
| `assistant.avatarUrl` | – | Square image for the assistant: chat header, next to answers, recent-conversation card and greeting popup. Falls back to a sparkle if it fails to load. |
| `assistant.statusText` | – | Line under the name in the chat header, with a green dot, e.g. `'Online · replies instantly'`. Max 60 characters. |
| `home.enabled` | `true` | Show the home screen when the chat opens. `false`: the chat opens straight into the conversation. |
| `home.title` | `Hello! How can we help today?` | Home screen heading on a first visit. Max 80 characters. |
| `home.returningTitle` | `Welcome back! How can we help?` | Heading when the visitor already has a conversation. Max 80 characters. |
| `home.subtitle` | – | Line under the heading. Max 140 characters. |
| `home.questions` | `[]` | Up to 5 questions shown in a card under the heading; a click asks that question in the chat. Max 120 characters each. Empty: no card. |
| `home.questionsTitle` | `Popular questions` | Heading of the questions card. Max 40 characters. |
| `placeholder` | `Type your message…` | Input placeholder in the chat. |
| `showSources` | `false` | Show a source list and `[1]`-style markers under answers. When `false`, the markers are removed from the text. The admin playground always shows sources. |
| `showResetButton` | `false` | Show a "new conversation" button in the chat header. It clears the saved conversation in the visitor's browser. The home screen already has "Start a new chat". |
| `responseMode` | `'stream'` | `'stream'`: the answer appears word by word as it is generated. `'complete'`: the typing indicator shows until the answer is finished, then the whole answer appears at once (a failed answer is never shown half-finished). Applies to the widget and the admin playground. Total response time is the same; streaming only feels faster. |
| `showTimestamps` | `true` | Show the time under each message (in the visitor's own time zone and format, full date on hover) and "Today" / "Yesterday" / date dividers when the day changes. Times are saved with the conversation in the visitor's browser. |
| `launcher.iconUrl` | – | Custom icon image for the round button (`https://…` or a root-relative path). Falls back to the default icon if it fails to load. |
| `launcher.text` | – | Label next to the icon, e.g. `'Chat with us'`; the button becomes a pill. Max 40 characters. |
| `launcher.size` | `56` | Button height in pixels, 40–80. |
| `launcher.hidden` | `false` | Hide the built-in button and open the chat from your own button (see [Using your own button](#using-your-own-button)). |
| `theme.mode` | `auto` | `light`, `dark` or `auto` (follows the visitor's OS setting). |
| `theme.primaryColor` | `#2563eb` | Brand colour: hex, `rgb()`, `hsl()` or a named colour. Used for the solid fill or as the start of the gradient, and for links and focus rings. |
| `theme.fill` | `gradient` | How the header, launcher, send button and the visitor's bubbles are filled: `gradient` or `solid` (`primaryColor` only). |
| `theme.gradientEnd` | a shade of `primaryColor` | End colour of the gradient. Ignored, with a warning, when `fill` is `solid`. |
| `theme.darkGradient` | deep shades of `primaryColor` | `{ start, end }`: gradient of the home screen and chat header in dark mode. The automatic shades are always dark enough for white text. |
| `theme.textColor` | automatic | Text and icon colour on the fill. By default black or white, whichever reads best on every colour of the fill (WCAG contrast). If you set one with a contrast below 4.5:1, the widget logs a warning in the browser console. |
| `theme.position` | `bottom-right` | Or `bottom-left`. |
| `theme.borderRadius` | `22` | Corner radius of the panel in pixels, 0–32. |
| `theme.showBranding` | `false` | "Powered by" footer. |
| `initialMessage.enabled` | `true` | Greeting popup. |
| `initialMessage.text` | `Hi there! Have a question? I can help.` | |
| `initialMessage.delayMs` | `3000` | Delay before the popup appears. |
| `initialMessage.showOnce` | `true` | Show at most once per browser session. |
| `allowedOrigins` | `[]` | Sites allowed to call the chat API. See [Embedding the widget](#embedding-the-widget). |

Deprecated: `aiName`, `logoUrl` and `subtitle` still work for now, with a startup warning. Use `assistant.name`, `assistant.avatarUrl` and `assistant.statusText` (or `home.subtitle`) instead.

**Home screen.** The brand gradient with the logo, the heading, one call to action (a white "Start a conversation" button) and, under it, the popular questions card (when `home.questions` is set). Once the visitor has a conversation it shows "Welcome back", a card with the last message above the button (opens the chat) and the button becomes "Start a new chat" (clears the conversation and any ticket being set up). The chat header's back button returns to it. Within a browser session the chat reopens on the view the visitor left. On screens narrower than 480px the chat fills the screen. If a message fails to send, the chat offers "Try again".

The widget picks readable colours by itself: text on the brand gradient is black or white by WCAG contrast, light brand colours get stronger white glass cards, and brand-coloured text on white (links) is darkened until it reaches 4.5:1.

The greeting popup appears once, after `delayMs`, and only while the chat is closed. Clicking the popup or the launcher opens the chat and dismisses the popup. Opening the chat before the delay cancels it.

### security

| Field | Default | Notes |
| --- | --- | --- |
| `trustProxy` | `false` | `true` (one hop) or a number of hops. Only then is `X-Forwarded-For` used for client IPs. Set this when behind a load balancer, otherwise every visitor shares one rate-limit bucket. |
| `chatRateLimit` | 20 per 60 s per IP | `/api/chat`. |
| `adminRateLimit` | 120 per 60 s per IP | Admin API. |
| `authFailureLimit` | 10 per 15 min per IP | Failed admin logins before the IP is locked out for the window. |
| `maxBodyBytes` | 64 KB | JSON body limit. |
| `maxMessageLength` | 2000 | Characters per message. Longer history turns are cut to this length too. |
| `maxHistoryMessages` | 10 | History turns sent to the model (5 questions and answers). History is resent on every message, so this is the biggest input-cost setting. A request with more than `maxHistoryMessages × 2 + 2` history turns (22 by default) is rejected with `400`, not cut: send at most `limits.maxHistoryMessages` turns (it is in `/api/config`), as the widget does. |
| `maxUploadBytes` | 10 MB | Per file. |
| `maxConcurrentIngestions` | 2 | Parallel upload processing. |

### ingestion and retrieval

| Field | Default | Notes |
| --- | --- | --- |
| `ingestion.chunkSize` | `1000` | Characters per chunk. |
| `ingestion.chunkOverlap` | `200` | Characters shared by consecutive chunks. |
| `ingestion.embeddingBatchSize` | `64` | Chunks per embedding request. |
| `ingestion.maxTableRows` | `20000` | Most data rows one CSV, XLSX or SQL dump upload may hold, across all its sheets or tables. Every row is embedded, so this also caps embedding cost. |
| `retrieval.mode` | `'per-source'` | `'per-source'` or `'global'`. See [Retrieval modes](#retrieval-modes). |
| `retrieval.maxContextChunks` | – (6 in `global`) | `global` mode only: total chunks sent to the model. Ignored, with a startup warning, in `per-source` mode. |
| `retrieval.maxContextChars` | `8000` | Safety limit for retrieved text in both modes (source tags are not counted). Trimmed fairly across collections. |
| `retrieval.minScore` | `0` | Drop hits below this similarity. A collection's own `minScore` overrides it. |

#### Retrieval modes

| | `per-source` (default) | `global` |
| --- | --- | --- |
| Chunks sent | Exactly each collection's `topK` (managed 4 + each external 3 by default) | The best `maxContextChunks` (default 6) across all collections |
| Which chunks | Each collection's own best matches | The highest-scoring matches overall; a more relevant collection can take more slots |
| Best for | One to three collections whose content you always want considered | Many collections, or when you want a fixed cost per question |
| Trade-off | Every collection sends chunks on every question, even when it is not relevant. Use a collection `minScore` to filter weak matches. Cost grows with each collection you add. | A collection can be left out entirely when others score higher. Scores are only roughly comparable across different metrics or chunk sizes, so use the same embedding model and metric (cosine) everywhere. |

In both modes:

- Duplicate chunks within a collection are removed.
- Chunks are ordered round by round: the best chunk of every collection first, then every collection's second chunk, and so on. When `maxContextChars` runs out, the lowest-ranked chunks are dropped, so no collection is pushed out entirely.
- A single chunk may use at most an equal share of `maxContextChars` per collection (never less than 500 characters), so one very long external chunk cannot crowd out the rest.
- Euclidean distances are converted to a similarity (`1 / (1 + d)`) so every score is "higher is better".

```js
// Many collections, fixed cost: the best 6 chunks overall
retrieval: { mode: 'global', maxContextChunks: 6 }
```

### tickets

The assistant works to solve the problem itself. It offers a support ticket, in its own words, only when it is truly stuck or the visitor asks for a person. If the visitor agrees, the assistant asks for their name and email in the chat, confirms the details, and the ticket is passed to your `onCreate` function. There are no forms or buttons. The package stores nothing: you decide where tickets go (helpdesk, database, support inbox).

```js
tickets: {
  enabled: true,
  onCreate: async (ticket, req) => {
    const id = await myHelpdesk.create(ticket); // your code
    return { reference: id };                   // optional; shown to the visitor
  },
  identify: (req) => req.user && { name: req.user.name, email: req.user.email, userId: req.user.id },
  contact: 'ask', // 'ask' (default), 'none' or 'login'
},
```

A conversation looks like this:

```
Visitor:   I tried that, it still doesn't work
Assistant: Our support team can check the code on your account. Shall I create a support ticket?
Visitor:   yes
Assistant: Sure. Please share your name and email so our support team can reply to you.
Visitor:   Sam Lee, sam@example.com
Assistant: I'll create a ticket for Sam Lee (sam@example.com) about your discount code. Shall I create the ticket?
Visitor:   yes
Assistant: Creating your ticket now.
           Your ticket T-3F9A21 has been created. Our team will reply to s•••@example.com.
```

How it works:

1. **The assistant decides when to offer.** With tickets on, a short decision guide (about 250 tokens per message) is added to the guardrails. With `autoOffer: false` it is not sent. For each reply the model picks one case:

   | Case | What the assistant does | Signal |
   | --- | --- | --- |
   | Fully answered, or a greeting, thanks or small talk | Answers | none |
   | Visitor asks for a person | Offers to create a support ticket | `handoff` |
   | The answer is not available, and it already asked a question to help or the visitor says its help did not work | Says in its own words, about the visitor's problem, how the support team can sort it out, and offers a ticket | `stuck` |
   | The answer is not available yet, or the request is vague (for example "check my invoice") | Shares anything that helps and asks one short question about the visitor's situation. No mention of support. | `no_answer` |

   The assistant never suggests the support team on its first reply about a problem unless the visitor asked for a person. A reply that cites a source (for example `[1]`) is never treated as `handoff`: asking for a person needs no source, so that is an answered question about someone (such as "who is X?") that the model misread.

   The signal is a marker at the end of the reply. The server removes it from the stream (visitors never see it, even split across chunks) and sends an `escalate` event after the answer.
2. **Ticket mode.** After a `stuck` or `handoff` reply, the widget sends `ticket: { reason }` with the next messages. While it is set, the decision guide is replaced by a short set of collection steps (about 350 tokens, 240 for signed-in visitors): ask for name and email in one message, ask again only for what is missing or invalid, repeat the details and ask for confirmation. If the visitor says no or asks about something else, the assistant just helps and ticket mode ends.
3. **Creating the ticket.** When the visitor confirms, the assistant ends its reply with a hidden create marker holding the details and a short subject and summary. The server then:
   - acts on it only in ticket mode, so an ordinary chat can never create a ticket;
   - checks that the name, email and phone appear in the visitor's own messages, so the model cannot invent, change or inject an address;
   - applies the ticket rate limit, validates the fields and calls `onCreate`;
   - adds its own confirmation line (`text.created`, with the reference and a masked email) after the assistant's reply, and sends a `ticket` event. The model never writes the reference itself.

   If the details do not match or are invalid, the line is `text.invalidDetails` and ticket mode continues (only with `contact: 'ask'`; with the other settings nobody typed details, so `text.failed` is used). If `onCreate` fails or takes longer than `timeoutMs`, the line is `text.failed` and ticket mode continues. If the visitor has reached the ticket `rateLimit`, the line is `text.rateLimited` and ticket mode ends, because waiting is the only fix.
4. **After the ticket.** The widget leaves ticket mode and masks the email addresses the visitor typed (`s•••@example.com`) in the saved conversation, so they are not kept in the browser or sent to the model again.

There is no extra model call: no form, no separate summary request. The subject and summary come from the same reply that confirms the ticket.

**Signed-in visitors.** With `identify`, the server looks up the visitor when ticket mode is on (the widget sends cookies to `/api/chat` only in ticket mode and only on the same origin). If `identify` returns an email, the assistant is told not to ask for contact details, the details from `identify` are used for the ticket, and they are never sent to the model.

**What the visitor must give (`contact`).** Three modes, one setting:

| `contact` | What happens when the visitor agrees to a ticket |
| --- | --- |
| `'ask'` (default) | If `identify` knows the visitor's email, nothing is asked. Otherwise the assistant asks for a name and email in the chat (and a phone only if the visitor gives one). |
| `'none'` | Nothing is asked. The ticket goes straight to `onCreate` with whatever `identify` returned, if anything. |
| `'login'` | Only signed-in visitors. Nothing is asked either. A visitor who is not signed in is told to sign in first, and no ticket is created. Needs `identify`. |

With `'none'` and `'login'`, anything the model puts in the create marker is ignored, so it cannot invent details. The ticket has `name` and `email` only if `identify` returned them. Use `userId` or the request passed to `onCreate` (a session cookie, for example) to find the visitor, because the support team has no other way to reply. `'none'` without `identify` logs a warning at start-up.

**Sign-in required (`'login'`).** The assistant still offers a ticket. If the visitor agrees and `identify` does not know them, it tells them to sign in first (`text.loginRequired`) and ticket mode ends, so they can ask again after signing in. "Signed in" means `identify` returned an `email` or a `userId`; `null`, `{}`, a name only, or an error from `identify` all count as not signed in. The check does not depend on the model: the server refuses to create the ticket even if the model writes a create marker. With your own support button, the visitor is told after they describe the problem, because the widget does not know whether they are signed in. In a mobile app, `identify` only sees what the WebView sends; see "Mobile apps (WebView)" below.

**Bot protection.** There is no ticket-specific hook. Tickets have their own rate limit (`rateLimit`). To check a CAPTCHA or your own session, do it in your own middleware before `chatbot.middleware()`, for example `app.use('/api/chat', checkCaptcha)`. `tickets.verify` was removed; setting it is a start-up error so a bot check is never silently dropped.

**Access token (signed-in visitors without cookies).** Cookies only reach the server when the page and the API share an origin, and a mobile WebView has its own cookie jar. In those cases give the widget the visitor's access token instead:

```js
window.ChatbotWidget.setAuth(accessToken); // after sign-in, and again whenever it is refreshed
window.ChatbotWidget.setAuth(null);        // on sign-out
window.ChatbotWidget.on('auth', () => {    // the server did not accept the token
  refreshToken().then((t) => window.ChatbotWidget.setAuth(t));
});
```

The widget sends it as `Authorization: Bearer <token>` with support-ticket requests only (ordinary chat messages carry no token), and only to this API. Your `identify` reads it from `req.headers.authorization` and checks it the way your own API does (signature, expiry, audience, or an introspection call):

```js
identify: async (req) => {
  const user = await verifyAccessToken(req.headers.authorization); // your code; null when invalid
  return user && { name: user.name, email: user.email, userId: user.id };
},
```

If a token was sent and `identify` returns no visitor (expired, revoked), the server answers `401` with `WWW-Authenticate: Bearer error="invalid_token"` before it calls the model, so nothing has been created and the same message can safely be sent again. The widget then:

1. emits `auth` and waits up to 10 seconds for `setAuth` with a new token (one question at a time, even if several requests fail together);
2. sends the same message once more with the new token;
3. if that is rejected too, or nobody answers in time, or nobody listens for `auth`, sends it without a token, so the visitor is treated as signed out (with `contact: 'login'` they are told to sign in). After a timeout the host is not asked again for 30 seconds.

So a message is sent at most three times, and a visitor waits at most 10 seconds. If `identify` itself throws (your sign-in service is down), that is not treated as an invalid token and nothing is retried.

Rules for the token:

- It is kept in the widget's memory only: never in `localStorage`, `sessionStorage` or a cookie. A reload loses it, so set it again when the widget is ready (`chatbot:ready` event, or `ready` in a mobile app).
- Refresh it before it expires (for example at 80% of its lifetime and when the app comes to the foreground), so the `auth` path is only the fallback. Short lifetimes (about 5 minutes) are fine.
- Every script on the page can read it. Use a short-lived token that is limited to what the chat needs (a dedicated audience or scope), if your sign-in system allows it, and keep third-party scripts off the page.
- Different origin: add the site to `widget.allowedOrigins`. The server then also allows the `Authorization` header for that origin (other origins get nothing).

**Your own support button.** The widget has no support button of its own. Add `data-chatbot-support` to any element on your page or call `window.ChatbotWidget.contactSupport()`. The chat opens with `text.start` ("What do you need help with?", no model call) and ticket mode is on with reason `manual`, so the assistant goes straight to collecting the details. This works with `autoOffer: false` too.

| Field | Default | Notes |
| --- | --- | --- |
| `enabled` | `false` | |
| `onCreate` | – | **Required when enabled.** `(ticket, req) => { reference? } \| void`, sync or async. |
| `identify` | – | `(req) => { name?, email?, phone?, userId? } \| null`. For signed-in visitors. Values from `identify` always win over typed ones. |
| `autoOffer` | `true` | Let the assistant offer a ticket when it is stuck or the visitor asks for a person. With `false`, no rule is added to the prompt and tickets only start from your page. |
| `contact` | `'ask'` | `'ask'`, `'none'` or `'login'`: what the visitor must give before a ticket is created (see above). `'login'` needs `identify`. |
| `rateLimit` | 5 per hour per IP | Tickets created. Separate from the chat limit. |
| `timeoutMs` | `15000` | Longest time `onCreate` may take. |
| `text.start` | `What do you need help with?` | First message when a ticket starts from your page. |
| `text.created` | `Your ticket {reference} has been created. Our team will reply to {email}.` | `{email}` is shown masked. Without a reference the placeholder is dropped; without an email the sentence that contains `{email}` is dropped. Sentences are split at `. `, `! ` and `? `, so keep `{email}` in its own sentence. |
| `text.failed` | `Sorry, we couldn't create your ticket right now. Please try again in a moment.` | `onCreate` failed or timed out (also used for invalid details when `contact` is not `'ask'`). Ticket mode continues. |
| `text.invalidDetails` | `Sorry, I couldn't create your ticket. Please check your details and try again.` | `contact: 'ask'`: the details were invalid or do not match what the visitor typed. Ticket mode continues. |
| `text.rateLimited` | `You've reached the limit for support tickets for now. Please try again later.` | The visitor reached `rateLimit`. Ticket mode ends. |
| `text.loginRequired` | `You need to sign in first. I can't create a support ticket until you do.` | `contact: 'login'`: what the assistant tells a visitor who is not signed in. The server also uses it if the model tries to create a ticket anyway. |

`offerAfter`, `aiDraft` and `maxTranscriptMessages` were removed. They are ignored with a warning.

The ticket passed to `onCreate`:

```ts
{
  name?: string; email?: string; phone?: string; userId?: string;  // name and email: always set with contact 'ask'
  subject: string;        // the assistant's subject (at most 10 words), or the summary's first line
  description: string;    // the assistant's summary of what the visitor needs
  reason: 'no_answer' | 'stuck' | 'handoff' | 'manual';
  pageUrl?: string;       // origin and path only; query strings are dropped
  createdAt: string;      // ISO 8601
}
```

- All fields are plain text with control characters removed. They are **not** HTML-escaped: escape them if your helpdesk renders HTML.
- The subject and description are written by the model from the conversation. Treat them as visitor-provided text, not a verified record.
- Phone numbers must have 6–15 digits; `+`, spaces, dashes, dots and brackets are allowed.
- **Privacy.** Visitors type their name and email in the chat, so these are sent to your LLM provider with the following messages until the ticket is created. If your provider processes data outside Australia, that is an overseas disclosure under APP 8: name the provider in your privacy policy, together with support tickets. Signed-in visitors (`identify`) avoid this. The package never logs names, emails, phone numbers or ticket text.

The chatbot keeps no ticket counts or question lists on the server; use your own `onCreate` system for reporting. The playground marks answers that would offer a ticket, but never creates tickets.

Other top-level options: `apiBasePath` (default `/api`), `logger` (any object with `debug/info/warn/error`), `logLevel` (default `info`), `assetsDir`.

Every chunk is stored with `docId`, `fileName`, `chunkIndex`, `chunkCount`, `createdAt` and `content`.

## Embedding the widget

```html
<script src="https://chat.example.com/api/widget.js" async></script>
```

The widget works out its API address from its own `src`. To point it elsewhere, add `data-api-base="https://chat.example.com/api"`.

- **Same origin** (the page and the API share a host): works with no extra config.
- **Different origin**: add the site to `widget.allowedOrigins`, for example `['https://www.example.com']`. Regular expressions are accepted for subdomains: `[/^https:\/\/[a-z0-9-]+\.example\.com$/]`. Requests from other origins are rejected with `403`. Avoid `'*'`.

The page can control the widget:

```js
window.ChatbotWidget.open();
window.ChatbotWidget.close();
window.ChatbotWidget.toggle();
window.ChatbotWidget.reset(); // clears the saved conversation
window.ChatbotWidget.contactSupport(); // starts a support ticket in the chat (tickets enabled)
window.ChatbotWidget.setAuth(token); // the signed-in visitor's access token, or null (see tickets)
window.ChatbotWidget.on('ticket', fn); // also 'close' (app mode) and 'auth'; returns a function that removes it
```

### Using your own button

Set `widget.launcher.hidden: true` to remove the built-in button, then mark any element on your page:

```html
<button data-chatbot-open>Chat with support</button>
<button data-chatbot-toggle>Help</button>
<button data-chatbot-close>Close chat</button>
<button data-chatbot-support>Contact support</button>
```

Clicks anywhere inside those elements open, toggle or close the chat, and keyboard focus returns to your button when the visitor presses Escape. To keep the built-in button but change its look, use `launcher.iconUrl`, `launcher.text` and `launcher.size` instead.

Conversations are saved in the visitor's `localStorage` for 7 days (last 50 messages) and are sent back as history (up to `security.maxHistoryMessages`). Tell visitors about this in your privacy policy.

## Mobile apps (WebView)

A mobile app can show the chat by loading the server's embed page in a WebView:

```
https://your-server.example/api/embed
```

The page loads the widget in app mode: it opens by itself, fills the whole screen (any width, clear of the notch and home bar), has no launcher button and no greeting popup, and does not raise the keyboard on its own. It uses the same server, theme and configuration as the website widget. The widget talks to the same origin as the page, so no CORS setup is needed.

**Close.** The close button does not hide anything. It sends the app a message, and the app closes the WebView.

**Messages to the app.** The page sends JSON strings: `{"type":"ready"}` (the widget is ready), `{"type":"close"}`, `{"type":"ticket"}` (a support ticket was created) and `{"type":"auth"}` (the server did not accept the access token; see below). They carry no message text, contact details or tokens. The page posts them to whichever channel the app registered:

| Platform | Register |
| --- | --- |
| Android | `webView.addJavascriptInterface(obj, "ChatbotApp")` with a `@JavascriptInterface fun postMessage(message: String)` |
| Flutter | a JavaScript channel named `ChatbotApp` |
| iOS | a `WKScriptMessageHandler` added with the name `chatbotApp` |
| React Native | the WebView `onMessage` prop |

**Signed-in users.** The WebView has its own cookies, so give the page the user's access token (see "Access token" under tickets). The app owns the token and its refresh token; the page only gets the access token.

- On `ready`, call `ChatbotWidget.setAuth(token)` with a valid access token (refresh it first if needed).
- Refresh the token before it expires (about 80% of its lifetime, and when the app comes to the foreground) and call `setAuth` again.
- On `auth`, refresh and call `setAuth` within about 10 seconds. The widget then sends the same message again. If the session has ended, do nothing or show your sign-in screen; after 10 seconds the visitor is treated as signed out.
- On sign-out call `ChatbotWidget.setAuth(null)` and clear the WebView storage.
- Pass the token to `setAuth` as a JavaScript string literal made by a JSON encoder, never by joining strings, and never log it.

Sketches (not compiled or run; check the calls against the current platform documentation):

```kotlin
// Android. The bridge method runs on a background thread, so hand over to the main thread.
webView.addJavascriptInterface(object {
    @JavascriptInterface
    fun postMessage(message: String) { webView.post { onChatbotMessage(message) } }
}, "ChatbotApp")

fun onChatbotMessage(message: String) {
    when (JSONObject(message).getString("type")) {
        "ready", "auth" -> pushToken()
        "close" -> finish()
    }
}

fun pushToken() {
    val token: String? = tokenStore.freshAccessToken() // your code: refreshes if needed, null when signed out
    val arg = if (token == null) "null" else JSONObject.quote(token) // a safe JavaScript string literal
    webView.evaluateJavascript("ChatbotWidget.setAuth($arg)", null)
}
```

```swift
// iOS. Not tested by us: there is no iOS build in this repository's test setup.
final class ChatbotBridge: NSObject, WKScriptMessageHandler {
    weak var webView: WKWebView?

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let text = message.body as? String,
              let data = text.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = json["type"] as? String else { return }
        switch type {
        case "ready", "auth": pushToken()
        case "close": dismissChat()
        default: break
        }
    }

    func pushToken() {
        let token: String? = tokenStore.freshAccessToken() // your code; nil when signed out
        var arg = "null"
        if let token, let encoded = try? JSONEncoder().encode(token),
           let literal = String(data: encoded, encoding: .utf8) { arg = literal }
        webView?.evaluateJavaScript("ChatbotWidget.setAuth(\(arg))")
    }
}
// webView.configuration.userContentController.add(bridge, name: "chatbotApp")
```

Flutter and React Native work the same way: answer `ready` and `auth` by running `ChatbotWidget.setAuth(<JSON-encoded token or null>)` in the WebView.

**What the app must do**

- Load only your own embed address. Do not load other addresses, `file://` addresses or `loadData`, and open links to other sites in the system browser.
- Android: enable JavaScript and DOM storage (`settings.javaScriptEnabled` and `settings.domStorageEnabled`). DOM storage is off by default, and without it the conversation is not saved. Use `adjustResize` for the keyboard.
- The conversation is kept in the WebView's local storage for 7 days. Clear the WebView storage when the user signs out.
- The app, not the page, handles the system Back button.

**Status.** The page, the bridge and the token handling are tested in desktop Chrome with a stand-in for the app channel. They have not yet been tested in a real Android or iOS WebView, and the Kotlin and Swift sketches above have not been compiled.

## HTTP API

Paths are relative to where the middleware is mounted, with `apiBasePath` (default `/api`).

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/api/config` | public + CORS | Widget configuration. Contains no secrets. |
| POST | `/api/chat` | public + CORS, rate limited | `{ message, history?, ticket? }` → Server-Sent Events. |
| GET | `/api/widget.js` | public | Widget script. |
| GET | `/api/embed` | public | Page for a mobile app WebView (see [Mobile apps](#mobile-apps-webview)). `/api/embed.js` is its bridge script. |
| GET | `/api/status` | admin | System status and collection health. |
| POST | `/api/status/refresh` | admin | Re-check external collections. |
| GET | `/api/docs` | admin | `{ documents: [{ docId, fileName, chunkCount, createdAt }] }` |
| POST | `/api/docs/upload` | admin | `multipart/form-data` with one `file` field (PDF, DOCX, TXT, MD). The server reads the file. |
| POST | `/api/docs/text` | admin | `{ fileName, text }`: text the client already read from a PDF, DOCX, TXT or MD file. The file itself is not sent. |
| POST | `/api/docs/table` | admin | `{ fileName, sheets: [{ name, columns, rows }] }`: rows the client already read from a CSV, XLSX or SQL dump file (`fileName` ends in `.csv`, `.xlsx` or `.sql`). Cells are strings, numbers, booleans or `null`. |
| DELETE | `/api/docs/:docId` | admin | Deletes all chunks of a document. |
| POST | `/api/admin/chat` | admin | Same as `/api/chat`, with full citations (`score` and `snippet`). |

The dashboard reads files in the browser and uses `/api/docs/text` and `/api/docs/table`, so files never reach the server. `/api/docs/upload` stays for scripts and other clients. For all three, the body may be at most `security.maxUploadBytes`; if you use `express.json()` before the middleware, its own `limit` (100 KB by default) applies first, so raise it for these routes.

Table rows are stored so that a row is never split from its column names: each chunk starts with `Sheet: <name>`, and each row is a line such as `Row 3: Product: Kettle | Price: 49.5` (row numbers count data rows from 1, below the header; empty cells are left out). Search finds rows that match a question, so lookups work well; totals and counts over a whole table ("how many orders in March?") do not, because only the closest rows reach the model.

SQL dumps: the dashboard reads `.sql` files written by `mysqldump` (MySQL, MariaDB) or `pg_dump` in plain format (PostgreSQL). Nothing in the file is run. Each table with rows becomes one sheet named after the table (PostgreSQL's `public.` schema is left out); columns come from `CREATE TABLE` or the `INSERT` column list, and rows from `INSERT`/`REPLACE ... VALUES` and `COPY ... FROM stdin` (text format only). Values that are not plain literals, such as `now()` or `ARRAY[...]`, are kept as their SQL text; binary values are left out. Before upload the dashboard asks which tables and columns to index. Anything indexed can be quoted to chat visitors, so leave out personal data and secrets, and anonymise production dumps first. Custom-format `pg_dump` archives (`-Fc`) are not SQL text: convert them with `pg_restore -f dump.sql` first.

Admin requests need credentials (`Authorization: Basic …` or your `authorize` hook) and, for `POST`/`DELETE`, the header `X-Chatbot-Request: 1`.

`/api/chat` request:

```json
{ "message": "What is your refund policy?", "history": [{ "role": "user", "content": "Hi" }, { "role": "assistant", "content": "Hello!" }] }
```

`history` is optional. Send at most `limits.maxHistoryMessages` turns (the widget reads it from `/api/config`); the server uses only the last `security.maxHistoryMessages` of them. A request with more than `maxHistoryMessages × 2 + 2` turns (22 by default) is rejected with `400` instead of being cut.

Event stream. The `sources` event lists titles only, and only when `widget.showSources` is `true` (the default is `false`, which sends an empty list); `/api/admin/chat` always sends them, with `score` and `snippet`:

```
event: sources
data: {"sources":[{"index":1,"type":"managed","title":"refunds.pdf"}]}

event: token
data: {"text":"Refunds are available within 30 days [1]."}

event: done
data: {}
```

With tickets enabled, an `escalate` event (`{"reason":"no_answer"}`, `"stuck"` or `"handoff"`) may come just before `done`. In ticket mode (the request has `"ticket": { "reason": "stuck", "pageUrl": "…" }`), a `ticket` event comes instead: `{"state":"pending"}` while the details are collected, or `{"state":"created","reference":"T-1"}` once `onCreate` succeeded.

An `error` event (`{"message": "…"}`) is sent if generation fails after the stream has started. Errors before the stream starts are JSON with an HTTP status (`400`, `403`, `413`, `415`, `429`, `503`).

curl example:

```bash
curl -N -X POST http://localhost:3000/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"What is your refund policy?"}'

curl -u "$ADMIN_USER:$ADMIN_PASSWORD" -H 'X-Chatbot-Request: 1' \
  -F 'file=@./refunds.pdf' http://localhost:3000/api/docs/upload

curl -u "$ADMIN_USER:$ADMIN_PASSWORD" -H 'X-Chatbot-Request: 1' -H 'Content-Type: application/json' \
  -d '{"fileName":"stock.csv","sheets":[{"name":"","columns":["Product","Price"],"rows":[["Kettle",49.5]]}]}' \
  http://localhost:3000/api/docs/table
```

## Using without Express

The core handler uses plain Node.js `IncomingMessage`/`ServerResponse`, so it works with any framework that exposes them.

```js
import { createServer } from 'node:http';
import { createChatbot } from 'rag-ai-chatbot';

const chatbot = createChatbot(config);
createServer(chatbot.nodeListener()).listen(3000);
```

Mount it alongside your own routes:

```js
createServer(async (req, res) => {
  if (await chatbot.handle(req, res)) return; // handled by the chatbot
  // …your own routing
});
```

Express sub-path mounting works too: `app.use('/support', chatbot.middleware())` serves `/support/api/…` and `/support/chatbot-admin/`. If you use `express.json()` before the middleware, the parsed body is reused.

Other methods: `await chatbot.ready()`, `await chatbot.getStatus()`, `await chatbot.listDocuments()`, `await chatbot.ingestFile({ fileName, mimeType, data })`, `await chatbot.ingestText({ fileName, text })`, `await chatbot.ingestTable({ fileName, sheets })`, `await chatbot.deleteDocument(docId)`, `await chatbot.close()`.

## Custom adapters

Any object implementing the interfaces can replace a built-in provider:

```ts
import { createChatbot, type ChatModelAdapter, type EmbeddingAdapter } from 'rag-ai-chatbot';

const chatAdapter: ChatModelAdapter = {
  provider: 'my-llm',
  model: 'my-model',
  async *streamChat({ system, messages, signal, onUsage }) {
    // `system` is identical on every request. `messages` ends with the visitor's message, which
    // starts with the retrieved reference material; the turns before it only ever grow at the end.
    yield 'Hello';
    // Optional: report token counts if your provider returns them.
    onUsage?.({ provider: 'my-llm', model: 'my-model', inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 });
  },
};

const embeddingAdapter: EmbeddingAdapter = {
  provider: 'my-embedder',
  model: 'my-embed',
  async embed(texts, purpose) {
    return texts.map(() => [/* numbers */]);
  },
};

createChatbot({
  llm: { provider: 'openai', chatModel: 'my-model', embeddingModel: 'my-embed', chatAdapter, embeddingAdapter },
  vectorDb: { provider: 'custom', adapter: myVectorStore }, // implements VectorStoreAdapter
  // …
});
```

## Security model

- **Admin authentication**: Basic Auth is compared in constant time (SHA-256 then `timingSafeEqual`). Repeated failures lock out the IP for the `authFailureLimit` window. The server never sends `WWW-Authenticate`, so browsers don't cache credentials that would be sent automatically to other sites. The dashboard keeps credentials in `sessionStorage` (cleared when the tab closes).
- **CSRF**: admin routes refuse cross-origin requests (`Origin`, `Sec-Fetch-Site`) and require the custom `X-Chatbot-Request` header on state-changing calls. Browsers can't send that header cross-site without a CORS preflight, which admin routes never allow.
- **CORS**: public routes echo only exact allowed origins. Same-origin requests are always allowed.
- **Abuse limits**: per-IP rate limiting, body size, message length and history caps.
- **Uploads**: for `/docs/upload`, extension, declared MIME type **and** file signature are checked (`%PDF-`, ZIP with `word/`, valid UTF-8 without NUL bytes). `/docs/text` and `/docs/table` receive no file, so there is no signature to check: the server treats their content as untrusted, checks its shape and size, requires a matching extension in `fileName`, and removes control characters and invalid UTF-16. File names are sanitised. Partially ingested documents are rolled back on failure.
- **Prompt injection**: retrieved text is wrapped in delimiters, delimiter-like tags inside it are neutralised, and fixed rules after your system prompt tell the model to treat it as data. Clients can only send `user`/`assistant` history turns, never `system`. This reduces the risk but cannot remove it entirely; don't give the bot access to secrets, and review what you upload.
- **XSS**: the widget and dashboard render model output with a Markdown renderer that escapes all HTML first and only emits a fixed set of tags. Links are limited to `http(s)` and `mailto`. The dashboard is served with a strict Content-Security-Policy, `X-Frame-Options: DENY` and `nosniff`.
- **No secret exposure**: `/api/config` is built from an explicit allow-list. Error messages and logs are passed through a redaction filter.
- **Public citations** include only the source title and type. Scores and snippets are only returned to authenticated admins.
- **Support tickets**: a ticket is created only after the visitor confirms in the chat, only in ticket mode, and, with `contact: 'ask'`, only with a name, email and phone the visitor typed themselves (or that `identify` returned). With `'login'` the server refuses visitors that `identify` does not know. Creating a ticket has its own rate limit; the dashboard playground never creates tickets. The subject and summary are written by the model, so treat them as visitor-provided text. Handlers (`onCreate`, `identify`) are never exposed in `/api/config`.
- **Access token**: `setAuth` keeps the token in memory only and sends it as `Authorization: Bearer` with support-ticket requests to the widget's own API, never in a URL and never to another origin. The server never logs or echoes it. For other origins, `Authorization` is allowed in CORS only for `widget.allowedOrigins`. Every script on the page can read the token, so keep it short-lived and narrow.
- **Injection-safe filters**: document IDs are server-generated UUIDs and are validated before being used in any database filter.

## Production checklist

- [ ] Secrets come from environment variables or a secrets manager.
- [ ] Use a long, random admin password, or `auth.authorize` with your existing login.
- [ ] Serve over HTTPS only.
- [ ] Set `security.trustProxy` correctly if you are behind a proxy or load balancer.
- [ ] Rate limits are per process. With several instances, also rate limit at your proxy or gateway.
- [ ] List only your real sites in `widget.allowedOrigins`.
- [ ] Choose LLM and vector database regions that meet your data-residency obligations, and check provider data-retention terms.
- [ ] Update your privacy policy: the widget stores conversation history in the visitor's browser, and questions are sent to your LLM provider.
- [ ] Don't upload documents containing personal or confidential information unless your providers and policies allow it.
- [ ] With tickets on: decide where tickets are stored and for how long, escape ticket text if your helpdesk renders HTML, and mention support tickets and your LLM provider (which sees names and emails typed in the chat) in your privacy policy.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `The "openai" package is required…` | Install the provider SDK named in the message. |
| `…has dimension X but the embedding model produces Y` | The managed collection was created with another embedding model. Use a new `managedCollection.name` or the original model. |
| Dashboard shows the managed collection as not ready | Check server logs. Initialisation is retried automatically on the next request (at most every 30 seconds). |
| Widget not appearing; console shows a 403 | Add the page's origin to `widget.allowedOrigins`. |
| Every visitor gets rate limited together | Set `security.trustProxy` when running behind a proxy. |
| `422 No extractable text` on a PDF | The PDF is scanned images. Run OCR first. |
| New uploads don't appear immediately on Pinecone | Pinecone indexes are eventually consistent; refresh after a few seconds. |

## Licence

MIT
