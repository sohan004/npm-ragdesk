/**
 * Colour helpers for the widget's fill (header, launcher, send button, visitor bubbles):
 * the gradient end colour and a readable text colour on it (WCAG 2 contrast).
 */
export type Rgb = [number, number, number];

const DEFAULT_PRIMARY = '#2563eb';
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
/** Dark text used on light fills (slate-900). */
export const DARK_TEXT = '#111827';
/** WCAG AA minimum for normal text. */
export const MIN_CONTRAST = 4.5;

/** Returns the colour if the browser accepts it and it has no characters that could break out of CSS. */
export function safeColor(value: string | null | undefined, fallback = DEFAULT_PRIMARY): string {
  if (!value) return fallback;
  try {
    if (typeof CSS !== 'undefined' && CSS.supports && !CSS.supports('color', value))
      return fallback;
  } catch {
    /* ignore */
  }
  return /^[#(),.%\w\s/-]+$/.test(value) ? value : fallback;
}

function parseHex(value: string): Rgb | null {
  const m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value.trim());
  if (!m) return null;
  let hex = m[1]!;
  if (hex.length <= 4) hex = [...hex].map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

function parseRgbFunction(value: string): Rgb | null {
  const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(value.trim());
  return m ? ([m[1], m[2], m[3]].map((v) => Math.min(255, Number(v))) as Rgb) : null;
}

/** Any CSS colour to RGB (alpha ignored). Hex and rgb() are parsed directly; others via the browser. */
export function toRgb(value: string): Rgb | null {
  const direct = parseHex(value) ?? parseRgbFunction(value);
  if (direct) return direct;
  if (typeof document === 'undefined' || !document.body) return null;
  const probe = document.createElement('span');
  probe.style.color = value;
  if (!probe.style.color) return null;
  document.body.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  return parseHex(computed) ?? parseRgbFunction(computed);
}

export function toCss([r, g, b]: Rgb): string {
  return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio, 1 to 21. */
export function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

function mix(a: Rgb, b: Rgb, amountOfB: number): Rgb {
  return a.map((v, i) => v + (b[i]! - v) * amountOfB) as Rgb;
}

/** A shade of the brand colour for the gradient end: lighter for dark colours, darker for light ones. */
export function autoGradientEnd(primary: Rgb): Rgb {
  return luminance(primary) < 0.18 ? mix(primary, WHITE, 0.3) : mix(primary, BLACK, 0.2);
}

/** White or dark text, whichever has the better worst-case contrast across every fill colour. */
export function pickTextColor(fills: Rgb[]): string {
  const dark = parseHex(DARK_TEXT)!;
  const worst = (text: Rgb) => Math.min(...fills.map((f) => contrast(text, f)));
  return worst(WHITE) >= worst(dark) ? '#ffffff' : DARK_TEXT;
}

export interface FillTheme {
  primaryColor: string;
  fill?: 'gradient' | 'solid';
  gradientEnd?: string | null;
  textColor?: string | null;
  darkGradient?: { start: string; end: string } | null;
}

export interface ResolvedFill {
  /** Gradient end; the same as the primary colour for a solid fill. */
  end: string;
  text: string;
  /** Set when a configured textColor is hard to read on the fill. */
  lowContrast?: number;
}

export interface ResolvedTheme extends ResolvedFill {
  /** Dark mode gradient (home screen and chat header). */
  darkStart: string;
  darkEnd: string;
  /** Text on the dark gradient. */
  darkText: string;
  /** Brand colour that stays readable on white (button text, links). */
  ink: string;
}

const NIGHT: Rgb = [5, 7, 13];

/** Darkens a colour step by step until it reaches the given contrast against white. */
function darkenFor(rgb: Rgb, minContrast: number, start = 0): Rgb {
  for (let amount = start; amount <= 1; amount += 0.05) {
    const c = mix(rgb, BLACK, amount);
    if (contrast(c, WHITE) >= minContrast) return c;
  }
  return BLACK;
}

/** Deep shades of the brand colour for dark mode: always dark enough for white text. */
export function autoDarkGradient(primary: Rgb): [Rgb, Rgb] {
  return [darkenFor(primary, 7, 0.4), mix(primary, NIGHT, 0.85)];
}

/** The darker of two brand colours, darkened further if needed to read well on white. */
export function brandInk(a: Rgb, b: Rgb): Rgb {
  const darker = luminance(a) <= luminance(b) ? a : b;
  return darkenFor(darker, MIN_CONTRAST);
}

/** Works out the gradient end and the text colour for the widget's fill. */
export function resolveFill(theme: FillTheme): ResolvedFill {
  const primary = safeColor(theme.primaryColor);
  const primaryRgb = toRgb(primary) ?? (parseHex(DEFAULT_PRIMARY) as Rgb);
  const solid = theme.fill === 'solid';

  let end = primary;
  let endRgb = primaryRgb;
  if (!solid) {
    const custom = theme.gradientEnd ? safeColor(theme.gradientEnd, '') : '';
    const customRgb = custom ? toRgb(custom) : null;
    endRgb = customRgb ?? autoGradientEnd(primaryRgb);
    end = customRgb ? custom : toCss(endRgb);
  }

  const fills = solid ? [primaryRgb] : [primaryRgb, endRgb];
  const custom = theme.textColor ? safeColor(theme.textColor, '') : '';
  const customRgb = custom ? toRgb(custom) : null;
  if (!customRgb) return { end, text: pickTextColor(fills) };
  const worst = Math.min(...fills.map((f) => contrast(customRgb, f)));
  return worst < MIN_CONTRAST
    ? { end, text: custom, lowContrast: Math.round(worst * 10) / 10 }
    : { end, text: custom };
}

/** Everything the widget derives from the theme: fill, dark gradient and readable text colours. */
export function resolveTheme(theme: FillTheme): ResolvedTheme {
  const fill = resolveFill(theme);
  const primaryRgb = toRgb(safeColor(theme.primaryColor)) ?? (parseHex(DEFAULT_PRIMARY) as Rgb);
  const endRgb = toRgb(fill.end) ?? primaryRgb;
  const solid = theme.fill === 'solid';

  let dark: [Rgb, Rgb] | null = null;
  let darkStart = '';
  let darkEnd = '';
  const custom = theme.darkGradient;
  if (custom) {
    darkStart = safeColor(custom.start, '');
    darkEnd = safeColor(solid ? custom.start : custom.end, '');
    const a = darkStart ? toRgb(darkStart) : null;
    const b = darkEnd ? toRgb(darkEnd) : null;
    if (a && b) dark = [a, b];
  }
  if (!dark) {
    const [a, b] = autoDarkGradient(primaryRgb);
    dark = solid ? [a, a] : [a, b];
    darkStart = toCss(dark[0]);
    darkEnd = toCss(dark[1]);
  }
  // A configured textColor also applies to the dark gradient when it reads well there.
  const configured = theme.textColor ? toRgb(safeColor(theme.textColor, '')) : null;
  const darkText =
    configured && Math.min(...dark.map((f) => contrast(configured, f))) >= MIN_CONTRAST
      ? safeColor(theme.textColor)
      : pickTextColor(dark);

  const ink = toCss(brandInk(primaryRgb, endRgb));
  return { ...fill, darkStart, darkEnd, darkText, ink };
}
