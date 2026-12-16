// Install a Window as the host global (what test environments do), and undo it.
//
// Model (same as Vitest's jsdom/happy-dom environments): the host global *becomes* the window
// — `window`, `self`, `top`, `parent` and `frames` are the host global itself — and every
// window member is defined on it:
//
//   - interface objects (Node, HTMLElement, Event, ...) as plain data properties, replacing
//     Node's own DOM-ish ones (Event, EventTarget, CustomEvent, MessageEvent, navigator,
//     FormData, ...) while installed. Node's DOMException, timers, URL, fetch, Blob,
//     TextEncoder, streams, crypto, performance, structuredClone ... are kept;
//   - window methods (addEventListener, requestAnimationFrame, matchMedia, ...) as data
//     properties holding functions bound to the window — plain data properties, so
//     @sinonjs/fake-timers (Vitest/Jest fake timers) can replace and restore them;
//   - window attributes (location, innerWidth, localStorage, onresize, ...) as accessors that
//     forward to the window, so `window.innerWidth = 500` reaches matchMedia. Read-only ones
//     are [Replaceable]-style: assigning shadows them with a data property.
//
// `document` is a data property (fast global reads). `document.defaultView` is redirected to
// the host global while installed so `el.ownerDocument.defaultView === window` holds.
//
// Everything defined is recorded with the previous descriptor (never invoking Node's lazy
// getters such as `localStorage`/`navigator`) and restored by `uninstall()`.
//
// Reading the descriptors of Node's lazy undici globals we replace (FormData, MessageEvent,
// CloseEvent, ErrorEvent) loads undici (~10 ms) and is deliberate, not just needed to restore
// them: undici's classes are evaluated against the *current* global `Event`/`EventTarget`
// (`class MessageEvent extends Event` in Node's bundle). Deferred until after our Event is
// installed, the first fetch()/Response/WebSocket use in a test would make Node's MessageEvent,
// CloseEvent, ErrorEvent, WebSocket and EventSource extend @ctrl/dom's classes for the rest of the
// process. (FormData/MessageEvent/CloseEvent could be re-fetched synchronously at uninstall via
// node:http and Response#formData; ErrorEvent has no synchronous public path.) It is the largest
// fixed cost of a test file's environment setup (~9 of ~13 ms in a fresh process), so it keeps
// getting re-investigated: the measurements and every alternative ruled out so far (deferring,
// re-fetching, a startup snapshot) are in bench/README.md "Worker startup".

import { installedWindowMethods, recordHostOriginal } from "./host-originals.ts";
import { Window, windowInterfaces, HOST_DELEGATES, installedWindows } from "./Window.ts";
import { currentWindowOrNull, setCurrentWindow } from "./current.ts";
import { $globalObject, $host, $options } from "../keys.ts";
import { type CompatProfile, hiddenGlobals, installCompatMembers } from "./compat.ts";
import { hideDevtoolsConsole } from "./devtools-console.ts";
import { optInInterfaces } from "./interfaces.ts";
import { shareAccessors } from "./shared-accessors.ts";

const SELF_REFERENCES = ["window", "self", "frames", "parent", "top"];

// Methods installed bound to the window.
const METHODS = [
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "requestIdleCallback",
  "cancelIdleCallback",
  "getSelection",
  "scroll",
  "scrollTo",
  "scrollBy",
  "resizeTo",
  "resizeBy",
  "moveTo",
  "moveBy",
  "alert",
  "confirm",
  "prompt",
  "print",
  "open",
  "close",
  "stop",
  "focus",
  "blur",
  "postMessage",
  "reportError",
  "captureEvents",
  "releaseEvents",
];

const HOST = new Set<string>(HOST_DELEGATES);

let attributeKeys: string[] | null = null;

/** Window attributes (accessors on Window.prototype that are not methods or interface objects). */
function windowAttributes(): string[] {
  if (attributeKeys !== null) return attributeKeys;
  const interfaces = windowInterfaces();
  const skip = new Set<string>([...SELF_REFERENCES, ...METHODS, "document", "constructor"]);
  const keys: string[] = [];
  for (
    let proto: object | null = Window.prototype;
    proto !== null && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (skip.has(key) || HOST.has(key) || key in interfaces || key.startsWith("_")) continue;
      const desc = Object.getOwnPropertyDescriptor(proto, key)!;
      if (desc.get === undefined) continue;
      skip.add(key);
      keys.push(key);
    }
  }
  // Plain per-window fields that are part of the Window interface.
  keys.push("name", "status", "opener");
  return (attributeKeys = keys);
}

function hasSetter(window: Window, key: string): boolean {
  for (let o: object | null = window; o !== null; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d !== undefined) return d.set !== undefined || d.writable === true;
  }
  return false;
}

/**
 * What a compat profile installs, worked out once per profile: names and descriptors only. The
 * attribute accessors are made per installation (see installGlobals).
 */
type ProfilePlan = {
  /** [name, descriptor] of the interface objects the profile exposes. */
  interfaces: Array<[string, PropertyDescriptor]>;
  methods: string[];
  /** Attributes the profile exposes. */
  attributes: string[];
  /**
   * Attributes the profile hides, plus the opt-in `visualViewport`: installed only when the
   * window has its own (createWindow({ visualViewport: true }) asked for it explicitly).
   */
  ownOnlyAttributes: string[];
};

const profilePlans = new Map<CompatProfile, ProfilePlan>();

function profilePlan(profile: CompatProfile): ProfilePlan {
  let plan = profilePlans.get(profile);
  if (plan !== undefined) return plan;
  const hidden = hiddenGlobals(profile);
  const interfaceEntries: Array<[string, PropertyDescriptor]> = [];
  for (const objects of [windowInterfaces(), optInInterfaces()]) {
    for (const name in objects) {
      if (hidden.has(name)) continue;
      interfaceEntries.push([name, { value: objects[name], writable: true, enumerable: false, configurable: true }]);
    }
  }
  const methods = METHODS.filter((key) => !hidden.has(key));
  const attributes: string[] = [];
  const ownOnlyAttributes: string[] = [];
  for (const key of windowAttributes()) (hidden.has(key) ? ownOnlyAttributes : attributes).push(key);
  ownOnlyAttributes.push("visualViewport");
  plan = { interfaces: interfaceEntries, methods, attributes, ownOnlyAttributes };
  profilePlans.set(profile, plan);
  return plan;
}

/**
 * Make `window` the host global, exposing what its compat profile allows (window/compat.ts).
 * Returns `uninstall()`, which restores every property it replaced, the shared prototypes'
 * profile-gated members and the previously current window.
 */
export function installGlobals(window: Window, target: Record<PropertyKey, unknown> = globalThis as never): () => void {
  // What each defined key was before (undefined: absent), in definition order. Restored in reverse,
  // so a key defined twice ends up as it was before the first definition.
  const savedKeys: string[] = [];
  const savedDescriptors: Array<PropertyDescriptor | undefined> = [];
  const previousWindow = currentWindowOrNull();
  const isGlobalThis = target === (globalThis as never);

  const define = (key: string, descriptor: PropertyDescriptor): void => {
    let existing: PropertyDescriptor | undefined;
    if (Object.hasOwn(target, key)) {
      existing = Object.getOwnPropertyDescriptor(target, key)!;
      if (!existing.configurable) return;
      if (isGlobalThis && "value" in existing) recordHostOriginal(key, existing.value);
    }
    savedKeys.push(key);
    savedDescriptors.push(existing);
    Object.defineProperty(target, key, descriptor);
  };

  // Window attributes: accessors made for this installation, closed over its window and target
  // (not shared between installations: a file could hang state on them, and `this` is not always
  // the target: Object.create(global), a Proxy of it, a contextified global's sandbox).
  // Whether an assignment reaches the window or replaces the property ([Replaceable]) follows
  // this window's own properties and prototype chain.
  const defineAttribute = (key: string): void => {
    const forwardSet = hasSetter(window, key);
    define(key, {
      get() {
        return (window as unknown as Record<string, unknown>)[key];
      },
      set: forwardSet
        ? (value: unknown) => {
            (window as unknown as Record<string, unknown>)[key] = value;
          }
        : (value: unknown) => {
            Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
          },
      enumerable: true,
      configurable: true,
    });
  };

  for (const key of SELF_REFERENCES)
    define(key, { value: target, writable: true, enumerable: true, configurable: true });

  define("document", { value: window.document, writable: true, enumerable: true, configurable: true });

  const profile = window[$options].compat;
  const plan = profilePlan(profile);
  const interfaceEntries = plan.interfaces;
  for (let i = 0; i < interfaceEntries.length; i++) define(interfaceEntries[i][0], interfaceEntries[i][1]);
  const restoreMembers = installCompatMembers(profile, windowInterfaces());

  const w = window as unknown as Record<string, (...args: unknown[]) => unknown>;
  const methods = plan.methods;
  for (let i = 0; i < methods.length; i++) {
    const key = methods[i];
    const bound = w[key].bind(window);
    installedWindowMethods.add(bound);
    define(key, { value: bound, writable: true, enumerable: true, configurable: true });
  }

  const attributes = plan.attributes;
  for (let i = 0; i < attributes.length; i++) defineAttribute(attributes[i]);
  const ownOnly = plan.ownOnlyAttributes;
  for (let i = 0; i < ownOnly.length; i++) if (Object.hasOwn(window, ownOnly[i])) defineAttribute(ownOnly[i]);

  // https://html.spec.whatwg.org/#dom-document-defaultview — the WindowProxy is the host global.
  const doc = window.document;
  Object.defineProperty(doc, "defaultView", { get: () => target, enumerable: true, configurable: true });

  // React's per-object accessors share one pair (shared-accessors.ts). A target that is not a
  // realm's global (a plain object) has no `Object` to wrap.
  const realmObject = target.Object as ObjectConstructor | undefined;
  // Sharing avoids V8 dictionary transitions. Bun's JavaScriptCore renders keyed
  // elements faster with React's own accessors (bench/README.md).
  const unshareAccessors = realmObject === undefined || process.versions.bun ? null : shareAccessors(realmObject);
  // React's development build skips its DevTools bookkeeping (devtools-console.ts).
  const showDevtoolsConsole = hideDevtoolsConsole(target.console as object | undefined);

  setCurrentWindow(window);
  const previousHost = window[$host];
  window[$host] = target as unknown as typeof globalThis;
  const previousGlobal = window[$globalObject];
  window[$globalObject] = target as unknown as Window;
  // Window.prototype operations called with the host global as `this` act on this window.
  const previousInstalled = installedWindows.get(target);
  installedWindows.set(target, window);

  let installed = true;
  return function uninstall(): void {
    if (!installed) return;
    installed = false;
    delete (doc as unknown as Record<string, unknown>).defaultView;
    // Reflect's forms return false instead of throwing: a key the test made non-configurable stays
    // as it is, and every other key is still restored.
    for (let i = savedKeys.length - 1; i >= 0; i--) {
      const descriptor = savedDescriptors[i];
      if (descriptor === undefined) Reflect.deleteProperty(target, savedKeys[i]);
      else Reflect.defineProperty(target, savedKeys[i], descriptor);
    }
    savedKeys.length = 0;
    savedDescriptors.length = 0;
    restoreMembers();
    unshareAccessors?.();
    showDevtoolsConsole?.();
    window[$host] = previousHost;
    window[$globalObject] = previousGlobal;
    if (installedWindows.get(target) === window) {
      if (previousInstalled === undefined) installedWindows.delete(target);
      else installedWindows.set(target, previousInstalled);
    }
    if (currentWindowOrNull() === window) setCurrentWindow(previousWindow);
  };
}
