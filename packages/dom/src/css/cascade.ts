// The cascade and computed values.
// https://drafts.csswg.org/css-cascade-5/#cascading
// https://drafts.csswg.org/css-cascade-5/#inheriting
// https://drafts.csswg.org/css-cascade-5/#defaulting-keywords
// https://drafts.csswg.org/css-variables-2/#substitute-a-var
// https://drafts.csswg.org/cssom/#resolved-values
//
// Per tree root, author rules are indexed by the subject compound's id / class / tag (the
// selectors engine's `keyKind`/`key`), so an element only tests rules that can match it.
// Per element, a StyleRecord (cascaded declarations + memoized computed values) is cached in
// NodeCache and stamped with `Document._version` / `Document._styleVersion`.
//
// With no author sheets, the hot visibility questions (display:none, visibility, pointer-events)
// reduce to inline-style and UA-default checks without any rule matching.

import type { Document } from "../nodes/Document.ts";
import type { Element } from "../nodes/Element.ts";
import type { NodeImpl } from "../nodes/NodeImpl.ts";
import { nodeCache, Q_VISIBLE, Q_POINTER_AUTO, type NodeCache } from "../nodes/cache.ts";
import {
  DOCUMENT_NODE,
  ELEMENT_NODE,
  F_HAS_STYLE_ATTR,
  F_HIDDEN_OR_POPOVER,
  F_HTML,
  F_SHADOW_ROOT,
  HTML_NS,
  SVG_NS,
} from "../nodes/constants.ts";
import { T, isTableCollapseTag, valuesByTag } from "../nodes/tags.ts";
import { attr, classTokens, asciiLowercase } from "../nodes/attributes.ts";
import { isInclusiveAncestor, nextElementInTree, shadowHostImpl, shadowRootImpl, treeRoot } from "../nodes/traverse.ts";
import {
  beginStateDeps,
  buildAncestorFilter,
  type CompiledSelector,
  type CompiledSelectorList,
  compileSelectorList,
  endStateDeps,
  KEY_CLASS,
  KEY_ID,
  KEY_TAG,
  matchesSelector,
  matchesSelectorDirect,
  type MatchOptions,
  mayMatchAncestors,
  selectorAttributeNames,
  type StateDeps,
  stateDepsHold,
} from "../selectors/internal.ts";
import { ariaOrData, ShadowAttributeNames, ShadowAttributeUses, noteStyleRecordCached } from "./style-deps.ts";
import { directionality, inputTypeName, predicates } from "../selectors/state.ts";
import {
  appendableRule,
  blockHotPropMask,
  CSSGroupingRule,
  CSSLayerBlockRule,
  CSSLayerStatementRule,
  CSSMediaRule,
  CSSNestedDeclarations,
  CSSStyleRule,
  CSSStyleSheet,
  CSSSupportsRule,
  HOT_CONTAINING_BLOCK,
  HOT_CONTENT_VISIBILITY,
  HOT_DIRECTION,
  HOT_DISPLAY,
  HOT_DISPLAY_NONE,
  HOT_LAYOUT,
  HOT_MARGIN,
  HOT_OVERFLOW,
  HOT_OPACITY,
  HOT_POINTER_EVENTS,
  HOT_VISIBILITY,
  type CSSRule,
} from "./cssom.ts";
import { DeclBlock, nameBit, parseDeclBlock } from "./declarations.ts";
import { evaluateMediaQueryList, type MediaEnvironment, DEFAULT_MEDIA_ENV } from "./media.ts";
import { mediaEnvironment } from "../window/media.ts";
import { canonicalPropertyName, isCustomPropertyName, propertyInfo } from "./properties.ts";
import {
  cascadeLonghandsOf,
  expandCascadeShorthand,
  expandShorthand,
  isCascadeOnlyShorthand,
  pendingLonghandsMap,
  serializeCascadeShorthand,
  serializeShorthand,
  MULTI_LAYER,
  shorthandFamily,
} from "./shorthands.ts";
import { computeColor } from "./colors.ts";
import {
  absoluteLength,
  containsVar,
  formatNumber,
  grammarFor,
  G_COLOR,
  isCSSWideKeyword,
  normalizeLonghand,
  splitComponents,
  TK_DIMENSION,
  TK_IDENT,
  TK_PERCENTAGE,
  TK_STRING,
  TK_FUNCTION,
  TK_DELIM,
  COMP_SPACE,
} from "./values.ts";
import {
  CSSTokenizer,
  TK_EOF,
  TK_IDENT as TOK_IDENT,
  TK_WHITESPACE,
  TK_FUNCTION as TOK_FUNCTION,
  TK_LPAREN,
  TK_RPAREN,
  TK_COMMA,
  TK_LBRACKET,
  TK_RBRACKET,
} from "./tokenizer.ts";
import { inlineStyleCount } from "./inline-count.ts";
import { DocCSS, docCSS, existingDocCSS, type RootStyles, rootStylesFor } from "./stylesheets.ts";
import {
  $benign,
  $block,
  $css,
  $disabled,
  $tableCollapseTagSeen,
  $impl,
  $matches,
  $media,
  $mode,
  $name,
  $names,
  $queries,
  $rebuildVersion,
  $rules,
  $style,
  $styleVersion,
  $version,
  $window,
} from "../keys.ts";

// --- rule index --------------------------------------------------------------------------------

export class IndexedRule {
  declare sel: CompiledSelector;
  declare specificity: number;
  /** Its sheet's position in cascade order (owner sheets in tree order, then adopted ones). */
  declare sheetIndex: number;
  /** When it was indexed: within a sheet, later rules have higher orders (rules appended later too). */
  declare order: number;
  /** Layer rank: higher wins for normal declarations; unlayered rules have the highest rank. */
  declare layer: number;
  /** The declarations; null until the rule first matches, for a rule whose `owner` has not parsed them. */
  declare block: DeclBlock | null;
  declare owner: BlockOwner | null;
  declare layerNode: LayerNode;
  /** Copied from `sel` so the cascade's loop reads them without a pointer hop (as Blink's RuleData). */
  declare h0: number;
  declare h1: number;
  declare h2: number;
  declare h3: number;

  constructor(
    sel: CompiledSelector,
    sheetIndex: number,
    order: number,
    block: DeclBlock | null,
    layerNode: LayerNode,
    owner: BlockOwner | null,
  ) {
    this.sel = sel;
    this.specificity = sel.specificity;
    this.h0 = sel.h0;
    this.h1 = sel.h1;
    this.h2 = sel.h2;
    this.h3 = sel.h3;
    this.sheetIndex = sheetIndex;
    this.order = order;
    this.layer = 0;
    this.block = block;
    this.owner = owner;
    this.layerNode = layerNode;
  }
}

/** A rule that holds declarations: asking for them parses a style rule's block if nothing has yet. */
interface BlockOwner {
  readonly [$block]: DeclBlock;
}

/** A matched rule's declarations. */
function blockOf(rule: IndexedRule): DeclBlock {
  return rule.block ?? (rule.block = rule.owner![$block]);
}

/** The rules that share one subject key. */
export class Bucket {
  declare rules: IndexedRule[];
  /** How many have ancestor hashes (`h0 >= 0`): the ones the ancestor filter can reject. */
  declare hashed: number;
  constructor() {
    this.rules = [];
    this.hashed = 0;
  }
  push(r: IndexedRule): void {
    this.rules.push(r);
    if (r.h0 >= 0) this.hashed++;
  }
}

/** Rules bucketed by subject key. Single-rule keys store the IndexedRule directly (zero Bucket/array alloc). */
export class RuleBuckets {
  declare ids: Map<string, IndexedRule | Bucket>;
  declare classes: Map<string, IndexedRule | Bucket>;
  declare tags: Map<string, IndexedRule | Bucket>;
  declare universal: Bucket;
  declare size: number;
  /** True when any rule in these buckets has a volatile selector (:hover, :focus, :checked, ...). */
  declare volatile: boolean;
  /**
   * Quirks-mode document: id and class keys are ASCII-lowercased on both sides
   * (https://html.spec.whatwg.org/#case-sensitivity-of-selectors).
   */
  declare quirks: boolean;
  /** Lazy ancestor-filter survivor cache per parent (at most one WeakMap per RuleBuckets). */
  declare survivors: WeakMap<NodeImpl, Survivors> | null;

  constructor(quirks: boolean) {
    this.ids = new Map();
    this.classes = new Map();
    this.tags = new Map();
    this.universal = new Bucket();
    this.size = 0;
    this.volatile = false;
    this.quirks = quirks;
    this.survivors = null;
  }

  add(r: IndexedRule): void {
    this.size++;
    if (r.sel.volatile) this.volatile = true;
    const kind = r.sel.keyKind;
    const key = this.quirks && (kind === KEY_ID || kind === KEY_CLASS) ? asciiLowercase(r.sel.key) : r.sel.key;
    let map: Map<string, IndexedRule | Bucket> | null = null;
    if (kind === KEY_ID) map = this.ids;
    else if (kind === KEY_CLASS) map = this.classes;
    else if (kind === KEY_TAG) map = this.tags;
    if (map === null) {
      this.universal.push(r);
      return;
    }
    const existing = map.get(key);
    if (existing === undefined) {
      map.set(key, r);
      return;
    }
    let bucket: Bucket;
    if (existing instanceof Bucket) {
      bucket = existing;
    } else {
      bucket = new Bucket();
      bucket.push(existing);
      map.set(key, bucket);
    }
    bucket.push(r);
  }
}

class LayerNode {
  declare name: string;
  declare children: Map<string, LayerNode>;
  declare rank: number;
  constructor(name: string) {
    this.name = name;
    this.children = new Map();
    this.rank = 0;
  }
}

export class RuleIndex {
  hasMediaQueries = false;
  attributeNames: Set<string> | null = null;
  declare main: RuleBuckets;
  declare before: RuleBuckets;
  declare after: RuleBuckets;
  /** Any rule depends on state outside Document._version (:hover, :focus, :checked, ...). */
  declare volatile: boolean;
  declare styleVersion: number;
  /** The builder, kept to index rules appended later (extendIndex). */
  declare builder: IndexBuilder | null;
  /** The tree's sheets in cascade order, as indexed. */
  declare sheets: IndexedSheet[];
  /** Bitmask of hot properties (HOT_*) declared by any rule in `main`. */
  declare hotProps: number;
  /** Lazy bucketed subsets of `main` for hot visibility/layout properties (allocated only when declared). */
  declare displayBuckets: RuleBuckets | null;
  declare displayNoneBuckets: RuleBuckets | null;
  declare visibilityBuckets: RuleBuckets | null;
  declare pointerEventsBuckets: RuleBuckets | null;
  declare opacityBuckets: RuleBuckets | null;
  /** Matched Properties Cache (Blink MPC): shares immutable cascaded `decls`/`ua` maps across elements matching the same rules. */
  declare mpc: Map<number, MPCEntry> | null;
  constructor(styleVersion: number, quirks = false) {
    this.main = new RuleBuckets(quirks);
    this.before = new RuleBuckets(quirks);
    this.after = new RuleBuckets(quirks);
    this.volatile = false;
    this.styleVersion = styleVersion;
    this.builder = null;
    this.sheets = [];
    this.hotProps = 0;
    this.displayBuckets = null;
    this.displayNoneBuckets = null;
    this.visibilityBuckets = null;
    this.pointerEventsBuckets = null;
    this.opacityBuckets = null;
    this.mpc = null;
  }
}

class MPCEntry {
  declare rules: IndexedRule[];
  declare uaRules: IndexedRule[] | null;
  declare decls: Map<string, string> | null;
  declare ua: Map<string, string> | null;
  declare customMask: number;
  constructor(
    rules: IndexedRule[],
    uaRules: IndexedRule[] | null,
    decls: Map<string, string> | null,
    ua: Map<string, string> | null,
    customMask: number,
  ) {
    this.rules = rules;
    this.uaRules = uaRules;
    this.decls = decls;
    this.ua = ua;
    this.customMask = customMask;
  }
}

function hashMatchedRules(matched: IndexedRule[], uaMatched: IndexedRule[] | null): number {
  let h = matched.length;
  for (let i = 0; i < matched.length; i++) {
    const r = matched[i];
    h = (Math.imul(h, 31) + ((r.order << 4) ^ r.specificity)) | 0;
  }
  if (uaMatched !== null) {
    h = (Math.imul(h, 31) + uaMatched.length) | 0;
    for (let i = 0; i < uaMatched.length; i++) {
      h = (Math.imul(h, 31) + uaMatched[i].order) | 0;
    }
  }
  return h;
}

function sameRuleList(a: IndexedRule[] | null, b: IndexedRule[] | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A sheet as a rule index last saw it. */
class IndexedSheet {
  declare sheet: CSSStyleSheet;
  /** `$version` and rule count when last indexed. */
  declare version: number;
  declare rules: number;
  /** Its rules are in the index (not disabled, media matching). */
  declare applied: boolean;
  constructor(sheet: CSSStyleSheet, applied: boolean) {
    this.sheet = sheet;
    this.version = sheet[$version];
    this.rules = sheet[$rules].length;
    this.applied = applied;
  }
}

class IndexBuilder {
  declare index: RuleIndex;
  declare env: MediaEnvironment;
  /** The sheet being indexed (IndexedRule.sheetIndex) and the next rule's order. */
  declare sheetIndex: number;
  declare order: number;
  declare root: LayerNode;
  declare anon: number;
  declare all: IndexedRule[];

  declare readonly noteAttribute: (name: string) => void;

  constructor(index: RuleIndex, env: MediaEnvironment, shadowCSS: DocCSS | null) {
    this.noteAttribute = (name) => {
      if (!ariaOrData(name)) return;
      const names = (index.attributeNames ??=
        shadowCSS === null
          ? new Set()
          : new ShadowAttributeNames((shadowCSS.shadowAttributeUses ??= new ShadowAttributeUses()), index));
      names.add(name);
    };
    this.index = index;
    this.env = env;
    this.sheetIndex = 0;
    this.order = 0;
    this.root = new LayerNode("");
    this.anon = 0;
    this.all = [];
  }

  layer(parent: LayerNode, name: string): LayerNode {
    let node = parent;
    for (const part of name.split(".")) {
      let child = node.children.get(part);
      if (child === undefined) node.children.set(part, (child = new LayerNode(part)));
      node = child;
    }
    return node;
  }

  /** Indexes a sheet's rules; false when the sheet does not apply (disabled, media not matching). */
  sheet(sheet: CSSStyleSheet): boolean {
    if (sheet[$disabled]) return false;
    if (sheet[$media][$queries].length !== 0) {
      this.index.hasMediaQueries = true;
      if (!evaluateMediaQueryList(sheet[$media][$queries], this.env)) return false;
    }
    this.rules(sheet[$rules], this.root, null);
    return true;
  }

  rules(rules: CSSRule[], layer: LayerNode, parentStyle: CSSStyleRule | null, from = 0): void {
    for (let i = from; i < rules.length; i++) {
      const r = rules[i];
      if (r instanceof CSSStyleRule) {
        // The rule's own block stays unparsed until an element matches it (IndexedRule.owner).
        if (r._mayDeclare()) this.add(r._compile(), null, layer, r, r._hotPropMask());
        if (r[$rules].length !== 0) this.rules(r[$rules], layer, r);
      } else if (r instanceof CSSNestedDeclarations) {
        if (parentStyle !== null) this.style(parentStyle, r[$block], layer);
      } else if (r instanceof CSSMediaRule) {
        this.index.hasMediaQueries = true;
        if (evaluateMediaQueryList(r[$media][$queries], this.env)) this.rules(r[$rules], layer, parentStyle);
      } else if (r instanceof CSSSupportsRule) {
        if (r[$matches]) this.rules(r[$rules], layer, parentStyle);
      } else if (r instanceof CSSLayerBlockRule) {
        const name = r[$name] === "" ? "\0anon" + this.anon++ : r[$name];
        this.rules(r[$rules], this.layer(layer, name), parentStyle);
      } else if (r instanceof CSSLayerStatementRule) {
        for (const n of r[$names]) this.layer(layer, n);
      } else if (r instanceof CSSGroupingRule) {
        // @container, @scope, @starting-style: not applied (no layout / scoping proximity).
      }
    }
  }

  style(rule: CSSStyleRule, block: DeclBlock, layer: LayerNode): void {
    if (block.names.length !== 0) this.add(rule._compile(), block, layer, null, blockHotPropMask(block));
  }

  /** Indexes a style rule's selectors with its declarations. */
  add(
    compiled: CompiledSelectorList | null,
    block: DeclBlock | null,
    layer: LayerNode,
    owner: BlockOwner | null = null,
    hotMask = 0,
  ): void {
    if (compiled === null || (block !== null && block.names.length === 0)) return;
    const order = this.order++;
    for (const sel of compiled.selectors) {
      const ir = new IndexedRule(sel, this.sheetIndex, order, block, layer, owner);
      // Changes to other aria-* / data-* attributes leave style records valid (./style-deps.ts).
      selectorAttributeNames(sel, this.noteAttribute);
      if (sel.volatile) this.index.volatile = true;
      const pe = sel.pseudoElement;
      if (pe === "") {
        this.index.main.add(ir);
        if (hotMask !== 0) {
          this.index.hotProps |= hotMask;
          const quirks = this.index.main.quirks;
          if ((hotMask & HOT_DISPLAY) !== 0) (this.index.displayBuckets ??= new RuleBuckets(quirks)).add(ir);
          if ((hotMask & HOT_DISPLAY_NONE) !== 0) (this.index.displayNoneBuckets ??= new RuleBuckets(quirks)).add(ir);
          if ((hotMask & HOT_VISIBILITY) !== 0) (this.index.visibilityBuckets ??= new RuleBuckets(quirks)).add(ir);
          if ((hotMask & HOT_POINTER_EVENTS) !== 0)
            (this.index.pointerEventsBuckets ??= new RuleBuckets(quirks)).add(ir);
          if ((hotMask & HOT_OPACITY) !== 0) (this.index.opacityBuckets ??= new RuleBuckets(quirks)).add(ir);
        }
      } else if (pe === "before") this.index.before.add(ir);
      else if (pe === "after") this.index.after.add(ir);
      else continue;
      this.all.push(ir);
    }
  }

  /**
   * Indexes a sheet's top-level rules from `from` on (from 0: a new sheet, checked like sheet())
   * into an index finish() already ranked. They hold no layers (appendableRule), so the layer
   * ranks stand. Returns false for a sheet that does not apply.
   */
  extend(sheet: CSSStyleSheet, from: number): boolean {
    const first = this.all.length;
    let applied = true;
    if (from === 0) applied = this.sheet(sheet);
    else this.rules(sheet[$rules], this.root, null, from);
    for (let i = first; i < this.all.length; i++) this.all[i].layer = this.all[i].layerNode.rank;
    return applied;
  }

  /** Post-order ranks: sub-layers before their parent's own rules; unlayered (root) last. */
  finish(): void {
    let next = 0;
    const visit = (n: LayerNode): void => {
      for (const c of n.children.values()) visit(c);
      n.rank = next++;
    };
    visit(this.root);
    for (const r of this.all) r.layer = r.layerNode.rank;
  }
}

function windowEnv(doc: Document): MediaEnvironment {
  // Viewport + per-window feature overrides (createWindow({ mediaFeatures })), shared with matchMedia.
  const w = doc[$window];
  return w === null ? DEFAULT_MEDIA_ENV : mediaEnvironment(w);
}

/**
 * Updates the style version after viewport changes that can affect media rules.
 */
export function currentStyleVersion(doc: Document): number {
  const css = doc[$css] as DocCSS | null;
  if (css === null) return doc[$styleVersion];
  const w = doc[$window] as unknown as { innerWidth?: number; innerHeight?: number; devicePixelRatio?: number } | null;
  if (w !== null) {
    const width = w.innerWidth ?? 1024;
    const height = w.innerHeight ?? 768;
    const dpr = w.devicePixelRatio ?? 1;
    if (width !== css.envWidth || height !== css.envHeight || dpr !== css.envDpr) {
      if (css.envWidth !== -1) doc[$styleVersion]++;
      css.envWidth = width;
      css.envHeight = height;
      css.envDpr = dpr;
    }
  }
  return doc[$styleVersion];
}

function sheetsHaveRules(rs: RootStyles): boolean {
  for (const s of rs.owners) if (s[$rules].length !== 0) return true;
  for (const s of rs.adopted) if (s instanceof CSSStyleSheet && s[$rules].length !== 0) return true;
  return false;
}

/** Rule index for a tree (null if it has no applicable sheets). */
export function ruleIndexFor(rs: RootStyles, doc: Document, styleVersion?: number): RuleIndex | null {
  if (!rs.hasSheets()) return null;
  styleVersion ??= currentStyleVersion(doc);
  let idx = rs.index;
  const quirks = doc[$mode] === "quirks";
  if (
    idx !== null &&
    idx.main.quirks === quirks &&
    (idx.styleVersion === styleVersion || extendIndex(idx, rs, windowEnv(doc), styleVersion))
  )
    return idx.main.size + idx.before.size + idx.after.size === 0 ? null : idx;
  rs.discardIndex();
  idx = new RuleIndex(styleVersion, quirks);
  const b = new IndexBuilder(idx, windowEnv(doc), rs.root.type === DOCUMENT_NODE ? null : docCSS(doc));
  const sheets = treeSheets(rs);
  for (let i = 0; i < sheets.length; i++) {
    b.sheetIndex = i;
    idx.sheets.push(new IndexedSheet(sheets[i], b.sheet(sheets[i])));
  }
  b.finish();
  idx.builder = b;
  rs.index = idx;
  return idx.main.size + idx.before.size + idx.after.size === 0 ? null : idx;
}

/** The sheets that apply to a tree, in cascade order: owner sheets in tree order, then adopted ones. */
function treeSheets(rs: RootStyles): readonly CSSStyleSheet[] {
  if (rs.adopted.length === 0) return rs.owners;
  const sheets = rs.owners.slice();
  for (const s of rs.adopted) if (s instanceof CSSStyleSheet) sheets.push(s);
  return sheets;
}

/**
 * Brings `idx` up to `styleVersion` when, since it was built, its sheets only had rules appended
 * and new sheets only came after them, by indexing just the new rules. Emotion inserts every rule
 * that way: in production (speedy) mode with `insertRule(rule, sheet.cssRules.length)` into one
 * sheet per cache, in development mode as a new <style> element each. A cascade query between two
 * inserts rebuilt the whole index: ~100 ms in Sentry's `perf` preset, most of it under focus()
 * asking whether the element is rendered. Checked against what the index depends on (the sheet
 * list, each sheet's changes, the media environment), not against the document's style version,
 * which other trees and replaced <style> sheets also bump.
 */
function extendIndex(idx: RuleIndex, rs: RootStyles, env: MediaEnvironment, styleVersion: number): boolean {
  const b = idx.builder;
  if (b === null || !sameEnvironment(b.env, env)) return false;
  const sheets = treeSheets(rs);
  const indexed = idx.sheets;
  if (sheets.length < indexed.length) return false;
  for (let i = 0; i < indexed.length; i++) {
    const r = indexed[i];
    const sheet = r.sheet;
    // Any change but an appended rule (disabled, media, edits) bumps $rebuildVersion (_changed).
    if (sheets[i] !== sheet || sheet[$rebuildVersion] > r.version) return false;
  }
  for (let i = indexed.length; i < sheets.length; i++) {
    const rules = sheets[i][$rules];
    for (let k = 0; k < rules.length; k++) if (!appendableRule(rules[k])) return false;
  }
  for (let i = 0; i < indexed.length; i++) {
    const r = indexed[i];
    const rules = r.sheet[$rules];
    if (r.applied && rules.length > r.rules) {
      b.sheetIndex = i;
      b.extend(r.sheet, r.rules);
    }
    r.version = r.sheet[$version];
    r.rules = rules.length;
  }
  for (let i = indexed.length; i < sheets.length; i++) {
    b.sheetIndex = i;
    indexed.push(new IndexedSheet(sheets[i], b.extend(sheets[i], 0)));
  }
  idx.styleVersion = styleVersion;
  return true;
}

function sameEnvironment(a: MediaEnvironment, b: MediaEnvironment): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.devicePixelRatio === b.devicePixelRatio &&
    a.mediaType === b.mediaType &&
    a.features === b.features
  );
}

// --- UA defaults -------------------------------------------------------------------------------

// Scripting is enabled, so noscript is hidden (as in jsdom 31).
// oxfmt-ignore
const UA_DISPLAY = valuesByTag("inline", {
  none: "area base basefont datalist head link meta noembed noframes param rp script style template title noscript",
  block: "html body address blockquote center div figure figcaption footer form header hr legend listing main p plaintext pre search xmp details summary dir dd dl dt menu ol ul article aside h1 h2 h3 h4 h5 h6 hgroup nav section fieldset optgroup option frameset frame",
  "list-item": "li", table: "table", "table-caption": "caption", "table-column-group": "colgroup",
  "table-column": "col", "table-header-group": "thead", "table-row-group": "tbody", "table-footer-group": "tfoot",
  "table-row": "tr", "table-cell": "td th", "inline-block": "input button select textarea meter progress marquee",
  ruby: "ruby", "ruby-text": "rt", contents: "slot",
});

/**
 * UA `display` (https://html.spec.whatwg.org/#rendering), including the hidden-elements rules
 * (https://html.spec.whatwg.org/#hidden-elements). `[hidden]` and `dialog:not([open])` are
 * normal-importance UA rules (author styles override them); `input[type=hidden]` is
 * `!important` (see uaDisplayImportant).
 */
export function uaDisplay(el: NodeImpl): string {
  if (el.ns !== HTML_NS) {
    if (el.ns === SVG_NS && svgNeverRendered(el)) return "none";
    return el.parent !== null && el.parent.type === DOCUMENT_NODE ? "block" : "inline";
  }
  if ((el.flags & F_HIDDEN_OR_POPOVER) !== 0) {
    if (el.tag !== T.embed) {
      const hidden = attr(el, "hidden");
      if (hidden !== null && asciiLowercase(hidden) !== "until-found") return "none";
    }
    // [popover]:not(:popover-open):not(dialog[open]) { display: none } — https://html.spec.whatwg.org/#flow-content-3
    if (
      attr(el, "popover") !== null &&
      !predicates["popover-open"](el) &&
      !(el.tag === T.dialog && attr(el, "open") !== null)
    )
      return "none";
  }
  if (el.tag === T.dialog) {
    // dialog:not([open]) { display: none } / dialog:popover-open { display: block } — https://html.spec.whatwg.org/#flow-content-3
    return attr(el, "open") === null && !predicates["popover-open"](el) ? "none" : "block";
  }
  if (el.tag === T.input && isHiddenInput(el)) return "none";
  return UA_DISPLAY[el.tag];
}

function isHiddenInput(el: NodeImpl): boolean {
  const t = attr(el, "type");
  return t !== null && asciiLowercase(t) === "hidden";
}

// https://svgwg.org/svg2-draft/styling.html#UAStyleSheet: `defs, clipPath, mask, marker, desc,
// title, metadata, pattern, linearGradient, radialGradient, script, style, symbol { display: none
// !important }` (`:host(use) > symbol` aside: use elements' shadow trees are not built here).
// oxfmt-ignore
const SVG_NEVER_RENDERED = new Set([
  "defs", "clipPath", "mask", "marker", "desc", "title", "metadata", "pattern", "linearGradient",
  "radialGradient", "script", "style", "symbol",
]);

function svgNeverRendered(el: NodeImpl): boolean {
  return SVG_NEVER_RENDERED.has(el.name);
}

/** `input[type=hidden i] { display: none !important }`, `noscript` and SVG's never-rendered elements (above). */
function uaDisplayImportant(el: NodeImpl): boolean {
  if (el.ns === SVG_NS) return svgNeverRendered(el);
  if (el.tag === T.noscript && el.ns === HTML_NS) return true;
  return el.tag === T.input && el.ns === HTML_NS && isHiddenInput(el);
}

/**
 * UA style sheet subset for properties other than display
 * (https://html.spec.whatwg.org/#rendering — phrasing content, links, headings, tables).
 * Adapted from the HTML Standard, © WHATWG (Apple, Google, Mozilla, Microsoft), licensed under
 * CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).
 * Rules tested against every element must not use volatile pseudo-classes (:dir(),
 * :focus-visible, ...): testing one marks the style record volatile and disables its cache.
 * The bidi rules are applied on read instead (uaDirection).
 * Every selector must be keyed by a type selector: computeRecord tests only the UA index's tag
 * buckets, so an id, class, attribute-only or universal rule here would never apply.
 */
export const UA_CSS = `
a[href], area[href] { color: rgb(0, 0, 238); text-decoration: underline; cursor: pointer; }
b, strong, th, h1, h2, h3, h4, h5, h6, optgroup { font-weight: bold; }
i, em, cite, var, dfn, address { font-style: italic; }
h1 { font-size: 2em; } h2 { font-size: 1.5em; } h3 { font-size: 1.17em; } h5 { font-size: 0.83em; } h6 { font-size: 0.67em; }
small { font-size: smaller; } big { font-size: larger; }
sub { vertical-align: sub; font-size: smaller; } sup { vertical-align: super; font-size: smaller; }
code, kbd, samp, tt, pre, listing, xmp, plaintext { font-family: monospace; }
pre, listing, xmp, plaintext { white-space: pre; }
textarea { white-space: pre-wrap; }
u, ins { text-decoration: underline; }
s, strike, del { text-decoration: line-through; }
mark { background-color: yellow; color: black; }
center, th, caption { text-align: center; }
table { box-sizing: border-box; border-spacing: 2px; border-collapse: separate; }
button, select, meter, progress { box-sizing: border-box; }
ol { list-style-type: decimal; } ul, menu, dir { list-style-type: disc; }
nobr { white-space: nowrap; }
colgroup[hidden], col[hidden], thead[hidden], tbody[hidden], tfoot[hidden], tr[hidden] { visibility: collapse; }
`;

/**
 * UA_CSS as [selector list, declarations] pairs, split on `}`, `{`, `;` and `:` instead of going
 * through the CSS parser: the sheet has no strings, comments, nesting or at-rules, and its values
 * are written already normalized (test/css/cascade.test.ts checks both against the parser).
 */
export function uaRules(): Array<[selector: string, block: DeclBlock]> {
  const rules: Array<[string, DeclBlock]> = [];
  for (const text of UA_CSS.split("}")) {
    const open = text.indexOf("{");
    if (open === -1) continue;
    const block = new DeclBlock();
    for (const decl of text.slice(open + 1).split(";")) {
      const colon = decl.indexOf(":");
      if (colon !== -1) block.put(decl.slice(0, colon).trim(), decl.slice(colon + 1).trim(), false);
    }
    rules.push([text.slice(0, open).trim(), block]);
  }
  return rules;
}

let uaIndex: RuleIndex | null = null;

/**
 * Built on the first cascade in each process, which is once per test file under Vitest's and
 * Jest's per-file workers. Going through the CSS parser cost ~1.7 ms per file in Base UI's
 * profiles, mostly compiling the tokenizer, parser and value normalizer on their first call,
 * which a test file that never parses a style sheet otherwise never runs.
 */
function uaRuleIndex(): RuleIndex {
  if (uaIndex !== null) return uaIndex;
  uaIndex = new RuleIndex(0);
  const b = new IndexBuilder(uaIndex, DEFAULT_MEDIA_ENV, null);
  for (const [selector, block] of uaRules()) b.add(compileSelectorList(selector), block, b.root);
  b.finish();
  return uaIndex;
}

// --- style records -----------------------------------------------------------------------------

export const PSEUDO_NONE = 0;
export const PSEUDO_BEFORE = 1;
export const PSEUDO_AFTER = 2;

const PENDING = "\0";

/** Expanded + cascade-only shorthands → longhands, merged so applyBlock does one lookup per declaration. */
const PENDING_LONGHANDS = pendingLonghandsMap();

/** Cascade result + memoized computed values for one element (or pseudo-element). */
export class StyleRecord {
  declare el: NodeImpl;
  declare pseudo: number;
  /** Winning cascaded value per property (author + inline + UA), null if none. */
  declare decls: Map<string, string> | null;
  /** UA cascaded values (for `revert`). */
  declare ua: Map<string, string> | null;
  /** Whether a UA !important display:none applies. */
  declare displayLocked: boolean;
  /** Memoized computed values. */
  declare computed: Map<string, string> | null;
  /** Lazily resolved own custom properties (`null` = invalid/initial). */
  declare custom: Map<string, CustomValue> | null;
  /** 32-bit bloom mask of `--*` custom property names present in `decls` (0 = none). */
  declare customMask: number;
  /** Computed display/visibility/pointer-events (hot for aria), "" = not computed yet. */
  declare display: string;
  declare visibility: string;
  declare pointerEvents: string;
  /** Depends on state that neither the version stamps nor `deps` cover: never reuse from cache. */
  declare volatile: boolean;
  /**
   * Volatile selector tests (:hover, :focus, :checked, ...) evaluated while matching this
   * element's rules, with their results (selectors/compile.ts StateDeps), or null. While they
   * still hold, the matched declarations are reused; computed values are recomputed.
   */
  declare deps: StateDeps | null;
  /**
   * A computed value was derived from another record (parent, originating element, root) that is
   * volatile, has `deps`, or itself has this flag: such values may change without a version
   * bump, so they are not kept across reuses. Set by `dependOn` when that record is read.
   */
  declare inheritsVolatile: boolean;
  declare before: StyleRecord | null;
  declare after: StyleRecord | null;
  /** Sorted valid custom names, computed on the first CSSOM enumeration. */
  declare customNames: readonly string[] | null;
  /** Tree root styles this element belongs to (null when disconnected). */
  declare root: RootStyles | null;

  constructor(el: NodeImpl, pseudo: number) {
    this.el = el;
    this.pseudo = pseudo;
    this.decls = null;
    this.ua = null;
    this.displayLocked = false;
    this.computed = null;
    this.custom = null;
    this.customMask = 0;
    this.display = "";
    this.visibility = "";
    this.pointerEvents = "";
    this.volatile = false;
    this.deps = null;
    this.inheritsVolatile = false;
    this.before = null;
    this.after = null;
    this.customNames = null;
    this.root = null;
  }
}

const inlineCache = new Map<string, DeclBlock>();

/** Declarations of an element's style attribute (live CSSStyleDeclaration when one exists). */
function inlineBlock(el: NodeImpl): DeclBlock | null {
  if ((el.flags & F_HAS_STYLE_ATTR) === 0) return null;
  const style = (el.node as Element)[$style];
  if (style !== null && style !== undefined) return style[$block];
  const text = attr(el, "style");
  if (text === null || text === "") return null;
  let b = inlineCache.get(text);
  if (b === undefined) {
    b = parseDeclBlock(text);
    if (inlineCache.size > 2000) inlineCache.clear();
    inlineCache.set(text, b);
  }
  return b;
}

/** Parent element for inheritance: the parent element, or the host for shadow-root children. */
export function inheritanceParent(el: NodeImpl): NodeImpl | null {
  const p = el.parent;
  if (p === null) return null;
  if (p.type === ELEMENT_NODE) return p;
  return shadowHostImpl(p);
}

/** Tree root styles of an element, and whether that tree is connected to a document. */
function rootOf(el: NodeImpl): RootStyles | null {
  const top = treeRoot(el);
  if (top.type === DOCUMENT_NODE || (top.flags & F_SHADOW_ROOT) !== 0) return rootStylesFor(top, false);
  return null;
}

/** Shadow root of a host element when that shadow tree has style sheets. */
function shadowStylesOf(el: NodeImpl): RootStyles | null {
  const sr = shadowRootImpl(el);
  return sr === null ? null : rootStylesFor(sr, false);
}

function hostOf(rs: RootStyles): NodeImpl | null {
  return shadowHostImpl(rs.root);
}

/**
 * Element the ancestor filter (selectors/filter.ts) was last built for in this computeRecord, or
 * null (cleared when the computation ends). Built lazily, once the element has more than
 * FILTER_AFTER candidate rules with ancestor hashes: for one or two such rules the matcher's own
 * ancestor walk is cheaper than building (or revalidating) the filter, which WebKit amortizes
 * over its tree walk and random-access getComputedStyle cannot.
 */
let filterFor: NodeImpl | null = null;
/** Ancestor hashes the filter holds for `filterFor` (selectors/filter.ts scratch storage). */
let filterHashes: number[] = [];
/** Candidate rules with ancestor hashes seen in this computeRecord. */
let hashedSeen = 0;
const FILTER_AFTER = 2;

function buildFilter(el: NodeImpl): void {
  filterHashes = buildAncestorFilter(el);
  filterFor = el;
  survivors = null;
  survivorsBuckets = null;
}

function resetFilter(): void {
  filterFor = null;
  survivors = null;
  survivorsBuckets = null;
}

class SurvivorList {
  declare checked: number;
  declare rules: IndexedRule[];
  constructor(checked: number, rules: IndexedRule[]) {
    this.checked = checked;
    this.rules = rules;
  }
}

/**
 * The rules of one bucket that pass the ancestor filter, for the children of one parent: every
 * child has the same ancestors, so siblings, and the same element recomputed after a mutation
 * elsewhere, skip rejecting the same rules again. Valid while the parent's ancestor hashes (the
 * filter's whole input) are unchanged; survivors are still matched in full. Stored on RuleBuckets
 * (one lazy WeakMap per RuleBuckets instead of one WeakMap per DOM parent) so discarding a rule
 * index drops its whole survivor cache and detached parents collect via the single WeakMap.
 */
class Survivors {
  declare hashes: number[];
  declare lists: Map<Bucket, SurvivorList>;
  constructor(hashes: number[]) {
    this.hashes = hashes;
    this.lists = new Map();
  }
}

/** Survivors of `filterFor`'s parent in `survivorsBuckets`, checked against its hashes in this computeRecord. */
let survivors: Survivors | null = null;
let survivorsBuckets: RuleBuckets | null = null;
/** Buckets with fewer rules the filter can reject are filtered rule by rule: a lookup costs more. */
const SURVIVORS_MIN = 16;

function sameHashes(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function filterSurvivors(buckets: RuleBuckets, bucket: Bucket, el: NodeImpl, parent: NodeImpl): IndexedRule[] {
  if (filterFor !== el) buildFilter(el);
  let s = survivors;
  if (s === null || survivorsBuckets !== buckets) {
    let byParent = buckets.survivors;
    if (byParent === null) buckets.survivors = byParent = new WeakMap();
    s = byParent.get(parent) ?? null;
    if (s === null || !sameHashes(s.hashes, filterHashes)) {
      s = new Survivors(filterHashes.slice());
      byParent.set(parent, s);
    }
    survivors = s;
    survivorsBuckets = buckets;
  }
  const rules = bucket.rules;
  const len = rules.length;
  let entry = s.lists.get(bucket);
  if (entry === undefined) {
    const out: IndexedRule[] = [];
    for (let i = 0; i < len; i++) {
      const r = rules[i];
      if (mayMatchAncestors(r.h0, r.h1, r.h2, r.h3)) out.push(r);
    }
    s.lists.set(bucket, new SurvivorList(len, out));
    return out;
  }
  // extendIndex only appends rules to an existing Bucket: incrementally filter newly added rules.
  if (entry.checked < len) {
    const out = entry.rules;
    for (let i = entry.checked; i < len; i++) {
      const r = rules[i];
      if (mayMatchAncestors(r.h0, r.h1, r.h2, r.h3)) out.push(r);
    }
    entry.checked = len;
  }
  return entry.rules;
}

function testRules(
  buckets: RuleBuckets,
  entry: IndexedRule | Bucket | undefined,
  el: NodeImpl,
  pseudo: string,
  opts: MatchOptions | undefined,
  filter: boolean,
  out: IndexedRule[],
  keyed = false,
): void {
  if (entry === undefined) return;
  const canTrivial = keyed && opts === undefined && pseudo === "";
  if (!(entry instanceof Bucket)) {
    if (canTrivial) {
      if (entry.sel.trivial) {
        out.push(entry);
        return;
      }
      const kf = entry.sel.keyedFn;
      if (kf !== null) {
        if (kf(el)) out.push(entry);
        return;
      }
    }
    if (filter && entry.h0 >= 0) {
      if (filterFor !== el && ++hashedSeen > FILTER_AFTER) buildFilter(el);
      if (filterFor === el && !mayMatchAncestors(entry.h0, entry.h1, entry.h2, entry.h3)) return;
    }
    if (
      opts === undefined ? matchesSelectorDirect(entry.sel, el, pseudo) : matchesSelector(entry.sel, el, pseudo, opts)
    )
      out.push(entry);
    return;
  }
  let list = entry.rules;
  if (filter && entry.hashed >= SURVIVORS_MIN && el.parent !== null) {
    list = filterSurvivors(buckets, entry, el, el.parent);
    filter = false;
  }
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (canTrivial) {
      if (r.sel.trivial) {
        out.push(r);
        continue;
      }
      const kf = r.sel.keyedFn;
      if (kf !== null) {
        if (kf(el)) out.push(r);
        continue;
      }
    }
    if (filter && r.h0 >= 0) {
      // WebKit SelectorFilter fast reject (https://github.com/WebKit/WebKit/blob/main/Source/WebCore/css/SelectorFilter.h).
      if (filterFor !== el && ++hashedSeen > FILTER_AFTER) buildFilter(el);
      if (filterFor === el && !mayMatchAncestors(r.h0, r.h1, r.h2, r.h3)) continue;
    }
    if (opts === undefined ? matchesSelectorDirect(r.sel, el, pseudo) : matchesSelector(r.sel, el, pseudo, opts))
      out.push(r);
  }
}

function collect(buckets: RuleBuckets, el: NodeImpl, pseudo: string, host: NodeImpl | null, out: IndexedRule[]): void {
  if (buckets.size === 0) return;
  const opts = host === null ? undefined : { shadowHost: host };
  const quirks = buckets.quirks;
  // Quirks mode matches ids and classes ASCII case-insensitively: the filter's exact hashes do not apply.
  const filter = !quirks;
  if (el.id !== "" && buckets.ids.size !== 0)
    testRules(buckets, buckets.ids.get(quirks ? asciiLowercase(el.id) : el.id), el, pseudo, opts, filter, out, true);
  if (buckets.classes.size !== 0 && el.attrs !== null) {
    const cls = classTokens(el);
    for (let i = 0; i < cls.length; i++)
      testRules(
        buckets,
        buckets.classes.get(quirks ? asciiLowercase(cls[i]) : cls[i]),
        el,
        pseudo,
        opts,
        filter,
        out,
        true,
      );
  }
  if (buckets.tags.size !== 0)
    testRules(
      buckets,
      buckets.tags.get((el.flags & F_HTML) !== 0 ? el.name : asciiLowercase(el.name)),
      el,
      pseudo,
      opts,
      filter,
      out,
    );
  testRules(buckets, buckets.universal, el, pseudo, opts, filter, out);
}

function bucketsFor(idx: RuleIndex, pseudo: number): RuleBuckets {
  return pseudo === PSEUDO_NONE ? idx.main : pseudo === PSEUDO_BEFORE ? idx.before : idx.after;
}

function applyBlock(map: Map<string, string>, block: DeclBlock, important: boolean): void {
  const imp = block.important;
  if (important && imp === null) return;
  const names = block.names;
  const values = block.values;
  const len = names.length;
  let pendingState = block.pendingState;
  if (pendingState === 0) {
    if (imp === null) {
      for (let i = 0; i < len; i++) map.set(names[i], values[i]);
    } else {
      for (let i = 0; i < len; i++) {
        if ((imp[i] === true) === important) map.set(names[i], values[i]);
      }
    }
    return;
  }
  let sawPending = false;
  for (let i = 0; i < len; i++) {
    const name = names[i];
    const longhands = name.charCodeAt(0) === 0x2d ? undefined : PENDING_LONGHANDS.get(name);
    if (longhands !== undefined) sawPending = true;
    if (imp !== null && (imp[i] === true) !== important) continue;
    if (longhands !== undefined) {
      // Unexpanded shorthand (var(), multi-layer, or a cascade-only shorthand such as
      // `outline`): record it under each longhand, resolved on read (resolvePending).
      const pending = PENDING + name + PENDING + values[i];
      for (let j = 0; j < longhands.length; j++) map.set(longhands[j], pending);
      map.set(name, values[i]);
      continue;
    }
    map.set(name, values[i]);
  }
  if (pendingState === -1) block.pendingState = sawPending ? 1 : 0;
}

/** 32-bit bloom bit for a `--*` custom property name; clusters prefixes like `--tw-*` into one bit. */
function customPropBit(name: string): number {
  const c2 = name.length > 2 ? name.charCodeAt(2) : 0;
  const c3 = name.length > 3 ? name.charCodeAt(3) : 0;
  return 1 << (((c2 * 31) ^ (c3 * 17)) & 31);
}

/** https://drafts.csswg.org/css-cascade-5/#cascade-sort over matched rules + inline style. */
function cascade(
  rec: StyleRecord,
  matched: IndexedRule[],
  hostMatched: IndexedRule[] | null,
  inline: DeclBlock | null,
  uaMatched: IndexedRule[] | null,
): void {
  let map: Map<string, string> | null = null;
  if (uaMatched !== null && uaMatched.length !== 0) {
    map = new Map();
    applyNormal(map, uaMatched);
    rec.ua = new Map(map);
  }
  // Shadow-host (:host) rules (context 0) lose to outer-tree rules (context 1) for normal
  // declarations, and win for important ones.
  let anyImportant = false;
  if (hostMatched !== null && hostMatched.length !== 0) anyImportant = applyNormal((map ??= new Map()), hostMatched);
  if (matched.length !== 0 && applyNormal((map ??= new Map()), matched)) anyImportant = true;
  if (inline !== null && inline.names.length !== 0) {
    map ??= new Map();
    applyBlock(map, inline, false);
  }
  if (anyImportant) {
    applyImportant(map!, matched);
    if (hostMatched !== null) applyImportant(map!, hostMatched);
  }
  if (inline !== null && inline.important !== null && inline.important.includes(true)) applyBlock(map!, inline, true);
  rec.decls = map;
  let mask = 0;
  if (map !== null) {
    for (const k of map.keys()) {
      if (k.charCodeAt(0) === 0x2d && k.charCodeAt(1) === 0x2d) mask |= customPropBit(k);
    }
  }
  rec.customMask = mask;
}

/** Applies `rules`' normal declarations in cascade order; returns whether any rule has an important one. */
function applyNormal(map: Map<string, string>, rules: IndexedRule[]): boolean {
  if (rules.length > 1) rules.sort(normalRuleOrder);
  let anyImportant = false;
  for (let i = 0; i < rules.length; i++) {
    const block = blockOf(rules[i]);
    applyBlock(map, block, false);
    if (!anyImportant && block.important !== null) anyImportant = block.important.includes(true);
  }
  return anyImportant;
}

/** Applies `rules`' important declarations in cascade order. */
function applyImportant(map: Map<string, string>, rules: IndexedRule[]): void {
  if (rules.length > 1) rules.sort(importantRuleOrder);
  for (let i = 0; i < rules.length; i++) applyBlock(map, blockOf(rules[i]), true);
}

function normalRuleOrder(a: IndexedRule, b: IndexedRule): number {
  return a.layer - b.layer || a.specificity - b.specificity || a.sheetIndex - b.sheetIndex || a.order - b.order;
}

/** Important declarations: earlier layers win (reversed). */
function importantRuleOrder(a: IndexedRule, b: IndexedRule): number {
  return b.layer - a.layer || a.specificity - b.specificity || a.sheetIndex - b.sheetIndex || a.order - b.order;
}

/** Author rules matching `el` (or its pseudo-element): its tree's sheets, then its own shadow tree's :host rules. */
function collectAuthor(
  el: NodeImpl,
  pseudo: number,
  rs: RootStyles | null,
  styleVersion: number,
  out: IndexedRule[],
): IndexedRule[] | null {
  const doc = el.doc;
  const pseudoName = pseudo === PSEUDO_NONE ? "" : pseudo === PSEUDO_BEFORE ? "before" : "after";
  if (rs !== null) {
    const idx = ruleIndexFor(rs, doc, styleVersion);
    if (idx !== null) collect(bucketsFor(idx, pseudo), el, pseudoName, hostOf(rs), out);
  }
  // The host's own shadow tree styles it (and its ::before/::after) through :host rules.
  const srs = shadowStylesOf(el);
  if (srs !== null) {
    const idx = ruleIndexFor(srs, doc, styleVersion);
    if (idx !== null) {
      const hostOut: IndexedRule[] = [];
      collect(bucketsFor(idx, pseudo), el, pseudoName, el, hostOut);
      if (hostOut.length !== 0) return hostOut;
    }
  }
  return null;
}

// --- revert-layer ----------------------------------------------------------------------------
//
// https://drafts.csswg.org/css-cascade-5/#revert-layer — "the cascaded value is rolled back to
// the earlier layer, so that the specified value is calculated as if no rules were specified in
// the current cascade layer—or between its normal and important levels in the cascade—for this
// property on this element." The cascade keeps only winners (StyleRecord.decls), so the losing
// declarations are not around: when a winner is `revert-layer` (and only then), the element's
// author rules are matched again and the winner search for that one property is re-run with the
// winner's layer excluded, repeating while the new winner is `revert-layer` too. Nothing on the
// common path changes; the result is memoized with the other computed values.
//
// A layer is identified by its context (outer tree vs the host's own shadow tree, which have
// separate layer orders) and its rank in that tree's layer order; the style attribute is a layer
// of its own (element-attached declarations: Issue 6743, revert-layer there does not revert author
// layers). With no author declaration left, the caller rolls back to the UA origin like `revert`
// ("If there are no lower-precedence declarations in the same cascade origin as the revert-layer
// value, the cascaded value will roll back to the previous origin").

/** Layer key of the style attribute. */
const INLINE_LAYER = -1;

function layerKey(context: number, rule: IndexedRule): number {
  return context * 0x100000 + rule.layer;
}

/** Winner bookkeeping for one property (`winnerIn`). */
let winValue: string | undefined = undefined;
let winLayer = 0;

/** The last declaration for `prop` in `block` at `important` (as applyBlock would leave it), recorded with `layer`. */
function winnerIn(block: DeclBlock, important: boolean, prop: string, layer: number): void {
  const names = block.names;
  for (let i = 0; i < names.length; i++) {
    if (block.isImportant(i) !== important) continue;
    const name = names[i];
    if (name === prop) {
      winValue = block.values[i];
      winLayer = layer;
    } else {
      const longhands = PENDING_LONGHANDS.get(name);
      if (longhands !== undefined && longhands.indexOf(prop) !== -1) {
        winValue = PENDING + name + PENDING + block.values[i];
        winLayer = layer;
      }
    }
  }
}

/** The declared value with pending shorthands resolved and var() substituted, for keyword checks. */
function effectiveValue(rec: StyleRecord, prop: string, v: string): string | null {
  if (v.charCodeAt(0) === 0) return isCustomPropertyName(prop) ? v : resolvePending(rec, prop, v);
  if (!isCustomPropertyName(prop) && containsVar(v)) {
    const r = substitute(v, (n) => customPropValue(rec, n));
    return r === null ? null : r.trim();
  }
  return v;
}

/**
 * The author cascaded value of `prop` once `revert-layer` rolled back every layer it names
 * (https://drafts.csswg.org/css-cascade-5/#revert-layer), or undefined when no author
 * declaration remains (the caller then reverts to the UA origin).
 */
/** `winnerIn` over rules from tree context `context` (0 shadow host, 1 outer tree), skipping excluded layers. */
function winnerInRules(
  rules: IndexedRule[] | null,
  context: number,
  important: boolean,
  prop: string,
  excluded: number[],
): void {
  if (rules === null) return;
  for (let i = 0; i < rules.length; i++) {
    const k = layerKey(context, rules[i]);
    if (excluded.indexOf(k) === -1) winnerIn(blockOf(rules[i]), important, prop, k);
  }
}

function revertLayerValue(rec: StyleRecord, prop: string): string | undefined {
  const el = rec.el;
  const matched: IndexedRule[] = [];
  resetFilter();
  hashedSeen = 0;
  const hostMatched = collectAuthor(el, rec.pseudo, rec.root, currentStyleVersion(el.doc), matched);
  resetFilter();
  matched.sort(normalRuleOrder);
  if (hostMatched !== null) hostMatched.sort(normalRuleOrder);
  const important = matched.slice().sort(importantRuleOrder);
  const hostImportant = hostMatched === null ? null : hostMatched.slice().sort(importantRuleOrder);
  const inline = rec.pseudo === PSEUDO_NONE ? inlineBlock(el) : null;
  const excluded: number[] = [];
  for (;;) {
    // https://drafts.csswg.org/css-cascade-5/#cascade-sort, restricted to one property.
    winValue = undefined;
    winLayer = 0;
    winnerInRules(hostMatched, 0, false, prop, excluded);
    winnerInRules(matched, 1, false, prop, excluded);
    if (inline !== null && excluded.indexOf(INLINE_LAYER) === -1) winnerIn(inline, false, prop, INLINE_LAYER);
    winnerInRules(important, 1, true, prop, excluded);
    winnerInRules(hostImportant, 0, true, prop, excluded);
    if (inline !== null && excluded.indexOf(INLINE_LAYER) === -1) winnerIn(inline, true, prop, INLINE_LAYER);
    const v = winValue as string | undefined;
    if (v === undefined) return undefined;
    const eff = effectiveValue(rec, prop, v);
    if (eff === null || eff.toLowerCase() !== "revert-layer") return v;
    excluded.push(winLayer);
  }
}

function computeRecord(el: NodeImpl, pseudo: number, styleVersion: number): StyleRecord {
  resetFilter();
  hashedSeen = 0;
  const rec = new StyleRecord(el, pseudo);
  const rs = rootOf(el);
  rec.root = rs;
  const matched: IndexedRule[] = [];
  const prevDeps = beginStateDeps();
  const hostMatched = collectAuthor(el, pseudo, rs, styleVersion, matched);
  const deps = endStateDeps(prevDeps);
  if (deps !== null) {
    // Keep only dependencies on the element and its ancestors (removing one of those removes the
    // element too), so a cached record never keeps a removed sibling or descendant alive.
    if (depsOnAncestors(deps, el)) rec.deps = deps;
    else rec.volatile = true;
  }
  let uaMatched: IndexedRule[] | null = null;
  if (pseudo === PSEUDO_NONE && el.ns === HTML_NS) {
    // Every rule in UA_CSS is keyed by tag name (no id, class, or universal rules).
    const uaMain = uaRuleIndex().main;
    const uaBucket = uaMain.tags.get((el.flags & F_HTML) !== 0 ? el.name : asciiLowercase(el.name));
    if (uaBucket !== undefined) {
      uaMatched = [];
      testRules(uaMain, uaBucket, el, "", undefined, true, uaMatched);
    }
  }
  const inline = pseudo === PSEUDO_NONE ? inlineBlock(el) : null;
  const idx = rs !== null ? rs.index : null;
  if (idx !== null && hostMatched === null && inline === null && matched.length !== 0) {
    const h = hashMatchedRules(matched, uaMatched);
    const mpc = idx.mpc;
    const hit = mpc?.get(h);
    if (hit !== undefined && sameRuleList(hit.rules, matched) && sameRuleList(hit.uaRules, uaMatched)) {
      rec.decls = hit.decls;
      rec.ua = hit.ua;
      rec.customMask = hit.customMask;
    } else {
      const keyRules = matched.slice();
      const keyUa = uaMatched !== null ? uaMatched.slice() : null;
      cascade(rec, matched, hostMatched, inline, uaMatched);
      const cache = mpc ?? (idx.mpc = new Map());
      if (cache.size < 512) cache.set(h, new MPCEntry(keyRules, keyUa, rec.decls, rec.ua, rec.customMask));
    }
  } else {
    cascade(rec, matched, hostMatched, inline, uaMatched);
  }
  if (pseudo === PSEUDO_NONE) {
    rec.displayLocked = uaDisplayImportant(el);
    // Popover showing state changes without a DOM mutation: never reuse the cached display.
    if (el.attrs !== null && attr(el, "popover") !== null) rec.volatile = true;
  }
  // Module state must not keep the element: through its document and window it would keep a
  // finished test file's whole realm alive in a reused worker.
  resetFilter();
  return rec;
}

function depsOnAncestors(deps: StateDeps, el: NodeImpl): boolean {
  if (!isInclusiveAncestor(deps.el0, el)) return false;
  const els = deps.els;
  if (els !== null) {
    for (let i = 0; i < els.length; i++) {
      if (!isInclusiveAncestor(els[i], el)) return false;
    }
  }
  return true;
}

/** A cached record whose matched declarations are still valid (version stamps checked by the caller). */
function reusable(rec: StyleRecord): boolean {
  if (rec.volatile) return false;
  if (rec.deps === null) {
    if (!rec.inheritsVolatile) return true;
  } else if (!stateDepsHold(rec.deps)) return false;
  // Same matched rules; computed values may inherit from ancestors whose volatile state changed,
  // so they are recomputed.
  rec.computed = null;
  rec.custom = null;
  rec.display = "";
  rec.visibility = "";
  rec.pointerEvents = "";
  rec.before = null;
  rec.after = null;
  rec.customNames = null;
  return true;
}

/** The (cached) style record of an element. */
export function styleRecord(el: NodeImpl): StyleRecord {
  const doc = el.doc;
  const sv = currentStyleVersion(doc);
  const c: NodeCache = nodeCache(el);
  const cached = c.style as StyleRecord | null;
  // Every mutation but the ones that cannot change a computed style (./style-deps.ts).
  const stamp = doc[$version] - doc[$benign];
  if (cached !== null && c.styleVersion === stamp && c.styleSheetVersion === sv && reusable(cached)) return cached;
  const rec = computeRecord(el, PSEUDO_NONE, sv);
  c.style = rec;
  // From here on attribute writes count the benign ones. The stamp was read before computing: a
  // cascade changes nothing in the document.
  noteStyleRecordCached();
  c.styleVersion = stamp;
  c.styleSheetVersion = sv;
  return rec;
}

function pseudoRecord(el: NodeImpl, pseudo: number): StyleRecord {
  const owner = styleRecord(el);
  const existing = pseudo === PSEUDO_BEFORE ? owner.before : owner.after;
  if (existing !== null && reusable(existing)) return existing;
  const rec = computeRecord(el, pseudo, el.doc[$styleVersion]);
  if (pseudo === PSEUDO_BEFORE) owner.before = rec;
  else owner.after = rec;
  return rec;
}

export function recordFor(el: NodeImpl, pseudo: number): StyleRecord {
  return pseudo === PSEUDO_NONE ? styleRecord(el) : pseudoRecord(el, pseudo);
}

// --- computed values -----------------------------------------------------------------------------

/** `src` is about to feed one of `rec`'s computed values: carry over its volatility (StyleRecord.inheritsVolatile). */
function dependOn(rec: StyleRecord, src: StyleRecord): void {
  if (src.volatile || src.deps !== null || src.inheritsVolatile) rec.inheritsVolatile = true;
}

function parentRecord(rec: StyleRecord): StyleRecord | null {
  const p = rec.pseudo === PSEUDO_NONE ? inheritanceParent(rec.el) : rec.el;
  return p === null ? null : styleRecord(p);
}

/** CSS-wide keywords are the only custom declarations whose cascaded text needs defaulting. */
function customDeclaration(rec: StyleRecord, name: string): string | undefined {
  const raw = rec.decls?.get(name);
  if (raw?.length === 12 && (raw.charCodeAt(0) | 32) === 114 && raw.toLowerCase() === "revert-layer")
    return revertLayerValue(rec, name);
  return raw;
}

/** Look up just this property's declaration, including inheritance. Literal leaf values need no map. */
function lookupCustom(rec: StyleRecord, name: string): CustomValue {
  if (!isCustomPropertyName(name)) return null;
  const bit = customPropBit(name);
  for (let cur: StyleRecord | null = rec; cur !== null; cur = parentRecord(cur)) {
    dependOn(rec, cur);
    if ((cur.customMask & bit) === 0) continue;
    const cached = cur.custom?.get(name);
    if (cached !== undefined) return cached;
    const raw = customDeclaration(cur, name);
    if (raw === undefined) continue;
    if (raw.length <= 7) {
      const first = raw.charCodeAt(0) | 32;
      if (first === 105 || first === 117 || first === 114) {
        const lower = raw.toLowerCase();
        if (lower === "initial") return null;
        if (lower === "inherit" || lower === "unset" || lower === "revert") continue;
      }
    }
    if (containsVar(raw)) return new CustomReference(cur, name, raw);
    if (cur.el.parent === cur.el.doc[$impl]) (cur.custom ??= new Map()).set(name, raw);
    return raw;
  }
  return null;
}

const SIMPLE_VAR = /^var\(--[a-z0-9_-]+\)$/i;

function variableReferences(value: string): string[] {
  const refs: string[] = [];
  const t = new CSSTokenizer(value);
  while (t.next() !== TK_EOF) {
    if (t.type !== TOK_FUNCTION || t.value.toLowerCase() !== "var") continue;
    let type = t.next();
    while (type === TK_WHITESPACE) type = t.next();
    if (type === TOK_IDENT && isCustomPropertyName(t.value)) refs.push(t.value);
  }
  return refs;
}

type CustomValue = string | null | CustomReference;

/** Only unresolved substitutions need a frame. Active frames live in the declaring record's
 * memo until their component finishes; ordinary CSS values can never equal a frame. */
class CustomReference {
  readonly owner: StyleRecord;
  readonly name: string;
  readonly raw: string;
  readonly refs: string[];
  readonly inputs: Map<string, CustomValue> | null;
  input: CustomValue = null;
  result: string | null = null;
  position = -1;
  next = 0;

  constructor(owner: StyleRecord, name: string, raw: string) {
    this.owner = owner;
    this.name = name;
    this.raw = raw;
    const simple = SIMPLE_VAR.test(raw);
    this.refs = simple ? [raw.slice(4, -1)] : variableReferences(raw);
    this.inputs = simple ? null : new Map();
  }

  resolved(input: CustomValue): string | null {
    if (!(input instanceof CustomReference)) return input;
    dependOn(this.owner, input.owner);
    return input.result;
  }

  finish(cyclic: boolean): void {
    if (!cyclic) {
      this.result =
        this.inputs === null
          ? this.resolved(this.input)
          : substituteTokens(this.raw, (name) => this.resolved(this.inputs!.get(name) ?? null));
    }
    this.owner.custom!.set(this.name, this.result);
  }
}

/**
 * https://drafts.csswg.org/css-variables-2/#cycles
 * Walk dependencies in postorder, including references in fallbacks. Each name is looked up on
 * the element declaring the reference, so inherited declarations resolve in their own context.
 * The path-based strongly connected components algorithm keeps candidate component roots on a
 * second stack. An edge to an active name merges all younger components into its component.
 */
function customPropValue(rec: StyleRecord, name: string): string | null {
  const first = lookupCustom(rec, name);
  if (!(first instanceof CustomReference)) return first;
  const members: CustomReference[] = [];
  const roots: number[] = [];
  const stack: CustomReference[] = [];
  function visit(ref: CustomReference): void {
    (ref.owner.custom ??= new Map()).set(ref.name, ref);
    ref.position = members.length;
    roots.push(ref.position);
    members.push(ref);
    stack.push(ref);
  }

  visit(first);
  while (stack.length !== 0) {
    const frame = stack[stack.length - 1];
    if (frame.next < frame.refs.length) {
      const key = frame.refs[frame.next++];
      const dep = lookupCustom(frame.owner, key);
      if (frame.inputs === null) frame.input = dep;
      else frame.inputs.set(key, dep);
      if (dep instanceof CustomReference) {
        if (dep.position === -1) visit(dep);
        else while (roots[roots.length - 1] > dep.position) roots.pop();
      }
      continue;
    }
    stack.pop();
    if (roots[roots.length - 1] !== frame.position) continue;
    roots.pop();
    const cyclic = members.length > frame.position + 1 || frame.refs.includes(frame.name);
    while (members.length > frame.position) members.pop()!.finish(cyclic);
  }
  dependOn(rec, first.owner);
  return first.result;
}

function substituteForRecord(rec: StyleRecord, value: string): string | null {
  if (SIMPLE_VAR.test(value)) return customPropValue(rec, value.slice(4, -1));
  return substituteTokens(value, (n) => customPropValue(rec, n));
}

/**
 * https://drafts.csswg.org/css-variables-2/#substitute-a-var — replaces var()/env() references.
 * Returns null when a reference is invalid (value becomes invalid at computed-value time).
 */
export function substitute(value: string, lookup: (name: string) => string | null): string | null {
  return SIMPLE_VAR.test(value) ? lookup(value.slice(4, -1)) : substituteTokens(value, lookup);
}

function substituteTokens(value: string, lookup: (name: string) => string | null): string | null {
  const t = new CSSTokenizer(value);
  let out = "";
  let last = 0;
  while (true) {
    const type = t.next();
    if (type === TK_EOF) break;
    if (type !== TOK_FUNCTION) continue;
    const fname = t.value.toLowerCase();
    if (fname !== "var" && fname !== "env") continue;
    const fnStart = t.start;
    const argStart = t.end;
    let varName: string | null = null;
    let argumentsSeen = 0;
    let depth = 1;
    let comma = -1;
    let argEnd = value.length;
    let end = value.length;
    while (depth > 0) {
      const inner = t.next();
      if (inner === TK_EOF) break;
      if (comma === -1 && inner !== TK_WHITESPACE && inner !== TK_COMMA && inner !== TK_RPAREN) {
        argumentsSeen++;
        if (inner === TOK_IDENT && isCustomPropertyName(t.value)) varName = t.value;
      }
      if (inner === TOK_FUNCTION || inner === TK_LPAREN || inner === TK_LBRACKET) depth++;
      else if (inner === TK_RPAREN || inner === TK_RBRACKET) {
        depth--;
        if (depth === 0) {
          argEnd = t.start;
          end = t.end;
        }
      } else if (inner === TK_COMMA && depth === 1 && comma === -1) comma = t.start;
    }
    const arg = comma === -1 ? argEnd : comma;
    const fallback = comma === -1 ? null : value.slice(comma + 1, argEnd).trim();
    let rep: string | null =
      fname === "env"
        ? envValue(value.slice(argStart, arg).trim())
        : argumentsSeen === 1 && varName !== null
          ? lookup(varName)
          : null;
    if (rep === null && fallback !== null) rep = containsVar(fallback) ? substitute(fallback, lookup) : fallback;
    if (rep === null) return null;
    out += value.slice(last, fnStart) + rep;
    last = end;
  }
  return out + value.slice(last);
}

function envValue(name: string): string | null {
  if (name.startsWith("safe-area-inset-") || name.startsWith("keyboard-inset-")) return "0px";
  return null;
}

/** Font sizes for absolute keywords (https://drafts.csswg.org/css-fonts-4/#absolute-size-mapping). */
const FONT_KEYWORDS: Record<string, number> = {
  "xx-small": 9,
  "x-small": 10,
  small: 13,
  medium: 16,
  large: 18,
  "x-large": 24,
  "xx-large": 32,
  "xxx-large": 48,
};

function px(n: number): string {
  return formatNumber(Math.round(n * 10000) / 10000) + "px";
}

function parentPx(rec: StyleRecord, prop: string, fallback: number): number {
  const p = parentRecord(rec);
  if (p === null) return fallback;
  const v = computedValueOf(p, prop);
  dependOn(rec, p);
  const n = parseFloat(v);
  return Number.isNaN(n) ? fallback : n;
}

function rootFontSize(rec: StyleRecord): number {
  const doc = rec.el.doc;
  const docImpl = doc[$impl];
  if (rec.el.parent === docImpl) return 16;
  const css = docCSS(doc);
  const stamp = doc[$version] - doc[$benign];
  const sv = currentStyleVersion(doc);
  if (css.rootFsStamp === stamp && css.rootFsStyleVersion === sv) return css.rootFsValue;
  let root: NodeImpl | null = null;
  for (let c = docImpl.first; c !== null; c = c.next) if (c.type === ELEMENT_NODE) root = c;
  if (root === null || root === rec.el) return 16;
  const rootRec = styleRecord(root);
  const val = parseFloat(computedValueOf(rootRec, "font-size")) || 16;
  dependOn(rec, rootRec);
  if (!rootRec.volatile && rootRec.deps === null && !rootRec.inheritsVolatile) {
    css.rootFsStamp = stamp;
    css.rootFsStyleVersion = sv;
    css.rootFsValue = val;
  }
  return val;
}

/** Length in px for a single dimension token, given font metrics (NaN for other relative units). */
function absLength(num: number, unit: string, em: number, rem: number): number {
  switch (unit) {
    case "em":
      return num * em;
    case "rem":
      return num * rem;
    case "ex":
    case "ch":
      return num * em * 0.5;
  }
  return absoluteLength(num, unit);
}

/** Parses a plain unsigned decimal (`0.875`, `14`, `1.5`) without invoking CSSTokenizer; NaN otherwise. */
function parseSimpleNonNegNumber(s: string, end: number): number {
  if (end <= 0) return Number.NaN;
  let dots = 0;
  let digits = 0;
  for (let i = 0; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x30 && c <= 0x39) digits++;
    else if (c === 0x2e && ++dots === 1) continue;
    else return Number.NaN;
  }
  return digits === 0 ? Number.NaN : Number(s.slice(0, end));
}

function computeFontSize(rec: StyleRecord, v: string): string {
  // Fast path for Tailwind/common font sizes (`0.875rem`, `1rem`, `14px`) without CSSTokenizer.
  const len = v.length;
  if (len >= 3) {
    const last = v.charCodeAt(len - 1);
    if (last === 0x6d && len >= 4 && v.charCodeAt(len - 2) === 0x65 && v.charCodeAt(len - 3) === 0x72) {
      const n = parseSimpleNonNegNumber(v, len - 3);
      if (!Number.isNaN(n)) return px(n * rootFontSize(rec));
    } else if (last === 0x78 && v.charCodeAt(len - 2) === 0x70) {
      const n = parseSimpleNonNegNumber(v, len - 2);
      if (!Number.isNaN(n)) return px(n);
    }
  }
  const comps = splitComponents(v);
  if (comps === null || comps.length !== 1) return v;
  const c = comps[0];
  if (c.type === TK_IDENT) {
    const k = FONT_KEYWORDS[c.lower];
    if (k !== undefined) return px(k);
    if (c.lower === "smaller") return px(parentPx(rec, "font-size", 16) / 1.2);
    if (c.lower === "larger") return px(parentPx(rec, "font-size", 16) * 1.2);
    return v;
  }
  if (c.type === TK_PERCENTAGE) return px((parentPx(rec, "font-size", 16) * c.num) / 100);
  if (c.type === TK_DIMENSION) {
    const unit = c.lower;
    const em = unit === "em" || unit === "ex" || unit === "ch" ? parentPx(rec, "font-size", 16) : 16;
    const rem = unit === "rem" ? rootFontSize(rec) : 16;
    const n = absLength(c.num, unit, em, rem);
    return Number.isNaN(n) ? v : px(n);
  }
  return v;
}

function computeFontWeight(rec: StyleRecord, v: string): string {
  switch (v) {
    case "normal":
      return "400";
    case "bold":
      return "700";
    case "bolder": {
      const p = parentPx(rec, "font-weight", 400);
      return p < 350 ? "400" : p < 550 ? "700" : p < 900 ? "900" : formatNumber(p);
    }
    case "lighter": {
      const p = parentPx(rec, "font-weight", 400);
      return p < 100 ? formatNumber(p) : p < 550 ? "100" : p < 750 ? "400" : "700";
    }
  }
  return v;
}

let computedColorMode: "specified" | "rgb" = "specified";

/**
 * "specified" (default): computed colors keep the author's specified serialization.
 * "rgb": spec behavior, colors resolve to rgb()/rgba(). Bumps nothing: call before reading styles.
 */
export function setComputedColorMode(mode: "specified" | "rgb"): void {
  computedColorMode = mode;
}

const LINE_WIDTH: Record<string, string> = { thin: "1px", medium: "3px", thick: "5px" };

function borderStyleFor(prop: string): string | null {
  switch (prop) {
    case "border-top-width":
      return "border-top-style";
    case "border-right-width":
      return "border-right-style";
    case "border-bottom-width":
      return "border-bottom-style";
    case "border-left-width":
      return "border-left-style";
    case "outline-width":
      return "outline-style";
    case "column-rule-width":
      return "column-rule-style";
    default:
      return null;
  }
}

/** Computed value from a specified value (https://drafts.csswg.org/css-cascade-5/#computed). */
function computeSpecified(rec: StyleRecord, prop: string, v: string): string {
  if (prop === "font-size") return computeFontSize(rec, v);
  if (prop === "font-weight") return computeFontWeight(rec, v);
  const styleProp = borderStyleFor(prop);
  if (styleProp !== null) {
    const style = computedValueOf(rec, styleProp);
    if (style === "none" || style === "hidden") return "0px";
    return LINE_WIDTH[v] ?? v;
  }
  if ((grammarFor(prop).types & G_COLOR) !== 0) {
    if (computedColorMode === "specified") {
      // Compat (docs/deviations.md): author colors keep their specified serialization like
      // jsdom <= 26 / happy-dom, so `toHaveStyle({ color: "red" })` keeps working. Only
      // `currentcolor` is resolved.
      if (v.length !== 12 || (v.charCodeAt(0) | 0x20) !== 0x63 || v.toLowerCase() !== "currentcolor") return v;
      if (prop !== "color") return computedValueOf(rec, "color");
      return inheritedValue(rec, "color");
    }
    if (prop === "color") {
      const lower = v.toLowerCase();
      if (lower === "currentcolor") {
        return inheritedValue(rec, "color");
      }
      return computeColor(v, "rgb(0, 0, 0)");
    }
    return computeColor(v, v.toLowerCase().indexOf("currentcolor") !== -1 ? computedValueOf(rec, "color") : "");
  }
  return v;
}

function initialValue(rec: StyleRecord, prop: string): string {
  if (prop === "display") return "inline";
  if (prop === "content" && rec.pseudo !== PSEUDO_NONE) return "none";
  const info = propertyInfo(prop);
  if (info === undefined || info.initial === "") return "";
  return computeSpecified(rec, prop, info.initial);
}

function inheritedValue(rec: StyleRecord, prop: string): string {
  const p = parentRecord(rec);
  if (p === null) return initialValue(rec, prop);
  const value = computedValueOf(p, prop);
  dependOn(rec, p);
  return value;
}

/** Resolves a pending (unexpanded) shorthand value to one longhand's specified value. */
function resolvePending(rec: StyleRecord, prop: string, pending: string): string | null {
  const sep = pending.indexOf(PENDING, 1);
  const shorthand = pending.slice(1, sep);
  let raw: string | null = pending.slice(sep + 1);
  if (containsVar(raw)) raw = substituteForRecord(rec, raw);
  if (raw === null) return null;
  const trimmed =
    raw.length > 0 && raw.charCodeAt(0) > 0x20 && raw.charCodeAt(raw.length - 1) > 0x20 ? raw : raw.trim();
  const c0 = trimmed.length > 0 ? trimmed.charCodeAt(0) | 0x20 : 0;
  if (trimmed.length <= 12 && (c0 === 0x69 || c0 === 0x75 || c0 === 0x72)) {
    const lower = trimmed.toLowerCase();
    if (isCSSWideKeyword(lower)) return lower;
  }
  const cascadeOnly = isCascadeOnlyShorthand(shorthand);
  const vals = cascadeOnly ? expandCascadeShorthand(shorthand, trimmed) : expandShorthand(shorthand, trimmed);
  if (vals === null || vals === MULTI_LAYER) return null;
  const i = cascadeLonghandsOf(shorthand)!.indexOf(prop);
  return i === -1 ? null : vals[i];
}

/** The computed value of `prop` for a record (memoized). */
export function computedValueOf(rec: StyleRecord, prop: string): string {
  // Visibility checks need only these fields, including when the value comes from a parent.
  // Keep them out of the general property map so a visibility check alone never creates it.
  if (prop === "display") return computeDisplay(rec);
  if (prop === "visibility") return (rec.visibility ||= cascadedToComputed(rec, prop, rec.decls?.get(prop)));
  if (prop === "pointer-events") return (rec.pointerEvents ||= cascadedToComputed(rec, prop, rec.decls?.get(prop)));
  if (isCustomPropertyName(prop)) return customPropValue(rec, prop) ?? "";
  let memo = rec.computed;
  if (memo !== null) {
    const m = memo.get(prop);
    if (m !== undefined) return m;
  }
  let result: string;
  const longhands = PENDING_LONGHANDS.get(prop);
  if (longhands !== undefined) {
    const vals: string[] = [];
    for (let i = 0; i < longhands.length; i++) vals.push(computedValueOf(rec, longhands[i]));
    // `background` serializes in its short (declared-style) form, as jsdom <= 26 and happy-dom
    // do: `toHaveStyle({background: "red"})` is a staple of suites written against them, and
    // browsers' long form ("rgb(255, 0, 0) none repeat scroll 0% 0% / auto ...") matches no
    // expectation anyone writes. docs/deviations.md (computed colors keep their author form too).
    result =
      vals.indexOf("") !== -1
        ? ""
        : isCascadeOnlyShorthand(prop)
          ? serializeCascadeShorthand(prop, vals)
          : serializeShorthand(prop, vals, prop !== "background");
  } else {
    result = cascadedToComputed(rec, prop, rec.decls?.get(prop));
  }
  if (memo === null) rec.computed = memo = new Map();
  memo.set(prop, result);
  return result;
}

function cascadedToComputed(rec: StyleRecord, prop: string, v: string | undefined): string {
  const info = propertyInfo(prop);
  const inherited = info !== undefined && info.inherited;
  if (v !== undefined && v.charCodeAt(0) === 0) {
    const r = resolvePending(rec, prop, v);
    v = r === null ? "unset" : r;
  } else if (v !== undefined && containsVar(v)) {
    const r = substituteForRecord(rec, v);
    // https://drafts.csswg.org/css-variables-2/#invalid-at-computed-value-time: a substituted
    // value the property's grammar rejects makes the declaration behave as `unset`.
    v =
      r === null || normalizeLonghand(prop, r) === null
        ? "unset"
        : r.length > 0 && r.charCodeAt(0) > 0x20 && r.charCodeAt(r.length - 1) > 0x20
          ? r
          : r.trim();
  }
  if (v === undefined) {
    if (prop === "direction" && rec.pseudo === PSEUDO_NONE) {
      const ua = uaDirection(rec.el);
      if (ua !== "") return ua;
    }
    return inherited ? inheritedValue(rec, prop) : initialValue(rec, prop);
  }
  switch (v) {
    case "inherit":
      return inheritedValue(rec, prop);
    case "initial":
      return initialValue(rec, prop);
    case "unset":
      return inherited ? inheritedValue(rec, prop) : initialValue(rec, prop);
    case "revert-layer": {
      // https://drafts.csswg.org/css-cascade-5/#revert-layer: the previous layer's value, else
      // the UA origin (below). The rolled-back value is never revert-layer itself.
      const prev = revertLayerValue(rec, prop);
      if (prev !== undefined) return cascadedToComputed(rec, prop, prev);
    }
    // falls through
    case "revert": {
      const ua = rec.ua?.get(prop);
      if (ua !== undefined && ua !== "revert" && ua !== "revert-layer") return cascadedToComputed(rec, prop, ua);
      return inherited ? inheritedValue(rec, prop) : initialValue(rec, prop);
    }
  }
  return computeSpecified(rec, prop, v);
}

/**
 * https://html.spec.whatwg.org/#bidi-rendering — `[dir]:dir(ltr), bdi:dir(ltr),
 * input[type=tel i]:dir(ltr) { direction: ltr }` and `[dir]:dir(rtl), bdi:dir(rtl) { direction:
 * rtl }`, evaluated when `direction` is read (no per-element rule matching); "" when no UA rule applies.
 */
function uaDirection(el: NodeImpl): string {
  if (el.ns !== HTML_NS) return "";
  if (attr(el, "dir") === null && el.tag !== T.bdi && !(el.tag === T.input && inputTypeName(el) === "tel")) return "";
  const d = directionality(el);
  if (d === 2) return el.tag === T.input && attr(el, "dir") === null ? "ltr" : "rtl";
  return "ltr";
}

/**
 * https://drafts.csswg.org/css-variables-2/#invalid-at-computed-value-time for `display`. A valid
 * result comes back normalized like a declared value, so `NONE` reads as `none`
 * (https://drafts.csswg.org/css-values-4/#keywords) and `inline flex` as `inline-flex`.
 */
function substituteDisplay(rec: StyleRecord, v: string): string {
  const r = substitute(v, (n) => customPropValue(rec, n));
  return (r === null ? null : normalizeLonghand("display", r)) ?? "unset";
}

function computeDisplay(rec: StyleRecord): string {
  if (rec.display !== "") return rec.display;
  let d: string;
  if (rec.displayLocked) d = "none";
  else {
    let v = rec.decls?.get("display");
    if (v !== undefined && containsVar(v)) v = substituteDisplay(rec, v);
    if (v === "revert-layer") {
      // https://drafts.csswg.org/css-cascade-5/#revert-layer (undefined: back to the UA origin).
      v = revertLayerValue(rec, "display");
      if (v !== undefined && containsVar(v)) v = substituteDisplay(rec, v);
    }
    const ua = rec.pseudo === PSEUDO_NONE ? uaDisplay(rec.el) : "inline";
    if (v === undefined || v === "revert" || v === "revert-layer") d = ua;
    else if (v === "inherit") d = inheritedValue(rec, "display");
    else if (v === "initial" || v === "unset") d = "inline";
    else d = v;
  }
  // Pseudo-elements of flex/grid containers are flex/grid items: blockify
  // (https://drafts.csswg.org/css-display-3/#blockify).
  if (rec.pseudo !== PSEUDO_NONE && d !== "none" && d !== "contents") {
    const ownerRec = styleRecord(rec.el);
    const owner = computeDisplay(ownerRec);
    dependOn(rec, ownerRec);
    if (owner === "flex" || owner === "inline-flex" || owner === "grid" || owner === "inline-grid") d = blockify(d);
  }
  rec.display = d;
  return d;
}

function blockify(d: string): string {
  switch (d) {
    case "inline":
    case "inline-block":
    case "run-in":
      return "block";
    case "inline-flex":
      return "flex";
    case "inline-grid":
      return "grid";
    case "inline-table":
      return "table";
    case "inline-list-item":
      return "list-item";
  }
  return d.startsWith("inline ") ? d.slice(7) : d;
}

// --- fast API ------------------------------------------------------------------------------------

/**
 * True when any style sheet with rules applies anywhere in the document, or any element has an
 * inline style. O(1) for documents without inline styles (per-document counter maintained by
 * nodes/attributes.ts); otherwise answered by a walk cached per (`_version`, `_styleVersion`).
 * Not exact after adoptNode() of styled elements into another document (counted in the old one).
 */
export function hasAuthorStyles(doc: Document): boolean {
  const css = existingDocCSS(doc);
  if (css !== null) {
    const sv = currentStyleVersion(doc);
    if (css.authorVersion === doc[$version] && css.authorStyleVersion === sv) return css.authorResult;
    let result = sheetsHaveRules(css.main);
    if (!result && css.shadows !== null) {
      const refs = css.shadows.refs;
      for (const ref of refs) {
        const rs = ref.deref();
        if (rs === undefined) refs.delete(ref);
        else if (sheetsHaveRules(rs)) result = true;
      }
    }
    if (!result && inlineStyleCount(doc) > 0) result = hasConnectedInlineStyle(doc);
    css.authorVersion = doc[$version];
    css.authorStyleVersion = sv;
    css.authorResult = result;
    return result;
  }
  if (inlineStyleCount(doc) === 0) return false;
  // Inline styles but no sheet state yet: create it so the answer is cached.
  return hasAuthorStyles(docCSSFor(doc));
}

function docCSSFor(doc: Document): Document {
  docCSS(doc);
  return doc;
}

function hasConnectedInlineStyle(doc: Document): boolean {
  const root = doc[$impl];
  for (let n = nextElementInTree(root, root); n !== null; n = nextElementInTree(n, root)) {
    if ((n.flags & F_HAS_STYLE_ATTR) !== 0) return true;
  }
  return false;
}

/** Whether any tree in this document has sheets. */
export function sheetsApplyTo(el: NodeImpl): boolean {
  const css = el.doc[$css] as DocCSS | null;
  if (css === null) return false;
  return (css.shadows !== null && css.shadows.refs.size !== 0) || css.main.hasSheets();
}

/** Fast path is valid: no sheets anywhere and no inline style on this element. */
function plain(el: NodeImpl): boolean {
  return (el.flags & F_HAS_STYLE_ATTR) === 0 && !sheetsApplyTo(el);
}

// These layout properties have no UA declarations and compute to their specified
// value. The cascade still resolves variables, CSS-wide keywords and pending shorthands.
const ALL_BIT = nameBit("all");

function inlineLayoutValue(el: NodeImpl, prop: string, initial: string): string | null {
  const block = inlineBlock(el);
  if (block === null) return initial;
  if ((block.plainMask & ALL_BIT) !== 0 && block.indexOf("all") !== -1) return null;
  return specifiedOrInitial(block, prop, initial);
}

function specifiedOrInitial(block: DeclBlock, prop: string, initial: string): string | null {
  const i = block.indexOf(prop);
  if (i === -1) return initial;
  const value = block.values[i];
  return isCSSWideKeyword(value) || containsVar(value) ? null : value;
}

const SIMPLE_DISPLAY = new Set([
  "none",
  "block",
  "inline",
  "inline-block",
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
  "table",
  "inline-table",
  "table-row",
  "table-cell",
  "contents",
  "flow-root",
  "list-item",
]);

function inDocumentTree(el: NodeImpl): boolean {
  return treeRoot(el).type === DOCUMENT_NODE;
}

function matchesHotRule(sel: CompiledSelector, el: NodeImpl, keyed: boolean): boolean {
  if (keyed) {
    if (sel.trivial) return true;
    if (sel.keyedFn !== null) return sel.keyedFn(el);
  }
  return matchesSelectorDirect(sel, el, "");
}

/** Stop at the first match for a presence check or the second distinct match for display. */
function matchHotBucket(
  entry: IndexedRule | Bucket | undefined,
  el: NodeImpl,
  keyed: boolean,
  hit: IndexedRule | null,
  filter: boolean,
  mode: "any" | "single",
): IndexedRule | null | undefined {
  if (entry === undefined) return hit;
  if (!(entry instanceof Bucket)) {
    if (!matchesHotRule(entry.sel, el, keyed)) return hit;
    return mode === "any" || (hit !== null && hit !== entry) ? undefined : entry;
  }
  const filtered = filter && entry.hashed > FILTER_AFTER;
  const rules = entry.rules;
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (filtered && r.h0 >= 0) {
      // A state selector can read a getter that computes another element's style.
      if (filterFor !== el) buildFilter(el);
      if (!mayMatchAncestors(r.h0, r.h1, r.h2, r.h3)) continue;
    }
    if (!matchesHotRule(r.sel, el, keyed)) continue;
    if (mode === "any" || (hit !== null && hit !== r)) return undefined;
    hit = r;
  }
  return hit;
}

/** null for no match, the unique display rule, or undefined to use the full cascade. */
function matchHotRules(buckets: RuleBuckets, el: NodeImpl, mode: "any" | "single"): IndexedRule | null | undefined {
  // All buckets for this element share one ancestor filter. Quirks mode folds ids and classes.
  try {
    let hit: IndexedRule | null | undefined = null;
    const quirks = buckets.quirks;
    if (el.id !== "" && buckets.ids.size !== 0) {
      hit = matchHotBucket(buckets.ids.get(quirks ? asciiLowercase(el.id) : el.id), el, true, hit, !quirks, mode);
      if (hit === undefined) return undefined;
    }
    if (buckets.classes.size !== 0 && el.attrs !== null) {
      const cls = classTokens(el);
      for (let i = 0; i < cls.length; i++) {
        const entry = buckets.classes.get(quirks ? asciiLowercase(cls[i]) : cls[i]);
        hit = matchHotBucket(entry, el, true, hit, !quirks, mode);
        if (hit === undefined) return undefined;
      }
    }
    if (buckets.tags.size !== 0) {
      const tag = (el.flags & F_HTML) !== 0 ? el.name : asciiLowercase(el.name);
      hit = matchHotBucket(buckets.tags.get(tag), el, false, hit, !quirks, mode);
      if (hit === undefined) return undefined;
    }
    if (buckets.universal.rules.length !== 0) {
      hit = matchHotBucket(buckets.universal, el, false, hit, !quirks, mode);
    }
    return hit;
  } finally {
    if (filterFor !== null) resetFilter();
  }
}

function bucketsMayMatch(buckets: RuleBuckets, el: NodeImpl): boolean {
  return matchHotRules(buckets, el, "any") !== null;
}

/** Computed `display` of the element (own value, not ancestors). */
export function computedDisplay(el: NodeImpl): string {
  if (plain(el)) return uaDisplay(el);
  if (!inlineDeclares(el, "display")) {
    const idx = mainRuleIndex(el);
    if (idx !== undefined) {
      if (idx === null || idx.displayBuckets === null) return uaDisplay(el);
      const match = matchHotRules(idx.displayBuckets, el, "single");
      if (match === null) return uaDisplay(el);
      if (match !== undefined && !uaDisplayImportant(el) && inDocumentTree(el)) {
        const block = blockOf(match);
        if (block.indexOf("all") === -1) {
          const di = block.indexOf("display");
          if (di !== -1 && SIMPLE_DISPLAY.has(block.values[di])) return block.values[di];
        }
      }
    }
  }
  return computeDisplay(styleRecord(el));
}

/** Computed `display` when author or inline styles could set it, else null (it is `uaDisplay(el)`). */
export function styledDisplay(el: NodeImpl): string | null {
  return plain(el) ? null : computeDisplay(styleRecord(el));
}

/** Single-tree main RuleIndex when no shadow sheets exist; undefined if shadow sheets exist; null if no sheets. */
function mainRuleIndex(el: NodeImpl): RuleIndex | null | undefined {
  const css = el.doc[$css] as DocCSS | null;
  if (css === null) return null;
  if (css.shadows !== null && css.shadows.refs.size !== 0) return undefined;
  // With no media conditions, resizing cannot change the candidates in an up-to-date index.
  const idx = css.main.index;
  if (
    idx !== null &&
    !idx.hasMediaQueries &&
    idx.styleVersion === el.doc[$styleVersion] &&
    idx.main.quirks === (el.doc[$mode] === "quirks")
  )
    return idx;
  return ruleIndexFor(css.main, el.doc);
}

/** A shadow sheet or any declaration in this group requires the full cascade. */
function sheetsDeclare(el: NodeImpl, mask: number): boolean {
  const idx = mainRuleIndex(el);
  return idx !== null && (idx === undefined || (idx.hotProps & mask) !== 0);
}

/** True when `el`'s inline style declares `prop` or `all`. */
function inlineDeclares(el: NodeImpl, prop: string): boolean {
  if ((el.flags & F_HAS_STYLE_ATTR) === 0) return false;
  const b = inlineBlock(el);
  if (b === null) return false;
  return b.indexOf(prop) !== -1 || b.indexOf("all") !== -1;
}

/** https://drafts.csswg.org/css-display-3/#valdef-display-none — own computed display is none. */
export function isDisplayNone(el: NodeImpl): boolean {
  if (!inlineDeclares(el, "display")) {
    const idx = mainRuleIndex(el);
    if (idx !== undefined) {
      if (idx === null) return uaDisplay(el) === "none";
      if (uaDisplay(el) === "none") {
        if (uaDisplayImportant(el)) return true;
      } else {
        const buckets = idx.displayNoneBuckets;
        if (buckets === null) return false;
        if (buckets.size === 1 && buckets.universal.rules.length === 1) {
          const sel = buckets.universal.rules[0].sel;
          if (!matchesSelectorDirect(sel, el, "")) return false;
        } else if (!bucketsMayMatch(buckets, el)) return false;
      }
    }
  }
  return computeDisplay(styleRecord(el)) === "none";
}

export const BOX_DISPLAY_NONE = 1;
export const BOX_POSITIONED = 2;
export const BOX_POSITION_FIXED = 4;

function positionBits(position: string): number {
  if (position === "static") return 0;
  return position === "fixed" ? BOX_POSITIONED | BOX_POSITION_FIXED : BOX_POSITIONED;
}

/** The same rule index covers the whole offsetParent walk unless a shadow sheet is present. */
export function sheetsAffectBoxFacts(el: NodeImpl): boolean {
  return sheetsDeclare(el, HOT_DISPLAY | HOT_LAYOUT);
}

/** Read display and position together, including the fixed-position check on the target. */
export function boxFacts(el: NodeImpl, sheets: boolean): number {
  if (!sheets) {
    if ((el.flags & F_HAS_STYLE_ATTR) === 0) return uaDisplay(el) === "none" ? BOX_DISPLAY_NONE : 0;
    const position = inlineLayoutValue(el, "position", "static");
    if (position !== null && !inlineDeclares(el, "display")) {
      return (uaDisplay(el) === "none" ? BOX_DISPLAY_NONE : 0) | positionBits(position);
    }
  }
  const rec = styleRecord(el);
  return (computeDisplay(rec) === "none" ? BOX_DISPLAY_NONE : 0) | positionBits(computedValueOf(rec, "position"));
}

/** The element or an ancestor (flat-tree-ish: through shadow hosts) is display:none. */
export function isDisplayNoneInclusive(el: NodeImpl): boolean {
  for (let n: NodeImpl | null = el; n !== null; n = inheritanceParent(n)) if (isDisplayNone(n)) return true;
  return false;
}

function inheritedKeyword(el: NodeImpl, prop: string, fallback: string): string {
  // Without author styles the value comes from the nearest styled ancestor, else it is the initial
  // value; with no sheet and no inline style in the document there is no such ancestor to find.
  if (plain(el)) {
    if (inlineStyleCount(el.doc) === 0) return fallback;
    let p = inheritanceParent(el);
    while (p !== null && plain(p)) p = inheritanceParent(p);
    if (p === null) return fallback;
    el = p;
  }
  return computedValueOf(styleRecord(el), prop);
}

/** Computed `visibility` (inherited): "visible" | "hidden" | "collapse". */
export function computedVisibility(el: NodeImpl): string {
  const idx = mainRuleIndex(el);
  if (idx !== undefined) {
    const visBuckets = idx === null ? null : idx.visibilityBuckets;
    const doc = el.doc;
    if (visBuckets === null && !doc[$tableCollapseTagSeen] && inlineStyleCount(doc) === 0) return "visible";
    const canMemo = visBuckets === null || !visBuckets.volatile;
    const ver = canMemo ? doc[$version] : -1;
    const sv = canMemo ? (idx === null ? doc[$styleVersion] : idx.styleVersion) : -1;
    if (canMemo && el.cache !== null) {
      const ec = el.cache as NodeCache;
      if ((ec.forQuery(ver, sv).queryFlags & Q_VISIBLE) !== 0) return "visible";
    }
    const hasInline = inlineStyleCount(doc) > 0;
    let stop: NodeImpl | null = null;
    for (let n: NodeImpl | null = el; n !== null; n = inheritanceParent(n)) {
      if (canMemo && n !== el && n.cache !== null) {
        const nc = n.cache as NodeCache;
        if ((nc.forQuery(ver, sv).queryFlags & Q_VISIBLE) !== 0) {
          stop = n;
          break;
        }
      }
      if (hasInline && (n.flags & F_HAS_STYLE_ATTR) !== 0 && inlineDeclares(n, "visibility")) {
        return computedValueOf(styleRecord(el), "visibility");
      }
      if (n.ns === HTML_NS && isTableCollapseTag(n.tag) && attr(n, "hidden") !== null) {
        return computedValueOf(styleRecord(el), "visibility");
      }
      if (visBuckets !== null && bucketsMayMatch(visBuckets, n)) {
        return computedValueOf(styleRecord(el), "visibility");
      }
    }
    if (canMemo) {
      for (let m: NodeImpl | null = el; m !== null && m !== stop; m = inheritanceParent(m)) {
        nodeCache(m).forQuery(ver, sv).queryFlags |= Q_VISIBLE;
      }
    }
    return "visible";
  }
  return inheritedKeyword(el, "visibility", "visible");
}

export function isVisibilityHidden(el: NodeImpl): boolean {
  const v = computedVisibility(el);
  return v === "hidden" || v === "collapse";
}

/** Computed `pointer-events` (inherited). */
export function pointerEvents(el: NodeImpl): string {
  const idx = mainRuleIndex(el);
  if (idx !== undefined) {
    const peBuckets = idx === null ? null : idx.pointerEventsBuckets;
    const doc = el.doc;
    const hasInline = inlineStyleCount(doc) > 0;
    if (peBuckets === null && !hasInline) return "auto";
    const canMemo = peBuckets === null || !peBuckets.volatile;
    const ver = canMemo ? doc[$version] : -1;
    const sv = canMemo ? (idx === null ? doc[$styleVersion] : idx.styleVersion) : -1;
    if (canMemo && el.cache !== null) {
      const ec = el.cache as NodeCache;
      if ((ec.forQuery(ver, sv).queryFlags & Q_POINTER_AUTO) !== 0) return "auto";
    }
    let stop: NodeImpl | null = null;
    for (let n: NodeImpl | null = el; n !== null; n = inheritanceParent(n)) {
      if (canMemo && n !== el && n.cache !== null) {
        const nc = n.cache as NodeCache;
        if ((nc.forQuery(ver, sv).queryFlags & Q_POINTER_AUTO) !== 0) {
          stop = n;
          break;
        }
      }
      if (hasInline && (n.flags & F_HAS_STYLE_ATTR) !== 0 && inlineDeclares(n, "pointer-events")) {
        return computedValueOf(styleRecord(el), "pointer-events");
      }
      if (peBuckets !== null && bucketsMayMatch(peBuckets, n)) {
        return computedValueOf(styleRecord(el), "pointer-events");
      }
    }
    if (canMemo) {
      for (let m: NodeImpl | null = el; m !== null && m !== stop; m = inheritanceParent(m)) {
        nodeCache(m).forQuery(ver, sv).queryFlags |= Q_POINTER_AUTO;
      }
    }
    return "auto";
  }
  return inheritedKeyword(el, "pointer-events", "auto");
}

export function pointerEventsNone(el: NodeImpl): boolean {
  return pointerEvents(el) === "none";
}

// Properties that appear in UA_CSS (or their expanded longhands): unstyled HTML elements may have
// tag-specific UA values, so plainComputedValue falls back to StyleRecord for these.
const UA_STYLED_PROPS = new Set([
  "color",
  "text-decoration",
  "text-decoration-line",
  "text-decoration-color",
  "text-decoration-style",
  "text-decoration-thickness",
  "cursor",
  "font-weight",
  "font-style",
  "font-size",
  "vertical-align",
  "font-family",
  "white-space",
  "background-color",
  "text-align",
  "box-sizing",
  "border-spacing",
  "border-collapse",
  "list-style-type",
  "visibility",
]);

/** No sheet declares direction. Inline direction can still override the UA. `all` excludes it. */
function inlineDirection(el: NodeImpl): string {
  for (let n: NodeImpl | null = el; n !== null; n = inheritanceParent(n)) {
    const block = inlineBlock(n);
    if (block !== null && block.indexOf("direction") !== -1) return computedValueOf(styleRecord(n), "direction");
    const d = uaDirection(n);
    if (d !== "") return d;
  }
  return "ltr";
}

const OVERFLOW_FAMILY = shorthandFamily("overflow-x");
const OVERFLOW_PENDING = nameBit("overflow") | ALL_BIT;
const MARGIN_FAMILY = shorthandFamily("margin-top");
const MARGIN_PENDING = nameBit("margin") | ALL_BIT;

function inlineOverflow(el: NodeImpl, prop: string): string | null {
  const block = inlineBlock(el);
  if (block === null) return "visible";
  if ((block.plainMask & OVERFLOW_PENDING) !== 0 && (block.indexOf("overflow") !== -1 || block.indexOf("all") !== -1))
    return null;
  if ((block.families & OVERFLOW_FAMILY) === 0) return "visible";
  if (prop !== "overflow") return specifiedOrInitial(block, prop, "visible");
  const x = specifiedOrInitial(block, "overflow-x", "visible");
  const y = specifiedOrInitial(block, "overflow-y", "visible");
  if (x === null || y === null) return null;
  return x === y ? x : x + " " + y;
}

function inlineMargin(el: NodeImpl, prop: string): string | null {
  const block = inlineBlock(el);
  if (block === null) return "0px";
  if ((block.plainMask & MARGIN_PENDING) !== 0 && (block.indexOf("margin") !== -1 || block.indexOf("all") !== -1))
    return null;
  if ((block.families & MARGIN_FAMILY) === 0) return "0px";
  return specifiedOrInitial(block, prop, "0px");
}

function pseudoKind(pseudo: string | null | undefined): number {
  if (pseudo === undefined || pseudo === null || pseudo === "") return PSEUDO_NONE;
  const p = pseudo.toLowerCase();
  if (p === "::before" || p === ":before") return PSEUDO_BEFORE;
  if (p === "::after" || p === ":after") return PSEUDO_AFTER;
  return -1;
}

/**
 * computedValue for a name that is already canonical: lowercase, a legacy alias resolved
 * (canonicalPropertyName), or a custom property as written. The computed declaration's named
 * getters (CSSStyleDeclaration.ts installAccessors) resolve their property once, when installed.
 */
export function computedValueCanonical(el: NodeImpl, prop: string, pseudo?: string | null): string {
  const kind = pseudoKind(pseudo);
  if (kind === -1) return "";
  if (kind === PSEUDO_NONE) {
    let value: string | null = null;
    switch (prop) {
      case "display":
        return computedDisplay(el);
      case "visibility":
        return computedVisibility(el);
      case "pointer-events":
        return pointerEvents(el);
      case "direction":
        if (!sheetsDeclare(el, HOT_DIRECTION)) return inlineDirection(el);
        break;
      case "opacity": {
        if (inlineDeclares(el, prop)) break;
        const idx = mainRuleIndex(el);
        if (
          idx !== undefined &&
          (idx === null || idx.opacityBuckets === null || !bucketsMayMatch(idx.opacityBuckets, el))
        )
          return "1";
        break;
      }
      // These layout properties neither inherit nor have UA rules. When sheets cannot
      // set them, check the inline block before falling back to the cascade.
      case "content-visibility":
        if (!sheetsDeclare(el, HOT_CONTENT_VISIBILITY)) value = inlineLayoutValue(el, prop, "visible");
        break;
      case "overflow":
      case "overflow-x":
      case "overflow-y":
        if (!sheetsDeclare(el, HOT_OVERFLOW)) value = inlineOverflow(el, prop);
        break;
      case "margin-top":
      case "margin-right":
      case "margin-bottom":
      case "margin-left":
        if (!sheetsDeclare(el, HOT_MARGIN)) value = inlineMargin(el, prop);
        break;
      case "width":
      case "height":
      case "scrollbar-gutter":
        if (!sheetsDeclare(el, HOT_LAYOUT)) value = inlineLayoutValue(el, prop, "auto");
        break;
      case "position":
        if (!sheetsDeclare(el, HOT_LAYOUT)) value = inlineLayoutValue(el, prop, "static");
        break;
      case "will-change":
      case "transform":
      case "translate":
      case "scale":
      case "rotate":
      case "perspective":
      case "backdrop-filter":
      case "filter":
      case "contain":
        if (!sheetsDeclare(el, HOT_CONTAINING_BLOCK)) {
          value = inlineLayoutValue(el, prop, prop === "will-change" ? "auto" : "none");
        }
        break;
      default:
        if (plain(el)) value = plainValue(el, prop);
    }
    if (value !== null) return value;
  }
  return computedValueOf(recordFor(el, kind), prop);
}

/** Null requests the full cascade. Inherited values can skip every unstyled ancestor. */
function plainValue(el: NodeImpl, prop: string): string | null {
  if (borderStyleFor(prop) !== null) return "0px";
  if (isCustomPropertyName(prop)) return styledAncestorValue(el, prop) ?? "";
  if (PENDING_LONGHANDS.has(prop) || UA_STYLED_PROPS.has(prop)) return null;
  const info = propertyInfo(prop);
  if (info === undefined) return "";
  if (info.inherited) {
    const inherited = styledAncestorValue(el, prop);
    if (inherited !== null) return inherited;
  }
  if (info.initial === "" || (grammarFor(prop).types & G_COLOR) === 0) return info.initial;
  if (asciiLowercase(info.initial) === "currentcolor") return null;
  return computedColorMode === "specified" ? info.initial : computeColor(info.initial, "");
}

function styledAncestorValue(el: NodeImpl, prop: string): string | null {
  if (inlineStyleCount(el.doc) === 0) return null;
  let p = inheritanceParent(el);
  while (p !== null && plain(p)) p = inheritanceParent(p);
  return p === null ? null : computedValueOf(styleRecord(p), prop);
}

/** Computed value of `property` for an element (or its ::before/::after). "" for unknown pseudo-elements. */
export function computedValue(el: NodeImpl, property: string, pseudo?: string | null): string {
  const prop = isCustomPropertyName(property) ? property : canonicalPropertyName(asciiLowercase(property));
  return computedValueCanonical(el, prop, pseudo);
}

/** Names of the computed custom properties of an element (for computed-style enumeration). */
export function customPropertyNames(el: NodeImpl, pseudo: string | null): readonly string[] {
  const kind = pseudoKind(pseudo);
  if (kind === -1 || (plain(el) && inlineStyleCount(el.doc) === 0)) return EMPTY_NAMES;
  const rec = recordFor(el, kind);
  if (rec.customNames !== null) return rec.customNames;
  const seen = new Set<string>();
  for (let cur: StyleRecord | null = rec; cur !== null; cur = parentRecord(cur)) {
    dependOn(rec, cur);
    const decls = cur.decls;
    if (decls !== null) {
      for (const k of decls.keys()) if (isCustomPropertyName(k)) seen.add(k);
    }
  }
  if (seen.size === 0) return (rec.customNames = EMPTY_NAMES);
  const out: string[] = [];
  for (const k of seen) if (customPropValue(rec, k) !== null) out.push(k);
  return (rec.customNames = out.length === 0 ? EMPTY_NAMES : out.sort());
}

const EMPTY_NAMES: string[] = [];

/**
 * Text generated by `content` on ::before / ::after (strings and attr() concatenated), or ""
 * when the pseudo-element has no content. https://drafts.csswg.org/css-content-3/#content-property
 */
export function pseudoContent(el: NodeImpl, pseudo: "::before" | "::after"): string {
  if (!sheetsApplyTo(el)) return "";
  const kind = pseudoKind(pseudo);
  if (kind <= 0) return "";
  const rs = rootOf(el);
  if (rs === null) return "";
  const idx = ruleIndexFor(rs, el.doc);
  if (idx === null || bucketsFor(idx, kind).size === 0) return "";
  const v = computedValueOf(recordFor(el, kind), "content");
  return contentText(el, v);
}

/** Extracts the text of a computed `content` value. */
export function contentText(el: NodeImpl, v: string): string {
  if (v === "" || v === "none" || v === "normal") return "";
  const comps = splitComponents(v);
  if (comps === null) return "";
  let out = "";
  for (const c of comps) {
    if (c.type === COMP_SPACE) continue;
    if (c.type === TK_DELIM && c.value === "/") break; // alt text follows "/"
    if (c.type === TK_STRING) out += c.value;
    else if (c.type === TK_FUNCTION && c.lower === "attr") {
      const name = c.text.slice(5, -1).trim().split(/\s|,/)[0];
      out += attr(el, asciiLowercase(name)) ?? "";
    }
  }
  return out;
}
