import { describe, expect, it } from 'vitest';
import {
  autoGradientEnd,
  contrast,
  DARK_TEXT,
  MIN_CONTRAST,
  pickTextColor,
  resolveFill,
  resolveTheme,
  toRgb,
  type Rgb,
} from '../src/colors.js';

const rgb = (hex: string) => toRgb(hex) as Rgb;

describe('colour parsing', () => {
  it('reads hex (3, 4, 6 and 8 digits) and rgb()/rgba()', () => {
    expect(toRgb('#f00')).toEqual([255, 0, 0]);
    expect(toRgb('#f00c')).toEqual([255, 0, 0]);
    expect(toRgb('#6200ee')).toEqual([98, 0, 238]);
    expect(toRgb('#6200eeff')).toEqual([98, 0, 238]);
    expect(toRgb('rgb(10, 20, 30)')).toEqual([10, 20, 30]);
    expect(toRgb('rgba(10 20 30 / 50%)')).toEqual([10, 20, 30]);
  });

  it('contrast matches WCAG reference values', () => {
    expect(contrast([255, 255, 255], [0, 0, 0])).toBeCloseTo(21, 1);
    expect(contrast([255, 255, 255], [255, 255, 255])).toBeCloseTo(1, 5);
  });
});

describe('text colour on the fill', () => {
  it('dark brand colours get white text', () => {
    expect(pickTextColor([rgb('#6200ee')])).toBe('#ffffff');
    expect(pickTextColor([rgb('#2563eb')])).toBe('#ffffff');
  });

  it('light and mid-bright brand colours get dark text (green was white before)', () => {
    for (const c of ['#facc15', '#FFA500', '#22c55e', '#06b6d4', '#ffffff']) {
      expect(pickTextColor([rgb(c)]), c).toBe(DARK_TEXT);
    }
  });

  it('the chosen text is the most readable option on every colour of the gradient', () => {
    for (const fills of [
      [rgb('#2563eb'), rgb('#facc15')],
      [rgb('#6200ee'), rgb('#a855f7')],
      [rgb('#22c55e'), rgb('#15803d')],
    ]) {
      const text = rgb(pickTextColor(fills));
      const other = rgb(pickTextColor(fills) === '#ffffff' ? DARK_TEXT : '#ffffff');
      const worst = (t: Rgb) => Math.min(...fills.map((f) => contrast(t, f)));
      expect(worst(text)).toBeGreaterThanOrEqual(worst(other));
    }
  });
});

describe('resolveFill', () => {
  it('gradient by default, ending on a shade of the brand colour (no fixed violet)', () => {
    const fill = resolveFill({ primaryColor: '#facc15' });
    expect(fill.end).toBe('rgb(200, 163, 17)');
    expect(fill.text).toBe(DARK_TEXT);
    // Dark colours end lighter, light ones darker.
    expect(autoGradientEnd(rgb('#6200ee'))[0]).toBeGreaterThan(98);
    expect(autoGradientEnd(rgb('#facc15'))[0]).toBeLessThan(250);
  });

  it('automatic end colours keep the automatic text readable for common brand colours', () => {
    for (const c of ['#2563eb', '#6200ee', '#dc2626', '#16a34a', '#facc15', '#FFA500', '#0f172a']) {
      const fill = resolveFill({ primaryColor: c });
      const fills = [rgb(c), toRgb(fill.end) as Rgb];
      const worst = Math.min(...fills.map((f) => contrast(rgb(fill.text), f)));
      expect(worst, c).toBeGreaterThanOrEqual(3);
    }
  });

  it('uses the configured gradient end', () => {
    expect(resolveFill({ primaryColor: '#2563eb', gradientEnd: '#ec4899' }).end).toBe('#ec4899');
  });

  it('solid: the end equals the brand colour and gradientEnd is ignored', () => {
    const fill = resolveFill({ primaryColor: '#2563eb', fill: 'solid', gradientEnd: '#ec4899' });
    expect(fill.end).toBe('#2563eb');
    expect(fill.text).toBe('#ffffff');
  });

  it('a configured text colour wins, with a contrast note when it is hard to read', () => {
    expect(resolveFill({ primaryColor: '#6200ee', textColor: '#fefefe' })).toEqual({
      end: expect.any(String),
      text: '#fefefe',
    });
    const low = resolveFill({ primaryColor: '#22c55e', fill: 'solid', textColor: '#ffffff' });
    expect(low.text).toBe('#ffffff');
    expect(low.lowContrast).toBeLessThan(MIN_CONTRAST);
  });

  it('unsafe values fall back instead of reaching the style attribute', () => {
    const fill = resolveFill({
      primaryColor: 'red; } body { display:none',
      gradientEnd: 'url(javascript:alert(1))',
      textColor: 'expression(alert(1))',
    });
    expect(fill.end).not.toMatch(/url|;/);
    expect(fill.text).not.toMatch(/expression/);
  });
});

describe('resolveTheme', () => {
  const white: Rgb = [255, 255, 255];
  const brands = [
    '#6200ee',
    '#FFD600',
    'orange',
    '#16a34a',
    '#f9a8d4',
    '#111111',
    '#ffffff',
    'red',
  ];

  it('brand ink always reads on white, and the automatic dark gradient always carries white text', () => {
    for (const primaryColor of brands) {
      const t = resolveTheme({ primaryColor });
      expect(contrast(toRgb(t.ink)!, white)).toBeGreaterThanOrEqual(MIN_CONTRAST);
      expect(t.darkText).toBe('#ffffff');
      expect(contrast(toRgb(t.darkStart)!, white)).toBeGreaterThanOrEqual(7);
      expect(contrast(toRgb(t.darkEnd)!, white)).toBeGreaterThanOrEqual(7);
    }
  });

  it('uses a configured dark gradient, flattened when the fill is solid', () => {
    const custom = { start: '#3a1394', end: '#0e0830' };
    expect(resolveTheme({ primaryColor: '#6200ee', darkGradient: custom })).toMatchObject({
      darkStart: '#3a1394',
      darkEnd: '#0e0830',
      darkText: '#ffffff',
    });
    const solid = resolveTheme({ primaryColor: '#6200ee', fill: 'solid', darkGradient: custom });
    expect(solid.darkEnd).toBe(solid.darkStart);
  });

  it('picks dark text on a light custom dark gradient, and keeps a textColor that reads there', () => {
    expect(
      resolveTheme({ primaryColor: '#6200ee', darkGradient: { start: '#fde68a', end: '#fcd34d' } })
        .darkText,
    ).toBe(DARK_TEXT);
    expect(resolveTheme({ primaryColor: '#6200ee', textColor: '#fefefe' }).darkText).toBe(
      '#fefefe',
    );
  });
});
