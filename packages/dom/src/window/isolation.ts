// Interface objects are shared, module-level classes (docs/deviations.md), so a patch a test file
// makes to them (`HTMLElement.prototype.scrollIntoView = jest.fn()`, spies on prototype getters,
// `Element.prototype.setPointerCapture ??= ...` in setup files) would outlive the file in a
// reused worker (Jest always; Vitest with `isolate: false`). jsdom avoids this by creating new
// interfaces per window; we snapshot instead.
//
// `captureInterfaceBaseline()` records, once per process, the own property descriptors of every
// interface object, its `prototype`, and every prototype up the chain to Object.prototype that
// belongs to an interface. `restoreInterfaces()` diffs the current state against it and puts
// back changed, added and removed properties. Environments call capture at setup (before any
// test code) and restore at teardown.

import { constants as vmConstants, createContext, runInContext } from "node:vm";
import { isArrayIndex } from "../collections/indexed.ts";
import { defineSharedAccessor, unsharedDefineProperty } from "./shared-accessors.ts";
import { windowInterfaces, Window } from "./Window.ts";
import { defineHidden } from "../webidl-runtime.ts";

type InterfaceSnapshot = {
  target: object;
  keys: PropertyKey[];
  descriptors: Array<PropertyDescriptor | null>;
  keySet: Set<PropertyKey> | null;
};
type Snapshot = InterfaceSnapshot[];

let baseline: Snapshot | null = null;

function targets(): object[] {
  const out = new Set<object>();
  const interfaces = windowInterfaces();
  for (const name in interfaces) {
    const value = interfaces[name];
    if (value === null || (typeof value !== "object" && typeof value !== "function")) continue;
    out.add(value as object);
    const proto = (value as { prototype?: unknown }).prototype;
    if (typeof value === "function" && proto !== null && typeof proto === "object") out.add(proto);
  }
  out.add(Window.prototype);
  return [...out];
}

function snapshot(target: object): InterfaceSnapshot {
  const keys = Reflect.ownKeys(target);
  const descriptors = new Array<PropertyDescriptor | null>(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    descriptors[i] = isArrayIndex(key) ? null : Object.getOwnPropertyDescriptor(target, key)!;
  }
  return { target, keys, descriptors, keySet: null };
}

/** The objects in the baseline (interface objects and their prototypes). */
let guarded: WeakSet<object> | null = null;

/** Record the pristine interface state (first call wins; later calls are no-ops). */
export function captureInterfaceBaseline(): void {
  if (baseline !== null) return;
  baseline = [];
  guarded = new WeakSet();
  for (const t of targets()) {
    baseline.push(snapshot(t));
    guarded.add(t);
  }
  ownObjectCreateMaps();
}

/** A realm that lives as long as the process (see ownObjectCreateMaps). */
type MapOwner = ((prototypes: object[]) => unknown[]) & { owned?: unknown[] };
let mapOwner: MapOwner | null = null;

/**
 * V8 caches the map `Object.create(proto)` builds on `proto`, with the calling realm's `Object`
 * as its constructor, and reuses it from every realm. For prototypes every test file shares — the
 * interface prototypes, and the outer realm's Object.prototype, which every `module.exports` Jest
 * makes inherits from and bundlers' CommonJS interop (`__toESM`) hands to Object.create — the
 * first test file to call it would own the map, and the objects each later file makes with it
 * would keep that file's realm (window, document, module graph) alive for the rest of the worker.
 * So a small permanent realm makes them first. Again after each restore: changing a prototype can
 * replace its map, and the cache with it.
 */
function ownObjectCreateMaps(): void {
  if (baseline === null) return;
  const owner = (mapOwner ??= runInContext(
    "(prototypes) => prototypes.map((p) => Object.create(p))",
    createContext(vmConstants.DONT_CONTEXTIFY),
  ) as MapOwner);
  const prototypes: object[] = [Object.prototype];
  for (let i = 0; i < baseline.length; i++) {
    const target = baseline[i].target;
    if (typeof target !== "function") prototypes.push(target);
  }
  // Hang the retained objects off `owner` (which stays live in `mapOwner`) so minifiers cannot
  // dead-code-eliminate the write — V8 holds the Object.create map cache weakly.
  owner.owned = owner(prototypes);
}

type Descriptors = Record<PropertyKey, PropertyDescriptor>;
type RealmGlobal = { Object: ObjectConstructor; Reflect: typeof Reflect };

/** `desc` with `configurable: true` when it would define a non-configurable property. */
function configurableDescriptor(desc: PropertyDescriptor): PropertyDescriptor {
  return desc !== null && typeof desc === "object" && desc.configurable !== true
    ? { ...desc, configurable: true }
    : desc;
}

/**
 * Make properties a test file defines on interface objects and prototypes configurable, so
 * `restoreInterfaces()` can undo them. `Object.defineProperty`/`defineProperties` default to
 * non-configurable: shadow-dom-testing-library adds `ShadowRoot.prototype.outerHTML` that way,
 * the getter outlived its file, and the next file in the worker crashed reading
 * `ShadowRoot.prototype.outerHTML` (it calls the getter on the prototype). Patches `realm`'s own
 * `Object.defineProperty`, `Object.defineProperties` and `Reflect.defineProperty` (a test file's
 * vm global has its own intrinsics; @ctrl/dom's code in the outer realm is unaffected). Call after
 * `captureInterfaceBaseline()`. docs/deviations.md.
 */
export function guardInterfaceDefinitions(realm: RealmGlobal): void {
  const set = guarded;
  if (set === null) return;
  const O = realm.Object;
  const R = realm.Reflect;
  // One wrapper per realm: this one shares React's accessors too (shared-accessors.ts).
  const defineProperty = unsharedDefineProperty(O);
  const defineProperties = O.defineProperties;
  const reflectDefineProperty = R.defineProperty;
  // CPU profiles charge the native defineProperty's work to these wrappers: in Sentry's suite
  // `defineProperty` here showed ~1 s of self time, which was React's dev-mode defineProperty
  // calls on every element. Turning the guard off changed neither wall time nor CPU time.
  const wrappers = {
    defineProperty<T>(o: T, key: PropertyKey, desc: PropertyDescriptor & ThisType<unknown>): T {
      if (set.has(o as object)) return defineProperty(o, key, configurableDescriptor(desc));
      return defineSharedAccessor(defineProperty, o, key, desc);
    },
    defineProperties<T>(o: T, props: Descriptors & ThisType<unknown>): T {
      if (!set.has(o as object) || props === null || typeof props !== "object") return defineProperties(o, props);
      const coerced: Descriptors = {};
      for (const key of Reflect.ownKeys(props)) {
        if (Object.getOwnPropertyDescriptor(props, key)?.enumerable)
          coerced[key as string] = configurableDescriptor((props as Record<PropertyKey, PropertyDescriptor>)[key]);
      }
      return defineProperties(o, coerced);
    },
    reflectDefineProperty(o: object, key: PropertyKey, desc: PropertyDescriptor): boolean {
      return reflectDefineProperty(o, key, set.has(o) ? configurableDescriptor(desc) : desc);
    },
  };
  // Same names and lengths as the originals; data properties like the intrinsics' (writable,
  // configurable, not enumerable: what defineHidden defines).
  Object.defineProperty(wrappers.reflectDefineProperty, "name", { value: "defineProperty" });
  defineHidden(O, "defineProperty", wrappers.defineProperty);
  defineHidden(O, "defineProperties", wrappers.defineProperties);
  defineHidden(R, "defineProperty", wrappers.reflectDefineProperty);
}

function sameDescriptor(a: PropertyDescriptor, b: PropertyDescriptor): boolean {
  return (
    a.value === b.value &&
    a.get === b.get &&
    a.set === b.set &&
    a.writable === b.writable &&
    a.enumerable === b.enumerable &&
    a.configurable === b.configurable
  );
}

/** Undo every change made to interface objects/prototypes since the baseline. Returns how many properties were restored. */
export function restoreInterfaces(): number {
  if (baseline === null) return 0;
  let restored = 0;
  for (let i = 0; i < baseline.length; i++) {
    const original = baseline[i];
    const target = original.target;
    const keys = Reflect.ownKeys(target);
    // Added properties. Array-index keys are ours: collections/indexed.ts grows index getters on
    // collection prototypes on demand and remembers the bound, so deleting them would leave
    // `list[i]` undefined for every later file in the worker. Tests don't patch index keys.
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j];
      if (key === original.keys[j] || (original.keySet ??= new Set(original.keys)).has(key) || isArrayIndex(key))
        continue;
      if (Reflect.deleteProperty(target, key)) restored++;
    }
    // Per key on purpose: one getOwnPropertyDescriptors call per target measured twice as slow
    // (0.5 → 1.0 ms per Jest test file; it also copies the collections' index getters).
    for (let j = 0; j < original.keys.length; j++) {
      const key = original.keys[j];
      const desc = original.descriptors[j];
      if (desc === null) continue;
      const current = Object.getOwnPropertyDescriptor(target, key);
      if (current !== undefined && sameDescriptor(current, desc)) continue;
      // Changed or removed.
      try {
        Object.defineProperty(target, key, desc);
        restored++;
      } catch {
        // Non-configurable now (frozen by the test): nothing we can do.
      }
    }
  }
  ownObjectCreateMaps();
  return restored;
}
