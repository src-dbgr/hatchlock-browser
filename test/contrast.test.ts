// The colour pairs of both palettes of theme.css (and of the inline button) against WCAG 2.2 AA: text 4.5:1 (1.4.3),
// control borders, the focus ring and icons 3:1 (1.4.11). jsdom has no layout, so axe cannot check contrast; this
// reads the palettes from the style sheet instead.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(process.cwd(), 'static', 'theme.css'), 'utf8');

function palette(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  const body = css.slice(start, css.indexOf('}', start));
  return Object.fromEntries([...body.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})/g)].map((m) => [m[1]!, m[2]!]));
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const light = palette(':root');
const dark = palette(':root[data-theme="dark"]');

/** [foreground, background, minimum, what] */
const PAIRS: readonly [string, string, number, string][] = [
  ['fg', 'bg', 4.5, 'body text'],
  ['muted', 'bg', 4.5, 'muted text, link buttons'],
  ['fg', 'notice', 4.5, 'text in a notice'],
  ['muted', 'notice', 4.5, 'muted text in a notice'],
  ['accent-fg', 'accent', 4.5, 'primary button label'],
  ['warn', 'bg', 4.5, 'the http warning'],
  ['danger', 'bg', 4.5, 'the lookalike warning, the danger button'],
  ['control', 'bg', 3, 'button and input borders'],
  ['accent', 'bg', 3, 'focus ring, primary button'],
  ['accent', 'notice', 3, 'focus ring inside a notice'],
  ['danger', 'notice', 3, 'danger border beside a notice'],
];

describe('contrast (WCAG 2.2 AA)', () => {
  it('the dark palette is the same in "automatic" with a dark system and in "dark"', () => {
    expect(palette(':root:not([data-theme="light"])')).toEqual(dark);
    expect(Object.keys(dark).sort()).toEqual(Object.keys(light).sort());
  });

  for (const [name, colours] of [['light', light], ['dark', dark]] as const) {
    for (const [fg, bg, min, what] of PAIRS) {
      it(`${name}: ${what} (--${fg} on --${bg}) at least ${min}:1`, () => {
        expect(ratio(colours[fg]!, colours[bg]!)).toBeGreaterThanOrEqual(min);
      });
    }
  }

  it('the inline button: icon on its background, and a two-colour focus ring that shows on any page', () => {
    const style = readFileSync(join(process.cwd(), 'src', 'page', 'inline.ts'), 'utf8');
    expect(style).toContain('background: #0f6e63; color: #ffffff;');
    expect(ratio('#ffffff', '#0f6e63')).toBeGreaterThanOrEqual(4.5);
    expect(style).toContain('button:focus-visible { outline: 2px solid #0b1513; outline-offset: 0; '
      + 'box-shadow: 0 0 0 4px #ffffff; }');
    // one of the two rings has 3:1 against any background colour
    for (const page of ['#ffffff', '#000000', '#808080', '#0f6e63', '#ff0000', '#ffff00']) {
      expect(Math.max(ratio('#0b1513', page), ratio('#ffffff', page)), page).toBeGreaterThanOrEqual(3);
    }
  });
});
