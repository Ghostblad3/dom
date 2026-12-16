// Internal selector API for other areas (css cascade, testing-library, user-event, html).
//
// https://drafts.csswg.org/selectors-4/#specificity-rules
// https://drafts.csswg.org/selectors-4/#match-a-selector-against-a-pseudo-element
//
// For the css agent: compile a rule's selector list once with `compileSelectorList`, bucket each
// `CompiledSelector` by `keyKind`/`key` (the subject compound's id, else first class, else
// lowercased tag; look elements up with `el.id`, `classTokens(el)`, `asciiLowercase(el.name)`),
// sort by `specificity` (a packed number: compare numerically), and test candidates with
// `matchesSelector(sel, el, pseudoElement?)`.

import type { NodeImpl } from "../nodes/NodeImpl.ts";
import { CSSTokenizer } from "../css/tokenizer.ts";
import { type SelectorList, SelectorParser, pseudoClassId, P_UNKNOWN } from "./parser.ts";
import {
  firstIdentifierEscape,
  serializeSelectorList,
  withNamespaceContext,
  type NamespaceContext,
} from "./serialize.ts";
import {
  ancestorHashes,
  attributeNamesIn,
  type CComplex,
  compileClassPredicate,
  compileComplex,
  CompileInfo,
  isTrivialSubjectKey,
  KEY_CLASS,
  KEY_ID,
  KEY_NONE,
  KEY_TAG,
  type Matcher,
  type NthMemo,
  type SelectorBatch,
  matchComplex,
  matchesClass,
  matchFeaturelessHost,
  resetMemos,
  setHostContext,
  setScope,
  STABLE_PREDICATES,
  subjectKey,
  unpackSpecificity,
} from "./compile.ts";
import { $cx, $nthMemos } from "../keys.ts";

export { KEY_NONE, KEY_ID, KEY_CLASS, KEY_TAG, unpackSpecificity };
export { buildAncestorFilter, mayMatchAncestors } from "./filter.ts";
export { beginStateDeps, endStateDeps, stateDepsHold, type StateDeps } from "./compile.ts";
export { setHoverTarget, setActiveTarget } from "./state.ts";

/** One complex selector of a compiled list. */
export class CompiledSelector {
  /** Source text of this complex selector (trimmed). */
  declare readonly text: string;
  /** Packed specificity: a * 2^20 + b * 2^10 + c (each saturating at 1023). Compare numerically. */
  declare readonly specificity: number;
  /** KEY_ID / KEY_CLASS / KEY_TAG / KEY_NONE (universal or pseudo-class-only subject). */
  declare readonly keyKind: number;
  /** The id, class name, or lowercased tag name for `keyKind`; "" for KEY_NONE. */
  declare readonly key: string;
  /** Subject pseudo-element without colons ("before", "part::before", ...), or "" for elements. */
  declare readonly pseudoElement: string;
  /** Depends on state not covered by Document._version (focus, hover, checkedness, values, ...). */
  declare readonly volatile: boolean;
  /**
   * Ancestor-filter hashes (filter.ts; -1 = none): names some ancestor of the subject must have.
   * Test with `mayMatchAncestors(h0, h1, h2, h3)` after `buildAncestorFilter(el)`.
   */
  declare readonly h0: number;
  declare readonly h1: number;
  declare readonly h2: number;
  declare readonly h3: number;
  /** Matching needs no :scope, :nth-* memo reset or host context: `matchesSelectorDirect` may skip that setup. */
  declare readonly direct: boolean;
  /** Selector is solely its bucketed class or id key (no other tests/combinators/pseudo-element). */
  declare readonly trivial: boolean;
  /** Remaining matcher when bucket lookup already proved the class key (e.g. `:hover` / `:disabled` for `.class:pseudo`). */
  declare readonly keyedFn: Matcher | null;
  /** @internal Null for .class and .class:pseudo, fully described by key and keyedFn. */
  declare readonly [$cx]: CComplex | null;
  /** @internal */
  declare readonly [$nthMemos]: NthMemo[] | null;

  constructor(text: string, program: CComplex | string, info: CompileInfo, keyedFn: Matcher | null = null) {
    this.text = text;
    this.volatile = info.volatile;
    this.keyedFn = keyedFn;
    if (typeof program === "string") {
      this[$cx] = null;
      this.specificity = keyedFn === null ? 1024 : 2048;
      this.keyKind = KEY_CLASS;
      this.key = program;
      this.pseudoElement = "";
      this.h0 = -1;
      this.h1 = -1;
      this.h2 = -1;
      this.h3 = -1;
      this.direct = true;
      this.trivial = keyedFn === null;
    } else {
      const cx = program;
      this[$cx] = cx;
      this.specificity = cx.specificity;
      const key = subjectKey(cx);
      this.keyKind = key.kind;
      this.key = key.value;
      this.pseudoElement = cx.pseudoElement;
      const hashes = ancestorHashes(cx);
      this.h0 = hashes.length > 0 ? hashes[0] : -1;
      this.h1 = hashes.length > 1 ? hashes[1] : -1;
      this.h2 = hashes.length > 2 ? hashes[2] : -1;
      this.h3 = hashes.length > 3 ? hashes[3] : -1;
      this.direct = !info.usesScope && info.nthMemos === null;
      this.trivial = isTrivialSubjectKey(cx);
    }
    this[$nthMemos] = info.nthMemos;
  }

  /** Specificity as an (a, b, c) tuple. */
  get specificityTuple(): [number, number, number] {
    return unpackSpecificity(this.specificity);
  }
}

/** Calls `visit` with the name of every attribute selector in `selector` (as written and lowercased). */
export function selectorAttributeNames(selector: CompiledSelector, visit: (name: string) => void): void {
  if (selector[$cx] !== null) attributeNamesIn(selector[$cx], visit);
}

export interface CompiledSelectorList {
  readonly text: string;
  /** CSSOM serialization (https://drafts.csswg.org/cssom/#serialize-a-group-of-selectors), computed lazily. */
  readonly serialized: string;
  readonly selectors: readonly CompiledSelector[];
}

class LazyCompiledSelectorList implements CompiledSelectorList {
  declare readonly text: string;
  declare readonly selectors: readonly CompiledSelector[];
  #serialized: string | null;

  constructor(text: string, selectors: readonly CompiledSelector[], serialized: string | null = null) {
    this.text = text;
    this.selectors = selectors;
    this.#serialized = serialized;
  }

  get serialized(): string {
    return (this.#serialized ??= serializeSelector(this.text) ?? this.text);
  }
}

export interface CompileOptions {
  /** @namespace prefixes declared in the style sheet (prefix → URI; null URI = no namespace). */
  namespaces?: ReadonlyMap<string, string | null>;
  /** The style sheet's default namespace (`@namespace url(...)`), if any. */
  defaultNamespace?: string | null;
  /** Temporary lookup for repeated tests in a single stylesheet parse. */
  batch?: SelectorBatch;
}

// Use a power of two so the ancestor filter's class hash can index the table.
// The table lives only for this batch. Individual insertions skip it.
export function selectorBatch(ruleCount: number): CompileOptions | undefined {
  if (ruleCount < 32) return undefined;
  return { batch: { classTests: new Array(ruleCount < 512 ? 128 : 1024), predicateTests: new Map() } };
}

const CLASS_INFO = new CompileInfo();
CLASS_INFO.treeOnly = false;
const CLASS_PSEUDO_VOLATILE_INFO = new CompileInfo();
CLASS_PSEUDO_VOLATILE_INFO.treeOnly = false;
CLASS_PSEUDO_VOLATILE_INFO.volatile = true;

/** Bare classes and .class:pseudo rules can use the cascade key directly. */
function compileFastClassSelector(text: string, batch?: SelectorBatch): CompiledSelectorList | undefined {
  if (text.length < 2 || text.charCodeAt(0) !== 0x2e) return undefined;
  const raw = text.slice(1);
  let end = firstIdentifierEscape(raw);
  if (end === raw.length) {
    return new LazyCompiledSelectorList(text, [new CompiledSelector(text, raw, CLASS_INFO)], text);
  }
  let name: string;
  if (raw.charCodeAt(end) === 0x5c) {
    // A colon can be part of an escaped class name. Let CSS Syntax decide where the name ends.
    const tokenizer = new CSSTokenizer(raw);
    if (!tokenizer.startsIdent(0)) return undefined;
    name = tokenizer.consumeName();
    end = tokenizer.pos;
    if (end === raw.length) return new LazyCompiledSelectorList(text, [new CompiledSelector(text, name, CLASS_INFO)]);
  } else {
    if (end === 0 || (end === 1 && raw.charCodeAt(0) === 0x2d)) return undefined;
    name = raw.slice(0, end);
  }
  if (raw.charCodeAt(end) !== 0x3a) return undefined;
  const pseudo = raw.slice(end + 1);
  const id = pseudoClassId(pseudo);
  if (id === P_UNKNOWN) return undefined;
  const volatile = !STABLE_PREDICATES.has(id);
  const match = compileClassPredicate(pseudo, volatile, batch);
  if (match === null) return undefined;
  const info = volatile ? CLASS_PSEUDO_VOLATILE_INFO : CLASS_INFO;
  return new LazyCompiledSelectorList(text, [new CompiledSelector(text, name, info, match)]);
}

const MAX_COMPILED_CACHE = 8192;
/** Max selector prelude length eligible for `compiledListCache` (bounds per-entry memory). */
const MAX_CACHED_SELECTOR_LEN = 96;
/** Compiled selector lists (no @namespace, no :nth-* memos) cached by prelude text. */
const compiledListCache = new Map<string, CompiledSelectorList | null>();

/** Drop cached compiled selector lists (called when pseudo-class predicates are installed/replaced). */
export function clearCompiledSelectorListCache(): void {
  compiledListCache.clear();
}

function cacheCompiledList(text: string, value: CompiledSelectorList | null): void {
  if (value !== null) {
    const selectors = value.selectors;
    if (selectors.length > 4) return;
    for (let i = 0; i < selectors.length; i++) if (selectors[i][$nthMemos] !== null) return;
  }
  if (compiledListCache.size >= MAX_COMPILED_CACHE) {
    // Evict oldest quarter to avoid thrashing on large (~4-5k rule) stylesheets.
    let drop = MAX_COMPILED_CACHE >>> 2;
    for (const k of compiledListCache.keys()) {
      compiledListCache.delete(k);
      if (--drop === 0) break;
    }
  }
  compiledListCache.set(text, value);
}

/**
 * Parse and compile a selector list (e.g. a style rule's prelude). Returns null when the list is
 * invalid (https://drafts.csswg.org/css-syntax-3/#style-rules — the whole rule is dropped).
 */
export function compileSelectorList(text: string, options?: CompileOptions): CompiledSelectorList | null {
  const cacheable =
    text.length <= MAX_CACHED_SELECTOR_LEN &&
    options?.namespaces === undefined &&
    options?.defaultNamespace === undefined;
  if (cacheable) {
    const cached = compiledListCache.get(text);
    if (cached !== undefined) return cached;
  }
  const fast = options?.defaultNamespace === undefined ? compileFastClassSelector(text, options?.batch) : undefined;
  const list = fast ?? SelectorParser.withList(text, compileParsedList, options);
  if (cacheable) cacheCompiledList(text, list);
  return list;
}

function compileParsedList(
  ast: SelectorList | null,
  text: string,
  options?: CompileOptions,
): CompiledSelectorList | null {
  if (ast === null) return null;
  const selectors: CompiledSelector[] = new Array(ast.items.length);
  for (let i = 0; i < ast.items.length; i++) {
    // One CompileInfo per complex so `volatile` is per selector.
    const info = new CompileInfo(options?.batch);
    if (options?.namespaces !== undefined) {
      const ns = options.namespaces;
      info.resolve = (prefix) => (ns.has(prefix) ? ns.get(prefix)! : undefined);
    }
    if (options !== undefined && "defaultNamespace" in options) info.defaultNs = options.defaultNamespace;
    const cx = compileComplex(ast.items[i], info);
    if (info.error !== "") return null;
    selectors[i] = new CompiledSelector(ast.items[i].text, cx, info);
  }
  return new LazyCompiledSelectorList(text, selectors);
}

/**
 * `@supports selector(<complex-selector>)` / `CSS.supports("selector(...)")`
 * (https://drafts.csswg.org/css-conditional-4/#support-definition-ext): the selector parses
 * and compiles without relying on forgiving parsing (no :is()/:where() item was dropped).
 */
export function isSupportedSelector(text: string): boolean {
  return SelectorParser.withList(text, isSupportedList);
}

function isSupportedList(ast: SelectorList | null): boolean {
  if (ast === null) return false;
  for (let i = 0; i < ast.items.length; i++) {
    const info = new CompileInfo();
    compileComplex(ast.items[i], info);
    if (info.error !== "" || info.forgivingDropped) return false;
  }
  return true;
}

/** CSSOM serialization of a selector list, or null if it is invalid. */
export function serializeSelector(text: string, namespaces?: NamespaceContext): string | null {
  return SelectorParser.withList(text, serializeParsedList, namespaces);
}

function serializeParsedList(ast: SelectorList | null, _text: string, namespaces?: NamespaceContext): string | null {
  if (ast === null) return null;
  return namespaces === undefined
    ? serializeSelectorList(ast)
    : withNamespaceContext(namespaces, () => serializeSelectorList(ast));
}

export interface MatchOptions {
  /** :scope element (default: none, so :scope matches nothing... per css, :scope = :root in style rules). */
  scope?: NodeImpl | null;
  /** When matching rules from a shadow tree's style sheets: that tree's host (enables :host, :host(), :host-context()). */
  shadowHost?: NodeImpl | null;
}

/** Strip leading colons: "::before" / ":before" / "before" → "before". */
function normalizePseudo(p: string): string {
  let i = 0;
  while (i < p.length && p.charCodeAt(i) === 0x3a) i++;
  return i === 0 ? p : p.slice(i);
}

/**
 * Whether `sel` matches `el` (or, with `pseudoElement`, that pseudo-element of `el`).
 * A selector with a pseudo-element only matches when the same pseudo-element is requested.
 */
export function matchesSelector(
  sel: CompiledSelector,
  el: NodeImpl,
  pseudoElement?: string | null,
  options?: MatchOptions,
): boolean {
  const want =
    pseudoElement === undefined || pseudoElement === null || pseudoElement === "" ? "" : normalizePseudo(pseudoElement);
  if (sel.pseudoElement !== want) return false;
  if (sel[$cx] === null) {
    // A class selector cannot match a featureless shadow host.
    return options?.shadowHost !== el && matchesClass(el, sel.key) && (sel.keyedFn === null || sel.keyedFn(el));
  }
  const prevScope = setScope(options?.scope ?? null);
  const prevHost = options?.shadowHost !== undefined ? setHostContext(options.shadowHost) : null;
  try {
    // The host itself is featureless for its shadow tree's rules.
    if (options?.shadowHost !== undefined && options.shadowHost === el) return matchFeaturelessHost(sel[$cx], el);
    return matchComplex(sel[$cx], el);
  } finally {
    setScope(prevScope);
    if (options?.shadowHost !== undefined) setHostContext(prevHost);
    if (sel[$nthMemos] !== null) resetMemos(sel[$nthMemos]);
  }
}

/**
 * `matchesSelector` for the cascade's hot loop: `pseudoElement` already normalized ("" for the
 * element itself), no :scope element and no shadow host. Selectors that need no per-call setup
 * (`direct`) run their matcher without the save/restore and try/finally.
 */
export function matchesSelectorDirect(sel: CompiledSelector, el: NodeImpl, pseudoElement: string): boolean {
  if (sel.pseudoElement !== pseudoElement) return false;
  if (sel.direct && sel[$cx] !== null) return matchComplex(sel[$cx], el);
  return matchesSelector(sel, el, pseudoElement);
}

/** Highest specificity among the selectors of `list` that match `el` (-1 when none match). */
export function matchingSpecificity(
  list: CompiledSelectorList,
  el: NodeImpl,
  pseudoElement?: string | null,
  options?: MatchOptions,
): number {
  let best = -1;
  const s = list.selectors;
  for (let i = 0; i < s.length; i++) {
    if (s[i].specificity > best && matchesSelector(s[i], el, pseudoElement, options)) best = s[i].specificity;
  }
  return best;
}
