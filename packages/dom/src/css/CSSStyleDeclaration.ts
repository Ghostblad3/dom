// https://drafts.csswg.org/cssom/#the-cssstyledeclaration-interface
// https://drafts.csswg.org/cssom/#the-elementcssinlinestyle-mixin
//
// One class for inline styles (backed by the owner's `style` attribute), rule styles
// (CSSStyleRule.style etc.) and computed styles (read-only, see computed.ts subclass).
// Storage is a DeclBlock (declarations.ts) so the cascade can read declarations without
// touching this wrapper.
//
// Named property accessors (camelCase, dashed, `webkit*`/`Webkit*`, `cssFloat`) are defined
// once on the prototype from the generated property list — no Proxy. Indexed access
// (`style[0]`) uses own data properties kept in sync with the declaration list (computed
// declarations use prototype getters instead, see computed.ts).

import type { AttrRecord } from "../nodes/NodeImpl.ts";
import type { Element } from "../nodes/Element.ts";
import { F_CE_CUSTOM, F_HAS_STYLE_ATTR, F_STYLE_DIRTY } from "../nodes/constants.ts";
import {
  asciiLowercase,
  attr,
  findAttributeByLocalNameRaw,
  markStyleDirty,
  setAttributeValue,
} from "../nodes/attributes.ts";
import { activeObservers, attributeObservation, queueAttributeMutationRecord } from "../observers/queue.ts";
import { DeclBlock, nameBit, shorthandCacheFor, type ShorthandCache } from "./declarations.ts";
import {
  allPropertyNames,
  canonicalPropertyName,
  cssPropertyToIDLAttribute,
  isCustomPropertyName,
} from "./properties.ts";
import { longhandsOf, shorthandFamily } from "./shorthands.ts";
import {
  normalizeCustom,
  normalizeLonghandWithEntry,
  propNormCache,
  serializeComponents,
  type PropNormCache,
} from "./values.ts";
import { $block, $impl, $indexed, $observed, $owner, $parentRule, $readonly, $updating, $version } from "../keys.ts";

/** Parent rule interface needed here (avoids importing cssom.ts). */
export interface DeclarationOwnerRule {
  /** Called after the declarations changed (bumps the style version). */
  _declarationsChanged(): void;
  /** Whether a declaration of `name` (with this importance) is allowed in the rule's block. */
  _accepts(name: string, important: boolean): boolean;
  /** Drops the declarations the rule does not allow; true if any were dropped. */
  _restrict(block: DeclBlock): boolean;
}

/** Custom properties and named longhands share the same normalized write and index update. */
function writeNormalized(
  style: CSSStyleDeclaration,
  name: string,
  value: string,
  important: boolean,
  family: number,
  bit: number,
): void {
  const oldValue = style._oldStyleValue();
  const block = style[$block];
  const change = block.putKnown(name, value, important, family, bit);
  if (change === 0) return;
  if (change === 2) style._appendIndex(block, name);
  style._changedAfterSync(oldValue);
}

export class CSSStyleDeclaration {
  /** Inline style owner element, or null. */
  declare [$owner]: Element | null;
  /** Rule owning these declarations (CSSStyleRule, CSSFontFaceRule, ...), or null. */
  declare [$parentRule]: DeclarationOwnerRule | null;
  declare [$block]: DeclBlock;
  /** Computed declarations are read-only. */
  declare [$readonly]: boolean;
  /** Set while this declaration writes its owner's style attribute. */
  declare [$updating]: boolean;
  /** Number of own indexed properties currently defined. */
  declare [$indexed]: number;

  constructor(
    owner: Element | null = null,
    block: DeclBlock | null = null,
    parentRule: DeclarationOwnerRule | null = null,
  ) {
    if (!accessorsInstalled) installAccessors();
    this[$owner] = owner;
    this[$parentRule] = parentRule;
    this[$block] = block ?? new DeclBlock();
    this[$readonly] = false;
    this[$updating] = false;
    this[$indexed] = 0;
    if (owner !== null && (owner[$impl].flags & F_HAS_STYLE_ATTR) !== 0) {
      const text = attr(owner[$impl], "style");
      if (text !== null && text !== "") this[$block].parse(text);
    }
    if (this[$block].names.length !== 0) this._syncIndices();
  }

  /** @internal Core hook: the owner's style attribute changed (https://drafts.csswg.org/cssom/#ref-for-concept-element-attributes-change-ext). */
  _attributeChanged(value: string | null): void {
    if (this[$updating]) return;
    this[$block].parse(value ?? "");
    this._syncIndices();
  }

  /** @internal Flush deferred inline style serialization into the owner's `style` AttrRecord. */
  _syncAttribute(record?: AttrRecord): void {
    const owner = this[$owner];
    if (owner === null) return;
    const impl = owner[$impl];
    impl.flags &= ~F_STYLE_DIRTY;
    const a = record ?? findAttributeByLocalNameRaw(impl, "style");
    if (a !== null) a.value = this[$block].serialize();
  }

  /**
   * Snapshot only the text an observer needs before changing the declaration block.
   * undefined skips queueing, null queues a record without an old value. Custom elements
   * use setAttributeValue, which handles both observers and attributeChangedCallback.
   */
  _oldStyleValue(): string | null | undefined {
    if (activeObservers === 0) return;
    const owner = this[$owner];
    if (owner === null) return;
    const impl = owner[$impl];
    if (!impl.doc[$observed] || (impl.flags & F_CE_CUSTOM) !== 0) return;
    switch (attributeObservation(impl, "style")) {
      case "none":
        return;
      case "record":
        return null;
      case "oldValue":
        return (impl.flags & F_STYLE_DIRTY) !== 0
          ? this[$block].serialize()
          : (findAttributeByLocalNameRaw(impl, "style")?.value ?? null);
    }
  }

  /**
   * https://drafts.csswg.org/cssom/#update-style-attribute-for
   *
   * Mutation records only need the old value. Except on custom elements, defer
   * serialization of the new value by marking F_STYLE_DIRTY and bumping the document
   * version. Attribute lookups call `syncStyleAttribute` before reading the value.
   * Code reading `NodeImpl.attrs` directly must do the same (see AttrRecord). React writes a `style` prop one property at a time and almost nothing reads the
   * attribute back: `react/styled-form-rerender` 3.6 → 2.5 ms, `dom/inline-style-mount` 0.76 →
   * 0.58 ms (bench/README.md "Where real suites spend their time").
   *
   * Otherwise eager: appended declarations, as in React's one-property-at-a-time mount, are
   * serialized onto the previous text (DeclBlock.serialize()), and a value changed in place is
   * spliced into it unless shorthand grouping could change (DeclBlock.put()).
   */
  _changed(oldValue?: string | null): void {
    this._syncIndices();
    this._changedAfterSync(oldValue);
  }

  _changedAfterSync(oldValue?: string | null): void {
    const owner = this[$owner];
    if (owner !== null) {
      const impl = owner[$impl];
      if ((impl.flags & F_CE_CUSTOM) === 0) {
        if (oldValue !== undefined) queueAttributeMutationRecord(impl, "style", null, oldValue);
        const nonEmpty = this[$block].names.length !== 0;
        if (nonEmpty && (impl.flags & F_HAS_STYLE_ATTR) !== 0) {
          impl.flags |= F_STYLE_DIRTY;
          impl.doc[$version]++;
          return;
        }
        markStyleDirty(impl, nonEmpty);
        return;
      }
      this[$updating] = true;
      try {
        setAttributeValue(impl, "style", this[$block].serialize());
      } finally {
        this[$updating] = false;
      }
    } else if (this[$parentRule] !== null) {
      const rule = this[$parentRule];
      if (rule._restrict(this[$block])) this._syncIndices();
      rule._declarationsChanged();
    }
  }

  _syncIndices(): void {
    const block = this[$block];
    const names = block.names;
    const n = names.length;
    const from = block.namesSynced;
    if (from === n && n === this[$indexed]) return;
    const self = this as unknown as Record<number, string>;
    for (let i = from; i < n; i++) self[i] = names[i];
    for (let i = n; i < this[$indexed]; i++) delete self[i];
    this[$indexed] = n;
    block.namesSynced = n;
  }

  _checkWritable(): void {
    if (this[$readonly]) {
      throw new DOMException(
        "Failed to execute on 'CSSStyleDeclaration': These styles are computed, and therefore read-only.",
        "NoModificationAllowedError",
      );
    }
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-csstext */
  get cssText(): string {
    if (this[$readonly]) return "";
    return this[$block].serialize();
  }

  set cssText(text: string) {
    this._checkWritable();
    const value = text === null ? "" : String(text);
    const oldValue = this._oldStyleValue();
    this[$block].parse(value);
    this._changed(oldValue);
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-length */
  get length(): number {
    return this[$block].names.length;
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-item */
  item(index: number): string {
    return this[$block].names[index >>> 0] ?? "";
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-getpropertyvalue */
  getPropertyValue(property: string): string {
    const p = String(property);
    // Step 1.1: ASCII lowercase (not toLowerCase, which also folds U+212A KELVIN SIGN to "k").
    return this[$block].getPropertyValue(isCustomPropertyName(p) ? p : asciiLowercase(p));
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-getpropertypriority */
  getPropertyPriority(property: string): string {
    const p = String(property);
    // Step 1.1: ASCII lowercase.
    return this[$block].getPropertyPriority(isCustomPropertyName(p) ? p : asciiLowercase(p));
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-setproperty */
  setProperty(property: string, value: string | null, priority: string = ""): void {
    this._checkWritable();
    let p = typeof property === "string" ? property : String(property);
    const isCustom = isCustomPropertyName(p);
    if (!isCustom) p = asciiLowercase(p);
    // WebIDL: `[LegacyNullToEmptyString] CSSOMString value` (undefined → "undefined", which is
    // then an invalid value and ignored) and `[LegacyNullToEmptyString] optional priority = ""`.
    const v = typeof value === "string" ? value : value === null ? "" : idlString(value);
    if (v === "") {
      this.removeProperty(p);
      return;
    }
    let important = false;
    if (priority !== "" && priority !== null) {
      const prio = typeof priority === "string" ? priority : idlString(priority);
      if (prio !== "") {
        if (asciiLowercase(prio) !== "important") return;
        important = true;
      }
    }
    // Step 4: a property the owning rule does not accept (@page, @keyframes) is not supported there.
    const rule = this[$parentRule];
    if (rule !== null && !rule._accepts(p, important)) return;
    // https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-setproperty step 9: only an
    // actual change updates the style attribute (no mutation record for the same value).
    if (isCustom) {
      const normV = normalizeCustom(v);
      if (normV !== null) writeNormalized(this, p, normV, important, 0, nameBit(p));
      return;
    }
    const oldValue = this._oldStyleValue();
    const block = this[$block];
    block.dirty = false;
    if (block.setValue(p, v, important, false) && block.dirty) this._changed(oldValue);
  }

  /**
   * Sets a descriptor of an at-rule's block (CSSFontFaceDescriptors and the other descriptor
   * interfaces, defined in css/cssom.ts): stored as written, since descriptors are not properties
   * the property tables validate. The empty string removes it.
   */
  _setDescriptor(name: string, value: unknown): void {
    this._checkWritable();
    const text = typeof value === "string" ? value : value === null ? "" : idlString(value);
    const block = this[$block];
    if (text.trim() === "") {
      if (block.remove(name)) this._changed();
      return;
    }
    const v = this._descriptorValue(name, text);
    if (v === null || block.getPropertyValue(name) === v) return;
    block.putParsed(name, v, false);
    this._changed();
  }

  /** A descriptor value checked against the descriptor's grammar and serialized; null if invalid. */
  _descriptorValue(_name: string, text: string): string | null {
    return serializeComponents(text);
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-removeproperty */
  removeProperty(property: string): string {
    this._checkWritable();
    let p = String(property);
    // Step 2: ASCII lowercase.
    if (!isCustomPropertyName(p)) p = asciiLowercase(p);
    const value = this[$block].getPropertyValue(p);
    const oldValue = this._oldStyleValue();
    if (this[$block].remove(p)) this._changed(oldValue);
    return value;
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-parentrule */
  get parentRule(): DeclarationOwnerRule | null {
    return this[$parentRule];
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-cssfloat */
  get cssFloat(): string {
    return this.getPropertyValue("float");
  }

  set cssFloat(value: string) {
    this._setLonghand("float", value, FLOAT_FAMILY, FLOAT_BIT, (floatNorm ??= propNormCache("float")));
  }

  /**
   * Getter steps of the camel-cased / dashed attributes
   * (https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-camel-cased-attribute), which are
   * getPropertyValue's without its conversions: `canonical` is the property once a legacy alias is resolved
   * (`-webkit-transform` → `transform`). Only longhands supply the same family and bit as their setter.
   */
  _getNamed(canonical: string, family = -1, bit = 0): string {
    const block = this[$block];
    return family === -1 ? block.getPropertyValue(canonical) : block.getLonghandValue(canonical, family, bit);
  }

  _appendIndex(block: DeclBlock, name: string): void {
    const idx = block.names.length - 1;
    if (block.namesSynced === idx && this[$indexed] === idx) {
      (this as unknown as Record<number, string>)[idx] = name;
      this[$indexed] = idx + 1;
      block.namesSynced = idx + 1;
    } else {
      this._syncIndices();
    }
  }

  /** Fast `_setNamed` for non-expanded-shorthand properties with closure-cached metadata and norm cache. */
  _setLonghand(canonical: string, value: unknown, family: number, bit: number, norm: PropNormCache): void {
    // The attribute setter invokes setProperty (https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-camel-cased-attribute),
    // whose step 1 throws on a computed declaration.
    if (this[$readonly]) this._checkWritable();
    const v = typeof value === "string" ? value : value === null ? "" : idlString(value);
    if (v === "") {
      const oldValue = this._oldStyleValue();
      if (this[$block].removeOneKnown(canonical, family, bit)) this._changed(oldValue);
      return;
    }
    const normalized = normalizeLonghandWithEntry(canonical, v, norm);
    if (normalized !== null) writeNormalized(this, canonical, normalized, false, family, bit);
  }

  /** Fast `_setNamed` for expanded shorthands with closure-cached longhands list and expansion memo. */
  _setShorthand(canonical: string, value: unknown, longhands: string[], cache: ShorthandCache): void {
    if (this[$readonly]) this._checkWritable();
    const v = typeof value === "string" ? value : value === null ? "" : idlString(value);
    if (v === "") {
      const oldValue = this._oldStyleValue();
      if (this[$block].remove(canonical)) this._changed(oldValue);
      return;
    }
    const block = this[$block];
    const oldValue = this._oldStyleValue();
    block.dirty = false;
    if (block.setExpandedShorthand(canonical, v, false, false, longhands, cache) && block.dirty) {
      this._changed(oldValue);
    }
  }

  *[Symbol.iterator](): IterableIterator<string> {
    const n = this.length;
    for (let i = 0; i < n; i++) yield this.item(i);
  }

  get [Symbol.toStringTag](): string {
    return "CSSStyleDeclaration";
  }
}

let accessorsInstalled = false;
// The builtin: a test realm's Object.defineProperty is wrapped (window/shared-accessors.ts).
const defineProperty = Object.defineProperty;

/**
 * Defines the camel-cased, webkit-cased and dashed attributes for every supported property
 * (https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-camel-cased-attribute). Done lazily
 * on first construction to keep module import cheap. The accessors live on a holder object
 * inserted between CSSStyleDeclaration.prototype and Object.prototype: defining ~1700
 * accessors on a null-prototype object that is not yet in a prototype chain is ~6x faster
 * than defining them on the class prototype (measured 28 ms → 5 ms).
 */
function installAccessors(): void {
  accessorsInstalled = true;
  const proto = CSSStyleDeclaration.prototype;
  const holder = Object.create(null) as Record<string, unknown>;
  // The first of the dashed, camel-cased and webkit-cased names to claim a key keeps it, and
  // the interface's own members (cssFloat, cssText, ...) win over all of them.
  const define = (key: string, descriptor: PropertyDescriptor): void => {
    if (key in holder || Object.hasOwn(proto, key)) return;
    defineProperty(holder, key, descriptor);
  };
  const names = allPropertyNames();
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const canonical = canonicalPropertyName(name);
    const longhands = longhandsOf(canonical);
    // One getter/setter pair per property, shared by its dashed, camel-cased and webkit-cased names.
    let descriptor: PropertyDescriptor;
    if (canonical === "all") {
      // Covers every longhand (declarations.ts setAll): setProperty's own steps.
      descriptor = {
        get(this: CSSStyleDeclaration): string {
          return this._getNamed(canonical);
        },
        set(this: CSSStyleDeclaration, value: unknown) {
          this.setProperty(canonical, value === null ? "" : idlString(value));
        },
        enumerable: true,
        configurable: true,
      };
    } else if (longhands !== undefined) {
      let shCache: ShorthandCache | null = null;
      descriptor = {
        get(this: CSSStyleDeclaration): string {
          return this._getNamed(canonical);
        },
        set(this: CSSStyleDeclaration, value: unknown) {
          this._setShorthand(canonical, value, longhands, (shCache ??= shorthandCacheFor(canonical)));
        },
        enumerable: true,
        configurable: true,
      };
    } else {
      const family = shorthandFamily(canonical);
      const bit = family === 0 ? nameBit(canonical) : 0;
      let norm: PropNormCache | null = null;
      descriptor = {
        get(this: CSSStyleDeclaration): string {
          return this._getNamed(canonical, family, bit);
        },
        set(this: CSSStyleDeclaration, value: unknown) {
          this._setLonghand(canonical, value, family, bit, (norm ??= propNormCache(canonical)));
        },
        enumerable: true,
        configurable: true,
      };
    }
    define(name, descriptor);
    if (name.indexOf("-") === -1) continue;
    define(cssPropertyToIDLAttribute(name, false), descriptor);
    if (name.charCodeAt(0) === 0x2d) define(cssPropertyToIDLAttribute(name, true), descriptor);
  }
  Object.setPrototypeOf(holder, Object.getPrototypeOf(proto));
  Object.setPrototypeOf(proto, holder);
}

const FLOAT_FAMILY = shorthandFamily("float");
const FLOAT_BIT = FLOAT_FAMILY === 0 ? nameBit("float") : 0;
let floatNorm: PropNormCache | null = null;

/** Named property accessors (installed at runtime from the property list) and indexed access. */
export interface CSSStyleDeclaration {
  // oxlint-disable-next-line no-explicit-any
  [property: string]: any;
  [index: number]: string;
}

/** WebIDL DOMString conversion (https://webidl.spec.whatwg.org/#js-DOMString): symbols throw. */
function idlString(v: unknown): string {
  if (typeof v === "symbol") throw new TypeError("Cannot convert a Symbol value to a string");
  return String(v);
}
