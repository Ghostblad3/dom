// Interface objects exposed on every Window.
// https://webidl.spec.whatwg.org/#es-interfaces ("interface objects" live on the global)
//
// Every area appends its public classes to `src/index.ts`; this module turns that namespace
// into the window's interface objects, so nothing has to be registered twice. Interface
// objects are shared, module-level classes (docs/deviations.md): they are installed once on
// `Window.prototype` the first time a window is created, never per window.
//
// This module must stay a leaf (no value imports): window, html and events modules import it
// while the node modules are still initializing. `src/index.ts` registers its own namespace
// here at the end of its evaluation (`registerDomNamespace`). tagInterfaces reads every entry right
// away; in dist/ the namespace arrives as a plain object (scripts/postbuild.ts plainDomNamespace),
// not rolldown's getter namespace, whose ~260 getters each fresh process would compile.

let dom: Record<string, unknown> = Object.create(null);

/** Called once by src/index.ts with its module namespace. */
export function registerDomNamespace(namespace: object): void {
  dom = namespace as Record<string, unknown>;
  tagInterfaces(dom);
}

/**
 * Give every exported interface its class string (https://webidl.spec.whatwg.org/#dfn-class-string):
 * @@toStringTag on the interface prototype, so `Object.prototype.toString.call(document)` is
 * `[object Document]` rather than the nearest tagged ancestor's (`[object EventTarget]`) or
 * `[object Object]`. Classes that define their own tag keep it; aliases (WebKitCSSMatrix, SVGRect)
 * and legacy factory functions (Audio, Image, Option) are skipped, since their `prototype` belongs
 * to another interface. One pass at load, so new interfaces are covered without a call per class.
 */
function tagInterfaces(namespace: Record<string, unknown>): void {
  for (const name of Object.keys(namespace)) {
    const C = namespace[name];
    if (typeof C !== "function" || !isInterfaceName(name) || C.name !== name) continue;
    const proto = (C as { prototype?: unknown }).prototype;
    if (typeof proto !== "object" || proto === null || (proto as { constructor?: unknown }).constructor !== C) continue;
    if (Object.hasOwn(proto, Symbol.toStringTag)) continue;
    Object.defineProperty(proto, Symbol.toStringTag, { value: name, configurable: true });
  }
}

/** name → interface object (or namespace object such as CSS). */
export type InterfaceMap = Record<string, unknown>;

let interfaces: InterfaceMap | null = null;

function isInterfaceName(name: string): boolean {
  const c = name.charCodeAt(0);
  return c >= 65 && c <= 90;
}

/**
 * Collect the interface objects (once per process) and install them on `proto`
 * (Window.prototype). `fallbacks` fill in interfaces no area exports (yet). Returns the map
 * that `installGlobals` exposes on the host global.
 */
/**
 * Exported from @ctrl/dom but not on Window.prototype: installGlobals defines them on the global
 * only for compat profiles that expose them (window/compat.ts: ResizeObserver is "modern" only).
 */
const NOT_ON_WINDOW = new Set(["ResizeObserver", "ResizeObserverEntry", "ResizeObserverSize"]);

/** The NOT_ON_WINDOW interface objects, for installGlobals. */
export function optInInterfaces(): InterfaceMap {
  const map: InterfaceMap = Object.create(null);
  for (const name of NOT_ON_WINDOW) if (dom[name] !== undefined) map[name] = dom[name];
  return map;
}

export function ensureInterfaces(proto: object, fallbacks: InterfaceMap = {}): InterfaceMap {
  if (interfaces !== null) return interfaces;
  const map: InterfaceMap = Object.create(null);
  const ns = dom;
  for (const name of Object.keys(ns)) {
    if (!isInterfaceName(name) || NOT_ON_WINDOW.has(name)) continue;
    const value = ns[name];
    // Interface objects (classes), namespace objects (CSS) and legacy callback interface
    // objects (NodeFilter, https://webidl.spec.whatwg.org/#legacy-callback-interface-object).
    if (typeof value === "function" || (typeof value === "object" && value !== null)) map[name] = value;
  }
  for (const name of Object.keys(fallbacks)) {
    if (!(name in map)) map[name] = fallbacks[name];
  }
  // Install the interfaces before linking the holder into the prototype chain.
  // Starting in dictionary mode avoids hundreds of one-use shape transitions.
  const holder = Object.create(null);
  for (const name of Object.keys(map)) {
    if (Object.hasOwn(proto, name)) continue;
    Object.defineProperty(holder, name, { value: map[name], writable: true, configurable: true });
  }
  Object.setPrototypeOf(holder, Object.getPrototypeOf(proto));
  Object.setPrototypeOf(proto, holder);
  interfaces = map;
  return map;
}

type EventConstructor = new (type: string, init?: Record<string, unknown>) => import("../events/Event.ts").Event;

/** An Event subclass exported by `@ctrl/dom` (events area), looked up lazily. */
export function eventInterface(name: string): EventConstructor {
  return dom[name] as EventConstructor;
}
