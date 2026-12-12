// Element interface lookup: (namespace, localName) → wrapper class.
// https://html.spec.whatwg.org/#elements-in-the-dom
// https://html.spec.whatwg.org/#element-interfaces (the element index)
//
// - HTML namespace: the table below (plus the forms area's `formElementClasses`); names not in
//   it are HTMLElement when they are valid custom element names, HTMLUnknownElement otherwise.
// - SVG namespace: svgElements, SVGElement for the rest.
// - MathML namespace: MathMLElement.
// - Anything else: Element.
//
// This module installs itself into nodes/create.ts when evaluated (see the note there), and
// wires the html area into the window (customElements).

import { HTML_NS, MATHML_NS, SVG_NS } from "../nodes/constants.ts";
import type { Document } from "../nodes/Document.ts";
import { Element } from "../nodes/Element.ts";
import { setElementClassLookup, setHtmlTagFactory, type ElementConstructor } from "../nodes/create.ts";
import { T, tagId, TAG_COUNT } from "../nodes/tags.ts";
import { HTMLElement } from "./HTMLElement.ts";
import * as E from "./elements.ts";
import { HTMLAnchorElement, HTMLAreaElement } from "./anchor.ts";
import { HTMLAudioElement, HTMLMediaElement, HTMLVideoElement } from "./media.ts";
import { HTMLDetailsElement, HTMLDialogElement, HTMLSummaryElement } from "./interactive.ts";
import { HTMLTemplateElement } from "./template.ts";
import { HTMLSlotElement } from "./slot.ts";
import { HTMLLinkElement, HTMLScriptElement, HTMLStyleElement, HTMLTitleElement } from "./resources.ts";
import {
  SVGElement,
  SVGGeometryElement,
  SVGGradientElement,
  SVGGraphicsElement,
  SVGTextContentElement,
  SVGTextPositioningElement,
  svgElements,
} from "./SVGElement.ts";
import { MathMLElement } from "./MathMLElement.ts";
import {
  formElementClasses,
  HTMLButtonElement,
  HTMLFormElement,
  HTMLInputElement,
  HTMLLabelElement,
  HTMLOptionElement,
  HTMLSelectElement,
  HTMLTextAreaElement,
} from "./forms/index.ts";
import { installCommandInvoker, installPopoverInvoker } from "./invokers.ts";
import {
  closeCustomElementRegistry,
  customElementRegistryFor,
  isValidCustomElementName,
  type CustomElementRegistry,
} from "./custom-elements.ts";
import { windowHooks } from "../window/hooks.ts";

type Ctor = ElementConstructor;

const html = new Map<string, Ctor>([
  ["a", HTMLAnchorElement],
  ["area", HTMLAreaElement],
  ["audio", HTMLAudioElement],
  ["base", E.HTMLBaseElement],
  ["blockquote", E.HTMLQuoteElement],
  ["q", E.HTMLQuoteElement],
  ["body", E.HTMLBodyElement],
  ["br", E.HTMLBRElement],
  ["canvas", E.HTMLCanvasElement],
  ["caption", E.HTMLTableCaptionElement],
  ["col", E.HTMLTableColElement],
  ["colgroup", E.HTMLTableColElement],
  ["data", E.HTMLDataElement],
  ["del", E.HTMLModElement],
  ["ins", E.HTMLModElement],
  ["details", HTMLDetailsElement],
  ["dialog", HTMLDialogElement],
  ["div", E.HTMLDivElement],
  ["dl", E.HTMLDListElement],
  ["embed", E.HTMLEmbedElement],
  ["h1", E.HTMLHeadingElement],
  ["h2", E.HTMLHeadingElement],
  ["h3", E.HTMLHeadingElement],
  ["h4", E.HTMLHeadingElement],
  ["h5", E.HTMLHeadingElement],
  ["h6", E.HTMLHeadingElement],
  ["head", E.HTMLHeadElement],
  ["hr", E.HTMLHRElement],
  ["html", E.HTMLHtmlElement],
  ["iframe", E.HTMLIFrameElement],
  ["img", E.HTMLImageElement],
  ["li", E.HTMLLIElement],
  ["link", HTMLLinkElement],
  ["map", E.HTMLMapElement],
  ["menu", E.HTMLMenuElement],
  ["meta", E.HTMLMetaElement],
  ["object", E.HTMLObjectElement],
  ["ol", E.HTMLOListElement],
  ["p", E.HTMLParagraphElement],
  ["param", E.HTMLParamElement],
  ["picture", E.HTMLPictureElement],
  ["pre", E.HTMLPreElement],
  ["listing", E.HTMLPreElement],
  ["xmp", E.HTMLPreElement],
  ["script", HTMLScriptElement],
  ["slot", HTMLSlotElement],
  ["source", E.HTMLSourceElement],
  ["span", E.HTMLSpanElement],
  ["style", HTMLStyleElement],
  ["table", E.HTMLTableElement],
  ["tbody", E.HTMLTableSectionElement],
  ["thead", E.HTMLTableSectionElement],
  ["tfoot", E.HTMLTableSectionElement],
  ["td", E.HTMLTableCellElement],
  ["th", E.HTMLTableCellElement],
  ["template", HTMLTemplateElement],
  ["time", E.HTMLTimeElement],
  ["title", HTMLTitleElement],
  ["tr", E.HTMLTableRowElement],
  ["track", E.HTMLTrackElement],
  ["ul", E.HTMLUListElement],
  ["video", HTMLVideoElement],
  ["dir", E.HTMLDirectoryElement],
  ["font", E.HTMLFontElement],
  ["frame", E.HTMLFrameElement],
  ["frameset", E.HTMLFrameSetElement],
  ["marquee", E.HTMLMarqueeElement],
  ["summary", HTMLSummaryElement],
]);

// Elements whose interface is HTMLElement itself.
// oxfmt-ignore
for (const name of [
  "abbr", "address", "article", "aside", "b", "bdi", "bdo", "cite", "code", "dd", "dfn", "dt", "em",
  "figcaption", "figure", "footer", "header", "hgroup", "i", "kbd", "main", "mark", "nav", "noscript",
  "rp", "rt", "ruby", "s", "samp", "search", "section", "small", "strong", "sub", "sup", "u", "var",
  "wbr", "acronym", "basefont", "big", "center", "nobr", "noembed", "noframes", "plaintext", "rb",
  "rtc", "strike", "tt", "selectedcontent",
]) {
  html.set(name, HTMLElement);
}

// Form elements (owned by src/html/forms) override anything above.
for (const [name, C] of formElementClasses) html.set(name, C);

// Invoker attributes on form controls (https://html.spec.whatwg.org/#popoverinvokerelement).
installPopoverInvoker(html.get("button")!);
installPopoverInvoker(html.get("input")!);
installCommandInvoker(html.get("button")!);

/** https://html.spec.whatwg.org/#element-interface */
export function elementClassFor(localName: string, ns: string | null): Ctor {
  if (ns === HTML_NS) {
    const C = html.get(localName);
    if (C !== undefined) return C;
    return localName.includes("-") && isValidCustomElementName(localName) ? HTMLElement : E.HTMLUnknownElement;
  }
  if (ns === SVG_NS) return (svgElements.get(localName) as Ctor | undefined) ?? SVGElement;
  if (ns === MATHML_NS) return MathMLElement;
  return Element;
}

const htmlByTag: (Ctor | undefined)[] = new Array(TAG_COUNT);
for (const [name, C] of html) {
  const id = tagId(name);
  if (id !== 0) htmlByTag[id] = C;
}

// Keep the common constructors at individual call sites and split the switch so
// TurboFan can inline the factory itself as well as the constructors it sees.
function createHtmlByTag(doc: Document, localName: string, tag: number): Element {
  switch (tag) {
    case T.div:
      return new E.HTMLDivElement(doc, localName, HTML_NS, null);
    case T.span:
      return new E.HTMLSpanElement(doc, localName, HTML_NS, null);
    case T.button:
      return new HTMLButtonElement(doc, localName, HTML_NS, null);
    case T.input:
      return new HTMLInputElement(doc, localName, HTML_NS, null);
    case T.label:
      return new HTMLLabelElement(doc, localName, HTML_NS, null);
    case T.tr:
      return new E.HTMLTableRowElement(doc, localName, HTML_NS, null);
    case T.td:
    case T.th:
      return new E.HTMLTableCellElement(doc, localName, HTML_NS, null);
    default:
      return createOtherHtmlByTag(doc, localName, tag);
  }
}

function createOtherHtmlByTag(doc: Document, localName: string, tag: number): Element {
  switch (tag) {
    case T.form:
      return new HTMLFormElement(doc, localName, HTML_NS, null);
    case T.select:
      return new HTMLSelectElement(doc, localName, HTML_NS, null);
    case T.option:
      return new HTMLOptionElement(doc, localName, HTML_NS, null);
    case T.textarea:
      return new HTMLTextAreaElement(doc, localName, HTML_NS, null);
    case T.p:
      return new E.HTMLParagraphElement(doc, localName, HTML_NS, null);
    case T.a:
      return new HTMLAnchorElement(doc, localName, HTML_NS, null);
    case T.li:
      return new E.HTMLLIElement(doc, localName, HTML_NS, null);
    case T.ul:
      return new E.HTMLUListElement(doc, localName, HTML_NS, null);
    case T.img:
      return new E.HTMLImageElement(doc, localName, HTML_NS, null);
    case T.br:
      return new E.HTMLBRElement(doc, localName, HTML_NS, null);
    default:
      return createFromRegistry(doc, localName, tag);
  }
}

function createFromRegistry(doc: Document, localName: string, tag: number): Element {
  const Ctor = htmlByTag[tag] ?? E.HTMLUnknownElement;
  if (Ctor === HTMLElement) return new HTMLElement(doc, localName, HTML_NS, null);
  if (Ctor === E.HTMLHeadingElement) return new E.HTMLHeadingElement(doc, localName, HTML_NS, null);
  return new Ctor(doc, localName, HTML_NS, null);
}

setElementClassLookup(elementClassFor, svgElements);
setHtmlTagFactory(createHtmlByTag);

// --- interface queries for the custom element constructor steps -----------------------------

let builtins: Set<Function> | null = null;

/** Whether `C` is one of the HTML element interfaces in the table (or HTMLElement/HTMLUnknownElement). */
export function isBuiltinInterface(C: Function): boolean {
  if (builtins === null) {
    builtins = new Set<Function>([HTMLElement, E.HTMLUnknownElement, HTMLMediaElement]);
    for (const c of html.values()) builtins.add(c);
  }
  return builtins.has(C);
}

/** Local names whose element interface is `C` (https://html.spec.whatwg.org/#html-element-constructors step 5). */
export function localNamesForInterface(C: Function): string[] {
  const out: string[] = [];
  for (const [name, c] of html) if (c === C) out.push(name);
  return out;
}

// --- integration with other areas -----------------------------------------------------------

windowHooks.createCustomElementRegistry = (window) => customElementRegistryFor(window);
windowHooks.closeCustomElementRegistry = (registry) => closeCustomElementRegistry(registry as CustomElementRegistry);

// --- class strings ([object HTMLDivElement]) -------------------------------------------------
// https://webidl.spec.whatwg.org/#dfn-class-string

function setClassString(C: Function): void {
  const proto = (C as { prototype: object }).prototype;
  if (!Object.hasOwn(proto, Symbol.toStringTag)) {
    Object.defineProperty(proto, Symbol.toStringTag, { value: C.name, configurable: true });
  }
}

for (const C of [
  HTMLElement,
  E.HTMLUnknownElement,
  HTMLMediaElement,
  SVGElement,
  MathMLElement,
  ...html.values(),
  ...svgElements.values(),
]) {
  if (C.name !== "HTMLElement" || C === HTMLElement) setClassString(C);
}
for (const C of [
  SVGGraphicsElement,
  SVGGeometryElement,
  SVGTextContentElement,
  SVGTextPositioningElement,
  SVGGradientElement,
])
  setClassString(C);
