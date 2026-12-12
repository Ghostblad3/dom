// Port of @testing-library/dom src/label-helpers.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/label-helpers.ts
//
// Label associations (https://html.spec.whatwg.org/#labeled-control) share aria's
// version-stamped index, dropped on removal so it cannot retain a removed subtree.
// aria-labelledby ids use the document's id index when it resolves a unique descendant.

import {
  asciiLowercase,
  ariaAttr,
  ELEMENT_NODE,
  HTML_NS,
  indexedDescendantById,
  nextInTree,
  T,
  TEXT_NODE,
  type NodeImpl,
} from "@ctrl/dom/internal";
import { labelMapForTree, labelsOf as ariaLabelsOf } from "@ctrl/dom/aria/internal";
import { matchesSelector } from "./selectors.ts";
import { implOf } from "./helpers.ts";

const FORM_CONTROL_TAGS = new Set(["button", "input", "meter", "output", "progress", "select", "textarea"]);

/** Upstream excludes these node names and their descendants from a label's text. */
function isLabelledNodeName(impl: NodeImpl): boolean {
  return impl.prefix === null && FORM_CONTROL_TAGS.has(impl.tag === 0 ? asciiLowercase(impl.name) : impl.name);
}

/** First descendant in tree order per nonempty id. */
function buildIdMap(root: NodeImpl): Map<string, NodeImpl> {
  const ids = new Map<string, NodeImpl>();
  for (let n = root.first; n !== null; n = nextInTree(n, root)) {
    if (n.type === ELEMENT_NODE && n.id !== "" && !ids.has(n.id)) ids.set(n.id, n);
  }
  return ids;
}

/** Per-query container-scoped id lookups; label associations share aria's tree index. */
export class LabelContext {
  container: NodeImpl;
  containerIds: Map<string, NodeImpl> | null;
  /**
   * Every element asked about is in the container's tree (a query walking the container): label
   * lookups then use aria's index for that tree, resolved once (`labelMap`).
   */
  sameTree: boolean;
  labelMap: Map<NodeImpl, NodeImpl[]> | null;

  constructor(container: NodeImpl, sameTree = false) {
    this.container = container;
    this.containerIds = null;
    this.sameTree = sameTree;
    this.labelMap = null;
  }

  /** `element.labels` (empty for non-labelable elements) — label elements in tree order. */
  labelsOf(el: NodeImpl): readonly NodeImpl[] {
    if (!this.sameTree) return ariaLabelsOf(el) ?? EMPTY;
    // The map's keys are labeled controls, which are labelable: no check per element asked about.
    const map = (this.labelMap ??= labelMapForTree(this.container));
    return map.get(el) ?? EMPTY;
  }

  /** `container.querySelector('[id="…"]')` */
  byIdInContainer(id: string): NodeImpl | null {
    if (id === "") return null;
    if (this.containerIds === null) {
      const found = indexedDescendantById(this.container, id);
      if (found !== undefined) return found;
      this.containerIds = buildIdMap(this.container);
    }
    return this.containerIds.get(id) ?? null;
  }
}

const EMPTY: NodeImpl[] = [];

function getTextContent(node: NodeImpl): string {
  const first = node.first;
  if (first === null) return "";
  if (first === node.last && first.type === TEXT_NODE) return first.data;
  let text = "";
  for (let c: NodeImpl | null = first; c !== null; c = c.next) {
    if (c.type === TEXT_NODE) text += c.data;
    else if (c.first !== null && (c.type !== ELEMENT_NODE || !isLabelledNodeName(c))) text += getTextContent(c);
  }
  return text;
}

export function getLabelContentImpl(element: NodeImpl): string | null {
  if (element.tag === T.label && element.ns === HTML_NS) return getTextContent(element);
  const node = element.node as any;
  return node.value || node.textContent;
}

export interface LabelEntry {
  content: string | null;
  /** null for aria-labelledby entries, undefined when a label wraps no (matching) form control — as upstream. */
  formControl: NodeImpl | null | undefined;
}

/** `label.querySelectorAll('button, input, meter, output, progress, select, textarea')` filtered by `selector`, first hit. */
export function labelledFormControl(label: NodeImpl, selector: string): NodeImpl | undefined {
  const first = label.first;
  if (first === null || (first === label.last && first.type === TEXT_NODE)) return undefined;
  for (let n: NodeImpl | null = first; n !== null; n = nextInTree(n, label)) {
    if (n.type !== ELEMENT_NODE) continue;
    // Type selectors compare the local name (HTML names are already lowercase).
    if (!FORM_CONTROL_TAGS.has(n.name)) continue;
    if (selector === "*" || matchesSelector(n, selector)) return n;
  }
  return undefined;
}

export function getLabelsImpl(ctx: LabelContext, element: NodeImpl, selector = "*"): LabelEntry[] {
  const ariaLabelledBy = ariaAttr(element, "aria-labelledby");
  if (ariaLabelledBy) {
    return ariaLabelledBy.split(" ").map((labelId) => {
      const labellingElement = ctx.byIdInContainer(labelId);
      return labellingElement
        ? { content: getLabelContentImpl(labellingElement), formControl: null }
        : { content: "", formControl: null };
    });
  }
  return ctx.labelsOf(element).map((label) => ({
    content: getLabelContentImpl(label),
    formControl: labelledFormControl(label, selector),
  }));
}

// --- wrapper-level API (same shape as upstream; used by suggestions and tests) ---

export function getRealLabels(element: any): any[] {
  return (ariaLabelsOf(implOf(element)) ?? EMPTY).map((l) => l.node);
}
