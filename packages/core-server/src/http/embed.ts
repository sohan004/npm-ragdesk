/**
 * The embed page for a mobile app's WebView: one small page that loads the chat widget in app mode
 * (full screen, always open) and a bridge that tells the app when something happens.
 *
 * The page uses relative addresses, so it works under any `apiBasePath` and mount prefix, and the
 * widget talks to the same origin (no CORS needed).
 */

export const EMBED_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>Chat</title>
<style>html,body{margin:0;height:100%;overflow:hidden;overscroll-behavior:none}</style>
</head>
<body>
<script src="widget.js" data-mode="app"></script>
<script src="embed.js"></script>
</body>
</html>
`;

/**
 * Messages to the app are JSON strings: {"type":"ready"|"close"|"ticket"|"auth"}. They carry no
 * message text, contact details or tokens. "auth" means the server did not accept the access token:
 * the app should refresh it and call ChatbotWidget.setAuth(newToken) within about ten seconds. The app receives them through whichever channel it registered:
 * Android `addJavascriptInterface(obj, "ChatbotApp")` (method `postMessage(String)`), the same name
 * as a Flutter JavaScript channel, iOS `WKScriptMessageHandler` named `chatbotApp`, or React Native's
 * WebView `onMessage`.
 */
export const EMBED_BRIDGE_JS = `(function () {
  'use strict';
  function send(type) {
    var message = JSON.stringify({ type: type });
    try {
      if (window.ChatbotApp && typeof window.ChatbotApp.postMessage === 'function') {
        window.ChatbotApp.postMessage(message);
      }
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.chatbotApp) {
        window.webkit.messageHandlers.chatbotApp.postMessage(message);
      }
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function') {
        window.ReactNativeWebView.postMessage(message);
      }
    } catch (e) {
      /* The app's channel failed; nothing more can be done from the page. */
    }
  }
  function wire() {
    var widget = window.ChatbotWidget;
    widget.on('close', function () { send('close'); });
    widget.on('ticket', function () { send('ticket'); });
    widget.on('auth', function () { send('auth'); });
    send('ready');
  }
  if (window.ChatbotWidget) wire();
  else window.addEventListener('chatbot:ready', wire, { once: true });
})();
`;

/** Scripts and styles from this server only (the widget writes its own styles); images over https. */
export const EMBED_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');
