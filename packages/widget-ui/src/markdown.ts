/**
 * Minimal, XSS-safe Markdown renderer for model output.
 *
 * Safety model: every piece of input text is HTML-escaped BEFORE any markup is generated,
 * and the only tags emitted are a fixed allow-list built by this module. Link targets are
 * restricted to http(s) and mailto URLs. Output is therefore safe to assign to innerHTML.
 */

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function unescapeHtml(text: string): string {
  return text
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

export function safeHref(raw: string): string | null {
  const url = unescapeHtml(raw).trim();
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Renders inline Markdown on already-escaped text. */
function renderInline(escaped: string, citations = true): string {
  const codeSpans: string[] = [];
  let out = escaped.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    codeSpans.push(`<code>${code}</code>`);
    return `\u0000${codeSpans.length - 1}\u0000`;
  });
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label: string, href: string) => {
    const url = safeHref(href);
    return url
      ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer nofollow">${label}</a>`
      : label;
  });
  out = out
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    // Source markers like [1], [1, 2] or [1][2]: superscripts, or removed when sources are hidden.
    .replace(/(\s?)\[(\d{1,2}(?:\s*,\s*\d{1,2})*)\](?!\()/g, (_m, space: string, n: string) =>
      citations ? `${space}<sup class="cb-cite">[${n.replace(/\s+/g, '')}]</sup>` : '',
    );
  // eslint-disable-next-line no-control-regex
  return out.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codeSpans[Number(i)] ?? '');
}

function renderBlocks(text: string, citations: boolean): string {
  const inline = (t: string) => renderInline(t, citations);
  const lines = escapeHtml(text).split('\n');
  const html: string[] = [];
  let paragraph: string[] = [];
  // Each item has a first line plus optional indented continuation lines ("notes").
  let list: {
    type: 'ul' | 'ol';
    start: number;
    items: Array<{ text: string; notes: string[] }>;
  } | null = null;
  let quote: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length) html.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (list) {
      const start = list.type === 'ol' && list.start !== 1 ? ` start="${list.start}"` : '';
      const items = list.items
        .map(
          (i) =>
            `<li>${inline(i.text)}${i.notes.map((n) => `<span class="cb-li-note">${inline(n)}</span>`).join('')}</li>`,
        )
        .join('');
      html.push(`<${list.type}${start}>${items}</${list.type}>`);
    }
    list = null;
  };
  const flushQuote = () => {
    if (quote.length) html.push(`<blockquote>${quote.map(inline).join('<br>')}</blockquote>`);
    quote = [];
  };
  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
  };

  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = /^\s*(\d{1,3})[.)]\s+(.*)$/.exec(line);
    const bq = /^&gt;\s?(.*)$/.exec(line);
    if (!line.trim()) {
      flushAll();
    } else if (heading) {
      flushAll();
      const level = Math.min(6, heading[1]!.length + 2); // keep headings small inside a chat bubble
      html.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
    } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      flushAll();
      html.push('<hr>');
    } else if (ul || ol) {
      flushParagraph();
      flushQuote();
      const type = ul ? 'ul' : 'ol';
      if (!list || list.type !== type) {
        flushList();
        // Keep the original numbering when a list is interrupted, e.g. by a link line.
        list = { type, start: ol ? Number(ol[1]) : 1, items: [] };
      }
      list.items.push({ text: ul ? ul[1]! : ol![2]!, notes: [] });
    } else if (list && /^\s{2,}\S/.test(line)) {
      // Indented line directly under a list item: part of that item.
      list.items[list.items.length - 1]!.notes.push(line.trim());
    } else if (bq) {
      flushParagraph();
      flushList();
      quote.push(bq[1]!);
    } else {
      flushList();
      flushQuote();
      paragraph.push(line);
    }
  }
  flushAll();
  return html.join('');
}

/** Converts Markdown to safe HTML. Unterminated code fences (mid-stream) render as code. */
export function renderMarkdown(source: string, options: { citations?: boolean } = {}): string {
  const citations = options.citations ?? true;
  // NUL is reserved for internal placeholders, so strip it from untrusted input first.
  const parts = source
    .split(String.fromCharCode(0))
    .join('')
    .replace(/\r\n?/g, '\n')
    .split(/^```/m);
  let html = '';
  parts.forEach((part, i) => {
    if (i % 2 === 0) {
      html += renderBlocks(part, citations);
      return;
    }
    const newline = part.indexOf('\n');
    const lang = newline >= 0 ? part.slice(0, newline).trim() : '';
    const code = newline >= 0 ? part.slice(newline + 1) : part;
    const cls = /^[\w+-]{1,20}$/.test(lang) ? ` class="language-${lang}"` : '';
    html += `<pre><code${cls}>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`;
  });
  return html;
}
