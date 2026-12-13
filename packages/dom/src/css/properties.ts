// Property metadata: the supported property list (generated from spec data), inheritance,
// initial values, shorthand flags, and the IDL attribute names
// for CSSStyleDeclaration's named accessors.
// https://drafts.csswg.org/cssom/#css-property-to-idl-attribute
// https://drafts.csswg.org/css-cascade-5/#inheriting

import { PROPERTY_FLAGS, PROPERTY_INITIALS, PROPERTY_NAMES } from "./data/properties.ts";

// React probes style attributes at startup. Installing the accessors only needs
// the names, so keep the metadata packed until a value or computed style is read.
let names: string[] | undefined;
let initials: string[] | undefined;

export function allPropertyNames(): readonly string[] {
  return (names ??= PROPERTY_NAMES.split(" "));
}

// The low two bits of an ASCII digit are the low two bits of its value.
const INHERITED = 1;
const SHORTHAND = 2;

interface PropInfo {
  inherited: boolean;
  initial: string;
}

/**
 * Legacy name aliases (https://compat.spec.whatwg.org/#css-simple-aliases, plus
 * `-webkit-appearance` and `-webkit-user-select` from css-ui-4 and `-webkit-text-size-adjust`
 * from css-size-adjust): at parse time the alias is the standard property, so a declaration set
 * through one is stored, serialized (cssText) and read back under the standard name
 * (https://drafts.csswg.org/css-cascade-5/#legacy-name-alias). jsdom ≤30 kept them separate;
 * jsdom 31 and browsers alias them. `-webkit-line-clamp` is not one: css-overflow-4 defines it as
 * a legacy shorthand of its own.
 *
 * Every other `-webkit-` row of the table whose unprefixed name is a property is one (the
 * `-webkit-mask-box-image*` family aliases `mask-border*`); the rest (`-webkit-box-*`,
 * `-webkit-text-fill-color`, `-webkit-text-stroke*`) have no standard counterpart. Built on the
 * first `-`-prefixed lookup (properties.test.ts pins the full list).
 */
let legacyAliases: Map<string, string> | null = null;

function buildLegacyAliases(): Map<string, string> {
  const table = allPropertyNames();
  const map = new Map<string, string>();
  // The table is sorted, so its `-webkit-` rows come first.
  for (let i = 0; i < table.length; i++) {
    const name = table[i];
    if (name.charCodeAt(0) !== 0x2d) break;
    if (name === "-webkit-line-clamp") continue;
    const target = name.startsWith("-webkit-mask-box-image") ? "mask-border" + name.slice(22) : name.slice(8);
    if (propertyIndex(target) !== -1) map.set(name, target);
  }
  return map;
}

/** The property a lowercase name stands for: the aliased property for a legacy name alias, else the name. */
export function canonicalPropertyName(lower: string): string {
  return lower.charCodeAt(0) === 0x2d && lower.charCodeAt(1) !== 0x2d
    ? ((legacyAliases ??= buildLegacyAliases()).get(lower) ?? lower)
    : lower;
}

// Cache only the handful of properties read in a typical document.
const info = new Map<string, PropInfo>();

/** Index of `name` in the property table (sorted by name; properties.test.ts checks), or -1. */
function propertyIndex(name: string): number {
  const table = allPropertyNames();
  let lo = 0;
  let hi = table.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = table[mid];
    if (candidate === name) return mid;
    if (candidate < name) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/** Metadata for a lowercase property name, or undefined if unsupported. */
export function propertyInfo(name: string): PropInfo | undefined {
  let p = info.get(name);
  if (p !== undefined) return p;
  const i = propertyIndex(name);
  if (i === -1) return undefined;
  initials ??= PROPERTY_INITIALS.split("|");
  p = { inherited: (PROPERTY_FLAGS.charCodeAt(i) & INHERITED) !== 0, initial: initials[i] };
  info.set(name, p);
  return p;
}

export function isSupportedProperty(name: string): boolean {
  return propertyInfo(name) !== undefined;
}

export function isCustomPropertyName(name: string): boolean {
  return name.length > 2 && name.charCodeAt(0) === 0x2d && name.charCodeAt(1) === 0x2d;
}

export function isInherited(name: string): boolean {
  if (isCustomPropertyName(name)) return true;
  const p = propertyInfo(name);
  return p !== undefined && p.inherited;
}

let computedNames: string[] | null = null;

/**
 * Properties enumerated by computed style declarations: longhands (no spec longhands of
 * their own), unprefixed, sorted — like browsers' `getComputedStyle()` item list.
 */
export function computedPropertyNames(): readonly string[] {
  if (computedNames !== null) return computedNames;
  const properties = allPropertyNames();
  computedNames = [];
  for (let i = 0; i < properties.length; i++) {
    const name = properties[i];
    if (name.charCodeAt(0) === 0x2d || (PROPERTY_FLAGS.charCodeAt(i) & SHORTHAND) !== 0) continue;
    computedNames.push(name);
  }
  return computedNames;
}

/**
 * https://drafts.csswg.org/cssom/#css-property-to-idl-attribute — "margin-top" → "marginTop",
 * "-webkit-x" → "WebkitX" (with lowercase_first = false), "float" → also "cssFloat".
 */
export function cssPropertyToIDLAttribute(property: string, lowercaseFirst: boolean): string {
  // Copy whole words when installing the style accessors at startup.
  let start = lowercaseFirst && property.charCodeAt(0) === 0x2d ? 1 : 0;
  let out = "";
  for (let dash = property.indexOf("-", start); dash !== -1; dash = property.indexOf("-", start)) {
    out += property.slice(start, dash) + property.charAt(dash + 1).toUpperCase();
    start = dash + 2;
  }
  return out + property.slice(start);
}
