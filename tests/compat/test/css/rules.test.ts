/**
 * Style sheet rules: @keyframes names, removing @namespace rules, the properties @page and
 * keyframe blocks accept, @page descriptor grammars, and MediaQueryList.media — differential
 * against jsdom.
 *
 * Specs:
 *   - CSS Animations 1, <keyframes-name>: https://drafts.csswg.org/css-animations-1/#typedef-keyframes-name
 *   - CSS Animations 1, CSSKeyframesRule.name: https://drafts.csswg.org/css-animations-1/#dom-csskeyframesrule-name
 *   - CSS Animations 1, declarations in keyframes: https://drafts.csswg.org/css-animations-1/#keyframes
 *   - CSSOM, remove a CSS rule: https://drafts.csswg.org/cssom/#remove-a-css-rule
 *   - CSS Paged Media 3, page properties: https://drafts.csswg.org/css-page-3/#page-property-list
 *   - CSS Paged Media 3, size: https://drafts.csswg.org/css-page-3/#page-size-prop
 *   - CSS Paged Media 3, page-orientation: https://drafts.csswg.org/css-page-3/#page-orientation-prop
 *   - CSSOM, CSSPageDescriptors: https://drafts.csswg.org/cssom/#csspagedescriptors
 *   - CSSOM View, matchMedia(): https://drafts.csswg.org/cssom-view/#dom-window-matchmedia
 *   - CSSOM, serialize a media query list: https://drafts.csswg.org/cssom/#serialize-a-media-query-list
 *   - CSS Conditional 3, matches: https://drafts.csswg.org/css-conditional-3/#dom-cssmediarule-matches,
 *     https://drafts.csswg.org/css-conditional-3/#dom-csssupportsrule-matches
 */
import { describe } from "vitest";
import { differential, type AnyWindow } from "../../src/harness.ts";

function sheet(w: AnyWindow, css: string): AnyWindow {
  const style = w.document.createElement("style");
  style.textContent = css;
  w.document.head.appendChild(style);
  return style.sheet;
}

// oxfmt-ignore
const KEYFRAMES_NAMES: string[] = ['"abcd"', "abcd", '"initial"', '"none"', '"default"', '"a b"', '"\\61 bc"', '"1a"', "initial", "none"];

describe("@keyframes names — https://drafts.csswg.org/css-animations-1/#typedef-keyframes-name", () => {
  describe.each(KEYFRAMES_NAMES)("@keyframes %s", (name) => {
    differential("name and cssText", (w) =>
      [...sheet(w, `@keyframes ${name} { }`).cssRules].map((r) => [r.name, r.cssText]),
    );
  });
});

describe("removing @namespace rules — https://drafts.csswg.org/cssom/#remove-a-css-rule", () => {
  differential("deleteRule throws InvalidStateError while other rules exist", (w) => {
    const s = sheet(w, "@namespace a url(a); @namespace b url(b); div { color: red }");
    const out: unknown[] = [];
    try {
      s.deleteRule(0);
      out.push("deleted");
    } catch (e) {
      out.push((e as Error).name);
    }
    s.deleteRule(2);
    s.deleteRule(0);
    out.push([...s.cssRules].map((r) => r.cssText));
    return out;
  });
});

describe("@page and keyframe declarations — https://drafts.csswg.org/css-page-3/#page-property-list, https://drafts.csswg.org/css-animations-1/#keyframes", () => {
  differential("parsing drops properties the block does not accept", (w) => {
    const rules = sheet(
      w,
      "@page { margin-top: 1px; transform: none; float: left; color: red; --x: 1; size: a4 } " +
        "@keyframes k { from { margin-top: 1px; animation-name: none; animation-timing-function: ease; color: red !important } }",
    ).cssRules;
    return [rules[0].style.cssText, rules[1].cssRules[0].style.cssText];
  });

  differential("setProperty and cssText ignore properties the block does not accept", (w) => {
    const rules = sheet(w, "@page { margin-top: 1px } @keyframes k { from { margin-top: 1px } }").cssRules;
    const page = rules[0].style;
    const frame = rules[1].cssRules[0].style;
    page.setProperty("transform", "scale(1)");
    frame.setProperty("animation-name", "none");
    frame.setProperty("color", "red", "important");
    const set = [page.cssText, frame.cssText];
    page.cssText = "margin-bottom: 10px; transform: scale(1)";
    frame.cssText = "margin-bottom: 10px; animation-delay: 1s; -webkit-animation-name: x";
    return [set, page.cssText, page.length, frame.cssText, frame.length];
  });

  differential("CSSPageDescriptors has the margin descriptors as own accessors", (w) => {
    const style = sheet(w, "@page { margin: 1em 24px 2in 101.5mm }").cssRules[0].style;
    const proto = Object.getPrototypeOf(style);
    const own = ["margin", "marginTop", "margin-left", "size", "pageOrientation"].map((n) => Object.hasOwn(proto, n));
    style.marginLeft = "99px";
    const left = [style["margin-left"], style.marginLeft];
    style["margin-top"] = "216px";
    return [own, left, style.marginTop, style.cssText];
  });
});

// oxfmt-ignore
const PAGE_VALUES: [string, string[]][] = [
  ["size", ["a4", "JIS-B5 landscape", "landscape a4", "portrait", "10px 20px", "216mm", "-1px", "auto", "a4 a5", "1px auto", "bogus"]],
  ["page-orientation", ["upright", "ROTATE-LEFT", "rotate-right", "bogus", "upright upright"]],
  ["marks", ["none", "crop", "cross crop", "crop crop", "bogus"]],
  ["bleed", ["auto", "6pt", "-2px", "bogus"]],
];

describe("@page descriptor grammars — https://drafts.csswg.org/css-page-3/#page-size-prop", () => {
  describe.each(PAGE_VALUES)("@page %s", (descriptor, values) => {
    differential("parsing keeps a valid value, serialized, and drops an invalid one", (w) =>
      values.map((v) => sheet(w, `@page { ${descriptor}: ${v} }`).cssRules[0].cssText),
    );
  });

  differential("the size and pageOrientation setters ignore an invalid value", (w) => {
    const style = sheet(w, "@page { size: 216mm }").cssRules[0].style;
    style.size = "portrait";
    style.size = "notarealsize";
    style.pageOrientation = "rotate-left";
    style.pageOrientation = "schmotate-schmeft";
    return [style.size, style.pageOrientation, style.getPropertyValue("page-orientation")];
  });
});

// oxfmt-ignore
const MEDIA: string[] = ["::", "all", "ALL and (color)", "screen and (min-width:100px)", "(min-width: 1px), bogus", "not all", "", "(max-width: 1px) and (color)", "all and (color)"];

describe("matchMedia — https://drafts.csswg.org/cssom-view/#dom-window-matchmedia", () => {
  describe.each(MEDIA)("matchMedia(%j)", (query) => {
    differential("media is the serialized media query list", (w) => w.matchMedia(query).media);
  });
});

describe("conditional rule matches — https://drafts.csswg.org/css-conditional-3/#dom-cssmediarule-matches", () => {
  differential("@media and @supports rules report whether their condition holds", (w) => {
    const rules = sheet(
      w,
      "@media all { a {} } @media print { a {} } @media (min-width: 1px) { a {} } @supports (color: red) { a {} } @supports (nonsense: 1) { a {} }",
    ).cssRules;
    return Array.from(rules, (r: AnyWindow) => r.matches);
  });

  differential("a rule removed from its sheet does not match", (w) => {
    const s = sheet(w, "@media all { a {} }");
    const rule = s.cssRules[0];
    s.deleteRule(0);
    return rule.matches;
  });
});
