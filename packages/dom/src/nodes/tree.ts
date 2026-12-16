// Core mutation algorithms of the DOM Standard, operating on NodeImpl.
// https://dom.spec.whatwg.org/#mutation-algorithms
//
// Everything that changes the tree goes through these functions so that bookkeeping
// (connectedness, id index, focus fixup, mutation records, document version, element hooks)
// lives in exactly one place.

import {
  DOCUMENT_FRAGMENT_NODE,
  DOCUMENT_NODE,
  DOCUMENT_TYPE_NODE,
  ELEMENT_NODE,
  F_ADOPT_HOOK,
  F_CHILD_ELEMENTS,
  F_CHILD_LIST,
  F_CHILDREN_HOOK,
  F_CONNECTED,
  F_CONNECT_HOOK,
  F_FORM_ATTR,
  F_HAS_SHADOW,
  F_HAS_STYLE_ATTR,
  F_HTML,
  F_PAST_NAMES,
  F_RANGE,
  F_RANGE_MARKS,
  HTML_NS,
  TEXT_NODE,
  CDATA_SECTION_NODE,
  COMMENT_NODE,
  PROCESSING_INSTRUCTION_NODE,
} from "./constants.ts";
import { noteInlineStyle } from "../css/inline-count.ts";
import { findAttributeByNamespace, flushBlankedName } from "./attributes.ts";
import type { NodeCache } from "./cache.ts";
import type { DocCSS } from "../css/stylesheets.ts";
import type { Document } from "./Document.ts";
import type { Element } from "./Element.ts";
import type { NodeImpl } from "./NodeImpl.ts";
import { nextInTree, shadowIncludingRoot, snapshotChildren } from "./traverse.ts";
import { ceReactionsPending, flushCEReactions } from "./create.ts";
import { activeObservers, addTransientObservers, queueTreeMutationRecord } from "../observers/queue.ts";
import {
  childElementInserted,
  childElementRemoved,
  descendantsInserted,
  dropChildElements,
  ensureCollectionIndexGetters,
} from "../collections/HTMLCollection.ts";
import { NodeList } from "../collections/NodeList.ts";
import {
  markRangeAncestors,
  rangesAdopt,
  iteratorsAdopt,
  rangesAfterInsert,
  rangesBeforeRemove,
  iteratorsBeforeRemove,
} from "../traversal/live.ts";
import { slotsAfterInsert, slotsAfterRemove } from "./slots.ts";
import {
  $baseVersion,
  $childNodes,
  $css,
  $derived,
  $descendantCollections,
  $disabledFieldsetSeen,
  $tableCollapseTagSeen,
  $externalFormNames,
  $focused,
  $formAttrSeen,
  $idScanSize,
  $ids,
  $impl,
  $isHTML,
  $iterators,
  $observed,
  $ranges,
  $customSeen,
  $shadowSeen,
  $shadowRoot,
  $treeVersion,
  $version,
} from "../keys.ts";
import { T, isTableCollapseTag } from "./tags.ts";
import { checkExternalSubtree, checkNamesInSubtree, markNamedAncestors } from "../html/forms/past-names.ts";

function hierarchyError(message: string): DOMException {
  return new DOMException(message, "HierarchyRequestError");
}

function isCharacterData(type: number): boolean {
  return (
    type === TEXT_NODE || type === CDATA_SECTION_NODE || type === COMMENT_NODE || type === PROCESSING_INSTRUCTION_NODE
  );
}

/** https://dom.spec.whatwg.org/#concept-tree-host-including-inclusive-ancestor */
function isHostIncludingInclusiveAncestor(a: NodeImpl, b: NodeImpl): boolean {
  let cur: NodeImpl | null = b;
  while (cur !== null) {
    if (cur === a) return true;
    cur = cur.parent ?? cur.fragmentHost;
  }
  return false;
}

/** Whether `n` has a child of `type` other than `except`. */
function hasChildOfType(n: NodeImpl, type: number, except: NodeImpl | null): boolean {
  for (let c = n.first; c !== null; c = c.next) if (c.type === type && c !== except) return true;
  return false;
}

function doctypeFollows(child: NodeImpl): boolean {
  for (let c = child.next; c !== null; c = c.next) if (c.type === DOCUMENT_TYPE_NODE) return true;
  return false;
}

function elementPrecedes(child: NodeImpl): boolean {
  for (let c = child.prev; c !== null; c = c.prev) if (c.type === ELEMENT_NODE) return true;
  return false;
}

/**
 * Whether an element inserted into the Document `parent` before `child` would not be its only
 * element child or would precede a doctype. `replaced` (`child` itself, or null) is the child
 * being replaced, which does not count.
 */
function elementConflicts(parent: NodeImpl, child: NodeImpl | null, replaced: NodeImpl | null): boolean {
  return (
    hasChildOfType(parent, ELEMENT_NODE, replaced) ||
    (child !== null && ((child !== replaced && child.type === DOCUMENT_TYPE_NODE) || doctypeFollows(child)))
  );
}

// What ensurePreInsertionValidity checks for.
const INSERTING = 0;
/** Steps 1-6 of https://dom.spec.whatwg.org/#concept-node-replace: `child` is the node being replaced. */
const REPLACING = 1;
/** replaceChildren(): a Document parent's existing children are about to be removed. */
const REPLACING_ALL = 2;

/** https://dom.spec.whatwg.org/#concept-node-ensure-pre-insertion-validity */
export function ensurePreInsertionValidity(
  node: NodeImpl,
  parent: NodeImpl,
  child: NodeImpl | null,
  mode = INSERTING,
): void {
  const pt = parent.type;
  if (pt !== DOCUMENT_NODE && pt !== DOCUMENT_FRAGMENT_NODE && pt !== ELEMENT_NODE) {
    throw hierarchyError("The parent is not a Document, DocumentFragment or Element.");
  }
  if (
    node === parent ||
    ((parent.parent !== null || pt === DOCUMENT_FRAGMENT_NODE) &&
      (node.first !== null || (node.flags & F_HAS_SHADOW) !== 0 || node.tag === T.template) &&
      isHostIncludingInclusiveAncestor(node, parent))
  ) {
    throw hierarchyError("The new child is an ancestor of the parent.");
  }
  if (child !== null && child.parent !== parent) {
    throw new DOMException(
      mode === REPLACING
        ? "The node to be replaced is not a child of this node."
        : "The reference child is not a child of this node.",
      "NotFoundError",
    );
  }
  const nt = node.type;
  if (nt !== DOCUMENT_FRAGMENT_NODE && nt !== DOCUMENT_TYPE_NODE && nt !== ELEMENT_NODE && !isCharacterData(nt)) {
    throw hierarchyError("Nodes of this type cannot be inserted.");
  }
  if (
    ((nt === TEXT_NODE || nt === CDATA_SECTION_NODE) && pt === DOCUMENT_NODE) ||
    (nt === DOCUMENT_TYPE_NODE && pt !== DOCUMENT_NODE)
  ) {
    throw hierarchyError("Nodes of this type cannot be inserted into this parent.");
  }
  if (pt === DOCUMENT_NODE) checkDocumentChildConstraints(node, parent, child, mode);
}

/**
 * Step 6 of ensure-pre-insertion-validity / step 6 of replace. When replacing, `child` is the
 * child being replaced; it is ignored when looking for existing element/doctype children.
 */
function checkDocumentChildConstraints(node: NodeImpl, parent: NodeImpl, child: NodeImpl | null, mode: number): void {
  const nt = node.type;
  if (nt === DOCUMENT_FRAGMENT_NODE) {
    let elements = 0;
    for (let c = node.first; c !== null; c = c.next) {
      if (c.type === ELEMENT_NODE) elements++;
      else if (c.type === TEXT_NODE || c.type === CDATA_SECTION_NODE)
        throw hierarchyError("A document cannot contain text children.");
    }
    if (elements > 1) throw hierarchyError("A document can have only one document element.");
    if (elements === 0) return;
  } else if (nt !== ELEMENT_NODE && nt !== DOCUMENT_TYPE_NODE) return;
  if (mode === REPLACING_ALL) return;
  const replaced = mode === REPLACING ? child : null;
  if (nt !== DOCUMENT_TYPE_NODE) {
    if (elementConflicts(parent, child, replaced))
      throw hierarchyError("A document can have only one document element.");
  } else if (
    hasChildOfType(parent, DOCUMENT_TYPE_NODE, replaced) ||
    (child !== null ? elementPrecedes(child) : hasChildOfType(parent, ELEMENT_NODE, null))
  ) {
    throw hierarchyError("A document can have only one doctype, before the document element.");
  }
}

/**
 * Validity for replaceChildren(): like ensure-pre-insertion-validity before null, but a
 * Document's existing children are about to be removed, so they are ignored
 * (https://github.com/whatwg/dom/issues/1045).
 */
export function ensureReplaceAllValidity(node: NodeImpl, parent: NodeImpl): void {
  ensurePreInsertionValidity(node, parent, null, REPLACING_ALL);
}

/** https://dom.spec.whatwg.org/#concept-node-pre-insert */
export function preInsert(node: NodeImpl, parent: NodeImpl, child: NodeImpl | null): NodeImpl {
  ensurePreInsertionValidity(node, parent, child);
  let reference = child;
  if (reference === node) reference = node.next;
  insert(node, parent, reference, false);
  return node;
}

/** https://dom.spec.whatwg.org/#concept-node-append */
export function append(node: NodeImpl, parent: NodeImpl): NodeImpl {
  return preInsert(node, parent, null);
}

/** Link `node` (already detached) into `parent` before `child` (or last). No bookkeeping. */
function link(node: NodeImpl, parent: NodeImpl, child: NodeImpl | null): void {
  node.parent = parent;
  if ((node.flags & F_PAST_NAMES) !== 0) markNamedAncestors(parent);
  if ((node.flags & F_RANGE_MARKS) !== 0) markRangeAncestors(parent);
  if (child === null) {
    const last = parent.last;
    node.prev = last;
    node.next = null;
    if (last === null) parent.first = node;
    else last.next = node;
    parent.last = node;
  } else {
    const prev = child.prev;
    node.prev = prev;
    node.next = child;
    child.prev = node;
    if (prev === null) parent.first = node;
    else prev.next = node;
  }
  parent.childCount++;
  if ((parent.flags & F_CHILD_LIST) !== 0) {
    const list = parent.node[$childNodes]!;
    if (child === null) NodeList._appended(list, node.node);
    else NodeList._syncAfter(list, node.prev);
  }
  if ((parent.flags & F_CHILD_ELEMENTS) !== 0) childElementInserted(parent, node, child);
  if (parent.doc[$descendantCollections]) descendantsInserted(parent, node);
}

function unlink(node: NodeImpl): void {
  const parent = node.parent!;
  const prev = node.prev;
  const next = node.next;
  if (prev === null) parent.first = next;
  else prev.next = next;
  if (next === null) parent.last = prev;
  else next.prev = prev;
  node.parent = null;
  node.prev = null;
  node.next = null;
  parent.childCount--;
  if ((parent.flags & F_CHILD_LIST) !== 0) {
    const list = parent.node[$childNodes]!;
    if (next === null) NodeList._popped(list);
    else NodeList._syncAfter(list, prev);
  }
  if ((parent.flags & F_CHILD_ELEMENTS) !== 0) childElementRemoved(parent, node);
}

/** Drop the lazy children array once per batch. Only childNodes needs an eager rebuild. */
function suspendChildList(n: NodeImpl): number {
  if ((n.flags & F_CHILD_ELEMENTS) !== 0) dropChildElements(n);
  const bit = n.flags & F_CHILD_LIST;
  n.flags &= ~F_CHILD_LIST;
  return bit;
}

function resumeChildList(n: NodeImpl, bit: number): void {
  if (bit !== 0) {
    n.flags |= F_CHILD_LIST;
    NodeList._rebuild(n.node[$childNodes]!);
  }
}

/** https://dom.spec.whatwg.org/#concept-node-insert */
export function insert(node: NodeImpl, parent: NodeImpl, child: NodeImpl | null, suppressObservers: boolean): void {
  let nodes: NodeImpl[] | null = null;
  let count = 1;
  if (node.type === DOCUMENT_FRAGMENT_NODE) {
    count = node.childCount;
    if (count === 0) return;
    if (canSpliceFragment(node, parent)) return spliceFragment(node, parent, child, count);
    nodes = takeFragmentChildren(node);
  }

  // Step 2: live range boundary points after the insertion point move right by count.
  if (child !== null && (parent.flags & F_RANGE) !== 0 && parent.doc[$ranges] !== null)
    rangesAfterInsert(parent, child, count);

  // Step 6: previousSibling. Captured unconditionally: adopting `node` below can run custom element
  // reactions that register the first observer before step 8 queues the record.
  const previousSibling = child === null ? parent.last : child.prev;
  const doc = parent.doc;
  const connected = (parent.flags & F_CONNECTED) !== 0;

  if (nodes === null) insertOne(node, parent, child, doc, connected);
  else insertChildren(nodes, parent, child, doc, connected);

  // Step 7.7 (slot assignment) only when shadow trees with slots exist.
  if (doc[$shadowSeen]) slotsAfterInsert(parent, nodes === null ? node : null, nodes);

  // Step 8: queue a tree mutation record for parent.
  if (!suppressObservers && activeObservers !== 0 && doc[$observed]) {
    queueTreeMutationRecord(parent, nodes ?? node, null, previousSibling, child);
  }
  // Step 9: children changed steps.
  childrenChanged(parent, nodes === null ? node : nodes.length === 1 ? nodes[0] : null);
  doc[$version]++;
  doc[$treeVersion]++;
  checkExternalNames(doc, node, nodes);
  // Custom element reactions queued by hooks above (html agent; see create.ts). Keep last.
  if (ceReactionsPending) flushCEReactions();
}

function insertChildren(
  nodes: NodeImpl[],
  parent: NodeImpl,
  child: NodeImpl | null,
  doc: Document,
  connected: boolean,
): void {
  const bit = nodes.length > 1 && child !== null ? suspendChildList(parent) : 0;
  for (let i = 0; i < nodes.length; i++) insertOne(nodes[i], parent, child, doc, connected);
  resumeChildList(parent, bit);
}

function checkExternalNames(doc: Document, node: NodeImpl, nodes: NodeImpl[] | null = null): void {
  const external = doc[$externalFormNames];
  if (!external?.groups.size) return;
  if (nodes === null) checkExternalSubtree(node, external);
  else for (let i = 0; i < nodes.length; i++) checkExternalSubtree(nodes[i], external);
}

function takeFragmentChildren(node: NodeImpl): NodeImpl[] {
  const nodes = snapshotChildren(node);
  // Step 4.1: remove the fragment's children with the suppress observers flag set.
  const fragBit = suspendChildList(node);
  for (let i = 0; i < nodes.length; i++) remove(nodes[i], true);
  resumeChildList(node, fragBit);
  // Step 4.2: queue a tree mutation record for the fragment.
  if (activeObservers !== 0 && node.doc[$observed]) queueTreeMutationRecord(node, null, nodes, null, null);
  return nodes;
}

function canBatchMutations(doc: Document): boolean {
  return (
    (activeObservers === 0 || !doc[$observed]) &&
    doc[$ranges] === null &&
    doc[$iterators] === null &&
    !doc[$shadowSeen] &&
    !doc[$customSeen]
  );
}

function canSpliceFragment(node: NodeImpl, parent: NodeImpl): boolean {
  // Fast path: detached DocumentFragment with no observers, ranges, iterators, slots, childNodes
  // list, hooks, past-names, external form names, or custom elements (e.g. innerHTML / parseFragment).
  // F_RANGE_MARKS: the marks are sticky and link() is what carries them to a new parent, so a
  // fragment that holds (or held) a node some live range once started or ended in takes the general
  // path. With no live range now, a later one on that node relies on its ancestors being marked.
  // Both documents must be clean: the fragment's children are adopted into `parent`'s document.
  return (
    canBatchMutations(parent.doc) &&
    (node.doc === parent.doc || canBatchMutations(node.doc)) &&
    (node.flags & (F_CHILD_LIST | F_CHILDREN_HOOK | F_PAST_NAMES | F_RANGE_MARKS)) === 0 &&
    !parent.doc[$externalFormNames]?.groups.size
  );
}

function spliceFragment(node: NodeImpl, parent: NodeImpl, child: NodeImpl | null, count: number): void {
  const doc = parent.doc;
  flushBlankedName(doc);
  // Account for removal from the fragment (step 4.1) in its document. Clear the pending
  // blanked name, advance its versions and release derived caches that may hold the children.
  const source = node.doc;
  if (source !== doc) {
    flushBlankedName(source);
    source[$version]++;
    source[$treeVersion]++;
  }
  source[$derived] = null;
  const connected = beginBatch(parent, doc);
  const first = node.first!;
  const last = node.last!;
  node.first = null;
  node.last = null;
  node.childCount = 0;
  // The splice bypasses unlink/link. Neither collection may retain its old members.
  if ((node.flags & F_CHILD_ELEMENTS) !== 0) dropChildElements(node);
  if ((parent.flags & F_CHILD_ELEMENTS) !== 0) dropChildElements(parent);
  if (child === null && (parent.flags & F_CHILD_LIST) === 0 && node.doc === doc) {
    if (!connected) {
      // Detached parent: splice the entire sibling chain in O(1).
      const prevLast = parent.last;
      if (prevLast === null) {
        parent.first = first;
      } else {
        prevLast.next = first;
        first.prev = prevLast;
      }
      parent.last = last;
      parent.childCount += count;
      if ((parent.flags & F_CHILD_ELEMENTS) !== 0) ensureCollectionIndexGetters(parent.childCount);
      for (let c: NodeImpl | null = first; c !== null; c = c.next) c.parent = parent;
      if (doc[$descendantCollections]) descendantsInserted(parent, first, last);
    } else {
      // Connected parent: link and connect each child in order so hooks (e.g. <details name>)
      // never observe later fragment siblings before their turn, while sharing one try/finally.
      const outer = connecting;
      try {
        for (let c: NodeImpl | null = first; c !== null;) {
          const next: NodeImpl | null = c.next;
          const prevLast = parent.last;
          c.parent = parent;
          c.prev = prevLast;
          c.next = null;
          if (prevLast === null) parent.first = c;
          else prevLast.next = c;
          parent.last = c;
          parent.childCount++;
          if (doc[$descendantCollections]) descendantsInserted(parent, c);
          if ((parent.flags & F_CHILD_ELEMENTS) !== 0) childElementInserted(parent, c, null);
          invalidateBaseBeforeConnecting(c, doc);
          if (c.first === null && (c.flags & (F_CONNECT_HOOK | F_HAS_SHADOW)) === 0) {
            markConnected(c, doc);
          } else {
            connecting = c;
            connectNodes(c, doc);
          }
          c = next;
        }
      } finally {
        connecting = outer;
      }
    }
  } else {
    for (let c: NodeImpl | null = first; c !== null; c = c.next) c.parent = null;
    const bit = count > 1 && child !== null ? suspendChildList(parent) : 0;
    for (let c: NodeImpl | null = first; c !== null;) {
      const next: NodeImpl | null = c.next;
      c.prev = null;
      c.next = null;
      insertOne(c, parent, child, doc, connected);
      c = next;
    }
    resumeChildList(parent, bit);
  }
  finishBatch(parent, first === last ? first : null, doc);
}

function beginBatch(parent: NodeImpl, doc: Document): boolean {
  const connected = (parent.flags & F_CONNECTED) !== 0;
  // Connected steps can read version-stamped caches. Advance the versions before they run,
  // as the removals from the fragment used to. The bump at the end invalidates anything they
  // cached mid-insert; the base cache is also dirtied between siblings when needed.
  if (connected) {
    doc[$version]++;
    doc[$treeVersion]++;
  }
  return connected;
}

function finishBatch(parent: NodeImpl, changed: NodeImpl | null, doc: Document): void {
  childrenChanged(parent, changed);
  doc[$version]++;
  doc[$treeVersion]++;
  if (ceReactionsPending) flushCEReactions();
}

function insertOne(node: NodeImpl, parent: NodeImpl, child: NodeImpl | null, doc: Document, connected: boolean): void {
  // Adopt (removes from the old parent, re-homes the subtree's node document).
  if (node.parent !== null || node.doc !== doc) adopt(node, doc);
  link(node, parent, child);
  if (connected) connectSubtree(node, doc);
}

let connecting: NodeImpl | null = null;

/**
 * For connected steps: the root of the subtree (or shadow tree) being connected, else null. Its
 * nodes after the current one are in the tree but not connected yet, while
 * https://dom.spec.whatwg.org/#concept-node-insert runs every insertion step with all of them in.
 */
export function connectingRoot(): NodeImpl | null {
  return connecting;
}

/** Mark a newly inserted subtree connected; maintain the id index; run connected hooks. */
function connectSubtree(root: NodeImpl, doc: Document): void {
  invalidateBaseBeforeConnecting(root, doc);
  if (root.first === null && (root.flags & (F_CONNECT_HOOK | F_HAS_SHADOW)) === 0) {
    markConnected(root, doc);
    return;
  }
  const outer = connecting;
  connecting = root;
  try {
    connectNodes(root, doc);
  } finally {
    connecting = outer;
  }
}

function invalidateBaseBeforeConnecting(root: NodeImpl, doc: Document): void {
  // The subtree is already linked. A base anywhere in it can affect the first
  // connected step, even if the walk hasn't reached that base yet. Checking at
  // each link also handles a base between two frames spliced from one fragment.
  if ((root.first !== null || root.tag === T.base) && doc[$baseVersion] !== null) doc[$baseVersion] = -1;
}

function markConnected(node: NodeImpl, doc: Document): void {
  node.flags |= F_CONNECTED;
  if (node.type === ELEMENT_NODE && doc[$ids] !== null) {
    doc[$idScanSize]++;
    if (node.id !== "") doc._idAdd(node);
  }
}

function connectNodes(root: NodeImpl, doc: Document): void {
  for (let n: NodeImpl | null = root; n !== null; n = nextInTree(n, root)) {
    markConnected(n, doc);
    if (n.type === ELEMENT_NODE) {
      if ((n.flags & F_CONNECT_HOOK) !== 0) (n.node as Element)._connectedSteps();
      if ((n.flags & F_HAS_SHADOW) !== 0) connectSubtree((n.node as Element)[$shadowRoot]![$impl], doc);
    }
  }
}

/**
 * Connect the children of a document whose tree was built detached (deep `cloneNode` of a
 * Document: https://dom.spec.whatwg.org/#concept-node-clone step 6 appends the copied children
 * with the insert algorithm, so they become connected, are id-indexed and run their connected
 * steps). Not used on any hot path.
 */
export function connectDetachedChildren(docImpl: NodeImpl): void {
  const doc = docImpl.node as Document;
  for (let c = docImpl.first; c !== null; c = c.next) connectSubtree(c, doc);
  doc[$version]++;
  doc[$treeVersion]++;
  checkExternalNames(doc, docImpl);
}

function disconnectSubtree(root: NodeImpl, doc: Document): void {
  for (let n: NodeImpl | null = root; n !== null; n = nextInTree(n, root)) {
    n.flags &= ~F_CONNECTED;
    if (n.type === ELEMENT_NODE) {
      if (doc[$ids] !== null) {
        doc[$idScanSize]--;
        if (n.id !== "") doc._idRemove(n);
      }
      // Focus fixup rule: https://html.spec.whatwg.org/#focus-fixup-rule
      if (doc[$focused] === n) doc[$focused] = null;
      if ((n.flags & F_CONNECT_HOOK) !== 0) (n.node as Element)._disconnectedSteps();
      if ((n.flags & F_HAS_SHADOW) !== 0) disconnectSubtree((n.node as Element)[$shadowRoot]![$impl], doc);
    }
  }
}

function childrenChanged(parent: NodeImpl, changed: NodeImpl | null): void {
  if ((parent.flags & F_CHILDREN_HOOK) !== 0) (parent.node as Element)._childrenChangedSteps(changed);
}

/** https://dom.spec.whatwg.org/#concept-node-pre-remove */
export function preRemove(child: NodeImpl, parent: NodeImpl): NodeImpl {
  if (child.parent !== parent) {
    throw new DOMException("The node to be removed is not a child of this node.", "NotFoundError");
  }
  remove(child, false);
  return child;
}

/** https://dom.spec.whatwg.org/#concept-node-remove */
export function remove(node: NodeImpl, suppressObservers: boolean): void {
  const parent = node.parent!;
  const doc = parent.doc;
  // Steps 2-6: live ranges and NodeIterator pre-removing steps (only when any exist).
  if (doc[$ranges] !== null && ((node.flags & F_RANGE_MARKS) !== 0 || (parent.flags & F_RANGE) !== 0))
    rangesBeforeRemove(node, parent);
  if (doc[$iterators] !== null) iteratorsBeforeRemove(node);
  // An element whose `name` is "" for now must not be kept by the document once it is removed.
  flushBlankedName(doc);
  // Steps 7-8.
  const oldPrevious = node.prev;
  const oldNext = node.next;
  // Step 10.
  unlink(node);
  // Steps 11-13: slot assignment bookkeeping.
  if (doc[$shadowSeen]) slotsAfterRemove(node, parent);
  // Steps 14-15 (+ this implementation's connectedness/id/focus bookkeeping).
  const wasConnected = (node.flags & F_CONNECTED) !== 0;
  if (wasConnected) disconnectSubtree(node, doc);
  if ((node.flags & F_PAST_NAMES) !== 0) checkNamesInSubtree(node);
  if (activeObservers !== 0 && doc[$observed]) {
    // Step 16: transient registered observers.
    addTransientObservers(parent, node);
    // Step 17.
    if (!suppressObservers) queueTreeMutationRecord(parent, null, node, oldPrevious, oldNext);
  }
  // Step 18.
  childrenChanged(parent, node);
  doc[$version]++;
  doc[$treeVersion]++;
  checkExternalNames(doc, node);
  // Version-stamped derived caches may still reference the removed subtree: drop them now
  // instead of on their next (maybe never) lookup (nodes/derived.ts).
  doc[$derived] = null;
  // Custom element reactions queued by hooks above (html agent; see create.ts). Keep last.
  // Only a connected removal can have queued any (disconnectedCallback); reactions queued
  // earlier by the calling API (e.g. for the fragment children an insert detaches first) wait
  // for that API's own flush point, as with [CEReactions].
  if (ceReactionsPending && wasConnected) flushCEReactions();
}

/**
 * https://dom.spec.whatwg.org/#move (ParentNode.moveBefore). A separate primitive from remove +
 * insert: the node keeps its connectedness, node document, focus and element state; no
 * removing/insertion (connected/disconnected) steps run. Not on any hot path.
 */
export function move(node: NodeImpl, newParent: NodeImpl, child: NodeImpl | null): void {
  // Step 1 (also guarantees same connectedness and node document).
  if (shadowIncludingRoot(newParent) !== shadowIncludingRoot(node)) {
    throw hierarchyError("The new parent is not in the same shadow-including tree as the node to move.");
  }
  // Steps 2-6.
  if (isHostIncludingInclusiveAncestor(node, newParent))
    throw hierarchyError("The node to move is an ancestor of the new parent.");
  if (child !== null && child.parent !== newParent) {
    throw new DOMException("The reference child is not a child of this node.", "NotFoundError");
  }
  const nt = node.type;
  if (nt !== ELEMENT_NODE && !isCharacterData(nt))
    throw hierarchyError("Only elements and character data nodes can be moved.");
  if (newParent.type === DOCUMENT_NODE) {
    if (nt === TEXT_NODE) throw hierarchyError("Nodes of this type cannot be moved into a document.");
    if (nt === ELEMENT_NODE && elementConflicts(newParent, child, null))
      throw hierarchyError("A document can have only one document element.");
  }
  // Step 7-8.
  const oldParent = node.parent!;
  const doc = newParent.doc;
  // Steps 9-10: live range and NodeIterator pre-remove steps.
  if (doc[$ranges] !== null && ((node.flags & F_RANGE_MARKS) !== 0 || (oldParent.flags & F_RANGE) !== 0))
    rangesBeforeRemove(node, oldParent);
  if (doc[$iterators] !== null) iteratorsBeforeRemove(node);
  // Steps 11-13.
  const oldPreviousSibling = node.prev;
  const oldNextSibling = node.next;
  unlink(node);
  // Steps 14-16: slot assignment after the removal half.
  if (doc[$shadowSeen]) slotsAfterRemove(node, oldParent);
  // Step 17.
  if (activeObservers !== 0 && doc[$observed]) addTransientObservers(oldParent, node);
  // Step 18: live ranges after the insertion point.
  if (doc[$ranges] !== null && child !== null && (newParent.flags & F_RANGE) !== 0)
    rangesAfterInsert(newParent, child, 1);
  // Steps 19-20.
  const newPreviousSibling = child === null ? newParent.last : child.prev;
  link(node, newParent, child);
  // Steps 21-23: slot assignment after the insertion half.
  if (doc[$shadowSeen]) slotsAfterInsert(newParent, node, null);
  // Step 24: moving steps (custom element connectedMoveCallback is the html agent's hook).
  for (let n: NodeImpl | null = node; n !== null; n = nextInTree(n, node)) {
    if (n.type === ELEMENT_NODE && (n.flags & F_CONNECT_HOOK) !== 0)
      (n.node as Element)._movingSteps(n === node, oldParent);
  }
  if ((node.flags & F_PAST_NAMES) !== 0) checkNamesInSubtree(node);
  // Steps 25-26.
  if (activeObservers !== 0 && doc[$observed]) {
    queueTreeMutationRecord(oldParent, null, node, oldPreviousSibling, oldNextSibling);
    queueTreeMutationRecord(newParent, node, null, newPreviousSibling, child);
  }
  // This implementation's state that depends on child lists (<option>, <style>, <title>, ...).
  childrenChanged(oldParent, node);
  if (newParent !== oldParent) childrenChanged(newParent, node);
  doc[$version]++;
  doc[$treeVersion]++;
  checkExternalNames(doc, node);
  if (ceReactionsPending) flushCEReactions();
}

/** https://dom.spec.whatwg.org/#concept-node-replace */
export function replace(child: NodeImpl, node: NodeImpl, parent: NodeImpl): NodeImpl {
  // Steps 1-6.
  ensurePreInsertionValidity(node, parent, child, REPLACING);
  // Steps 7-9.
  let reference = child.next;
  if (reference === node) reference = node.next;
  let previousSibling = child.prev;
  if (previousSibling === node) previousSibling = node.prev;
  // Step 11: adopt node (removing it from its old parent, with a mutation record).
  if (node.parent !== null || node.doc !== parent.doc) adopt(node, parent.doc);
  // Steps 12-13.
  let removed: NodeImpl | null = null;
  if (child.parent !== null) {
    removed = child;
    remove(child, true);
  }
  const added = node.type === DOCUMENT_FRAGMENT_NODE ? snapshotChildren(node) : node;
  insert(node, parent, reference, true);
  if (activeObservers !== 0 && parent.doc[$observed])
    queueTreeMutationRecord(parent, added, removed, previousSibling, reference);
  return child;
}

/** https://dom.spec.whatwg.org/#concept-node-replace-all */
export function replaceAll(node: NodeImpl | null, parent: NodeImpl): void {
  const first = parent.first;
  // Fast path: nothing to remove.
  if (first === null) {
    if (node !== null) insert(node, parent, null, false);
    return;
  }
  // Fast path: single existing child and no observers (e.g. `el.textContent = ...`).
  if (first.next === null && (activeObservers === 0 || !parent.doc[$observed])) {
    remove(first, true);
    if (node !== null) insert(node, parent, null, true);
    return;
  }
  // Fast path: multi-child bulk clear with no observers, ranges, iterators, slots, children hook,
  // external form names, or custom elements (e.g. `container.innerHTML = ...` / `replaceChildren()`).
  if (
    canBatchMutations(parent.doc) &&
    (parent.flags & F_CHILDREN_HOOK) === 0 &&
    !parent.doc[$externalFormNames]?.groups.size
  ) {
    return replaceUnobservedChildren(node, parent);
  }
  const removed = snapshotChildren(parent);
  const added =
    activeObservers !== 0 && node?.type === DOCUMENT_FRAGMENT_NODE && (parent.doc[$observed] || node.doc[$observed])
      ? snapshotChildren(node)
      : node;
  const bit = suspendChildList(parent);
  for (let i = 0; i < removed.length; i++) remove(removed[i], true);
  if (node !== null) insert(node, parent, null, true);
  resumeChildList(parent, bit);
  if (activeObservers !== 0 && parent.doc[$observed]) queueTreeMutationRecord(parent, added, removed, null, null);
}

function replaceUnobservedChildren(node: NodeImpl | null, parent: NodeImpl): void {
  const doc = parent.doc;
  flushBlankedName(doc);
  const bit = suspendChildList(parent);
  const connected = (parent.flags & F_CONNECTED) !== 0;
  while (parent.first !== null) {
    const c = parent.first;
    const next = c.next;
    parent.first = next;
    if (next !== null) next.prev = null;
    else parent.last = null;
    parent.childCount--;
    c.parent = null;
    c.prev = null;
    c.next = null;
    if (connected) disconnectSubtree(c, doc);
    if ((c.flags & F_PAST_NAMES) !== 0) checkNamesInSubtree(c);
  }
  doc[$version]++;
  doc[$treeVersion]++;
  doc[$derived] = null;
  if (node !== null) insert(node, parent, null, true);
  resumeChildList(parent, bit);
  if (ceReactionsPending && connected) flushCEReactions();
}

/** https://dom.spec.whatwg.org/#concept-node-adopt */
export function adopt(node: NodeImpl, doc: Document): void {
  const oldDoc = node.doc;
  if (node.parent !== null) remove(node, false);
  if (oldDoc !== doc) {
    // A detached root can still have live collection snapshots in its previous document.
    oldDoc[$derived] = null;
    // Sticky per-document gates follow the nodes (one way): an observer registration, a shadow
    // root or a custom element in the subtree keeps working in its new document.
    if (oldDoc[$observed]) doc[$observed] = true;
    if (oldDoc[$descendantCollections]) doc[$descendantCollections] = true;
    if (oldDoc[$shadowSeen]) doc[$shadowSeen] = true;
    if (oldDoc[$customSeen]) doc[$customSeen] = true;
    // Per-node caches (style, roles, names, hidden bits) are stamped with the node document's
    // version. Versions only grow, so moving past the old document's means no entry stamped
    // there can ever match one of this document's.
    if (doc[$version] <= oldDoc[$version]) doc[$version] = oldDoc[$version] + 1;
    setNodeDocument(node, doc);
    checkExternalNames(oldDoc, node);
    if (oldDoc[$ranges] !== null) rangesAdopt(node, oldDoc);
    if (oldDoc[$iterators] !== null) iteratorsAdopt(node, oldDoc);
    // Step 3.2: adopting steps (template contents, custom element adoptedCallback via the html
    // agent's hook). Run after re-homing the whole subtree, in tree order.
    runAdoptingSteps(node, oldDoc);
  }
}

/** Adopting steps over the shadow-including inclusive descendants of `root`, in shadow-including tree order. */
function runAdoptingSteps(root: NodeImpl, oldDoc: Document): void {
  for (let n: NodeImpl | null = root; n !== null; n = nextInTree(n, root)) {
    if ((n.flags & F_ADOPT_HOOK) !== 0) (n.node as Element)._adoptingSteps(oldDoc);
    if ((n.flags & F_HAS_SHADOW) !== 0) runAdoptingSteps((n.node as Element)[$shadowRoot]![$impl], oldDoc);
  }
}

/** Set the node document of `root`'s shadow-including inclusive descendants (and their Attr nodes) to `doc`. */
function setNodeDocument(root: NodeImpl, doc: Document): void {
  const html = doc[$isHTML];
  for (let n: NodeImpl | null = root; n !== null; n = nextInTree(n, root)) {
    if ((n.flags & F_HAS_STYLE_ATTR) !== 0) {
      noteInlineStyle(n.doc, -1);
      noteInlineStyle(doc, 1);
    }
    // A record can also hold the old tree's sheet index and selector dependencies.
    if (n.cache !== null) (n.cache as NodeCache).style = null;
    n.doc = doc;
    if (n.type === ELEMENT_NODE) {
      // F_HTML depends on the node document being an HTML document.
      if (n.ns === HTML_NS && html) n.flags |= F_HTML;
      else n.flags &= ~F_HTML;
      if ((n.flags & F_FORM_ATTR) !== 0) doc[$formAttrSeen] = true;
      if (n.tag === T.base) doc[$baseVersion] = -1;
      if (isTableCollapseTag(n.tag)) doc[$tableCollapseTagSeen] = true;
      if (n.tag === T.fieldset && findAttributeByNamespace(n, null, "disabled") !== null)
        doc[$disabledFieldsetSeen] = true;
      const attrs = n.attrs;
      if (attrs !== null) {
        for (let i = 0; i < attrs.length; i++) {
          const a = attrs[i].attr;
          if (a !== null) a[$impl].doc = doc;
        }
      }
      if ((n.flags & F_HAS_SHADOW) !== 0) {
        // Shadow roots have no parent to remove from; their stylesheets move with them.
        const shadow = (n.node as Element)[$shadowRoot]![$impl];
        const oldCSS = shadow.doc[$css] as DocCSS | null;
        setNodeDocument(shadow, doc);
        oldCSS?.adoptShadowRoot(shadow);
      }
    }
  }
}

/**
 * Fast path for `ParentNode.append(a, b, ...)` on an Element when every argument is already a
 * detached same-document non-fragment/non-doctype Node that cannot be an ancestor of `parent`,
 * and no observers/ranges/iterators/slots/external-forms/custom-elements are active.
 * Returns true if handled directly without allocating an intermediate DocumentFragment.
 */
export function tryAppendElements(nodes: readonly unknown[], parent: NodeImpl): boolean {
  const doc = parent.doc;
  if (parent.type !== ELEMENT_NODE || !canBatchMutations(doc) || doc[$externalFormNames]?.groups.size) return false;
  const n = nodes.length;
  if (!canAppendAll(nodes, parent, doc)) return false;
  const connected = beginBatch(parent, doc);
  for (let i = 0; i < n; i++) {
    const c = (nodes[i] as { [$impl]: NodeImpl })[$impl];
    link(c, parent, null);
    if (connected) connectSubtree(c, doc);
  }
  finishBatch(parent, n === 1 ? (nodes[0] as { [$impl]: NodeImpl })[$impl] : null, doc);
  return true;
}

function canAppendAll(nodes: readonly unknown[], parent: NodeImpl, doc: Document): boolean {
  const n = nodes.length;
  // Duplicate arguments in the same append(a, a) call must fall back to spec fragment semantics.
  // A scan of the earlier arguments finds them in the few a call usually has; a long list
  // (`append(...rows)`) would make that quadratic, so it uses a set.
  const seen: Set<unknown> | null = n > 8 ? new Set() : null;
  for (let i = 0; i < n; i++) {
    const raw = nodes[i];
    if (typeof raw !== "object" || raw === null || !($impl in raw)) return false;
    const c = (raw as { [$impl]: NodeImpl })[$impl];
    if (
      // Not the node itself (a Proxy of one answers `$impl` too): two arguments can then be the
      // same node without being the same object, and linking it twice makes it its own sibling.
      c.node !== raw ||
      c === parent ||
      c.parent !== null ||
      c.doc !== doc ||
      (c.type !== ELEMENT_NODE && c.type !== TEXT_NODE && c.type !== COMMENT_NODE) ||
      (parent.parent !== null &&
        (c.first !== null || (c.flags & F_HAS_SHADOW) !== 0 || c.tag === T.template) &&
        isHostIncludingInclusiveAncestor(c, parent))
    ) {
      return false;
    }
    if (seen !== null) {
      if (seen.has(raw)) return false;
      seen.add(raw);
    } else {
      for (let j = 0; j < i; j++) if (nodes[j] === raw) return false;
    }
  }
  return true;
}

/**
 * Fast append used by the HTML parser and cloning while building a DETACHED tree:
 * no validity checks, no mutation records, no hooks, no version bump.
 * `parent` must not be connected and `node` must be a fresh detached node of `parent.doc`.
 */
export function appendDetached(node: NodeImpl, parent: NodeImpl): void {
  node.parent = parent;
  const last = parent.last;
  node.prev = last;
  node.next = null;
  if (last === null) parent.first = node;
  else last.next = node;
  parent.last = node;
  parent.childCount++;
  // A custom element's constructor can read `this.childNodes` while its clone is being built
  // (an upgrade flushed by cloning a <template> earlier in the subtree): keep that list current.
  if ((parent.flags & F_CHILD_LIST) !== 0) NodeList._appended(parent.node[$childNodes]!, node.node);
  if ((parent.flags & F_CHILD_ELEMENTS) !== 0) childElementInserted(parent, node, null);
  if (parent.doc[$customSeen] && parent.doc[$descendantCollections]) descendantsInserted(parent, node);
}

/** Link `node` (detached, same document) into `parent` before `child` with no bookkeeping. Range/clone helpers only. */
export function insertDetached(node: NodeImpl, parent: NodeImpl, child: NodeImpl | null): void {
  link(node, parent, child);
}
