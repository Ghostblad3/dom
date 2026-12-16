// Accessible name and description computation.
//
// Spec: https://w3c.github.io/accname/#computation-steps (as implemented by
// dom-accessibility-api@0.5.16 / 0.6.3 — the observable behavior Testing Library and
// jest-dom users' tests assert, including its documented deviations from the spec).
// Ported from https://github.com/eps1lon/dom-accessibility-api/blob/main/sources/accessible-name-and-description.ts
// (MIT, Sebastian Silbermann) onto NodeImpl.
//
// Related:
//   https://w3c.github.io/html-aam/#accessible-name-computations-by-html-element
//   https://www.w3.org/TR/svg-aam-1.0/#mapping_additional_nd

import {
  COMMENT_NODE,
  ELEMENT_NODE,
  F_ARIA_ATTRS,
  F_HIDDEN_OR_POPOVER,
  F_ROLE_ATTR,
  HTML_NS,
  SVG_NS,
  TEXT_NODE,
  T,
  ariaAttr,
  assignedNodes,
  attr,
  nextInTree,
  nodeCache,
  tagId,
  type AttrRecord,
  type NodeCache,
  type NodeImpl,
} from "@ctrl/dom/internal";
import type { Element } from "@ctrl/dom";
import { isRegExpWhitespace } from "../text-whitespace.ts";
import { daaGetRole, anyTag, type Flavor } from "./role.ts";
import { controlValue, inputType, isLabelable, labelsOf, selectedOptions } from "./forms.ts";
import { queryIdRefs, textContent } from "./tree.ts";
import { isDisplayInline, isDisplayNone, isVisibilityHidden, pseudoText } from "./style.ts";
import { $styleVersion, $version, getComputedStyleOverride } from "@ctrl/dom/internal";

/** Minimal CSSStyleDeclaration shape read from a user-supplied `getComputedStyle`. */
export interface StyleLike {
  getPropertyValue(property: string): string;
  display?: string;
  visibility?: string;
  content?: string;
}
export type GetComputedStyle = (element: Element, pseudoElement?: string) => StyleLike;

/** dom-accessibility-api's `ComputeTextAlternativeOptions`. */
export interface ComputeTextAlternativeOptions {
  compute?: "description" | "name";
  /** Set to true if getComputedStyle supports the second (pseudo-element) argument. */
  computedStyleSupportsPseudoElements?: boolean;
  /** Mock `window.getComputedStyle`. Needs `content`, `display` and `visibility`. */
  getComputedStyle?: GetComputedStyle;
  /** Include hidden elements (skips step 2A). */
  hidden?: boolean;
}

const COMPUTE_NAME = 0;
const COMPUTE_DESCRIPTION = 1;

type Consulted = NodeImpl | AttrRecord;

// Most names visit only a control, a label and its text. Set.clear() allocates a new
// backing store each time. Reuse a short list and switch to a Set for larger subtrees.
class ConsultedNodes {
  private readonly nodes: Consulted[] = [];
  private large: Set<Consulted> | null = null;

  has(node: Consulted): boolean {
    return this.large === null ? this.nodes.includes(node) : this.large.has(node);
  }

  add(node: Consulted): void {
    if (this.large !== null) this.large.add(node);
    else if (this.nodes.length < 8) this.nodes.push(node);
    else this.large = new Set(this.nodes).add(node);
  }

  clear(): void {
    while (this.nodes.length) this.nodes.pop();
    this.large = null;
  }
}

/** Per-computation state (one per top-level call). */
class Ctx {
  readonly consulted = new ConsultedNodes();
  compute!: number;
  hidden!: boolean;
  pseudo!: boolean;
  gcs!: GetComputedStyle | null;
  flavor!: Flavor;
  /** Set when a dynamic form-control state (value, selectedness) was read: the result must not be cached. */
  usedState!: boolean;
  constructor(compute: number, options: ComputeTextAlternativeOptions | undefined, flavor: Flavor) {
    this.reset(compute, options, flavor);
  }

  reset(compute: number, options: ComputeTextAlternativeOptions | undefined, flavor: Flavor): void {
    this.compute = compute;
    const gcs = options?.getComputedStyle;
    this.gcs = typeof gcs === "function" ? gcs : null;
    this.pseudo = options?.computedStyleSupportsPseudoElements ?? this.gcs !== null;
    this.hidden = options?.hidden ?? false;
    this.flavor = flavor;
    this.usedState = false;
  }
}

// Single reusable computation context (avoids allocating a Ctx + Set on every name check).
// Always cleared in `releaseCtx` (try/finally) so module state never retains a node or callback.
const sharedCtx = new Ctx(COMPUTE_NAME, undefined, 5);
let sharedCtxInUse = false;

function acquireCtx(compute: number, options: ComputeTextAlternativeOptions | undefined, flavor: Flavor): Ctx {
  if (!sharedCtxInUse) {
    sharedCtxInUse = true;
    sharedCtx.reset(compute, options, flavor);
    return sharedCtx;
  }
  return new Ctx(compute, options, flavor);
}

function releaseCtx(ctx: Ctx): void {
  if (ctx === sharedCtx) {
    ctx.consulted.clear();
    ctx.gcs = null;
    sharedCtxInUse = false;
  }
}

// --- role helpers (dom-accessibility-api's hasAnyConcreteRoles) ---------------------------

/** 2E: https://w3c.github.io/accname/#step2E — button, combobox, listbox, textbox, range. */
function isControl(role: string | null): boolean {
  switch (role) {
    case "button":
    case "combobox":
    case "listbox":
    case "textbox":
      return true;
    default:
      return isRange(role);
  }
}

function isRange(role: string | null): boolean {
  switch (role) {
    case "meter":
    case "progressbar":
    case "scrollbar":
    case "slider":
    case "spinbutton":
      return true;
    default:
      return false;
  }
}

/** https://w3c.github.io/aria/#namefromcontent (dom-accessibility-api's list). */
function allowsNameFromContent(role: string | null): boolean {
  switch (role) {
    case "button":
    case "cell":
    case "checkbox":
    case "columnheader":
    case "gridcell":
    case "heading":
    case "label":
    case "legend":
    case "link":
    case "menuitem":
    case "menuitemcheckbox":
    case "menuitemradio":
    case "option":
    case "radio":
    case "row":
    case "rowheader":
    case "switch":
    case "tab":
    case "tooltip":
    case "treeitem":
      return true;
    default:
      return false;
  }
}

// --- style access ----------------------------------------------------------------------

function wrapperOf(n: NodeImpl): Element {
  return n.node as unknown as Element;
}

/** dom-accessibility-api isHidden (2A). */
function isHidden(ctx: Ctx, n: NodeImpl): boolean {
  if (n.type !== ELEMENT_NODE) return false;
  if (((n.flags & F_HIDDEN_OR_POPOVER) !== 0 && attr(n, "hidden") !== null) || ariaAttr(n, "aria-hidden") === "true")
    return true;
  const gcs = ctx.gcs;
  if (gcs !== null) {
    const style = gcs(wrapperOf(n));
    return style.getPropertyValue("display") === "none" || style.getPropertyValue("visibility") === "hidden";
  }
  return isDisplayNone(n) || isVisibilityHidden(n);
}

function displayIsInline(ctx: Ctx, n: NodeImpl): boolean {
  const gcs = ctx.gcs;
  if (gcs !== null) return gcs(wrapperOf(n)).getPropertyValue("display") === "inline";
  return isDisplayInline(n);
}

/** getTextualContent(getComputedStyle(node, pseudo)) */
function pseudoContent(ctx: Ctx, n: NodeImpl, pseudo: "::before" | "::after"): string {
  const gcs = ctx.gcs;
  if (gcs !== null) {
    const content = gcs(wrapperOf(n), pseudo).getPropertyValue("content");
    if (/^["'].*["']$/.test(content)) return content.slice(1, -1);
    return "";
  }
  return pseudoText(n, pseudo);
}

// --- element kinds (dom-accessibility-api checks localName regardless of namespace) -------

function isLocal(n: NodeImpl, tag: number): boolean {
  return n.type === ELEMENT_NODE && anyTag(n) === tag;
}

/** `input.type` for HTML inputs; "" for other elements (their `type` is undefined). */
function htmlInputType(n: NodeImpl): string {
  return n.ns === HTML_NS && n.tag === T.input ? inputType(n) : "";
}

function findAttr(n: NodeImpl, name: string): AttrRecord | null {
  const attrs = n.attrs;
  if (attrs === null) return null;
  for (let i = 0; i < attrs.length; i++) {
    const a = attrs[i];
    if ((a.rare === null ? a.localName : a.rare.name) === name) return a;
  }
  return null;
}

/** useAttribute: a non-blank attribute that has not been consulted yet. */
function useAttribute(ctx: Ctx, n: NodeImpl, name: string): string | null {
  const a = findAttr(n, name);
  if (a !== null && !ctx.consulted.has(a) && a.value.trim() !== "") {
    ctx.consulted.add(a);
    return a.value;
  }
  return null;
}

// --- the computation ---------------------------------------------------------------------

/**
 * Whether an SVG subtree computes to "" in a name-from-content recursion, whether or not it is
 * hidden: SVG elements and comments only, no text, no `aria-*` or `role` attribute (labels,
 * references, roles with values), no local name shared with an HTML element other than `svg`
 * (`title` gives the svg its name, `a` is a link, `image`, `style`...), and no `id`, so no idref
 * can visit one of its elements again, where the consulted set would matter.
 */
function isSilentSvg(root: NodeImpl): boolean {
  for (let n: NodeImpl | null = root; n !== null; n = nextInTree(n, root)) {
    if (n.type === ELEMENT_NODE) {
      if (n.ns !== SVG_NS || (n.flags & (F_ARIA_ATTRS | F_ROLE_ATTR)) !== 0) return false;
      const tag = tagId(n.name);
      // `NodeImpl.id` mirrors the id attribute; an empty id matches no idref.
      if ((tag !== 0 && tag !== T.svg) || n.id !== "") return false;
    } else if (n.type !== COMMENT_NODE) {
      return false;
    }
  }
  return true;
}

/** 2F.i: name from content (plus aria-owns, slots and CSS generated content). */
function computeMiscTextAlternative(ctx: Ctx, node: NodeImpl, isEmbeddedInLabel: boolean): string {
  let accumulatedText = "";
  const isEl = node.type === ELEMENT_NODE;
  if (isEl && ctx.pseudo) {
    accumulatedText = `${pseudoContent(ctx, node, "::before")} ${accumulatedText}`;
  }

  if (isEl && anyTag(node) === T.slot) {
    // https://html.spec.whatwg.org/multipage/scripting.html#dom-slot-assignednodes
    const assigned = slotAssignedNodes(node);
    if (assigned !== null && assigned.length > 0) {
      for (let i = 0; i < assigned.length; i++) accumulatedText += childText(ctx, assigned[i], isEmbeddedInLabel);
    } else {
      for (let c = node.first; c !== null; c = c.next) accumulatedText += childText(ctx, c, isEmbeddedInLabel);
    }
  } else {
    for (let c = node.first; c !== null; c = c.next) accumulatedText += childText(ctx, c, isEmbeddedInLabel);
    // FIXME (upstream): including aria-owns is not defined in the spec but required by WPT.
    if (isEl) {
      const owns = ariaAttr(node, "aria-owns");
      if (owns !== null) {
        const owned = queryIdRefs(node, owns, []);
        for (let i = 0; i < owned.length; i++) accumulatedText += childText(ctx, owned[i], isEmbeddedInLabel);
      }
    }
  }

  if (isEl && ctx.pseudo) {
    accumulatedText = `${accumulatedText} ${pseudoContent(ctx, node, "::after")}`;
  }
  return accumulatedText.trim();
}

function childText(ctx: Ctx, child: NodeImpl, isEmbeddedInLabel: boolean): string {
  if (child.type === TEXT_NODE) {
    const consulted = ctx.consulted;
    if (consulted.has(child)) return "";
    consulted.add(child);
    return child.data;
  }
  const result = computeTextAlternative(ctx, child, isEmbeddedInLabel, false, true);
  // TODO (upstream): unclear why display affects the delimiter, see https://github.com/w3c/accname/issues/3
  if (child.type === ELEMENT_NODE && !displayIsInline(ctx, child)) return ` ${result} `;
  return result;
}

function slotAssignedNodes(slot: NodeImpl): NodeImpl[] | null {
  return slot.ns === HTML_NS && slot.tag === T.slot ? assignedNodes(slot, false) : null;
}

function computeTooltipAttributeValue(ctx: Ctx, n: NodeImpl): string | null {
  if (n.type !== ELEMENT_NODE) return null;
  return useAttribute(ctx, n, "title");
}

/** 2D: native host-language text alternatives (html-aam, svg-aam). */
function computeElementTextAlternative(ctx: Ctx, node: NodeImpl, role: string | null): string | null {
  if (node.type !== ELEMENT_NODE) return null;
  const tag = anyTag(node);

  if (tag === T.fieldset) {
    // https://w3c.github.io/html-aam/#fieldset-and-legend-elements
    ctx.consulted.add(node);
    for (let c = node.first; c !== null; c = c.next) {
      if (isLocal(c, T.legend)) return computeTextAlternative(ctx, c, false, false, false);
    }
  } else if (tag === T.table) {
    // https://w3c.github.io/html-aam/#table-element
    ctx.consulted.add(node);
    for (let c = node.first; c !== null; c = c.next) {
      if (isLocal(c, T.caption)) return computeTextAlternative(ctx, c, false, false, false);
    }
  } else if (tag === T.svg) {
    // https://www.w3.org/TR/svg-aam-1.0/
    ctx.consulted.add(node);
    for (let c = node.first; c !== null; c = c.next) {
      if (c.type === ELEMENT_NODE && c.ns === SVG_NS && c.name === "title") return textContent(c);
    }
    return null;
  } else if (tag === T.img || tag === T.area) {
    // https://w3c.github.io/html-aam/#area-element, https://w3c.github.io/html-aam/#img-element
    const nameFromAlt = useAttribute(ctx, node, "alt");
    if (nameFromAlt !== null) return nameFromAlt;
  } else if (tag === T.optgroup) {
    const nameFromLabel = useAttribute(ctx, node, "label");
    if (nameFromLabel !== null) return nameFromLabel;
  }

  const type = tag === T.input ? htmlInputType(node) : "";
  if (type === "button" || type === "submit" || type === "reset") {
    // https://w3c.github.io/html-aam/#input-type-button-input-type-submit-and-input-type-reset-accessible-name-computation
    const nameFromValue = useAttribute(ctx, node, "value");
    if (nameFromValue !== null) return nameFromValue;
    if (type === "submit") return "Submit"; // TODO (upstream): l10n
    if (type === "reset") return "Reset";
  }

  const labels = labelsOf(node);
  if (labels !== null && labels.length !== 0) {
    ctx.consulted.add(node);
    let out = "";
    for (let i = 0; i < labels.length; i++) {
      const label = computeTextAlternative(ctx, labels[i], true, false, true);
      if (label.length > 0) out = out === "" ? label : `${out} ${label}`;
    }
    return out;
  }

  // https://w3c.github.io/html-aam/#input-type-image-accessible-name-computation
  if (type === "image") {
    const nameFromAlt = useAttribute(ctx, node, "alt");
    if (nameFromAlt !== null) return nameFromAlt;
    const nameFromTitle = useAttribute(ctx, node, "title");
    if (nameFromTitle !== null) return nameFromTitle;
    return "Submit Query"; // TODO (upstream): l10n
  }

  if (role === "button") {
    // https://www.w3.org/TR/html-aam-1.0/#button-element
    const nameFromSubTree = computeMiscTextAlternative(ctx, node, false);
    if (nameFromSubTree !== "") return nameFromSubTree;
  }
  return null;
}

/** querySelectedOptions(listbox) */
function selectedOptionsOf(ctx: Ctx, listbox: NodeImpl): NodeImpl[] {
  if (anyTag(listbox) === T.select) {
    ctx.usedState = true;
    if (listbox.ns === HTML_NS) return selectedOptions(listbox);
    return querySelectorAllSubtree(listbox, "selected", null);
  }
  return querySelectorAllSubtree(listbox, "aria-selected", "true");
}

/** `element.querySelectorAll("[name]")` / `[name="value"]` over the element and its aria-owns roots' descendants. */
function querySelectorAllSubtree(el: NodeImpl, name: string, value: string | null): NodeImpl[] {
  const out: NodeImpl[] = [];
  collectDescendantsWithAttr(el, name, value, out);
  const owns = ariaAttr(el, "aria-owns");
  if (owns !== null) {
    const roots = queryIdRefs(el, owns, []);
    for (let i = 0; i < roots.length; i++) collectDescendantsWithAttr(roots[i], name, value, out);
  }
  return out;
}

function collectDescendantsWithAttr(root: NodeImpl, name: string, value: string | null, out: NodeImpl[]): void {
  for (let n = root.first; n !== null; n = nextInTree(n, root)) {
    if (n.type === ELEMENT_NODE) {
      const v = attr(n, name);
      if (v !== null && (value === null || v === value)) out.push(n);
    }
  }
}

function getValueOfTextbox(ctx: Ctx, el: NodeImpl): string {
  const tag = anyTag(el);
  if ((tag === T.input || tag === T.textarea) && el.ns === HTML_NS) {
    ctx.usedState = true;
    return controlValue(el);
  }
  // https://github.com/eps1lon/dom-accessibility-api/issues/4
  return textContent(el);
}

function computeTextAlternative(
  ctx: Ctx,
  current: NodeImpl,
  isEmbeddedInLabel: boolean,
  isReferenced: boolean,
  recursion: boolean,
  knownRole?: string | null,
): string {
  const consulted = ctx.consulted;
  if (consulted.has(current)) return "";

  // Ours: an icon inside a control (`<button><svg><path/>...</svg>Save</button>`) adds nothing
  // to a name from content, but every shape would pay the hidden, role and display checks.
  // Skipping it is exact when nothing in it can be revisited (see isSilentSvg) and no
  // user-supplied getComputedStyle or pseudo-element content can observe the skipped calls.
  if (recursion && current.ns === SVG_NS && ctx.gcs === null && !ctx.pseudo && isSilentSvg(current)) return "";

  // 2A: https://w3c.github.io/accname/#step2A
  if (!ctx.hidden && !isReferenced && isHidden(ctx, current)) {
    consulted.add(current);
    return "";
  }

  const isEl = current.type === ELEMENT_NODE;

  // 2B: https://w3c.github.io/accname/#step2B
  if (isEl && ctx.compute === COMPUTE_NAME && !isReferenced && (current.flags & F_ARIA_ATTRS) !== 0) {
    const labelAttr = findAttr(current, "aria-labelledby");
    if (labelAttr !== null && !consulted.has(labelAttr)) {
      const labelElements = queryIdRefs(current, labelAttr.value, []);
      if (labelElements.length > 0) {
        consulted.add(labelAttr);
        let out = "";
        for (let i = 0; i < labelElements.length; i++) {
          // TODO (upstream): Chrome will consider repeated values i.e. use a node multiple times.
          // Not recursion as specified, otherwise `aria-label` would be skipped in
          // <input id="myself" aria-label="foo" aria-labelledby="myself">.
          const part = computeTextAlternative(ctx, labelElements[i], isEmbeddedInLabel, true, false);
          out = i === 0 ? part : `${out} ${part}`;
        }
        return out;
      }
    }
  }

  const role = knownRole !== undefined ? knownRole : isEl ? daaGetRole(current, ctx.flavor) : null;

  // 2C: https://w3c.github.io/accname/#step2C
  // Changed from the spec in anticipation of https://github.com/w3c/accname/issues/64
  const skipToStep2E = recursion && ctx.compute === COMPUTE_NAME && isControl(role);
  if (!skipToStep2E) {
    const ariaLabel = isEl ? (ariaAttr(current, "aria-label") ?? "").trim() : "";
    if (ariaLabel !== "" && ctx.compute === COMPUTE_NAME) {
      consulted.add(current);
      return ariaLabel;
    }
    // 2D: https://w3c.github.io/accname/#step2D
    if (role !== "presentation" && role !== "none") {
      const elementTextAlternative = computeElementTextAlternative(ctx, current, role);
      if (elementTextAlternative !== null) {
        consulted.add(current);
        return elementTextAlternative;
      }
    }
  }

  // special casing, cheating to make tests pass: https://github.com/w3c/accname/issues/67
  if (role === "menu") {
    consulted.add(current);
    return "";
  }

  // 2E: https://w3c.github.io/accname/#step2E
  if (skipToStep2E || isEmbeddedInLabel || isReferenced) {
    if (role === "combobox" || role === "listbox") {
      consulted.add(current);
      const selected = selectedOptionsOf(ctx, current);
      if (selected.length === 0) {
        // defined per test `name_heading_combobox`
        if (isLocal(current, T.input)) {
          ctx.usedState = true;
          return current.ns === HTML_NS ? controlValue(current) : "";
        }
        return "";
      }
      let out = "";
      for (let i = 0; i < selected.length; i++) {
        const part = computeTextAlternative(ctx, selected[i], isEmbeddedInLabel, false, true);
        out = i === 0 ? part : `${out} ${part}`;
      }
      return out;
    }
    if (isRange(role)) {
      consulted.add(current);
      const valueText = ariaAttr(current, "aria-valuetext");
      if (valueText !== null) return valueText;
      const valueNow = ariaAttr(current, "aria-valuenow");
      if (valueNow !== null) return valueNow;
      // Otherwise, use the value as specified by a host language attribute.
      return attr(current, "value") || "";
    }
    if (role === "textbox") {
      consulted.add(current);
      return getValueOfTextbox(ctx, current);
    }
  }

  // 2F: https://w3c.github.io/accname/#step2F
  if (allowsNameFromContent(role) || (isEl && isReferenced) || (isEl && anyTag(current) === T.caption)) {
    const accumulatedText2F = computeMiscTextAlternative(ctx, current, isEmbeddedInLabel);
    if (accumulatedText2F !== "") {
      consulted.add(current);
      return accumulatedText2F;
    }
  }

  if (current.type === TEXT_NODE) {
    consulted.add(current);
    return current.data;
  }

  if (recursion) {
    consulted.add(current);
    return computeMiscTextAlternative(ctx, current, isEmbeddedInLabel);
  }

  // 2I: https://w3c.github.io/accname/#step2I
  const tooltipAttributeValue = computeTooltipAttributeValue(ctx, current);
  if (tooltipAttributeValue !== null) {
    consulted.add(current);
    return tooltipAttributeValue;
  }

  // TODO (upstream): should this be reachable?
  consulted.add(current);
  return "";
}

const MULTI_WS = /\s\s+/g;

/** asFlatString: trim and collapse runs of 2+ whitespace characters to one space. */
function asFlatString(s: string): string {
  const len = s.length;
  if (len === 0) return "";
  if (isRegExpWhitespace(s.charCodeAt(0)) || isRegExpWhitespace(s.charCodeAt(len - 1)))
    return s.trim().replace(MULTI_WS, " ");
  let prevWs = false;
  for (let i = 1; i < len - 1; i++) {
    const ws = isRegExpWhitespace(s.charCodeAt(i));
    if (ws && prevWs) return s.trim().replace(MULTI_WS, " ");
    prevWs = ws;
  }
  return s;
}

/** https://w3c.github.io/accname/#mapping_additional_nd_te */
export function computeTextAlternativeImpl(
  root: NodeImpl,
  options: ComputeTextAlternativeOptions | undefined,
  flavor: Flavor,
): string {
  const ctx = acquireCtx(options?.compute === "description" ? COMPUTE_DESCRIPTION : COMPUTE_NAME, options, flavor);
  try {
    // by spec computeAccessibleDescription starts with the referenced elements as roots
    return asFlatString(computeTextAlternative(ctx, root, false, ctx.compute === COMPUTE_DESCRIPTION, false));
  } finally {
    releaseCtx(ctx);
  }
}

/** https://w3c.github.io/aria/#namefromprohibited */
function prohibitsNaming(role: string | null, flavor: Flavor): boolean {
  switch (role) {
    case "caption":
    case "code":
    case "deletion":
    case "emphasis":
    case "generic":
    case "insertion":
    case "paragraph":
    case "presentation":
    case "strong":
    case "subscript":
    case "superscript":
      return true;
    case "none":
      return flavor === 6;
    default:
      return false;
  }
}

/**
 * dom-accessibility-api defaults `getComputedStyle` to `window.getComputedStyle.bind(window)`,
 * so a user-replaced one (`getComputedStyleOverride`) is what it reads when the caller passes
 * none. Returns `options` unchanged (no allocation) unless a replacement is installed; then
 * the replacement is passed explicitly, keeping upstream's `computedStyleSupportsPseudoElements`
 * default (`false` when the caller did not pass `getComputedStyle`).
 */
export function withStyleOverride(
  root: NodeImpl,
  options: ComputeTextAlternativeOptions | undefined,
): ComputeTextAlternativeOptions | undefined {
  if (options !== undefined && options.getComputedStyle !== undefined) return options;
  const gcs = getComputedStyleOverride(root);
  if (gcs === null) return options;
  return {
    ...options,
    getComputedStyle: gcs,
    computedStyleSupportsPseudoElements: options?.computedStyleSupportsPseudoElements ?? false,
  };
}

function isDefaultOptions(options: ComputeTextAlternativeOptions | undefined): boolean {
  if (options === undefined) return true;
  return (
    options.getComputedStyle === undefined &&
    options.computedStyleSupportsPseudoElements !== true &&
    options.hidden !== true &&
    options.compute !== "description"
  );
}

/**
 * Whether `root`'s aria-label can make its accessible name `name`, when there is no
 * aria-labelledby to resolve first: false when it cannot, true when it may (the caller still
 * runs the full check), null when the label is absent or blank (the name comes from elsewhere).
 */
export function directAriaLabelMayMatch(root: NodeImpl, name: string): boolean | null {
  if ((root.flags & F_ARIA_ATTRS) === 0) return null;
  // Check both names in one walk. As in computeTextAlternative, labelledby is
  // looked up by qualified name, while the label must be in the null namespace.
  const attrs = root.attrs!;
  let label: string | null = null;
  for (let i = 0; i < attrs.length; i++) {
    const a = attrs[i];
    const r = a.rare;
    const key = r === null ? a.localName : r.name;
    if (key === "aria-labelledby") return null;
    if (key === "aria-label" && (r === null || r.ns === null)) label = a.value;
  }
  if (label === null) return null;
  if (label === name) return true;
  // Flattening only removes characters, so a different label no longer than `name` cannot
  // flatten to it; one that starts with a non-whitespace character is not blank.
  if (label.length !== 0 && label.length <= name.length && !isRegExpWhitespace(label.charCodeAt(0))) return false;
  const flat = asFlatString(label);
  return flat === "" ? null : flat === name;
}

/** A button with one text source (possibly wrapped in a span) and otherwise decorative content. */
function buttonTextSource(root: NodeImpl): NodeImpl | null {
  let text: NodeImpl | null = null;
  for (let child = root.first; child !== null; child = child.next) {
    if (child.type === COMMENT_NODE) continue;
    // Decorative icons contribute nothing to the name, so they are skipped.
    if (child.type === ELEMENT_NODE && child.ns === SVG_NS && isSilentSvg(child)) continue;
    // A second contribution would need whitespace joining rules; leave it to the full algorithm.
    if (text !== null) return null;
    if (child.type === TEXT_NODE) {
      text = child;
      continue;
    }
    // Only a plain span qualifies: aria/role attributes could change its name contribution.
    if (child.tag !== T.span || (child.flags & (F_ARIA_ATTRS | F_ROLE_ATTR)) !== 0) return null;
    const leaf = child.first;
    if (leaf === null || leaf !== child.last || leaf.type !== TEXT_NODE) return null;
    // Hidden spans are excluded from the name, so bail out and let the full algorithm decide.
    if (
      ((child.flags & F_HIDDEN_OR_POPOVER) !== 0 && attr(child, "hidden") !== null) ||
      isDisplayNone(child) ||
      isVisibilityHidden(child)
    )
      return null;
    text = leaf;
  }
  return text;
}

/**
 * Flat name of a simple text leaf or button, assuming the root itself is visible.
 * The caller must not enable pseudo-element content or use a custom style getter.
 */
export function fastVisibleContentNameImpl(root: NodeImpl, flavor: Flavor): string | null {
  const child = root.first;
  if (child === null) return null;
  // Buttons may also hold icons plus one text source; every other role needs a lone text node.
  const singleText = child === root.last && child.type === TEXT_NODE;
  if (!singleText && root.tag !== T.button) return null;
  const rootRole = daaGetRole(root, flavor);
  if (rootRole === null || prohibitsNaming(rootRole, flavor) || !allowsNameFromContent(rootRole)) return null;
  const tag = anyTag(root);
  if (
    tag === T.input ||
    tag === T.slot ||
    tag === T.img ||
    tag === T.area ||
    tag === T.fieldset ||
    tag === T.table ||
    tag === T.svg ||
    tag === T.optgroup
  )
    return null;
  if ((root.flags & F_ARIA_ATTRS) !== 0) {
    if (
      // Presence check: any `aria-labelledby`, whatever its value, disables the shortcut.
      findAttr(root, "aria-labelledby") !== null ||
      ariaAttr(root, "aria-label") !== null ||
      ariaAttr(root, "aria-owns") !== null
    )
      return null;
  }
  // Step 2A gives "" to any element with a `hidden` attribute; the caller's accessibility check
  // only covers HTML elements (`element.hidden === true`), so the rest take the full computation.
  if (root.ns !== HTML_NS && attr(root, "hidden") !== null) return null;
  if (isLabelable(root)) {
    const labels = labelsOf(root);
    if (labels !== null && labels.length !== 0) return null;
  }
  const source = singleText ? child : buttonTextSource(root);
  if (source === null) return null;
  // With only one text contribution, CSS display can add spaces only at its edges.
  const text = asFlatString(source.data);
  return text === "" ? null : text;
}

/**
 * Fast path for default-options name computation on a single-text-node leaf element
 * (e.g. `<button>Save</button>`, `<div role="option">Item 42</div>`, `<h1>Title</h1>`).
 * Returns the flat name string, `""` if hidden, or `null` to fall back to `computeTextAlternative`.
 */
function fastLeafTextName(root: NodeImpl, rootRole: string | null, knownVisible: boolean): string | null {
  const child = root.first;
  if (child === null || child !== root.last || child.type !== TEXT_NODE) return null;
  if (!allowsNameFromContent(rootRole)) return null;
  const tag = anyTag(root);
  if (
    tag === T.input ||
    tag === T.slot ||
    tag === T.img ||
    tag === T.area ||
    tag === T.fieldset ||
    tag === T.table ||
    tag === T.svg ||
    tag === T.optgroup
  )
    return null;
  if ((root.flags & F_ARIA_ATTRS) !== 0) {
    if (
      (!knownVisible && ariaAttr(root, "aria-hidden") === "true") ||
      ariaAttr(root, "aria-labelledby") !== null ||
      ariaAttr(root, "aria-label") !== null ||
      ariaAttr(root, "aria-owns") !== null
    )
      return null;
  }
  // 2A (isHidden). `knownVisible` is Testing Library's isInaccessible having said no: that settles
  // display, visibility, aria-hidden and, for HTML elements only, the `hidden` attribute.
  if (knownVisible) {
    if (root.ns !== HTML_NS && attr(root, "hidden") !== null) return "";
  } else if (attr(root, "hidden") !== null || isDisplayNone(root) || isVisibilityHidden(root)) return "";
  if (isLabelable(root)) {
    const labels = labelsOf(root);
    if (labels !== null && labels.length !== 0) return null;
  }
  const text = asFlatString(child.data);
  return text === "" ? null : text;
}

/**
 * https://w3c.github.io/accname/#mapping_additional_nd_name
 *
 * With default options (what Testing Library's `name` filter and jest-dom pass) the result
 * is cached on the element, stamped with `Document._version` and `_styleVersion`, unless
 * the computation read dynamic form-control state (values, selectedness), which changes
 * without bumping the document version.
 */
export function computeAccessibleNameImpl(
  root: NodeImpl,
  options: ComputeTextAlternativeOptions | undefined,
  flavor: Flavor,
  knownVisible = false,
): string {
  const rootRole = root.type === ELEMENT_NODE ? daaGetRole(root, flavor) : null;
  if (rootRole !== null && prohibitsNaming(rootRole, flavor)) return "";
  const defaultOpts = root.type === ELEMENT_NODE && isDefaultOptions(options);
  const cacheable = flavor === 5 && defaultOpts;
  const doc = root.doc;
  if (cacheable) {
    const c = root.cache as NodeCache | null;
    const cached = c?.forQuery(doc[$version], doc[$styleVersion]).name;
    if (cached != null) return cached;
  }
  if (defaultOpts) {
    const fast = fastLeafTextName(root, rootRole, knownVisible);
    if (fast !== null) {
      if (cacheable) nodeCache(root).forQuery(doc[$version], doc[$styleVersion]).name = fast;
      return fast;
    }
  }
  const ctx = acquireCtx(COMPUTE_NAME, options, flavor);
  let name: string;
  let usedState: boolean;
  try {
    name = asFlatString(computeTextAlternative(ctx, root, false, false, false, rootRole));
    usedState = ctx.usedState;
  } finally {
    releaseCtx(ctx);
  }
  if (cacheable && !usedState) nodeCache(root).forQuery(doc[$version], doc[$styleVersion]).name = name;
  return name;
}

/** https://w3c.github.io/accname/#mapping_additional_nd_description */
export function computeAccessibleDescriptionImpl(
  root: NodeImpl,
  options: ComputeTextAlternativeOptions | undefined,
  flavor: Flavor,
): string {
  let description = "";
  if (root.type === ELEMENT_NODE) {
    const describedBy = ariaAttr(root, "aria-describedby");
    if (describedBy !== null) {
      const refs = queryIdRefs(root, describedBy, []);
      const opts: ComputeTextAlternativeOptions = { ...options, compute: "description" };
      for (let i = 0; i < refs.length; i++) {
        const part = computeTextAlternativeImpl(refs[i], opts, flavor);
        description = i === 0 ? part : `${description} ${part}`;
      }
    }
    // TODO (upstream): technically we need to make sure that node wasn't used for the accessible name.
    // https://w3c.github.io/aria/#aria-description — only when aria-describedby gave nothing (0.6+).
    if (description === "" && flavor === 6) description = ariaAttr(root, "aria-description") ?? "";
    // https://www.w3.org/TR/html-aam-1.0/#accessible-name-and-description-computation
    if (description === "") description = attr(root, "title") ?? "";
  }
  return description;
}
