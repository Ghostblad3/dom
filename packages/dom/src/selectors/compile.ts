// Selector compiler + matcher over NodeImpl.
//
// https://drafts.csswg.org/selectors-4/#match-a-selector-against-an-element
// https://drafts.csswg.org/selectors-4/#specificity-rules
//
// The parser's AST is lowered in two steps:
// 1. `Test` records (one class for every kind of simple selector), grouped per compound, with
//    each complex selector's compounds stored RIGHT-TO-LEFT. These drive analysis: fast-path
//    shapes, rule-bucketing keys, :nth-* memos.
// 2. A closure tree built from them on first use (`complexFn`): one specialized closure per
//    simple selector, fused per compound, chained through combinators. Matching starts at the
//    subject (rightmost compound) and walks parents/siblings only when it matched, which
//    rejects most elements after one or two field compares.
//
// Measured against a `switch` interpreter over the same Test arrays (1000-element form, Node
// 26): closures matched 1.1-4x faster (e.g. `input` 1.8 vs 8.1 µs, `.row.r3 > input[type=text]`
// 11 vs 21 µs per 1000 elements) and compiled ~2x faster.

import {
  DOCUMENT_NODE,
  ELEMENT_NODE,
  F_HTML,
  F_SHADOW_ROOT,
  F_STYLE_DIRTY,
  HTML_NS,
  TEXT_NODE,
  CDATA_SECTION_NODE,
} from "../nodes/constants.ts";
import type { NodeImpl } from "../nodes/NodeImpl.ts";
import type { Document } from "../nodes/Document.ts";
import { nextElementSibling, nextInTree, previousElementSibling, shadowRootImpl } from "../nodes/traverse.ts";
import { attr, classTokens, asciiLowercase, prefixFlag, syncStyleAttribute } from "../nodes/attributes.ts";
import { hasAsciiWhitespace, isAsciiWhitespace } from "../ascii.ts";
import { tagId } from "../nodes/tags.ts";
import {
  type Complex,
  type Compound,
  type Simple,
  type SelectorList,
  S_TYPE,
  S_UNIVERSAL,
  S_ID,
  S_CLASS,
  S_ATTR,
  S_PSEUDO_CLASS,
  S_PSEUDO_ELEMENT,
  NS_UNSPECIFIED,
  NS_ANY,
  NS_NONE,
  NS_PREFIX,
  OP_EXISTS,
  OP_EQUALS,
  OP_INCLUDES,
  OP_DASH,
  OP_PREFIX,
  OP_SUFFIX,
  OP_SUBSTRING,
  CASE_INSENSITIVE,
  CASE_SENSITIVE,
  C_NONE,
  C_DESCENDANT,
  C_CHILD,
  C_NEXT_SIBLING,
  C_SUBSEQUENT_SIBLING,
  P_IS,
  P_WHERE,
  P_NOT,
  P_HAS,
  P_NTH_CHILD,
  P_NTH_LAST_CHILD,
  P_NTH_OF_TYPE,
  P_NTH_LAST_OF_TYPE,
  P_HOST_FN,
  P_HOST_CONTEXT,
  P_LANG,
  P_DIR,
  P_STATE,
  P_FIRST_CHILD,
  P_LAST_CHILD,
  P_ONLY_CHILD,
  P_FIRST_OF_TYPE,
  P_LAST_OF_TYPE,
  P_ONLY_OF_TYPE,
  P_EMPTY,
  P_ROOT,
  P_SCOPE,
  P_HOST,
  P_CURRENT,
  P_LINK,
  P_ANY_LINK,
  P_VISITED,
  P_DISABLED,
  P_ENABLED,
  P_REQUIRED,
  P_OPTIONAL,
  P_READ_ONLY,
  P_READ_WRITE,
  P_DEFAULT,
  P_OPEN,
  P_HEADING,
} from "./parser.ts";
import {
  predicates,
  sameType,
  type Predicate,
  matchesLang,
  directionality,
  customState,
  parentOrHost,
  shadowHost,
} from "./state.ts";
import { $mode, $version } from "../keys.ts";
import { classHash, idHash, tagHash } from "./filter.ts";

// --- test opcodes ------------------------------------------------------------------------

const O_NEVER = 0;
const O_UNIVERSAL_NS = 1;
const O_TYPE = 2;
const O_ID = 3;
const O_CLASS = 4;
const O_ATTR = 5;
const O_PREDICATE = 6;
const O_IS = 7;
const O_NOT = 8;
const O_HAS = 9;
const O_NTH_CHILD = 10;
const O_NTH_LAST_CHILD = 11;
const O_NTH_OF_TYPE = 12;
const O_NTH_LAST_OF_TYPE = 13;
const O_EMPTY = 14;
const O_ROOT = 15;
const O_SCOPE = 16;
const O_LANG = 17;
const O_DIR = 18;
const O_STATE = 19;
const O_HOST = 20;
const O_HOST_FN = 21;
const O_HOST_CONTEXT = 22;
const O_HEADING = 23;

/** Attribute value case handling. */
const VC_SENSITIVE = 0;
const VC_INSENSITIVE = 1;
/** Insensitive iff the element is an HTML element in an HTML document. */
const VC_HTML = 2;

/**
 * Attributes whose values match ASCII case-insensitively on HTML elements in HTML documents.
 * https://html.spec.whatwg.org/#case-sensitivity-of-selectors
 */
// oxfmt-ignore
const HTML_CASE_INSENSITIVE_ATTRS = new Set([
  "accept", "accept-charset", "align", "alink", "axis", "bgcolor", "charset", "checked", "clear",
  "codetype", "color", "compact", "declare", "defer", "dir", "direction", "disabled", "enctype",
  "face", "frame", "hreflang", "http-equiv", "lang", "language", "link", "media", "method",
  "multiple", "nohref", "noresize", "noshade", "nowrap", "readonly", "rel", "rev", "rules",
  "scope", "scrolling", "selected", "shape", "target", "text", "type", "valign", "valuetype",
  "vlink",
]);

/** Predicate-based pseudo-classes whose result depends only on attributes/tree (Document._version). */
export const STABLE_PREDICATES = new Set([
  P_FIRST_CHILD,
  P_LAST_CHILD,
  P_ONLY_CHILD,
  P_FIRST_OF_TYPE,
  P_LAST_OF_TYPE,
  P_ONLY_OF_TYPE,
  P_LINK,
  P_ANY_LINK,
  P_VISITED,
  P_DISABLED,
  P_ENABLED,
  P_REQUIRED,
  P_OPTIONAL,
  P_READ_ONLY,
  P_READ_WRITE,
  P_DEFAULT,
  P_OPEN,
]);

/** Only :nth-* and equivalent selectors need per-query sibling positions. */
export class NthMemo {
  /** The An+B coefficients belong to this selector, even when its memo is cleared. */
  readonly a: number;
  readonly b: number;
  el: NodeImpl | null = null;
  index = 0;
  version = -1;
  parent: NodeImpl | null = null;
  /** Total for :nth-last-child, or the remaining sibling-walk budget for :nth-*-of-type. */
  count = 0;
  countVersion = -1;
  /** Only the current parent's index, cleared after the query even when it returns early. */
  typeIndices: Map<NodeImpl, number> | null = null;

  constructor(a: number, b: number) {
    this.a = a;
    this.b = b;
  }
}

/** One compiled simple selector. Every field is initialized so all tests share one shape. */
export class Test {
  declare op: number;
  /** Exact name (type/attribute local name, id, class). */
  declare name: string;
  /** ASCII-lowercased type, attribute or id. */
  declare lower: string;
  /** For type tests: true when the namespace must equal `ns`. For attribute tests: true when any namespace is allowed. */
  declare nsCheck: boolean;
  declare ns: string | null;
  /** Attribute matcher (OP_*). */
  declare attrOp: number;
  declare value: string;
  declare valueLower: string;
  declare valueCase: number;
  /** Tag id, class hash or direction, according to the opcode. */
  declare code: number;
  declare list: CList | null;
  declare fn: Predicate | null;
  declare args: string[];
  // Single-slot index memo for :nth-* (valid within one top-level query; see resetMemos).
  declare nth: NthMemo | null;
  /** Depends on state outside Document._version (a non-STABLE predicate, :dir(), :state()): evaluations are logged (StateDeps). */
  declare volatileTest: boolean;

  constructor(op: number) {
    this.op = op;
    this.name = "";
    this.lower = "";
    this.nsCheck = false;
    this.ns = null;
    this.attrOp = OP_EXISTS;
    this.value = "";
    this.valueLower = "";
    this.valueCase = VC_SENSITIVE;
    this.code = 0;
    this.list = null;
    this.fn = null;
    this.args = EMPTY_ARGS;
    this.nth = null;
    this.volatileTest = false;
  }
}

const EMPTY_ARGS: string[] = [];

/** A compiled complex (or relative) selector. Compounds are stored right-to-left. */
export class CComplex {
  /** comps[0] is the subject (rightmost) compound. */
  declare comps: Test[][];
  /** combs[k] joins comps[k] (right) and comps[k + 1] (left). */
  declare combs: number[];
  declare last: number;
  /** For relative selectors (:has): the relation of the leftmost compound to the anchor. */
  declare leading: number;
  /** Search domain for :has candidates (H_*). */
  declare hasDomain: number;
  /** Pseudo-element name of the subject ("" for none), e.g. "before". */
  declare pseudoElement: string;
  /** Packed specificity (see packSpecificity). */
  declare specificity: number;
  /** Matcher closure (built on first call). */
  declare fn: Matcher | null;

  constructor(count: number) {
    this.comps = new Array(count);
    this.combs = count === 1 ? [] : new Array(count - 1);
    this.last = count - 1;
    this.leading = C_NONE;
    this.hasDomain = 0;
    this.pseudoElement = "";
    this.specificity = 0;
    this.fn = null;
  }
}

export class CList {
  declare items: CComplex[];
  /** Matches if any item matches (built on first call). */
  declare fn: Matcher | null;
  constructor(count: number) {
    this.items = new Array(count);
    this.fn = null;
  }
}

export type Matcher = (el: NodeImpl) => boolean;

/** Reuse immutable tests only while compiling a batch of style rules. */
export interface SelectorBatch {
  classTests: Test[];
  predicateTests: Map<Predicate, Test>;
}

/** Results of a compilation besides the program itself. */
export class CompileInfo {
  /** Every selector uses only element types, universal selectors and tree combinators. */
  treeOnly = true;
  /** Contains state pseudo-classes whose value is not covered by Document._version. */
  declare volatile: boolean;
  /** Contains :scope. */
  declare usesScope: boolean;
  /** Sibling positions to reset after each top-level query. */
  declare nthMemos: NthMemo[] | null;
  declare batch: SelectorBatch | undefined;
  /** Namespace resolution: prefix → URI (undefined = undeclared). */
  resolve: ((prefix: string) => string | null | undefined) | null;
  /** Default namespace (undefined = none declared: type selectors match any namespace). */
  declare defaultNs: string | null | undefined;
  /** First compile error ("" when none). */
  declare error: string;
  /**
   * A forgiving list (:is/:where) dropped an item: the selector only parses because of
   * forgiving parsing, so `@supports selector()` reports it unsupported
   * (https://drafts.csswg.org/css-conditional-4/#support-definition-ext).
   */
  declare forgivingDropped: boolean;

  constructor(batch?: SelectorBatch) {
    this.batch = batch;
    this.volatile = false;
    this.usesScope = false;
    this.nthMemos = null;
    this.resolve = null;
    this.defaultNs = undefined;
    this.error = "";
    this.forgivingDropped = false;
  }
}

// --- :has() search domains ---------------------------------------------------------------
const H_DESCENDANTS = 1;
const H_CHILDREN = 2;
const H_NEXT_SIBLING = 3;
const H_SIBLINGS = 4;
const H_SIBLINGS_AND_DESCENDANTS = 5;

// --- specificity -------------------------------------------------------------------------

export function unpackSpecificity(s: number): [number, number, number] {
  return [Math.floor(s / 1048576), Math.floor(s / 1024) % 1024, s % 1024];
}

function listSpecificity(list: SelectorList | null): number {
  if (list === null) return 0;
  let max = 0;
  for (let i = 0; i < list.items.length; i++) {
    if (list.items[i].invalid) continue;
    const s = complexSpecificity(list.items[i]);
    if (s > max) max = s;
  }
  return max;
}

/** https://drafts.csswg.org/selectors-4/#specificity-rules */
export function complexSpecificity(cx: Complex): number {
  let total = 0;
  for (let i = 0; i < cx.compounds.length; i++) total += compoundSpecificity(cx.compounds[i]);
  return total;
}

const A1 = 1048576;
const B1 = 1024;

function compoundSpecificity(c: Compound): number {
  let s = 0;
  for (let i = 0; i < c.simples.length; i++) {
    const simple = c.simples[i];
    switch (simple.kind) {
      case S_ID:
        s += A1;
        break;
      case S_CLASS:
      case S_ATTR:
        s += B1;
        break;
      case S_TYPE:
        s += 1;
        break;
      case S_UNIVERSAL:
        break;
      case S_PSEUDO_ELEMENT:
        s += 1 + listSpecificity(simple.list);
        break;
      case S_PSEUDO_CLASS:
        switch (simple.pseudo) {
          case P_WHERE:
            break;
          case P_IS:
          case P_NOT:
          case P_HAS:
            s += listSpecificity(simple.list);
            break;
          case P_CURRENT:
            s += simple.list === null ? B1 : listSpecificity(simple.list);
            break;
          case P_NTH_CHILD:
          case P_NTH_LAST_CHILD:
          case P_HOST_FN:
          case P_HOST_CONTEXT:
            s += B1 + listSpecificity(simple.list);
            break;
          default:
            s += B1;
        }
        break;
    }
  }
  return s;
}

// --- compilation -------------------------------------------------------------------------

function fail(info: CompileInfo, msg: string): void {
  if (info.error === "") info.error = msg;
}

function resolvePrefix(info: CompileInfo, prefix: string): string | null | undefined {
  return info.resolve === null ? undefined : info.resolve(prefix);
}

// The parser already knows list lengths. Allocate the retained arrays up front and
// trim the ones that dropped invalid items or omitted tests during compilation.
export function compileList(list: SelectorList, info: CompileInfo, forgiving = false): CList {
  const out = new CList(list.items.length);
  let count = 0;
  for (let i = 0; i < list.items.length; i++) {
    const cx = list.items[i];
    if (cx.invalid) {
      if (forgiving) info.forgivingDropped = true;
      continue;
    }
    const saved = info.error;
    const compiled = compileComplex(cx, info);
    // Forgiving lists also drop items that fail to compile (e.g. an undeclared namespace prefix).
    if (forgiving && info.error !== saved) {
      info.error = saved;
      info.forgivingDropped = true;
    } else out.items[count++] = compiled;
  }
  if (count !== out.items.length) out.items.length = count;
  return out;
}

export function compileComplex(cx: Complex, info: CompileInfo): CComplex {
  const n = cx.compounds.length;
  const out = new CComplex(n);
  for (let i = 0; i < n; i++) {
    const j = n - 1 - i;
    out.comps[i] = compileCompound(cx.compounds[j], info, out, i === 0);
    if (j > 0) out.combs[i] = cx.combinators[j - 1];
  }
  out.leading = cx.leading;
  out.specificity = complexSpecificity(cx);
  if (cx.leading !== C_NONE) out.hasDomain = hasDomain(cx);
  return out;
}

function hasDomain(cx: Complex): number {
  let deep = false; // any child/descendant combinator after the leading one
  for (let i = 0; i < cx.combinators.length; i++) {
    const c = cx.combinators[i];
    if (c === C_CHILD || c === C_DESCENDANT) deep = true;
  }
  switch (cx.leading) {
    case C_CHILD:
      return deep ? H_DESCENDANTS : H_CHILDREN;
    case C_DESCENDANT:
      return H_DESCENDANTS;
    case C_NEXT_SIBLING:
      if (deep) return H_SIBLINGS_AND_DESCENDANTS;
      return cx.combinators.length === 0 ? H_NEXT_SIBLING : H_SIBLINGS;
    default:
      return deep ? H_SIBLINGS_AND_DESCENDANTS : H_SIBLINGS;
  }
}

function compileCompound(c: Compound, info: CompileInfo, owner: CComplex, isSubject: boolean): Test[] {
  const end = c.pseudoElementIndex === -1 ? c.simples.length : c.pseudoElementIndex;
  const defaultNs = info.defaultNs;
  const impliedNamespace = defaultNs !== undefined && needsImpliedNamespace(c, end);
  const tests: Test[] = new Array(c.simples.length + (impliedNamespace ? 1 : 0));
  let count = 0;
  for (let i = 0; i < c.simples.length; i++) {
    const s = c.simples[i];
    if (i >= end) {
      if (s.kind === S_PSEUDO_ELEMENT) {
        if (isSubject) owner.pseudoElement = owner.pseudoElement === "" ? s.name : owner.pseudoElement + "::" + s.name;
        continue;
      }
      // User-action pseudo-classes after a pseudo-element apply to the originating element here.
    }
    const t = compileSimple(s, info);
    if (t !== null) tests[count++] = t;
  }
  // https://drafts.csswg.org/css-namespaces-3/#css-qnames: with a default namespace, a compound
  // without a type selector has an implied `*` in that namespace — except a compound of only
  // :host-family pseudo-classes, which targets the featureless host
  // (https://drafts.csswg.org/selectors-4/#featureless).
  if (impliedNamespace) {
    const t = new Test(O_UNIVERSAL_NS);
    t.nsCheck = true;
    t.ns = defaultNs;
    tests[count++] = t;
  }
  if (count !== tests.length) tests.length = count;
  return tests;
}

function needsImpliedNamespace(c: Compound, end: number): boolean {
  let onlyHost = end > 0;
  for (let i = 0; i < end; i++) {
    const s = c.simples[i];
    if (s.kind === S_TYPE || s.kind === S_UNIVERSAL) return false;
    if (!(s.kind === S_PSEUDO_CLASS && (s.pseudo === P_HOST || s.pseudo === P_HOST_FN || s.pseudo === P_HOST_CONTEXT)))
      onlyHost = false;
  }
  return !onlyHost;
}

function compileSimple(s: Simple, info: CompileInfo): Test | null {
  if (s.kind !== S_TYPE && s.kind !== S_UNIVERSAL) info.treeOnly = false;
  switch (s.kind) {
    case S_UNIVERSAL:
    case S_TYPE: {
      let nsCheck = false;
      let ns: string | null = null;
      switch (s.nsKind) {
        case NS_UNSPECIFIED:
          if (info.defaultNs !== undefined) {
            nsCheck = true;
            ns = info.defaultNs;
          }
          break;
        case NS_ANY:
          break;
        case NS_NONE:
          nsCheck = true;
          ns = null;
          break;
        case NS_PREFIX: {
          const uri = resolvePrefix(info, s.nsPrefix);
          if (uri === undefined) {
            fail(info, "undeclared namespace prefix " + s.nsPrefix);
            return new Test(O_NEVER);
          }
          nsCheck = true;
          ns = uri;
          break;
        }
      }
      if (s.kind === S_UNIVERSAL) {
        if (!nsCheck) return null; // `*` alone matches every element
        const t = new Test(O_UNIVERSAL_NS);
        t.nsCheck = true;
        t.ns = ns;
        return t;
      }
      const t = new Test(O_TYPE);
      t.name = s.name;
      t.lower = asciiLowercase(s.name);
      t.code = tagId(t.lower);
      t.nsCheck = nsCheck;
      t.ns = ns;
      return t;
    }
    case S_ID: {
      const t = new Test(O_ID);
      t.name = s.name;
      t.lower = asciiLowercase(s.name);
      return t;
    }
    case S_CLASS: {
      // Share immutable class tests across rules. A collision replaces only the
      // lookup slot. Earlier rules still hold the original test and spelling.
      const slots = info.batch?.classTests;
      const hash = classHash(s.name);
      const slot = slots === undefined ? 0 : hash & (slots.length - 1);
      const existing = slots?.[slot];
      if (existing?.name === s.name) return existing;
      const t = new Test(O_CLASS);
      t.name = s.name;
      t.code = hash;
      if (slots !== undefined) slots[slot] = t;
      return t;
    }
    case S_ATTR:
      return compileAttribute(s, info);
    case S_PSEUDO_CLASS:
      return compilePseudoClass(s, info);
    case S_PSEUDO_ELEMENT:
      return null;
  }
  return null;
}

function compileAttribute(s: Simple, info: CompileInfo): Test {
  const t = new Test(O_ATTR);
  t.name = s.name;
  t.lower = asciiLowercase(s.name);
  // nsCheck=false: no-namespace attributes only; nsCheck=true with ns: that namespace; any: ns="*".
  switch (s.nsKind) {
    case NS_UNSPECIFIED:
    case NS_NONE:
      t.nsCheck = false;
      break;
    case NS_ANY:
      t.nsCheck = true;
      t.ns = "*";
      break;
    case NS_PREFIX: {
      const uri = resolvePrefix(info, s.nsPrefix);
      if (uri === undefined) {
        fail(info, "undeclared namespace prefix " + s.nsPrefix);
        return new Test(O_NEVER);
      }
      if (uri === null) t.nsCheck = false;
      else {
        t.nsCheck = true;
        t.ns = uri;
      }
      break;
    }
  }
  t.attrOp = s.op;
  t.value = s.value;
  t.valueLower = asciiLowercase(s.value);
  if (s.caseFlag === CASE_INSENSITIVE) t.valueCase = VC_INSENSITIVE;
  else if (s.caseFlag === CASE_SENSITIVE) t.valueCase = VC_SENSITIVE;
  else t.valueCase = HTML_CASE_INSENSITIVE_ATTRS.has(t.lower) ? VC_HTML : VC_SENSITIVE;
  // Matchers that can never match (https://drafts.csswg.org/selectors-4/#attribute-substrings).
  if ((s.op === OP_PREFIX || s.op === OP_SUFFIX || s.op === OP_SUBSTRING) && s.value === "") return new Test(O_NEVER);
  if (s.op === OP_INCLUDES && (s.value === "" || hasAsciiWhitespace(s.value))) return new Test(O_NEVER);
  return t;
}

function compilePseudoClass(s: Simple, info: CompileInfo): Test | null {
  switch (s.pseudo) {
    case P_IS:
    case P_WHERE:
    case P_CURRENT: {
      // Bare :current uses its predicate, only :current(...) has a list.
      if (s.list === null) break;
      const t = new Test(O_IS);
      t.list = compileList(s.list, info, true);
      return t;
    }
    case P_NOT: {
      const t = new Test(O_NOT);
      t.list = compileList(s.list!, info);
      return t;
    }
    case P_HAS: {
      const t = new Test(O_HAS);
      t.list = compileList(s.list!, info);
      return t;
    }
    case P_NTH_CHILD:
    case P_NTH_LAST_CHILD:
    case P_NTH_OF_TYPE:
    case P_NTH_LAST_OF_TYPE: {
      // O_NTH_CHILD..O_NTH_LAST_OF_TYPE follow the order of P_NTH_CHILD..P_NTH_LAST_OF_TYPE.
      const t = new Test(O_NTH_CHILD + (s.pseudo - P_NTH_CHILD));
      if (s.list !== null) t.list = compileList(s.list, info);
      t.nth = new NthMemo(s.a, s.b);
      (info.nthMemos ??= []).push(t.nth);
      return t;
    }
    case P_EMPTY:
      return new Test(O_EMPTY);
    case P_ROOT:
      return new Test(O_ROOT);
    case P_SCOPE:
      info.usesScope = true;
      return new Test(O_SCOPE);
    case P_HOST:
      return new Test(O_HOST);
    case P_HOST_FN:
    case P_HOST_CONTEXT: {
      const t = new Test(s.pseudo === P_HOST_FN ? O_HOST_FN : O_HOST_CONTEXT);
      t.list = compileList(s.list!, info);
      return t;
    }
    case P_LANG: {
      const t = new Test(O_LANG);
      // The parser reuses argument arrays. Compiled selectors can outlive the parse.
      t.args = s.args.slice();
      return t;
    }
    case P_DIR: {
      info.volatile = true;
      const dir = s.args[0];
      if (dir !== "ltr" && dir !== "rtl") return new Test(O_NEVER);
      const t = new Test(O_DIR);
      t.volatileTest = true;
      t.code = dir === "rtl" ? 2 : 1;
      return t;
    }
    case P_HEADING: {
      // https://drafts.csswg.org/selectors-5/#headings — h1..h6 (heading level = digit).
      const t = new Test(O_HEADING);
      if (s.args.length !== 0) t.args = s.args.slice();
      return t;
    }
    case P_STATE: {
      info.volatile = true;
      const t = new Test(O_STATE);
      t.volatileTest = true;
      t.name = s.args[0];
      return t;
    }
  }
  const fn = predicates[s.name];
  if (fn === undefined) {
    fail(info, "unsupported pseudo-class :" + s.name);
    return new Test(O_NEVER);
  }
  const volatile = !STABLE_PREDICATES.has(s.pseudo);
  if (volatile) info.volatile = true;
  return predicateTest(fn, volatile, info.batch);
}

// Volatile state is logged per element in StateDeps, so even :hover can share
// its immutable test. A replaced predicate gets its own record.
function predicateTest(fn: Predicate, volatile: boolean, batch?: SelectorBatch): Test {
  const existing = batch?.predicateTests.get(fn);
  if (existing?.volatileTest === volatile) return existing;
  const t = new Test(O_PREDICATE);
  t.fn = fn;
  t.volatileTest = volatile;
  batch?.predicateTests.set(fn, t);
  return t;
}

/** Drop per-query memos (they hold node references). */
export function resetMemos(memos: NthMemo[]): void {
  for (let i = 0; i < memos.length; i++) {
    const memo = memos[i];
    memo.el = null;
    memo.parent = null;
    memo.version = -1;
    memo.countVersion = -1;
    memo.typeIndices = null;
  }
}

// --- volatile-state dependencies -------------------------------------------------------------
//
// A style rule with :hover, :focus, :checked, ... depends on state that Document._version does not
// cover. WebKit marks elements "affected by" such pseudo-classes during matching and invalidates
// them when that state changes (Style::Resolver / the childrenAffectedBy* flags,
// https://github.com/WebKit/WebKit/blob/main/Source/WebCore/style/StyleRelations.h). Without
// invalidation hooks into every piece of state, this records instead EVERY volatile test the
// matcher evaluated while matching one element's rules, with its element and result. Matching is
// deterministic given the DOM (stamped by Document._version) and those results, so while the
// version is unchanged and every logged test still returns the same result, the matched rules are
// the same: the cascade may reuse them (`stateDepsHold`).

/** Volatile tests evaluated while recording, with their elements and results. */
export class StateDeps {
  declare t0: Test;
  declare el0: NodeImpl;
  declare r0: boolean;
  declare tests: Test[] | null;
  declare els: NodeImpl[] | null;
  declare results: boolean[] | null;
  constructor(t: Test, el: NodeImpl, r: boolean) {
    this.t0 = t;
    this.el0 = el;
    this.r0 = r;
    this.tests = null;
    this.els = null;
    this.results = null;
  }
}

let depOn = false;
let depCur: StateDeps | null = null;

function sameDepTest(a: Test, b: Test): boolean {
  return a === b || (a.op === O_PREDICATE && b.op === O_PREDICATE && a.fn === b.fn);
}

function logDep(t: Test, el: NodeImpl, r: boolean): void {
  const d = depCur;
  if (d === null) {
    depCur = new StateDeps(t, el, r);
    return;
  }
  if (d.el0 === el && sameDepTest(t, d.t0)) return;
  let tests = d.tests;
  if (tests === null) {
    d.tests = [t];
    d.els = [el];
    d.results = [r];
    return;
  }
  const els = d.els!;
  for (let i = 0; i < tests.length; i++) {
    if (els[i] === el && sameDepTest(t, tests[i])) return;
  }
  tests.push(t);
  els.push(el);
  d.results!.push(r);
}

/** Start recording volatile tests; returns the enclosing recording to pass to `endStateDeps`. */
export function beginStateDeps(): StateDeps | boolean | null {
  const prev = depOn ? depCur : false;
  depOn = true;
  depCur = null;
  return prev;
}

/** Stop recording: the tests logged since `beginStateDeps` (null if none). Nested recordings also log into the enclosing one. */
export function endStateDeps(prev: StateDeps | boolean | null): StateDeps | null {
  const d = depCur;
  if (prev === false) {
    depOn = false;
    depCur = null;
  } else {
    depCur = prev as StateDeps | null;
    if (d !== null) {
      logDep(d.t0, d.el0, d.r0);
      if (d.tests !== null) {
        const tests = d.tests;
        const els = d.els!;
        const results = d.results!;
        for (let i = 0; i < tests.length; i++) logDep(tests[i], els[i], results[i]);
      }
    }
  }
  return d;
}

/** Whether every logged test still evaluates to its logged result. */
export function stateDepsHold(d: StateDeps): boolean {
  const savedOn = depOn;
  depOn = false;
  let ok = matchVolatile(d.t0, d.el0) === d.r0;
  if (ok && d.tests !== null) {
    const tests = d.tests;
    const els = d.els!;
    const results = d.results!;
    for (let i = 0; i < tests.length; i++) {
      if (matchVolatile(tests[i], els[i]) !== results[i]) {
        ok = false;
        break;
      }
    }
  }
  depOn = savedOn;
  return ok;
}

// --- matching context ----------------------------------------------------------------------

/** :scope element for the current top-level match (https://drafts.csswg.org/selectors-4/#scope-element). */
export let scopeEl: NodeImpl | null = null;
/** Anchor element of the :has() argument being evaluated. */
let hasAnchor: NodeImpl | null = null;
/** Shadow host matched as a featureless element (https://drafts.csswg.org/css-scoping-1/#featureless). */
let hostEl: NodeImpl | null = null;

export function setScope(el: NodeImpl | null): NodeImpl | null {
  const prev = scopeEl;
  scopeEl = el;
  return prev;
}

export function setHostContext(el: NodeImpl | null): NodeImpl | null {
  const prev = hostEl;
  hostEl = el;
  return prev;
}

// --- matching ------------------------------------------------------------------------------

export function matchList(list: CList, el: NodeImpl): boolean {
  return compiledList(list)(el);
}

export function matchComplex(cx: CComplex, el: NodeImpl): boolean {
  return compiledComplex(cx)(el);
}

// --- closure building ------------------------------------------------------------------------

const NEVER: Matcher = () => false;
const ALWAYS: Matcher = () => true;

// Many rules never reach the matcher. Allocate a closure only on first use.
export function compiledList(list: CList): Matcher {
  return (list.fn ??= listFn(list));
}

function compiledComplex(cx: CComplex): Matcher {
  return (cx.fn ??= complexFn(cx, 0));
}

function listFn(list: CList): Matcher {
  const items = list.items;
  const n = items.length;
  if (n === 0) return NEVER;
  if (n === 1) return compiledComplex(items[0]);
  const byTag = tagDispatch(items);
  if (byTag !== null) return byTag;
  if (n === 2) {
    const a = compiledComplex(items[0]);
    const b = compiledComplex(items[1]);
    return (el) => a(el) || b(el);
  }
  const fns = items.map(compiledComplex);
  return (el) => matchesAnyFn(fns, el);
}

function matchesAnyFn(fns: Matcher[], el: NodeImpl): boolean {
  for (let i = 0; i < fns.length; i++) if (fns[i](el)) return true;
  return false;
}

/** Type test of a subject compound usable for tag dispatch: no namespace constraint, a known HTML tag. */
function subjectTagTest(cx: CComplex): Test | null {
  if (cx.leading !== C_NONE) return null;
  const tests = cx.comps[0];
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i];
    if (t.op === O_TYPE) return !t.nsCheck && t.code !== 0 ? t : null;
  }
  return null;
}

/**
 * Selector lists dispatched on the element's tag id, after Blink's RuleSet buckets
 * (https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/core/css/rule_set.h,
 * "TagRules") and WebKit's SelectorQuery per-selector shortcuts
 * (https://github.com/WebKit/WebKit/blob/main/Source/WebCore/dom/SelectorQuery.cpp). Testing
 * Library's role queries are lists like `*[role~="heading"],h1,h2,h3,h4,h5,h6`: bare tag items
 * become one table lookup, and items whose subject has a type selector are only tried on
 * elements of that tag. For an HTML element in an HTML document (F_HTML), a type selector with a
 * known tag matches exactly when `el.tag` is that tag's id (Element.ts sets `tag = tagId(localName)`
 * for HTML-namespace elements); every other element falls back to trying each item.
 * https://drafts.csswg.org/selectors-4/#match-a-selector-against-an-element (a list matches if any item does).
 */
function tagDispatch(items: CComplex[]): Matcher | null {
  let maxTag = 0;
  let keyed = 0;
  let bareCount = 0;
  for (let i = 0; i < items.length; i++) {
    const t = subjectTagTest(items[i]);
    if (t !== null) {
      keyed++;
      if (items[i].last === 0 && items[i].comps[0].length === 1) bareCount++;
      if (t.code > maxTag) maxTag = t.code;
    }
  }
  if (keyed === 0) return null;
  const allFns = items.map(compiledComplex);
  /** 1 = an item that is just this tag (`h1`): the element matches. `bare[0]` stays 0 (unknown tag). */
  const bare = new Uint8Array(maxTag + 1);
  if (bareCount === items.length) {
    for (let i = 0; i < items.length; i++) bare[items[i].comps[0][0].code] = 1;
    return (el) => ((el.flags & F_HTML) !== 0 ? el.tag <= maxTag && bare[el.tag] === 1 : matchesAnyFn(allFns, el));
  }
  let hasBuckets = false;
  const buckets: (Matcher[] | undefined)[] = new Array(maxTag + 1).fill(undefined);
  const rest: Matcher[] = [];
  for (let i = 0; i < items.length; i++) {
    const cx = items[i];
    const t = subjectTagTest(cx);
    if (t === null) rest.push(allFns[i]);
    else if (cx.last === 0 && cx.comps[0].length === 1) bare[t.code] = 1;
    else {
      hasBuckets = true;
      (buckets[t.code] ??= []).push(allFns[i]);
    }
  }
  if (!hasBuckets && rest.length === 1) {
    const rest0 = rest[0];
    return (el) => {
      if ((el.flags & F_HTML) === 0) return matchesAnyFn(allFns, el);
      const tag = el.tag;
      return (tag <= maxTag && bare[tag] === 1) || rest0(el);
    };
  }
  if (!hasBuckets) {
    return (el) => {
      if ((el.flags & F_HTML) === 0) return matchesAnyFn(allFns, el);
      const tag = el.tag;
      if (tag <= maxTag && bare[tag] === 1) return true;
      for (let i = 0; i < rest.length; i++) if (rest[i](el)) return true;
      return false;
    };
  }
  if (rest.length === 1) {
    const rest0 = rest[0];
    return (el) => {
      if ((el.flags & F_HTML) === 0) return matchesAnyFn(allFns, el);
      const tag = el.tag;
      if (tag <= maxTag) {
        if (bare[tag] === 1) return true;
        const b = buckets[tag];
        if (b !== undefined) for (let i = 0; i < b.length; i++) if (b[i](el)) return true;
      }
      return rest0(el);
    };
  }
  return (el) => {
    if ((el.flags & F_HTML) === 0) return matchesAnyFn(allFns, el);
    const tag = el.tag;
    if (tag <= maxTag) {
      if (bare[tag] === 1) return true;
      const b = buckets[tag];
      if (b !== undefined) for (let i = 0; i < b.length; i++) if (b[i](el)) return true;
    }
    for (let i = 0; i < rest.length; i++) if (rest[i](el)) return true;
    return false;
  };
}

function testFn(t: Test): Matcher {
  if (t.volatileTest) return (el) => matchVolatile(t, el);
  switch (t.op) {
    case O_TYPE: {
      const lower = t.lower;
      const name = t.name;
      const tag = t.code;
      if (!t.nsCheck) {
        if (tag !== 0) return (el) => ((el.flags & F_HTML) !== 0 ? el.tag === tag : el.name === name);
        return (el) => ((el.flags & F_HTML) !== 0 ? el.name === lower : el.name === name);
      }
      const ns = t.ns;
      if (tag !== 0) return (el) => ((el.flags & F_HTML) !== 0 ? el.tag === tag : el.name === name) && el.ns === ns;
      return (el) => ((el.flags & F_HTML) !== 0 ? el.name === lower : el.name === name) && el.ns === ns;
    }
    case O_CLASS: {
      const name = t.name;
      const lower = asciiLowercase(name);
      return (el) => matchesClass(el, name, lower);
    }
    case O_ID: {
      const name = t.name;
      const lower = t.lower;
      return (el) => el.id === name || (el.id !== "" && isQuirks(el.doc) && asciiLowercase(el.id) === lower);
    }
    case O_ATTR:
      return attrTestFn(t);
    case O_UNIVERSAL_NS: {
      const ns = t.ns;
      return (el) => el.ns === ns;
    }
    case O_PREDICATE:
      return t.fn!;
    case O_IS:
      return compiledList(t.list!);
    case O_NOT: {
      const fn = compiledList(t.list!);
      return (el) => !fn(el);
    }
    case O_HAS: {
      const list = t.list!;
      return (el) => matchHas(list, el);
    }
    case O_NTH_CHILD:
    case O_NTH_LAST_CHILD:
    case O_NTH_OF_TYPE:
    case O_NTH_LAST_OF_TYPE:
      return (el) => matchNth(t, el);
    case O_EMPTY:
      return isEmpty;
    case O_ROOT:
      return (el) => el.parent?.type === DOCUMENT_NODE;
    case O_SCOPE:
      return (el) => el === scopeEl;
    case O_LANG:
      return (el) => matchesLang(el, t.args);
    case O_HOST:
    case O_HOST_FN:
    case O_HOST_CONTEXT:
      return (el) => matchHost(t, el);
    case O_HEADING:
      return (el) => matchHeading(el, t.args);
    default:
      return NEVER;
  }
}

function includesToken(v: string, want: string): boolean {
  const len = v.length;
  const wl = want.length;
  let i = 0;
  while (i < len) {
    while (i < len && isAsciiWhitespace(v.charCodeAt(i))) i++;
    const start = i;
    while (i < len && !isAsciiWhitespace(v.charCodeAt(i))) i++;
    if (i - start === wl && v.startsWith(want, start)) return true;
  }
  return false;
}

function attrTestFn(t: Test): Matcher {
  if (t.nsCheck) return (el) => matchAttribute(t, el);
  const lower = t.lower;
  const name = t.name;
  const flag = prefixFlag(lower);
  const sameName = lower === name;
  let fn: Matcher;
  if (t.attrOp === OP_EXISTS) {
    fn = sameName
      ? (el) => {
          const attrs = el.attrs;
          if (attrs === null) return false;
          for (let i = 0; i < attrs.length; i++) {
            const a = attrs[i];
            if (a.localName === lower && (a.rare === null || a.rare.ns === null)) return true;
          }
          return false;
        }
      : (el) => {
          const attrs = el.attrs;
          if (attrs === null) return false;
          const n = (el.flags & F_HTML) !== 0 ? lower : name;
          for (let i = 0; i < attrs.length; i++) {
            const a = attrs[i];
            if (a.localName === n && (a.rare === null || a.rare.ns === null)) return true;
          }
          return false;
        };
  } else if (t.attrOp === OP_EQUALS) {
    const value = t.value;
    const mayBeStyle = lower === "style" || name === "style";
    if (t.valueCase === VC_SENSITIVE) {
      fn = (el) => {
        const attrs = el.attrs;
        if (attrs === null) return false;
        const n = (el.flags & F_HTML) !== 0 ? lower : name;
        if (mayBeStyle && (el.flags & F_STYLE_DIRTY) !== 0 && n === "style") syncStyleAttribute(el);
        for (let i = 0; i < attrs.length; i++) {
          const a = attrs[i];
          if (a.localName === n && (a.rare === null || a.rare.ns === null)) return a.value === value;
        }
        return false;
      };
    } else if (t.valueCase === VC_HTML) {
      const valueLower = t.valueLower;
      const valueLen = valueLower.length;
      fn = (el) => {
        const attrs = el.attrs;
        if (attrs === null) return false;
        const html = (el.flags & F_HTML) !== 0;
        const n = html ? lower : name;
        for (let i = 0; i < attrs.length; i++) {
          const a = attrs[i];
          if (a.localName === n && (a.rare === null || a.rare.ns === null)) {
            const v = a.value;
            if (!html) return v === value;
            return v === valueLower || (v.length === valueLen && asciiLowercase(v) === valueLower);
          }
        }
        return false;
      };
    } else {
      const valueLower = t.valueLower;
      const valueLen = valueLower.length;
      fn = (el) => {
        const attrs = el.attrs;
        if (attrs === null) return false;
        const n = (el.flags & F_HTML) !== 0 ? lower : name;
        if (mayBeStyle && (el.flags & F_STYLE_DIRTY) !== 0 && n === "style") syncStyleAttribute(el);
        for (let i = 0; i < attrs.length; i++) {
          const a = attrs[i];
          if (a.localName === n && (a.rare === null || a.rare.ns === null)) {
            const v = a.value;
            return v === valueLower || (v.length === valueLen && asciiLowercase(v) === valueLower);
          }
        }
        return false;
      };
    }
  } else if (t.attrOp === OP_INCLUDES && t.valueCase === VC_SENSITIVE) {
    const value = t.value;
    const valueLen = value.length;
    const mayBeStyle = lower === "style" || name === "style";
    fn = (el) => {
      const attrs = el.attrs;
      if (attrs === null) return false;
      const n = (el.flags & F_HTML) !== 0 ? lower : name;
      if (mayBeStyle && (el.flags & F_STYLE_DIRTY) !== 0 && n === "style") syncStyleAttribute(el);
      for (let i = 0; i < attrs.length; i++) {
        const a = attrs[i];
        if (a.localName === n && (a.rare === null || a.rare.ns === null)) {
          const v = a.value;
          if (v === value) return true;
          return v.length > valueLen && includesToken(v, value);
        }
      }
      return false;
    };
  } else {
    fn = (el) => matchAttribute(t, el);
  }
  if (flag === 0) return fn;
  return sameName
    ? (el) => (el.flags & flag) !== 0 && fn(el)
    : (el) => (el.flags & (F_HTML | flag)) !== F_HTML && fn(el);
}

/** Evaluation priority within one compound: cheap O(1) field checks first, nested/volatile tests last. */
function testOrder(t: Test): number {
  if (t.volatileTest) return 5;
  switch (t.op) {
    case O_NEVER:
      return 0;
    case O_TYPE:
    case O_ID:
    case O_UNIVERSAL_NS:
    case O_ROOT:
    case O_SCOPE:
    case O_HOST:
      return 1;
    case O_CLASS:
      return 2;
    case O_ATTR:
      return !t.nsCheck && prefixFlag(t.lower) !== 0 ? 2 : 3;
    case O_PREDICATE:
    case O_EMPTY:
    case O_LANG:
    case O_HEADING:
      return 4;
    default:
      return 5;
  }
}

function compoundFn(tests: Test[]): Matcher {
  const len = tests.length;
  if (len === 0) return ALWAYS;
  if (len === 1) return testFn(tests[0]);
  const ordered = tests.slice().sort((a, b) => testOrder(a) - testOrder(b));
  if (len === 2) {
    const a = testFn(ordered[0]);
    const b = testFn(ordered[1]);
    return (el) => a(el) && b(el);
  }
  if (len === 3) {
    const a = testFn(ordered[0]);
    const b = testFn(ordered[1]);
    const c = testFn(ordered[2]);
    return (el) => a(el) && b(el) && c(el);
  }
  const fns = ordered.map(testFn);
  return (el) => {
    for (let i = 0; i < fns.length; i++) if (!fns[i](el)) return false;
    return true;
  };
}

/** Closure for compounds k..last of `cx` (right-to-left), matched at `el` = the element for compound k. */
function complexFn(cx: CComplex, k: number): Matcher {
  const comp = compoundFn(cx.comps[k]);
  if (k === cx.last) {
    if (cx.leading === C_NONE) return comp;
    const rel = cx.leading;
    return (el) => comp(el) && relatesToAnchor(rel, el);
  }
  const leftIdx = k + 1;
  const left = complexFn(cx, leftIdx);
  switch (cx.combs[k]) {
    case C_DESCENDANT:
      return (el) => {
        if (!comp(el)) return false;
        for (let p = el.parent; p !== null; p = p.parent) {
          if (p.type !== ELEMENT_NODE) return hostStep(cx, leftIdx, p);
          if (left(p)) return true;
        }
        return false;
      };
    case C_CHILD:
      return (el) => {
        if (!comp(el)) return false;
        const p = el.parent;
        if (p === null) return false;
        if (p.type !== ELEMENT_NODE) return hostStep(cx, leftIdx, p);
        return left(p);
      };
    case C_NEXT_SIBLING:
      return (el) => {
        if (!comp(el)) return false;
        const p = previousElementSibling(el);
        return p !== null && left(p);
      };
    case C_SUBSEQUENT_SIBLING:
      return (el) => {
        if (!comp(el)) return false;
        for (let p = el.prev; p !== null; p = p.prev) if (p.type === ELEMENT_NODE && left(p)) return true;
        return false;
      };
  }
  return NEVER;
}

/** Crossing from a shadow tree's top level to its featureless host (`:host > div`). */
function hostStep(cx: CComplex, left: number, p: NodeImpl): boolean {
  if ((p.flags & F_SHADOW_ROOT) === 0 || left !== cx.last) return false;
  const host = shadowHost(p);
  if (host === null) return false;
  const saved = hostEl;
  hostEl = host;
  const r =
    featurelessCompound(cx.comps[left], host) === 1 && (cx.leading === C_NONE || relatesToAnchor(cx.leading, host));
  hostEl = saved;
  return r;
}

function relatesToAnchor(rel: number, el: NodeImpl): boolean {
  const anchor = hasAnchor;
  if (anchor === null) return false;
  switch (rel) {
    case C_CHILD:
      return el.parent === anchor;
    case C_DESCENDANT:
      for (let p = el.parent; p !== null; p = p.parent) if (p === anchor) return true;
      return false;
    case C_NEXT_SIBLING:
      return previousElementSibling(el) === anchor;
    case C_SUBSEQUENT_SIBLING:
      for (let p = el.prev; p !== null; p = p.prev) if (p === anchor) return true;
      return false;
  }
  return false;
}

/**
 * Matches the shadow host itself against a selector from its shadow tree's style sheets
 * (https://drafts.csswg.org/selectors-4/#featureless, https://drafts.csswg.org/css-scoping-1/#host-selector):
 * only a lone compound can reach it, and only through :host / :host() / :host-context().
 */
export function matchFeaturelessHost(cx: CComplex, el: NodeImpl): boolean {
  const saved = hostEl;
  hostEl = el;
  const r = featurelessComplex(cx, el) === 1;
  hostEl = saved;
  return r;
}

const F_DISALLOWED = -1;

/** 1 = matches, 0 = does not match, F_DISALLOWED = the selector may not match a featureless element at all. */
function featurelessComplex(cx: CComplex, el: NodeImpl): number {
  if (cx.last !== 0 || cx.leading !== C_NONE) return F_DISALLOWED;
  return featurelessCompound(cx.comps[0], el);
}

/** :is()/:where() over a featureless element: disallowed items are skipped; all disallowed → disallowed. */
function featurelessList(list: CList, el: NodeImpl): number {
  let r = F_DISALLOWED;
  for (let i = 0; i < list.items.length; i++) {
    const v = featurelessComplex(list.items[i], el);
    if (v === 1) return 1;
    if (v === 0) r = 0;
  }
  return r;
}

/**
 * A compound matches a featureless element only when it is anchored by a :host-family
 * pseudo-class (directly or through a logical combination) and contains nothing else a
 * featureless element cannot match (type/class/id/attribute/structural selectors, the
 * default-namespace test); :has() may accompany the anchor. Negating a disallowed
 * argument stays disallowed (`:not(div)` does not match the host).
 */
function featurelessCompound(tests: Test[], el: NodeImpl): number {
  let anchored = false;
  let r = 1;
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i];
    switch (t.op) {
      case O_HOST:
      case O_HOST_FN:
      case O_HOST_CONTEXT:
        anchored = true;
        if (r === 1 && !matchHost(t, el)) r = 0;
        break;
      case O_HAS: {
        // :host:has(...) looks into the host's shadow tree (its descendants in that context).
        const sr = shadowRootImpl(el);
        if (r === 1 && !matchHas(t.list!, sr ?? el)) r = 0;
        break;
      }
      case O_IS: {
        const v = featurelessList(t.list!, el);
        if (v === F_DISALLOWED) return F_DISALLOWED;
        anchored = true;
        if (v === 0) r = 0;
        break;
      }
      case O_NOT: {
        const v = featurelessList(t.list!, el);
        if (v === F_DISALLOWED) return F_DISALLOWED;
        anchored = true;
        if (v === 1) r = 0;
        break;
      }
      default:
        return F_DISALLOWED;
    }
  }
  return anchored ? r : F_DISALLOWED;
}

export function isQuirks(doc: Document): boolean {
  return doc[$mode] === "quirks";
}

/** https://html.spec.whatwg.org/#case-sensitivity-of-selectors — class names in quirks mode match ASCII case-insensitively. */
function quirksClassMatch(tokens: readonly string[], lower: string): boolean {
  for (let i = 0; i < tokens.length; i++) if (asciiLowercase(tokens[i]) === lower) return true;
  return false;
}

/** Only these three kinds of tests are recorded and rechecked by StateDeps. */
function matchVolatile(t: Test, el: NodeImpl): boolean {
  let result: boolean;
  if (t.op === O_PREDICATE) result = t.fn!(el);
  else if (t.op === O_DIR) result = directionality(el) === t.code;
  else result = customState(el, t.name);
  if (depOn) logDep(t, el, result);
  return result;
}

function isEmpty(el: NodeImpl): boolean {
  for (let c = el.first; c !== null; c = c.next) {
    if (c.type === ELEMENT_NODE) return false;
    if ((c.type === TEXT_NODE || c.type === CDATA_SECTION_NODE) && c.data.length !== 0) return false;
  }
  return true;
}

function matchHost(t: Test, el: NodeImpl): boolean {
  if (el !== hostEl) return false;
  if (t.op === O_HOST) return true;
  // The argument matches the host as an ordinary element. :host-context also tries its ancestors.
  hostEl = null;
  let matches = matchList(t.list!, el);
  if (t.op === O_HOST_CONTEXT) {
    for (let n = parentOrHost(el); !matches && n !== null; n = parentOrHost(n)) {
      if (n.type === ELEMENT_NODE) matches = matchList(t.list!, n);
    }
  }
  hostEl = el;
  return matches;
}

function matchHeading(el: NodeImpl, args: string[]): boolean {
  const level = headingLevel(el);
  if (level === 0) return false;
  if (args.length === 0) return true;
  for (let i = 0; i < args.length; i++) if (Number(args[i]) === level) return true;
  return false;
}

/** https://html.spec.whatwg.org/#heading-levels-and-offsets — min(9, digit + heading offset). */
function headingLevel(el: NodeImpl): number {
  if (el.tag === 0 || el.name.length !== 2 || el.name.charCodeAt(0) !== 0x68) return 0;
  const d = el.name.charCodeAt(1) - 0x30;
  if (d < 1 || d > 6) return 0;
  const level = d + headingOffset(el);
  return level > 9 ? 9 : level;
}

/**
 * https://html.spec.whatwg.org/#heading-offset — sum of `headingoffset` (non-negative
 * integers) over flat-tree inclusive ancestors, stopping after one with `headingreset`.
 */
function headingOffset(el: NodeImpl): number {
  let offset = 0;
  for (let n: NodeImpl | null = el; n !== null; n = parentOrHost(n)) {
    if (n.type !== ELEMENT_NODE || n.ns !== HTML_NS || n.attrs === null) continue;
    const v = attr(n, "headingoffset");
    if (v !== null) {
      const parsed = parseNonNegativeInteger(v);
      if (parsed > 0) offset += parsed;
    }
    if (attr(n, "headingreset") !== null) break;
  }
  return offset;
}

/** https://html.spec.whatwg.org/#rules-for-parsing-non-negative-integers (-1 on error). */
function parseNonNegativeInteger(s: string): number {
  let i = 0;
  while (i < s.length && isAsciiWhitespace(s.charCodeAt(i))) i++;
  if (i < s.length && s.charCodeAt(i) === 0x2b) i++;
  let n = -1;
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i) - 0x30;
    if (c < 0 || c > 9) break;
    n = (n === -1 ? 0 : n * 10) + c;
  }
  return n;
}

function matchAttribute(t: Test, el: NodeImpl): boolean {
  const attrs = el.attrs;
  if (attrs === null) return false;
  const html = (el.flags & F_HTML) !== 0;
  const name = html ? t.lower : t.name;
  for (let i = 0; i < attrs.length; i++) {
    const a = attrs[i];
    if (a.localName !== name) continue;
    if (t.nsCheck) {
      if (t.ns !== "*" && a.ns !== t.ns) continue;
    } else if (a.ns !== null) continue;
    if (t.attrOp === OP_EXISTS) return true;
    if ((el.flags & F_STYLE_DIRTY) !== 0 && name === "style" && a.ns === null) syncStyleAttribute(el);
    // https://html.spec.whatwg.org/#case-sensitivity-of-selectors: the HTML list only covers
    // attributes in no namespace (`[*|lang=a]` against xml:lang stays case-sensitive).
    const ci = t.valueCase === VC_INSENSITIVE || (t.valueCase === VC_HTML && html && a.ns === null);
    if (attrValueMatches(t, ci ? asciiLowercase(a.value) : a.value, ci ? t.valueLower : t.value)) return true;
    if (!t.nsCheck) return false; // at most one no-namespace attribute with this name
  }
  return false;
}

function attrValueMatches(t: Test, v: string, want: string): boolean {
  switch (t.attrOp) {
    case OP_EQUALS:
      return v === want;
    case OP_INCLUDES:
      // https://drafts.csswg.org/selectors-4/#attribute-representation — whitespace-separated list
      return includesToken(v, want);
    case OP_DASH:
      return v === want || (v.length > want.length && v.charCodeAt(want.length) === 0x2d && v.startsWith(want));
    case OP_PREFIX:
      return v.startsWith(want);
    case OP_SUFFIX:
      return v.endsWith(want);
    case OP_SUBSTRING:
      return v.includes(want);
  }
  return false;
}

function anb(a: number, b: number, idx: number): boolean {
  if (a === 0) return idx === b;
  const d = idx - b;
  return d / a >= 0 && d % a === 0;
}

/** https://drafts.csswg.org/selectors-4/#child-index */
function matchNth(t: Test, el: NodeImpl): boolean {
  const memo = t.nth!;
  if (t.op === O_NTH_OF_TYPE || t.op === O_NTH_LAST_OF_TYPE)
    return matchNthOfType(memo, el, t.op === O_NTH_LAST_OF_TYPE);
  const list = t.list;
  if (list !== null && !matchList(list, el)) return false;
  const version = el.doc[$version];
  const fromEnd = t.op === O_NTH_LAST_CHILD;
  // Forward index, with a memo keyed by the previous counted sibling (consecutive siblings in
  // tree-order scans cost O(1) each instead of O(index)).
  let idx = 1;
  let p = el.prev;
  while (p !== null) {
    if (p.type === ELEMENT_NODE && (list === null || matchList(list, p))) break;
    p = p.prev;
  }
  if (p !== null) {
    if (p === memo.el && memo.version === version) {
      idx = memo.index + 1;
    } else {
      idx = 2;
      for (let q = p.prev; q !== null; q = q.prev) {
        if (q.type === ELEMENT_NODE && (list === null || matchList(list, q))) idx++;
      }
    }
  }
  memo.el = el;
  memo.index = idx;
  memo.version = version;
  if (!fromEnd) return anb(memo.a, memo.b, idx);
  // From the end: total count of counted siblings (memoized per parent only without `of`).
  const parent = el.parent;
  let total: number;
  if (list === null && parent !== null && parent === memo.parent && memo.countVersion === version) {
    total = memo.count;
  } else {
    total = idx;
    for (let q = el.next; q !== null; q = q.next) {
      if (q.type === ELEMENT_NODE && (list === null || matchList(list, q))) total++;
    }
    if (list === null) {
      memo.parent = parent;
      memo.count = total;
      memo.countVersion = version;
    }
  }
  return anb(memo.a, memo.b, total - idx + 1);
}

function matchNthOfType(memo: NthMemo, el: NodeImpl, fromEnd: boolean): boolean {
  const parent = el.parent;
  if (parent === null) return anb(memo.a, memo.b, 1);
  // Small lists and one-off matches cost less to scan. A single slot bounds the
  // retained scratch space when a query visits several wide parents.
  const wide = parent.childCount >= 64;
  const version = el.doc[$version];
  if (wide) {
    if (parent !== memo.parent || version !== memo.version) {
      memo.parent = parent;
      memo.version = version;
      memo.el = null;
      // Allow two passes' worth of scanning before allocating an index.
      memo.count = parent.childCount * 2;
      memo.typeIndices = null;
    } else if (memo.typeIndices !== null) {
      return anb(memo.a, memo.b, memo.typeIndices.get(el)!);
    }
  }
  let idx = 1;
  let scanned = 0;
  let p = fromEnd ? el.next : el.prev;
  while (p !== null) {
    scanned++;
    if (wide && scanned > memo.count) {
      const indices = indexSiblingTypes(parent, fromEnd);
      memo.typeIndices = indices;
      return anb(memo.a, memo.b, indices.get(el)!);
    }
    if (p.type === ELEMENT_NODE && sameType(p, el)) {
      // Reuse an exact position when the previous match is the nearest sibling
      // of this type in the counting direction.
      if (wide && p === memo.el) {
        idx += memo.index;
        break;
      }
      if (++idx > memo.b && memo.a <= 0) break;
    }
    p = fromEnd ? p.next : p.prev;
  }
  if (wide) {
    memo.count -= scanned;
    // A scan stopped at the upper bound doesn't have the full index.
    if (memo.a > 0 || idx <= memo.b) {
      memo.el = el;
      memo.index = idx;
    }
  }
  return anb(memo.a, memo.b, idx);
}

function indexSiblingTypes(parent: NodeImpl, fromEnd: boolean): Map<NodeImpl, number> {
  const indices = new Map<NodeImpl, number>();
  // Use expanded names: prefixes don't distinguish types, but namespaces do.
  const byNamespace = new Map<string | null, Map<string, number>>();
  let p = fromEnd ? parent.last : parent.first;
  while (p !== null) {
    if (p.type === ELEMENT_NODE) {
      const ns = p.ns;
      let counts = byNamespace.get(ns);
      if (counts === undefined) byNamespace.set(ns, (counts = new Map()));
      const name = p.name;
      const index = (counts.get(name) ?? 0) + 1;
      counts.set(name, index);
      indices.set(p, index);
    }
    p = fromEnd ? p.prev : p.next;
  }
  return indices;
}

/** https://drafts.csswg.org/selectors-4/#relational */
function matchHas(list: CList, anchor: NodeImpl): boolean {
  const saved = hasAnchor;
  hasAnchor = anchor;
  let r = false;
  const items = list.items;
  for (let i = 0; i < items.length && !r; i++) {
    const cx = items[i];
    const fn = compiledComplex(cx);
    switch (cx.hasDomain) {
      case H_CHILDREN:
        for (let c = anchor.first; c !== null; c = c.next) {
          if (c.type === ELEMENT_NODE && fn(c)) {
            r = true;
            break;
          }
        }
        break;
      case H_DESCENDANTS:
        for (let c = anchor.first; c !== null;) {
          if (c.type === ELEMENT_NODE && fn(c)) {
            r = true;
            break;
          }
          c = nextInTree(c, anchor);
        }
        break;
      case H_NEXT_SIBLING: {
        const c = nextElementSibling(anchor);
        r = c !== null && fn(c);
        break;
      }
      case H_SIBLINGS:
        for (let c = anchor.next; c !== null; c = c.next) {
          if (c.type === ELEMENT_NODE && fn(c)) {
            r = true;
            break;
          }
        }
        break;
      case H_SIBLINGS_AND_DESCENDANTS:
        for (let s = anchor.next; s !== null && !r; s = s.next) {
          if (s.type !== ELEMENT_NODE) continue;
          if (fn(s)) {
            r = true;
            break;
          }
          for (let c = s.first; c !== null;) {
            if (c.type === ELEMENT_NODE && fn(c)) {
              r = true;
              break;
            }
            c = nextInTree(c, s);
          }
        }
        break;
    }
  }
  hasAnchor = saved;
  return r;
}

// --- analysis for fast paths and rule bucketing ------------------------------------------

export interface DescendantHasPlan {
  subject: Matcher;
  witness: Matcher;
}

function isLocalTest(t: Test): boolean {
  return t.op === O_TYPE || t.op === O_UNIVERSAL_NS || t.op === O_ID || t.op === O_CLASS || t.op === O_ATTR;
}

/** Split `subject:has(witness)` when both compounds can be tested independently of traversal order. */
export function descendantHasPlan(list: CList): DescendantHasPlan | null {
  if (list.items.length !== 1 || list.items[0].last !== 0) return null;
  const tests = list.items[0].comps[0];
  let has: Test | null = null;
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i];
    if (t.op === O_HAS && has === null) has = t;
    else if (!isLocalTest(t)) return null;
  }
  if (has === null || has.list!.items.length !== 1) return null;
  const relative = has.list!.items[0];
  // A child/sibling relation or a combinator inside the argument could
  // make the same witness count for one ancestor but not another.
  if (relative.leading !== C_DESCENDANT || relative.last !== 0) return null;
  const witness = relative.comps[0];
  for (let i = 0; i < witness.length; i++) if (!isLocalTest(witness[i])) return null;
  return { subject: compoundFn(tests.filter((t) => t !== has)), witness: compoundFn(witness) };
}

/** Rightmost-compound key kinds for rule bucketing / candidate collection. */
export const KEY_NONE = 0;
export const KEY_ID = 1;
export const KEY_CLASS = 2;
export const KEY_TAG = 3;

/** The best bucketing key of the subject compound: id, then class, then tag (lowercased). */
export function subjectKey(cx: CComplex): { kind: number; value: string } {
  const tests = cx.comps[0];
  let cls = "";
  let tag = "";
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i];
    if (t.op === O_ID) return { kind: KEY_ID, value: t.name };
    if (t.op === O_CLASS && cls === "") cls = t.name;
    else if (t.op === O_TYPE && tag === "") tag = t.lower;
  }
  if (cls !== "") return { kind: KEY_CLASS, value: cls };
  if (tag !== "") return { kind: KEY_TAG, value: tag };
  return { kind: KEY_NONE, value: "" };
}

/**
 * Ancestor hashes for the ancestor filter (filter.ts), as WebKit's
 * SelectorFilter::collectSelectorHashes
 * (https://github.com/WebKit/WebKit/blob/main/Source/WebCore/css/SelectorFilter.cpp): the ids,
 * classes and type names of compounds joined by a descendant or child combinator. Such a compound
 * always matches an element ancestor of the subject (the ancestor of the subject, of an ancestor,
 * or of a sibling of either), so the subject's ancestors must carry every one of these names.
 * Ids and classes come first (most selective); at most four, as in WebKit.
 */
export function ancestorHashes(cx: CComplex): number[] {
  const out: number[] = [];
  if (cx.leading !== C_NONE) return out;
  for (let pass = 0; pass < 3 && out.length < 4; pass++) {
    for (let k = 1; k <= cx.last && out.length < 4; k++) {
      const comb = cx.combs[k - 1];
      if (comb !== C_DESCENDANT && comb !== C_CHILD) continue;
      const tests = cx.comps[k];
      for (let i = 0; i < tests.length && out.length < 4; i++) {
        const t = tests[i];
        let h = -1;
        if (pass === 0 && t.op === O_ID) h = idHash(t.name);
        else if (pass === 1 && t.op === O_CLASS) h = t.code;
        else if (pass === 2 && t.op === O_TYPE) h = tagHash(t.lower);
        if (h !== -1 && out.indexOf(h) === -1) out.push(h);
      }
    }
  }
  return out;
}

/**
 * WebKit SelectorQuery's id-rooted traversal
 * (https://github.com/WebKit/WebKit/blob/main/Source/WebCore/dom/SelectorQuery.cpp,
 * "selectorForIdLookup" / filterRootById): for a single complex selector, the id of a compound
 * joined to the subject only by descendant / child combinators (`#app li`, `#form > div input`).
 * Every match is then a descendant of the element with that id. "" when there is none.
 */
export function idRootOf(list: CList): string {
  if (list.items.length !== 1) return "";
  const cx = list.items[0];
  if (cx.leading !== C_NONE) return "";
  for (let k = 1; k <= cx.last; k++) {
    const comb = cx.combs[k - 1];
    if (comb !== C_DESCENDANT && comb !== C_CHILD) return "";
    const tests = cx.comps[k];
    for (let i = 0; i < tests.length; i++) if (tests[i].op === O_ID) return tests[i].name;
  }
  return "";
}

/** Calls `visit` with the name (as written and lowercased) of every attribute selector in `cx`, nested lists included. */
export function attributeNamesIn(cx: CComplex, visit: (name: string) => void): void {
  for (let k = 0; k <= cx.last; k++) {
    const tests = cx.comps[k];
    for (let i = 0; i < tests.length; i++) {
      const t = tests[i];
      if (t.op === O_ATTR) {
        visit(t.name);
        if (t.lower !== t.name) visit(t.lower);
      }
      const list = t.list;
      if (list !== null) for (let j = 0; j < list.items.length; j++) attributeNamesIn(list.items[j], visit);
    }
  }
}

/**
 * Shared known HTML tagId required by every complex selector in `list`, or 0.
 * Lets Element.matches() reject mismatched HTML elements in one compare before any closure call.
 */
export function commonSubjectTag(list: CList): number {
  const items = list.items;
  const n = items.length;
  if (n === 0) return 0;
  let tag = 0;
  for (let i = 0; i < n; i++) {
    const t = subjectTagTest(items[i]);
    if (t === null) return 0;
    if (i === 0) tag = t.code;
    else if (t.code !== tag) return 0;
  }
  return tag;
}

/**
 * The type selector every match of `list` must satisfy, or null: a single complex selector whose
 * subject compound names an element type in any namespace (`input[name="a"][type="radio"]`,
 * `form > button.primary`).
 */
export function subjectType(list: CList): Test | null {
  if (list.items.length !== 1) return null;
  const tests = list.items[0].comps[0];
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i];
    if (t.op === O_TYPE && !t.nsCheck) return t;
  }
  return null;
}

/** Fast-path shapes for querySelector(All): a single complex with one compound of one test. */
export const FAST_NONE = 0;
export const FAST_ALL = 1; // `*`
export const FAST_ID = 2;
export const FAST_CLASS = 3;
export const FAST_TAG = 4;
export const FAST_ATTR = 5; // [a] / [a=v] with no namespace, case-sensitive value

export function fastShape(list: CList): number {
  if (list.items.length !== 1) return FAST_NONE;
  const cx = list.items[0];
  if (cx.last !== 0) return FAST_NONE;
  const tests = cx.comps[0];
  if (tests.length === 0) return FAST_ALL;
  if (tests.length !== 1) return FAST_NONE;
  const t = tests[0];
  switch (t.op) {
    case O_ID:
      return FAST_ID;
    case O_CLASS:
      return FAST_CLASS;
    case O_TYPE:
      return t.nsCheck ? FAST_NONE : FAST_TAG;
    case O_ATTR:
      if (t.nsCheck) return FAST_NONE;
      if (t.attrOp === OP_EXISTS || (t.attrOp === OP_EQUALS && t.valueCase === VC_SENSITIVE)) return FAST_ATTR;
      return FAST_NONE;
  }
  return FAST_NONE;
}

export function fastTest(list: CList): Test {
  return list.items[0].comps[0][0];
}

/**
 * True when `cx` consists solely of its single class or id subject key (no combinators, no
 * pseudo-element, no other tests): a bucket lookup by that key already proves the selector matches.
 */
export function isTrivialSubjectKey(cx: CComplex): boolean {
  if (cx.last !== 0 || cx.pseudoElement !== "") return false;
  const tests = cx.comps[0];
  if (tests.length !== 1) return false;
  const op = tests[0].op;
  return op === O_CLASS || op === O_ID;
}

export function matchesClass(el: NodeImpl, name: string, lower?: string): boolean {
  const tokens = classTokens(el);
  for (let i = 0; i < tokens.length; i++) if (tokens[i] === name) return true;
  return tokens.length !== 0 && isQuirks(el.doc) && quirksClassMatch(tokens, lower ?? asciiLowercase(name));
}

/** Only the predicate remains after the cascade has matched the class key. */
export function compileClassPredicate(name: string, volatile: boolean, batch?: SelectorBatch): Matcher | null {
  const fn = predicates[name];
  if (fn === undefined) return null;
  if (!volatile) return fn;
  return testFn(predicateTest(fn, true, batch));
}
