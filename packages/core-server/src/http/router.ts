import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { Chatbot } from '../chatbot.js';
import { ChatbotError, errorMessage } from '../errors.js';
import { parseBody, tableContentBody, textContentBody } from '../ingestion/content.js';
import type { Citation } from '../rag/prompt.js';
import { verifyBasicAuth } from '../security/basic-auth.js';
import { getClientIp } from '../security/client-ip.js';
import { applyCors, isSameOrigin } from '../security/cors.js';
import { FixedWindowRateLimiter, type RateLimitResult } from '../security/rate-limit.js';
import { isValidDocId, redactSecrets } from '../security/sanitize.js';
import type { TicketReason, TicketRequest } from '../tickets/markers.js';
import { renderCreatedText, type TicketIdentity } from '../tickets/service.js';
import { EMBED_BRIDGE_JS, EMBED_CSP, EMBED_HTML } from './embed.js';
import { readJsonBody, readSingleFile, sendError, sendJson, startSse } from './io.js';
import { readAsset, resolveAssetsDir, safeJoin, sendAsset } from './static.js';

export type NextFunction = (err?: unknown) => void;

/** Header the dashboard sends on every admin call. Custom headers cannot be sent cross-site without CORS preflight, which admin routes never grant. */
export const ADMIN_REQUEST_HEADER = 'x-chatbot-request';

const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const DASHBOARD_HEADERS = {
  'Content-Security-Policy': DASHBOARD_CSP,
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function rateLimitHeaders(r: RateLimitResult): Record<string, string> {
  return {
    'RateLimit-Limit': String(r.limit),
    'RateLimit-Remaining': String(r.remaining),
    'RateLimit-Reset': String(Math.ceil(r.resetMs / 1000)),
  };
}

function rejectRateLimited(res: ServerResponse, r: RateLimitResult): void {
  sendJson(
    res,
    429,
    { error: { code: 'rate_limited', message: 'Too many requests. Please wait and try again.' } },
    { ...rateLimitHeaders(r), 'Retry-After': String(Math.max(1, Math.ceil(r.resetMs / 1000))) },
  );
}

function escapeHtmlAttr(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function publicCitations(citations: Citation[]): Array<Pick<Citation, 'index' | 'type' | 'title'>> {
  // Public clients get titles only: no internal ids, scores or raw excerpts.
  return citations.map((c) => ({ index: c.index, type: c.type, title: c.title }));
}

export function createRequestHandler(
  bot: Chatbot,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const cfg = bot.config;
  const sec = cfg.security;
  const api = cfg.apiBasePath === '/' ? '' : cfg.apiBasePath;
  const dash = cfg.dashboard.basePath;
  const assetsDir = resolveAssetsDir(cfg.assetsDir);
  if (!assetsDir)
    bot.logger.warn('Bundled dashboard/widget assets were not found; UI routes will return 404.');

  const chatLimiter = new FixedWindowRateLimiter(sec.chatRateLimit);
  const adminLimiter = new FixedWindowRateLimiter(sec.adminRateLimit);
  const authFailures = new FixedWindowRateLimiter(sec.authFailureLimit);

  const turn = z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().max(sec.maxMessageLength * 2),
  });
  const chatBody = z.object({
    message: z
      .string()
      .trim()
      .min(1, 'message is required')
      .max(sec.maxMessageLength, `message must be at most ${sec.maxMessageLength} characters`),
    history: z
      .array(turn)
      .max(Math.max(sec.maxHistoryMessages, 0) * 2 + 2)
      .default([]),
    /** Sent by the widget while a support ticket is being set up in the chat. */
    ticket: z
      .object({
        reason: z.enum(['no_answer', 'stuck', 'handoff', 'manual']),
        pageUrl: z.string().max(2048).optional(),
      })
      .optional(),
  });

  const tk = cfg.tickets;
  const ticketLimiter = new FixedWindowRateLimiter(tk.rateLimit);
  const ipOf = (req: IncomingMessage) => getClientIp(req, sec.trustProxy);

  /** "sam@example.com" → "s•••@example.com" for the confirmation line. */
  const maskEmail = (email: string) => {
    const at = email.lastIndexOf('@');
    return at < 1 ? email : `${email[0]}•••${email.slice(at)}`;
  };

  /**
   * Creates the ticket the assistant set up and returns the line to add to its reply. Contact
   * details are checked against the visitor's own messages; bot checks and limits apply here.
   */
  async function createChatTicket(
    req: IncomingMessage,
    request: TicketRequest | null,
    ctx: { reason: TicketReason; userText: string; identity?: TicketIdentity; pageUrl?: string },
  ): Promise<{ text: string; created: boolean; reference?: string; leave?: boolean }> {
    const failed = { text: tk.text.failed, created: false };
    // Only contact 'ask' collects details from the visitor, so only there can they be asked to
    // check them. With the other settings nobody typed anything.
    const invalid = {
      text: tk.contact === 'ask' ? tk.text.invalidDetails : tk.text.failed,
      created: false,
    };
    if (!request) return invalid;
    const rl = ticketLimiter.consume(ipOf(req));
    if (!rl.allowed) {
      // Waiting is the only fix: say so once and leave ticket mode, instead of failing again on
      // every message for the rest of the window.
      return { text: tk.text.rateLimited, created: false, leave: true };
    }
    try {
      const done = await bot.createTicketFromChat(request, ctx, req);
      const { reference } = done;
      const text = renderCreatedText(tk.text.created, {
        reference,
        email: done.email ? maskEmail(done.email) : undefined,
      });
      return { text, created: true, ...(reference ? { reference } : {}) };
    } catch (err) {
      if (err instanceof ChatbotError && err.code === 'login_required') {
        // The visitor is not signed in: say so once and leave ticket mode.
        return { text: tk.text.loginRequired, created: false, leave: true };
      }
      if (err instanceof ChatbotError && err.status === 400) {
        // Never log the details themselves.
        bot.logger.warn('Ticket details from the chat were rejected', { reason: err.message });
        return invalid;
      }
      return failed;
    }
  }

  async function requireAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    mutating: boolean,
  ): Promise<boolean> {
    const ip = ipOf(req);
    const failures = authFailures.peek(ip);
    if (!failures.allowed) {
      rejectRateLimited(res, failures);
      return false;
    }
    const rl = adminLimiter.consume(ip);
    if (!rl.allowed) {
      rejectRateLimited(res, rl);
      return false;
    }
    // Admin routes are same-origin only.
    const origin = req.headers.origin;
    const fetchSite = req.headers['sec-fetch-site'];
    if ((origin && !isSameOrigin(req, origin)) || fetchSite === 'cross-site') {
      sendJson(res, 403, {
        error: {
          code: 'forbidden_origin',
          message: 'Cross-origin admin requests are not allowed.',
        },
      });
      return false;
    }
    if (mutating && req.headers[ADMIN_REQUEST_HEADER] !== '1') {
      sendJson(res, 403, {
        error: { code: 'csrf', message: `Missing ${ADMIN_REQUEST_HEADER} header.` },
      });
      return false;
    }
    const auth = cfg.dashboard.auth;
    let ok = true;
    if (auth?.username && auth.password) {
      ok = verifyBasicAuth(req.headers.authorization, {
        username: auth.username,
        password: auth.password,
      });
    }
    if (ok && auth?.authorize) {
      try {
        ok = (await auth.authorize(req)) === true;
      } catch (err) {
        bot.logger.error('dashboard.auth.authorize threw an error', {
          error: redactSecrets(errorMessage(err)),
        });
        ok = false;
      }
    }
    if (!ok) {
      authFailures.consume(ip);
      // No WWW-Authenticate header: browsers must not show (and cache) a native Basic Auth
      // prompt, because cached credentials would be sent automatically on cross-site requests.
      sendJson(res, 401, { error: { code: 'unauthorised', message: 'Authentication required.' } });
      return false;
    }
    return true;
  }

  async function streamChat(
    req: IncomingMessage,
    res: ServerResponse,
    audience: 'public' | 'admin',
    headers: Record<string, string>,
  ) {
    const body = chatBody.safeParse(await readJsonBody(req, sec.maxBodyBytes));
    if (!body.success) {
      throw new ChatbotError(
        400,
        'invalid_request',
        body.error.issues[0]?.message ?? 'Invalid request body.',
      );
    }
    const history = body.data.history
      .slice(-sec.maxHistoryMessages)
      .map((t) => ({ role: t.role, content: t.content.slice(0, sec.maxMessageLength) }));
    if (sec.maxHistoryMessages === 0) history.length = 0;

    await bot.ready(); // throws 503 as JSON before the event stream starts
    // Ticket mode is for the public widget only (the dashboard playground never creates tickets).
    const ticket = audience === 'public' && tk.enabled ? body.data.ticket : undefined;
    const visitor = ticket ? await bot.checkVisitor(req) : undefined;
    const identity = visitor?.identity;
    // Signed in: the host knows who they are (an email or its own user id).
    const loggedIn = Boolean(identity?.email || identity?.userId);
    // The widget sent an access token that `identify` did not accept (expired, revoked): say so
    // before anything else, so it can get a new token and send the same message again. This comes
    // before the model call and before any ticket exists, so the retry cannot create a duplicate.
    // A failure of `identify` itself is not "invalid token": that would make every visitor refresh
    // for as long as the host's sign-in service is down.
    if (
      ticket &&
      !loggedIn &&
      !visitor?.failed &&
      /^Bearer\s+\S/i.test(req.headers.authorization ?? '')
    ) {
      res.setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
      throw new ChatbotError(401, 'invalid_token', 'The access token was not accepted.', {
        expose: true,
      });
    }
    const sse = startSse(res, headers);
    try {
      const generator = await bot.chat({
        message: body.data.message,
        history,
        signal: sse.signal,
        ...(ticket
          ? {
              ticket: {
                signedIn: Boolean(identity?.email),
                loggedIn,
                manual: ticket.reason === 'manual',
              },
            }
          : {}),
      });
      // 'complete' mode holds the answer back and sends it as one piece when it is finished.
      // The protocol is unchanged, so clients work the same in both modes.
      const buffered = cfg.widget.responseMode === 'complete';
      let answer = '';
      let escalation: string | undefined;
      let ticketState: { state: 'pending' | 'created'; reference?: string } | undefined;
      let extra = '';
      let wrote = false;
      // The end of what the assistant wrote, so the server line starts exactly one paragraph down.
      let tail = '';
      for await (const event of generator) {
        if (event.type === 'sources') {
          const sources =
            audience === 'admin'
              ? event.sources
              : cfg.widget.showSources
                ? publicCitations(event.sources)
                : [];
          sse.send('sources', { sources });
        } else if (event.type === 'token') {
          if (event.text.trim()) wrote = true;
          tail = (tail + event.text).slice(-8);
          if (buffered) answer += event.text;
          else sse.send('token', { text: event.text });
        } else if (event.type === 'error') {
          // In 'complete' mode a partial answer is discarded rather than shown half-finished.
          sse.send('error', { message: event.message });
        } else if (event.type === 'escalate') {
          escalation = event.reason;
        } else if (event.type === 'ticket_pending') {
          ticketState = { state: 'pending' };
        } else if (event.type === 'create_ticket') {
          if (!ticket) continue;
          const userText = [
            ...history.filter((t) => t.role === 'user').map((t) => t.content),
            body.data.message,
          ].join('\n');
          const result = await createChatTicket(req, event.request, {
            reason: ticket.reason,
            userText,
            ...(identity && loggedIn ? { identity } : {}),
            ...(ticket.pageUrl ? { pageUrl: ticket.pageUrl } : {}),
          });
          if (sse.signal.aborted) return;
          extra = result.text;
          ticketState = result.created
            ? { state: 'created', ...(result.reference ? { reference: result.reference } : {}) }
            : result.leave
              ? undefined
              : { state: 'pending' };
        } else {
          if (extra) {
            // The server's own line, as a new paragraph after whatever the assistant wrote.
            const newlines = /\n*[ \t]*$/.exec(tail)![0].replace(/[ \t]/g, '').length;
            const line = wrote ? `${'\n'.repeat(Math.max(0, 2 - newlines))}${extra}` : extra;
            if (buffered) answer += line;
            else sse.send('token', { text: line });
          }
          if (buffered && answer) sse.send('token', { text: answer });
          // After the answer, so 'complete' mode shows the text before the ticket offer.
          if (escalation) sse.send('escalate', { reason: escalation });
          if (ticketState) sse.send('ticket', ticketState);
          sse.send('done', {});
        }
      }
    } finally {
      sse.end();
    }
  }

  async function serveDashboard(
    req: IncomingMessage,
    res: ServerResponse,
    sub: string,
    mount: string,
  ): Promise<boolean> {
    if (!assetsDir) return false;
    const root = safeJoin(assetsDir, '/dashboard');
    if (!root) return false;
    const headOnly = req.method === 'HEAD';
    const isIndex = sub === '/' || sub === '/index.html' || !/\.[a-z0-9]+$/i.test(sub);
    if (!isIndex) {
      const path = safeJoin(root, sub);
      const asset = path ? await readAsset(path) : null;
      if (!asset) return false;
      const immutable = sub.startsWith('/assets/');
      sendAsset(
        res,
        asset,
        {
          ...DASHBOARD_HEADERS,
          'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        },
        headOnly,
      );
      return true;
    }
    const index = await readAsset(safeJoin(root, '/index.html') ?? '');
    if (!index) return false;
    const html = index.body
      .toString('utf8')
      .replace(/__CHATBOT_API_BASE__/g, escapeHtmlAttr(`${mount}${api}`));
    sendAsset(
      res,
      { body: html, type: index.type },
      { ...DASHBOARD_HEADERS, 'Cache-Control': 'no-store' },
      headOnly,
    );
    return true;
  }

  return async function handle(req, res) {
    const rawUrl = req.url ?? '/';
    let path: string;
    try {
      path = new URL(rawUrl, 'http://localhost').pathname;
    } catch {
      return false;
    }
    const original = (req as IncomingMessage & { originalUrl?: string }).originalUrl;
    const mount =
      original && original !== rawUrl && original.endsWith(rawUrl)
        ? original.slice(0, original.length - rawUrl.length)
        : '';
    const method = req.method ?? 'GET';

    try {
      // ---- Admin dashboard (static SPA) ----
      if (cfg.dashboard.enabled && (path === dash || path.startsWith(`${dash}/`))) {
        if (method !== 'GET' && method !== 'HEAD') return false;
        if (path === dash) {
          res.writeHead(301, { Location: `${mount}${dash}/` });
          res.end();
          return true;
        }
        return await serveDashboard(req, res, path.slice(dash.length), mount);
      }

      if (!(path === api || path.startsWith(`${api}/`))) return false;
      const route = path.slice(api.length) || '/';
      res.setHeader('X-Content-Type-Options', 'nosniff');

      // ---- Public widget routes ----
      if (route === '/widget.js' && cfg.widget.enabled) {
        if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
        const asset = assetsDir ? await readAsset(safeJoin(assetsDir, '/widget.js') ?? '') : null;
        if (!asset) return notFound(res);
        sendAsset(
          res,
          asset,
          {
            'Cache-Control': 'public, max-age=300',
            'Cross-Origin-Resource-Policy': 'cross-origin',
          },
          method === 'HEAD',
        );
        return true;
      }

      // The page a mobile app loads in a WebView, and its bridge script.
      if ((route === '/embed' || route === '/embed.js') && cfg.widget.enabled) {
        if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
        if (route === '/embed') {
          sendAsset(
            res,
            { body: EMBED_HTML, type: 'text/html; charset=utf-8' },
            {
              'Content-Security-Policy': EMBED_CSP,
              'X-Frame-Options': 'DENY',
              'Referrer-Policy': 'no-referrer',
              'Cache-Control': 'no-cache',
            },
            method === 'HEAD',
          );
        } else {
          sendAsset(
            res,
            { body: EMBED_BRIDGE_JS, type: 'text/javascript; charset=utf-8' },
            { 'Cache-Control': 'public, max-age=300' },
            method === 'HEAD',
          );
        }
        return true;
      }

      if ((route === '/config' || route === '/chat') && cfg.widget.enabled) {
        const allowed = route === '/config' ? 'GET, OPTIONS' : 'POST, OPTIONS';
        const cors = applyCors(req, res, cfg.widget.allowedOrigins, allowed);
        if (cors === 'denied') {
          sendJson(res, 403, {
            error: { code: 'origin_not_allowed', message: 'This origin is not allowed.' },
          });
          return true;
        }
        if (method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return true;
        }
        if (route === '/config') {
          if (method !== 'GET') return methodNotAllowed(res, allowed);
          sendJson(res, 200, bot.getPublicConfig(), { 'Cache-Control': 'public, max-age=60' });
          return true;
        }
        if (method !== 'POST') return methodNotAllowed(res, allowed);
        const rl = chatLimiter.consume(ipOf(req));
        if (!rl.allowed) {
          rejectRateLimited(res, rl);
          return true;
        }
        await streamChat(req, res, 'public', rateLimitHeaders(rl));
        return true;
      }

      // ---- Admin API ----
      if (!cfg.dashboard.enabled) return notFound(res);

      if (route === '/status') {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        if (!(await requireAdmin(req, res, false))) return true;
        sendJson(res, 200, await bot.getStatus());
        return true;
      }
      if (route === '/status/refresh') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        if (!(await requireAdmin(req, res, true))) return true;
        sendJson(res, 200, { externalCollections: await bot.refreshExternalCollections() });
        return true;
      }
      if (route === '/docs') {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        if (!(await requireAdmin(req, res, false))) return true;
        sendJson(res, 200, { documents: await bot.listDocuments() });
        return true;
      }
      if (route === '/docs/upload') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        if (!(await requireAdmin(req, res, true))) return true;
        const file = await readSingleFile(req, sec.maxUploadBytes);
        sendJson(res, 201, { document: await bot.ingestFile(file) });
        return true;
      }
      if (route === '/docs/text' || route === '/docs/table') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        if (!(await requireAdmin(req, res, true))) return true;
        const body = await readJsonBody(req, sec.maxUploadBytes);
        const document =
          route === '/docs/text'
            ? await bot.ingestText(parseBody(textContentBody, body))
            : await bot.ingestTable(parseBody(tableContentBody, body));
        sendJson(res, 201, { document });
        return true;
      }
      const docMatch = /^\/docs\/([^/]+)$/.exec(route);
      if (docMatch) {
        if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE');
        if (!(await requireAdmin(req, res, true))) return true;
        const docId = decodeURIComponent(docMatch[1]!);
        if (!isValidDocId(docId))
          throw new ChatbotError(400, 'invalid_doc_id', 'Invalid document id.');
        const deleted = await bot.deleteDocument(docId);
        if (deleted === 0) throw new ChatbotError(404, 'not_found', 'Document not found.');
        sendJson(res, 200, { docId, deletedChunks: deleted });
        return true;
      }
      if (route === '/admin/chat') {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        if (!(await requireAdmin(req, res, true))) return true;
        await streamChat(req, res, 'admin', {});
        return true;
      }
      return notFound(res);
    } catch (err) {
      if (!(err instanceof ChatbotError) || err.status >= 500) {
        bot.logger.error('Request failed', {
          method,
          path,
          error: redactSecrets(errorMessage(err)),
        });
      }
      if (res.headersSent) res.end();
      else sendError(res, err);
      return true;
    }
  };
}

function notFound(res: ServerResponse): true {
  sendJson(res, 404, { error: { code: 'not_found', message: 'Not found.' } });
  return true;
}

function methodNotAllowed(res: ServerResponse, allow: string): true {
  sendJson(
    res,
    405,
    { error: { code: 'method_not_allowed', message: 'Method not allowed.' } },
    { Allow: allow },
  );
  return true;
}
