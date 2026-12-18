// CSS declaration blocks — the storage behind CSSStyleDeclaration, CSSStyleRule.style and
// inline styles, read directly by the cascade (no CSSStyleDeclaration allocation needed).
// https://drafts.csswg.org/cssom/#css-declaration-blocks

import { asciiLowercase } from "../nodes/attributes.ts";
import { parseDeclarationList, type RawDecl } from "./parser.ts";
import {
  canonicalPropertyName,
  computedPropertyNames,
  isCustomPropertyName,
  isSupportedProperty,
} from "./properties.ts";
import {
  containsVar,
  isCSSWideKeyword,
  normalizeCustom,
  normalizeLonghand,
  splitComponents,
  TK_IDENT,
} from "./values.ts";
import {
  expandShorthand,
  isExpandedShorthand,
  longhandsOf,
  MULTI_LAYER,
  serializeShorthand,
  shorthandFamily,
  shorthandsContaining,
} from "./shorthands.ts";

export class DeclBlock {
  /** Property names (lowercase, or custom property names as written). */
  declare names: string[];
  /** Specified values, already normalized. */
  declare values: string[];
  /** Created on the first !important declaration. Missing indices have normal priority. */
  declare important: boolean[] | null;
  /** Set by put()/removeOne() when they change the block (setProperty's "updated" flag). */
  declare dirty: boolean;
  /**
   * How many leading names are unchanged since the CSSStyleDeclaration last synced its indexed
   * properties (it sets this after syncing): appends keep the prefix, so only new indices are
   * written, and most style writes update a value in place and sync nothing.
   */
  declare namesSynced: number;
  /**
   * The last serialization and how many leading declarations it covers, or -1 once a declaration
   * was changed in place, moved or removed since. Declarations appended after it are serialized
   * onto its end (see serialize()), and a value changed in place is spliced into it (put()).
   */
  declare serialized: string;
  declare serializedCount: number;
  /**
   * Shorthand families (shorthandFamily bits) of the declarations `serialized` covers, or -1 when
   * not computed yet (only an append with shorthand longhands needs them).
   */
  declare serializedFamilies: number;
  /** Whether `serialized` has every declaration on its own, in order (no shorthand grouped). */
  declare serializedPlain: boolean;
  /**
   * Pending single-declaration in-place edit against `serialized` (when >= 0): `serializedCount === names.length`
   * and `serializedPlain` hold, every other declaration matches `serialized`, and `names[spliceIdx]`
   * occupies `spliceOldLen` code units in `serialized`. Flushed lazily in `serialize()`.
   */
  declare spliceIdx: number;
  declare spliceOldLen: number;
  /** Monotonic bitmask of shorthand families ever added since `clear()`. */
  declare families: number;
  /** Monotonic 32-bit bloom bitmask of `nameBit(name)` for non-shorthand properties (`family === 0`). */
  declare plainMask: number;
  /** Cascade cache: -1 = unknown, 0 = no pending-substitution shorthands, 1 = has at least one. */
  declare pendingState: number;
  /**
   * Whether a declaration of a logical property in a logical property group (LOGICAL_GROUPS)
   * exists: -1 = unknown, 0 = none, 1 = at least one. Only while one does can setting a declaration
   * in place have to move it (putKnown).
   */
  declare logical: number;

  constructor() {
    this.names = [];
    this.values = [];
    this.important = null;
    this.dirty = false;
    this.namesSynced = 0;
    this.serialized = "";
    this.serializedCount = 0;
    this.serializedFamilies = 0;
    this.serializedPlain = true;
    this.spliceIdx = -1;
    this.spliceOldLen = 0;
    this.families = 0;
    this.plainMask = 0;
    this.pendingState = 0;
    this.logical = 0;
  }

  get length(): number {
    return this.names.length;
  }

  indexOf(name: string, from = 0): number {
    const names = this.names;
    for (let i = from; i < names.length; i++) if (names[i] === name) return i;
    return -1;
  }

  /**
   * Whether `property`, an expanded shorthand kept as one declaration with a pending-substitution
   * `value` (var()), had one of its longhands set on its own since. The declaration stands for
   * longhands that all hold its pending value; once one does not, the shorthand has no
   * serialization (https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-getpropertyvalue step 2).
   */
  pendingShorthandSplit(property: string, value: string): boolean {
    const longhands = longhandsOf(property);
    if (longhands === undefined) return false;
    let found = false;
    for (let i = 0; i < longhands.length && !found; i++) found = this.indexOf(longhands[i]) !== -1;
    return found && containsVar(value);
  }

  isImportant(index: number): boolean {
    return this.important?.[index] === true;
  }

  private markImportant(index: number): void {
    (this.important ??= new Array<boolean>(index + 1))[index] = true;
  }

  clear(): void {
    this.names.length = 0;
    this.values.length = 0;
    this.important = null;
    this.namesSynced = 0;
    this.serialized = "";
    this.serializedCount = 0;
    this.serializedFamilies = 0;
    this.serializedPlain = true;
    this.spliceIdx = -1;
    this.spliceOldLen = 0;
    this.families = 0;
    this.plainMask = 0;
    this.pendingState = 0;
    this.logical = 0;
  }

  /** Low-level set: update in place, or append. */
  put(name: string, value: string, important: boolean): void {
    const fam = shorthandFamily(name);
    this.putKnown(name, value, important, fam, fam === 0 ? nameBit(name) : 0);
  }

  /**
   * Low-level set when the caller already knows `family = shorthandFamily(name)` and
   * `bit = family === 0 ? nameBit(name) : 0`.
   * Returns 0 if unchanged, 1 if updated in place, 2 if appended.
   */
  putKnown(name: string, value: string, important: boolean, family: number, bit: number): number {
    let i = this.indexOfKnown(name, family, bit);
    if (i !== -1 && this.logical !== 0 && this.setMovesToEnd(name, i)) {
      this.removeAt(i);
      i = -1;
    }
    if (i === -1) {
      if (this.spliceIdx !== -1) this.finishSplice();
      this.appendDeclaration(name, value, important, family, bit);
      this.dirty = true;
      return 2;
    }
    const oldImp = this.isImportant(i);
    if (this.values[i] === value && oldImp === important) return 0;
    if (this.serializedCount === this.names.length && this.serializedPlain && family === 0) {
      this.deferSplice(i, oldImp);
    } else {
      this.invalidateSerialization();
    }
    this.values[i] = value;
    if (important) this.markImportant(i);
    else if (oldImp) this.important![i] = false;
    this.dirty = true;
    return 1;
  }

  /** A named longhand cannot require shorthand serialization. */
  getLonghandValue(name: string, family: number, bit: number): string {
    const i = this.indexOfKnown(name, family, bit);
    return i === -1 ? "" : this.values[i];
  }

  private indexOfKnown(name: string, family: number, bit: number): number {
    const mask = family === 0 ? this.plainMask & bit : this.families & family;
    return mask === 0 ? -1 : this.indexOf(name);
  }

  private invalidateSerialization(): void {
    this.serializedCount = -1;
    this.spliceIdx = -1;
  }

  // A second edit to a different property or an append needs the previous edit settled.
  // Rebuilding small blocks on read is cheaper than splicing on every write.
  private finishSplice(): void {
    if (this.names.length > SPLICE_FLUSH_MIN) this.flushSplice();
    else this.invalidateSerialization();
  }

  private deferSplice(i: number, important: boolean): void {
    // Repeated edits to the same declaration keep its original serialized length.
    if (this.spliceIdx === i) return;
    if (this.spliceIdx !== -1) {
      this.finishSplice();
      if (this.serializedCount === -1) return;
    }
    this.spliceIdx = i;
    this.spliceOldLen = this.names[i].length + this.values[i].length + (important ? 14 : 3);
  }

  /**
   * Flushes a deferred single-declaration edit (`spliceIdx`) into a plain `serialized`
   * (declarations joined by one space, each `name: value;` or `name: value !important;`).
   */
  private flushSplice(): void {
    const i = this.spliceIdx;
    const oldLen = this.spliceOldLen;
    this.spliceIdx = -1;
    const names = this.names;
    const values = this.values;
    const imp = this.important;
    // Each preceding declaration contributes ": " and "; ". A priority adds " !important".
    let start = 4 * i;
    for (let j = 0; j < i; j++) start += names[j].length + values[j].length;
    if (imp !== null) {
      for (let j = 0; j < i; j++) {
        if (imp[j]) start += 11;
      }
    }
    const text = this.serialized;
    this.serialized =
      text.slice(0, start) +
      serializeDeclaration(names[i], values[i], imp !== null && imp[i] === true) +
      text.slice(start + oldLen);
  }

  /** Low-level set used while parsing a block: a later declaration moves to the end, but never overrides an important one with a normal one. */
  putParsed(name: string, value: string, important: boolean): void {
    const fam = shorthandFamily(name);
    const bit = fam === 0 ? nameBit(name) : 0;
    const i = this.indexOfKnown(name, fam, bit);
    if (i !== -1) {
      if (this.isImportant(i) && !important) return;
      this.deleteDeclaration(i);
    } else if (this.spliceIdx !== -1) this.invalidateSerialization();
    this.appendDeclaration(name, value, important, fam, bit);
  }

  private appendDeclaration(name: string, value: string, important: boolean, fam: number, bit: number): void {
    this.names.push(name);
    this.values.push(value);
    if (important) this.markImportant(this.names.length - 1);
    if (fam === 0) {
      this.plainMask |= bit;
      if (this.logical === 0) this.logical = -1;
    } else this.families |= fam;
    this.pendingState = -1;
  }

  /**
   * https://drafts.csswg.org/cssom/#set-a-css-declaration: setting `name`, declared at `i`, moves
   * its declaration to the end when a later declaration is in the same logical property group
   * with the other mapping logic (physical vs. logical,
   * https://drafts.csswg.org/css-logical-1/#logical-property-group), so the one set last wins.
   */
  setMovesToEnd(name: string, i: number): boolean {
    const group = LOGICAL_GROUPS.get(name);
    if (group === undefined) return false;
    const names = this.names;
    if (this.logical === -1) {
      let any = 0;
      for (let j = 0; j < names.length && any === 0; j++) {
        const g = LOGICAL_GROUPS.get(names[j]);
        if (g !== undefined && (g & 1) === 1) any = 1;
      }
      this.logical = any;
      if (any === 0) return false;
    }
    for (let j = i + 1; j < names.length; j++) {
      const g = LOGICAL_GROUPS.get(names[j]);
      if (g !== undefined && g !== group && g >> 1 === group >> 1) return true;
    }
    return false;
  }

  /** Removes `name`; returns true if it was present. */
  removeOne(name: string): boolean {
    const fam = shorthandFamily(name);
    return this.removeOneKnown(name, fam, fam === 0 ? nameBit(name) : 0);
  }

  /** Removes `name` using precomputed `family` and `bit`; returns true if it was present. */
  removeOneKnown(name: string, family: number, bit: number): boolean {
    const i = this.indexOfKnown(name, family, bit);
    if (i === -1) return false;
    this.removeAt(i);
    return true;
  }

  /** Removes the declaration at `i`. */
  removeAt(i: number): void {
    this.dirty = true;
    this.deleteDeclaration(i);
  }

  private deleteDeclaration(i: number): void {
    this.names.splice(i, 1);
    this.values.splice(i, 1);
    this.important?.splice(i, 1);
    this.pendingState = -1;
    if (i < this.namesSynced) this.namesSynced = i;
    this.invalidateSerialization();
  }

  /**
   * https://drafts.csswg.org/cssom/#set-a-css-declaration with value parsing/expansion.
   * `property` must already be normalized (lowercase unless custom). Returns false if the
   * value was invalid (nothing changed).
   */
  setValue(property: string, value: string, important: boolean, parsing: boolean): boolean {
    property = canonicalPropertyName(property);
    if (isCustomPropertyName(property)) {
      const v = normalizeCustom(value);
      if (v === null) return false;
      if (parsing) this.putParsed(property, v, important);
      else this.putKnown(property, v, important, 0, nameBit(property));
      return true;
    }
    if (property === "all") return this.setAll(value, important, parsing);
    if (isExpandedShorthand(property)) {
      return this.setExpandedShorthand(
        property,
        value,
        important,
        parsing,
        longhandsOf(property)!,
        shorthandCacheFor(property),
      );
    }
    if (!isSupportedProperty(property)) return false;
    const v = normalizeLonghand(property, value);
    if (v === null) return false;
    this.putOrParsed(property, v, important, parsing);
    // A longhand set after a stored (unexpanded) shorthand overrides part of it; keep both like jsdom.
    return true;
  }

  /**
   * `setValue` for the `all` shorthand (https://drafts.csswg.org/css-cascade-5/#all-shorthand),
   * whose only values are the CSS-wide keywords: every longhand it covers gets the keyword. While
   * parsing, each moves to the end (unless an !important declaration a normal one cannot
   * override); setProperty sets existing declarations in place and appends the rest
   * (https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-setproperty step 8). A var() value is
   * kept as one `all` declaration, as other shorthands' are.
   */
  setAll(value: string, important: boolean, parsing: boolean): boolean {
    const trimmed = value.trim();
    const keyword = asciiLowercase(trimmed);
    if (!isCSSWideKeyword(keyword)) {
      if (!containsVar(trimmed)) return false;
      this.removeAll();
      this.putOrParsed("all", trimmed, important, parsing);
      return true;
    }
    const longhands = allLonghands();
    const names = this.names;
    const values = this.values;
    const n = names.length;
    if (parsing) {
      const keptNames: string[] = [];
      const keptValues: string[] = [];
      const keptImportant: boolean[] = [];
      const covered = allCovered();
      // Important declarations a normal `all` cannot override stay where they are.
      let stays: Set<string> | null = null;
      let anyImportant = important;
      for (let j = 0; j < n; j++) {
        const name = names[j];
        const imp = this.isImportant(j);
        if (name === "all") continue;
        if (covered.has(name)) {
          if (important || !imp) continue;
          (stays ??= new Set()).add(name);
        }
        keptNames.push(name);
        keptValues.push(values[j]);
        keptImportant.push(imp);
        if (imp) anyImportant = true;
      }
      for (let k = 0; k < longhands.length; k++) {
        if (stays !== null && stays.has(longhands[k])) continue;
        keptNames.push(longhands[k]);
        keptValues.push(keyword);
        keptImportant.push(important);
      }
      this.names = keptNames;
      this.values = keptValues;
      this.important = anyImportant ? keptImportant : null;
      this.namesSynced = 0;
    } else {
      this.removeOne("all");
      const index = new Map<string, number>();
      for (let j = 0; j < names.length; j++) index.set(names[j], j);
      let changed = n !== names.length;
      for (let k = 0; k < longhands.length; k++) {
        const j = index.get(longhands[k]);
        if (j === undefined) {
          names.push(longhands[k]);
          values.push(keyword);
          if (important) this.markImportant(names.length - 1);
          changed = true;
        } else if (values[j] !== keyword || this.isImportant(j) !== important) {
          values[j] = keyword;
          if (important) this.markImportant(j);
          else if (this.important !== null) this.important[j] = false;
          changed = true;
        }
      }
      if (!changed) return true;
    }
    this.families |= ALL_FAMILIES;
    this.plainMask = -1;
    this.logical = -1;
    this.pendingState = -1;
    this.invalidateSerialization();
    this.dirty = true;
    return true;
  }

  /** Removes `all` and every declaration it covers; returns true if anything was removed. */
  removeAll(): boolean {
    const names = this.names;
    const n = names.length;
    const covered = allCovered();
    let w = 0;
    for (let j = 0; j < n; j++) {
      const name = names[j];
      if (name === "all" || covered.has(name)) continue;
      if (w !== j) {
        names[w] = name;
        this.values[w] = this.values[j];
        if (this.important !== null) this.important[w] = this.important[j] === true;
      }
      w++;
    }
    if (w === n) return false;
    names.length = w;
    this.values.length = w;
    if (this.important !== null && this.important.length > w) this.important.length = w;
    this.namesSynced = 0;
    this.dirty = true;
    this.pendingState = -1;
    this.invalidateSerialization();
    return true;
  }

  /**
   * The value `all` serializes to: its kept declaration's (var()), or the CSS-wide keyword every
   * longhand it covers holds with one priority, else "". With `priority`, "important" when that
   * priority is important.
   */
  allValue(priority: boolean): string {
    const i = this.indexOf("all");
    if (i !== -1) {
      // A longhand set since splits the var() value (see pendingShorthandSplit).
      const covered = allCovered();
      for (let j = 0; j < this.names.length; j++) if (covered.has(this.names[j])) return "";
      return priority ? (this.isImportant(i) ? "important" : "") : this.values[i];
    }
    if (!canCoverAll(this.names.length)) return "";
    const longhands = allLonghands();
    const index = new Map<string, number>();
    for (let j = 0; j < this.names.length; j++) index.set(this.names[j], j);
    let keyword = "";
    let important = false;
    for (let k = 0; k < longhands.length; k++) {
      const j = index.get(longhands[k]);
      if (j === undefined) return "";
      if (k === 0) {
        keyword = this.values[j];
        important = this.isImportant(j);
        if (!isCSSWideKeyword(keyword)) return "";
      } else if (this.values[j] !== keyword || this.isImportant(j) !== important) return "";
    }
    if (priority) return important ? "important" : "";
    return keyword;
  }

  /** Expanded-shorthand path of `setValue`, callable directly with closure-cached `longhands` and `cache`. */
  setExpandedShorthand(
    property: string,
    value: string,
    important: boolean,
    parsing: boolean,
    longhands: string[],
    cache: ShorthandCache,
  ): boolean {
    let entry: ShorthandCacheEntry | null | undefined;
    if (value === cache.lastIn) {
      entry = cache.lastOut;
    } else {
      entry = cache.values.get(value);
      if (entry === undefined) entry = computeShorthandEntry(property, value, longhands, cache.values);
      if (value.length <= 64) {
        cache.lastIn = value;
        cache.lastOut = entry;
      }
    }
    if (entry === null) return false;
    if (entry === KEEP_SHORTHAND_ENTRY) {
      // Pending-substitution (var()) or unexpandable value: store the shorthand itself.
      for (let i = 0; i < longhands.length; i++) this.removeOne(longhands[i]);
      this.putOrParsed(property, value.trim(), important, parsing);
      this.families |= shorthandFamily(longhands[0]);
      return true;
    }
    const fam = entry.family;
    const vals = entry.vals;
    if ((this.families & fam) === 0) {
      this.appendShorthand(entry, longhands, important, parsing);
      return true;
    }
    this.removeOne(property);
    for (let i = 0; i < longhands.length; i++) this.putOrParsed(longhands[i], vals[i], important, parsing);
    return true;
  }

  private appendShorthand(entry: ShorthandCacheEntry, longhands: string[], important: boolean, parsing: boolean): void {
    // Fast path: no declaration of this shorthand's family exists yet, so skip all
    // indexOf scans and extend the cached serialization directly when up to date.
    const names = this.names;
    const values = this.values;
    const from = names.length;
    const len = longhands.length;
    for (let i = 0; i < len; i++) {
      names.push(longhands[i]);
      values.push(entry.vals[i]);
    }
    if (important) {
      const imp = (this.important ??= new Array<boolean>(from + len));
      for (let i = 0; i < len; i++) imp[from + i] = true;
    }
    this.families |= entry.family;
    this.dirty = true;
    if (this.spliceIdx !== -1) {
      this.invalidateSerialization();
    } else if (!parsing && this.serializedCount === from && entry.serialized !== "") {
      const piece = important ? entry.serializedImportant : entry.serialized;
      this.serialized = this.serialized === "" ? piece : this.serialized + " " + piece;
      this.serializedCount = names.length;
      this.serializedPlain = false;
      if (this.serializedFamilies !== -1) this.serializedFamilies |= entry.family;
    }
  }

  putOrParsed(name: string, value: string, important: boolean, parsing: boolean): void {
    if (parsing) this.putParsed(name, value, important);
    else this.put(name, value, important);
  }

  /** https://drafts.csswg.org/cssom/#parse-a-css-declaration-block — replaces the contents. */
  parse(text: string): void {
    this.clear();
    if (text === "") return;
    this.addRaw(parseDeclarationList(text));
  }

  addRaw(decls: RawDecl[]): void {
    for (let i = 0; i < decls.length; i++) {
      const d = decls[i];
      // Property names are ASCII case-insensitive: not toLowerCase, which folds U+212A KELVIN SIGN to "k".
      const name = isCustomPropertyName(d.name) ? d.name : asciiLowercase(d.name);
      this.setValue(name, d.value, d.important, true);
    }
  }

  /** Removes a property (expanding shorthands); returns true if anything was removed. */
  remove(property: string): boolean {
    property = canonicalPropertyName(property);
    if (property === "all") return this.removeAll();
    let removed = this.removeOne(property);
    const longhands = longhandsOf(property);
    if (longhands !== undefined) for (const l of longhands) if (this.removeOne(l)) removed = true;
    return removed;
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-getpropertyvalue */
  getPropertyValue(property: string): string {
    property = canonicalPropertyName(property);
    const fam = shorthandFamily(property);
    const i = this.indexOfKnown(property, fam, fam === 0 ? nameBit(property) : 0);
    if (i !== -1) {
      // Only a block with shorthand families can hold an expanded shorthand kept as one declaration.
      if (this.families !== 0 && this.pendingShorthandSplit(property, this.values[i])) return "";
      return this.values[i];
    }
    const longhands = longhandsOf(property);
    if (longhands === undefined) return property === "all" ? this.allValue(false) : "";
    if ((this.families & shorthandFamily(longhands[0])) === 0) return "";
    const vals: string[] = [];
    let imp = -1;
    for (let k = 0; k < longhands.length; k++) {
      const j = this.indexOf(longhands[k]);
      if (j === -1) return "";
      const li = this.isImportant(j) ? 1 : 0;
      if (imp === -1) imp = li;
      else if (imp !== li) return "";
      vals.push(this.values[j]);
    }
    return serializeShorthand(property, vals, false);
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstyledeclaration-getpropertypriority */
  getPropertyPriority(property: string): string {
    if (this.important === null) return "";
    property = canonicalPropertyName(property);
    const i = this.indexOf(property);
    if (i !== -1) return this.isImportant(i) ? "important" : "";
    const longhands = longhandsOf(property);
    if (longhands === undefined) return property === "all" ? this.allValue(true) : "";
    for (let k = 0; k < longhands.length; k++) {
      const j = this.indexOf(longhands[k]);
      if (j === -1 || !this.isImportant(j)) return "";
    }
    return "important";
  }

  /**
   * https://drafts.csswg.org/cssom/#serialize-a-css-declaration-block, incrementally.
   *
   * React writes inline styles one property at a time on mount, and every write serializes the
   * block into the style attribute (CSSStyleDeclaration._changed), so an element with N inline
   * properties serialized N(N+1)/2 declarations. When the only changes since the last call are
   * appended declarations, the result is the previous text followed by the appended declarations
   * serialized on their own. The shorthand loop can only group declarations of one shorthand
   * family, so that holds unless an appended longhand shares a family with an earlier
   * declaration; then the whole block is serialized again.
   * bench dom/inline-style-mount (8 properties on 500 elements): 1.18 → 0.80 ms, allocation
   * 3.8 → 2.0 MB per iteration; dom/inline-style-shorthand-mount (Base UI's visually hidden
   * input, with border/padding/margin): 3.0 → 1.5 ms, 7.2 → 2.9 MB (Node 26.12, 11 paired
   * samples each).
   */
  serialize(): string {
    const n = this.names.length;
    const from = this.serializedCount;
    if (from === n) {
      if (this.spliceIdx !== -1) this.flushSplice();
      return this.serialized;
    }
    this.spliceIdx = -1;
    if (from < 0 || canCoverAll(n) || (this.families !== 0 && !this.extendFamilies(from))) {
      this.serializedPlain = true;
      this.serializedFamilies = -1;
      this.serialized = this.serializeAll(0);
    } else {
      const appended = this.serializeAll(from);
      this.serialized = this.serialized === "" ? appended : this.serialized + " " + appended;
    }
    this.serializedCount = n;
    return this.serialized;
  }

  /** Extend the cached family mask unless an appended declaration overlaps an earlier family. */
  private extendFamilies(from: number): boolean {
    const names = this.names;
    const n = names.length;
    let families = 0;
    for (let i = from; i < n; i++) families |= shorthandFamily(names[i]);
    let before = this.serializedFamilies;
    if (families !== 0 && before === -1) {
      before = 0;
      for (let i = 0; i < from; i++) before |= shorthandFamily(names[i]);
    }
    if ((families & before) !== 0) return false;
    this.serializedFamilies = before | families;
    return true;
  }

  /**
   * https://drafts.csswg.org/cssom/#serialize-a-css-declaration-block over the declarations from
   * `from` on, as if they were the whole block (no cache). serialize() passes a `from` past 0 only
   * when no shorthand family has declarations on both sides of it.
   */
  serializeAll(from = 0): string {
    const names = this.names;
    const values = this.values;
    const n = names.length;
    if (n === from) return "";
    // A single declaration cannot combine into any of the expanded shorthands.
    if (this.families !== 0 && n > from + 1) return this.serializeShorthands(from);
    let out = serializeDeclaration(names[from], values[from], this.isImportant(from));
    for (let i = from + 1; i < n; i++) {
      out += " " + serializeDeclaration(names[i], values[i], this.isImportant(i));
    }
    return out;
  }

  private serializeShorthands(from: number): string {
    const names = this.names;
    const values = this.values;
    const n = names.length;
    let out = "";
    const count = n - from;
    const useMask = count <= 32;
    let doneMask = 0;
    let doneSet: Set<number> | null = null;
    // `all` comes first in preferred order (it has the most longhands): when every longhand it
    // covers holds one CSS-wide keyword with one priority, they serialize as `all` where the
    // first of them is.
    let allAt = -1;
    let allText = "";
    if (canCoverAll(count)) {
      const keyword = this.allValue(false);
      if (isCSSWideKeyword(keyword)) {
        doneSet = new Set();
        const covered = allCovered();
        for (let i = from; i < n; i++) {
          if (!covered.has(names[i])) continue;
          if (allAt === -1) allAt = i;
          doneSet.add(i);
        }
        allText = serializeDeclaration("all", keyword, this.isImportant(allAt));
        this.serializedPlain = false;
      }
    }
    for (let i = from; i < n; i++) {
      const rel = i - from;
      if (i === allAt) {
        out += (out === "" ? "" : " ") + allText;
        continue;
      }
      if (useMask ? (doneMask & (1 << rel)) !== 0 : doneSet !== null && doneSet.has(i)) continue;
      const name = names[i];
      const important = this.isImportant(i);
      const shorthands = shorthandsContaining(name);
      let emitted = false;
      if (shorthands !== undefined) {
        for (let s = 0; s < shorthands.length && !emitted; s++) {
          const sh = shorthands[s];
          const longhands = longhandsOf(sh)!;
          const len = longhands.length;
          // Usually some longhand is missing: check before collecting values (fewer declarations
          // than longhands rules it out without a lookup).
          if (len > count) continue;
          let ok = true;
          for (let k = 0; k < len; k++) {
            const lh = longhands[k];
            const hint = i + k;
            const j = hint < n && names[hint] === lh ? hint : this.indexOf(lh, from);
            if (
              j === -1 ||
              this.isImportant(j) !== important ||
              (useMask ? (doneMask & (1 << (j - from))) !== 0 : doneSet !== null && doneSet.has(j))
            ) {
              ok = false;
              break;
            }
            scratchIdxs[k] = j;
            scratchVals[k] = values[j];
          }
          if (!ok) continue;
          scratchVals.length = len;
          const v = serializeShorthand(sh, scratchVals, false);
          scratchVals.length = 0;
          if (v === "") continue;
          this.serializedPlain = false;
          if (useMask) {
            for (let k = 0; k < len; k++) doneMask |= 1 << (scratchIdxs[k] - from);
          } else {
            if (doneSet === null) doneSet = new Set();
            for (let k = 0; k < len; k++) doneSet.add(scratchIdxs[k]);
          }
          out += (out === "" ? "" : " ") + serializeDeclaration(sh, v, important);
          emitted = true;
        }
      }
      if (emitted) continue;
      out += (out === "" ? "" : " ") + serializeDeclaration(name, values[i], important);
    }
    return out;
  }
}

/**
 * Declaration count above which a change arriving while an in-place edit is pending (DeclBlock
 * `spliceIdx`) lands that edit into `serialized` rather than dropping the cached text: dropping
 * it is free for a small block written several times between reads (bench dom/inline-style-churn,
 * 11 properties), but makes the next read serialize a large block again (514 declarations, two
 * edits then a read, 2,000 rounds: 19.4 ms when dropped, 2.3 ms when every edit was spliced in
 * eagerly as before deferring).
 */
const SPLICE_FLUSH_MIN = 32;

// The hundreds of longhands covered by `all` cannot fit in a mask-sized block.
// Avoid building the full list and set on the first inline style write.
function canCoverAll(count: number): boolean {
  return count > 32 && count >= allLonghands().length;
}

/** Scratch buffers for serializeShorthands (never retained past serializeShorthand). */
const scratchVals: string[] = [];
const scratchIdxs: number[] = [];

/**
 * The longhands `all` covers: every property but `direction`, `unicode-bidi` and custom properties
 * (https://drafts.csswg.org/css-cascade-5/#all-shorthand), as the longhands getComputedStyle()
 * enumerates. Built on first use.
 */
let ALL_LIST: string[] | null = null;
let ALL_LONGHANDS: Set<string> | null = null;
let ALL_FAMILIES = 0;

function allLonghands(): string[] {
  if (ALL_LIST !== null) return ALL_LIST;
  const names = computedPropertyNames();
  const list: string[] = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (name === "all" || name === "direction" || name === "unicode-bidi") continue;
    list.push(name);
    ALL_FAMILIES |= shorthandFamily(name);
  }
  ALL_LONGHANDS = new Set(list);
  return (ALL_LIST = list);
}

function allCovered(): Set<string> {
  if (ALL_LONGHANDS === null) allLonghands();
  return ALL_LONGHANDS!;
}

/**
 * Logical property groups (https://drafts.csswg.org/css-logical-1/#logical-property-group): each
 * member maps to its group's index * 2, plus 1 for the logical (flow-relative) members.
 */
const LOGICAL_GROUPS = new Map<string, number>();
{
  const sides = (prefix: string, suffix: string): string[] => [
    `${prefix}top${suffix}`,
    `${prefix}right${suffix}`,
    `${prefix}bottom${suffix}`,
    `${prefix}left${suffix}`,
  ];
  const flow = (prefix: string, suffix: string): string[] => [
    `${prefix}block-start${suffix}`,
    `${prefix}block-end${suffix}`,
    `${prefix}inline-start${suffix}`,
    `${prefix}inline-end${suffix}`,
  ];
  const groups: [string[], string[]][] = [
    [sides("margin-", ""), flow("margin-", "")],
    [sides("padding-", ""), flow("padding-", "")],
    [sides("border-", "-width"), flow("border-", "-width")],
    [sides("border-", "-style"), flow("border-", "-style")],
    [sides("border-", "-color"), flow("border-", "-color")],
    [sides("", ""), flow("inset-", "")],
    [sides("scroll-margin-", ""), flow("scroll-margin-", "")],
    [sides("scroll-padding-", ""), flow("scroll-padding-", "")],
    [
      ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"],
      ["border-start-start-radius", "border-start-end-radius", "border-end-start-radius", "border-end-end-radius"],
    ],
    [
      ["width", "height"],
      ["inline-size", "block-size"],
    ],
    [
      ["min-width", "min-height"],
      ["min-inline-size", "min-block-size"],
    ],
    [
      ["max-width", "max-height"],
      ["max-inline-size", "max-block-size"],
    ],
    [
      ["overflow-x", "overflow-y"],
      ["overflow-inline", "overflow-block"],
    ],
    [
      ["overscroll-behavior-x", "overscroll-behavior-y"],
      ["overscroll-behavior-inline", "overscroll-behavior-block"],
    ],
    [
      ["contain-intrinsic-width", "contain-intrinsic-height"],
      ["contain-intrinsic-inline-size", "contain-intrinsic-block-size"],
    ],
  ];
  for (let g = 0; g < groups.length; g++) {
    for (const name of groups[g][0]) LOGICAL_GROUPS.set(name, g * 2);
    for (const name of groups[g][1]) LOGICAL_GROUPS.set(name, g * 2 + 1);
  }
}

/** Single bit in `DeclBlock.plainMask` for a non-shorthand property name (`family === 0`). */
export function nameBit(name: string): number {
  const len = name.length;
  return 1 << ((name.charCodeAt(0) * 31 + name.charCodeAt(len >> 1) * 17 + name.charCodeAt(len - 1) * 7 + len) & 31);
}

/** https://drafts.csswg.org/cssom/#serialize-a-css-declaration */
function serializeDeclaration(property: string, value: string, important: boolean): string {
  return property + ": " + value + (important ? " !important;" : ";");
}

export interface ShorthandCacheEntry {
  vals: string[];
  family: number;
  serialized: string;
  serializedImportant: string;
}

/** longhandValues' answer for var() and multi-layer values: keep the shorthand as one declaration. */
const KEEP_SHORTHAND_ENTRY: ShorthandCacheEntry = {
  vals: MULTI_LAYER,
  family: 0,
  serialized: "",
  serializedImportant: "",
};

export interface ShorthandCache {
  values: Map<string, ShorthandCacheEntry | null>;
  lastIn: string;
  lastOut: ShorthandCacheEntry | null;
}

const shorthandValues = new Map<string, ShorthandCache>();

/** Returns the per-property shorthand expansion memo (shared across named setters and setValue). */
export function shorthandCacheFor(property: string): ShorthandCache {
  let cache = shorthandValues.get(property);
  if (cache === undefined) {
    cache = { values: new Map(), lastIn: "", lastOut: null };
    shorthandValues.set(property, cache);
  }
  return cache;
}

/**
 * Computes and memoizes the longhand values (longhandsOf order) an expanded shorthand declaration
 * sets, KEEP_SHORTHAND_ENTRY, or null if the value is invalid. The result is shared: callers must
 * not modify it.
 */
function computeShorthandEntry(
  property: string,
  value: string,
  longhands: string[],
  byValue: Map<string, ShorthandCacheEntry | null>,
): ShorthandCacheEntry | null {
  let vals: string[] | null = null;
  const trimmed = value.trim();
  const comps = trimmed === "" ? null : splitComponents(trimmed);
  if (comps === null) vals = null;
  else if (comps.length === 1 && comps[0].type === TK_IDENT && isCSSWideKeyword(comps[0].lower))
    vals = new Array(longhands.length).fill(comps[0].lower);
  else if (containsVar(trimmed)) vals = MULTI_LAYER;
  else vals = expandShorthand(property, trimmed);
  let result: ShorthandCacheEntry | null;
  if (vals === null) result = null;
  else if (vals === MULTI_LAYER) result = KEEP_SHORTHAND_ENTRY;
  else {
    const shText = serializeShorthand(property, vals, false);
    result = {
      vals,
      family: shorthandFamily(longhands[0]),
      serialized: shText === "" ? "" : serializeDeclaration(property, shText, false),
      serializedImportant: shText === "" ? "" : serializeDeclaration(property, shText, true),
    };
  }
  if (byValue.size === 256) byValue.clear();
  byValue.set(value, result);
  return result;
}

/** Parses a style attribute / declaration list into a fresh block. */
export function parseDeclBlock(text: string): DeclBlock {
  const b = new DeclBlock();
  b.parse(text);
  return b;
}
