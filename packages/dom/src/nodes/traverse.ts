import {
  DOCUMENT_POSITION_CONTAINED_BY,
  DOCUMENT_POSITION_CONTAINS,
  DOCUMENT_POSITION_DISCONNECTED,
  DOCUMENT_POSITION_FOLLOWING,
  DOCUMENT_POSITION_PRECEDING,
  ELEMENT_NODE,
  F_HAS_SHADOW,
  F_SHADOW_ROOT,
} from "./constants.ts";
import { $impl, $shadowRoot } from "../keys.ts";
import type { NodeImpl } from "./NodeImpl.ts";

// Allocation-free tree-order (preorder) iteration helpers over NodeImpl.
// https://dom.spec.whatwg.org/#concept-tree-order
//
// Typical loop over the descendants of `root` (excluding root):
//   for (let n = root.first; n !== null; n = nextInTree(n, root)) { ... }

/** Next node in tree order within the subtree (or the whole tree when unbounded). */
export function nextInTree(n: NodeImpl, root: NodeImpl | null): NodeImpl | null {
  const first = n.first;
  if (first !== null) return first;
  return nextSkippingChildren(n, root);
}

/** Next node in tree order after the subtree of `n`, optionally bounded by `root`. */
export function nextSkippingChildren(n: NodeImpl, root: NodeImpl | null): NodeImpl | null {
  let cur: NodeImpl | null = n;
  while (cur !== null && cur !== root) {
    const next: NodeImpl | null = cur.next;
    if (next !== null) return next;
    cur = cur.parent;
  }
  return null;
}

/** Previous node in tree order within `root`'s subtree (root itself included), or null. */
export function previousInTree(n: NodeImpl, root: NodeImpl): NodeImpl | null {
  if (n === root) return null;
  let prev = n.prev;
  if (prev === null) return n.parent;
  while (prev.last !== null) prev = prev.last;
  return prev;
}

/** Next element in tree order within `root`'s subtree, or null. */
export function nextElementInTree(n: NodeImpl, root: NodeImpl): NodeImpl | null {
  // Only elements and documents have children (shadow roots and template contents are not
  // children), so the first element below `n` is an element child; past that, the first element
  // sibling of `n` or of its nearest ancestor that has one. Inline loops: queries call this
  // once per element.
  for (let c = n.first; c !== null; c = c.next) if (c.type === ELEMENT_NODE) return c;
  for (let cur: NodeImpl | null = n; cur !== root && cur !== null; cur = cur.parent) {
    for (let s = cur.next; s !== null; s = s.next) if (s.type === ELEMENT_NODE) return s;
  }
  return null;
}

export function firstElementChild(n: NodeImpl): NodeImpl | null {
  let c = n.first;
  while (c !== null && c.type !== ELEMENT_NODE) c = c.next;
  return c;
}

export function lastElementChild(n: NodeImpl): NodeImpl | null {
  let c = n.last;
  while (c !== null && c.type !== ELEMENT_NODE) c = c.prev;
  return c;
}

export function nextElementSibling(n: NodeImpl): NodeImpl | null {
  let c = n.next;
  while (c !== null && c.type !== ELEMENT_NODE) c = c.next;
  return c;
}

export function previousElementSibling(n: NodeImpl): NodeImpl | null {
  let c = n.prev;
  while (c !== null && c.type !== ELEMENT_NODE) c = c.prev;
  return c;
}

/** Whether a precedes b, given two distinct children of the same parent. */
export function siblingPrecedes(a: NodeImpl, b: NodeImpl): boolean {
  if (b.next === null) return true;
  if (b.prev === null) return false;
  // Search outward from a. Reaching an end rules out that whole direction.
  let following = a.next;
  let preceding = a.prev;
  while (following !== null && preceding !== null) {
    if (following === b) return true;
    if (preceding === b) return false;
    following = following.next;
    preceding = preceding.prev;
  }
  return preceding === null;
}

/** Root of the tree containing `n` (not shadow-including). https://dom.spec.whatwg.org/#concept-tree-root */
export function treeRoot(n: NodeImpl): NodeImpl {
  let cur = n;
  while (cur.parent !== null) cur = cur.parent;
  return cur;
}

/** Host element impl of a ShadowRoot impl, or null. */
export function shadowHostImpl(sr: NodeImpl): NodeImpl | null {
  // Read the shared field even on plain roots so V8 sees this load before the first shadow tree.
  const host = sr.fragmentHost;
  return (sr.flags & F_SHADOW_ROOT) === 0 ? null : host;
}

/** Attached shadow root impl of an Element impl, or null. */
export function shadowRootImpl(el: NodeImpl): NodeImpl | null {
  if ((el.flags & F_HAS_SHADOW) === 0) return null;
  const sr = (el.node as unknown as { [$shadowRoot]?: { [$impl]: NodeImpl } | null })[$shadowRoot];
  return sr == null ? null : sr[$impl];
}

/** Parent in tree, or host when `n` is a ShadowRoot (the shadow-including parent). */
export function parentOrHost(n: NodeImpl): NodeImpl | null {
  if (n.parent !== null) return n.parent;
  return shadowHostImpl(n);
}

/** https://dom.spec.whatwg.org/#concept-shadow-including-root */
export function shadowIncludingRoot(n: NodeImpl): NodeImpl {
  let root = treeRoot(n);
  while ((root.flags & F_SHADOW_ROOT) !== 0) {
    const host = shadowHostImpl(root);
    if (host === null) break;
    root = treeRoot(host);
  }
  return root;
}

/** https://dom.spec.whatwg.org/#concept-shadow-including-inclusive-ancestor */
export function isShadowIncludingInclusiveAncestor(a: NodeImpl, b: NodeImpl): boolean {
  for (let cur: NodeImpl | null = b; cur !== null; cur = parentOrHost(cur)) {
    if (cur === a) return true;
  }
  return false;
}

/** Whether `a` is an inclusive ancestor of `b`. */
export function isInclusiveAncestor(a: NodeImpl, b: NodeImpl): boolean {
  if (a === b) return true;
  const parent = b.parent;
  if (parent === a) return true;
  if (parent === null || a.first === null || a.parent === parent || a.doc !== b.doc) return false;
  for (let cur = parent.parent; cur !== null; cur = cur.parent) {
    if (cur === a) return true;
  }
  return false;
}

/** Index of `n` among its siblings. https://dom.spec.whatwg.org/#concept-tree-index */
export function indexOf(n: NodeImpl): number {
  if (n.next === null && n.parent !== null) return n.parent.childCount - 1;
  let i = 0;
  for (let c = n.prev; c !== null; c = c.prev) i++;
  return i;
}

/** Child at `index`, walking from whichever end is closer. */
export function childAt(parent: NodeImpl, index: number): NodeImpl | null {
  const count = parent.childCount;
  if (index < 0 || index >= count) return null;
  if (index < count >> 1) {
    let c = parent.first;
    for (let i = 0; i < index; i++) c = c!.next;
    return c;
  }
  let c = parent.last;
  for (let i = count - 1; i > index; i--) c = c!.prev;
  return c;
}

/** Snapshot a child interval before mutations can change sibling links. */
export function snapshotChildren(parent: NodeImpl, start = 0, end = parent.childCount): NodeImpl[] {
  const nodes = new Array<NodeImpl>(end - start);
  let child = start === 0 ? parent.first : childAt(parent, start);
  for (let i = 0; i < nodes.length; i++) {
    nodes[i] = child!;
    child = child!.next;
  }
  return nodes;
}

/** Position of b relative to a in the ordinary (not shadow-including) tree. */
export function relativeTreePosition(a: NodeImpl, b: NodeImpl): number {
  if (a === b) return 0;
  if (a.parent !== b.parent) {
    // Align the depths before looking for the children of the common ancestor.
    let difference = 0;
    for (let n = a.parent; n !== null; n = n.parent) {
      if (n === b) return DOCUMENT_POSITION_CONTAINS | DOCUMENT_POSITION_PRECEDING;
      difference++;
    }
    for (let n = b.parent; n !== null; n = n.parent) {
      if (n === a) return DOCUMENT_POSITION_CONTAINED_BY | DOCUMENT_POSITION_FOLLOWING;
      difference--;
    }
    for (; difference > 0; difference--) a = a.parent!;
    for (; difference < 0; difference++) b = b.parent!;
    while (a.parent !== b.parent) {
      a = a.parent!;
      b = b.parent!;
    }
  }
  if (a.parent === null) return DOCUMENT_POSITION_DISCONNECTED;
  return siblingPrecedes(a, b) ? DOCUMENT_POSITION_FOLLOWING : DOCUMENT_POSITION_PRECEDING;
}

/** Negative if a precedes b in tree order (https://dom.spec.whatwg.org/#concept-tree-order). */
export function compareTreeOrder(a: NodeImpl, b: NodeImpl): number {
  const position = relativeTreePosition(a, b);
  return position === 0 ? 0 : position & DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
}
