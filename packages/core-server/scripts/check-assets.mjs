// Fails the build/pack if the bundled UI assets are missing, so the package is never
// published without the dashboard or widget. Run `pnpm build` from the repo root first.
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const required = ['widget.js', 'dashboard/index.html'];
const missing = required.filter((f) => !existsSync(resolve(root, f)));
if (missing.length) {
  console.error(
    `[chatbot] Missing bundled assets: ${missing.join(', ')}. Run "pnpm build" from the repository root.`,
  );
  process.exit(1);
}
console.info('[chatbot] Bundled assets present.');
