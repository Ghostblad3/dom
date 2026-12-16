// Shadow DOM slot assignment.
// https://dom.spec.whatwg.org/#light-tree-slotables
//
// OWNER: dom-core. Slot state lives in module-level WeakMaps keyed by NodeImpl so no node class
// grows fields for a feature most tests never use. The mutation algorithms call in here only
// when the node document is `[$shadowSeen]` (a shadow root has been attached to an element of it,
// or of a document it adopted nodes from), so shadow roots in other windows cost nothing.
//
// HTMLSlotElement (html agent) implements assignedNodes()/assignedElements()/assign() on top of
// the exported functions; `Element.assignedSlot` / `Text.assignedSlot` use `findSlot`.

import { ELEMENT_NODE, F_HAS_SHADOW, F_SHADOW_ROOT, HTML_NS, TEXT_NODE } from "./constants.ts";
import type { NodeImpl } from "./NodeImpl.ts";
import type { Element } from "./Element.ts";
import type { ShadowRoot } from "./ShadowRoot.ts";
import type { Document } from "./Document.ts";
import { attr } from "./attributes.ts";
import { nextInTree, treeRoot } from "./traverse.ts";
import { T } from "./tags.ts";
import { signalSlotChange } from "../observers/queue.ts";
import { $impl, $shadowRoot, $shadowSeen } from "../keys.ts";

/** A shadow root was attached to an element of `doc`: slot bookkeeping is on for it from now on. */
export function _shadowRootAttached(doc: Document): void {
  doc[$shadowSeen] = true;
}

/** slot → assigned nodes (https://dom.spec.whatwg.org/#slot-assigned-nodes). */
const assignedNodesOf = new WeakMap<NodeImpl, NodeImpl[]>();
/** slottable → assigned slot (https://dom.spec.whatwg.org/#slotable-assigned-slot). */
const assignedSlotOf = new WeakMap<NodeImpl, NodeImpl>();
// A manual assignment survives detachment so that moving the node back restores it.
// Either endpoint can outlive the other, even when they belong to different documents.
class ManualAssignment extends WeakRef<NodeImpl> {
  declare slot: WeakRef<NodeImpl>;
  constructor(node: NodeImpl, slot: WeakRef<NodeImpl>) {
    super(node);
    this.slot = slot;
  }
}
/** https://dom.spec.whatwg.org/#slot-manually-assigned-nodes */
const manuallyAssignedOf = new WeakMap<NodeImpl, Set<ManualAssignment>>();
/** https://dom.spec.whatwg.org/#slottable-manual-slot-assignment */
const manualSlotOf = new WeakMap<NodeImpl, ManualAssignment>();
const collectedSlottables = new FinalizationRegistry<ManualAssignment>((assignment) => {
  const slot = assignment.slot.deref();
  if (slot !== undefined) manuallyAssignedOf.get(slot)?.delete(assignment);
});

const EMPTY: NodeImpl[] = [];

export function isSlot(n: NodeImpl): boolean {
  return n.type === ELEMENT_NODE && n.tag === T.slot && n.ns === HTML_NS;
}

function isSlottable(n: NodeImpl): boolean {
  return n.type === ELEMENT_NODE || n.type === TEXT_NODE;
}

function shadowOf(host: NodeImpl): ShadowRoot | null {
  return (host.flags & F_HAS_SHADOW) !== 0 ? ((host.node as Element)[$shadowRoot] ?? null) : null;
}

/** https://dom.spec.whatwg.org/#slot-name */
function slotName(slot: NodeImpl): string {
  return attr(slot, "name") ?? "";
}

/** https://dom.spec.whatwg.org/#slotable-name */
function slottableName(n: NodeImpl): string {
  return n.type === ELEMENT_NODE ? (attr(n, "slot") ?? "") : "";
}

/** https://dom.spec.whatwg.org/#find-a-slot */
export function findSlot(slottable: NodeImpl, open: boolean): NodeImpl | null {
  const parent = slottable.parent;
  if (parent === null) return null;
  const shadow = shadowOf(parent);
  if (shadow === null) return null;
  if (open && shadow.mode !== "open") return null;
  const root = shadow[$impl];
  if (shadow.slotAssignment === "manual") {
    const slot = manualSlotOf.get(slottable)?.slot.deref();
    return slot !== undefined && treeRoot(slot) === root ? slot : null;
  }
  return firstSlotNamed(root, slottableName(slottable));
}

function firstSlotNamed(root: NodeImpl, name: string): NodeImpl | null {
  for (let n = root.first; n !== null; n = nextInTree(n, root)) {
    if (isSlot(n) && slotName(n) === name) return n;
  }
  return null;
}

/** https://dom.spec.whatwg.org/#find-slotables */
export function findSlottables(slot: NodeImpl): NodeImpl[] {
  const result: NodeImpl[] = [];
  const root = treeRoot(slot);
  if ((root.flags & F_SHADOW_ROOT) === 0) return result;
  const shadow = root.node as ShadowRoot;
  const host = root.fragmentHost!;
  if (shadow.slotAssignment === "manual") {
    const manual = manuallyAssignedOf.get(slot);
    if (manual !== undefined) {
      for (const assignment of manual) {
        const node = assignment.deref();
        if (node?.parent === host) result.push(node);
      }
    }
    return result;
  }
  const name = slotName(slot);
  // Only the first slot of this name can receive children. Check once before scanning the host.
  if (host.first === null || firstSlotNamed(root, name) !== slot) return result;
  for (let c: NodeImpl | null = host.first; c !== null; c = c.next) {
    if (isSlottable(c) && slottableName(c) === name) result.push(c);
  }
  return result;
}

/** https://dom.spec.whatwg.org/#find-flattened-slotables */
export function findFlattenedSlottables(slot: NodeImpl): NodeImpl[] {
  const result: NodeImpl[] = [];
  if ((treeRoot(slot).flags & F_SHADOW_ROOT) === 0) return result;
  let slottables = findSlottables(slot);
  if (slottables.length === 0) {
    slottables = [];
    for (let c = slot.first; c !== null; c = c.next) if (isSlottable(c)) slottables.push(c);
  }
  for (const node of slottables) {
    if (isSlot(node) && (treeRoot(node).flags & F_SHADOW_ROOT) !== 0) {
      for (const t of findFlattenedSlottables(node)) result.push(t);
    } else {
      result.push(node);
    }
  }
  return result;
}

/** https://dom.spec.whatwg.org/#assign-slotables */
export function assignSlottables(slot: NodeImpl): void {
  updateSlotAssignment(slot, findSlottables(slot));
}

function updateSlotAssignment(slot: NodeImpl, slottables: NodeImpl[]): void {
  const old = assignedNodesOf.get(slot) ?? EMPTY;
  let identical = old.length === slottables.length;
  if (identical) {
    for (let i = 0; i < old.length; i++) {
      if (old[i] !== slottables[i]) {
        identical = false;
        break;
      }
    }
  }
  if (!identical) {
    signalSlotChange(slot);
    // An earlier slot in this pass may already have claimed a moved node. Clear only
    // back-references that still point here.
    if (old.length !== 0) {
      const kept = new Set(slottables);
      for (const n of old) if (assignedSlotOf.get(n) === slot && !kept.has(n)) assignedSlotOf.delete(n);
    }
  }
  if (slottables.length === 0) assignedNodesOf.delete(slot);
  else assignedNodesOf.set(slot, slottables);
  for (const s of slottables) assignedSlotOf.set(s, slot);
}

/** https://dom.spec.whatwg.org/#assign-slotables-for-a-tree */
export function assignSlottablesForTree(root: NodeImpl): void {
  const host = (root.flags & F_SHADOW_ROOT) !== 0 ? root.fragmentHost! : null;
  if (host?.first == null || (root.node as ShadowRoot).slotAssignment === "manual") {
    // Manual assignments use each slot's own ordered list. Empty hosts and detached
    // subtrees can still have old assignments to clear.
    for (let n: NodeImpl | null = root; n !== null; n = nextInTree(n, root)) if (isSlot(n)) assignSlottables(n);
    return;
  }
  // Don't allocate an index or an array of slots for a tree with at most one slot.
  let first: NodeImpl | null = null;
  let slots: NodeImpl[] | undefined;
  for (let n = root.first; n !== null; n = nextInTree(n, root)) {
    if (!isSlot(n)) continue;
    if (first === null) first = n;
    else (slots ??= [first]).push(n);
  }
  if (slots === undefined) {
    if (first !== null) assignSlottables(first);
    return;
  }

  // This index is local to the pass: each light child looks up its slot once, rather than
  // each slot scanning all of the host's children. Walking the host preserves child order.
  const firstByName = new Map<string, number>();
  // Named slots with no matches (including duplicates) do not need an array of their own.
  const assigned: (NodeImpl[] | undefined)[] = new Array(slots.length);
  for (let i = 0; i < slots.length; i++) {
    const name = slotName(slots[i]);
    if (!firstByName.has(name)) firstByName.set(name, i);
  }
  for (let c: NodeImpl | null = host.first; c !== null; c = c.next) {
    if (!isSlottable(c)) continue;
    const i = firstByName.get(slottableName(c));
    if (i !== undefined) (assigned[i] ??= []).push(c);
  }
  // Apply assignments in shadow tree order to preserve slotchange order. A later duplicate
  // can have an empty new assignment but still need to lose the children it held before.
  for (let i = 0; i < slots.length; i++) updateSlotAssignment(slots[i], assigned[i] ?? EMPTY);
}

/** https://dom.spec.whatwg.org/#assign-a-slot */
export function assignASlot(slottable: NodeImpl): void {
  const slot = findSlot(slottable, false);
  if (slot !== null) assignSlottables(slot);
}

// A slot's assigned nodes are always its find-slottables result (every mutation that can change
// one reassigns it). Removing a child preserves the order of the remaining assignments in
// either mode. With named assignment, appending the host's last child also preserves that order.

/** Assign a slottable just appended as the host's last child; false when the full algorithm must run. */
function assignAppended(slottable: NodeImpl, shadow: ShadowRoot): boolean {
  // Already assigned: an earlier node of the same inserted fragment recomputed this slot.
  if (shadow.slotAssignment === "manual" || assignedSlotOf.has(slottable)) return false;
  const slot = findSlot(slottable, false);
  if (slot === null) return true;
  const old = assignedNodesOf.get(slot);
  if (old === undefined) assignedNodesOf.set(slot, [slottable]);
  else old.push(slottable);
  assignedSlotOf.set(slottable, slot);
  signalSlotChange(slot);
  return true;
}

function unassignRemoved(node: NodeImpl, slot: NodeImpl): void {
  const old = assignedNodesOf.get(slot)!;
  if (old.length === 1) assignedNodesOf.delete(slot);
  else old.splice(old.indexOf(node), 1);
  assignedSlotOf.delete(node);
  signalSlotChange(slot);
}

function hasSlotDescendant(node: NodeImpl): boolean {
  for (let n: NodeImpl | null = node; n !== null; n = nextInTree(n, node)) if (isSlot(n)) return true;
  return false;
}

function isEmptyShadowSlot(parent: NodeImpl): boolean {
  return (
    isSlot(parent) &&
    (treeRoot(parent).flags & F_SHADOW_ROOT) !== 0 &&
    (assignedNodesOf.get(parent) ?? EMPTY).length === 0
  );
}

/** https://dom.spec.whatwg.org/#concept-node-insert steps 7.4-7.6, for `node` or each of `nodes`. */
export function slotsAfterInsert(parent: NodeImpl, node: NodeImpl | null, nodes: NodeImpl[] | null): void {
  const count = nodes === null ? 1 : nodes.length;
  for (let i = 0; i < count; i++) {
    const n = nodes === null ? node! : nodes[i];
    if (n.parent !== parent) continue;
    // 7.4: parent is a shadow host and n is a slottable. The spec limits this to "named" slot
    // assignment; with "manual" assignment a node manually assigned while it was elsewhere is
    // revealed when it becomes a child of the host (find a slot checks the manual assignment),
    // which is what browsers and WPT shadow-dom/imperative-slot-api.html expect.
    const shadow = shadowOf(parent);
    if (shadow !== null && isSlottable(n) && (n.next !== null || !assignAppended(n, shadow))) assignASlot(n);
    // 7.5
    if (isEmptyShadowSlot(parent)) signalSlotChange(parent);
    // 7.6: assign slottables for a tree with n's root (only slots inside shadow trees matter).
    if (hasSlotDescendant(n)) {
      const root = treeRoot(n);
      if ((root.flags & F_SHADOW_ROOT) !== 0) assignSlottablesForTree(root);
    }
  }
}

/** https://dom.spec.whatwg.org/#concept-node-remove steps 11-13 (after unlinking). */
export function slotsAfterRemove(node: NodeImpl, parent: NodeImpl): void {
  const slot = assignedSlotOf.get(node);
  if (slot !== undefined) unassignRemoved(node, slot);
  if (isEmptyShadowSlot(parent)) signalSlotChange(parent);
  if (hasSlotDescendant(node)) {
    const parentRoot = treeRoot(parent);
    if ((parentRoot.flags & F_SHADOW_ROOT) !== 0) assignSlottablesForTree(parentRoot);
    assignSlottablesForTree(node);
  }
}

/**
 * Attribute change steps for `slot` (on slottables) and `name` (on slots).
 * https://dom.spec.whatwg.org/#slot-name (attribute change steps)
 * https://dom.spec.whatwg.org/#slotable-name (attribute change steps)
 */
export function slotsAttributeChanged(
  el: NodeImpl,
  localName: string,
  oldValue: string | null,
  value: string | null,
): void {
  if (localName === "name" && isSlot(el)) {
    if ((oldValue ?? "") === (value ?? "")) return;
    const root = treeRoot(el);
    if ((root.flags & F_SHADOW_ROOT) !== 0) assignSlottablesForTree(root);
  } else if (localName === "slot") {
    if ((oldValue ?? "") === (value ?? "")) return;
    const slot = assignedSlotOf.get(el);
    if (slot !== undefined) assignSlottables(slot);
    assignASlot(el);
  }
}

/** Assigned slot of a slottable (internal; no open-ness check). */
export function assignedSlot(n: NodeImpl): NodeImpl | null {
  return assignedSlotOf.get(n) ?? null;
}

/** https://dom.spec.whatwg.org/#dom-slotable-assignedslot — assigned slot only when its shadow root is open. */
export function openAssignedSlot(n: NodeImpl): NodeImpl | null {
  if (!n.doc[$shadowSeen]) return null;
  const slot = assignedSlotOf.get(n);
  if (slot === undefined) return null;
  const host = n.parent;
  if (host === null || (host.flags & F_HAS_SHADOW) === 0) return null;
  const shadow = (host.node as unknown as { [$shadowRoot]?: { mode?: string } | null })[$shadowRoot];
  return shadow != null && shadow.mode === "open" ? slot : null;
}

/** https://html.spec.whatwg.org/#dom-slot-assignednodes */
export function assignedNodes(slot: NodeImpl, flatten: boolean): NodeImpl[] {
  if (!flatten) return (assignedNodesOf.get(slot) ?? EMPTY).slice();
  return findFlattenedSlottables(slot);
}

/** https://html.spec.whatwg.org/#dom-slot-assignedelements */
export function assignedElements(slot: NodeImpl, flatten: boolean): NodeImpl[] {
  return assignedNodes(slot, flatten).filter((n) => n.type === ELEMENT_NODE);
}

/** https://html.spec.whatwg.org/#dom-slot-assign */
export function assignManually(slot: NodeImpl, nodes: NodeImpl[]): void {
  const previous = manuallyAssignedOf.get(slot);
  const next = new Set<ManualAssignment>();
  let slotRef: WeakRef<NodeImpl> | undefined;
  let otherSlots: Set<NodeImpl> | undefined;
  for (const node of nodes) {
    let assignment = manualSlotOf.get(node);
    if (assignment === undefined) {
      assignment = new ManualAssignment(node, (slotRef ??= new WeakRef(slot)));
      manualSlotOf.set(node, assignment);
      collectedSlottables.register(node, assignment, assignment);
    } else {
      const oldSlot = assignment.slot.deref();
      if (oldSlot !== slot) {
        if (oldSlot !== undefined) {
          manuallyAssignedOf.get(oldSlot)!.delete(assignment);
          (otherSlots ??= new Set()).add(oldSlot);
        }
        assignment.slot = slotRef ??= new WeakRef(slot);
      } else {
        slotRef ??= assignment.slot;
      }
    }
    next.add(assignment);
  }
  if (previous !== undefined) {
    for (const assignment of previous) {
      if (next.has(assignment)) continue;
      const node = assignment.deref();
      if (node !== undefined) manualSlotOf.delete(node);
      collectedSlottables.unregister(assignment);
    }
  }
  if (next.size === 0) manuallyAssignedOf.delete(slot);
  else manuallyAssignedOf.set(slot, next);
  // 5. Assign slottables for a tree with this's root (signals slot changes in tree order).
  const root = treeRoot(slot);
  if ((root.flags & F_SHADOW_ROOT) !== 0) assignSlottablesForTree(root);
  // Slots in other shadow trees that lost a node (the spec's step 5 only covers this's tree;
  // browsers and WPT imperative-slot-api-cross-shadow-root.html update them too).
  if (otherSlots !== undefined) {
    for (const other of otherSlots) if (treeRoot(other) !== root) assignSlottables(other);
  }
}

/** For `getTheParent`: a slottable's assigned slot (when its parent is a shadow host). */
export function assignedSlotForEventPath(n: NodeImpl): NodeImpl | null {
  if (!n.doc[$shadowSeen]) return null;
  const p = n.parent;
  if (p === null || (p.flags & F_HAS_SHADOW) === 0) return null;
  return assignedSlotOf.get(n) ?? null;
}
