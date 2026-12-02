import { ChatWidget, type WidgetConfig } from './widget.js';

declare global {
  interface Window {
    ChatbotWidget?: {
      open(): void;
      close(): void;
      toggle(): void;
      reset(): void;
      /** Starts a support ticket in the chat (when tickets are enabled). */
      contactSupport(): void;
      /**
       * Gives the widget the signed-in visitor's access token (memory only; sent with support-ticket
       * requests), or null on sign-out. Call it again when the token is refreshed.
       */
      setAuth(token: string | null): void;
      /**
       * `close`: close pressed (app mode). `ticket`: a support ticket was created. `auth`: the
       * server did not accept the token, so call `setAuth` with a new one (the widget waits ~10 s).
       */
      on(event: 'close' | 'ticket' | 'auth', listener: () => void): () => void;
    };
    __chatbotWidgetLoaded?: boolean;
  }
}

/** Derives the API base from the script URL (…/api/widget.js → …/api), or data-api-base. */
export function resolveApiBase(script: HTMLScriptElement | null): string | null {
  const override = script?.dataset.apiBase;
  const raw = override ?? script?.src;
  if (!raw) return null;
  try {
    const url = new URL(raw, window.location.href);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const path = override
      ? url.pathname.replace(/\/+$/, '')
      : url.pathname.replace(/\/widget\.js$/, '');
    return `${url.origin}${path}`;
  } catch {
    return null;
  }
}

export async function boot(script: HTMLScriptElement | null): Promise<ChatWidget | null> {
  if (window.__chatbotWidgetLoaded) return null;
  window.__chatbotWidgetLoaded = true;
  const apiBase = resolveApiBase(script);
  if (!apiBase) {
    console.warn('[chatbot] Could not determine the API base URL for the chat widget.');
    return null;
  }
  try {
    const res = await fetch(`${apiBase}/config`, { credentials: 'omit' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const config = (await res.json()) as WidgetConfig;
    const widget = new ChatWidget(apiBase, config, {
      appMode: script?.dataset.mode === 'app',
    }).mount();
    window.ChatbotWidget = {
      open: () => widget.open(),
      close: () => widget.close(),
      toggle: () => widget.toggle(),
      reset: () => widget.reset(),
      contactSupport: () => widget.contactSupport(),
      setAuth: (token) => widget.setAuth(token),
      on: (event, listener) => widget.on(event, listener),
    };
    // Lets a page that loads this script before the widget is ready (such as the embed page) attach listeners.
    window.dispatchEvent(new Event('chatbot:ready'));
    return widget;
  } catch (err) {
    console.warn('[chatbot] Chat widget failed to load its configuration.', err);
    window.__chatbotWidgetLoaded = false;
    return null;
  }
}

// document.currentScript is only available during synchronous execution, so capture it now.
const currentScript = document.currentScript as HTMLScriptElement | null;
const start = () => void boot(currentScript);
if (document.readyState === 'loading')
  document.addEventListener('DOMContentLoaded', start, { once: true });
else start();
