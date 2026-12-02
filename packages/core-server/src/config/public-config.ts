import type { ResolvedTicketsConfig, ResolvedWidgetConfig } from './schema.js';

export interface PublicTicketConfig {
  autoOffer: boolean;
  /** Only the text the widget shows itself; the rest is written by the server. */
  text: { start: string };
}

/** Shape returned by GET /api/config. Built from an explicit allow-list: never spread config here. */
export interface PublicWidgetConfig {
  brand: { name: string | null; logoUrl: string | null };
  assistant: { name: string; avatarUrl: string | null; statusText: string | null };
  /** null when the home screen is off: the chat opens straight into the conversation. */
  home: {
    title: string;
    returningTitle: string;
    subtitle: string | null;
    /** null when there are no questions. */
    questions: { title: string; items: string[] } | null;
  } | null;
  placeholder: string;
  showSources: boolean;
  showResetButton: boolean;
  showTimestamps: boolean;
  responseMode: 'stream' | 'complete';
  launcher: { iconUrl: string | null; text: string | null; size: number; hidden: boolean };
  theme: {
    mode: 'light' | 'dark' | 'auto';
    primaryColor: string;
    fill: 'gradient' | 'solid';
    /** null: the widget derives it from primaryColor. */
    gradientEnd: string | null;
    /** null: the widget picks black or white for contrast. */
    textColor: string | null;
    /** null: the widget derives deep shades of primaryColor. */
    darkGradient: { start: string; end: string } | null;
    position: 'bottom-right' | 'bottom-left';
    borderRadius: number;
    showBranding: boolean;
  };
  initialMessage: {
    enabled: boolean;
    text: string;
    delayMs: number;
    showOnce: boolean;
  };
  limits: {
    maxMessageLength: number;
    maxHistoryMessages: number;
  };
  /** null when support tickets are off. Handlers (onCreate, identify, verify) never appear here. */
  tickets: PublicTicketConfig | null;
}

export function buildPublicConfig(
  widget: ResolvedWidgetConfig,
  limits: { maxMessageLength: number; maxHistoryMessages: number },
  tickets?: ResolvedTicketsConfig,
): PublicWidgetConfig {
  return {
    brand: { name: widget.brand.name ?? null, logoUrl: widget.brand.logoUrl ?? null },
    // The deprecated aiName/logoUrl/subtitle still apply when the new keys are not set.
    assistant: {
      name: widget.assistant.name ?? widget.aiName ?? 'Assistant',
      avatarUrl: widget.assistant.avatarUrl ?? widget.logoUrl ?? null,
      statusText: widget.assistant.statusText ?? widget.subtitle ?? null,
    },
    home: widget.home.enabled
      ? {
          title: widget.home.title,
          returningTitle: widget.home.returningTitle,
          subtitle: widget.home.subtitle ?? null,
          questions:
            widget.home.questions.length > 0
              ? { title: widget.home.questionsTitle, items: [...widget.home.questions] }
              : null,
        }
      : null,
    placeholder: widget.placeholder,
    showSources: widget.showSources,
    showResetButton: widget.showResetButton,
    showTimestamps: widget.showTimestamps,
    responseMode: widget.responseMode,
    launcher: {
      iconUrl: widget.launcher.iconUrl ?? null,
      text: widget.launcher.text ?? null,
      size: widget.launcher.size,
      hidden: widget.launcher.hidden,
    },
    theme: {
      mode: widget.theme.mode,
      primaryColor: widget.theme.primaryColor,
      fill: widget.theme.fill,
      gradientEnd: widget.theme.fill === 'gradient' ? (widget.theme.gradientEnd ?? null) : null,
      textColor: widget.theme.textColor ?? null,
      darkGradient: widget.theme.darkGradient
        ? { start: widget.theme.darkGradient.start, end: widget.theme.darkGradient.end }
        : null,
      position: widget.theme.position,
      borderRadius: widget.theme.borderRadius,
      showBranding: widget.theme.showBranding,
    },
    initialMessage: {
      enabled: widget.initialMessage.enabled,
      text: widget.initialMessage.text,
      delayMs: widget.initialMessage.delayMs,
      showOnce: widget.initialMessage.showOnce,
    },
    limits: {
      maxMessageLength: limits.maxMessageLength,
      maxHistoryMessages: limits.maxHistoryMessages,
    },
    tickets: tickets?.enabled
      ? {
          autoOffer: tickets.autoOffer,
          text: { start: tickets.text.start },
        }
      : null,
  };
}
