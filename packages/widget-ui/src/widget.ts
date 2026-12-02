import { AuthSession } from './auth.js';
import { renderMarkdown } from './markdown.js';
import {
  ChatRequestError,
  streamChat,
  type ChatSource,
  type EscalationReason,
  type TicketEvent,
} from './sse.js';
import { local, session } from './storage.js';
import { dayLabel, formatFull, formatTime, isSameDay } from './time.js';
import { hideIncompleteMarkdown, Typewriter } from './typewriter.js';
import { STYLES } from './styles.js';
import { luminance, resolveTheme, safeColor, toRgb } from './colors.js';
import {
  maskVisitorEmails,
  nextTicketMode,
  type TicketMode,
  type TicketReason,
  type TicketWidgetConfig,
} from './tickets.js';

export interface WidgetConfig {
  /** Company logo on the home screen. Older servers omit it. */
  brand?: { name: string | null; logoUrl: string | null };
  /** Older servers send aiName/logoUrl/subtitle instead. */
  assistant?: { name: string; avatarUrl: string | null; statusText: string | null };
  /** Home screen; null or missing (older servers): the chat opens straight into the conversation. */
  home?: {
    title: string;
    returningTitle: string;
    subtitle: string | null;
    /** Older servers omit it. */
    questions?: { title: string; items: string[] } | null;
  } | null;
  /** @deprecated Sent by older servers. */
  aiName?: string;
  /** @deprecated Sent by older servers. */
  logoUrl?: string | null;
  /** @deprecated Sent by older servers. */
  subtitle?: string | null;
  placeholder: string;
  showSources: boolean;
  /** Older servers omit this field; treat a missing value as false. */
  showResetButton?: boolean;
  /** How answers appear. Older servers omit it; treated as "stream". */
  responseMode?: 'stream' | 'complete';
  /** Older servers omit this field; treated as false. */
  showTimestamps?: boolean;
  /** Older servers omit this field; the default round button is used. */
  launcher?: { iconUrl: string | null; text: string | null; size: number; hidden: boolean };
  theme: {
    mode: 'light' | 'dark' | 'auto';
    primaryColor: string;
    /** Older servers omit these; treated as a gradient with automatic end and text colours. */
    fill?: 'gradient' | 'solid';
    gradientEnd?: string | null;
    textColor?: string | null;
    darkGradient?: { start: string; end: string } | null;
    position: 'bottom-right' | 'bottom-left';
    borderRadius: number;
    showBranding: boolean;
  };
  initialMessage: { enabled: boolean; text: string; delayMs: number; showOnce: boolean };
  limits: { maxMessageLength: number; maxHistoryMessages: number };
  /** Support tickets; null or missing when they are off (or on older servers). */
  tickets?: TicketWidgetConfig | null;
}

export interface StoredMessage {
  role: 'user' | 'assistant';
  content: string;
  sources?: ChatSource[];
  /** When the message was sent or received (epoch ms). Missing on older saved conversations. */
  at?: number;
}

const STORAGE_VERSION = 1;
const MAX_STORED_MESSAGES = 50;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Panel width limits (px) for the resize handle. The default matches the CSS fallback. */
const PANEL_DEFAULT_WIDTH = 380;
const PANEL_MIN_WIDTH = 320;
const PANEL_MAX_WIDTH = 720;
/** Space kept free beside the panel (matches the CSS max-width). */
const PANEL_EDGE_GAP = 40;
/** Arrow-key step when resizing with the keyboard. */
const PANEL_RESIZE_STEP = 20;

/** Corners the launcher can be dragged to. The server config picks one of the bottom two. */
export type Corner = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
const CORNERS: readonly string[] = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];
const isCorner = (value: unknown): value is Corner =>
  typeof value === 'string' && CORNERS.includes(value);
/** Pointer movement (px) before a press on the launcher counts as a drag instead of a click. */
const DRAG_THRESHOLD = 6;
/** Fallback for the snap animation's transitionend (ms). */
const SNAP_TIMEOUT_MS = 700;

const ICONS = {
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  close:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  reset:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>',
  chevron:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>',
  sparkle:
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.5c.4 0 .7.3.8.7l1 4.2a4 4 0 0 0 2.8 2.8l4.2 1c.4.1.7.4.7.8s-.3.7-.7.8l-4.2 1a4 4 0 0 0-2.8 2.8l-1 4.2c-.1.4-.4.7-.8.7s-.7-.3-.8-.7l-1-4.2a4 4 0 0 0-2.8-2.8l-4.2-1a.8.8 0 0 1 0-1.6l4.2-1a4 4 0 0 0 2.8-2.8l1-4.2c.1-.4.4-.7.8-.7Z"/></svg>',
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  attrs: Record<string, string> = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function supportsColorMix(): boolean {
  try {
    return typeof CSS !== 'undefined' && CSS.supports('color', 'color-mix(in srgb, red 50%, blue)');
  } catch {
    return false;
  }
}

export type WidgetEvent = 'close' | 'ticket' | 'auth';

export class ChatWidget {
  readonly host: HTMLElement;
  private readonly shadow: ShadowRoot;
  private readonly root: HTMLDivElement;
  private readonly launcher: HTMLButtonElement;
  /** Host-page element that last opened the chat (for focus return when the launcher is hidden). */
  private lastTrigger: HTMLElement | null = null;
  private readonly greeting: HTMLDivElement;
  private readonly panel: HTMLDivElement;
  /** Drag handle on the panel's inner edge (left for a right corner, right for a left corner). */
  private readonly resizer: HTMLDivElement;
  /** Width the visitor chose by resizing; null means the default width. */
  private panelWidth: number | null = null;
  /** Set when a drag ends on the launcher, so the click that follows does not open the chat. */
  private suppressLauncherClick = false;
  /** Stops a running snap animation (set while one runs). */
  private stopSnap: (() => void) | null = null;
  /** Home screen (null when the home screen is off). */
  private readonly homeView: HTMLDivElement | null = null;
  private readonly chatView: HTMLDivElement;
  private view: 'home' | 'chat' = 'chat';
  private readonly assistantName: string;
  private readonly avatarUrl: string | null;
  private readonly statusText: string | null;
  private readonly list: HTMLDivElement;
  private readonly input: HTMLTextAreaElement;
  private readonly sendBtn: HTMLButtonElement;
  private readonly status: HTMLDivElement;
  private messages: StoredMessage[] = [];
  /** Whether new content should keep the list scrolled to the bottom. */
  private stickToBottom = true;
  private isOpen = false;
  private controller: AbortController | null = null;
  private greetingTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the welcome message was first shown in an empty conversation. */
  private welcomeAt: number | undefined;
  private readonly storageKey: string;
  /** Set while a support ticket is being set up in the chat. Kept with the conversation. */
  private ticketMode: TicketMode | null = null;

  /** App mode: the chat fills the page of a mobile app's WebView and the app owns closing it. */
  private readonly appMode: boolean;
  private readonly listeners = new Map<WidgetEvent, Set<() => void>>();
  /** The visitor's access token (memory only) and the recovery when it is not accepted. */
  private readonly auth = new AuthSession(() => {
    if (!this.listeners.get('auth')?.size) return false;
    this.emit('auth');
    return true;
  });

  constructor(
    private readonly apiBase: string,
    private readonly config: WidgetConfig,
    options: { appMode?: boolean } = {},
  ) {
    this.appMode = options.appMode === true;
    this.storageKey = `chatbot-widget:v${STORAGE_VERSION}:${apiBase}`;
    // Older servers send aiName/logoUrl/subtitle instead of assistant.
    this.assistantName = config.assistant?.name ?? config.aiName ?? 'Assistant';
    this.avatarUrl = (config.assistant ? config.assistant.avatarUrl : config.logoUrl) ?? null;
    this.statusText = (config.assistant ? config.assistant.statusText : config.subtitle) ?? null;
    this.host = el('div', undefined, { 'data-chatbot-widget': '' });
    this.shadow = this.host.attachShadow({ mode: 'open' });
    const style = el('style');
    style.textContent = STYLES;
    this.shadow.appendChild(style);

    const t = config.theme;
    // The corner the visitor dragged the launcher to wins over the configured one (only when
    // there is a launcher to drag).
    const savedCorner = local.get(`${this.storageKey}:corner`);
    const draggable = !config.launcher?.hidden && !this.appMode;
    const position = draggable && isCorner(savedCorner) ? savedCorner : t.position;
    this.root = el('div', 'cb-root', { 'data-theme': t.mode, 'data-position': position });
    const primary = safeColor(t.primaryColor);
    this.root.style.setProperty('--cb-primary', primary);
    // Older browsers without color-mix(): a flat badge colour instead of a broken one.
    if (!supportsColorMix()) {
      this.root.style.setProperty('--cb-badge-bg', 'rgba(127, 127, 127, 0.18)');
    }
    this.root.style.setProperty(
      '--cb-radius',
      `${Math.max(0, Math.min(32, Number(t.borderRadius) || 0))}px`,
    );

    // Greeting popup (closed state only)
    this.greeting = el('div', 'cb-greeting', { role: 'status' });
    this.greeting.hidden = true;
    const greetBody = el('button', '', {
      type: 'button',
      'aria-label': `Open chat: ${config.initialMessage.text}`,
    });
    greetBody.style.cssText = 'display:flex;gap:10px;align-items:flex-start;text-align:left;';
    greetBody.append(
      this.avatar('md'),
      Object.assign(el('span', 'cb-greeting-text'), { textContent: config.initialMessage.text }),
    );
    greetBody.addEventListener('click', () => this.open());
    const greetClose = el('button', 'cb-greeting-close', {
      type: 'button',
      'aria-label': 'Dismiss message',
    });
    greetClose.textContent = '×';
    greetClose.addEventListener('click', (e) => {
      e.stopPropagation();
      this.dismissGreeting();
    });
    this.greeting.append(greetBody, greetClose);

    // Panel: the home screen and the chat are two views inside it.
    this.panel = el('div', 'cb-panel', {
      role: 'dialog',
      'aria-label': `Chat with ${this.assistantName}`,
    });
    this.panel.hidden = true;

    const header = el('div', 'cb-header');
    if (config.home) {
      const backBtn = el('button', 'cb-icon-btn cb-back', {
        type: 'button',
        'aria-label': 'Back to home',
      });
      backBtn.innerHTML = ICONS.back;
      backBtn.addEventListener('click', () => this.showView('home'));
      header.append(backBtn);
    }
    const headerText = el('div', 'cb-header-text');
    headerText.append(Object.assign(el('div', 'cb-title'), { textContent: this.assistantName }));
    if (this.statusText) {
      const status = el('div', 'cb-status');
      status.append(Object.assign(el('span', 'cb-status-text'), { textContent: this.statusText }));
      headerText.append(status);
    }
    const resetBtn = el('button', 'cb-icon-btn', {
      type: 'button',
      'aria-label': 'Start a new conversation',
      title: 'New conversation',
    });
    resetBtn.innerHTML = ICONS.reset;
    resetBtn.addEventListener('click', () => this.reset());
    header.append(this.avatar('md', true), headerText);
    if (config.showResetButton) header.append(resetBtn);
    header.append(this.closeButton());

    this.list = el('div', 'cb-messages', {
      role: 'log',
      'aria-live': 'polite',
      'aria-relevant': 'additions',
    });
    this.status = el('div', 'cb-sr-only', { 'aria-live': 'assertive' });
    this.list.addEventListener('scroll', () => {
      this.stickToBottom = this.isNearBottom();
    });

    const form = el('form', 'cb-composer');
    const inputBox = el('div', 'cb-inputbox');
    this.input = el('textarea', 'cb-input', {
      rows: '1',
      'aria-label': 'Message',
      placeholder: config.placeholder,
      maxlength: String(config.limits.maxMessageLength),
    });
    this.input.addEventListener('input', () => this.autosize());
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    this.sendBtn = el('button', 'cb-send', { type: 'submit', 'aria-label': 'Send message' });
    this.sendBtn.innerHTML = ICONS.send;
    inputBox.append(this.input, this.sendBtn);
    form.append(inputBox);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (this.controller) this.controller.abort();
      else void this.send(this.input.value);
    });

    this.chatView = el('div', 'cb-view cb-chat');
    this.chatView.append(header, this.list, form);
    if (config.home) {
      this.homeView = el('div', 'cb-view cb-home');
      this.panel.append(this.homeView);
    }
    this.panel.append(this.chatView, this.status);
    if (t.showBranding) {
      this.panel.append(
        Object.assign(el('div', 'cb-branding'), {
          textContent: 'Powered by rag-ai-chatbot',
        }),
      );
    }
    this.panel.dataset.view = 'chat';

    this.resizer = el('div', 'cb-resize', {
      role: 'separator',
      'aria-orientation': 'vertical',
      'aria-label': 'Resize chat',
      title: 'Drag to resize, double-click to reset',
      tabindex: '0',
    });
    this.panel.append(this.resizer);
    this.initResize();

    const launcherCfg = config.launcher;
    this.root.style.setProperty(
      '--cb-launcher-size',
      `${Math.max(40, Math.min(80, Number(launcherCfg?.size) || 56))}px`,
    );
    if (this.appMode) this.root.dataset.mode = 'app';
    if (launcherCfg?.hidden || this.appMode) this.root.dataset.launcher = 'hidden';
    this.launcher = el('button', 'cb-launcher', {
      type: 'button',
      'aria-label': `Open chat with ${this.assistantName}`,
      'aria-expanded': 'false',
    });
    this.renderLauncher();
    this.launcher.addEventListener('click', () => {
      if (this.suppressLauncherClick) {
        this.suppressLauncherClick = false;
        return;
      }
      this.toggle();
    });
    if (draggable) this.initLauncherDrag();

    this.root.append(this.greeting, this.panel);
    // With `launcher.hidden` the site opens the chat from its own button instead.
    if (!launcherCfg?.hidden && !this.appMode) this.root.append(this.launcher);
    this.shadow.appendChild(this.root);
    this.root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.isOpen) {
        this.close();
        this.returnFocus();
      }
    });
  }

  /**
   * Custom icon (or the default) plus optional text. While the chat is open the launcher is
   * animated out of view (the header has its own close button), so it keeps this look throughout.
   */
  private renderLauncher(): void {
    const cfg = this.config.launcher;
    this.launcher.replaceChildren();
    this.launcher.classList.toggle('cb-launcher-pill', Boolean(cfg?.text));
    if (cfg?.iconUrl) {
      const img = el('img', 'cb-launcher-img', {
        alt: '',
        src: cfg.iconUrl,
        referrerpolicy: 'no-referrer',
      });
      img.addEventListener(
        'error',
        () => {
          const fallback = el('span', 'cb-launcher-icon', { 'aria-hidden': 'true' });
          fallback.innerHTML = ICONS.chat;
          img.replaceWith(fallback);
        },
        { once: true },
      );
      this.launcher.append(img);
    } else {
      const icon = el('span', 'cb-launcher-icon', { 'aria-hidden': 'true' });
      icon.innerHTML = ICONS.chat;
      this.launcher.append(icon);
    }
    if (cfg?.text) {
      const label = el('span', 'cb-launcher-text');
      label.textContent = cfg.text;
      this.launcher.append(label);
    }
  }

  /** Sends keyboard focus back to whatever opened the chat. */
  private returnFocus(): void {
    if (this.launcher.isConnected) this.launcher.focus();
    else this.lastTrigger?.focus();
  }

  /**
   * Lets the host page open the chat from its own elements:
   * <button data-chatbot-open>, <button data-chatbot-toggle>, <button data-chatbot-close> or
   * <button data-chatbot-support> (starts a support ticket in the chat).
   */
  private readonly onHostClick = (e: MouseEvent): void => {
    const target = e.target instanceof Element ? e.target : null;
    const trigger = target?.closest<HTMLElement>(
      '[data-chatbot-open], [data-chatbot-toggle], [data-chatbot-close], [data-chatbot-support]',
    );
    if (!trigger) return;
    e.preventDefault();
    this.lastTrigger = trigger;
    if (trigger.hasAttribute('data-chatbot-support')) this.contactSupport();
    else if (trigger.hasAttribute('data-chatbot-open')) this.open();
    else if (trigger.hasAttribute('data-chatbot-close')) this.close();
    else this.toggle();
  };

  mount(target: HTMLElement = document.body): this {
    target.appendChild(this.host);
    document.addEventListener('click', this.onHostClick);
    // Needs the document: colours other than hex and rgb() are resolved by the browser.
    const fill = resolveTheme(this.config.theme);
    const vars: Record<string, string> = {
      '--cb-accent': fill.end,
      '--cb-on-primary': fill.text,
      '--cb-dark-start': fill.darkStart,
      '--cb-dark-end': fill.darkEnd,
      '--cb-on-dark': fill.darkText,
      '--cb-ink': fill.ink,
    };
    for (const [name, value] of Object.entries(vars)) this.root.style.setProperty(name, value);
    // Light brand colours carry dark text; their glass cards need more white to stand out.
    const textRgb = toRgb(fill.text);
    this.root.dataset.fillTone = textRgb && luminance(textRgb) < 0.5 ? 'light' : 'dark';
    if (fill.lowContrast !== undefined) {
      console.warn(
        `[chatbot] theme.textColor ${fill.text} has a contrast of ${fill.lowContrast}:1 on the fill; at least 4.5:1 is recommended.`,
      );
    }
    this.restore();
    const savedWidth = Number(local.get(`${this.storageKey}:width`));
    if (Number.isFinite(savedWidth) && savedWidth > 0) this.setPanelWidth(savedWidth, false);
    else this.updateResizerValues();
    // In app mode the chat is always open, and without raising the keyboard.
    if (this.appMode || session.get(`${this.storageKey}:open`) === '1') this.open(false);
    else this.scheduleGreeting();
    return this;
  }

  /**
   * The assistant's avatar image if configured, otherwise (or if it fails to load) a sparkle on
   * the brand fill. `frost`: a see-through tile for use on the gradient (header, home screen).
   */
  private avatar(size: 'sm' | 'md' | 'lg' | 'xl' = 'sm', frost = false, extra = ''): HTMLElement {
    const cls = [
      'cb-avatar',
      size === 'sm' ? 'cb-avatar-sm' : `cb-avatar-${size}`,
      frost ? 'cb-frost' : '',
      extra,
    ]
      .filter(Boolean)
      .join(' ');
    const fallback = () => {
      const span = el('span', cls, { 'aria-hidden': 'true' });
      span.innerHTML = ICONS.sparkle;
      return span;
    };
    if (!this.avatarUrl) return fallback();
    const img = el('img', cls, { alt: '', src: this.avatarUrl, referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => img.replaceWith(fallback()), { once: true });
    return img;
  }

  private closeButton(): HTMLButtonElement {
    const btn = el('button', 'cb-icon-btn', { type: 'button', 'aria-label': 'Close chat' });
    btn.innerHTML = ICONS.close;
    btn.addEventListener('click', () => {
      this.close();
      this.returnFocus();
    });
    return btn;
  }

  // ---------- Home screen ----------
  /**
   * Builds the home screen: greeting, the recent conversation (if any), one call to action and the
   * popular questions (if configured).
   */
  private renderHome(): void {
    const view = this.homeView;
    const home = this.config.home;
    if (!view || !home) return;
    view.replaceChildren();
    view.append(
      el('div', 'cb-deco cb-deco-1', { 'aria-hidden': 'true' }),
      el('div', 'cb-deco cb-deco-2', { 'aria-hidden': 'true' }),
    );

    const top = el('div', 'cb-home-top');
    const mark = () => this.avatar('lg', true, 'cb-home-mark');
    const brand = this.config.brand;
    if (brand?.logoUrl) {
      const logo = el('img', 'cb-brand-logo', {
        src: brand.logoUrl,
        alt: brand.name ?? '',
        referrerpolicy: 'no-referrer',
      });
      logo.addEventListener('error', () => logo.replaceWith(mark()), { once: true });
      top.append(logo);
    } else {
      top.append(mark());
    }
    top.append(this.closeButton());

    const last = this.messages.at(-1);
    const hero = el('div', 'cb-home-hero');
    const title = el('h2', 'cb-home-title');
    title.textContent = last ? home.returningTitle : home.title;
    hero.append(title);
    if (home.subtitle) {
      hero.append(Object.assign(el('p', 'cb-home-sub'), { textContent: home.subtitle }));
    }

    // Figma: the recent conversation (if any), the start button, then the popular questions.
    const body = el('div', 'cb-home-body');
    if (last) body.append(this.recentCard(last));
    body.append(this.startButton(Boolean(last)));
    if (home.questions?.items.length) body.append(this.questionsCard(home.questions));
    view.append(top, hero, body);
  }

  /** "Popular questions": a click asks that question in the chat. */
  private questionsCard(questions: { title: string; items: string[] }): HTMLElement {
    const card = el('div', 'cb-card cb-questions', { role: 'group' });
    const label = el('span', 'cb-card-label', { id: 'cb-questions-label' });
    label.textContent = questions.title;
    card.setAttribute('aria-labelledby', label.id);
    card.append(label);
    for (const q of questions.items) {
      const btn = el('button', 'cb-question', { type: 'button' });
      const text = el('span', 'cb-question-text');
      text.textContent = q;
      const chevron = el('span', 'cb-chevron', { 'aria-hidden': 'true' });
      chevron.innerHTML = ICONS.chevron;
      btn.append(text, chevron);
      btn.addEventListener('click', () => void this.send(q));
      card.append(btn);
    }
    return card;
  }

  /** "Recent conversation": opens the chat where the visitor left off. */
  private recentCard(last: StoredMessage): HTMLElement {
    const recent = el('button', 'cb-card cb-recent', { type: 'button' });
    const row = el('span', 'cb-recent-row');
    const text = el('span', 'cb-recent-text');
    const head = el('span', 'cb-recent-head');
    head.append(Object.assign(el('span', 'cb-recent-name'), { textContent: this.assistantName }));
    if (this.config.showTimestamps && last.at !== undefined) {
      const time = el('time', 'cb-recent-time', { datetime: new Date(last.at).toISOString() });
      time.textContent = isSameDay(last.at, Date.now()) ? formatTime(last.at) : dayLabel(last.at);
      head.append(time);
    }
    const preview = el('span', 'cb-recent-preview');
    preview.textContent = `${last.role === 'user' ? 'You: ' : ''}${plainText(last.content)}`;
    text.append(head, preview);
    const chevron = el('span', 'cb-chevron', { 'aria-hidden': 'true' });
    chevron.innerHTML = ICONS.chevron;
    row.append(this.avatar('lg', true), text, chevron);
    recent.append(
      Object.assign(el('span', 'cb-card-label'), { textContent: 'Recent conversation' }),
      row,
    );
    recent.setAttribute('aria-label', `Continue the conversation. ${preview.textContent}`);
    recent.addEventListener('click', () => this.showView('chat'));
    return recent;
  }

  /**
   * The one call to action: "Start a conversation" on a first visit, "Start a new chat" (which
   * clears the conversation and any ticket being set up) when there is one.
   */
  private startButton(hasConversation: boolean): HTMLElement {
    const btn = el('button', 'cb-start', { type: 'button' });
    const label = el('span', 'cb-start-title');
    label.textContent = hasConversation ? 'Start a new chat' : 'Start a conversation';
    const icon = el('span', 'cb-start-icon', { 'aria-hidden': 'true' });
    icon.innerHTML = ICONS.send;
    btn.append(label, icon);
    btn.addEventListener('click', () => {
      if (hasConversation) this.reset(false);
      this.showView('chat');
    });
    return btn;
  }

  /** Switches between the home screen and the chat. */
  private showView(view: 'home' | 'chat', focus = true): void {
    if (!this.homeView) view = 'chat';
    const changed = this.view !== view;
    this.view = view;
    this.panel.dataset.view = view;
    if (this.homeView) this.homeView.hidden = view !== 'home';
    this.chatView.hidden = view !== 'chat';
    session.set(`${this.storageKey}:view`, view);
    const shown = view === 'home' ? this.homeView! : this.chatView;
    if (changed && !prefersReducedMotion()) {
      shown.classList.remove('cb-view-enter');
      void shown.offsetWidth;
      shown.classList.add('cb-view-enter');
    }
    if (view === 'home') {
      this.renderHome();
      if (focus) {
        this.homeView!.querySelector<HTMLElement>('.cb-start')?.focus();
      }
      return;
    }
    if (this.messages.length === 0) this.renderAll();
    // Opening the chat always shows the latest message.
    this.scrollToEnd(true);
    if (focus) this.input.focus();
  }

  /** Which view is showing: the home screen or the chat. */
  get currentView(): 'home' | 'chat' {
    return this.view;
  }

  // ---------- Greeting ----------
  private scheduleGreeting(): void {
    const g = this.config.initialMessage;
    if (!g.enabled || this.isOpen) return;
    if (g.showOnce && session.get(`${this.storageKey}:greeted`) === '1') return;
    this.greetingTimer = setTimeout(
      () => {
        if (this.isOpen) return;
        this.greeting.hidden = false;
        if (g.showOnce) session.set(`${this.storageKey}:greeted`, '1');
      },
      Math.max(0, g.delayMs),
    );
  }

  private dismissGreeting(): void {
    clearTimeout(this.greetingTimer);
    this.greeting.hidden = true;
  }

  get greetingVisible(): boolean {
    return !this.greeting.hidden;
  }

  // ---------- Moving the launcher ----------
  /**
   * The launcher can be dragged anywhere while the chat is closed; on release it snaps to the
   * nearest corner with a springy animation. Alt + arrow keys do the same from the keyboard.
   */
  private initLauncherDrag(): void {
    const launcher = this.launcher;
    let press: { x: number; y: number; id: number } | null = null;
    let dragging = false;
    let launcherBox: DOMRect | null = null;
    let rootBox: DOMRect | null = null;
    let dx = 0;
    let dy = 0;

    launcher.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || this.isOpen) return;
      press = { x: e.clientX, y: e.clientY, id: e.pointerId };
      dragging = false;
      // Capture now: a quick flick leaves the button before the first pointermove arrives.
      // The click after a short press still lands on the launcher.
      launcher.setPointerCapture?.(e.pointerId);
    });

    launcher.addEventListener('pointermove', (e) => {
      if (!press || e.pointerId !== press.id) return;
      const mx = e.clientX - press.x;
      const my = e.clientY - press.y;
      if (!dragging) {
        if (Math.hypot(mx, my) < DRAG_THRESHOLD) return;
        dragging = true;
        this.stopSnap?.();
        launcherBox = launcher.getBoundingClientRect();
        rootBox = this.root.getBoundingClientRect();
        this.root.dataset.dragging = '';
      }
      // Follow the pointer, but keep the whole button on screen.
      const box = launcherBox!;
      dx = Math.max(-box.left, Math.min(window.innerWidth - box.right, mx));
      dy = Math.max(-box.top, Math.min(window.innerHeight - box.bottom, my));
      this.root.style.transform = `translate(${dx}px, ${dy}px)`;
    });

    const finish = (e: PointerEvent) => {
      if (!press || e.pointerId !== press.id) return;
      press = null;
      if (launcher.hasPointerCapture?.(e.pointerId)) launcher.releasePointerCapture(e.pointerId);
      if (!dragging) return;
      dragging = false;
      delete this.root.dataset.dragging;
      // The click event that follows this pointerup must not open the chat.
      this.suppressLauncherClick = true;
      setTimeout(() => (this.suppressLauncherClick = false), 0);
      const box = launcherBox!;
      const cx = (box.left + box.right) / 2 + dx;
      const cy = (box.top + box.bottom) / 2 + dy;
      const vertical = cy < window.innerHeight / 2 ? 'top' : 'bottom';
      const horizontal = cx < window.innerWidth / 2 ? 'left' : 'right';
      this.moveTo(`${vertical}-${horizontal}`, { x: rootBox!.left + dx, y: rootBox!.top + dy });
    };
    launcher.addEventListener('pointerup', finish);
    launcher.addEventListener('pointercancel', finish);

    launcher.addEventListener('keydown', (e) => {
      if (!e.altKey || this.isOpen) return;
      const [vertical, horizontal] = (this.root.dataset.position ?? 'bottom-right').split('-');
      let next: string;
      if (e.key === 'ArrowUp') next = `top-${horizontal}`;
      else if (e.key === 'ArrowDown') next = `bottom-${horizontal}`;
      else if (e.key === 'ArrowLeft') next = `${vertical}-left`;
      else if (e.key === 'ArrowRight') next = `${vertical}-right`;
      else return;
      e.preventDefault();
      const box = this.root.getBoundingClientRect();
      this.moveTo(next, { x: box.left, y: box.top });
    });
  }

  /** Moves the widget to a corner and saves it; `from` (the current spot) animates the move. */
  private moveTo(corner: string, from?: { x: number; y: number }): void {
    if (!isCorner(corner)) return;
    this.stopSnap?.();
    this.root.style.transform = '';
    this.root.dataset.position = corner;
    local.set(`${this.storageKey}:corner`, corner);
    if (!from || prefersReducedMotion()) return;

    // FLIP: start the root where it was, then let it spring into the new corner.
    const to = this.root.getBoundingClientRect();
    const x = from.x - to.left;
    const y = from.y - to.top;
    if (Math.abs(x) < 1 && Math.abs(y) < 1) return;
    this.root.style.transform = `translate(${x}px, ${y}px)`;
    void this.root.offsetWidth; // apply the start position before the transition begins
    this.root.dataset.snapping = '';
    this.root.style.transform = '';

    const onEnd = (e: TransitionEvent) => {
      if (e.target === this.root && e.propertyName === 'transform') stop();
    };
    const timer = setTimeout(() => stop(), SNAP_TIMEOUT_MS);
    const stop = () => {
      clearTimeout(timer);
      this.root.removeEventListener('transitionend', onEnd);
      delete this.root.dataset.snapping;
      this.stopSnap = null;
    };
    this.root.addEventListener('transitionend', onEnd);
    this.stopSnap = stop;
  }

  // ---------- Resize ----------
  private maxPanelWidth(): number {
    return Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, window.innerWidth - PANEL_EDGE_GAP));
  }

  private currentPanelWidth(): number {
    return this.panelWidth ?? PANEL_DEFAULT_WIDTH;
  }

  /** Sets the panel width (clamped to the limits); null goes back to the default. */
  private setPanelWidth(width: number | null, save = true): void {
    const key = `${this.storageKey}:width`;
    if (width === null) {
      this.panelWidth = null;
      this.root.style.removeProperty('--cb-panel-width');
      if (save) local.remove(key);
    } else {
      const clamped = Math.round(Math.max(PANEL_MIN_WIDTH, Math.min(this.maxPanelWidth(), width)));
      this.panelWidth = clamped;
      this.root.style.setProperty('--cb-panel-width', `${clamped}px`);
      if (save) local.set(key, String(clamped));
    }
    this.updateResizerValues();
  }

  private updateResizerValues(): void {
    this.resizer.setAttribute('aria-valuemin', String(PANEL_MIN_WIDTH));
    this.resizer.setAttribute('aria-valuemax', String(this.maxPanelWidth()));
    this.resizer.setAttribute('aria-valuenow', String(this.currentPanelWidth()));
  }

  /** Drag (mouse, pen or touch), arrow keys and double-click on the handle. */
  private initResize(): void {
    // The panel grows away from its anchored side: leftwards when it sits bottom-right.
    const direction = () => (this.root.dataset.position?.endsWith('-left') ? 1 : -1);
    let startX = 0;
    let startWidth = 0;
    let dragging = false;

    const end = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      delete this.root.dataset.resizing;
      if (this.resizer.hasPointerCapture?.(e.pointerId)) {
        this.resizer.releasePointerCapture(e.pointerId);
      }
      if (this.panelWidth !== null) local.set(`${this.storageKey}:width`, String(this.panelWidth));
    };

    this.resizer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      startX = e.clientX;
      startWidth = this.panel.getBoundingClientRect().width || this.currentPanelWidth();
      this.root.dataset.resizing = '';
      this.resizer.setPointerCapture?.(e.pointerId);
    });
    this.resizer.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      this.setPanelWidth(startWidth + direction() * (e.clientX - startX), false);
    });
    this.resizer.addEventListener('pointerup', end);
    this.resizer.addEventListener('pointercancel', end);
    this.resizer.addEventListener('lostpointercapture', end);

    this.resizer.addEventListener('dblclick', () => this.setPanelWidth(null));
    this.resizer.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? PANEL_RESIZE_STEP * 3 : PANEL_RESIZE_STEP;
      const width = this.currentPanelWidth();
      let next: number | null | undefined;
      if (e.key === 'ArrowLeft') next = width - direction() * step;
      else if (e.key === 'ArrowRight') next = width + direction() * step;
      else if (e.key === 'Home') next = PANEL_MIN_WIDTH;
      else if (e.key === 'End') next = this.maxPanelWidth();
      else if (e.key === 'Enter') next = null;
      else return;
      e.preventDefault();
      this.setPanelWidth(next);
    });
  }

  // ---------- Open / close ----------
  open(focus = true): void {
    this.dismissGreeting();
    if (this.isOpen) return;
    // Finish a launcher snap at once: a transform on the root would offset the full-screen panel.
    this.stopSnap?.();
    this.isOpen = true;
    this.panel.hidden = false;
    // The launcher animates out (styles: .cb-root[data-open] .cb-launcher) and is hidden from
    // pointer, keyboard and screen readers until the chat closes.
    this.launcher.setAttribute('aria-expanded', 'true');
    this.root.dataset.open = '';
    session.set(`${this.storageKey}:open`, '1');
    // Within a browser session the visitor returns to the view they left; otherwise home.
    const target =
      session.get(`${this.storageKey}:view`) === 'chat' || !this.homeView ? 'chat' : 'home';
    this.view = target === 'chat' ? 'home' : 'chat';
    this.showView(target, focus);
  }

  close(): void {
    if (this.appMode) {
      // The page is the chat, so there is nothing to hide: tell the app, which closes the WebView.
      this.emit('close');
      return;
    }
    if (!this.isOpen) return;
    this.isOpen = false;
    this.panel.hidden = true;
    this.launcher.setAttribute('aria-expanded', 'false');
    delete this.root.dataset.open;
    session.set(`${this.storageKey}:open`, '0');
  }

  /**
   * Gives the widget the visitor's access token (or null when they sign out). It is kept in memory
   * only and sent as `Authorization: Bearer` with support-ticket requests, so the host's
   * `tickets.identify` can recognise the visitor. Call it again whenever the token is refreshed.
   */
  setAuth(token: string | null): void {
    if (!this.auth.set(token)) {
      console.warn(
        '[chatbot] setAuth was ignored: the token must be a string of 1–8192 printable ASCII characters, or null.',
      );
    }
  }

  /**
   * Listens for `close` (the visitor pressed close, app mode), `ticket` (a support ticket was
   * created) and `auth` (the server did not accept the token: give the widget a new one with
   * `setAuth`; the widget waits about ten seconds). Returns a function that removes the listener.
   * No message text, contact details or tokens are passed to listeners.
   */
  on(event: WidgetEvent, listener: () => void): () => void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
    return () => set.delete(listener);
  }

  private emit(event: WidgetEvent): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      try {
        listener();
      } catch (err) {
        console.warn('[chatbot] A listener threw an error.', err);
      }
    }
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  get opened(): boolean {
    return this.isOpen;
  }

  /**
   * Opens the chat and starts a support ticket: the widget asks what the visitor needs (no model
   * call) and the assistant takes it from there. Does nothing when tickets are off.
   */
  contactSupport(reason: TicketReason = 'manual'): void {
    const cfg = this.config.tickets;
    if (!cfg) return;
    this.open(false);
    this.showView('chat', false);
    if (this.controller) return;
    if (!this.ticketMode) {
      const start: StoredMessage = { role: 'assistant', content: cfg.text.start, at: Date.now() };
      this.messages.push(start);
      const row = this.bubble(start);
      row.classList.add('cb-enter');
      this.list.append(row);
      this.ticketMode = { reason };
      this.persist();
    }
    this.scrollToEnd(true);
    this.input.focus();
  }

  /** Clears the conversation (and any ticket being set up). */
  reset(focus = true): void {
    this.controller?.abort();
    this.messages = [];
    this.welcomeAt = undefined;
    this.ticketMode = null;
    local.remove(this.storageKey);
    this.renderAll();
    if (this.view === 'home') this.renderHome();
    else if (focus) this.input.focus();
  }

  // ---------- Persistence ----------
  private restore(): void {
    const raw = local.get(this.storageKey);
    if (!raw) return;
    try {
      const data = JSON.parse(raw) as {
        savedAt: number;
        welcomeAt?: unknown;
        ticket?: { reason?: unknown };
        messages: StoredMessage[];
      };
      if (Date.now() - data.savedAt > SESSION_TTL_MS || !Array.isArray(data.messages)) {
        local.remove(this.storageKey);
        return;
      }
      this.messages = data.messages
        .filter(
          (m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string',
        )
        .map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.sources ? { sources: m.sources } : {}),
          at: typeof m.at === 'number' && Number.isFinite(m.at) ? m.at : undefined,
        }))
        .slice(-MAX_STORED_MESSAGES);
      if (
        typeof data.welcomeAt === 'number' &&
        Number.isFinite(data.welcomeAt) &&
        data.welcomeAt <= Date.now()
      ) {
        this.welcomeAt = data.welcomeAt;
      }
      const reason = data.ticket?.reason;
      if (
        this.config.tickets &&
        (reason === 'no_answer' ||
          reason === 'stuck' ||
          reason === 'handoff' ||
          reason === 'manual')
      ) {
        this.ticketMode = { reason };
      }
      this.renderAll();
    } catch {
      local.remove(this.storageKey);
    }
  }

  private persist(): void {
    local.set(
      this.storageKey,
      JSON.stringify({
        savedAt: Date.now(),
        ...(this.welcomeAt !== undefined ? { welcomeAt: this.welcomeAt } : {}),
        ...(this.ticketMode ? { ticket: this.ticketMode } : {}),
        messages: this.messages.slice(-MAX_STORED_MESSAGES),
      }),
    );
  }

  // ---------- Rendering ----------
  private renderAll(): void {
    this.list.replaceChildren();
    const timed = this.messages.filter((m) => m.at !== undefined);
    // The welcome message is not stored as a message. Its time is when the visitor first saw it
    // (the chat opened while empty), kept with the conversation. Older saved chats fall back to
    // the first message's time; chats saved without any times show none.
    if (this.welcomeAt === undefined && this.messages.length === 0 && this.isOpen) {
      this.welcomeAt = Date.now();
    }
    const welcomeAt = this.welcomeAt ?? timed[0]?.at;
    const start = welcomeAt ?? Date.now();
    // A date divider sits at the top (above the welcome message) and wherever the day changes.
    if (this.config.showTimestamps) this.list.append(this.divider(start));
    if (this.config.initialMessage.enabled) {
      this.list.append(
        this.bubble({ role: 'assistant', content: this.config.initialMessage.text, at: welcomeAt }),
      );
    }
    let previous: number | undefined = start;
    for (const m of this.messages) {
      if (this.config.showTimestamps && m.at !== undefined && previous !== undefined) {
        if (!isSameDay(previous, m.at)) this.list.append(this.divider(m.at));
        previous = m.at;
      }
      this.list.append(this.bubble(m));
    }
  }

  private bubble(m: StoredMessage): HTMLElement {
    if (m.role === 'user') {
      // User bubble and its time are grouped so both align to the right.
      const group = el('div', 'cb-group cb-group-user');
      const node = el('div', 'cb-msg cb-msg-user');
      node.textContent = m.content;
      group.append(node);
      this.appendTime(group, m.at);
      return group;
    }
    const { row, meta, node } = this.assistantRow();
    this.fillAssistant(node, m.content, m.sources);
    this.appendTime(meta, m.at, true);
    return row;
  }

  /** Assistant messages sit next to a small avatar, with "Name · time" above the bubble. */
  private assistantRow(): { row: HTMLDivElement; meta: HTMLDivElement; node: HTMLDivElement } {
    const row = el('div', 'cb-row');
    const col = el('div', 'cb-col');
    const meta = el('div', 'cb-meta');
    meta.textContent = this.assistantName;
    const node = el('div', 'cb-msg cb-msg-assistant');
    col.append(meta, node);
    row.append(this.avatar('sm'), col);
    return { row, meta, node };
  }

  private appendTime(container: HTMLElement, at: number | undefined, inline = false): void {
    if (!this.config.showTimestamps || at === undefined) return;
    if (inline) container.append(document.createTextNode(' · '));
    const time = el('time', 'cb-time', {
      datetime: new Date(at).toISOString(),
      title: formatFull(at),
    });
    time.textContent = formatTime(at);
    container.append(time);
  }

  private divider(at: number): HTMLElement {
    const node = el('div', 'cb-divider', { role: 'separator' });
    node.textContent = dayLabel(at);
    return node;
  }

  /** Time of the most recent timestamped message, if any. */
  private lastMessageTime(): number | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const at = this.messages[i]!.at;
      if (at !== undefined) return at;
    }
    return undefined;
  }

  private fillAssistant(
    node: HTMLElement,
    content: string,
    sources?: ChatSource[],
    typing = false,
  ): void {
    // renderMarkdown escapes all input before emitting a fixed set of tags, so this is XSS-safe.
    // Source markers like [1] only make sense when the source list is shown.
    const visible = typing ? hideIncompleteMarkdown(content) : content;
    node.innerHTML = renderMarkdown(visible, { citations: this.config.showSources });
    if (typing) {
      // Blinking cursor at the end of the last block while text is still appearing.
      let host: Element = node;
      for (;;) {
        const last: Element | null = host.lastElementChild;
        if (
          !last ||
          !['P', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE', 'H3', 'H4', 'H5', 'H6'].includes(
            last.tagName,
          )
        )
          break;
        host = last;
      }
      host.append(el('span', 'cb-caret', { 'aria-hidden': 'true' }));
      return;
    }
    if (this.config.showSources && sources && sources.length > 0) {
      const box = el('div', 'cb-sources');
      box.append(document.createTextNode('Sources'));
      const ol = el('ol');
      for (const s of sources) {
        const li = el('li', '', { value: String(s.index) });
        li.textContent = s.title;
        ol.append(li);
      }
      box.append(ol);
      node.append(box);
    }
  }

  /** True when the message list is scrolled to (or within a few pixels of) the bottom. */
  private isNearBottom(): boolean {
    return this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 48;
  }

  /**
   * Keeps the newest message in view, but only while the visitor is already at the bottom.
   * If they scrolled up to read something, streaming text does not pull them back down.
   */
  private scrollToEnd(force = false): void {
    if (force) this.stickToBottom = true;
    if (this.stickToBottom) this.list.scrollTop = this.list.scrollHeight;
  }

  private autosize(): void {
    this.input.style.height = 'auto';
    this.input.style.height = `${Math.min(this.input.scrollHeight, 120)}px`;
  }

  private setBusy(busy: boolean): void {
    this.sendBtn.innerHTML = busy ? ICONS.stop : ICONS.send;
    this.sendBtn.setAttribute('aria-label', busy ? 'Stop generating' : 'Send message');
  }

  // ---------- Chat ----------
  /**
   * Posts a chat request. In ticket mode the cookies and the access token go along (same origin
   * for cookies; the token only to this API), so `tickets.identify` can recognise a signed-in
   * visitor. If the server does not accept the token (401), the host is asked for a new one and the
   * same message is sent once more. If that is rejected too, or the host cannot help, the message
   * goes without a token and the visitor is treated as signed out. So at most three requests.
   */
  private async chatRequest(
    body: unknown,
    handlers: Parameters<typeof streamChat>[2],
    signal: AbortSignal,
    ticketMode: boolean,
  ): Promise<void> {
    let token = ticketMode ? this.auth.token : null;
    for (let attempt = 0; ; attempt++) {
      try {
        await streamChat(`${this.apiBase}/chat`, body, handlers, {
          signal,
          ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
          ...(ticketMode ? { credentials: 'same-origin' as RequestCredentials } : {}),
        });
        return;
      } catch (err) {
        // Only a rejected token is handled here; the 401 comes before any answer text.
        if (!token || !(err instanceof ChatRequestError) || err.status !== 401) throw err;
        token = attempt === 0 ? await this.auth.recover(token, signal) : null;
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      }
    }
  }

  async send(text: string): Promise<void> {
    const message = text.trim().slice(0, this.config.limits.maxMessageLength);
    if (!message || this.controller) return;
    // Messages are shown in the chat, so a message sent from the home screen opens it.
    if (this.view === 'home') this.showView('chat', false);
    const history = this.messages
      .filter((m) => m.content.trim())
      .slice(-this.config.limits.maxHistoryMessages)
      .map(({ role, content }) => ({ role, content }));

    const sentAt = Date.now();
    const previousAt = this.lastMessageTime();
    if (this.config.showTimestamps && previousAt !== undefined && !isSameDay(previousAt, sentAt)) {
      this.list.append(this.divider(sentAt));
    }
    const userMessage: StoredMessage = { role: 'user', content: message, at: sentAt };
    this.messages.push(userMessage);
    const userBubble = this.bubble(userMessage);
    userBubble.classList.add('cb-enter');
    this.list.append(userBubble);
    this.input.value = '';
    this.autosize();

    const reply: StoredMessage = { role: 'assistant', content: '', at: Date.now() };
    const { row, meta, node } = this.assistantRow();
    row.classList.add('cb-enter');
    node.innerHTML =
      '<span class="cb-typing" aria-label="Assistant is typing"><span></span><span></span><span></span></span>';
    this.list.append(row);
    // Sending always jumps to the newest message.
    this.scrollToEnd(true);

    this.controller = new AbortController();
    this.setBusy(true);
    // 'stream': reveal text with a typewriter effect. 'complete' (or reduced motion): show it at once.
    const animate = this.config.responseMode !== 'complete' && !prefersReducedMotion();
    const typewriter = new Typewriter(
      (visible, typing) => {
        this.fillAssistant(node, visible, reply.sources, typing);
        this.scrollToEnd();
      },
      { instant: !animate },
    );
    let escalation: EscalationReason | undefined;
    let ticket: TicketEvent | undefined;
    // Ticket mode is only sent when tickets are on. Cookies go along (same origin only) so the
    // host's tickets.identify can recognise a signed-in visitor.
    const mode = this.config.tickets ? this.ticketMode : null;
    const paint = () => {
      this.fillAssistant(node, reply.content, reply.sources);
      this.scrollToEnd();
    };
    try {
      await this.chatRequest(
        {
          message,
          history,
          ...(mode ? { ticket: { reason: mode.reason, pageUrl: pageUrl() } } : {}),
        },
        {
          onSources: (s) => {
            reply.sources = s;
          },
          onToken: (t) => {
            if (!reply.content && !animate) node.classList.add('cb-reveal');
            reply.content += t;
            typewriter.push(t);
          },
          onError: (msg) => {
            throw new ChatRequestError(500, msg);
          },
          onEscalate: (reason) => {
            escalation = reason;
          },
          onTicket: (t) => {
            ticket = t;
          },
        },
        this.controller.signal,
        Boolean(mode),
      );
      await typewriter.drain();
      paint();
      this.status.textContent = 'Response received';
      this.ticketMode = nextTicketMode(
        this.ticketMode,
        { ...(escalation ? { escalation } : {}), ...(ticket ? { ticket } : {}) },
        this.config.tickets?.autoOffer ?? false,
      );
      if (ticket?.state === 'created') {
        // The ticket has the email now: keep it neither in the browser nor in later requests.
        maskVisitorEmails([...this.messages, reply]);
        this.emit('ticket');
      }
    } catch (err) {
      typewriter.flush();
      if ((err as Error).name === 'AbortError') {
        paint();
      } else {
        const msg =
          err instanceof ChatRequestError
            ? err.message
            : 'Could not reach the assistant. Check your connection and try again.';
        if (!reply.content) row.remove();
        else paint();
        const errNode = el('div', 'cb-msg cb-msg-error', { role: 'alert' });
        errNode.append(Object.assign(el('span'), { textContent: msg }));
        if (!reply.content) {
          // Nothing arrived: offer to send the same message again.
          const retry = el('button', 'cb-retry', { type: 'button' });
          retry.innerHTML = ICONS.reset;
          retry.append(document.createTextNode('Try again'));
          retry.addEventListener('click', () => {
            if (this.controller) return;
            const i = this.messages.lastIndexOf(userMessage);
            if (i !== -1) this.messages.splice(i, 1);
            userBubble.remove();
            errNode.remove();
            void this.send(message);
          });
          errNode.append(retry);
        }
        this.list.append(errNode);
        this.scrollToEnd();
      }
    } finally {
      this.controller = null;
      this.setBusy(false);
      if (reply.content) {
        // Stamp the answer with the time it finished.
        reply.at = Date.now();
        this.messages.push(reply);
        this.appendTime(meta, reply.at, true);
      } else if (row.isConnected && !node.textContent?.trim()) row.remove();
      this.persist();
      // The timestamp (or error note) added above makes the list taller: keep the very end in view.
      this.scrollToEnd();
    }
  }
}

/** Message text without Markdown symbols, on one line (for the recent-conversation preview). */
function plainText(markdown: string): string {
  return markdown
    .replace(/\[(\d+)\]/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The page the visitor is on, without query string or fragment (they can hold tokens). */
function pageUrl(): string | undefined {
  try {
    return `${window.location.origin}${window.location.pathname}`;
  } catch {
    return undefined;
  }
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  } catch {
    return false;
  }
}
