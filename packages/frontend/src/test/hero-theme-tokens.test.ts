import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * The hero laptop's greens, and why they are three tokens rather than one.
 *
 * `HeroGraphic` drew every green with `--accent` and every ink ON a green with
 * `--app-rail`. Both work in dark mode and neither works on paper:
 *
 *   - `--app-rail` is #0d1117 in dark and #f2f2f3 in light, so "Install", the
 *     tick, the send arrow and the text of your own chat bubbles went from
 *     near-black on lime to near-WHITE on lime — about 1.4:1. That is the
 *     "you can't even read what the messages say" in the third scene.
 *   - #a5ff11 is a fill colour, not an ink. At 0.10 (the selected row), 0.16
 *     (the active channel) and 0.22 (the install card's hairline) it is
 *     invisible on a light ground, and as type it measures ~1.2:1.
 *
 * So the greens are split by role — `--hero-accent` for a solid fill,
 * `--hero-accent-soft` for anything translucent or set as type, and
 * `--hero-on-accent` for ink on top of a fill — and in DARK mode all three
 * resolve to exactly what the graphic used before, which is what makes this a
 * light-mode fix rather than a redesign.
 *
 * ⚠️ A SOURCE SCAN, BECAUSE THE PIXELS CANNOT BE MEASURED. Every shape in
 * question is an SVG fill composited at an `opacity` the browser will not
 * report resolved; `getComputedStyle` gives back the token, not the colour on
 * screen. The ratios themselves are asserted in e2e against the tokens; what
 * is pinned here is that the graphic goes through them at all.
 */

const HERO = new URL('../components/HeroGraphic.tsx', import.meta.url).pathname;
const CSS = new URL('../index.css', import.meta.url).pathname;

const HERO_TOKENS = [
  '--hero-accent',
  '--hero-accent-soft',
  '--hero-on-accent',
] as const;

describe("the hero graphic's accents", () => {
  it('never reaches for the raw --accent', () => {
    const offenders = readFileSync(HERO, 'utf8')
      .split('\n')
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => /var\(--accent\)/.test(line))
      .map(({ n }) => `HeroGraphic.tsx:${n}`);

    expect(
      offenders,
      'Use --hero-accent for a solid fill and --hero-accent-soft for a ' +
        'translucent one or for type. --accent is the solid fill in BOTH themes, ' +
        'which is too strong for the washes and the wrong ink for type.'
    ).toEqual([]);
  });

  it('defines every hero token in both themes', () => {
    const css = readFileSync(CSS, 'utf8');
    // The dark block is an override of the light base (brand book v1.5:
    // light is the default); a token declared only in the base silently
    // keeps its light value on graphite.
    const dark = css.slice(css.indexOf(":root[data-theme='dark']"));
    const light = css.slice(0, css.indexOf(":root[data-theme='dark']"));

    for (const token of HERO_TOKENS) {
      expect(light, `${token} missing from the light base`).toContain(
        `${token}:`
      );
      expect(dark, `${token} missing from the dark override`).toContain(
        `${token}:`
      );
    }
  });

  it('draws in the brand blue, with white ink on the fill', () => {
    // Brand book v1.5: #2B6BE4 is the fill in both themes and takes white
    // text (4.9:1); blue as type is #2462D4 on paper and Azure on graphite.
    const css = readFileSync(CSS, 'utf8');
    const dark = css.slice(css.indexOf(":root[data-theme='dark']"));
    const light = css.slice(0, css.indexOf(":root[data-theme='dark']"));

    expect(light).toMatch(/--hero-accent:\s*#2b6be4/i);
    expect(light).toMatch(/--hero-accent-soft:\s*#2462d4/i);
    expect(light).toMatch(/--hero-on-accent:\s*#ffffff/i);
    expect(dark).toMatch(/--hero-accent:\s*#2b6be4/i);
    expect(dark).toMatch(/--hero-accent-soft:\s*#4d9bff/i);
    expect(dark).toMatch(/--hero-on-accent:\s*#ffffff/i);
  });
});
