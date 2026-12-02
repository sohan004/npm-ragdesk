/**
 * Styles live inside the shadow root, so host page CSS cannot leak in or out.
 * Follows the "Chat Widget v2" Figma design: a brand gradient home screen with glass cards, and a
 * white (light) or midnight (dark) chat with a gradient header.
 *
 * Colours set by the widget at runtime (see colors.ts → resolveTheme):
 *   --cb-primary, --cb-accent (gradient end), --cb-on-primary (text on the fill),
 *   --cb-dark-start, --cb-dark-end, --cb-on-dark (dark mode gradient and its text),
 *   --cb-ink (brand colour readable on white).
 */

/** Midnight palette, used for data-theme="dark" and for "auto" when the visitor's OS is dark. */
const DARK = `
  --cb-bg: #0b0f1c;
  --cb-panel-border: rgba(255, 255, 255, 0.08);
  --cb-surface: #1a2033;
  --cb-text: #e8eaf2;
  --cb-muted: #9aa1b8;
  --cb-divider: #252c42;
  --cb-input-bg: #141929;
  --cb-input-border: #323a55;
  --cb-greeting-bg: #141929;
  --cb-hero: linear-gradient(160deg, var(--cb-dark-start) 0%, var(--cb-dark-end) 100%);
  --cb-header-bg: linear-gradient(135deg, var(--cb-dark-start), var(--cb-dark-end));
  --cb-on-hero: var(--cb-on-dark);
  --cb-glass: color-mix(in srgb, #ffffff 8%, transparent);
  --cb-glass-border: color-mix(in srgb, #ffffff 14%, transparent);
  --cb-frost: rgba(255, 255, 255, 0.14);
  --cb-btn: rgba(255, 255, 255, 0.12);
  --cb-btn-hover: rgba(255, 255, 255, 0.2);
  --cb-link: color-mix(in srgb, var(--cb-primary) 40%, #ffffff);
  --cb-focus: color-mix(in srgb, var(--cb-primary) 45%, #ffffff);
  --cb-badge-bg: #262d47;
  --cb-badge-text: #c7cdf5;
  --cb-user-shadow: none;
  --cb-error-bg: rgba(248, 113, 113, 0.1);
  --cb-error-border: rgba(248, 113, 113, 0.35);
  --cb-error-text: #fca5a5;
  --cb-scroll-thumb: rgba(255, 255, 255, 0.16);
  --cb-scroll-thumb-hover: rgba(255, 255, 255, 0.3);
  --cb-shadow: 0 16px 48px rgba(0, 0, 0, 0.6);
  --cb-launcher-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
`;

export const STYLES = `
:host { all: initial; }
.cb-root {
  --cb-primary: #2563eb;
  --cb-accent: var(--cb-primary);
  --cb-on-primary: #ffffff;
  --cb-dark-start: #1e3a8a;
  --cb-dark-end: #0b1023;
  --cb-on-dark: #ffffff;
  --cb-ink: var(--cb-primary);
  --cb-radius: 22px;
  /* Brand fill: launcher, send buttons, visitor bubbles and assistant avatars. */
  --cb-fill: linear-gradient(135deg, var(--cb-primary), var(--cb-accent));
  /* Light palette */
  --cb-bg: #ffffff;
  --cb-panel-border: rgba(15, 23, 42, 0.08);
  --cb-surface: #f1f3f7;
  --cb-text: #0f172a;
  --cb-muted: #5b6578;
  --cb-divider: #e4e7ec;
  --cb-input-bg: #ffffff;
  --cb-input-border: #c9d0db;
  --cb-greeting-bg: #ffffff;
  /* Home screen and chat header */
  --cb-hero: linear-gradient(160deg, var(--cb-primary) 0%, var(--cb-accent) 100%);
  --cb-header-bg: var(--cb-fill);
  --cb-on-hero: var(--cb-on-primary);
  --cb-glass: color-mix(in srgb, #ffffff 13%, transparent);
  --cb-glass-border: color-mix(in srgb, #ffffff 24%, transparent);
  --cb-frost: rgba(255, 255, 255, 0.18);
  --cb-btn: rgba(255, 255, 255, 0.16);
  --cb-btn-hover: rgba(255, 255, 255, 0.26);
  --cb-link: var(--cb-ink);
  --cb-focus: var(--cb-ink);
  --cb-badge-bg: color-mix(in srgb, var(--cb-primary) 12%, #ffffff);
  --cb-badge-text: var(--cb-ink);
  --cb-user-shadow: 0 4px 12px -4px color-mix(in srgb, var(--cb-primary) 45%, transparent);
  --cb-error-bg: #fef2f2;
  --cb-error-border: #fecaca;
  --cb-error-text: #b91c1c;
  --cb-scroll-thumb: rgba(15, 23, 42, 0.18);
  --cb-scroll-thumb-hover: rgba(15, 23, 42, 0.32);
  --cb-shadow: 0 24px 60px -12px rgba(15, 23, 42, 0.28), 0 8px 20px -8px rgba(15, 23, 42, 0.14);
  --cb-launcher-shadow: 0 8px 24px -6px color-mix(in srgb, var(--cb-primary) 55%, transparent);
  position: fixed;
  bottom: 20px;
  right: 20px;
  z-index: 2147483000;
  font-family: Inter, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  color: var(--cb-text);
  -webkit-font-smoothing: antialiased;
}
/* Corners: the server config picks a bottom one; the visitor can drag the launcher to any of four. */
.cb-root[data-position$="left"] { right: auto; left: 20px; }
.cb-root[data-position^="top"] { bottom: auto; top: 20px; }
/* Dropped launcher: springs into its corner (the start offset is set from JS). */
.cb-root[data-snapping] { transition: transform .5s cubic-bezier(.34, 1.4, .64, 1); }
/* Light brand colours (dark text on the gradient): stronger white glass so cards stand out. */
.cb-root[data-fill-tone="light"] {
  --cb-glass: rgba(255, 255, 255, 0.34);
  --cb-glass-border: rgba(255, 255, 255, 0.6);
  --cb-frost: rgba(255, 255, 255, 0.45);
  --cb-btn: rgba(255, 255, 255, 0.4);
  --cb-btn-hover: rgba(255, 255, 255, 0.6);
}
.cb-root[data-theme="dark"] {${DARK}}
@media (prefers-color-scheme: dark) { .cb-root[data-theme="auto"] {${DARK}} }

*, *::before, *::after { box-sizing: border-box; }
button { font: inherit; color: inherit; cursor: pointer; border: 0; background: none; padding: 0; text-align: inherit; }
input, textarea { font: inherit; }
button:focus-visible, textarea:focus-visible, input:focus-visible, a:focus-visible {
  outline: 2px solid var(--cb-focus); outline-offset: 2px;
}
/* On the gradient the focus ring takes the text colour, which always contrasts with it. */
.cb-home :focus-visible, .cb-header :focus-visible { outline-color: var(--cb-on-hero); }
svg { display: block; }
[hidden] { display: none !important; }
.cb-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); border: 0; white-space: nowrap; }

/* ---------- Launcher ---------- */
.cb-root { --cb-launcher-size: 56px; --cb-launcher-gap: calc(var(--cb-launcher-size) + 14px); }
/* No built-in button: the panel and greeting sit at the very bottom corner. */
.cb-root[data-launcher="hidden"] { --cb-launcher-gap: 0px; }
.cb-launcher {
  height: var(--cb-launcher-size); min-width: var(--cb-launcher-size); border-radius: 999px;
  background: var(--cb-fill); color: var(--cb-on-primary);
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  box-shadow: var(--cb-launcher-shadow);
  /* Coming back (chat closed) and hover: a gentle spring. */
  transition: transform .32s cubic-bezier(.34, 1.56, .64, 1), opacity .2s ease, visibility 0s;
}
.cb-launcher:hover { transform: scale(1.05); }
/*
 * Chat open: the header has a close button, so the launcher shrinks, turns and fades away, then
 * becomes hidden (not clickable or focusable) once the animation ends. The panel drops into its place.
 */
.cb-root[data-open] { --cb-launcher-gap: 0px; }
.cb-root[data-open] .cb-launcher {
  opacity: 0; transform: scale(.4) rotate(-90deg); visibility: hidden; pointer-events: none;
  transition: transform .24s cubic-bezier(.4, 0, 1, 1), opacity .18s ease-in, visibility 0s linear .24s;
}
/* A text pill would look odd spinning: it shrinks and sinks (or rises, in a top corner) instead. */
.cb-root[data-open] .cb-launcher.cb-launcher-pill { transform: scale(.6) translateY(12px); }
.cb-root[data-open][data-position^="top"] .cb-launcher.cb-launcher-pill { transform: scale(.6) translateY(-12px); }
/* Dragging: the launcher lifts off the page. touch-action lets a finger drag it instead of scrolling. */
.cb-root:not([data-launcher="hidden"]) .cb-launcher { touch-action: none; }
.cb-root[data-dragging] .cb-launcher {
  cursor: grabbing; transform: scale(1.08);
  box-shadow: 0 16px 36px -8px color-mix(in srgb, var(--cb-primary) 60%, transparent);
}
.cb-root[data-dragging] { -webkit-user-select: none; user-select: none; }
.cb-launcher svg { width: calc(var(--cb-launcher-size) * .42); height: calc(var(--cb-launcher-size) * .42); }
.cb-launcher-icon { display: grid; place-items: center; }
/* Custom icon image, scaled to fit inside the button. */
.cb-launcher-img {
  width: calc(var(--cb-launcher-size) * .56); height: calc(var(--cb-launcher-size) * .56);
  object-fit: contain; border-radius: 6px; pointer-events: none;
}
/* With text the button becomes a pill: icon + label. */
.cb-launcher-pill { padding: 0 20px 0 16px; }
.cb-launcher-text { font-size: 15px; font-weight: 600; white-space: nowrap; }

/* ---------- Avatars: the assistant's image, or a sparkle on the brand fill ---------- */
.cb-avatar {
  width: 28px; height: 28px; border-radius: 50%; flex-shrink: 0; object-fit: cover;
  display: grid; place-items: center;
  background: var(--cb-fill); color: var(--cb-on-primary);
}
.cb-avatar svg { width: 14px; height: 14px; }
.cb-avatar-md { width: 36px; height: 36px; }
.cb-avatar-md svg { width: 17px; height: 17px; }
.cb-avatar-lg { width: 40px; height: 40px; }
.cb-avatar-lg svg { width: 18px; height: 18px; }
.cb-avatar-xl { width: 44px; height: 44px; }
.cb-avatar-xl svg { width: 20px; height: 20px; }
/* On the gradient (header, home): a frosted tile in the text colour. */
.cb-frost { background: var(--cb-frost); color: var(--cb-on-hero); }
/* A picture avatar fills its own circle: a tile colour under it bleeds through the anti-aliased edge as a coloured rim. */
img.cb-avatar { background: none; }

/* ---------- Greeting popup (chat closed) ---------- */
.cb-greeting {
  position: absolute; bottom: var(--cb-launcher-gap); right: 0; width: max-content; max-width: min(300px, calc(100vw - 40px));
  display: flex; gap: 10px; align-items: flex-start;
  background: var(--cb-greeting-bg); color: var(--cb-text); border: 1px solid var(--cb-panel-border);
  border-radius: min(var(--cb-radius), 16px); padding: 12px 36px 12px 12px; box-shadow: var(--cb-shadow);
  text-align: left; animation: cb-pop .2s ease-out;
}
.cb-root[data-position$="left"] .cb-greeting { right: auto; left: 0; }
.cb-root[data-position^="top"] .cb-greeting { bottom: auto; top: var(--cb-launcher-gap); }
.cb-greeting-text { font-size: 14px; align-self: center; }
.cb-greeting-close {
  position: absolute; top: 8px; right: 8px; width: 24px; height: 24px; border-radius: 50%;
  color: var(--cb-muted); display: grid; place-items: center; font-size: 16px; line-height: 1;
}
.cb-greeting-close:hover { background: var(--cb-surface); }

/* ---------- Panel ---------- */
.cb-panel {
  position: absolute; bottom: var(--cb-launcher-gap); right: 0;
  /* --cb-panel-width is set when the visitor drags the resize handle. */
  width: var(--cb-panel-width, 380px); max-width: calc(100vw - 40px); height: min(640px, calc(100vh - 110px));
  display: flex; flex-direction: column; overflow: hidden;
  background: var(--cb-bg); border: 1px solid var(--cb-panel-border);
  border-radius: var(--cb-radius); box-shadow: var(--cb-shadow);
  /* Grows out of the corner where the launcher was. */
  transform-origin: bottom right;
  animation: cb-panel-in .28s cubic-bezier(.2, .8, .2, 1);
}
.cb-root[data-position="bottom-left"] .cb-panel { transform-origin: bottom left; }
/* Top corners: the panel opens downwards from the launcher. */
.cb-root[data-position^="top"] .cb-panel { bottom: auto; top: var(--cb-launcher-gap); animation-name: cb-panel-in-top; }
.cb-root[data-position="top-right"] .cb-panel { transform-origin: top right; }
.cb-root[data-position="top-left"] .cb-panel { transform-origin: top left; }
.cb-panel[data-view="home"] { background: var(--cb-hero); border-color: transparent; }
.cb-root[data-position$="left"] .cb-panel { right: auto; left: 0; }
.cb-view { flex: 1; min-height: 0; display: flex; flex-direction: column; }

/* ---------- Resize handle: the panel's inner edge (left, or right when the widget sits bottom-left) ---------- */
.cb-resize {
  position: absolute; top: 0; bottom: 0; left: 0; width: 8px; z-index: 3;
  cursor: ew-resize; touch-action: none;
}
.cb-root[data-position$="left"] .cb-resize { left: auto; right: 0; }
/* A grip line that shows on hover, focus and while dragging. */
.cb-resize::after {
  content: ""; position: absolute; top: 50%; left: 2px; width: 4px; height: 48px;
  transform: translateY(-50%); border-radius: 999px;
  background: var(--cb-muted); opacity: 0; transition: opacity .15s ease;
}
.cb-root[data-position$="left"] .cb-resize::after { left: auto; right: 2px; }
.cb-resize:hover::after, .cb-root[data-resizing] .cb-resize::after { opacity: .6; }
.cb-resize:focus-visible { outline: none; }
.cb-resize:focus-visible::after { opacity: 1; background: var(--cb-focus); }
/* While dragging: no text selection, no pop animation, and the resize cursor everywhere in the widget. */
.cb-root[data-resizing] { -webkit-user-select: none; user-select: none; }
.cb-root[data-resizing] * { cursor: ew-resize !important; }

/* ---------- Home screen ---------- */
.cb-home { position: relative; overflow-y: auto; overscroll-behavior: contain; color: var(--cb-on-hero); }
.cb-home::-webkit-scrollbar { width: 0; height: 0; }
.cb-home { scrollbar-width: none; }
.cb-deco { position: absolute; border-radius: 50%; pointer-events: none; background: color-mix(in srgb, #ffffff 8%, transparent); }
.cb-deco-1 { width: 300px; height: 300px; right: -110px; top: -120px; }
.cb-deco-2 { width: 180px; height: 180px; left: -70px; top: 210px; background: color-mix(in srgb, #ffffff 5%, transparent); }
.cb-home-top { position: relative; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 20px 20px 0; min-height: 60px; }
.cb-home-mark { border-radius: 12px; }
.cb-brand-logo { display: block; height: 28px; width: auto; max-width: 160px; object-fit: contain; object-position: left center; }
/* Figma: the greeting sits at the top, the body (recent card, start button, questions) 16px under it. */
.cb-home-hero { position: relative; padding: 30px 24px 16px; display: flex; flex-direction: column; gap: 10px; }
.cb-home-title { margin: 0; font-size: 30px; line-height: 1.2; font-weight: 700; letter-spacing: -0.01em; overflow-wrap: anywhere; }
.cb-home-sub { margin: 0; font-size: 15px; line-height: 1.5; color: color-mix(in srgb, var(--cb-on-hero) 86%, transparent); }
.cb-home-body { position: relative; display: flex; flex-direction: column; gap: 12px; padding: 0 16px 18px; }
/* Figma: 16px padding, label then 20px rows 12px apart. Rows get 6px of padding (offset by a
   negative margin) so each is a 32px target with a hover tint. */
.cb-questions { padding: 16px 16px 10px; gap: 6px; }
.cb-questions .cb-card-label { color: var(--cb-on-hero); line-height: 17px; }
.cb-question {
  display: flex; align-items: center; gap: 12px; width: calc(100% + 12px); min-height: 32px; margin: 0 -6px;
  padding: 6px; border: 0; border-radius: 8px; background: none; color: var(--cb-on-hero);
  font: inherit; font-size: 14px; font-weight: 600; line-height: 20px; text-align: left; cursor: pointer;
  transition: background-color .15s ease;
}
.cb-question:hover { background: color-mix(in srgb, var(--cb-on-hero) 10%, transparent); }
.cb-question-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.cb-question .cb-chevron { color: var(--cb-on-hero); }
.cb-card {
  border-radius: 16px; padding: 14px; background: var(--cb-glass); border: 1px solid var(--cb-glass-border);
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
  display: flex; flex-direction: column; gap: 10px; color: var(--cb-on-hero);
}
.cb-card-label { font-size: 12px; font-weight: 600; color: color-mix(in srgb, var(--cb-on-hero) 80%, transparent); }
/* Recent conversation */
button.cb-recent { width: 100%; text-align: left; transition: background-color .15s ease; }
button.cb-recent:hover { background: color-mix(in srgb, #ffffff 18%, transparent); }
.cb-recent-row { display: flex; align-items: center; gap: 12px; }
.cb-recent-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.cb-recent-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.cb-recent-name { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cb-recent-time { font-size: 12px; flex-shrink: 0; color: color-mix(in srgb, var(--cb-on-hero) 80%, transparent); }
.cb-recent-preview { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: color-mix(in srgb, var(--cb-on-hero) 82%, transparent); }
.cb-chevron { width: 16px; height: 16px; flex-shrink: 0; color: color-mix(in srgb, var(--cb-on-hero) 80%, transparent); }
/* The call to action (Figma "Button / New chat"): a white 48px button, the label and a send icon
   in a darker shade of the brand colour. */
.cb-start {
  display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; min-height: 48px;
  padding: 0 16px; border-radius: 14px; background: #ffffff;
  color: #0f172a; /* older browsers without color-mix() */
  color: color-mix(in srgb, var(--cb-primary) 75%, #000000); transition: transform .15s ease;
}
.cb-start:hover { transform: translateY(-1px); }
.cb-start:active { transform: none; }
/* Light brand colours: dark text, and an edge so the white button stands out. */
.cb-root[data-fill-tone="light"] .cb-start { color: #0f172a; box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.1); }
.cb-start-title { font-size: 15px; font-weight: 600; line-height: 21px; }
.cb-start-icon { display: grid; flex-shrink: 0; }
.cb-start-icon svg { width: 16px; height: 16px; }
.cb-start:focus-visible { outline-color: var(--cb-on-hero); outline-offset: 3px; }

/* ---------- Chat header ---------- */
.cb-header {
  display: flex; align-items: center; gap: 10px; padding: 12px 12px 12px 14px;
  background: var(--cb-header-bg); color: var(--cb-on-hero); flex-shrink: 0;
}
.cb-header-text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.cb-title { font-weight: 600; font-size: 15px; line-height: 1.35; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cb-status {
  display: flex; align-items: center; gap: 6px; font-size: 12px; line-height: 1.35;
  color: color-mix(in srgb, var(--cb-on-hero) 88%, transparent); min-width: 0;
}
.cb-status-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cb-icon-btn {
  width: 32px; height: 32px; border-radius: 10px; display: grid; place-items: center; flex-shrink: 0;
  background: var(--cb-btn); color: var(--cb-on-hero);
  transition: background-color .15s ease;
}
.cb-icon-btn:hover { background: var(--cb-btn-hover); }
.cb-icon-btn svg { width: 16px; height: 16px; }
.cb-back { background: transparent; width: 28px; margin-right: -4px; }
.cb-back svg { width: 18px; height: 18px; }

/* ---------- Messages ---------- */
.cb-messages { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 14px; overscroll-behavior: contain; background: var(--cb-bg); }
/*
 * Chat-style anchoring: a short conversation sits at the bottom, next to the input.
 * margin-top:auto (unlike justify-content:flex-end) keeps the list scrollable once it overflows.
 */
.cb-messages > :first-child { margin-top: auto; }
.cb-row { display: flex; align-items: flex-start; gap: 8px; max-width: 88%; }
.cb-row .cb-msg { max-width: 100%; }
.cb-col { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; min-width: 0; }
.cb-meta { font-size: 11px; font-weight: 500; line-height: 1.3; color: var(--cb-muted); padding-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.cb-meta .cb-time { margin: 0; padding: 0; font-size: inherit; }
.cb-group-user { align-self: flex-end; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; max-width: 82%; }
.cb-group-user .cb-msg { max-width: 100%; }
.cb-time { padding: 0 2px; font-size: 11px; line-height: 1.2; color: var(--cb-muted); font-variant-numeric: tabular-nums; }
/* Date divider: a label between two hairlines */
.cb-divider { display: flex; align-items: center; gap: 10px; margin: 2px 0; font-size: 11px; font-weight: 500; color: var(--cb-muted); }
.cb-divider::before, .cb-divider::after { content: ""; flex: 1; height: 1px; background: var(--cb-divider); }
.cb-msg { max-width: 85%; padding: 10px 14px; border-radius: 16px; overflow-wrap: anywhere; font-size: 14px; line-height: 1.5; }
.cb-msg-user {
  align-self: flex-end; background: var(--cb-fill); color: var(--cb-on-primary);
  border-top-right-radius: 4px; white-space: pre-wrap; box-shadow: var(--cb-user-shadow);
}
.cb-msg-assistant { background: var(--cb-surface); color: var(--cb-text); border-top-left-radius: 4px; }
.cb-msg-error {
  align-self: stretch; max-width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 12px;
  background: var(--cb-error-bg); border: 1px solid var(--cb-error-border); color: var(--cb-error-text); font-size: 13px;
}
.cb-retry {
  flex-shrink: 0; display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: 8px;
  font-size: 12px; font-weight: 600; color: var(--cb-error-text); border: 1px solid var(--cb-error-border);
}
.cb-retry:hover { background: var(--cb-error-border); }
.cb-retry svg { width: 13px; height: 13px; }
.cb-msg p { margin: 0 0 8px; } .cb-msg p:last-child { margin-bottom: 0; }
.cb-msg ul { margin: 4px 0 8px; padding-left: 20px; }
/* Numbered lists: number badges, keeping the original numbering (list-item counter honours start=) */
.cb-msg ol { list-style: none; margin: 6px 0 8px; padding: 0; }
.cb-msg ol > li { position: relative; padding-left: 30px; margin: 0 0 8px; min-height: 22px; }
.cb-msg ol > li:last-child { margin-bottom: 0; }
.cb-msg ol > li::before {
  content: counter(list-item); position: absolute; left: 0; top: 1px;
  width: 20px; height: 20px; border-radius: 6px; display: grid; place-items: center;
  font-size: 11px; font-weight: 600; background: var(--cb-badge-bg); color: var(--cb-badge-text);
}
.cb-li-note { display: block; color: var(--cb-muted); font-size: 13px; margin-top: 1px; }
.cb-msg h3, .cb-msg h4, .cb-msg h5, .cb-msg h6 { margin: 8px 0 4px; font-size: 14px; }
.cb-msg strong { font-weight: 600; }
.cb-msg-assistant a { color: var(--cb-link); text-decoration: underline; text-underline-offset: 2px; }
.cb-msg-user a { color: inherit; text-decoration: underline; }
.cb-msg code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; background: rgba(127,127,127,.15); padding: 1px 4px; border-radius: 4px; }
.cb-msg pre { margin: 8px 0; padding: 10px; border-radius: 8px; background: #0f172a; color: #e2e8f0; overflow-x: auto; }
.cb-msg pre code { background: none; padding: 0; color: inherit; }
.cb-msg blockquote { margin: 4px 0; padding-left: 10px; border-left: 3px solid var(--cb-divider); color: var(--cb-muted); }
.cb-msg hr { border: 0; border-top: 1px solid var(--cb-divider); }
.cb-cite { color: var(--cb-muted); font-size: 10px; }
.cb-sources { margin-top: 8px; padding-top: 6px; border-top: 1px solid var(--cb-divider); font-size: 12px; color: var(--cb-muted); }
.cb-sources ol { margin: 2px 0 0; }

.cb-typing { display: inline-flex; gap: 4px; padding: 5px 0; }
.cb-typing span { width: 6px; height: 6px; border-radius: 50%; background: var(--cb-muted); animation: cb-blink 1.2s infinite ease-in-out; }
.cb-typing span:nth-child(2) { animation-delay: .15s; } .cb-typing span:nth-child(3) { animation-delay: .3s; }

/*
 * Scrollbars in the style of shadcn/ui ScrollArea: thin, rounded, faint thumb with no track or
 * arrow buttons; it darkens when the thumb itself is hovered or dragged.
 */
.cb-messages::-webkit-scrollbar, .cb-input::-webkit-scrollbar { width: 10px; height: 10px; }
.cb-messages::-webkit-scrollbar-track, .cb-input::-webkit-scrollbar-track { background: transparent; }
.cb-messages::-webkit-scrollbar-button, .cb-input::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
.cb-messages::-webkit-scrollbar-corner, .cb-input::-webkit-scrollbar-corner { background: transparent; }
.cb-messages::-webkit-scrollbar-thumb, .cb-input::-webkit-scrollbar-thumb {
  background-color: var(--cb-scroll-thumb); border-radius: 999px;
  border: 3px solid transparent; background-clip: padding-box;
}
.cb-messages::-webkit-scrollbar-thumb:hover, .cb-input::-webkit-scrollbar-thumb:hover,
.cb-messages::-webkit-scrollbar-thumb:active, .cb-input::-webkit-scrollbar-thumb:active { background-color: var(--cb-scroll-thumb-hover); }
/* Firefox (no ::-webkit-scrollbar support): thin standard scrollbar in the same colours. */
@supports not selector(::-webkit-scrollbar) {
  .cb-messages, .cb-input { scrollbar-width: thin; scrollbar-color: var(--cb-scroll-thumb) transparent; }
}

/* ---------- Composer ---------- */
.cb-composer { padding: 6px 14px 14px; background: var(--cb-bg); flex-shrink: 0; }
.cb-inputbox {
  display: flex; align-items: flex-end; gap: 8px; padding: 5px 5px 5px 16px;
  background: var(--cb-input-bg); border: 1px solid var(--cb-input-border); border-radius: 24px;
  transition: border-color .15s ease, box-shadow .15s ease;
}
.cb-inputbox:focus-within { border-color: var(--cb-focus); box-shadow: 0 0 0 3px color-mix(in srgb, var(--cb-focus) 18%, transparent); }
.cb-input {
  flex: 1; resize: none; max-height: 120px; min-height: 38px; padding: 9px 0;
  border: 0; background: transparent; color: var(--cb-text);
  line-height: 1.4; outline: none; font-size: 14px;
}
.cb-input::placeholder { color: var(--cb-muted); }
/* The surrounding input box shows focus, so the textarea itself needs no outline. */
.cb-input:focus-visible { outline: none; }
.cb-send {
  width: 38px; height: 38px; border-radius: 50%; flex-shrink: 0; display: grid; place-items: center;
  background: var(--cb-fill); color: var(--cb-on-primary); transition: transform .15s ease;
}
.cb-send:hover { transform: scale(1.05); }
.cb-send:disabled { opacity: .5; cursor: not-allowed; }
.cb-send svg { width: 17px; height: 17px; }
.cb-branding { text-align: center; font-size: 11px; color: var(--cb-muted); padding: 0 0 10px; background: var(--cb-bg); flex-shrink: 0; }
.cb-panel[data-view="home"] .cb-branding { background: transparent; color: color-mix(in srgb, var(--cb-on-hero) 70%, transparent); }

@keyframes cb-pop { from { opacity: 0; transform: translateY(8px) scale(.98); } to { opacity: 1; transform: none; } }
@keyframes cb-panel-in { from { opacity: 0; transform: translateY(16px) scale(.92); } to { opacity: 1; transform: none; } }
@keyframes cb-panel-in-top { from { opacity: 0; transform: translateY(-16px) scale(.92); } to { opacity: 1; transform: none; } }
@keyframes cb-blink { 0%, 80%, 100% { opacity: .3; } 40% { opacity: 1; } }
.cb-view-enter { animation: cb-view .2s ease-out; }
@keyframes cb-view { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }

/* Streaming animations */
.cb-enter { animation: cb-enter .24s cubic-bezier(.2, .8, .2, 1) both; }
.cb-msg-user.cb-enter { transform-origin: top right; }
@keyframes cb-enter { from { opacity: 0; transform: translateY(8px) scale(.98); } to { opacity: 1; transform: none; } }
/* Blinking cursor shown while an answer is being written. */
.cb-caret {
  display: inline-block; width: 2px; height: 1.05em; margin-left: 2px; vertical-align: -0.18em;
  border-radius: 1px; background: var(--cb-text);
  animation: cb-caret 1s steps(1) infinite;
}
@keyframes cb-caret { 0%, 100% { opacity: 1; } 50% { opacity: 0; } }
/* 'complete' mode: the full answer fades in at once. */
.cb-reveal { animation: cb-reveal .3s ease-out both; }
@keyframes cb-reveal { from { opacity: 0; } to { opacity: 1; } }

@media (prefers-reduced-motion: reduce) {
  .cb-panel, .cb-greeting, .cb-enter, .cb-reveal, .cb-view-enter { animation: none; }
  .cb-caret { animation: none; }
  .cb-launcher, .cb-root[data-open] .cb-launcher, .cb-send, .cb-start { transition: none; }
  .cb-resize::after, .cb-root[data-snapping] { transition: none; }
}
/* Short windows: a more compact home screen so the cards fit. */
@media (max-height: 760px) {
  .cb-home-top { padding-top: 16px; min-height: 56px; }
  .cb-home-title { font-size: 26px; }
  .cb-card { padding: 12px; gap: 8px; }
}
/* App mode (a mobile app's WebView): always full screen, whatever the width, clear of the notch and home bar. */
.cb-root[data-mode="app"] .cb-greeting, .cb-root[data-mode="app"] .cb-launcher { display: none; }
.cb-root[data-mode="app"] .cb-panel { position: fixed; inset: 0; width: 100vw; max-width: none; height: 100dvh; border-radius: 0; border: 0; animation: none; }
.cb-root[data-mode="app"] .cb-resize { display: none; }
.cb-root[data-mode="app"] .cb-header { padding-top: calc(12px + env(safe-area-inset-top, 0px)); }
.cb-root[data-mode="app"] .cb-home-top { padding-top: calc(20px + env(safe-area-inset-top, 0px)); }
.cb-root[data-mode="app"] .cb-composer { padding-bottom: calc(14px + env(safe-area-inset-bottom, 0px)); }
.cb-root[data-mode="app"] .cb-home-body { padding-bottom: calc(18px + env(safe-area-inset-bottom, 0px)); }
/* Phones: the open chat fills the screen; its own close button replaces the launcher. */
@media (max-width: 480px) {
  .cb-root { bottom: 12px; right: 12px; }
  .cb-root[data-position$="left"] { left: 12px; }
  .cb-root[data-position^="top"] { top: 12px; }
  .cb-panel { position: fixed; inset: 0; width: 100vw; max-width: none; height: 100dvh; border-radius: 0; border: 0; }
  .cb-resize { display: none; }
  .cb-root[data-open] .cb-launcher { display: none; }
  .cb-home-title { font-size: 26px; }
}
`;
