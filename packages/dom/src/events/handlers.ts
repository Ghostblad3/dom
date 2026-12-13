// Event handler IDL attributes (`onclick`, `oninput`, ...).
// https://html.spec.whatwg.org/#event-handler-attributes
// https://html.spec.whatwg.org/#globaleventhandlers
// https://html.spec.whatwg.org/#windoweventhandlers
// https://html.spec.whatwg.org/#documentandelementeventhandlers
//
// Only the IDL attributes: setting `el.onclick = fn` registers one listener (the event handler
// processing algorithm) the first time and later sets just swap the stored function, so the
// listener keeps its original position among the target's listeners. Setting null removes it.
// Content attributes (`<button onclick="...">`) are never compiled (no script execution —
// docs/deviations.md).
//
// Owners call `installEventHandlers(proto, kind)` once per interface prototype:
//   HTMLElement.prototype, SVGElement.prototype (and MathMLElement) → "element"
//   HTMLBodyElement.prototype, HTMLFrameSetElement.prototype      → "body"
//   Document.prototype                                             → "document"
//   Window.prototype                                               → "window"

import type { EventTarget } from "./EventTarget.ts";
import { Event, setCanceledFlag } from "./Event.ts";
import { addEventListener, removeEventListener } from "./listeners.ts";
import { ErrorEvent, BeforeUnloadEvent } from "./events.ts";
import { isWindow } from "./UIEvents.ts";
import { $impl, $window } from "../keys.ts";

import { GLOBAL_EVENT_HANDLER_EVENTS, WINDOW_EVENT_HANDLER_EVENTS } from "./handler-names.ts";
export { GLOBAL_EVENT_HANDLER_EVENTS, WINDOW_EVENT_HANDLER_EVENTS } from "./handler-names.ts";

/** GlobalEventHandlers members that body/frameset reflect from their Window. */
const WINDOW_REFLECTING_BODY_EVENTS: readonly string[] = ["blur", "error", "focus", "load", "resize", "scroll"];

/** Document-only handlers (https://html.spec.whatwg.org/#the-document-object). */
const DOCUMENT_EVENTS: readonly string[] = ["readystatechange", "visibilitychange"];

type Handler = ((...args: unknown[]) => unknown) | object;

class HandlerEntry {
  type: string;
  value: Handler;
  listener: (event: Event) => void;
  constructor(type: string, value: Handler) {
    this.type = type;
    this.value = value;
    this.listener = makeProcessingListener(this);
  }
}

/**
 * Most targets only ever receive a single IDL handler (React sets `node.onclick = noop` on
 * clickable non-interactive elements). Store a lone HandlerEntry directly and upgrade to a Map
 * on the second distinct type; deactivation removes the entry so cleared handlers retain nothing.
 */
const handlerMaps = new WeakMap<EventTarget, HandlerEntry | Map<string, HandlerEntry>>();

/** https://html.spec.whatwg.org/#the-event-handler-processing-algorithm */
function makeProcessingListener(entry: HandlerEntry): (event: Event) => void {
  return function (this: EventTarget, event: Event): void {
    const value = entry.value;
    if (typeof value !== "function") return;
    const callback = value as (this: unknown, ...args: unknown[]) => unknown;
    const s = event._s;
    const currentTarget = s.currentTarget;
    // Step 4: special error event handling.
    if (event instanceof ErrorEvent && s.type === "error" && isWindow(currentTarget)) {
      const ret = callback.call(currentTarget, event.message, event.filename, event.lineno, event.colno, event.error);
      if (ret === true) setCanceledFlag(s);
      return;
    }
    const ret = callback.call(currentTarget, event);
    // Step 5: process the return value.
    if (event instanceof BeforeUnloadEvent && s.type === "beforeunload") {
      if (ret !== null && ret !== undefined) {
        setCanceledFlag(s);
        if (event.returnValue === "") event.returnValue = String(ret);
      }
    } else if (ret === false) {
      setCanceledFlag(s);
    }
  };
}

/** https://html.spec.whatwg.org/#getting-the-current-value-of-the-event-handler */
export function getEventHandler(target: EventTarget, type: string): Handler | null {
  const stored = handlerMaps.get(target);
  if (stored === undefined) return null;
  if (stored instanceof HandlerEntry) return stored.type === type ? stored.value : null;
  return stored.get(type)?.value ?? null;
}

/** https://html.spec.whatwg.org/#event-handler-idl-attributes (setter) */
export function setEventHandler(target: EventTarget, type: string, value: unknown): void {
  // [LegacyTreatNonObjectAsNull]
  const handler =
    value !== null && (typeof value === "object" || typeof value === "function") ? (value as Handler) : null;
  const stored = handlerMaps.get(target);
  if (handler === null) {
    // Deactivate: https://html.spec.whatwg.org/#deactivate-an-event-handler
    if (stored === undefined) return;
    if (stored instanceof HandlerEntry) {
      if (stored.type !== type) return;
      handlerMaps.delete(target);
      removeEventListener(target, type, stored.listener, false);
      return;
    }
    const entry = stored.get(type);
    if (entry === undefined) return;
    stored.delete(type);
    if (stored.size === 0) handlerMaps.delete(target);
    removeEventListener(target, type, entry.listener, false);
    return;
  }
  // Activate or replace: https://html.spec.whatwg.org/#activate-an-event-handler
  if (stored === undefined) {
    const entry = new HandlerEntry(type, handler);
    handlerMaps.set(target, entry);
    addEventListener(target, type, entry.listener, false);
    return;
  }
  if (stored instanceof HandlerEntry) {
    if (stored.type === type) {
      stored.value = handler;
      return;
    }
    const map = new Map<string, HandlerEntry>();
    map.set(stored.type, stored);
    const entry = new HandlerEntry(type, handler);
    map.set(type, entry);
    handlerMaps.set(target, map);
    addEventListener(target, type, entry.listener, false);
    return;
  }
  let entry = stored.get(type);
  if (entry !== undefined) {
    entry.value = handler;
    return;
  }
  entry = new HandlerEntry(type, handler);
  stored.set(type, entry);
  addEventListener(target, type, entry.listener, false);
}

/**
 * Handlers whose event handler event type differs from the name after "on": the legacy prefixed
 * animation/transition handlers listen for the camel-cased types
 * (https://html.spec.whatwg.org/#event-handlers-on-elements,-document-objects,-and-window-objects).
 */
const HANDLER_EVENT_TYPES: Readonly<Record<string, string>> = {
  webkitanimationend: "webkitAnimationEnd",
  webkitanimationiteration: "webkitAnimationIteration",
  webkitanimationstart: "webkitAnimationStart",
  webkittransitionend: "webkitTransitionEnd",
};

/** https://html.spec.whatwg.org/#determining-the-target-of-an-event-handler (body/frameset → Window). */
function bodyWindow(self: EventTarget): EventTarget | null {
  const impl = (self as unknown as { [$impl]?: { doc: { [$window]: EventTarget | null } } })[$impl];
  return impl === undefined ? null : impl.doc[$window];
}

export type EventHandlersKind = "element" | "body" | "document" | "window";

// Share each descriptor across prototypes. Body and frameset forward to their
// window, so those accessors have a separate cache.
const direct = new Map<string, PropertyDescriptor>();
const forwarded = new Map<string, PropertyDescriptor>();

function handlerDescriptor(name: string, forward: boolean): PropertyDescriptor {
  const cache = forward ? forwarded : direct;
  const cached = cache.get(name);
  if (cached !== undefined) return cached;
  const type = HANDLER_EVENT_TYPES[name] ?? name;
  const descriptor = {
    configurable: true,
    enumerable: true,
    get(this: EventTarget) {
      const target = forward ? bodyWindow(this) : this;
      return target === null ? null : getEventHandler(target, type);
    },
    set(this: EventTarget, value: unknown) {
      const target = forward ? bodyWindow(this) : this;
      if (target !== null) setEventHandler(target, type, value);
    },
  };
  cache.set(name, descriptor);
  return descriptor;
}

export function installEventHandlers(proto: object, kind: EventHandlersKind): void {
  if (kind === "body") {
    defineEventHandlers(proto, WINDOW_REFLECTING_BODY_EVENTS, true);
    defineEventHandlers(proto, WINDOW_EVENT_HANDLER_EVENTS, true);
    return;
  }
  defineEventHandlers(proto, GLOBAL_EVENT_HANDLER_EVENTS);
  if (kind === "window") defineEventHandlers(proto, WINDOW_EVENT_HANDLER_EVENTS);
  else if (kind === "document") defineEventHandlers(proto, DOCUMENT_EVENTS);
}

export function defineEventHandlers(proto: object, types: readonly string[], forward = false): void {
  for (const name of types) Object.defineProperty(proto, "on" + name, handlerDescriptor(name, forward));
}
