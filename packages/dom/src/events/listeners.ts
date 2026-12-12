// Event listener storage.
// https://dom.spec.whatwg.org/#concept-event-listener
// https://dom.spec.whatwg.org/#add-an-event-listener
// https://dom.spec.whatwg.org/#remove-an-event-listener
//
// Platform event names use small integer IDs so React's delegated listeners fit in an indexed
// array on each root. Custom names belong to their target and disappear on removal or collection.
// Each slot holds a linked list of callbacks in registration order.
//
// Removal during dispatch: the spec clones the listener list before invoking it and skips
// listeners whose `removed` flag (LISTENER_REMOVED) is set. Instead of cloning, each listener
// records `seq`, its position in a process-wide insertion counter, and inner invoke walks the
// chain up to the first listener added after it started. Removing a listener unlinks it but
// leaves its own `next` intact, so a walk standing on it still reaches the rest of the chain.
// Chains are in seq order (appends go to the tail and nothing is reinserted), so that walk sees
// exactly the clone: listeners present when it started, minus those removed since.

import { GLOBAL_EVENT_HANDLER_EVENTS, WINDOW_EVENT_HANDLER_EVENTS } from "./handler-names.ts";
import { addAbortListener } from "node:events";
import type { AddEventListenerOptions, EventListenerOptions, EventListenerOrEventListenerObject } from "../webidl.ts";
import type { EventTarget } from "./EventTarget.ts";
import { DOCUMENT_NODE, F_MO_REGISTERED } from "../nodes/constants.ts";
import type { NodeImpl } from "../nodes/NodeImpl.ts";
import { $impl, $listeners, $listenerTypesChanged, $shadowRoot, $window } from "../keys.ts";

// Listener.flags bits: the spec's capture, once, passive and removed.
export const LISTENER_CAPTURE = 1;
export const LISTENER_ONCE = 2;
export const LISTENER_PASSIVE = 4;
export const LISTENER_REMOVED = 8;

const LISTENER_SIGNAL = 16;

// Long chains. Adding walks the chain for step 5's duplicate check and to find the tail, and
// removing walks it to find the callback, so building and tearing down N distinct listeners is
// O(N²): 133 µs for N = 500 and 2,978 µs for N = 2,000. Appending the listener that takes a chain
// past CHAIN_INDEX_THRESHOLD hangs a ChainIndex on the target's slot array (`slots.chains`), which
// finds a callback, its predecessor and the tail in O(1): 65 µs and 264 µs. Removal drops it again
// once the chain is down to CHAIN_INDEX_DOWNGRADE.
//
// The callback maps are WeakMaps because V8's Map degrades to O(size) when the same key is set and
// deleted repeatedly: a deleted entry stays chained in its key's bucket until the table is rehashed.
// `m.set(k, 1); m.delete(k)` on a 513-entry Map costs 1.1 to 1.7 µs per round against 25 ns with a
// fresh key each time, and 25 ns on a WeakMap either way. Adding and removing the same callback is
// the common case (a component subscribing and unsubscribing), and with Maps it cost more than the
// walk at every length (one add + remove at the end of a chain of 512: 1,370 ns against 970). With
// WeakMaps it is flat at about 95 ns from 64 to 512 listeners. WeakMaps have no size, hence
// `count`. `prev` stays a Map: its keys are new Listener objects, which never hit that pattern.
//
// Thresholds: the walk beats the index for adding and removing one callback below about 45
// listeners (47 ns at 16, 145 ns at 64), and for building a chain below about 170, so 64 keeps the
// 17 to 63 range that documents and windows reach in real apps on the walk. Dropping at 16, a
// quarter of the threshold, keeps a chain that hovers around one length from rebuilding the O(N)
// index on every add. Removal never empties an indexed chain (it is dropped first), so an indexed
// chain always has a head after any removal, and a one-element slot array (below) always holds an
// indexed chain.
const CHAIN_INDEX_THRESHOLD = 64;
const CHAIN_INDEX_DOWNGRADE = 16;

/** O(1) lookups for one long chain, kept in step with its links (see above). */
interface ChainIndex {
  tail: Listener;
  /** Listeners in the chain. */
  count: number;
  /** Capture listeners in the chain. WeakMap has no size. */
  captureCount: number;
  /** Bubble listeners by callback (step 5's duplicate check, removeEventListener). */
  bubble: WeakMap<object, Listener>;
  /** Capture listeners by callback. */
  capture: WeakMap<object, Listener>;
  /** Each listener but the head, to its predecessor. */
  prev: Map<Listener, Listener>;
}

function buildChainIndex(
  target: EventTarget,
  slots: ListenerSlots,
  id: ListenerType,
  head: Listener,
  tail: Listener,
): ChainIndex {
  let arr: SlotArray;
  if (Array.isArray(slots)) {
    arr = slots;
  } else {
    arr = [head];
    target[$listeners] = arr;
  }
  const bubble = new WeakMap<object, Listener>();
  const capture = new WeakMap<object, Listener>();
  const prev = new Map<Listener, Listener>();
  let p: Listener | null = null;
  let count = 0;
  let captureCount = 0;
  for (let l: Listener | null = head; l !== null; p = l, l = l.next) {
    count++;
    if (p !== null) prev.set(l, p);
    if ((l.flags & LISTENER_CAPTURE) !== 0) {
      capture.set(l.callback, l);
      captureCount++;
    } else bubble.set(l.callback, l);
  }
  const idx: ChainIndex = { tail, count, captureCount, bubble, capture, prev };
  (arr.chains ??= new Map()).set(id, idx);
  return idx;
}

function chainIndexOf(slots: ListenerSlots, id: ListenerType): ChainIndex | undefined {
  return Array.isArray(slots) && slots.chains !== undefined ? slots.chains.get(id) : undefined;
}

/** Short chains without an index still need the ordinary walk past the head. */
export function mayHaveCaptureListener(slots: ListenerSlots, head: Listener): boolean {
  if ((head.flags & LISTENER_CAPTURE) !== 0) return true;
  return head.next !== null && chainIndexOf(slots, head.id)?.captureCount !== 0;
}

/**
 * Drops the index of chain `id`. `slots` is the array `target` holds: only adding a type replaces
 * it (carrying `chains` over), and removal never does.
 */
function deleteChainIndex(target: EventTarget, slots: SlotArray, id: ListenerType): void {
  const chains = slots.chains!;
  chains.delete(id);
  if (chains.size !== 0) return;
  slots.chains = undefined;
  // A target with one type holds its chain directly again.
  if (slots.length === 1) target[$listeners] = slots[0];
}

/** Insertion counter behind Listener.seq. */
let nextSeq = 0;

/** The seq the next added listener gets: inner invoke stops at listeners at or past it. */
export function listenerSeqLimit(): number {
  return nextSeq;
}

/**
 * The booleans pack into `flags` and the signal state lives out of line: a React root holds 142
 * of these and none has a signal.
 */
export class Listener {
  declare callback: EventListenerOrEventListenerObject;
  /** LISTENER_* bits. */
  declare flags: number;
  /** The next listener of the same type on the same target, in insertion order. */
  declare next: Listener | null;
  declare seq: number;
  declare id: ListenerType;

  constructor(id: ListenerType, callback: EventListenerOrEventListenerObject, flags: number) {
    this.callback = callback;
    this.flags = flags;
    this.next = null;
    this.seq = nextSeq++;
    this.id = id;
  }
}

/** A live target owns its listener. A shared signal must not keep that target or its callback alive. */
class SignalListener extends Listener {
  declare target: EventTarget;
  declare signal: AbortSignal;

  constructor(
    id: ListenerType,
    callback: EventListenerOrEventListenerObject,
    flags: number,
    target: EventTarget,
    signal: AbortSignal,
  ) {
    super(id, callback, flags | LISTENER_SIGNAL);
    this.target = target;
    this.signal = signal;
  }
}

// Bookkeeping for https://dom.spec.whatwg.org/#add-an-event-listener step 6 (the signal's abort
// steps remove the listener). The usual shape is one controller per effect with a few listeners
// on the same one to three targets (an element, its document, the window), so the weak half is
// per (signal, target) pair, not per listener: creating a WeakRef costs ~0.2 µs, and a
// FinalizationRegistry entry about as much again.
//
//   target ──strong──▶ its listeners, grouped by signal (`groupsOf`)
//   signal ──weak────▶ the targets holding a group for it (`abortTargets`)
//
// A collected target takes its groups with it, and its WeakRef is dropped the next time the
// signal's list is swept (when it has doubled) or the signal aborts. A group that empties is
// unlinked from its target at once, so a long-lived target does not collect one per controller;
// the ref it leaves in the signal's list matches no group any more and goes at the next sweep.

/** One target's listeners registered with one signal, in registration order. */
class SignalGroup {
  declare listeners: SignalListener[];
  /** This group's entry in the signal's list: a later group for the same pair has another. */
  declare ref: WeakRef<EventTarget>;

  constructor(target: EventTarget) {
    this.listeners = [];
    this.ref = new WeakRef(target);
  }
}

/** The targets that hold listeners for one signal, and how many listeners that is. */
class AbortTargets {
  refs: WeakRef<EventTarget>[] = [];
  live = 0;
  sweepAt = SIGNAL_SWEEP_MIN;
}

const SIGNAL_SWEEP_MIN = 16;

const groupsOf = new WeakMap<EventTarget, Map<AbortSignal, SignalGroup>>();
const abortTargets = new WeakMap<AbortSignal, AbortTargets>();

/** After the target owns `listener`: file it under its signal, installing one abort hook per signal. */
function trackSignalListener(listener: SignalListener): void {
  const target = listener.target;
  const signal = listener.signal;
  let state = abortTargets.get(signal);
  if (state === undefined) {
    state = new AbortTargets();
    abortTargets.set(signal, state);
    addAbortListener(signal, runAbortSteps);
  }
  state.live++;
  let groups = groupsOf.get(target);
  if (groups === undefined) groupsOf.set(target, (groups = new Map()));
  let group = groups.get(signal);
  if (group === undefined) {
    group = new SignalGroup(target);
    groups.set(signal, group);
    const refs = state.refs;
    if (refs.length >= state.sweepAt) {
      // Drop collected targets and the entries of groups that emptied since.
      let w = 0;
      for (let i = 0; i < refs.length; i++) {
        const t = refs[i].deref();
        if (t !== undefined && groupsOf.get(t)?.get(signal)?.ref === refs[i]) refs[w++] = refs[i];
      }
      refs.length = w;
      state.sweepAt = Math.max(SIGNAL_SWEEP_MIN, w * 2);
    }
    refs.push(group.ref);
  }
  group.listeners.push(listener);
}

/** `listener` was removed some other way than by its signal: forget it. */
function untrackSignalListener(listener: SignalListener): void {
  const signal = listener.signal;
  const groups = groupsOf.get(listener.target)!;
  const group = groups.get(signal)!;
  const listeners = group.listeners;
  if (listeners.length === 1) {
    groups.delete(signal);
    if (groups.size === 0) groupsOf.delete(listener.target);
  } else {
    listeners.splice(listeners.indexOf(listener), 1);
  }
  const state = abortTargets.get(signal)!;
  if (--state.live === 0) {
    abortTargets.delete(signal);
    signal.removeEventListener("abort", runAbortSteps);
  }
}

function runAbortSteps(this: AbortSignal): void {
  // A synthetic event consumes Node's once listener without aborting the signal.
  if (!this.aborted) {
    addAbortListener(this, runAbortSteps);
    return;
  }
  const state = abortTargets.get(this);
  if (state === undefined) return;
  abortTargets.delete(this);
  const refs = state.refs;
  for (let i = 0; i < refs.length; i++) {
    const target = refs[i].deref();
    if (target === undefined) continue;
    const groups = groupsOf.get(target);
    const group = groups?.get(this);
    // An entry left by a group that emptied: a later group for this pair has its own.
    if (group === undefined || group.ref !== refs[i]) continue;
    groups!.delete(this);
    if (groups!.size === 0) groupsOf.delete(target);
    // In registration order. Unlinking many listeners of the same type from one target then
    // removes each from the front of its listener chain.
    const listeners = group.listeners;
    for (let j = 0; j < listeners.length; j++) {
      const listener = listeners[j];
      // Already forgotten here: removal must not look for it in the group again.
      listener.flags &= ~LISTENER_SIGNAL;
      removeListener(target, listener);
    }
  }
}

/** Abort algorithms take effect before application abort handlers can dispatch another event. */
export function listenerAborted(listener: Listener): boolean {
  return (listener.flags & LISTENER_SIGNAL) !== 0 && (listener as SignalListener).signal.aborted;
}

/**
 * React adds just one event type (invalid) to each input, select and textarea. Store that
 * type's listener chain directly. Two to four types use an array of chain heads. From
 * the fifth type on, a sparse array indexed by type ID serves large targets like React roots.
 * Chains longer than CHAIN_INDEX_THRESHOLD keep their ChainIndex on the array (`chains`), so a
 * target with one such type holds a one-element array until the index is dropped.
 */
export type ListenerType = number | string;
type SlotArray = (Listener | undefined)[] & {
  custom?: Map<string, Listener>;
  /** Indexes of this target's long chains, by type; never empty (undefined instead). */
  chains?: Map<ListenerType, ChainIndex>;
};
export type ListenerSlots = Listener | SlotArray;

const COMPACT_TYPES = 4;

// Only names supplied by the platform get process-wide slots. Assign IDs on first use so
// React's root types stay packed regardless of which other events the platform supports.
const typeIds = new Map<string, number>();
for (const name of [
  ...GLOBAL_EVENT_HANDLER_EVENTS,
  ...WINDOW_EVENT_HANDLER_EVENTS,
  "compositionend",
  "compositionstart",
  "compositionupdate",
  "dragexit",
  "encrypted",
  "focusin",
  "focusout",
  "fullscreenchange",
  "fullscreenerror",
  "readystatechange",
  "textInput",
  "visibilitychange",
  "webkitAnimationEnd",
  "webkitAnimationIteration",
  "webkitAnimationStart",
  "webkitTransitionEnd",
])
  typeIds.set(name, -1);
let nextTypeId = 0;

export function idForType(type: string): ListenerType {
  const id = typeIds.get(type);
  if (id !== -1) return id ?? type;
  typeIds.set(type, nextTypeId);
  return nextTypeId++;
}

/** A platform ID (-1 before the first subscription), or the original custom event name. */
export function typeIdOf(type: string): ListenerType {
  return typeIds.get(type) ?? type;
}

/** The first listener for type id `id` (-1 included) on a target whose slots are `slots`. */
export function firstListener(slots: ListenerSlots, id: ListenerType): Listener | undefined {
  if (!Array.isArray(slots)) return slots.id === id ? slots : undefined;
  const length = slots.length;
  if (length <= COMPACT_TYPES) {
    for (let i = 0; i < length; i++) if (slots[i]!.id === id) return slots[i];
    return undefined;
  }
  if (typeof id === "string") return slots.custom?.get(id);
  // `>>> 0` sends -1 out of range instead of reading the property "-1".
  return id >>> 0 < length ? slots[id] : undefined;
}

function setIndexedHead(slots: SlotArray, id: ListenerType, head: Listener | undefined): void {
  if (typeof id === "number") slots[id] = head;
  else if (head !== undefined) (slots.custom ??= new Map()).set(id, head);
  else if (slots.custom?.delete(id) && slots.custom.size === 0) slots.custom = undefined;
}

/** Replace a chain head on removal, or add the first listener for a new type. */
function setFirstListener(
  target: EventTarget,
  slots: ListenerSlots,
  id: ListenerType,
  head: Listener | undefined,
): void {
  if (!Array.isArray(slots)) {
    if (slots.id === id) target[$listeners] = head;
    else if (head !== undefined) target[$listeners] = [slots, head];
    return;
  }
  const length = slots.length;
  if (length > COMPACT_TYPES) {
    setIndexedHead(slots, id, head);
    return;
  }
  for (let i = 0; i < length; i++) {
    if (slots[i]!.id !== id) continue;
    if (head !== undefined) slots[i] = head;
    // With `chains`, keep the array that holds them (a one-element array never empties).
    else if (length === 2 && slots.chains === undefined) target[$listeners] = slots[1 - i];
    else slots.splice(i, 1);
    return;
  }
  if (head === undefined) return;
  growSlots(target, slots, head);
}

function growSlots(target: EventTarget, slots: SlotArray, head: Listener): void {
  const length = slots.length;
  let next: SlotArray;
  if (length < COMPACT_TYPES) {
    // Keep small lists at their exact size (push leaves spare capacity).
    next = new Array<Listener | undefined>(length + 1);
    for (let i = 0; i < length; i++) next[i] = slots[i];
    next[length] = head;
  } else {
    // Length distinguishes layouts even when all five types are custom.
    next = new Array(Math.max(COMPACT_TYPES + 1, nextTypeId));
    for (const listener of slots) setIndexedHead(next, listener!.id, listener);
    setIndexedHead(next, head.id, head);
  }
  if (slots.chains !== undefined) next.chains = slots.chains;
  target[$listeners] = next;
}

/** Calls `visit` with the first listener of every type that has one. */
function eachHead(slots: ListenerSlots, visit: (head: Listener) => void): void {
  if (!Array.isArray(slots)) return visit(slots);
  for (const head of slots) if (head !== undefined) visit(head);
  slots.custom?.forEach(visit);
}

/** https://dom.spec.whatwg.org/#concept-flatten-options */
export function flattenCapture(options: boolean | EventListenerOptions | undefined | null): boolean {
  if (typeof options === "boolean") return options;
  if (options === undefined || options === null) return false;
  if (typeof options !== "object" && typeof options !== "function") return !!options;
  return !!options.capture;
}

/** https://dom.spec.whatwg.org/#default-passive-value */
function defaultPassiveValue(type: string, target: EventTarget): boolean {
  if (type !== "touchstart" && type !== "touchmove" && type !== "wheel" && type !== "mousewheel") return false;
  const t = target as unknown as {
    [$impl]?: { type: number; doc: { [$impl]: unknown; documentElement: unknown; body: unknown; [$window]: unknown } };
    document?: { [$window]?: unknown };
  };
  const impl = t[$impl];
  if (impl === undefined) {
    // A Window: its document's browsing context window is itself.
    const doc = t.document;
    return doc !== undefined && doc !== null && doc[$window] === target;
  }
  if (impl.type === DOCUMENT_NODE) return true;
  const doc = impl.doc;
  return doc.documentElement === target || doc.body === target;
}

function checkCallback(callback: unknown, method: string): void {
  if (typeof callback !== "function" && (typeof callback !== "object" || callback === null)) {
    throw new TypeError(`Failed to execute '${method}' on 'EventTarget': parameter 2 is not of type 'Object'.`);
  }
}

/**
 * https://dom.spec.whatwg.org/#add-an-event-listener
 *
 * The most-called DOM entry point in component suites: React adds 142 listeners to every root
 * container, so each render() in a test makes 142 calls. It was our top function by self time in
 * Base UI's interaction tests at 0.2% of their CPU (bench/README.md "Where real suites spend their
 * time") before the type-id layout; `dom/react-root-listeners` replays React's calls.
 */
export function addEventListener(
  target: EventTarget,
  type: string,
  callback: EventListenerOrEventListenerObject | null | undefined,
  options: boolean | AddEventListenerOptions | undefined | null,
): void {
  if (options === null || (typeof options !== "object" && typeof options !== "function")) {
    if (callback == null) return;
    checkCallback(callback, "addEventListener");
    addFlattened(target, type, callback, options ? LISTENER_CAPTURE : 0, null, null);
    return;
  }
  // https://dom.spec.whatwg.org/#event-flatten-more
  // Keep these local: getters can re-enter, and a signal may own application state.
  const capture = !!options.capture;
  const once = !!options.once;
  const passive = options.passive;
  const signal = options.signal;
  if (signal !== undefined) {
    if (
      signal === null ||
      typeof signal !== "object" ||
      typeof signal.aborted !== "boolean" ||
      typeof signal.addEventListener !== "function"
    ) {
      throw new TypeError(
        "Failed to execute 'addEventListener' on 'EventTarget': member signal is not of type 'AbortSignal'.",
      );
    }
    if (signal.aborted) return;
  }
  if (callback == null) return;
  checkCallback(callback, "addEventListener");
  const flags = (capture ? LISTENER_CAPTURE : 0) | (once ? LISTENER_ONCE : 0);
  addFlattened(target, type, callback, flags, passive === undefined ? null : !!passive, signal ?? null);
}

/** https://dom.spec.whatwg.org/#add-an-event-listener steps 4-6, with flattened options. */
function addFlattened(
  target: EventTarget,
  type: string,
  callback: EventListenerOrEventListenerObject,
  options: number,
  passive: boolean | null,
  signal: AbortSignal | null,
): void {
  const captureBit = options & LISTENER_CAPTURE;
  const id = idForType(type);
  const slots = target[$listeners];
  // Step 5: no duplicate (type, callback, capture). The walk ends on the tail to append to.
  const head = slots == null ? undefined : firstListener(slots, id);
  let tail: Listener | undefined;
  let idx: ChainIndex | undefined;
  let depth = 0;
  if (head !== undefined) {
    idx = chainIndexOf(slots!, id);
    let existing: Listener | undefined;
    if (idx !== undefined) {
      existing = (captureBit ? idx.capture : idx.bubble).get(callback);
      tail = idx.tail;
    } else {
      tail = head;
      depth = 1;
      while (true) {
        if (tail.callback === callback && (tail.flags & LISTENER_CAPTURE) === captureBit) {
          existing = tail;
          break;
        }
        if (tail.next === null) break;
        tail = tail.next;
        depth++;
      }
    }
    if (existing !== undefined) {
      if (!listenerAborted(existing)) return;
      // An earlier abort handler is re-registering this callback with a new signal.
      removeListener(target, existing);
      return addFlattened(target, type, callback, options, passive, signal);
    }
  }
  // Step 4.
  const flags = options | ((passive === null ? defaultPassiveValue(type, target) : passive) ? LISTENER_PASSIVE : 0);
  const listener =
    signal === null ? new Listener(id, callback, flags) : new SignalListener(id, callback, flags, target, signal);
  if (tail !== undefined) {
    // This listener takes the chain past the threshold: index the `depth` listeners before it.
    if (depth >= CHAIN_INDEX_THRESHOLD) idx = buildChainIndex(target, slots!, id, head!, tail);
    tail.next = listener;
    if (idx !== undefined) appendToIndex(idx, listener, tail, captureBit !== 0);
  } else if (slots == null) target[$listeners] = listener;
  else setFirstListener(target, slots, id, listener);
  // After the target owns the registration: one abort hook per signal.
  if (signal !== null) trackSignalListener(listener as SignalListener);
  if (head === undefined) target[$listenerTypesChanged]?.();
}

function appendToIndex(idx: ChainIndex, listener: Listener, tail: Listener, capture: boolean): void {
  idx.prev.set(listener, tail);
  idx.tail = listener;
  idx.count++;
  if (capture) idx.captureCount++;
  (capture ? idx.capture : idx.bubble).set(listener.callback, listener);
}

/** https://dom.spec.whatwg.org/#dom-eventtarget-removeeventlistener */
export function removeEventListener(
  target: EventTarget,
  type: string,
  callback: EventListenerOrEventListenerObject | null | undefined,
  options: boolean | EventListenerOptions | undefined | null,
): void {
  const capture = flattenCapture(options);
  const captureBit = capture ? LISTENER_CAPTURE : 0;
  if (callback === null || callback === undefined) return;
  checkCallback(callback, "removeEventListener");
  const slots = target[$listeners];
  if (slots == null) return;
  const id = typeIdOf(type);
  const idx = chainIndexOf(slots, id);
  if (idx !== undefined) {
    const listener = (capture ? idx.capture : idx.bubble).get(callback);
    if (listener !== undefined) unlinkIndexed(target, slots as SlotArray, id, idx, listener);
    return;
  }
  const head = firstListener(slots, id);
  if (head === undefined) return;
  let prev: Listener | null = null;
  for (let l: Listener | null = head; l !== null; prev = l, l = l.next) {
    if (l.callback === callback && (l.flags & LISTENER_CAPTURE) === captureBit) {
      unlink(target, slots, id, prev, l);
      return;
    }
  }
}

/** https://dom.spec.whatwg.org/#remove-an-event-listener */
export function removeListener(target: EventTarget, listener: Listener): void {
  if ((listener.flags & LISTENER_REMOVED) !== 0) return;
  const slots = target[$listeners];
  if (slots != null) {
    const id = listener.id;
    const idx = chainIndexOf(slots, id);
    if (idx !== undefined) {
      const byCb = (listener.flags & LISTENER_CAPTURE) !== 0 ? idx.capture : idx.bubble;
      if (byCb.get(listener.callback) === listener) {
        unlinkIndexed(target, slots as SlotArray, id, idx, listener);
        return;
      }
    } else {
      const head = firstListener(slots, id);
      if (head !== undefined) {
        let prev: Listener | null = null;
        for (let l: Listener | null = head; l !== null; prev = l, l = l.next) {
          if (l === listener) {
            unlink(target, slots, id, prev, l);
            return;
          }
        }
      }
    }
  }
  listener.flags |= LISTENER_REMOVED;
}

function unlinkIndexed(
  target: EventTarget,
  slots: SlotArray,
  id: ListenerType,
  idx: ChainIndex,
  listener: Listener,
): void {
  const capture = (listener.flags & LISTENER_CAPTURE) !== 0;
  (capture ? idx.capture : idx.bubble).delete(listener.callback);
  if (capture) idx.captureCount--;
  idx.count--;
  const prev = idx.prev.get(listener);
  // An indexed chain has more than CHAIN_INDEX_DOWNGRADE listeners, so a removed head has a next.
  const next = listener.next;
  if (prev === undefined) {
    idx.prev.delete(next!);
    setFirstListener(target, slots, id, next!);
  } else {
    idx.prev.delete(listener);
    prev.next = next;
    if (next !== null) idx.prev.set(next, prev);
    else idx.tail = prev;
  }
  if (idx.count <= CHAIN_INDEX_DOWNGRADE) deleteChainIndex(target, slots, id);
  // Step 2: set removed. `listener.next` stays: a dispatch standing on it continues from there.
  markRemoved(listener);
}

function unlink(
  target: EventTarget,
  slots: ListenerSlots,
  id: ListenerType,
  prev: Listener | null,
  listener: Listener,
): void {
  // Step 2: set removed (an in-progress dispatch standing before it will skip it).
  markRemoved(listener);
  // `listener.next` stays: a dispatch standing on it continues from there (see the header).
  if (prev === null) {
    setFirstListener(target, slots, id, listener.next ?? undefined);
    if (listener.next === null) target[$listenerTypesChanged]?.();
  } else prev.next = listener.next;
}

function markRemoved(listener: Listener): void {
  listener.flags |= LISTENER_REMOVED;
  if ((listener.flags & LISTENER_SIGNAL) !== 0) untrackSignalListener(listener as SignalListener);
}

/** https://dom.spec.whatwg.org/#concept-event-listener-remove-all */
export function removeAllEventListeners(target: EventTarget): void {
  const slots = target[$listeners];
  if (slots == null) return;
  target[$listeners] = null;
  eachHead(slots, (head) => {
    for (let l: Listener | null = head; l !== null; l = l.next) markRemoved(l);
  });
  target[$listenerTypesChanged]?.();
}

/** Whether `target` has at least one listener for `type` (internal fast check for other areas). */
export function hasListeners(target: EventTarget, type: string): boolean {
  const slots = target[$listeners];
  return slots != null && firstListener(slots, typeIdOf(type)) !== undefined;
}

/**
 * Whether a detached element is a new element in every way but its event listeners, of which it
 * has `listeners`: no parent, children, attributes, shadow root or mutation observers. For
 * @ctrl/dom/react, which gives such a container to the next render() (packages/react/src/pure.ts).
 * False for another DOM's nodes.
 */
export function reusableElement(element: EventTarget, listeners: number): boolean {
  const impl = (element as { [$impl]?: NodeImpl })[$impl];
  if (
    impl === undefined ||
    impl.parent !== null ||
    impl.first !== null ||
    impl.attrs !== null ||
    (impl.flags & F_MO_REGISTERED) !== 0 ||
    (element as { [$shadowRoot]?: object | null })[$shadowRoot] != null
  )
    return false;
  return listenerCount(element) === listeners;
}

/** How many listeners `target` has, over every type. */
export function listenerCount(target: EventTarget): number {
  const slots = target[$listeners];
  if (slots == null) return 0;
  let count = 0;
  const chains = Array.isArray(slots) ? slots.chains : undefined;
  if (chains === undefined) {
    eachHead(slots, (head) => {
      for (let l: Listener | null = head; l !== null; l = l.next) count++;
    });
    return count;
  }
  eachHead(slots, (head) => {
    const idx = chains.get(head.id);
    if (idx !== undefined) count += idx.count;
    else for (let l: Listener | null = head; l !== null; l = l.next) count++;
  });
  return count;
}

/** Whether `target` has any listener at all. */
export function hasAnyListener(target: EventTarget): boolean {
  const slots = target[$listeners];
  if (slots == null) return false;
  let any = false;
  eachHead(slots, () => {
    any = true;
  });
  return any;
}
