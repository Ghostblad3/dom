// The event dispatch algorithm.
// https://dom.spec.whatwg.org/#concept-event-dispatch
//
// Hot-path notes (user-event dispatches ~13 events per click and React's root listens to all of
// them, so this runs on every interaction test; most paths are light DOM: no slots, no shadow
// roots, no touch targets, at most one element with activation behavior, and most items
// without a single listener):
// - The path lives in the shared strided `PATH` stack (see Event.ts) — no struct objects.
// - The walk is NodeImpl-centric: stepping to a plain parent reads `impl.parent` and
//   `parent.node`, never `node[$impl]` on the parent wrapper (a megamorphic keyed load, and a
//   Proxy trap on a <form>). "Get the parent" (https://dom.spec.whatwg.org/#get-the-parent) is
//   inlined for nodes (`nodeParentOf`, also behind `Node._getTheParent`); only a Document, a
//   Window and a non-node EventTarget go through their `_getTheParent` override. Nothing else
//   may override it.
// - Activation behavior: `_hasActivationBehavior` is read only on elements whose tag can have
//   it (activation.ts `mayHaveActivationBehavior`), so a click never does string-keyed reads
//   through a <form> Proxy or prototype-chain misses on <div>/<body>/Document/Window.
// - The spec updates event.target/relatedTarget/touch targets and eventPhase at *every* struct;
//   those values are only observable from listeners and after dispatch, so `invoke` runs (and
//   writes them) only for items with a matching chain or a possible legacy alias. Final values are applied
//   once at the end from the last struct the bubbling pass would have visited.
// - A platform event type nobody has ever listened for (`typeIdOf` is -1) has no listener to run on any
//   item: both passes are skipped (activation behavior and legacy webkit* types still apply).
// - Root tracking: computing "the root of X" for every path entry would be O(depth²). Walking
//   up through plain parent links keeps the same root, so it is recomputed only when the
//   path jumps (shadow root → host, slottable → assigned slot).
// - If the target's root is not a shadow root, it is a shadow-including inclusive ancestor of
//   every parent reached through "get the parent" (the walk never leaves its subtree before
//   reaching it, after which only a Window follows), so retargeting checks are skipped.

import {
  AT_TARGET,
  BUBBLING_PHASE,
  CAPTURING_PHASE,
  EF_BUBBLES,
  EF_CANCELED,
  EF_COMPOSED,
  EF_DISPATCH,
  EF_IN_PASSIVE_LISTENER,
  EF_MOUSE_EVENT,
  EF_SKIP_ACTIVATION,
  EF_STOP_IMMEDIATE,
  EF_STOP_PROPAGATION,
  EF_TOUCH_EVENT,
  EF_TRUSTED,
  NONE,
  PATH,
  PF_HAS_SHADOW_ADJUSTED_TARGET,
  PF_IN_SHADOW_TREE,
  PF_WINDOW,
  PF_ROOT_OF_CLOSED_TREE,
  PF_SLOT_IN_CLOSED_TREE,
  STRIDE,
  pathStack,
  type Event,
  exposedWindow,
  type EventState,
} from "./Event.ts";
import type { EventTarget } from "./EventTarget.ts";
import { mayHaveActivationBehavior, type ActivationTarget, type InputActivationState } from "./activation.ts";
import type { NodeImpl } from "../nodes/NodeImpl.ts";
import { DOCUMENT_NODE, ELEMENT_NODE, F_HAS_SHADOW, F_SHADOW_ROOT, TEXT_NODE } from "../nodes/constants.ts";
import { isShadowIncludingInclusiveAncestor, treeRoot } from "../nodes/traverse.ts";
import { reportException } from "./report.ts";
import {
  LISTENER_CAPTURE,
  LISTENER_ONCE,
  LISTENER_PASSIVE,
  LISTENER_REMOVED,
  firstListener,
  mayHaveCaptureListener,
  idForType,
  listenerSeqLimit,
  listenerAborted,
  removeListener,
  typeIdOf,
  type Listener,
  type ListenerType,
} from "./listeners.ts";
import { noteChangeDispatch } from "../html/forms/user-validity.ts";
import { $globalObject, $impl, $listeners, $window } from "../keys.ts";

type NodeLike = EventTarget & { [$impl]: NodeImpl };
type MaybeNode = EventTarget & { [$impl]?: NodeImpl };
type ShadowRootLike = { mode?: string };

// --- window.event ---------------------------------------------------------------------------
// https://html.spec.whatwg.org/#current-event — one value for the (single) current window.

let currentEvent: Event | undefined = undefined;

/** https://html.spec.whatwg.org/#dom-window-event — what `window.event` returns. */
export function getCurrentEvent(): Event | undefined {
  return currentEvent;
}

// --- post-dispatch hook (html top layer) ---------------------------------------------------

let postDispatchHook: ((event: Event, target: EventTarget) => void) | null = null;

/**
 * Installed by src/html/top-layer.ts once a document has a dialog or popover: called after
 * each dispatch with the original target, to run light dismiss for pointerdown/pointerup
 * (https://html.spec.whatwg.org/#run-light-dismiss-activities) and close requests for Escape
 * keydown (https://html.spec.whatwg.org/#close-requests). Null (no cost) until then.
 */
export function setPostDispatchHook(fn: ((event: Event, target: EventTarget) => void) | null): void {
  postDispatchHook = fn;
}

// --- slots ----------------------------------------------------------------------------------

let assignedSlotLookup: ((impl: NodeImpl) => EventTarget | null) | null = null;

/**
 * Installed by the shadow DOM implementation (dom-core) once slots exist: returns the
 * assigned slot of a slottable (Element/Text), or null. Until then no node is ever assigned
 * and the lookup costs nothing.
 * https://dom.spec.whatwg.org/#slotable-assigned-slot
 */
export function setAssignedSlotLookup(fn: ((impl: NodeImpl) => EventTarget | null) | null): void {
  assignedSlotLookup = fn;
}

/** Listener chains seen during capture, indexed by path offset. Cleared when dispatch returns. */
const HEADS: (Listener | undefined)[] = [];

function listenerHead(target: EventTarget, id: ListenerType): Listener | undefined {
  const slots = target[$listeners];
  return slots == null ? undefined : firstListener(slots, id);
}

/** Only children of shadow hosts (F_HAS_SHADOW) can be assigned to a slot: gate the lookup on it. */
function assignedSlot(impl: NodeImpl): EventTarget | null {
  if (assignedSlotLookup === null) return null;
  const parent = impl.parent;
  if (parent === null || (parent.flags & F_HAS_SHADOW) === 0) return null;
  if (impl.type !== ELEMENT_NODE && impl.type !== TEXT_NODE) return null;
  return assignedSlotLookup(impl);
}

function isAssigned(impl: NodeImpl): boolean {
  return assignedSlot(impl) !== null;
}

// --- get the parent -------------------------------------------------------------------------

/**
 * "Get the parent" for a node whose NodeImpl is `impl`.
 * https://dom.spec.whatwg.org/#get-the-parent — Node: its assigned slot, if any, else its
 * parent; ShadowRoot: null for a non-composed event whose path started inside it, otherwise
 * its host. Document and Window override `_getTheParent` instead (see the header).
 * The caller's fast path handles the plain-parent case inline; this covers the rest.
 */
function nodeParentOf(impl: NodeImpl, event: Event): EventTarget | null {
  const parent = impl.parent;
  if (parent !== null && (parent.flags & F_HAS_SHADOW) !== 0) {
    const slot = assignedSlot(impl);
    if (slot !== null) return slot;
  }
  if ((impl.flags & F_SHADOW_ROOT) !== 0) {
    const s = event._s;
    if ((s.flags & EF_COMPOSED) === 0 && s.pathLength > 0) {
      const first = (PATH[s.pathStart] as MaybeNode)[$impl];
      if (first !== undefined && treeRoot(first) === impl) return null;
    }
    return impl.fragmentHost!.node;
  }
  return parent?.node ?? null;
}

/** `Node._getTheParent` delegates here (the dispatch algorithm itself inlines it). */
export function nodeGetTheParent(node: NodeLike, event: Event): EventTarget | null {
  return nodeParentOf(node[$impl], event);
}

/** Whether retargeting `a` can ever change it (it is a node in a shadow tree). */
function inShadowTree(a: EventTarget | null): boolean {
  if (a === null) return false;
  const impl = (a as MaybeNode)[$impl];
  return impl !== undefined && (treeRoot(impl).flags & F_SHADOW_ROOT) !== 0;
}

/** https://dom.spec.whatwg.org/#retarget */
export function retarget(a: EventTarget | null, b: EventTarget): EventTarget | null {
  for (;;) {
    if (a === null) return null;
    const ai = (a as MaybeNode)[$impl];
    if (ai === undefined) return a;
    const root = treeRoot(ai);
    if ((root.flags & F_SHADOW_ROOT) === 0) return a;
    const bi = (b as MaybeNode)[$impl];
    if (bi !== undefined && isShadowIncludingInclusiveAncestor(root, bi)) return a;
    a = root.fragmentHost!.node;
  }
}

function retargetList(list: EventTarget[], b: EventTarget): EventTarget[] {
  const out: EventTarget[] = [];
  for (let i = 0; i < list.length; i++) out.push(retarget(list[i], b)!);
  return out;
}

/** A Window (its `[$globalObject]` field is null until installed); checked only for non-node targets. */
function isWindowInstance(t: EventTarget): boolean {
  return (t as unknown as { [$globalObject]?: unknown })[$globalObject] !== undefined;
}

/**
 * https://dom.spec.whatwg.org/#eventtarget-activation-behavior — `impl` is `t`'s NodeImpl (a
 * non-node target never has activation behavior). The string-keyed hook is read only on the
 * element tags that implement it (activation.ts).
 */
function hasActivationBehavior(t: EventTarget, impl: NodeImpl | undefined): boolean {
  return (
    impl !== undefined && mayHaveActivationBehavior(impl.tag) && (t as ActivationTarget)._hasActivationBehavior === true
  );
}

/** https://dom.spec.whatwg.org/#concept-event-path-append */
function appendToEventPath(
  item: EventTarget,
  shadowAdjustedTarget: EventTarget | null,
  relatedTarget: EventTarget | null,
  touchTargets: EventTarget[] | null,
  slotInClosedTree: boolean,
  root: NodeImpl | null,
): void {
  const o = pathStack.top;
  let f = 0;
  if (root !== null && (root.flags & F_SHADOW_ROOT) !== 0) {
    f |= PF_IN_SHADOW_TREE;
    const impl = (item as MaybeNode)[$impl];
    if (impl === root && (item as unknown as ShadowRootLike).mode === "closed") f |= PF_ROOT_OF_CLOSED_TREE;
  }
  if (slotInClosedTree) f |= PF_SLOT_IN_CLOSED_TREE;
  PATH[o] = item;
  if (shadowAdjustedTarget !== null) {
    f |= PF_HAS_SHADOW_ADJUSTED_TARGET;
    PATH[o + 1] = shadowAdjustedTarget;
  } else {
    PATH[o + 1] = PATH[o + 1 - STRIDE];
  }
  PATH[o + 2] = relatedTarget;
  PATH[o + 3] = touchTargets;
  PATH[o + 4] = f;
  pathStack.top = o + STRIDE;
}

/**
 * `appendToEventPath` for a struct of a `plain` dispatch (see `dispatch`) whose item is outside
 * any shadow tree: no flags, the effective target carried over, and +2/+3 (relatedTarget, touch
 * targets) left as the null the last clear or `growPath` put there.
 */
function appendLight(item: EventTarget): void {
  const o = pathStack.top;
  if (PATH.length < o + STRIDE) growPath(o + STRIDE);
  PATH[o] = item;
  PATH[o + 1] = PATH[o + 1 - STRIDE];
  PATH[o + 4] = 0;
  pathStack.top = o + STRIDE;
}

/** Extends `PATH` with nulls, so slots a light struct does not write read as null. */
function growPath(length: number): void {
  while (PATH.length < length) PATH.push(null);
}

/**
 * https://dom.spec.whatwg.org/#concept-event-dispatch
 * Returns false if the event was canceled. Callers set isTrusted beforehand
 * (`dispatchEvent` clears it; user-agent dispatches use `fireAnEvent` / `setTrusted`).
 */
export function dispatch(event: Event, target: EventTarget, legacyTargetOverride = false): boolean {
  return dispatchWithState(event, event._s, target, legacyTargetOverride);
}

/** @internal Dispatch with an already-extracted EventState (avoids a second `_s` getter read). */
export function dispatchWithState(
  event: Event,
  s: EventState,
  target: EventTarget,
  legacyTargetOverride: boolean,
): boolean {
  const originalTarget = target;
  // Step 1.
  s.flags |= EF_DISPATCH;
  // Step 2.
  const targetOverride = legacyTargetOverride
    ? ((target as unknown as { document: EventTarget }).document ?? target)
    : target;
  // Step 3.
  let activationTarget: EventTarget | null = null;
  let activationState: InputActivationState | undefined;
  // Step 4.
  const noShadow = assignedSlotLookup === null;
  const eventRelatedTarget = s.relatedTarget;
  const relatedSlow = !noShadow && inShadowTree(eventRelatedTarget);
  let relatedTarget = relatedSlow ? retarget(eventRelatedTarget, target) : eventRelatedTarget;
  // Step 5.
  let clearTargets = false;
  const base = pathStack.top;
  // No relatedTarget and no touch targets (every event but mouse/focus/touch ones with a
  // relatedTarget): every struct's +2/+3 slots are null, so light-DOM structs leave them as the
  // last clear left them (`appendLight`) and the clear below skips them.
  let plain = false;
  let headsWritten = 0;
  let onlyHeadOffset = -1;
  try {
    // Step 6.
    if (target !== relatedTarget || target === eventRelatedTarget) {
      const touchList =
        (s.flags & EF_TOUCH_EVENT) !== 0
          ? (event as unknown as { _touchTargetList(): EventTarget[] })._touchTargetList()
          : null;
      plain = eventRelatedTarget === null && touchList === null;
      s.pathStart = base;
      s.pathLength = 0;
      const targetImpl = (target as MaybeNode)[$impl];
      // Steps 6.4-6.5.
      const isActivationEvent =
        (s.flags & (EF_MOUSE_EVENT | EF_SKIP_ACTIVATION)) === EF_MOUSE_EVENT && s.type === "click";
      const bubbles = (s.flags & EF_BUBBLES) !== 0;
      if (isActivationEvent && hasActivationBehavior(target, targetImpl)) activationTarget = target;
      // A `change` dispatched at a form control sets its user validity (html/forms/user-validity.ts)
      // before any listener runs; it used to ride on the control's "get the parent" (step 6.8).
      if (targetImpl !== undefined && s.type === "change") noteChangeDispatch(targetImpl);
      // Offset of the last struct with a shadow-adjusted target (clearTargetsStruct, step 6.10).
      let lastShadowAdjusted = base;
      let targetRootIsShadow = false;
      if (noShadow && plain) {
        // Fast path: no shadow roots exist anywhere and no relatedTarget/touchTargets.
        // Zero treeRoot() calls, zero slot lookups, local `top` cursor, direct parent climb.
        const windowTarget = targetImpl === undefined && isWindowInstance(target);
        const effectiveTarget = windowTarget ? exposedWindow(target) : targetOverride;
        let top = base;
        let cap = PATH.length;
        if (top + STRIDE > cap) {
          growPath(top + STRIDE);
          cap = PATH.length;
        }
        PATH[top] = target;
        PATH[top + 1] = effectiveTarget;
        PATH[top + 4] = windowTarget ? PF_HAS_SHADOW_ADJUSTED_TARGET | PF_WINDOW : PF_HAS_SHADOW_ADJUSTED_TARGET;
        top += STRIDE;
        if (targetImpl !== undefined) {
          let cur = targetImpl;
          let p = cur.parent;
          while (p !== null) {
            const node = p.node;
            if (isActivationEvent && bubbles && activationTarget === null && hasActivationBehavior(node, p))
              activationTarget = node;
            if (top + STRIDE > cap) {
              growPath(top + STRIDE);
              cap = PATH.length;
            }
            PATH[top] = node;
            PATH[top + 1] = effectiveTarget;
            PATH[top + 4] = 0;
            top += STRIDE;
            cur = p;
            p = cur.parent;
          }
          if (cur.type === DOCUMENT_NODE && s.type !== "load") {
            const win = (cur.node as unknown as { [$window]: EventTarget | null })[$window];
            if (win !== null) {
              if (top + STRIDE > cap) {
                growPath(top + STRIDE);
                cap = PATH.length;
              }
              PATH[top] = win;
              PATH[top + 1] = effectiveTarget;
              PATH[top + 4] = PF_WINDOW;
              top += STRIDE;
            }
          }
        } else {
          // Non-node EventTarget (Window, AbortSignal, XMLHttpRequest, ...).
          let item: EventTarget | null = target._getTheParent(event);
          while (item !== null) {
            const pi = (item as MaybeNode)[$impl];
            if (isActivationEvent && bubbles && activationTarget === null && hasActivationBehavior(item, pi))
              activationTarget = item;
            if (top + STRIDE > cap) {
              growPath(top + STRIDE);
              cap = PATH.length;
            }
            PATH[top] = item;
            PATH[top + 1] = effectiveTarget;
            PATH[top + 4] = pi === undefined && isWindowInstance(item) ? PF_WINDOW : 0;
            top += STRIDE;
            item = item._getTheParent(event);
          }
        }
        pathStack.top = top;
      } else {
        let curRoot: NodeImpl | null = noShadow || targetImpl === undefined ? null : treeRoot(targetImpl);
        let targetRoot = curRoot;
        targetRootIsShadow = targetRoot !== null && (targetRoot.flags & F_SHADOW_ROOT) !== 0;
        // Step 6.3. A Window target is exposed as its installed global (PF_WINDOW).
        const windowTarget = targetImpl === undefined && isWindowInstance(target);
        appendToEventPath(
          target,
          windowTarget ? exposedWindow(target) : targetOverride,
          relatedTarget,
          touchList === null ? null : retargetList(touchList, target),
          false,
          curRoot,
        );
        if (windowTarget) PATH[base + 4] = (PATH[base + 4] as number) | PF_WINDOW;
        s.pathLength = 1;
        // Steps 6.6-6.7.
        let slottable = targetImpl !== undefined && isAssigned(targetImpl);
        let slotInClosedTree = false;
        // Steps 6.8-6.9: `item`/`itemImpl` is the struct appended last; each iteration gets its
        // parent (6.8 for the target, 6.9.9 afterwards) and appends it.
        let item = target;
        let itemImpl = targetImpl;
        for (;;) {
          let parent: EventTarget | null;
          let pi: NodeImpl | undefined;
          // True when `parent` is `item`'s plain parent: same tree, same root.
          let sameRoot: boolean;
          if (itemImpl === undefined || itemImpl.type === DOCUMENT_NODE) {
            // Document (its Window), Window (null) or a non-node EventTarget (null).
            parent = item._getTheParent(event);
            pi = parent === null ? undefined : (parent as MaybeNode)[$impl];
            sameRoot = false;
          } else {
            const p = itemImpl.parent;
            if (p !== null && (p.flags & F_HAS_SHADOW) === 0) {
              // Light DOM: no slot to be assigned to; not a shadow root (those have no parent).
              parent = p.node;
              pi = p;
              sameRoot = true;
            } else {
              parent = nodeParentOf(itemImpl, event);
              pi = parent === null ? undefined : (parent as MaybeNode)[$impl];
              sameRoot = pi !== undefined && pi === p;
            }
          }
          if (parent === null) break;
          const parentRoot: NodeImpl | null = noShadow || pi === undefined ? null : sameRoot ? curRoot : treeRoot(pi);
          // 6.9.1.
          if (slottable) {
            slottable = false;
            if (
              parentRoot !== null &&
              (parentRoot.flags & F_SHADOW_ROOT) !== 0 &&
              (parentRoot.node as unknown as ShadowRootLike).mode === "closed"
            ) {
              slotInClosedTree = true;
            }
          }
          // 6.9.2.
          if (pi !== undefined && isAssigned(pi)) slottable = true;
          // 6.9.3-6.9.4.
          relatedTarget = relatedSlow ? retarget(eventRelatedTarget, parent) : eventRelatedTarget;
          const touchTargets = touchList === null ? null : retargetList(touchList, parent);
          // 6.9.5.
          if (
            noShadow ||
            pi === undefined ||
            (targetRoot !== null && (!targetRootIsShadow || isShadowIncludingInclusiveAncestor(targetRoot, pi)))
          ) {
            if (isActivationEvent && bubbles && activationTarget === null && hasActivationBehavior(parent, pi))
              activationTarget = parent;
            // Outside a shadow tree slotInClosedTree is false (6.9.1 sets it only under one).
            if (plain && (parentRoot === null || (parentRoot.flags & F_SHADOW_ROOT) === 0)) appendLight(parent);
            else appendToEventPath(parent, null, relatedTarget, touchTargets, slotInClosedTree, parentRoot);
            // The only non-node parent is a document's Window.
            if (pi === undefined && isWindowInstance(parent))
              PATH[pathStack.top - STRIDE + 4] = (PATH[pathStack.top - STRIDE + 4] as number) | PF_WINDOW;
          } else if (parent === relatedTarget) {
            // 6.9.6.
            break;
          } else {
            // 6.9.7.
            target = parent;
            targetRoot = parentRoot;
            targetRootIsShadow = targetRoot !== null && (targetRoot.flags & F_SHADOW_ROOT) !== 0;
            if (isActivationEvent && activationTarget === null && hasActivationBehavior(target, pi))
              activationTarget = target;
            lastShadowAdjusted = pathStack.top;
            appendToEventPath(parent, target, relatedTarget, touchTargets, slotInClosedTree, parentRoot);
          }
          // 6.9.8-6.9.9.
          item = parent;
          itemImpl = pi;
          curRoot = parentRoot;
          slotInClosedTree = false;
        }
      }
      const end = pathStack.top;
      // Nothing reads the count while the path is built (`pathLength` stays 1, non-empty, for
      // the shadow-root check in nodeParentOf); composedPath() needs it right from here on.
      s.pathLength = (end - base) / STRIDE;
      // Steps 6.10-6.11.
      if (!noShadow) {
        const o = lastShadowAdjusted;
        if (targetRootIsShadow || (!plain && inShadowTree(PATH[o + 2] as EventTarget | null))) clearTargets = true;
        else if (!plain) {
          const touches = PATH[o + 3] as EventTarget[] | null;
          if (touches !== null)
            for (let i = 0; i < touches.length; i++) if (inShadowTree(touches[i])) clearTargets = true;
        }
      }
      // Step 6.12.
      if (activationTarget !== null)
        activationState = (activationTarget as ActivationTarget)._legacyPreActivationBehavior?.();
      // Resolved once for the whole path (listeners.ts: slots are indexed by type id). -1 means
      // no target anywhere listens for the type: nothing to invoke unless a legacy webkit* alias
      // of a trusted event's type is listened for.
      let id = typeIdOf(s.type);
      const legacy = (s.flags & EF_TRUSTED) === 0 ? null : legacyType(s.type);
      // A legacy handler can register the unprefixed type during capture.
      if (id === -1 && legacy !== null && typeIdOf(legacy) !== -1) id = idForType(s.type);
      if (id !== -1) {
        // Removals mark the chain and preserve its links. Only an addition can require a
        // fresh lookup in the bubbling pass. Each nested dispatch has its own path offsets.
        const seq = listenerSeqLimit();
        // Step 6.13: capturing.
        let stopped = false;
        let onlyHead: Listener | undefined = undefined;
        for (let o = end - STRIDE; o >= base; o -= STRIDE) {
          const slots = (PATH[o] as EventTarget)[$listeners];
          const head = slots == null ? undefined : firstListener(slots, id);
          if (head !== undefined) {
            HEADS[o] = head;
            headsWritten++;
            onlyHeadOffset = o;
            onlyHead = head;
            // Save the head for bubbling even when capture has no work. Legacy
            // events still need innerInvoke's "found" check for the alias.
            if (legacy === null && !mayHaveCaptureListener(slots!, head)) continue;
          } else if (legacy === null) {
            continue;
          }
          s.eventPhase = ((PATH[o + 4] as number) & PF_HAS_SHADOW_ADJUSTED_TARGET) !== 0 ? AT_TARGET : CAPTURING_PHASE;
          invoke(event, s, o, head, CAPTURING_PHASE, legacy);
          // Once stopped, the remaining invokes only write target/relatedTarget (applied below).
          if ((s.flags & EF_STOP_PROPAGATION) !== 0) {
            stopped = true;
            break;
          }
        }
        // Step 6.14: bubbling.
        if (!stopped && (headsWritten > 0 || listenerSeqLimit() !== seq || legacy !== null)) {
          if (headsWritten === 1 && listenerSeqLimit() === seq && legacy === null) {
            // Common React case: only one target on the path (the root container) listens for `id`.
            const f = PATH[onlyHeadOffset + 4] as number;
            if ((f & PF_HAS_SHADOW_ADJUSTED_TARGET) !== 0 || bubbles) {
              s.eventPhase = (f & PF_HAS_SHADOW_ADJUSTED_TARGET) !== 0 ? AT_TARGET : BUBBLING_PHASE;
              invoke(event, s, onlyHeadOffset, onlyHead, BUBBLING_PHASE, null);
              if (
                listenerSeqLimit() !== seq &&
                (s.flags & EF_STOP_PROPAGATION) === 0 &&
                (bubbles || lastShadowAdjusted > onlyHeadOffset)
              ) {
                for (let o = onlyHeadOffset + STRIDE; o < end; o += STRIDE) {
                  const f2 = PATH[o + 4] as number;
                  if ((f2 & PF_HAS_SHADOW_ADJUSTED_TARGET) === 0 && !bubbles) continue;
                  const head = listenerHead(PATH[o] as EventTarget, id);
                  if (head === undefined) continue;
                  s.eventPhase = (f2 & PF_HAS_SHADOW_ADJUSTED_TARGET) !== 0 ? AT_TARGET : BUBBLING_PHASE;
                  invoke(event, s, o, head, BUBBLING_PHASE, null);
                  if ((s.flags & EF_STOP_PROPAGATION) !== 0) break;
                }
              }
            }
          } else if (!bubbles && lastShadowAdjusted === base) {
            const head = listenerSeqLimit() === seq ? HEADS[base] : listenerHead(PATH[base] as EventTarget, id);
            if (head !== undefined || legacy !== null) {
              s.eventPhase = AT_TARGET;
              invoke(event, s, base, head, BUBBLING_PHASE, legacy);
            }
          } else {
            for (let o = base; o < end; o += STRIDE) {
              const f = PATH[o + 4] as number;
              if ((f & PF_HAS_SHADOW_ADJUSTED_TARGET) === 0 && !bubbles) continue;
              const head = listenerSeqLimit() === seq ? HEADS[o] : listenerHead(PATH[o] as EventTarget, id);
              if (head === undefined && legacy === null) continue;
              s.eventPhase = (f & PF_HAS_SHADOW_ADJUSTED_TARGET) !== 0 ? AT_TARGET : BUBBLING_PHASE;
              invoke(event, s, o, head, BUBBLING_PHASE, legacy);
              if ((s.flags & EF_STOP_PROPAGATION) !== 0) break;
            }
          }
        }
      }
      // The last struct the bubbling pass visits (invoke steps 1-3, applied lazily — see the
      // header): the top of the path when the event bubbles, else the last struct with a
      // shadow-adjusted target.
      const last = bubbles ? end - STRIDE : lastShadowAdjusted;
      s.target = PATH[last + 1] as EventTarget;
      s.relatedTarget = PATH[last + 2] as EventTarget | null;
      s.touchTargets = PATH[last + 3] as EventTarget[] | null;
    }
  } finally {
    // Pop this dispatch's structs and drop the references they hold (+4 is a number; a plain
    // dispatch's +2/+3 are already null, see `plain`).
    if (headsWritten === 1) HEADS[onlyHeadOffset] = undefined;
    for (let o = base, end = pathStack.top; o < end; o += STRIDE) {
      PATH[o] = null;
      PATH[o + 1] = null;
      if (headsWritten > 1) HEADS[o] = undefined;
      if (!plain) {
        PATH[o + 2] = null;
        PATH[o + 3] = null;
      }
    }
    pathStack.top = base;
    // Steps 7-10.
    s.eventPhase = NONE;
    s.currentTarget = null;
    s.pathStart = -1;
    s.pathLength = 0;
    s.flags &= ~(EF_DISPATCH | EF_STOP_PROPAGATION | EF_STOP_IMMEDIATE | EF_IN_PASSIVE_LISTENER);
  }
  // Step 11.
  if (clearTargets) {
    s.target = null;
    s.relatedTarget = null;
    s.touchTargets = null;
  }
  // Step 12.
  if (activationTarget !== null) {
    const at = activationTarget as ActivationTarget;
    if ((s.flags & EF_CANCELED) === 0) at._activationBehavior?.(event, activationState);
    else at._legacyCanceledActivationBehavior?.(activationState);
  }
  if (postDispatchHook !== null) postDispatchHook(event, originalTarget);
  // Step 13.
  return (s.flags & EF_CANCELED) === 0;
}

// https://dom.spec.whatwg.org/#concept-event-listener-invoke step 8 (legacy pre-fixed types).
function legacyType(type: string): string | null {
  switch (type) {
    case "animationend":
      return "webkitAnimationEnd";
    case "animationiteration":
      return "webkitAnimationIteration";
    case "animationstart":
      return "webkitAnimationStart";
    case "transitionend":
      return "webkitTransitionEnd";
    default:
      return null;
  }
}

/** https://dom.spec.whatwg.org/#concept-event-listener-invoke */
function invoke(
  event: Event,
  s: EventState,
  o: number,
  head: Listener | undefined,
  phase: number,
  legacy: string | null,
): void {
  const item = PATH[o] as EventTarget;
  // Steps 1-3.
  s.target = PATH[o + 1] as EventTarget;
  s.relatedTarget = PATH[o + 2] as EventTarget | null;
  s.touchTargets = PATH[o + 3] as EventTarget[] | null;
  // Step 4.
  if ((s.flags & EF_STOP_PROPAGATION) !== 0) return;
  // Step 5.
  const f = PATH[o + 4] as number;
  const currentTarget = (f & PF_WINDOW) !== 0 ? exposedWindow(item) : item;
  s.currentTarget = currentTarget;
  const inShadow = (f & PF_IN_SHADOW_TREE) !== 0;
  // Steps 6-7.
  const found = head !== undefined && innerInvoke(event, s, item, currentTarget, head, phase, inShadow);
  // Step 8.
  if (!found && legacy !== null) {
    const legacyHead = listenerHead(item, typeIdOf(legacy));
    if (legacyHead === undefined) return;
    const type = s.type;
    s.type = legacy;
    try {
      innerInvoke(event, s, item, currentTarget, legacyHead, phase, inShadow);
    } finally {
      s.type = type;
    }
  }
}

/**
 * https://dom.spec.whatwg.org/#concept-event-listener-inner-invoke — `item` holds the listeners;
 * `currentTarget` is what script sees (the installed global for a Window item).
 */
function innerInvoke(
  event: Event,
  s: EventState,
  item: EventTarget,
  currentTarget: EventTarget,
  head: Listener,
  phase: number,
  inShadow: boolean,
): boolean {
  let found = false;
  // Step 1's clone: the chain up to the first listener added from here on (see listeners.ts).
  const limit = listenerSeqLimit();
  for (let listener: Listener | null = head; listener !== null && listener.seq < limit; listener = listener.next) {
    const flags = listener.flags;
    // Step 2.1-2.3.
    if ((flags & LISTENER_REMOVED) !== 0 || listenerAborted(listener)) continue;
    found = true;
    // Step 2.4.
    if ((flags & LISTENER_CAPTURE) !== 0 ? phase !== CAPTURING_PHASE : phase === CAPTURING_PHASE) continue;
    // Step 2.5.
    if ((flags & LISTENER_ONCE) !== 0) removeListener(item, listener);
    // Steps 2.6-2.8: window.event.
    const previousEvent = currentEvent;
    if (!inShadow) currentEvent = event;
    // Step 2.9.
    if ((flags & LISTENER_PASSIVE) !== 0) s.flags |= EF_IN_PASSIVE_LISTENER;
    // Step 2.10.
    const callback = listener.callback;
    try {
      if (typeof callback === "function") callback.call(currentTarget, event);
      else {
        const handleEvent = callback.handleEvent;
        if (typeof handleEvent !== "function")
          throw new TypeError("The provided callback is not a function and has no callable 'handleEvent' property.");
        handleEvent.call(callback, event);
      }
    } catch (error) {
      reportException(error, item);
    }
    // Steps 2.11-2.12.
    s.flags &= ~EF_IN_PASSIVE_LISTENER;
    currentEvent = previousEvent;
    // Step 2.13.
    if ((s.flags & EF_STOP_IMMEDIATE) !== 0) break;
  }
  return found;
}
