/**
 * CSS declaration blocks: shorthands, the `all` shorthand, logical property groups and computed
 * declarations — differential against jsdom, which follows the CSSOM algorithms here.
 *
 * Specs:
 *   - CSSOM, serialize a CSS declaration block: https://drafts.csswg.org/cssom/#serialize-a-css-declaration-block
 *   - CSSOM, set a CSS declaration: https://drafts.csswg.org/cssom/#set-a-css-declaration
 *   - CSSOM, setProperty(): https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-setproperty
 *   - CSS Overflow 3, overflow shorthand: https://drafts.csswg.org/css-overflow-3/#propdef-overflow
 *   - CSS Fonts 4, font-variant shorthand: https://drafts.csswg.org/css-fonts-4/#font-variant-prop
 *   - CSS Cascade 5, the `all` shorthand: https://drafts.csswg.org/css-cascade-5/#all-shorthand
 *   - CSS Logical 1, logical property groups: https://drafts.csswg.org/css-logical-1/#logical-property-group
 *   - CSS Variables 1, shorthands with var(): https://drafts.csswg.org/css-variables-1/#variables-in-shorthands
 */
import { describe } from "vitest";
import { differential, type AnyWindow } from "../../src/harness.ts";

function style(w: AnyWindow, cssText: string): AnyWindow {
  const s = w.document.createElement("div").style;
  s.cssText = cssText;
  return s;
}

// oxfmt-ignore
const OVERFLOW: string[] = [
  "overflow: scroll hidden",
  "overflow: auto",
  "overflow-x: clip; overflow-y: clip",
  "overflow-x: hidden; overflow-y: auto",
  "overflow-x: hidden",
  "overflow: initial",
  "overflow: bogus",
  "overflow: hidden hidden hidden",
];

// oxfmt-ignore
const FONT_VARIANT: string[] = [
  "font-variant: normal",
  "font-variant: none",
  "font-variant: small-caps",
  "font-variant: common-ligatures small-caps lining-nums",
  "font-variant: none small-caps",
  "font-variant: jis78 ruby sub emoji",
  "font-variant: historical-forms stylistic(a) swash(b)",
];

// jsdom 31 also resets font-width, font-feature-settings and the other font longhands with `font`,
// which @ctrl/dom does not (docs/deviations.md), so these compare the values and not cssText.
// oxfmt-ignore
const FONT: string[] = [
  "font: 12px serif; font-variant-caps: all-small-caps",
  "font: 12px serif; font-variant-numeric: oldstyle-nums",
  "font: small-caps 12px serif",
  "font: menu",
];

describe("shorthand serialization — https://drafts.csswg.org/cssom/#serialize-a-css-declaration-block", () => {
  describe.each(OVERFLOW)("%s", (cssText) => {
    differential("cssText, the shorthand and its longhands", (w) => {
      const s = style(w, cssText);
      return [s.cssText, s.overflow, s.overflowX, s.overflowY, s.length];
    });
  });

  describe.each(FONT_VARIANT)("%s", (cssText) => {
    differential("cssText, font-variant and font", (w) => {
      const s = style(w, cssText);
      return [s.cssText, s.fontVariant, s.font, s.fontVariantCaps, s.fontVariantLigatures];
    });
  });

  describe.each(FONT)("%s", (cssText) => {
    differential("font-variant, font and the font-variant longhands", (w) => {
      const s = style(w, cssText);
      return [s.fontVariant, s.font, s.fontVariantCaps, s.fontVariantNumeric, s.fontSize];
    });
  });

  differential("setting font-variant sets its longhands", (w) => {
    const s = style(w, "font-variant-caps: small-caps; font-variant-numeric: ordinal");
    s.fontVariant = "normal";
    return [s.cssText, s.fontVariantCaps, s.fontVariantNumeric];
  });

  differential("a var() shorthand split by a longhand set later serializes as the empty string", (w) => {
    const s = style(w, "--c: red; border: 0.1rem solid var(--c)");
    s.borderTopColor = "red";
    return [s.border, s.borderTopColor, s.getPropertyValue("border")];
  });
});

// oxfmt-ignore
const ALL: string[] = [
  "all: initial",
  "all: INHERIT",
  "all: revert-layer",
  "width: 10px; all: unset",
  "all: initial !important; color: red",
  "all: var(--x)",
  "all: bogus",
  "all: initial; direction: rtl",
];

// Blocks where `all` cannot be used, so cssText lists every longhand: the two implementations
// support different longhands, so these compare the values only.
// oxfmt-ignore
const ALL_SPLIT: string[] = [
  "all: initial; width: 10px",
  "color: red !important; all: initial",
];

describe("the all shorthand — https://drafts.csswg.org/css-cascade-5/#all-shorthand", () => {
  describe.each(ALL)("%s", (cssText) => {
    differential("cssText and the values of all, longhands and direction", (w) => {
      const s = style(w, cssText);
      return [s.cssText, s.all, s.getPropertyPriority("all"), s.width, s.color, s.direction, s.unicodeBidi];
    });
  });

  describe.each(ALL_SPLIT)("%s", (cssText) => {
    differential("the values of all, longhands and direction", (w) => {
      const s = style(w, cssText);
      return [s.all, s.getPropertyPriority("all"), s.width, s.color, s.getPropertyPriority("color"), s.direction];
    });
  });

  differential(
    "setProperty('all') and removeProperty('all') cover every longhand",
    (w) => {
      const s = style(w, "width: 1px; direction: rtl");
      s.setProperty("all", "revert");
      const set = [s.cssText, s.getPropertyValue("all"), s.width];
      const removed = s.removeProperty("all");
      return [set, removed, s.cssText];
    },
    {
      jsdomFix: {
        fix: (observed: [string[], string, string]) => {
          observed[0][0] = "all: revert; direction: rtl;";
          return observed;
        },
        spec: "https://drafts.csswg.org/cssom/#set-a-css-declaration",
        reason:
          "an existing declaration (width) is updated in place, so `all` serializes at its position before direction; jsdom moves it to the end",
      },
    },
  );
});

// [initial cssText, property set, value]: the declaration moves to the end when a declaration of
// the other mapping logic in its group comes after it.
// oxfmt-ignore
const LOGICAL: [string, string, string][] = [
  ["padding-top: 1px; padding-block-start: 2px", "padding-top", "3px"],
  ["padding-block-start: 2px; padding-top: 1px", "padding-top", "3px"],
  ["margin-left: 1px; margin-inline-start: 2px; margin-right: 3px", "margin-left", "4px"],
  ["width: 1px; inline-size: 2px", "width", "3px"],
  ["inset-block-end: 1px; bottom: 2px", "inset-block-end", "3px"],
  ["border-top-color: red; border-block-start-color: blue", "border-top-color", "green"],
  ["max-height: 1px; max-block-size: 2px", "max-height", "1px"],
];

describe("logical property groups — https://drafts.csswg.org/cssom/#set-a-css-declaration", () => {
  describe.each(LOGICAL)("%s, then %s", (cssText, property, value) => {
    differential("setProperty moves the declaration after the other mapping logic", (w) => {
      const s = style(w, cssText);
      s.setProperty(property, value);
      return s.cssText;
    });
  });
});

describe("computed declarations — https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-setproperty", () => {
  differential("assigning a property attribute throws NoModificationAllowedError", (w) => {
    const cs = w.getComputedStyle(w.document.body);
    const out: unknown[] = [];
    for (const name of ["width", "margin", "cssFloat", "all"]) {
      try {
        cs[name] = "10px";
        out.push("no throw");
      } catch (e) {
        out.push((e as Error).name);
      }
    }
    return out;
  });
});
