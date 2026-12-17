// Selector engine entry points used by the DOM (querySelector(All), matches, closest).
//
// https://dom.spec.whatwg.org/#scope-match-a-selectors-string
// https://dom.spec.whatwg.org/#dom-parentnode-queryselectorall
// https://dom.spec.whatwg.org/#dom-element-matches
// https://dom.spec.whatwg.org/#dom-element-closest
// https://drafts.csswg.org/selectors-4/
//
// Pipeline: selector string → parser.ts (CSS Syntax 3 tokens + Selectors 4 grammar, pure)
// → compile.ts (right-to-left program over NodeImpl) → cached by string in a
// bounded map. querySelector(All) take allocation-free tree walks with specialized loops for the
// shapes Testing Library and React apps hammer (`*`, `#id`, `.class`, `tag`, `[attr]`,
// `[attr="v"]`); everything else runs the generic matcher per element.

import { derivedCache } from "../nodes/derived.ts";
import { DOCUMENT_NODE, ELEMENT_NODE, F_CLASS_ATTR, F_CONNECTED, F_HTML, F_STYLE_DIRTY } from "../nodes/constants.ts";
import type { NodeImpl } from "../nodes/NodeImpl.ts";
import { connectingRoot } from "../nodes/tree.ts";
import { attr, classTokensFromValue, prefixFlag, syncStyleAttribute } from "../nodes/attributes.ts";
import { NodeList } from "../collections/NodeList.ts";
import { hasAsciiWhitespace } from "../ascii.ts";
import {
  firstElementChild,
  nextElementInTree,
  nextSkippingChildren,
  previousInTree,
  treeRoot,
} from "../nodes/traverse.ts";
import { OP_EQUALS, type SelectorList, SelectorParser } from "./parser.ts";
import {
  type CList,
  type DescendantHasPlan,
  type Matcher,
  type NthMemo,
  type Test,
  CompileInfo,
  compileList,
  compiledList,
  commonSubjectTag,
  descendantHasPlan,
  setScope,
  resetMemos,
  fastShape,
  fastTest,
  idRootOf,
  isQuirks,
  subjectType,
  FAST_NONE,
  FAST_ALL,
  FAST_ID,
  FAST_CLASS,
  FAST_TAG,
  FAST_ATTR,
} from "./compile.ts";
import { $treeVersion, $version } from "../keys.ts";

/** A compiled selector string, cached by text. */
class Query {
  /** Complex selectors without pseudo-elements (pseudo-elements never match DOM queries). */
  list: CList;
  treeOnly: boolean;
  volatile: boolean;
  usesScope: boolean;
  fast: number;
  fastT: Test | null;
  nthMemos: NthMemo[] | null;
  /** Id every match must descend from (compile.ts idRootOf), or "". */
  idRoot: string;
  /** The element type every match has (compile.ts subjectType), for the general walk only. */
  subject: Test | null;
  /**
   * The ID the document's id index answers this selector for, or "": `#x` (not in quirks mode,
   * where it matches ASCII case-insensitively), and `[id="x"]`, case-sensitive in every mode
   * (stock Testing Library's aria-labelledby lookup). An empty `[id=""]` is not indexed.
   */
  indexedId: string;
  /** Shared known HTML tagId required by every item in `list`, or 0 (fast-reject in matches()). */
  subjectTag: number;
  /** Known HTML tagId when this selector is solely a bare tag (fast-accept/reject in matches()). */
  bareTag: number;
  /** Checked lazily on the first full walk, not for first-match or per-element calls. */
  descendantHas: DescendantHasPlan | null | undefined = undefined;

  constructor(list: CList, info: CompileInfo) {
    // This query owns the freshly compiled list. Drop pseudo-elements in place.
    let count = 0;
    for (let i = 0; i < list.items.length; i++) {
      const cx = list.items[i];
      if (cx.pseudoElement === "") list.items[count++] = cx;
    }
    if (count !== list.items.length) list.items.length = count;
    this.list = list;
    this.treeOnly = info.treeOnly;
    this.volatile = info.volatile;
    this.usesScope = info.usesScope;
    this.fast = info.usesScope ? FAST_NONE : fastShape(list);
    this.fastT = this.fast === FAST_NONE || this.fast === FAST_ALL ? null : fastTest(list);
    this.nthMemos = info.nthMemos;
    this.idRoot = this.fast === FAST_NONE && !info.usesScope ? idRootOf(list) : "";
    this.subject = this.fast === FAST_NONE ? subjectType(list) : null;
    const t = this.fastT;
    this.indexedId =
      this.fast === FAST_ID
        ? t!.name
        : this.fast === FAST_ATTR && t!.attrOp === OP_EQUALS && t!.name === "id"
          ? t!.value
          : "";
    this.subjectTag = commonSubjectTag(list);
    this.bareTag = this.fast === FAST_TAG ? t!.code : 0;
  }
}

const MAX_CACHE = 2048;
/** Compiled selectors by text; null marks an invalid selector. */
const cache = new Map<string, Query | null>();

/** Drop every compiled selector (e.g. after replacing a pseudo-class predicate). */
export function clearSelectorCaches(): void {
  cache.clear();
}

function compileQuery(ast: SelectorList | null): Query | null {
  if (ast === null) return null;
  const info = new CompileInfo();
  const list = compileList(ast, info);
  if (info.error !== "") return null;
  return new Query(list, info);
}

function interfaceName(root: NodeImpl): string {
  if (root.type === DOCUMENT_NODE) return "Document";
  if (root.type === ELEMENT_NODE) return "Element";
  return "DocumentFragment";
}

/** SyntaxError with the browser's message shape. https://dom.spec.whatwg.org/#scope-match-a-selectors-string step 2 */
function syntaxError(selectors: string, method: string, root: NodeImpl): DOMException {
  return new DOMException(
    `Failed to execute '${method}' on '${interfaceName(root)}': '${selectors}' is not a valid selector.`,
    "SyntaxError",
  );
}

function getQuery(selectors: string, method: string, root: NodeImpl): Query {
  let q = cache.get(selectors);
  if (q === undefined) {
    q = SelectorParser.withList(selectors, compileQuery);
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(selectors, q);
  }
  if (q === null) throw syntaxError(selectors, method, root);
  return q;
}

/** https://drafts.csswg.org/selectors-4/#scoping-root — the root element, or the document element for a Document. */
function scopeFor(root: NodeImpl): NodeImpl | null {
  if (root.type === ELEMENT_NODE) return root;
  return root.type === DOCUMENT_NODE ? firstElementChild(root) : null;
}

// --- tree walks ----------------------------------------------------------------------------

/** Fast class match when `name` is known to contain no ASCII whitespace and `el` has F_CLASS_ATTR. */
function hasClass(el: NodeImpl, name: string): boolean {
  let tokens = el.classes;
  if (tokens === null) {
    const val = attr(el, "class");
    if (val === null || val === "") return false;
    if (val === name) return true;
    if (val.length <= name.length) return false;
    tokens = classTokensFromValue(val);
    el.classes = tokens;
  }
  for (let i = 0; i < tokens.length; i++) if (tokens[i] === name) return true;
  return false;
}

function attrMatch(el: NodeImpl, t: Test, exists: boolean): boolean {
  const attrs = el.attrs;
  if (attrs === null) return false;
  const name = (el.flags & F_HTML) !== 0 ? t.lower : t.name;
  if (!exists && (el.flags & F_STYLE_DIRTY) !== 0 && name === "style") syncStyleAttribute(el);
  for (let i = 0; i < attrs.length; i++) {
    const a = attrs[i];
    if (a.localName === name && (a.rare === null || a.rare.ns === null)) return exists || a.value === t.value;
  }
  return false;
}

/** Collect (or find the first of, when `out` is null) the matching descendants of `root` in tree order. */
function run(root: NodeImpl, q: Query, out: MatchBuffer | null): NodeImpl | null {
  if (q.indexedId !== "" && (q.fast !== FAST_ID || !isQuirks(root.doc))) {
    const hit = indexedDescendantById(root, q.indexedId);
    if (hit !== undefined) {
      if (hit !== null) {
        if (out === null) return hit;
        out.push(hit);
      }
      return null;
    }
  }
  switch (q.fast) {
    case FAST_ALL:
      for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
        if (out === null) return n;
        out.push(n);
      }
      return null;
    case FAST_ID: {
      const id = q.fastT!.name;
      if (!isQuirks(root.doc)) {
        for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
          if (n.id === id) {
            if (out === null) return n;
            out.push(n);
          }
        }
        return null;
      }
      break;
    }
    case FAST_CLASS: {
      if (isQuirks(root.doc)) break;
      const name = q.fastT!.name;
      if (hasAsciiWhitespace(name)) return null;
      for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
        if ((n.flags & F_CLASS_ATTR) !== 0 && hasClass(n, name)) {
          if (out === null) return n;
          out.push(n);
        }
      }
      return null;
    }
    case FAST_TAG: {
      const t = q.fastT!;
      const lower = t.lower;
      const name = t.name;
      for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
        if ((n.flags & F_HTML) !== 0 ? n.name === lower : n.name === name) {
          if (out === null) return n;
          out.push(n);
        }
      }
      return null;
    }
    case FAST_ATTR: {
      const t = q.fastT!;
      const exists = t.attrOp === 0;
      const flag = prefixFlag(t.lower);
      if (flag !== 0 && t.lower === t.name) {
        for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
          if ((n.flags & flag) !== 0 && attrMatch(n, t, exists)) {
            if (out === null) return n;
            out.push(n);
          }
        }
        return null;
      }
      for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
        if (attrMatch(n, t, exists)) {
          if (out === null) return n;
          out.push(n);
        }
      }
      return null;
    }
  }
  const list = q.list;
  if (list.items.length === 0) return null;
  // Keep the document's type index when available: it can skip the full walk for sparse subjects.
  if (out !== null && q.fast === FAST_NONE && (q.subject === null || root.type !== DOCUMENT_NODE)) {
    if (q.descendantHas === undefined) q.descendantHas = descendantHasPlan(list);
    if (q.descendantHas !== null) {
      collectDescendantHas(root, q.descendantHas, out);
      return null;
    }
  }
  let walkRoot = root;
  if (q.idRoot !== "") {
    const r = idRootFor(root, q.idRoot);
    if (r === null) return null;
    walkRoot = r;
  }
  const fn = compiledList(list);
  const prevScope = setScope(q.usesScope ? scopeFor(root) : null);
  try {
    if (q.subject !== null && walkRoot.type === DOCUMENT_NODE) {
      const candidates = elementsOfType(walkRoot, q.subject);
      for (let i = 0; i < candidates.length; i++) {
        const n = candidates[i];
        if (fn(n)) {
          if (out === null) return n;
          out.push(n);
        }
      }
      return null;
    }
    for (let n = firstElementChild(walkRoot); n !== null; n = nextElementInTree(n, walkRoot)) {
      if (fn(n)) {
        if (out === null) return n;
        out.push(n);
      }
    }
    return null;
  } finally {
    setScope(prevScope);
    if (q.nthMemos !== null) resetMemos(q.nthMemos);
  }
}

function collectDescendantHas(root: NodeImpl, plan: DescendantHasPlan, out: MatchBuffer): void {
  // Only an outermost subject's subtree can contain a useful witness. Those subtrees
  // are disjoint, so sparse subjects don't make us test unrelated nodes as witnesses.
  for (let n = firstElementChild(root); n !== null;) {
    if (n.type === ELEMENT_NODE && plan.subject(n)) {
      if (n.last !== null) collectHasSubtree(n, plan, out);
      n = nextSkippingChildren(n, root);
    } else {
      n = nextElementInTree(n, root);
    }
  }
}

function collectHasSubtree(root: NodeImpl, plan: DescendantHasPlan, out: MatchBuffer): void {
  const start = out.count;
  let last = root;
  while (last.last !== null) last = last.last;

  // A witness marks only its strict ancestors. In reverse preorder, the
  // nearest unvisited ancestor carries that fact for the whole path above it.
  // If we find another witness, its parent is either on that path or below
  // it: the walk would already have visited any intervening branch's parent.
  let pending: NodeImpl | null = null;
  for (let n: NodeImpl | null = last; n !== root && n !== null; n = previousInTree(n, root)) {
    if (n.type !== ELEMENT_NODE) continue;
    const parent = n.parent;
    if (n === pending) {
      if (plan.subject(n)) out.push(n);
      pending = parent;
    } else if (parent !== pending && plan.witness(n)) {
      pending = parent;
    }
  }
  if (pending === root) out.push(root);
  // Restore tree order within this subtree. Earlier subtrees are already in order.
  const items = out.items;
  for (let i = start, j = out.count - 1; i < j; i++, j--) {
    const item = items[i];
    items[i] = items[j];
    items[j] = item;
  }
}

/**
 * The only element with ID `id` under `root` from the document's id index: the element, null when
 * there is none, undefined when the caller must walk. Connected shadow trees also register
 * their IDs. During insertion the subtree is linked before all its IDs have been registered.
 */
export function indexedDescendantById(root: NodeImpl, id: string): NodeImpl | null | undefined {
  if ((root.flags & F_CONNECTED) === 0 || connectingRoot() !== null) return undefined;
  const ids = root.doc._idIndex();
  const found = ids.get(id);
  if (found === undefined) return null;
  if (Array.isArray(found)) return undefined;
  for (let p = found.parent; p !== null; p = p.parent) if (p === root) return found;
  return null;
}

/**
 * Subtree to search for a selector whose matches all descend from the element with id `id`
 * (Query.idRoot): that element when it lies inside `root`, `root` itself when the element
 * contains it, null when no match is possible. Only answered from the document's id index for a
 * root in a document tree (not a shadow tree or a detached subtree), in no-quirks mode, with a
 * unique id; otherwise `root` (the full walk).
 */
function idRootFor(root: NodeImpl, id: string): NodeImpl | null {
  if ((root.flags & F_CONNECTED) === 0 || isQuirks(root.doc) || connectingRoot() !== null) return root;
  if (root.type !== DOCUMENT_NODE && treeRoot(root).type !== DOCUMENT_NODE) return root;
  const ids = root.doc._idIndex();
  const found = ids.get(id);
  if (found === undefined) return null;
  if (Array.isArray(found)) return root;
  if (found === root) return root;
  for (let p = found.parent; p !== null; p = p.parent) if (p === root) return found;
  for (let p = root.parent; p !== null; p = p.parent) if (p === found) return root;
  return null;
}

// --- version-stamped result cache ------------------------------------------------------------
//
// Repeated identical queries with no DOM mutation in between are common in tests (waitFor
// polling, repeated getBy* calls). Results of selectors whose outcome depends only on the tree
// and attributes (CompileInfo.volatile === false) are reused while Document._version is unchanged
// (https://dom.spec.whatwg.org's mutation algorithms bump it in nodes/tree.ts, attributes.ts,
// CharacterData.ts). Type-only selectors need just the tree version. Entries live in the
// document's derived cache under weak root keys. Removing a subtree drops the cache.

// A private buffer. The public NodeList copies its own indexed properties.
class MatchBuffer {
  items: NodeImpl[] = [];
  count = 0;
  readers = 0;

  push(node: NodeImpl): void {
    this.items[this.count++] = node;
  }

  snapshot(): NodeList {
    // Assigning a NodeList index can invoke a setter on its prototype. A
    // nested query after a mutation must leave the in-progress copy alone.
    this.readers++;
    try {
      return NodeList._staticFromImpls(this.items);
    } finally {
      this.readers--;
    }
  }
}

class ResultEntry {
  declare version: number;
  /** When first is undefined this is only scratch space from a previous version. */
  declare all: MatchBuffer | null;
  /** First match (querySelector); undefined = unknown. */
  declare first: NodeImpl | null | undefined;

  constructor(version: number) {
    this.version = version;
    this.all = null;
    this.first = undefined;
  }
}

// --- a document's elements by type ------------------------------------------------------------
//
// A query on a document whose subject names an element type only has to look at the elements of
// that type, and which those are changes with the tree, not with attributes or form state. React
// asks the document for `input[name="…"][type="radio"]` on every change of a controlled radio
// (react-dom's updateInput, to update the rest of its group): in a 10,000-node page that walk was
// 32% of the CPU of a `user.click()` on a radio. The list per type is stamped with the tree
// version and kept in the document's derived caches, which a removal drops.

class TypeList {
  declare version: number;
  declare elements: NodeImpl[];
  constructor(version: number, elements: NodeImpl[]) {
    this.version = version;
    this.elements = elements;
  }
}

/** Owner token of the per-document cache (nodes/derived.ts): type → its elements. */
const TYPES = {};
const newTypes = (): Map<string, TypeList> => new Map();

/** The elements of `document`'s tree that type selector `t` matches, in tree order. */
function elementsOfType(document: NodeImpl, t: Test): NodeImpl[] {
  const doc = document.doc;
  const types = derivedCache(doc, TYPES, newTypes);
  // An HTML element matches the lowercased name, any other the name as written.
  const key = t.lower === t.name ? t.name : `${t.lower}\n${t.name}`;
  const version = doc[$treeVersion];
  const cached = types.get(key);
  if (cached !== undefined && cached.version === version) return cached.elements;
  const lower = t.lower;
  const name = t.name;
  const elements: NodeImpl[] = [];
  for (let n = firstElementChild(document); n !== null; n = nextElementInTree(n, document)) {
    if ((n.flags & F_HTML) !== 0 ? n.name === lower : n.name === name) elements.push(n);
  }
  types.set(key, new TypeList(version, elements));
  return elements;
}

const MAX_ENTRIES_PER_ROOT = 64;
/** Owner token of the per-document cache (nodes/derived.ts): WeakMap root → entries. */
const RESULTS = {};
const newResults = (): WeakMap<NodeImpl, Map<Query, ResultEntry>> => new WeakMap();

function cacheable(q: Query): boolean {
  return !q.volatile && q.fast !== FAST_ID;
}

function cachedEntry(root: NodeImpl, q: Query): ResultEntry {
  const doc = root.doc;
  const results = derivedCache(doc, RESULTS, newResults);
  let m = results.get(root);
  if (m === undefined) {
    m = new Map();
    results.set(root, m);
  }
  const version = q.treeOnly ? doc[$treeVersion] : doc[$version];
  let e = m.get(q);
  if (e !== undefined && e.version === version) return e;
  if (e === undefined) {
    if (m.size >= MAX_ENTRIES_PER_ROOT) m.clear();
    e = new ResultEntry(version);
    m.set(q, e);
  } else {
    e.version = version;
    e.first = undefined;
  }
  return e;
}

// --- DOM entry points ------------------------------------------------------------------------

/** https://dom.spec.whatwg.org/#dom-parentnode-queryselector */
export function querySelector(root: NodeImpl, selectors: string): NodeImpl | null {
  const q = getQuery(selectors, "querySelector", root);
  if (!cacheable(q)) return run(root, q, null);
  const entry = cachedEntry(root, q);
  if (entry.first !== undefined) return entry.first;
  // A first-only lookup must not validate an old buffer of all matches.
  entry.all = null;
  return (entry.first = run(root, q, null));
}

/** https://dom.spec.whatwg.org/#dom-parentnode-queryselectorall (static NodeList) */
export function querySelectorAll(root: NodeImpl, selectors: string): NodeList {
  const q = getQuery(selectors, "querySelectorAll", root);
  const entry = cacheable(q) ? cachedEntry(root, q) : null;
  if (entry !== null && entry.first !== undefined && entry.all !== null) return entry.all.snapshot();

  // Borrow the stale buffer exclusively. A nested query must not see a partial result.
  const out = entry?.all?.readers === 0 ? entry.all : new MatchBuffer();
  if (entry !== null) entry.all = null;
  out.count = 0;
  run(root, q, out);
  if (out.count < out.items.length) out.items.length = out.count;
  if (entry !== null) {
    entry.all = out;
    entry.first = out.count === 0 ? null : out.items[0];
  }
  return out.snapshot();
}

/** https://dom.spec.whatwg.org/#dom-element-matches */
export function matches(el: NodeImpl, selectors: string): boolean {
  const q = getQuery(selectors, "matches", el);
  // Fast tag check for HTML elements (stock Testing Library calls matches() ~113 times per
  // element in getImplicitAriaRoles with per-tag selectors like `input[type="email"]:not([list])`).
  if ((el.flags & F_HTML) !== 0) {
    if (q.bareTag !== 0) return el.tag === q.bareTag;
    if (q.subjectTag !== 0 && el.tag !== q.subjectTag) return false;
  }
  return matchElement(el, q, testElement);
}

/** https://dom.spec.whatwg.org/#dom-element-closest */
export function closest(el: NodeImpl, selectors: string): NodeImpl | null {
  const q = getQuery(selectors, "closest", el);
  return q.list.items.length === 0 ? null : matchElement(el, q, closestMatch);
}

// Both operations scope the selector to the starting element. Sibling positions
// are valid for the whole ancestor walk, then must release their node references.
function matchElement<T>(el: NodeImpl, q: Query, visit: (node: NodeImpl, fn: Matcher) => T): T {
  const fn = compiledList(q.list);
  if (!q.usesScope && q.nthMemos === null) return visit(el, fn);
  const prevScope = setScope(el);
  try {
    return visit(el, fn);
  } finally {
    setScope(prevScope);
    if (q.nthMemos !== null) resetMemos(q.nthMemos);
  }
}

function testElement(el: NodeImpl, fn: Matcher): boolean {
  return fn(el);
}

function closestMatch(el: NodeImpl, fn: Matcher): NodeImpl | null {
  for (let n: NodeImpl | null = el; n !== null && n.type === ELEMENT_NODE; n = n.parent) {
    if (fn(n)) return n;
  }
  return null;
}
