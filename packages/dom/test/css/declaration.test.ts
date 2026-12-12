/**
 * CSSStyleDeclaration: inline style, value parsing/serialization, shorthands.
 *
 * Specs:
 *   CSSOM §6.6 CSSStyleDeclaration — https://drafts.csswg.org/cssom/#the-cssstyledeclaration-interface
 *   CSSOM §6.6.1 camel-cased attributes — https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-camel-cased-attribute
 *   CSSOM §6.7.2 serializing CSS values — https://drafts.csswg.org/cssom/#serializing-css-values
 *   CSSOM §6.7.2 serialize a CSS declaration block — https://drafts.csswg.org/cssom/#serialize-a-css-declaration-block
 *   CSSOM §6.7.2 serialize a CSS declaration — https://drafts.csswg.org/cssom/#serialize-a-css-declaration
 *   CSSOM §6.6 setProperty — https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-setproperty
 *   CSSOM §6.6 getPropertyValue, getPropertyPriority, removeProperty (ASCII lowercase names) —
 *     https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-getpropertyvalue,
 *     https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-getpropertypriority,
 *     https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-removeproperty
 *   CSSOM §6.6 update style attribute for — https://drafts.csswg.org/cssom/#update-style-attribute-for
 *   CSSOM CSSStyleRule — https://drafts.csswg.org/cssom/#the-cssstylerule-interface
 *   CSSOM ElementCSSInlineStyle — https://drafts.csswg.org/cssom/#the-elementcssinlinestyle-mixin
 *   DOM §4.3.2 queue an attribute mutation record — https://dom.spec.whatwg.org/#queue-an-attribute-mutation-record
 *
 * Value normalization is differentially tested against jsdom 31 (whose serialization follows the
 * spec and WPT closely): fixtures/declaration-cases.json is run through both, and the cases where
 * we follow the spec instead (or the spec allows either) are listed with the reason. Incremental
 * block serialization (DeclBlock.serialize) is differentially tested against the full algorithm
 * (DeclBlock.serializeAll).
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { JSDOM } from "jsdom";
import { createWindow, MutationObserver, type Document, type Element, type Node, type Window } from "@ctrl/dom";
import { $block } from "@ctrl/dom/internal";
import { DeclBlock } from "../../src/css/declarations.ts";
import { fastLonghand, normalizeLonghandValue } from "../../src/css/values.ts";
import { allPropertyNames } from "../../src/css/properties.ts";

let window: Window;
let document: Document;
beforeEach(() => {
  window = createWindow();
  document = window.document;
});

/** The keys a `for...in` loop visits on `obj`. */
function forInKeys(obj: object): string[] {
  const keys: string[] = [];
  for (const k in obj) keys.push(k);
  return keys;
}

function div(): HTMLElementLike {
  return document.body!.appendChild(document.createElement("div")) as unknown as HTMLElementLike;
}

interface HTMLElementLike {
  style: Record<string, unknown> & {
    cssText: string;
    length: number;
    item(i: number): string;
    getPropertyValue(p: string): string;
    getPropertyPriority(p: string): string;
    setProperty(p: string, v: string | null, prio?: string): void;
    removeProperty(p: string): string;
    [Symbol.iterator](): Iterator<string>;
  };
  getAttribute(n: string): string | null;
  getAttributeNS(ns: string | null, n: string): string | null;
  hasAttribute(n: string): boolean;
  setAttribute(n: string, v: string): void;
  setAttributeNS(ns: string | null, n: string, v: string): void;
  removeAttribute(n: string): void;
}

type StyleLike = HTMLElementLike["style"];

/**
 * Where we follow the spec (or WPT) and jsdom 31 does not, or the spec leaves the choice open and
 * we keep jsdom 30's output: our serialization, and why. docs/deviations.md "CSS values".
 */
const JSDOM_DIFFERENCES: Record<string, { ours: string; why: string }> = {
  "color|color-mix(in srgb, rgb(255 0 0 / .5), hsl(0 100% 50%))": {
    ours: "color-mix(in srgb, rgba(255, 0, 0, 0.5), rgb(255, 0, 0))",
    why: "colors inside color-mix() serialize as colors (WPT css/css-color/parsing/color-valid-color-mix-function.html: hsl(120, 100%, 50%) → rgb(0, 255, 0)); jsdom 31 keeps them as written",
  },
  "color|color-mix(in srgb, lab(50% 40 59.5), #00f)": {
    ours: "color-mix(in srgb, lab(50 40 59.5), rgb(0, 0, 255))",
    why: "lab() lightness serializes as a number (WPT css/css-color/parsing/color-valid-lab.html); jsdom 31 keeps the nested color as written",
  },
  "color|light-dark(#fff, rgb(0 0 0 / 50%))": {
    ours: "light-dark(rgb(255, 255, 255), rgba(0, 0, 0, 0.5))",
    why: "both colors serialize as colors; jsdom 31 converts the first and keeps the second as written",
  },
  "background-image|linear-gradient(#f00 10% 20%, #00f)": {
    ours: "linear-gradient(rgb(255, 0, 0) 10% 20%, rgb(0, 0, 255))",
    why: "a two-position color stop may serialize either way (https://drafts.csswg.org/css-images-4/#color-stop-syntax); jsdom 31 splits it into two stops",
  },
  "color|lab(50 40 59.5 / 0.123456)": {
    ours: "lab(50 40 59.5 / 0.123)",
    why: "alpha precision is implementation-defined above round-tripping integer percentages (https://drafts.csswg.org/css-color-4/#serializing-alpha-values); jsdom 31 keeps 6 digits",
  },
  "color|color(srgb 0.123456789 0 0)": {
    ours: "color(srgb 0.12346 0 0)",
    why: "channel precision is implementation-defined above 10 bits for srgb (https://drafts.csswg.org/css-color-4/#serializing-color-function-values); jsdom 31 keeps 6 digits",
  },
  "background-image|radial-gradient(circle at 50% 50%, #f00, #00f)": {
    ours: "radial-gradient(circle at 50% 50%, rgb(255, 0, 0), rgb(0, 0, 255))",
    why: "the default position may be kept (WPT css/css-images/parsing/gradient-position-valid.html accepts both); jsdom 31 drops it",
  },
  "background-image|conic-gradient(from 0deg, #f00, #00f)": {
    ours: "conic-gradient(from 0deg, rgb(255, 0, 0), rgb(0, 0, 255))",
    why: "the default angle may be kept; jsdom 31 drops it",
  },
};

describe("§6.7.2 serializing CSS values (differential vs jsdom) — https://drafts.csswg.org/cssom/#serialize-a-css-value", () => {
  const cases = JSON.parse(readFileSync(new URL("./fixtures/declaration-cases.json", import.meta.url), "utf8")) as [
    string,
    string,
  ][];
  const jsdomStyle = new JSDOM("<div></div>").window.document.querySelector("div")!.style;
  for (const [prop, value] of cases) {
    const name = `setProperty(${JSON.stringify(prop)}, ${JSON.stringify(value)})`;
    const difference = JSDOM_DIFFERENCES[`${prop}|${value}`];
    if (difference) {
      test(`${name} serializes per spec where jsdom differs`, () => {
        const ours = div().style;
        ours.setProperty(prop, value);
        jsdomStyle.cssText = "";
        jsdomStyle.setProperty(prop, value);
        expect(ours.getPropertyValue(prop)).toBe(difference.ours);
        // Still a difference: when jsdom changes, revisit the entry.
        expect(jsdomStyle.getPropertyValue(prop), difference.why).not.toBe(difference.ours);
      });
    } else {
      test(`${name} matches jsdom getPropertyValue and cssText`, () => {
        const ours = div().style;
        ours.setProperty(prop, value);
        jsdomStyle.cssText = "";
        jsdomStyle.setProperty(prop, value);
        expect(ours.getPropertyValue(prop)).toBe(jsdomStyle.getPropertyValue(prop));
        expect(ours.cssText).toBe(jsdomStyle.cssText);
      });
    }
  }
});

describe("§6.6.1 named attributes — https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-camel-cased-attribute", () => {
  test("camelCase, dashed and webkit-cased attributes read and write the same declaration", () => {
    const s = div().style;
    s.backgroundColor = "red";
    expect(s["background-color"]).toBe("red");
    s.webkitUserSelect = "none";
    expect(s.WebkitUserSelect).toBe("none");
    expect(s.getPropertyValue("-webkit-user-select")).toBe("none");
  });

  test("cssFloat maps to float", () => {
    const s = div().style;
    s.cssFloat = "left";
    expect(s.float).toBe("left");
    expect(s.cssText).toBe("float: left;");
  });

  test("attributes live on the prototype (no Proxy, no own properties)", () => {
    const s = div().style;
    expect(Object.hasOwn(s, "color")).toBe(false);
    expect("color" in s).toBe(true);
  });

  test("assigning null clears; numbers are stringified and validated like React's unitless numbers", () => {
    const s = div().style;
    s.width = "10px";
    s.width = 20;
    expect(s.width).toBe("10px");
    s.opacity = 0.5;
    expect(s.opacity).toBe("0.5");
    s.width = null;
    expect(s.width).toBe("");
  });

  test("unknown properties are ignored (expando assignment does not create declarations)", () => {
    const s = div().style;
    s.COLOR = "red";
    expect(s.cssText).toBe("");
  });
});

describe("§6.6 CSSStyleDeclaration methods — https://drafts.csswg.org/cssom/#the-cssstyledeclaration-interface", () => {
  test("setProperty with priority / getPropertyPriority / removeProperty returns the old value", () => {
    const s = div().style;
    s.setProperty("color", "red", "important");
    expect(s.getPropertyPriority("color")).toBe("important");
    expect(s.cssText).toBe("color: red !important;");
    s.setProperty("color", "blue", "bogus");
    expect(s.color).toBe("red");
    expect(s.removeProperty("color")).toBe("red");
    expect(s.length).toBe(0);
  });

  test("custom properties keep case and value text", () => {
    const s = div().style;
    s.setProperty("--Main-Color", "  #FFF  ");
    expect(s.getPropertyValue("--Main-Color")).toBe("#FFF");
    expect(s.getPropertyValue("--main-color")).toBe("");
    expect(s.cssText).toBe("--Main-Color: #FFF;");
  });

  test("length/item/indexed access/iteration enumerate longhands", () => {
    const s = div().style;
    s.margin = "1px 2px";
    expect(s.length).toBe(4);
    expect([s[0], s.item(1), s[2], s[3]]).toEqual(["margin-top", "margin-right", "margin-bottom", "margin-left"]);
    expect([...s]).toEqual(["margin-top", "margin-right", "margin-bottom", "margin-left"]);
    expect(s[4]).toBeUndefined();
    s.removeProperty("margin");
    expect(s[0]).toBeUndefined();
  });

  test("shorthands re-serialize from longhands (margin + margin-top)", () => {
    const s = div().style;
    s.cssText = "margin: 1px; margin-top: 2px";
    expect(s.margin).toBe("2px 1px 1px");
    expect(s.cssText).toBe("margin: 2px 1px 1px;");
  });

  test("important beats a later normal declaration in the same block", () => {
    const s = div().style;
    s.cssText = "color: red !important; color: blue";
    expect(s.cssText).toBe("color: red !important;");
  });

  test("priority follows its declaration through reordering, removal and priority-only edits", () => {
    const s = div().style;
    s.cssText = "top: 0px; left: 1px; color: red !important; top: 2px";
    expect(s.cssText).toBe("left: 1px; color: red !important; top: 2px;");
    s.removeProperty("left");
    expect(s.getPropertyPriority("color")).toBe("important");
    expect(s.getPropertyPriority("top")).toBe("");
    s.setProperty("top", "2px", "important");
    s.setProperty("color", "red");
    expect(s.cssText).toBe("color: red; top: 2px !important;");
  });

  test("shorthand with var() is stored as the shorthand (pending substitution)", () => {
    const s = div().style;
    s.padding = "var(--x) 1px";
    expect(s.padding).toBe("var(--x) 1px");
    expect(s.paddingTop).toBe("");
  });

  test("CSS-wide keywords expand to every longhand and serialize back", () => {
    const s = div().style;
    s.border = "inherit";
    expect(s.borderTopColor).toBe("inherit");
    expect(s.border).toBe("inherit");
  });

  // "bloc\u212A-size" has U+212A KELVIN SIGN, which String.prototype.toLowerCase folds to "k" and
  // ASCII lowercase keeps: it names no property.
  const KELVIN = "bloc\u212A-size";
  const KELVIN_LABEL = String.raw`"bloc\u212A-size" (with U+212A KELVIN SIGN)`;
  test.each([
    [
      "getPropertyValue",
      KELVIN_LABEL,
      (s: StyleLike) => s.getPropertyValue(KELVIN),
      ["", "block-size: 1px !important;"],
    ],
    [
      "getPropertyPriority",
      KELVIN_LABEL,
      (s: StyleLike) => s.getPropertyPriority(KELVIN),
      ["", "block-size: 1px !important;"],
    ],
    [
      "setProperty",
      KELVIN_LABEL,
      (s: StyleLike) => s.setProperty(KELVIN, "2px", "important"),
      [undefined, "block-size: 1px !important;"],
    ],
    [
      "setProperty with an empty value",
      KELVIN_LABEL,
      (s: StyleLike) => s.setProperty(KELVIN, ""),
      [undefined, "block-size: 1px !important;"],
    ],
    ["removeProperty", KELVIN_LABEL, (s: StyleLike) => s.removeProperty(KELVIN), ["", "block-size: 1px !important;"]],
    [
      "the cssText setter (parse a CSS declaration block)",
      KELVIN_LABEL,
      (s: StyleLike) => (s.cssText = `${KELVIN}: 3px`),
      [`${KELVIN}: 3px`, ""],
    ],
    [
      "getPropertyValue",
      `"BLOCK-SIZE"`,
      (s: StyleLike) => s.getPropertyValue("BLOCK-SIZE"),
      ["1px", "block-size: 1px !important;"],
    ],
    [
      "getPropertyPriority",
      `"Block-Size"`,
      (s: StyleLike) => s.getPropertyPriority("Block-Size"),
      ["important", "block-size: 1px !important;"],
    ],
    [
      "setProperty",
      `"BLOCK-SIZE"`,
      (s: StyleLike) => s.setProperty("BLOCK-SIZE", "2px", "important"),
      [undefined, "block-size: 2px !important;"],
    ],
    [
      "setProperty with an empty value",
      `"Block-Size"`,
      (s: StyleLike) => s.setProperty("Block-Size", ""),
      [undefined, ""],
    ],
    ["removeProperty", `"BLOCK-SIZE"`, (s: StyleLike) => s.removeProperty("BLOCK-SIZE"), ["1px", ""]],
    [
      "the cssText setter (parse a CSS declaration block)",
      `"Block-Size"`,
      (s: StyleLike) => (s.cssText = "Block-Size: 3px"),
      ["Block-Size: 3px", "block-size: 3px;"],
    ],
  ])(
    "%s converts the property name %s to ASCII lowercase (and nothing else) before looking it up, as jsdom does",
    (_, _name, run, expected) => {
      const ours = div().style;
      const theirs = new JSDOM("<!doctype html><div></div>").window.document.querySelector("div")!
        .style as unknown as StyleLike;
      ours.setProperty("block-size", "1px", "important");
      theirs.setProperty("block-size", "1px", "important");
      const results = { ours: [run(ours), ours.cssText], jsdom: [run(theirs), theirs.cssText] };
      expect(results).toEqual({ ours: expected, jsdom: expected });
    },
  );
});

describe("ElementCSSInlineStyle — https://drafts.csswg.org/cssom/#the-elementcssinlinestyle-mixin", () => {
  test("declaration changes update the style attribute", () => {
    const el = div();
    el.style.color = "red";
    el.style.setProperty("--x", "1");
    expect(el.getAttribute("style")).toBe("color: red; --x: 1;");
  });

  test("style attribute changes re-parse the declaration", () => {
    const el = div();
    const s = el.style;
    el.setAttribute("style", "display: none; width: 10PX");
    expect(s.display).toBe("none");
    expect(s.width).toBe("10px");
    el.removeAttribute("style");
    expect(s.length).toBe(0);
  });

  test("invalid declarations in the attribute are dropped; the attribute text is kept", () => {
    const el = div();
    el.setAttribute("style", "color: nope; width: 1px; bogus");
    expect(el.style.cssText).toBe("width: 1px;");
    expect(el.getAttribute("style")).toBe("color: nope; width: 1px; bogus");
  });
});

type Decl = [name: string, value: string, priority: "" | "important"];

/**
 * 40 declarations, over the size (32) above which DeclBlock lands a pending in-place edit into its
 * cached text instead of dropping the text: plain longhands outside every shorthand family, custom
 * properties, and some `!important`.
 */
const LARGE_BLOCK: Decl[] = [
  ["position", "absolute", ""],
  ["left", "0px", ""],
  ["top", "0px", "important"],
  ["width", "10px", ""],
  ["height", "10px", ""],
  ["z-index", "1", "important"],
  ["opacity", "0.5", ""],
  ["display", "block", ""],
  ["color", "red", ""],
  ["cursor", "pointer", "important"],
  ...Array.from({ length: 30 }, (_, i): Decl => [`--p${i}`, `${i}px`, i % 4 === 3 ? "important" : ""]),
];

/** Edits written with no read in between: [what they do, the edits]. */
const LARGE_BLOCK_EDITS: [string, Decl[]][] = [
  [
    "two in-place edits to different properties",
    [
      ["left", "5px", ""],
      ["top", "6px", "important"],
    ],
  ],
  [
    "two in-place edits, the later one at an earlier index",
    [
      ["--p20", "x", ""],
      ["left", "7px", ""],
    ],
  ],
  [
    "an in-place edit then an append",
    [
      ["left", "8px", ""],
      ["--new", "1px", ""],
    ],
  ],
  [
    "an in-place edit then an !important append of a longhand",
    [
      ["top", "1px", "important"],
      ["min-width", "2px", "important"],
    ],
  ],
  [
    "in-place edits at the first, a middle and the last index",
    [
      ["position", "relative", ""],
      ["--p10", "y", ""],
      ["--p29", "z", "important"],
    ],
  ],
  [
    "in-place edits that toggle priority on and off",
    [
      ["left", "0px", "important"],
      ["top", "0px", ""],
      ["--p3", "3px", ""],
    ],
  ],
  [
    "two edits to one property, then an edit to another",
    [
      ["left", "1px", ""],
      ["left", "2px", "important"],
      ["width", "3px", ""],
    ],
  ],
  [
    "an in-place edit, an append, then another in-place edit",
    [
      ["left", "1px", ""],
      ["--new", "1", ""],
      ["top", "2px", ""],
    ],
  ],
];

/** A connected `<div>` with LARGE_BLOCK written through `style`, its attribute read once (cached text). */
function largeBlock(): HTMLElementLike {
  const el = div();
  for (const [name, value, priority] of LARGE_BLOCK) el.style.setProperty(name, value, priority);
  expect(el.getAttribute("style")).toContain("--p29: 29px;");
  return el;
}

/** `decls` with each edit applied in place, or appended when its property is new. */
function withEdits(decls: Decl[], edits: Decl[]): Decl[] {
  const out = decls.map((d): Decl => [...d]);
  for (const edit of edits) {
    const i = out.findIndex((d) => d[0] === edit[0]);
    if (i === -1) out.push(edit);
    else out[i] = edit;
  }
  return out;
}

/** The style attribute of a fresh element given `decls` in order. */
function freshSerialization(decls: Decl[]): string | null {
  const el = div();
  for (const [name, value, priority] of decls) el.style.setProperty(name, value, priority);
  return el.getAttribute("style");
}

describe("§6.7.2 serialize a CSS declaration block, incrementally — https://drafts.csswg.org/cssom/#serialize-a-css-declaration-block", () => {
  test("declarations appended one at a time (React's mount writes) serialize onto the previous text", () => {
    const el = div();
    el.style.position = "absolute";
    el.style.left = "0px";
    el.style.setProperty("--anchor-width", "10px");
    el.style.transform = "translate(0px, 0px)";
    expect(el.getAttribute("style")).toBe(
      "position: absolute; left: 0px; --anchor-width: 10px; transform: translate(0px, 0px);",
    );
  });

  test("restoring the last longhand regroups all without absorbing custom properties or direction", () => {
    const el = div();
    const text = "--keep: 1; all: inherit !important; direction: rtl;";
    el.style.cssText = text;
    expect(el.style.cssText).toBe(text);
    el.style.removeProperty("width");
    expect(el.style.cssText).not.toMatch(/(?:^|; )all:/);
    el.style.setProperty("width", "inherit", "important");
    expect(el.getAttribute("style")).toBe(text);
  });

  test("shorthand loop: an appended longhand that completes an expanded shorthand regroups the earlier longhands", () => {
    const el = div();
    el.style.color = "red";
    el.style.marginTop = "1px";
    el.style.marginRight = "2px";
    el.style.marginBottom = "3px";
    expect(el.getAttribute("style")).toBe("color: red; margin-top: 1px; margin-right: 2px; margin-bottom: 3px;");
    el.style.marginLeft = "4px";
    expect(el.getAttribute("style")).toBe("color: red; margin: 1px 2px 3px 4px;");
  });

  test("shorthand loop: an appended shorthand of a family absent from the earlier declarations groups on its own", () => {
    // Base UI's visually hidden input style, as React writes it.
    const el = div();
    el.style.clipPath = "inset(50%)";
    el.style.overflow = "hidden";
    el.style.border = "0";
    expect(el.getAttribute("style")).toBe("clip-path: inset(50%); overflow: hidden; border: 0px;");
    el.style.padding = "0";
    el.style.width = "1px";
    el.style.margin = "-1px";
    expect(el.getAttribute("style")).toBe(
      "clip-path: inset(50%); overflow: hidden; border: 0px; padding: 0px; width: 1px; margin: -1px;",
    );
  });

  test("shorthand loop: a longhand appended to a family with earlier declarations regroups across them", () => {
    const el = div();
    el.style.borderTopWidth = "1px";
    el.style.color = "red";
    el.style.borderTopStyle = "solid";
    el.style.borderTopColor = "blue";
    expect(el.getAttribute("style")).toBe("border-top: 1px solid blue; color: red;");
  });

  test("a value changed in place outside every shorthand family is spliced into the previous text", () => {
    const el = div();
    el.style.position = "absolute";
    el.style.left = "0px";
    el.style.setProperty("--anchor-width", "10px");
    el.style.left = "12px";
    expect(el.getAttribute("style")).toBe("position: absolute; left: 12px; --anchor-width: 10px;");
    el.style.setProperty("left", "3px", "important");
    expect(el.getAttribute("style")).toBe("position: absolute; left: 3px !important; --anchor-width: 10px;");
    el.style.setProperty("--anchor-width", "200px");
    expect(el.getAttribute("style")).toBe("position: absolute; left: 3px !important; --anchor-width: 200px;");
  });

  test("shorthand loop: a family member's priority changed in place can group its family", () => {
    const el = div();
    el.style.marginTop = "1px";
    el.style.marginRight = "2px";
    el.style.marginBottom = "3px";
    el.style.setProperty("margin-left", "4px", "important");
    expect(el.getAttribute("style")).toBe(
      "margin-top: 1px; margin-right: 2px; margin-bottom: 3px; margin-left: 4px !important;",
    );
    el.style.setProperty("margin-left", "4px");
    expect(el.getAttribute("style")).toBe("margin: 1px 2px 3px 4px;");
  });

  test("a value changed in place next to a grouped shorthand serializes the whole block again", () => {
    const el = div();
    el.style.border = "0";
    el.style.left = "1px";
    el.style.left = "22px";
    expect(el.getAttribute("style")).toBe("border: 0px; left: 22px;");
  });

  test("a value changed in place or a removal serializes the whole block again", () => {
    const el = div();
    el.style.left = "1px";
    el.style.top = "2px";
    el.style.left = "3px";
    expect(el.getAttribute("style")).toBe("left: 3px; top: 2px;");
    el.style.removeProperty("left");
    el.style.width = "4px";
    expect(el.getAttribute("style")).toBe("top: 2px; width: 4px;");
  });

  test("after random edits the style attribute and cssText equal the full algorithm's result", () => {
    // Longhands of every expanded shorthand family, so random edits complete and break shorthands.
    // oxfmt-ignore
    const props = [
      "position", "top", "left", "width", "z-index", "opacity", "--a", "--b",
      "margin-top", "margin-right", "margin-bottom", "margin-left", "margin",
      "padding-top", "padding-right", "padding-bottom", "padding-left", "padding",
      "flex-grow", "flex-shrink", "flex-basis", "flex",
      "border-top-width", "border-top-style", "border-top-color", "border-top",
      "font-style", "font-variant", "font-weight", "font-size", "line-height", "font-family",
    ];
    const values = ["1px", "2px", "auto", "solid", "red", "0", "1", "serif", "normal", "italic", "bold", "10px"];
    // One family and plain longhands, with priorities flipping often: values and priorities changed
    // in place that group or ungroup the family.
    const marginProps = ["margin-top", "margin-right", "margin-bottom", "margin-left", "top", "left"];
    let seed = 1;
    // High bits: the low bits of a power-of-two LCG repeat with tiny periods.
    const random = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16) % n;
    let regrouped = 0;
    let steps = 0;
    const authored = "left: 3px; flex: 1";
    for (let round = 0; round < 1500; round++) {
      const el = div();
      const block = (el.style as unknown as Record<symbol, DeclBlock>)[$block];
      const focused = round >= 1000;
      for (let op = 0; op < 25; op++) {
        const before = block.serializeAll();
        const kind = random(10);
        const p = focused ? marginProps[random(marginProps.length)] : props[random(props.length)];
        const value = focused ? values[random(2)] : values[random(values.length)];
        if (kind < 6) el.style.setProperty(p, value, random(focused ? 2 : 8) === 0 ? "important" : "");
        else if (kind < 8) el.style.removeProperty(p);
        else if (kind < 9) el.style.cssText = "top: 1px; margin: 2px; --a: x";
        // Writing the attribute keeps the author's text instead of a serialization.
        else el.setAttribute("style", authored);
        const expected = block.serializeAll();
        const attr = el.getAttribute("style");
        if (kind === 9) expect(attr).toBe(authored);
        else if (kind === 8 || expected !== before) expect(attr).toBe(expected);
        expect(el.style.cssText).toBe(expected);
        if (kind < 6 && /(^| )(margin|padding|flex|border-top|font):/.test(expected)) regrouped++;
        // Indexed properties follow appends, removals and reparses.
        const style = el.style as unknown as Record<number, string | undefined>;
        for (let i = 0; i < el.style.length; i++) expect(style[i]).toBe(el.style.item(i));
        expect(style[el.style.length]).toBeUndefined();
        steps++;
      }
    }
    expect(steps).toBe(37_500);
    expect(regrouped).toBeGreaterThan(100);
  });

  test.each(LARGE_BLOCK_EDITS)(
    "a block over 32 declarations: %s, then a read, serializes like a fresh element given the final declarations",
    (_, edits) => {
      const el = largeBlock();
      for (const [name, value, priority] of edits) el.style.setProperty(name, value, priority);
      const expected = freshSerialization(withEdits(LARGE_BLOCK, edits));
      expect([el.getAttribute("style"), el.style.cssText]).toEqual([expected, expected]);
    },
  );

  test.each([
    ["two in-place edits to different properties", LARGE_BLOCK_EDITS[0][1]],
    ["an in-place edit then an append", LARGE_BLOCK_EDITS[2][1]],
  ])(
    "a block over 32 declarations: %s lands the pending edit instead of serializing the whole block again",
    (_, edits) => {
      const expected = freshSerialization(withEdits(LARGE_BLOCK, edits));
      const el = largeBlock();
      using serializeAll = vi.spyOn(DeclBlock.prototype, "serializeAll");
      for (const [name, value, priority] of edits) el.style.setProperty(name, value, priority);
      expect(el.getAttribute("style")).toBe(expected);
      expect(serializeAll).not.toHaveBeenCalledWith(0);
    },
  );
});

describe("§6.7.2 serializing CSS values: canonical numbers and keywords without tokenizing — https://drafts.csswg.org/cssom/#serialize-a-css-value", () => {
  test("the fast path agrees with the full path for every property, number, dimension, percentage and keyword", () => {
    // oxfmt-ignore
    const numbers = [
      "0", "1", "12", "-1", "-12", "0.5", "-0.5", "1.25", "012", "00", "1.50", "1.", ".5", "-0", "+1", "1e3",
      "0.000001", "0.0000001", "123456789012345", "1234567890123456", "1234567890.12345",
    ];
    const units = ["", "px", "%", "em", "vh", "s", "ms", "deg", "turn", "PX", "x", "e", "px%"];
    // oxfmt-ignore
    const keywords = [
      "auto", "none", "inherit", "initial", "unset", "revert", "revert-layer", "flex", "inline-block", "block",
      "contents", "absolute", "hidden", "visible", "nowrap", "bold", "normal", "red", "transparent",
      "currentcolor", "foo", "a--b", "Auto", "-webkit-box", "h1",
    ];
    const values = [...keywords];
    for (const num of numbers) for (const unit of units) values.push(num + unit);
    let accepted = 0;
    for (const name of allPropertyNames()) {
      for (const value of values) {
        const fast = fastLonghand(name, value);
        if (fast === undefined) continue;
        accepted++;
        expect(`${name}: ${fast}`).toBe(`${name}: ${normalizeLonghandValue(name, value)}`);
      }
    }
    expect(accepted).toBeGreaterThan(10_000);
    expect([
      fastLonghand("left", "12px"),
      fastLonghand("opacity", "0.5"),
      fastLonghand("position", "absolute"),
      fastLonghand("display", "flex"),
      fastLonghand("z-index", "10"),
      fastLonghand("transition-duration", "150ms"),
    ]).toEqual(["12px", "0.5", "absolute", "flex", "10", "150ms"]);
  });
});

describe("§6.6 setProperty with expanded shorthands — https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-setproperty", () => {
  test("the same shorthand value on two elements expands independently (shared expansions are not modified)", () => {
    const a = div();
    const b = div();
    a.style.border = "1px solid red";
    b.style.border = "1px solid red";
    a.style.borderTopColor = "blue";
    expect(a.style.borderTopColor).toBe("blue");
    expect(b.style.borderTopColor).toBe("red");
    expect(b.getAttribute("style")).toBe("border: 1px solid red;");
  });

  test("repeated invalid, var() and CSS-wide keyword shorthand values give the same result every time", () => {
    for (let round = 0; round < 2; round++) {
      const s = div().style;
      s.margin = "bogus";
      expect(s.cssText).toBe("");
      s.padding = "var(--x) 1px";
      expect(s.padding).toBe("var(--x) 1px");
      expect(s.paddingTop).toBe("");
      s.border = "inherit";
      expect(s.borderTopColor).toBe("inherit");
      expect(s.border).toBe("inherit");
    }
  });
});

describe("§6.7.2 serialize a CSS declaration block after in-place edits — https://drafts.csswg.org/cssom/#serialize-a-css-declaration-block", () => {
  test("repeated writes to one declaration, priority flips, then writes to a second declaration or appends serialize like the full algorithm", () => {
    const el = div();
    const s = el.style;
    const block = (s as unknown as Record<symbol, DeclBlock>)[$block];
    s.setProperty("color", "red", "important");
    s.left = "10px";
    s.setProperty("--gap", "4px");
    expect(s.cssText).toBe("color: red !important; left: 10px; --gap: 4px;");

    // Multiple writes to the same declaration before reading cssText keep the original splice span.
    s.left = "200px";
    s.left = "5px";
    s.left = "10px";
    expect(s.cssText).toBe(block.serializeAll());
    expect(s.cssText).toBe("color: red !important; left: 10px; --gap: 4px;");

    // Flipping !important on, then off, then on again before serializing.
    s.setProperty("left", "15px", "important");
    s.setProperty("left", "25px");
    s.setProperty("left", "30px", "important");
    expect(s.cssText).toBe(block.serializeAll());
    expect(s.cssText).toBe("color: red !important; left: 30px !important; --gap: 4px;");

    // Updating a second property invalidates the pending splice cleanly.
    s.setProperty("left", "40px");
    s.setProperty("--gap", "12px");
    expect(s.cssText).toBe(block.serializeAll());
    expect(s.cssText).toBe("color: red !important; left: 40px; --gap: 12px;");

    // Appending a plain declaration or an expanded shorthand after a pending splice invalidates cleanly.
    s.left = "50px";
    s.top = "1px";
    expect(s.cssText).toBe(block.serializeAll());
    expect(s.cssText).toBe("color: red !important; left: 50px; --gap: 12px; top: 1px;");

    s.left = "60px";
    s.margin = "8px";
    expect(s.cssText).toBe(block.serializeAll());
    expect(s.cssText).toBe("color: red !important; left: 60px; --gap: 12px; top: 1px; margin: 8px;");
  });
});

describe("§6.6 setProperty with unexpanded shorthands — https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-setproperty", () => {
  test("a shorthand kept as written (var(), multi-layer background) updates in place, and an expandable value replaces it with longhands", () => {
    const el = div();
    const s = el.style;
    s.margin = "var(--m1)";
    s.left = "1px";
    expect(s.cssText).toBe("margin: var(--m1); left: 1px;");
    s.margin = "var(--m2)";
    expect(s.margin).toBe("var(--m2)");
    expect(s.cssText).toBe("margin: var(--m2); left: 1px;");
    s.margin = "4px 8px";
    expect(s.margin).toBe("4px 8px");
    expect(s.marginTop).toBe("4px");
    expect(s.marginLeft).toBe("8px");
    expect(s.cssText).toBe("left: 1px; margin: 4px 8px;");

    const bg = div().style;
    bg.background = "url(a.png), url(b.png)";
    expect(bg.cssText).toBe("background: url(a.png), url(b.png);");
    bg.background = "url(c.png), url(d.png)";
    expect(bg.cssText).toBe("background: url(c.png), url(d.png);");
    bg.background = "red";
    expect(bg.backgroundColor).toBe("red");
    expect(bg.cssText).toBe("background: red;");
  });
});

describe("§6.6 CSSStyleDeclaration supported property indices — https://drafts.csswg.org/cssom/#the-cssstyledeclaration-interface", () => {
  test("indexed properties follow longhand, shorthand, custom and legacy-alias writes; null removes and a Symbol throws", () => {
    const el = div();
    const s = el.style;
    expect(Object.keys(s)).toEqual([]);
    expect(Object.getOwnPropertyNames(s)).toEqual([]);
    expect("0" in s).toBe(false);
    expect(Object.getOwnPropertyDescriptor(s, "0")).toBeUndefined();

    s.left = "10px";
    s.setProperty("--accent", "blue");
    s.webkitTransform = "scale(2)";
    s.margin = "4px";
    s.webkitBackgroundClip = "text";

    const expected = [
      "left",
      "--accent",
      "transform",
      "margin-top",
      "margin-right",
      "margin-bottom",
      "margin-left",
      "background-clip",
    ];
    expect(s.length).toBe(expected.length);
    expect(Object.keys(s)).toEqual(expected.map((_, i) => String(i)));
    expect(Object.getOwnPropertyNames(s)).toEqual(expected.map((_, i) => String(i)));
    for (let i = 0; i < expected.length; i++) {
      expect(s[i]).toBe(expected[i]);
      expect(s.item(i)).toBe(expected[i]);
      expect(String(i) in s).toBe(true);
      expect(Object.getOwnPropertyDescriptor(s, String(i))).toEqual({
        value: expected[i],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    expect(String(expected.length) in s).toBe(false);
    expect(Object.getOwnPropertyDescriptor(s, String(expected.length))).toBeUndefined();
    expect([...s]).toEqual(expected);

    expect(forInKeys(s).filter((k) => /^\d+$/.test(k))).toEqual(expected.map((_, i) => String(i)));

    // WebIDL [LegacyNullToEmptyString] removes via null, and Symbol throws TypeError.
    s.left = null;
    s.margin = null;
    s.setProperty("--accent", null);
    expect(Object.keys(s)).toEqual(["0", "1"]);
    expect([s[0], s[1], "2" in s]).toEqual(["transform", "background-clip", false]);
    expect(() => {
      s.left = Symbol("x");
    }).toThrow(TypeError);
    expect(() => {
      s.margin = Symbol("x");
    }).toThrow(TypeError);
    expect(() => {
      s.setProperty("--accent", Symbol("x") as unknown as string);
    }).toThrow(TypeError);
    expect(() => {
      s.setProperty("--accent", "1", Symbol("x") as unknown as string);
    }).toThrow(TypeError);
  });
});

describe("update style attribute for, queue an attribute mutation record — https://drafts.csswg.org/cssom/#update-style-attribute-for, https://dom.spec.whatwg.org/#queue-an-attribute-mutation-record", () => {
  test("a record's oldValue is the attribute before the write, and unchanged or invalid writes queue no record", () => {
    const el = div();
    el.style.color = "red";
    const mo = new MutationObserver(() => {});
    mo.observe(el as unknown as Node, { attributes: true, attributeOldValue: true, attributeFilter: ["style"] });
    try {
      // No-ops and invalid values must not emit mutation records (even when style was dirty).
      el.style.color = "red";
      el.style.color = "not-a-color";
      el.style.margin = "not-a-margin";
      el.style.left = "";
      el.style.margin = "";
      el.style.setProperty("--bad", "a; b");
      el.style.setProperty("--missing", "");
      expect(mo.takeRecords()).toHaveLength(0);

      // First real mutation after dirty style gets the flushed pre-mutation oldValue.
      el.style.color = "blue";
      expect(mo.takeRecords().map((r) => [r.attributeName, r.oldValue])).toEqual([["style", "color: red;"]]);

      // Custom property append, no-op repeat, update, and removal.
      el.style.setProperty("--x", "1px");
      el.style.setProperty("--x", "1px");
      el.style.setProperty("--x", "2px", "important");
      el.style.setProperty("--x", "");
      expect(mo.takeRecords().map((r) => r.oldValue)).toEqual([
        "color: blue;",
        "color: blue; --x: 1px;",
        "color: blue; --x: 2px !important;",
      ]);

      // Shorthand append, no-op repeat, update.
      el.style.margin = "4px";
      el.style.margin = "4px";
      el.style.margin = "8px";
      expect(mo.takeRecords().map((r) => r.oldValue)).toEqual(["color: blue;", "color: blue; margin: 4px;"]);
    } finally {
      mo.disconnect();
    }
  });
});

describe("ElementCSSInlineStyle: the style attribute CSSOM writes update — https://drafts.csswg.org/cssom/#the-elementcssinlinestyle-mixin", () => {
  test("an empty, whitespace-only or other-namespace style attribute: writes set the null-namespace attribute, and removing the last declaration leaves it empty", () => {
    const empty = div();
    empty.setAttribute("style", "");
    empty.style.color = "red";
    expect(empty.getAttribute("style")).toBe("color: red;");
    empty.style.color = "";
    expect([empty.hasAttribute("style"), empty.getAttribute("style")]).toEqual([true, ""]);
    empty.style.setProperty("--v", "1");
    expect(empty.getAttribute("style")).toBe("--v: 1;");
    empty.removeAttribute("style");
    expect([empty.hasAttribute("style"), empty.getAttribute("style"), empty.style.length]).toEqual([false, null, 0]);

    const ws = div();
    ws.setAttribute("style", "   ");
    ws.style.left = "2px";
    expect(ws.getAttribute("style")).toBe("left: 2px;");

    const ns = div();
    ns.setAttributeNS("http://example.com/ns", "style", "foreign");
    ns.style.color = "green";
    expect(ns.getAttributeNS("http://example.com/ns", "style")).toBe("foreign");
    expect(ns.getAttributeNS(null, "style")).toBe("color: green;");
  });
});

describe("§6.6 setProperty with custom properties — https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-setproperty", () => {
  test("values keep delimiters inside strings and functions, trim only ASCII whitespace, and 48 names stay distinct", () => {
    const el = div();
    const s = el.style;
    s.setProperty("--str-semi", '"a;b"');
    s.setProperty("--str-bang", '"a!b"');
    s.setProperty("--fn-semi", "url(a;b)");
    s.setProperty("--trimmed", "\u00a0hello\u00a0");
    s.setProperty("--bad-semi", "a; b");
    s.setProperty("--bad-bang", "a !b");
    s.setProperty("--ws-only", "   ");
    expect(s.getPropertyValue("--str-semi")).toBe('"a;b"');
    expect(s.getPropertyValue("--str-bang")).toBe('"a!b"');
    expect(s.getPropertyValue("--fn-semi")).toBe("url(a;b)");
    expect(s.getPropertyValue("--trimmed")).toBe("hello");
    expect(s.getPropertyValue("--bad-semi")).toBe("");
    expect(s.getPropertyValue("--bad-bang")).toBe("");
    expect(s.getPropertyValue("--ws-only")).toBe("");

    // Populate > 40 distinct custom properties to guarantee 32-bit plainMask collisions.
    for (let i = 0; i < 48; i++) s.setProperty(`--p${i}`, `${i}px`);
    for (let i = 0; i < 48; i++) expect(s.getPropertyValue(`--p${i}`)).toBe(`${i}px`);
    expect(s.getPropertyValue("--p999")).toBe("");
    for (let i = 0; i < 48; i += 2) s.setProperty(`--p${i}`, `${i + 100}px`);
    for (let i = 0; i < 48; i++) expect(s.getPropertyValue(`--p${i}`)).toBe(i % 2 === 0 ? `${i + 100}px` : `${i}px`);
    for (let i = 0; i < 48; i += 3) expect(s.removeProperty(`--p${i}`)).toBe(i % 2 === 0 ? `${i + 100}px` : `${i}px`);
    for (let i = 0; i < 48; i += 3) expect(s.getPropertyValue(`--p${i}`)).toBe("");
  });
});

describe("§6.6.1 camel-cased attribute setters — https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-camel-cased-attribute", () => {
  test("a value over 64 characters normalizes the same when written again after a different value", () => {
    const s = div().style;
    const long = "translateX(1px) translateX(1px) translateX(1px) translateX(1px) translateX(1px)";
    expect(long.length).toBe(79);
    s.transform = long;
    const first = [s.transform, s.cssText];
    s.transform = "none";
    s.transform = long;
    expect([first, [s.transform, s.cssText]]).toEqual([
      [long, `transform: ${long};`],
      [long, `transform: ${long};`],
    ]);
  });
});

describe("CSSStyleRule — https://drafts.csswg.org/cssom/#the-cssstylerule-interface", () => {
  test("longhand, shorthand and custom property writes to a rule's style reach the cascade", () => {
    document.head!.innerHTML = `<style>.target { color: red; }</style>`;
    const el = div();
    (el as unknown as { className: string }).className = "target";
    const rule = (document as unknown as { styleSheets: { cssRules: { style: HTMLElementLike["style"] }[] }[] })
      .styleSheets[0].cssRules[0];
    expect(window.getComputedStyle(el as unknown as Element).color).toBe("red");

    rule.style.color = "rgb(0, 128, 0)";
    expect(window.getComputedStyle(el as unknown as Element).color).toBe("rgb(0, 128, 0)");

    rule.style.margin = "12px";
    expect(window.getComputedStyle(el as unknown as Element).marginTop).toBe("12px");

    rule.style.setProperty("--bg", "rgb(1, 2, 3)");
    rule.style.backgroundColor = "var(--bg)";
    expect(window.getComputedStyle(el as unknown as Element).backgroundColor).toBe("rgb(1, 2, 3)");
  });
});
