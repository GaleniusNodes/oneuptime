import { describe, expect, test } from "@jest/globals";
import fs from "fs";
import path from "path";
import { parseTopLevelRules, StyleRule } from "./ThemeStylesheet";

/*
 * Common/UI/Styles/GaleniusAccent.css: OneUptime's indigo drawn in the
 * Galenius violet, only on a page marked data-ou-accent="galenius"
 * (Common/UI/Utils/ProductAccent.ts). Pinned: every rule is scoped to that
 * mark, so an installation without the accent looks exactly as before; the
 * stylesheet holds no at-rule and no colour outside its own scale; and each
 * step of the scale keeps the contrast its indigo step gives text and
 * controls.
 */

const STYLESHEET_PATH: string = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "UI",
  "Styles",
  "GaleniusAccent.css",
);

const CSS: string = fs.readFileSync(STYLESHEET_PATH, "utf8");
const WITHOUT_COMMENTS: string = CSS.replace(/\/\*[\s\S]*?\*\//g, "");
const RULES: Array<StyleRule> = parseTopLevelRules(CSS);

const SCOPE: string = '[data-ou-accent="galenius"]';

// The selectors of a prelude, split at its top-level commas (not inside :is()).
const splitSelectors: (prelude: string) => Array<string> = (
  prelude: string,
): Array<string> => {
  const selectors: Array<string> = [];
  let depth: number = 0;
  let current: string = "";

  for (const character of prelude) {
    if (character === "(") {
      depth++;
    } else if (character === ")") {
      depth--;
    }

    if (character === "," && depth === 0) {
      selectors.push(current.trim());
      current = "";
      continue;
    }

    current += character;
  }

  if (current.trim()) {
    selectors.push(current.trim());
  }

  return selectors;
};

const preludes: () => Array<string> = (): Array<string> => {
  return RULES.map((rule: StyleRule): string => {
    return rule.selectors.join(", ");
  });
};

// "R G B" as [R, G, B].
const channels: (value: string) => [number, number, number] = (
  value: string,
): [number, number, number] => {
  const parts: Array<number> = value.trim().split(/\s+/).map(Number);

  return [parts[0]!, parts[1]!, parts[2]!];
};

const relativeLuminance: (rgb: [number, number, number]) => number = (
  rgb: [number, number, number],
): number => {
  const [r, g, b]: Array<number> = rgb.map((channel: number): number => {
    const value: number = channel / 255;

    return value <= 0.04045
      ? value / 12.92
      : Math.pow((value + 0.055) / 1.055, 2.4);
  });

  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};

const contrast: (
  a: [number, number, number],
  b: [number, number, number],
) => number = (
  a: [number, number, number],
  b: [number, number, number],
): number => {
  const [lighter, darker]: Array<number> = [
    relativeLuminance(a),
    relativeLuminance(b),
  ].sort((x: number, y: number): number => {
    return y - x;
  });

  return (lighter! + 0.05) / (darker! + 0.05);
};

const scaleStep: (step: number) => [number, number, number] = (
  step: number,
): [number, number, number] => {
  const rootRule: StyleRule | undefined = RULES.find(
    (rule: StyleRule): boolean => {
      return rule.selectors.join(", ") === `html${SCOPE}`;
    },
  );
  const value: string | undefined =
    rootRule?.declarations[`--ou-galenius-${step}`];

  expect(value).toBeDefined();

  return channels(value!);
};

const WHITE: [number, number, number] = [255, 255, 255];
// Theme.css's dark --ou-surface-primary and --ou-background-primary.
const DARK_SURFACE: [number, number, number] = [23, 32, 51];
const DARK_BACKGROUND: [number, number, number] = [15, 23, 42];

describe("GaleniusAccent.css", () => {
  test("has rules to hold to all this", () => {
    expect(RULES.length).toBeGreaterThan(40);
  });

  test("scopes every selector to a page marked with the Galenius accent", () => {
    /*
     * The mark on <html> itself, in the selector's first compound: as
     * html[...] or html.dark[...], or weightless in :where() so a light rule
     * weighs what the Tailwind utility it repaints weighs.
     */
    const scopedRoot: RegExp =
      /^(html(\.dark)?\[data-ou-accent="galenius"\]|html\.dark:where\(\[data-ou-accent="galenius"\]\)|:where\(html\[data-ou-accent="galenius"\]\))(?=[\s:.[]|$)/;

    for (const prelude of preludes()) {
      for (const selector of splitSelectors(prelude)) {
        expect({ selector, scoped: scopedRoot.test(selector) }).toEqual({
          selector,
          scoped: true,
        });
      }
    }
  });

  test("adds no at-rule: nothing that could apply outside the scope", () => {
    expect(WITHOUT_COMMENTS).not.toMatch(/@[a-z-]+/);
  });

  test("draws every colour from its own scale, never a literal", () => {
    const outsideTheScale: string = WITHOUT_COMMENTS.replace(
      /--ou-galenius-\d+:\s*\d+ \d+ \d+;/g,
      "",
    );

    expect(outsideTheScale).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(outsideTheScale).not.toMatch(/rgba?\(\s*\d/);
  });

  test("defines all eleven steps of the scale", () => {
    for (const step of [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950]) {
      expect(scaleStep(step)).toHaveLength(3);
    }
  });

  test("keeps its links and buttons readable on light surfaces", () => {
    // text-indigo-600 links, white text on bg-indigo-600 primary buttons.
    expect(contrast(scaleStep(600), WHITE)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(scaleStep(700), WHITE)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(scaleStep(500), WHITE)).toBeGreaterThanOrEqual(4.5);
    // text-indigo-700 on a bg-indigo-50 pressed nav item.
    expect(contrast(scaleStep(700), scaleStep(50))).toBeGreaterThanOrEqual(4.5);
  });

  test("keeps its text readable on dark surfaces", () => {
    // Theme.css draws indigo text at 300 and focus rings at 400 in the dark.
    expect(contrast(scaleStep(300), DARK_SURFACE)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(scaleStep(300), DARK_BACKGROUND)).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrast(scaleStep(400), DARK_SURFACE)).toBeGreaterThanOrEqual(3);
  });

  test("redefines the shared accent tokens for both themes", () => {
    const light: StyleRule | undefined = RULES.find(
      (rule: StyleRule): boolean => {
        return rule.selectors.join(", ") === `html${SCOPE}`;
      },
    );
    const dark: StyleRule | undefined = RULES.find(
      (rule: StyleRule): boolean => {
        return rule.selectors.join(", ") === `html.dark${SCOPE}`;
      },
    );

    for (const token of [
      "--ou-link",
      "--ou-accent-soft",
      "--ou-accent-muted",
      "--ou-accent-text",
      "--ou-chart-focus-ring",
    ]) {
      expect(light?.declarations[token]).toMatch(/var\(--ou-galenius-\d+\)/);
      expect(dark?.declarations[token]).toMatch(/var\(--ou-galenius-\d+\)/);
    }
  });
});
