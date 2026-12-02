# Self-hosted RAG Chatbot SDK

Monorepo for `rag-ai-chatbot`: a framework-agnostic RAG chatbot for Node.js backends, with an admin dashboard and an embeddable chat widget.

**Package documentation (configuration, API, security model): [packages/core-server/README.md](packages/core-server/README.md)**

## Layout

| Package | Published | Purpose |
| --- | --- | --- |
| `packages/core-server` | yes, as `rag-ai-chatbot` | Config schema, LLM and vector DB adapters, ingestion, RAG engine, HTTP handler and Express middleware. Bundles the built UI assets in `public/`. |
| `packages/dashboard-ui` | no | React + Vite + Tailwind admin SPA, built into `core-server/public/dashboard`. |
| `packages/widget-ui` | no | Vanilla TypeScript Shadow DOM widget, built into `core-server/public/widget.js`. |

## Development

Requires Node.js 20.10+ and pnpm 10 (`corepack enable` or `npx pnpm@10`).

```bash
pnpm install
pnpm check            # lint + typecheck + unit tests + full build
pnpm build            # widget → dashboard → core-server (tsup: ESM + CJS + .d.ts)
```

Integration tests against real Qdrant, Milvus and Pinecone Local:

```bash
docker compose -f docker-compose.test.yml up -d
pnpm --filter rag-ai-chatbot test:integration
```

Dashboard UI development: run a host server on port 3000 (see `examples/express-server`), then `pnpm --filter @chatbot/dashboard-ui dev`; `/api` is proxied.

## Releasing

There is no CI/CD pipeline yet: checks and publishing are done by hand.

1. Update `version` in `packages/core-server/package.json` and `src/version.ts` (a test checks they match), and `CHANGELOG.md`.
2. Run `pnpm format:check` and `pnpm check` (lint, typecheck, unit tests, full build). Integration tests: see Development above.
3. Publish to npmjs.com. The package is unscoped (`rag-ai-chatbot`) and `packages/core-server/package.json` has no `publishConfig`, so it goes to the default npm registry. Log in first with `npm login` (credentials stay in your own `~/.npmrc`; never put a token in this repository):

   ```bash
   pnpm --filter rag-ai-chatbot publish --dry-run --no-git-checks   # see what would be published
   pnpm --filter rag-ai-chatbot publish --no-git-checks
   ```

4. Tag the released commit `vX.Y.Z` and push the tag.

To check the tarball locally: `pnpm build && pnpm --filter rag-ai-chatbot pack`.
