/**
 * Computed values answered without a full cascade.
 *
 * css/cascade.ts answers the hot questions (is it `display: none`, `visibility`,
 * `pointer-events`, `opacity`, and any property of an element no author style can reach) from the
 * rule index's summary of what the sheets declare, without building a style record, and a computed
 * declaration's named getters skip getPropertyValue's name conversions. Both are shortcuts through
 * the same algorithms, so each must give the answer of the path it skips:
 *
 * - a named getter gives what getPropertyValue gives for its property, in every spelling;
 * - an element's computed values do not change when the document gains rules that match nothing
 *   but declare the hot properties (which sends every read down the full cascade).
 *
 * Specs:
 *   CSSOM §9 getComputedStyle, resolved values — https://drafts.csswg.org/cssom/#dom-window-getcomputedstyle, https://drafts.csswg.org/cssom/#resolved-values
 *   CSSOM §6.6.1 camel-cased, webkit-cased and dashed attributes — https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-camel-cased-attribute
 *   Compat: -webkit- property aliases — https://compat.spec.whatwg.org/#css-simple-aliases
 *   CSS Cascade 5 §6 cascading, §7 defaulting — https://drafts.csswg.org/css-cascade-5/#cascading, https://drafts.csswg.org/css-cascade-5/#defaulting
 *   CSS Display 3 §2.6 display: none — https://drafts.csswg.org/css-display-3/#valdef-display-none
 *   CSS Display 4 §4 visibility — https://drafts.csswg.org/css-display-4/#visibility
 *   CSS UI 4 pointer-events — https://drafts.csswg.org/css-ui-4/#pointer-events-control
 *   HTML §15.3 rendering, the UA style sheet — https://html.spec.whatwg.org/#rendering
 */
import { describe, expect, onTestFinished, test } from "vitest";
import { JSDOM } from "jsdom";
import { createWindow } from "@ctrl/dom";
import {
  $impl,
  computedDisplay,
  computedValue,
  computedVisibility,
  isDisplayNone,
  pointerEvents,
} from "@ctrl/dom/internal";
import { allPropertyNames } from "../../src/css/properties.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */

describe("named getters of inline and computed declarations — https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-camel-cased-attribute", () => {
  const SHEET = `.ruled { transform: rotate(3deg); -webkit-box-shadow: 1px 1px red; -webkit-user-select: none; flex: 1 1 0px;
    -webkit-transition: opacity 1s; float: right; -webkit-box-sizing: border-box; order: 2 }`;
  const BODY = `<div id="plain"></div><div id="ruled" class="ruled"></div>
    <div id="inline" style="-webkit-transform: rotate(1deg); -webkit-flex: 2 2 0px; -webkit-order: 3; -webkit-border-radius: 2px; box-shadow: 2px 2px blue; -webkit-align-items: center; -webkit-filter: blur(1px)"><span id="child"></span></div>`;

  /** Every key a CSSStyleDeclaration has for `property`: dashed, camel-cased and, for a `-webkit-` name, webkit-cased. */
  function spellings(property: string): string[] {
    // Compute expected names independently of the accessor installer.
    const camel = (name: string) => name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    const keys = [property];
    if (property.includes("-")) keys.push(camel(property));
    if (property.startsWith("-")) keys.push(camel(property.slice(1)));
    return keys;
  }

  const propertySpellings = allPropertyNames().map((property) => ({ property, keys: spellings(property) }));

  test.each([
    ["no author sheet", ""],
    ["an author sheet", `<style>${SHEET}</style>`],
  ])("%s: every spelling of every property reads what getPropertyValue(property) returns", (_name, head) => {
    const window: any = createWindow();
    onTestFinished(() => window.close());
    const document = window.document;
    document.head.innerHTML = head;
    document.body.innerHTML = BODY;
    for (const id of ["plain", "ruled", "inline", "child"]) {
      const el = document.getElementById(id);
      for (const declaration of [el.style, window.getComputedStyle(el)]) {
        const actual: Record<string, string> = {};
        const expected: Record<string, string> = {};
        for (const { property, keys } of propertySpellings) {
          const value = declaration.getPropertyValue(property);
          for (const key of keys) {
            const label = `.${key} for ${property}`;
            actual[label] = declaration[key];
            expected[label] = value;
          }
        }
        expect(actual, `#${id} ${declaration === el.style ? "inline" : "computed"}`).toEqual(expected);
      }
    }
  });

  test("a legacy -webkit- alias reads the property it aliases (https://compat.spec.whatwg.org/#css-simple-aliases), as on jsdom", () => {
    const read = (window: any): unknown[] => {
      const el = window.document.body.appendChild(window.document.createElement("div"));
      el.style.transform = "rotate(1deg)";
      el.style.userSelect = "none";
      const computed = window.getComputedStyle(el);
      return [
        computed.webkitTransform,
        computed.WebkitTransform,
        computed["-webkit-transform"],
        computed.webkitUserSelect,
        computed.WebkitUserSelect,
        computed.cssFloat,
      ];
    };
    const expected = ["rotate(1deg)", "rotate(1deg)", "rotate(1deg)", "none", "none", "none"];
    expect(read(createWindow())).toEqual(expected);
    expect(read(new JSDOM("<!doctype html><body></body>").window)).toEqual(expected);
  });

  test("cssFloat and float read the computed float", () => {
    const window: any = createWindow();
    window.document.body.innerHTML = `<p style="float: left"></p>`;
    const computed = window.getComputedStyle(window.document.body.firstChild);
    expect([computed.cssFloat, computed.float, computed.getPropertyValue("float")]).toEqual(["left", "left", "left"]);
  });

  test("a declaration for an unknown pseudo-element reads '' from every getter", () => {
    const window: any = createWindow();
    const computed = window.getComputedStyle(window.document.body, "::no-such-pseudo");
    expect([computed.display, computed.webkitTransform, computed.getPropertyValue("display")]).toEqual(["", "", ""]);
  });
});

describe("answers without a style record equal the full cascade's — https://drafts.csswg.org/css-cascade-5/#cascading", () => {
  // These rules populate the hot-property buckets without changing computed values.
  // The unmatched shadow sheet in fixture() forces the full cascade.
  const FULL_CASCADE =
    ".ctrl-dom-never-matches { all: unset; display: none; visibility: hidden; pointer-events: none; opacity: 0 }" +
    Array.from({ length: 40 }, (_, i) => `.ctrl-dom-never-matches-${i} { display: none }`).join("");

  /** Author sheets: what the rule index has to notice (or may ignore) in each. */
  const SHEETS: Record<string, string> = {
    "no sheet": "",
    "rules for other properties": ".a { color: red; margin: 4px } b { font-weight: 400 }",
    "display: none": ".hide { display: none } .a { color: red }",
    "display: another value": ".hide { display: block } span { display: inline-block }",
    "display: var()": ":root { --d: none } .hide { display: var(--d) }",
    "display: inherit from a display: none parent": ".p { display: none } .hide { display: inherit }",
    "uppercase names and values": ".hide { DISPLAY: NONE; VISIBILITY: HIDDEN; POINTER-EVENTS: NONE; OPACITY: 0.5 }",
    "!important": ".hide { display: none !important } div { display: block }",
    "minified, a declaration after a nested rule": ".p{color:red;&>.hide{color:blue}display:none}",
    "minified, display: none in a nested rule": ".p{&>.hide{display:none}}",
    "minified, display: none after a nested rule": ".hide{& b{color:red}display:none}",
    "all: unset": ".hide { all: unset }",
    "all: initial on a parent": ".p { all: initial }",
    visibility: ".hide { visibility: hidden } .p { visibility: collapse }",
    "pointer-events": ".hide { pointer-events: none } .p { pointer-events: none }",
    margins: ".p { margin: 1px 3px }",
    positioning:
      ".p { direction: rtl; position: absolute; width: 5px; height: 8px; overflow: hidden auto; scrollbar-gutter: stable; content-visibility: hidden }",
    "containing block":
      ".p { transform: scale(2); translate: 5px; rotate: 30deg; scale: 2; perspective: 10px; backdrop-filter: blur(2px); filter: blur(3px); contain: paint; will-change: transform }",
    "prefixed transform": ".p { -webkit-transform: scale(3) }",
    opacity: ".hide { opacity: 0.5 }",
    "@media that applies": "@media (min-width: 1px) { .hide { display: none; opacity: 0 } }",
    "@media that does not apply": "@media (max-width: 1px) { .hide { display: none; opacity: 0 } }",
    "@layer": "@layer a { .hide { display: none } } @layer b { .hide { display: block } }",
    "@supports": "@supports (display: grid) { .hide { visibility: hidden; pointer-events: none } }",
    "a comment before the declaration": ".hide { /* x */ display: none }",
    "an escaped property name": ".hide { d\\69splay: none; v\\69sibility: hidden }",
    "a string that looks like a declaration": ".hide { content: 'a;display:none'; display: flex }",
    "custom properties": ":root { --x: 1px } .p { --x: 2px } .hide { width: var(--x) }",
    "more display: none rules than are listed": `${Array.from({ length: 40 }, (_, i) => `.n${i} { display: none }`).join("")} .hide { display: none }`,
    // Enough rules with ancestor parts in one bucket that the shortcuts run the ancestor filter.
    "many rules behind ancestor selectors": `${Array.from({ length: 20 }, (_, i) => `.other-${i} span, #other-${i} > a { display: none; visibility: hidden; pointer-events: none; opacity: 0 }`).join("")}
      .p > .hide { visibility: hidden } div.p span b { pointer-events: none } #parent .hide { opacity: 0.5 }
      .p span { display: block } body div:not(.q) > a { display: none } .p .p span { display: none }`,
  };

  // Elements whose UA styles, attributes or ancestors the shortcuts special-case.
  const BODY = `
<div class="p" id="parent"><span class="hide" id="hide">x<b id="bold">y</b></span><a href="#" id="link">l</a></div>
<div id="plain"><i id="italic">z</i><pre id="pre">q</pre><h1 id="heading">t</h1></div>
<div id="inline" style="visibility: hidden; pointer-events: none; --x: 9px; color: blue"><span id="inline-child">c</span></div>
<div id="layout" style="margin: 1px 2px; overflow: hidden scroll; scrollbar-gutter: stable; position: relative; transform: translateX(3px); width: 13px; height: 20px">
  <div id="pending" style="--space: 3px; margin: var(--space); width: inherit; overflow: var(--missing, hidden)"></div>
</div>
<div id="inline-all" style="all: initial"><span id="inline-all-child">c</span></div>
<table><tbody><tr hidden id="hidden-row"><td id="hidden-row-cell">c</td></tr></tbody></table>
<input type="hidden" id="hidden-input"><input id="input"><textarea id="textarea"></textarea><button id="button">b</button>
<div dir="rtl" id="rtl"><bdi id="bdi">x</bdi><span id="rtl-child">y</span></div>
<svg id="svg"><defs id="defs"><g id="defs-child"></g></defs><rect id="rect"></rect></svg>
<fieldset id="fieldset"><legend id="legend">l</legend></fieldset><hr id="hr"><noscript id="noscript"></noscript>
<details id="details"><summary id="summary">s</summary><p id="details-content">p</p></details><dialog id="dialog">d</dialog>
<div hidden id="hidden"><span id="hidden-child">c</span></div><x-host id="host"></x-host>`;

  // oxfmt-ignore
  const PROPERTIES = [
    "display", "visibility", "pointer-events", "opacity", "overflow", "overflow-x", "overflow-y", "direction", "position", "float",
    "content-visibility", "scrollbar-gutter", "translate", "rotate", "scale", "perspective", "backdrop-filter", "filter", "contain", "will-change",
    "border-top-width", "border-left-style", "outline-width", "outline-style", "color", "background-color",
    "border-top-color", "text-decoration", "text-decoration-line", "cursor", "font-weight", "font-style", "font-size",
    "font-family", "line-height", "vertical-align", "white-space", "text-align", "box-sizing", "list-style-type",
    "width", "height", "margin", "margin-top", "margin-right", "margin-bottom", "margin-left", "padding", "z-index", "flex", "flex-grow", "transform", "user-select",
    "-webkit-user-select", "content", "transition", "animation-name", "caret-color", "accent-color", "fill", "stroke",
    "border-spacing", "border-collapse", "tab-size", "text-transform", "letter-spacing", "word-break", "quotes",
    "--x", "--not-set", "not-a-property",
  ];

  interface Variant {
    shadowSheet: boolean;
    mutate: boolean;
  }

  function fixture(css: string, options: Variant, fullCascade: boolean) {
    const window: any = createWindow();
    onTestFinished(() => window.close());
    const document = window.document;
    if (css !== "") document.head.appendChild(document.createElement("style")).textContent = css;
    if (fullCascade) document.head.appendChild(document.createElement("style")).textContent = FULL_CASCADE;
    document.body.innerHTML = BODY;
    if (fullCascade) {
      // A shadow root with an unmatched sheet disables mainRuleIndex's single-tree shortcuts so
      // every element in BODY genuinely runs through StyleRecord and the full cascade.
      const gate = document.body.appendChild(document.createElement("div"));
      gate.attachShadow({ mode: "open" }).innerHTML = "<style>.ctrl-dom-never-matches { color: red }</style>";
    }
    const shadow = document.getElementById("host").attachShadow({ mode: "open" });
    shadow.innerHTML =
      (options.shadowSheet ? "<style>.hide { display: none; visibility: hidden }</style>" : "") +
      `<span class="hide" id="in-shadow">s</span>`;
    if (options.mutate) {
      // Inline styles written through the CSSOM (not serialized into the attribute yet), a rule
      // appended to the sheet and one edited in place: the index has to keep up with each.
      document.getElementById("plain").style.visibility = "hidden";
      document.getElementById("pre").style.setProperty("pointer-events", "none");
      document.getElementById("heading").style.opacity = "0.3";
      document.getElementById("italic").style.display = "none";
      const sheet = css === "" ? undefined : document.styleSheets[0];
      if (sheet !== undefined) {
        sheet.insertRule("#legend { display: none; opacity: 0.1 }", sheet.cssRules.length);
        const first = sheet.cssRules[0];
        if (first?.style !== undefined) first.style.setProperty("pointer-events", "none");
      }
    }
    return { window, document, shadow };
  }

  /**
   * The answers for every element of BODY (and one in a shadow tree) as `#id question: answer`
   * lines, under the author sheet `css`, with FULL_CASCADE in a second sheet when `fullCascade`.
   */
  function answers(css: string, options: Variant, fullCascade = false): string[] {
    const { window, document, shadow } = fixture(css, options, fullCascade);
    const out: string[] = [];
    const elements = [...document.body.querySelectorAll("[id]"), shadow.getElementById("in-shadow")];
    for (const el of elements) {
      const impl = el[$impl];
      const computed = window.getComputedStyle(el);
      const values = PROPERTIES.map((p) => `${p}: ${computed.getPropertyValue(p)}`);
      values.push(
        `.display: ${computed.display}`,
        `.visibility: ${computed.visibility}`,
        `.pointerEvents: ${computed.pointerEvents}`,
        `.opacity: ${computed.opacity}`,
        `.direction: ${computed.direction}`,
        `.borderTopWidth: ${computed.borderTopWidth}`,
        `isDisplayNone: ${isDisplayNone(impl)}`,
        `computedDisplay: ${computedDisplay(impl)}`,
        `computedVisibility: ${computedVisibility(impl)}`,
        `pointerEvents: ${pointerEvents(impl)}`,
        `computedValue(OPACITY): ${computedValue(impl, "OPACITY")}`,
      );
      for (const value of values) out.push(`#${el.id} ${value}`);
    }
    return out;
  }

  function expectCascadeAnswers(actual: string[], full: string[]): void {
    expect(actual).toHaveLength(full.length);
    expect(actual).toEqual(full);
  }

  const SHORTCUT_VARIANTS: Variant[] = [
    { shadowSheet: false, mutate: false },
    { shadowSheet: false, mutate: true },
  ];

  const sheetVariants = Object.entries(SHEETS).flatMap(([name, css]) => [
    { name, css, mutate: false },
    { name, css, mutate: true },
  ]);

  test.each(sheetVariants)(
    "$name (CSSOM edits: $mutate): every element answers as it does once unmatched rules force the full cascade",
    ({ css, mutate }) => {
      const variant = { shadowSheet: false, mutate };
      const fast = answers(css, variant);
      const full = answers(css, variant, true);
      expectCascadeAnswers(fast, full);
    },
  );

  test("direction skips unrelated inline styles and follows changes to the cascade", () => {
    const win: any = createWindow();
    onTestFinished(() => win.close());
    const { document } = win;
    const parent = document.body.appendChild(document.createElement("div"));
    parent.dir = "rtl";
    parent.setAttribute("style", "all: initial; position: relative");
    const popup = parent.appendChild(document.createElement("div"));
    popup.style.left = "10px";
    const computed = win.getComputedStyle(popup);
    expect(computed.direction).toBe("rtl");
    expect(popup[$impl].cache?.style ?? null).toBeNull();
    expect(parent[$impl].cache?.style ?? null).toBeNull();

    parent.style.setProperty("--flow", "ltr");
    parent.style.direction = "var(--flow)";
    expect(computed.direction).toBe("ltr");
    parent.style.removeProperty("direction");
    expect(computed.direction).toBe("rtl");
    const sheet = document.head.appendChild(document.createElement("style"));
    sheet.textContent = "div > div { direction: ltr }";
    expect(computed.direction).toBe("ltr");
    sheet.remove();
    expect(computed.direction).toBe("rtl");
  });

  test("moving a popup skips unrelated styles and respects later inline and sheet declarations", () => {
    const win: any = createWindow();
    onTestFinished(() => win.close());
    const { document } = win;
    document.head.innerHTML = "<style>.other { color: red }</style>";
    document.body.innerHTML = '<section style="position: relative"><div style="position: absolute"></div></section>';
    const parent = document.body.firstChild;
    const popup = parent.firstChild;
    const css = win.getComputedStyle(popup);
    popup.style.left = "4px";
    expect(popup.offsetParent).toBe(parent);
    expect([css.width, css.height, css.position, css.contentVisibility]).toEqual([
      "auto",
      "auto",
      "absolute",
      "visible",
    ]);
    expect([css.overflow, css.overflowX, css.overflowY]).toEqual(["visible", "visible", "visible"]);
    expect([css.transform, css.willChange, css.contain]).toEqual(["none", "auto", "none"]);
    expect(popup[$impl].cache?.style ?? null).toBeNull();
    expect(parent[$impl].cache?.style ?? null).toBeNull();

    popup.style.cssText =
      "margin: 1px 2px; overflow: hidden scroll; scrollbar-gutter: stable; width: 13px; transform: scale(2)";
    expect([css.marginTop, css.marginLeft, css.overflow, css.scrollbarGutter, css.width, css.transform]).toEqual([
      "1px",
      "2px",
      "hidden scroll",
      "stable",
      "13px",
      "scale(2)",
    ]);
    popup.style.marginLeft = "4px";
    popup.style.overflowY = "hidden";
    expect([css.marginLeft, css.overflow]).toEqual(["4px", "hidden"]);
    expect(popup[$impl].cache?.style ?? null).toBeNull();

    popup.style.cssText = "--pos: fixed; position: var(--pos); --clip: hidden; overflow: var(--clip)";
    expect(popup.offsetParent).toBeNull();
    expect(css.overflowY).toBe("hidden");
    popup.style.removeProperty("overflow");
    popup.style.overflowX = "scroll";
    expect(css.overflow).toBe("scroll visible");
    const sheet = document.styleSheets[0];
    sheet.insertRule("div { width: 12px; position: absolute !important }", 1);
    expect(css.width).toBe("12px");
    expect(popup.offsetParent).toBe(parent);
    sheet.cssRules[1].style.transform = "scale(2)";
    expect(css.transform).toBe("scale(2)");
    sheet.deleteRule(1);
    expect(css.width).toBe("auto");
    expect(css.transform).toBe("none");
    expect(popup.offsetParent).toBeNull();
  });

  test("a fresh visibility read allocates a style record only when rules require the full cascade", () => {
    const css = SHEETS["rules for other properties"];
    const variant = SHORTCUT_VARIANTS[0];
    const fast = fixture(css, variant, false).document.getElementById("hide")[$impl];
    const unmatchedVis = fixture(
      `${css} .ctrl-dom-never-matches { visibility: hidden }`,
      variant,
      false,
    ).document.getElementById("hide")[$impl];
    const full = fixture(css, variant, true).document.getElementById("hide")[$impl];
    expect(computedVisibility(fast)).toBe("visible");
    expect(fast.cache?.style ?? null).toBeNull();
    expect(computedVisibility(unmatchedVis)).toBe("visible");
    expect(unmatchedVis.cache?.style ?? null).toBeNull();
    expect(computedVisibility(full)).toBe("visible");
    expect(full.cache?.style).toBeDefined();
    expect(full.cache?.style).not.toBeNull();
  });

  test("display skips the viewport after the last sheet is removed and rechecks media when it returns", () => {
    const win = createWindow();
    onTestFinished(() => win.close());
    const { document } = win;
    const style = document.createElement("style");
    style.textContent = "@media (min-width: 600px) { div { display: none } }";
    const div = document.body!.appendChild(document.createElement("div"));
    let width = 800;
    let reads = 0;
    Object.defineProperty(win, "innerWidth", {
      configurable: true,
      get() {
        reads++;
        return width;
      },
    });
    document.head!.append(style);
    expect(isDisplayNone(div[$impl])).toBe(true);
    style.remove();
    width = 400;
    reads = 0;
    expect(isDisplayNone(div[$impl])).toBe(false);
    expect(reads).toBe(0);
    document.head!.append(style);
    expect(isDisplayNone(div[$impl])).toBe(false);
    width = 800;
    expect(isDisplayNone(div[$impl])).toBe(true);
  });

  test("a shadow sheet sends a fresh visibility read through the cascade and applies its rule inside the shadow tree", () => {
    const { shadow } = fixture("", { shadowSheet: true, mutate: false }, false);
    const inner = shadow.getElementById("in-shadow")[$impl];
    expect(computedVisibility(inner)).toBe("hidden");
    expect(inner.cache?.style).toBeDefined();
    expect(inner.cache?.style).not.toBeNull();
  });

  test.each(sheetVariants)(
    "$name (CSSOM edits: $mutate): shadow-sheet fallback agrees with the cascade forced by unmatched rules",
    ({ css, mutate }) => {
      const variant = { shadowSheet: true, mutate };
      const actual = answers(css, variant);
      const full = answers(css, variant, true);
      expectCascadeAnswers(actual, full);
      expect(actual).toContain("#in-shadow isDisplayNone: true");
      expect(actual).toContain("#in-shadow computedVisibility: hidden");
    },
  );

  test("the answers are not all defaults: the sheets above change what the hidden element computes to", () => {
    const hide = (name: string): string[] => answers(SHEETS[name], SHORTCUT_VARIANTS[0]);
    expect(hide("display: none")).toContain("#hide isDisplayNone: true");
    expect(hide("no sheet")).toContain("#hide isDisplayNone: false");
    expect(hide("minified, display: none after a nested rule")).toContain("#hide isDisplayNone: true");
    expect(hide("an escaped property name")).toContain("#hide computedVisibility: hidden");
    expect(hide("visibility")).toContain("#hide computedVisibility: hidden");
    expect(hide("pointer-events")).toContain("#hide pointerEvents: none");
    expect(hide("opacity")).toContain("#hide computedValue(OPACITY): 0.5");
    expect(hide("@media that does not apply")).toContain("#hide isDisplayNone: false");
    // The CSSOM writes of the `mutate` variant are seen too.
    const mutated = answers(SHEETS["rules for other properties"], SHORTCUT_VARIANTS[1]);
    expect(mutated).toContain("#italic isDisplayNone: true");
    expect(mutated).toContain("#legend isDisplayNone: true");
    expect(mutated).toContain("#heading computedValue(OPACITY): 0.3");
    expect(mutated).toContain("#pre pointerEvents: none");
  });

  test("tr[hidden] and its cells compute visibility: collapse with or without an author sheet (https://html.spec.whatwg.org/#tables-2)", () => {
    for (const name of ["no sheet", "rules for other properties"]) {
      const a = answers(SHEETS[name], SHORTCUT_VARIANTS[0]);
      expect(a, name).toContain("#hidden-row computedVisibility: collapse");
      expect(a, name).toContain("#hidden-row-cell visibility: collapse");
    }
  });

  test("Tailwind escaped class, state pseudo-class, visibility memo, and custom property fast paths stay exact", () => {
    const win = createWindow({
      html: `<!doctype html><html><head><style>
        :root { --color-accent: rgb(37, 99, 235); --spacing: 0.25rem; --text-sm: 0.875rem; }
        * { --tw-var-0: 0; }
        .w-\\[240px\\] { width: 240px; }
        .sm\\:p-4 { padding-left: calc(var(--spacing) * 4); }
        .\\!font-bold { font-weight: bold; }
        .-translate-x-1\\/2 { opacity: 0.9; }
        .text-sm { font-size: var(--text-sm); }
        .bg-accent { background-color: var(--color-accent); }
        .override { --color-accent: rgb(220, 38, 38); }
        .invisible { visibility: hidden; }
        .disabled\\:pointer-events-none:disabled { pointer-events: none; }
        .disabled\\:opacity-50:disabled { opacity: 0.5; }
        .focus\\:bg-red:focus { background-color: red; }
      </style></head><body>
        <div id="wrap">
          <fieldset id="fs">
            <legend><button id="legend-btn" class="disabled:pointer-events-none">In legend</button></legend>
            <button id="btn" class="w-[240px] sm:p-4 !font-bold -translate-x-1/2 text-sm bg-accent disabled:pointer-events-none disabled:opacity-50 focus:bg-red">Go</button>
          </fieldset>
        </div>
      </body></html>`,
    });
    const { document: doc } = win;
    const wrap = doc.getElementById("wrap")!;
    const fs = doc.getElementById("fs")!;
    const btn = doc.getElementById("btn")!;
    const legendBtn = doc.getElementById("legend-btn")!;

    // Escaped classes, var()/calc(), and font-size rem fast paths
    const cs = win.getComputedStyle(btn);
    expect(cs.width).toBe("240px");
    expect(cs.paddingLeft).toBe("calc(0.25rem * 4)");
    expect(cs.fontWeight).toBe("700");
    expect(cs.fontSize).toBe("14px");
    expect(cs.backgroundColor).toBe("rgb(37, 99, 235)");
    expect(cs.pointerEvents).toBe("auto");
    expect(cs.opacity).toBe("0.9");
    expect(cs.visibility).toBe("visible");

    // Ancestor custom property override beats :root cached value
    wrap.classList.add("override");
    expect(cs.backgroundColor).toBe("rgb(220, 38, 38)");

    // Visibility ancestor memo invalidates when an ancestor becomes invisible and recovers when removed
    expect(win.getComputedStyle(legendBtn).visibility).toBe("visible");
    wrap.classList.add("invisible");
    expect(cs.visibility).toBe("hidden");
    expect(win.getComputedStyle(legendBtn).visibility).toBe("hidden");
    wrap.classList.remove("invisible");
    expect(cs.visibility).toBe("visible");

    // Dynamic disabled fieldset flips :disabled pointer-events and opacity (excluding first legend)
    fs.setAttribute("disabled", "");
    expect(cs.pointerEvents).toBe("none");
    expect(cs.opacity).toBe("0.5");
    expect(win.getComputedStyle(legendBtn).pointerEvents).toBe("auto");

    // Volatile :focus rule still updates live without DOM mutations
    fs.removeAttribute("disabled");
    expect(cs.pointerEvents).toBe("auto");
    (btn as unknown as { focus(): void }).focus();
    expect(cs.backgroundColor).toBe("red");

    // Adopted disabled fieldset sets $disabledFieldsetSeen on the destination document
    const win2 = createWindow({
      html: `<!doctype html><html><head><style>.disabled\\:pointer-events-none:disabled { pointer-events: none; }</style></head><body></body></html>`,
    });
    fs.setAttribute("disabled", "");
    const adopted = win2.document.adoptNode(fs);
    win2.document.body!.appendChild(adopted);
    const adoptedBtn = win2.document.getElementById("btn")!;
    expect(win2.getComputedStyle(adoptedBtn).pointerEvents).toBe("none");
    win2.close();
    win.close();
  });

  test("inline styles without display/all/content-visibility keep display and checkVisibility off StyleRecord", () => {
    const win: any = createWindow({
      html: `<!doctype html><html><head></head><body>
        <div id="wrap" style="color: red; --x: 1px; transform: translateX(4px)">
          <button id="btn" style="width: 10px">b</button>
        </div>
        <div id="all" style="all: initial"></div>
      </body></html>`,
    });
    onTestFinished(() => win.close());
    const doc = win.document;
    const wrap = doc.getElementById("wrap");
    const btn = doc.getElementById("btn");
    const hasRecord = (el: any) => (el[$impl].cache?.style ?? null) !== null;

    expect(isDisplayNone(wrap[$impl])).toBe(false);
    expect(computedDisplay(btn[$impl])).toBe("inline-block");
    expect(btn.checkVisibility()).toBe(true);
    expect([hasRecord(wrap), hasRecord(btn)]).toEqual([false, false]);

    // Mutations that add display or content-visibility take effect immediately.
    wrap.style.contentVisibility = "hidden";
    expect(btn.checkVisibility()).toBe(false);
    expect(hasRecord(wrap)).toBe(false);
    wrap.style.contentVisibility = "var(--cv, hidden)";
    expect(btn.checkVisibility()).toBe(false);
    expect(hasRecord(wrap)).toBe(true);
    wrap.style.removeProperty("content-visibility");
    expect(btn.checkVisibility()).toBe(true);

    // Inline `all` still falls back to StyleRecord.
    const allEl = doc.getElementById("all");
    expect(isDisplayNone(allEl[$impl])).toBe(false);
    expect(hasRecord(allEl)).toBe(true);
  });

  test("inline styles without display still take display shortcuts under author sheets and normalize var() values", () => {
    const win: any = createWindow({
      html: `<!doctype html><html><head><style>
        .f { display: flex }
        .v { display: var(--d) }
        .never { display: none }
      </style></head><body>
        <div id="flex" class="f" style="color: red"></div>
        <div id="upper" class="v" style="--d: NONE"><button id="ub">b</button></div>
        <div id="multi" class="v" style="--d: Block flow"></div>
      </body></html>`,
    });
    onTestFinished(() => win.close());
    const doc = win.document;
    const flex = doc.getElementById("flex");
    const upper = doc.getElementById("upper");
    const multi = doc.getElementById("multi");

    // Single-match keyword rule with inline style lacking display builds no StyleRecord.
    expect(computedDisplay(flex[$impl])).toBe("flex");
    expect(isDisplayNone(flex[$impl])).toBe(false);
    expect(flex[$impl].cache?.style ?? null).toBeNull();

    // var() values are normalized (ASCII case-insensitive + short display serialization).
    expect(isDisplayNone(upper[$impl])).toBe(true);
    expect(doc.getElementById("ub").checkVisibility()).toBe(false);
    expect(computedDisplay(multi[$impl])).toBe("block");

    // Updating the custom property updates display.
    upper.style.setProperty("--d", "block");
    expect(isDisplayNone(upper[$impl])).toBe(false);
    expect(doc.getElementById("ub").checkVisibility()).toBe(true);
  });

  test.each(["flex", "none"])("a nested style read preserves the outer ancestor filter for display: %s", (display) => {
    const win = createWindow();
    onTestFinished(() => win.close());
    const doc = win.document;
    doc.head!.innerHTML = `<style>
      .outer video:paused { display: none }
      .outer video { display: ${display} }
      .other video, .missing video { display: none }
      .inner span { display: grid }
      .other span, .missing span { display: none }
    </style>`;
    doc.body!.innerHTML = '<section class="outer"><video></video></section><aside class="inner"><span></span></aside>';
    const video = doc.querySelector("video")!;
    const span = doc.querySelector("span")!;
    Object.defineProperty(video, "paused", {
      get() {
        expect(win.getComputedStyle(span).display).toBe("grid");
        return false;
      },
    });
    if (display === "none") expect(isDisplayNone(video[$impl])).toBe(true);
    else expect(computedDisplay(video[$impl])).toBe("flex");
  });
});
