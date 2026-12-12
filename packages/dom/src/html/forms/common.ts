// Shared helpers for the forms area (https://html.spec.whatwg.org/#forms): small reflection
// readers used by internal algorithms, event firing and string utilities. IDL attribute
// reflection itself uses src/html/reflect.ts.

import { trimAscii } from "../../ascii.ts";
import { toUnsignedLong } from "../../webidl-convert.ts";
import type { NodeImpl } from "../../nodes/NodeImpl.ts";
import { contentAttr, readNonNegativeLong } from "../reflect.ts";
import { Event, setTrusted } from "../../events/Event.ts";
import { dispatch } from "../../events/dispatch.ts";
import { setAttribute } from "../../nodes/attributes.ts";
import type { EventTarget } from "../../events/EventTarget.ts";
import { $impl } from "../../keys.ts";

const INT_MAX = 2147483647;

/**
 * Reflect `unsigned long` attributes "limited to only positive numbers with fallback"
 * (input.size, textarea.rows/cols): 0 or out-of-range values read and write the default.
 * https://html.spec.whatwg.org/#reflecting-content-attributes-in-idl-attributes
 */
export function positiveWithFallback(C: { prototype: object }, idl: string, content: string, def: number): void {
  Object.defineProperty(C.prototype, idl, {
    get(this: { [$impl]: NodeImpl }) {
      return readNonNegativeLong(this[$impl], content, def, 1);
    },
    set(this: { [$impl]: NodeImpl }, v: unknown) {
      const n = toUnsignedLong(v);
      setAttribute(this[$impl], content, String(n >= 1 && n <= INT_MAX ? n : def));
    },
    enumerable: true,
    configurable: true,
  });
}

/**
 * Copies the members of `members` (an object literal, so getters keep their "get x" names) onto
 * `C.prototype` where `C` does not define its own, non-enumerable like class members.
 */
export function installDefaults(C: { prototype: object }, members: object): void {
  const proto = C.prototype;
  for (const key of Reflect.ownKeys(members)) {
    if (!Object.hasOwn(proto, key))
      Object.defineProperty(proto, key, { ...Object.getOwnPropertyDescriptor(members, key), enumerable: false });
  }
}

/**
 * URL reflection for `action`/`formAction`: the attribute resolved against the base URL, or the
 * document URL when the attribute is missing or empty
 * (https://html.spec.whatwg.org/#dom-fs-action).
 */
export function reflectActionURL(impl: NodeImpl, name: string): string {
  const v = contentAttr(impl, name);
  if (v === null || v === "") return impl.doc.URL;
  const url = URL.parse(v, impl.doc.baseURI);
  return url === null ? v : url.href;
}

// --- strings ------------------------------------------------------------------------------

/** https://infra.spec.whatwg.org/#strip-newlines — returns the input when there is nothing to strip. */
export function stripNewlines(s: string): string {
  return s.includes("\n") || s.includes("\r") ? s.replace(/[\r\n]/g, "") : s;
}

/** https://infra.spec.whatwg.org/#strip-and-collapse-ascii-whitespace */
export function stripAndCollapseWS(s: string): string {
  return trimAscii(s).replace(/[\t\n\f\r ]+/g, " ");
}

/** https://infra.spec.whatwg.org/#normalize-newlines */
export function normalizeNewlines(s: string): string {
  return s.indexOf("\r") === -1 ? s : s.replace(/\r\n?/g, "\n");
}

// --- events -------------------------------------------------------------------------------

export { fireEvent } from "../events.ts";

/** Dispatch a UA-constructed event (marked trusted). */
export function dispatchTrusted(target: EventTarget, event: Event): boolean {
  setTrusted(event);
  return dispatch(event, target);
}
