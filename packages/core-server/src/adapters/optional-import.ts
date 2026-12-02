import { ChatbotConfigError } from '../errors.js';

/**
 * Loads an optional peer dependency on demand so users only install the SDKs they use.
 * Gives an actionable error instead of a bare MODULE_NOT_FOUND.
 */
export async function importOptional<T>(pkg: string, loader: () => Promise<T>): Promise<T> {
  try {
    return await loader();
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      throw new ChatbotConfigError([
        `The "${pkg}" package is required for this provider. Install it with: npm install ${pkg}`,
      ]);
    }
    throw err;
  }
}
