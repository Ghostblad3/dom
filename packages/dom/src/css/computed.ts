// Read-only, live computed style declarations.
// https://drafts.csswg.org/cssom/#dom-window-getcomputedstyle
// https://drafts.csswg.org/cssom/#resolved-values

import type { Element } from "../nodes/Element.ts";
import type { NodeImpl } from "../nodes/NodeImpl.ts";
import { asciiLowercase } from "../nodes/attributes.ts";
import { nodeCache } from "../nodes/cache.ts";
import { DeclBlock } from "./declarations.ts";
import { CSSStyleDeclaration } from "./CSSStyleDeclaration.ts";
import { computedValue, computedValueCanonical, customPropertyNames } from "./cascade.ts";
import { computedPropertyNames } from "./properties.ts";
import { lazyIndexGetterTable, ensureIndexGetters } from "../collections/indexed.ts";
import { $el, $impl, $pseudo, $readonly } from "../keys.ts";

// All computed declarations read from the cascade. Their inherited, read-only block stays empty.
const EMPTY_BLOCK = new DeclBlock();
Object.freeze(EMPTY_BLOCK.names);
Object.freeze(EMPTY_BLOCK.values);
Object.freeze(EMPTY_BLOCK);

/**
 * Computed declarations enumerate every longhand (sorted, like browsers) and resolve values
 * lazily through the cascade's per-element cache, so reads stay live across mutations.
 */
export class CSSComputedStyleDeclaration extends CSSStyleDeclaration {
  declare [$el]: NodeImpl;
  declare [$pseudo]: string | null;

  constructor(el: NodeImpl, pseudo: string | null) {
    super(null, EMPTY_BLOCK);
    this[$el] = el;
    this[$pseudo] = pseudo;
    this[$readonly] = true;
    if (table.count <= 1) ensureIndexGetters(table, computedPropertyNames().length);
  }

  override get length(): number {
    if (this[$pseudo] === INVALID) return 0;
    const n = computedPropertyNames().length + customNames(this[$el], this[$pseudo]).length;
    if (n > table.count) ensureIndexGetters(table, n);
    return n;
  }

  override item(index: number): string {
    if (this[$pseudo] === INVALID) return "";
    const names = computedPropertyNames();
    const i = index >>> 0;
    if (i < names.length) return names[i];
    return customNames(this[$el], this[$pseudo])[i - names.length] ?? "";
  }

  override getPropertyValue(property: string): string {
    if (this[$pseudo] === INVALID) return "";
    return computedValue(this[$el], String(property), this[$pseudo]);
  }

  override _getNamed(_name: string, canonical: string): string {
    if (this[$pseudo] === INVALID) return "";
    return computedValueCanonical(this[$el], canonical, this[$pseudo]);
  }

  override getPropertyPriority(_property: string): string {
    return "";
  }

  override get cssText(): string {
    return "";
  }

  override set cssText(_text: string) {
    this._checkWritable();
  }

  override _syncIndices(): void {}
}

const table = lazyIndexGetterTable(CSSComputedStyleDeclaration.prototype, (self, i) =>
  (self as CSSComputedStyleDeclaration).item(i),
);

/** Marker for unsupported pseudo-elements: an empty declaration (https://drafts.csswg.org/cssom/#dom-window-getcomputedstyle step 4). */
const INVALID = "\0invalid";

function customNames(el: NodeImpl, pseudo: string | null): readonly string[] {
  return customPropertyNames(el, pseudo);
}

/** https://drafts.csswg.org/cssom/#dom-window-getcomputedstyle — the declaration object is reused per element (it is live). */
export function getComputedStyle(element: Element, pseudoElement?: string | null): CSSStyleDeclaration {
  const impl = element[$impl];
  let pseudo =
    pseudoElement === undefined || pseudoElement === null || pseudoElement === "" ? null : String(pseudoElement);
  if (pseudo !== null) {
    const lower = asciiLowercase(pseudo);
    if (lower.charCodeAt(0) !== 0x3a) pseudo = null;
    else if (lower !== "::before" && lower !== "::after" && lower !== ":before" && lower !== ":after") pseudo = INVALID;
  }
  if (pseudo === null) {
    const c = nodeCache(impl);
    return (c.computedStyle ??= new CSSComputedStyleDeclaration(impl, null)) as CSSComputedStyleDeclaration;
  }
  return new CSSComputedStyleDeclaration(impl, pseudo);
}
