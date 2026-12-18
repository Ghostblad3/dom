// CSS Object Model: style sheets, rules and lists.
// https://drafts.csswg.org/cssom/#css-object-model
// https://drafts.csswg.org/css-conditional-3/#the-cssmediarule-interface
// https://drafts.csswg.org/css-cascade-5/#layer-apis
// https://drafts.csswg.org/css-animations-1/#interface-csskeyframesrule
// https://drafts.csswg.org/css-nesting-1/#cssom
//
// Every mutation (insertRule/deleteRule, replace, media/disabled changes, rule.style edits,
// selectorText) bumps the owning document's `_styleVersion`, which invalidates every cached
// computed style and the rule index. The index is rebuilt, except over rules appended to the end
// of a sheet (`_inserted` leaves `$rebuildVersion`), which extendIndex in css/cascade.ts adds.

import type { Document } from "../nodes/Document.ts";
import type { Element } from "../nodes/Element.ts";
import {
  parseDeclarationList,
  parseRule,
  parseStylesheetClean,
  rawDecls,
  RULE_AT,
  RULE_DECLS,
  RULE_QUALIFIED,
  type RawDecl,
  type RawRule,
} from "./parser.ts";
import { DeclBlock } from "./declarations.ts";
import { cssPropertyToIDLAttribute, isCustomPropertyName } from "./properties.ts";
import { longhandsOf } from "./shorthands.ts";
import { asciiLowercase } from "../nodes/attributes.ts";
import { isAbsoluteColorKeyword, normalizeColor } from "./colors.ts";
import { CSSStyleDeclaration, type DeclarationOwnerRule } from "./CSSStyleDeclaration.ts";
import { evaluateMediaQueryList, type MediaQuery, parseMediaQueryList, serializeMediaQueryList } from "./media.ts";
import { mediaEnvironment } from "../window/media.ts";
import {
  compileSelectorList,
  selectorBatch,
  serializeSelector,
  type CompiledSelectorList,
  type CompileOptions,
} from "../selectors/internal.ts";
import { serializeIdentifier, serializeString } from "../selectors/serialize.ts";
import { containsNesting, resolveNested, splitSelectorList } from "./selector-info.ts";
import {
  type Comp,
  isCSSWideKeyword,
  lengthComp,
  serializeComponents,
  serializeUrl,
  splitComponents,
  TK_COMMA,
  TK_DIMENSION,
  TK_FUNCTION,
  TK_IDENT,
  TK_NUMBER,
  TK_STRING,
  TK_URL,
  COMP_SPACE,
} from "./values.ts";
import { discardSheetRuleIndexes, sheetChanged } from "./stylesheets.ts";
import { evaluateSupportsCondition } from "./supports.ts";
import { currentWindowOrNull } from "../window/current.ts";
import { argumentsRequired, exposeConstants } from "../webidl-runtime.ts";
import {
  $block,
  $blockParsed,
  $blockText,
  $cleanEnd,
  $compiled,
  $compiledFor,
  $condition,
  $constructed,
  $defaultNamespace,
  $disabled,
  $disallowModification,
  $doc,
  $exposed,
  $href,
  $impl,
  $indexed,
  $keyText,
  $layerName,
  $list,
  $matches,
  $media,
  $name,
  $names,
  $namespaces,
  $owner,
  $ownerNode,
  $ownerRule,
  $parent,
  $prefix,
  $prelude,
  $queries,
  $window,
  $rebuildVersion,
  $rules,
  $selector,
  $sheet,
  $sheets,
  $style,
  $supportsText,
  $title,
  $uri,
  $version,
} from "../keys.ts";

// --- lists -------------------------------------------------------------------------------------

/** https://drafts.csswg.org/cssom/#the-cssrulelist-interface — live view over a rule array. */
export class CSSRuleList {
  declare [$rules]: CSSRule[];
  declare [$indexed]: number;

  constructor(rules: CSSRule[]) {
    this[$rules] = rules;
    this[$indexed] = 0;
    this._sync();
  }

  /** @internal Swap the backing array (replaceSync). */
  _setRules(rules: CSSRule[]): void {
    this[$rules] = rules;
    this._sync();
  }

  /**
   * @internal Re-sync own indexed properties after the backing array changed from index `from`
   * on: emotion appends every rule through `insertRule(rule, sheet.cssRules.length)`, and
   * re-syncing from 0 made a sheet of n rules cost O(n²).
   */
  _sync(from = 0): void {
    const self = this as unknown as Record<number, CSSRule>;
    const rules = this[$rules];
    for (let i = from; i < rules.length; i++) self[i] = rules[i];
    for (let i = rules.length; i < this[$indexed]; i++) delete self[i];
    this[$indexed] = rules.length;
  }

  get length(): number {
    return this[$rules].length;
  }

  item(index: number): CSSRule | null {
    return this[$rules][index >>> 0] ?? null;
  }

  *[Symbol.iterator](): IterableIterator<CSSRule> {
    yield* this[$rules];
  }

  get [Symbol.toStringTag](): string {
    return "CSSRuleList";
  }
}

/** https://drafts.csswg.org/cssom/#the-medialist-interface */
export class MediaList {
  declare [$queries]: MediaQuery[];
  declare [$owner]: { _changed(): void } | null;
  declare [$indexed]: number;

  constructor(text: string, owner: { _changed(): void } | null) {
    this[$queries] = text === "" ? [] : parseMediaQueryList(text);
    this[$owner] = owner;
    this[$indexed] = 0;
    this._sync();
  }

  _sync(): void {
    const self = this as unknown as Record<number, string>;
    const q = this[$queries];
    for (let i = 0; i < q.length; i++) self[i] = q[i].text;
    for (let i = q.length; i < this[$indexed]; i++) delete self[i];
    this[$indexed] = q.length;
  }

  get mediaText(): string {
    return serializeMediaQueryList(this[$queries]);
  }

  set mediaText(text: string) {
    const t = text === null ? "" : String(text);
    this[$queries] = t === "" ? [] : parseMediaQueryList(t).slice();
    this._sync();
    this[$owner]?._changed();
  }

  get length(): number {
    return this[$queries].length;
  }

  item(index: number): string | null {
    return this[$queries][index >>> 0]?.text ?? null;
  }

  /** https://drafts.csswg.org/cssom/#dom-medialist-appendmedium */
  appendMedium(medium: string): void {
    const q = parseMediaQueryList(String(medium));
    if (q.length !== 1) return;
    for (const existing of this[$queries]) if (existing.text === q[0].text) return;
    this[$queries] = [...this[$queries], q[0]];
    this._sync();
    this[$owner]?._changed();
  }

  /** https://drafts.csswg.org/cssom/#dom-medialist-deletemedium */
  deleteMedium(medium: string): void {
    if (arguments.length === 0) argumentsRequired("deleteMedium", "MediaList", 1, 0);
    const q = parseMediaQueryList(String(medium));
    if (q.length !== 1) return;
    const before = this[$queries].length;
    this[$queries] = this[$queries].filter((x) => x.text !== q[0].text);
    if (this[$queries].length === before)
      throw new DOMException(
        "Failed to execute 'deleteMedium' on 'MediaList': Failed to delete the medium.",
        "NotFoundError",
      );
    this._sync();
    this[$owner]?._changed();
  }

  toString(): string {
    return this.mediaText;
  }

  *[Symbol.iterator](): IterableIterator<string> {
    for (const q of this[$queries]) yield q.text;
  }

  get [Symbol.toStringTag](): string {
    return "MediaList";
  }
}

/** https://drafts.csswg.org/cssom/#the-stylesheetlist-interface — kept in sync by stylesheets.ts. */
export class StyleSheetList {
  declare [$sheets]: CSSStyleSheet[];
  declare [$indexed]: number;

  constructor() {
    this[$sheets] = [];
    this[$indexed] = 0;
  }

  /** @internal */
  _set(sheets: CSSStyleSheet[]): void {
    this[$sheets] = sheets;
    const self = this as unknown as Record<number, CSSStyleSheet>;
    for (let i = 0; i < sheets.length; i++) self[i] = sheets[i];
    for (let i = sheets.length; i < this[$indexed]; i++) delete self[i];
    this[$indexed] = sheets.length;
  }

  get length(): number {
    return this[$sheets].length;
  }

  item(index: number): CSSStyleSheet | null {
    return this[$sheets][index >>> 0] ?? null;
  }

  *[Symbol.iterator](): IterableIterator<CSSStyleSheet> {
    yield* this[$sheets];
  }

  get [Symbol.toStringTag](): string {
    return "StyleSheetList";
  }
}

// --- style sheets ------------------------------------------------------------------------------

/** https://drafts.csswg.org/cssom/#the-stylesheet-interface */
export class StyleSheet {
  declare [$ownerNode]: Element | null;
  declare [$media]: MediaList;
  declare [$disabled]: boolean;
  declare [$title]: string | null;
  declare [$href]: string | null;

  constructor(ownerNode: Element | null, media: string, title: string | null, href: string | null) {
    this[$ownerNode] = ownerNode;
    this[$media] = new MediaList(media, this as unknown as { _changed(): void });
    this[$disabled] = false;
    this[$title] = title;
    this[$href] = href;
  }

  _changed(): void {}

  get type(): string {
    return "text/css";
  }

  get href(): string | null {
    return this[$href];
  }

  get ownerNode(): Element | null {
    return this[$ownerNode];
  }

  get parentStyleSheet(): CSSStyleSheet | null {
    return null;
  }

  /**
   * https://drafts.csswg.org/cssom/#dom-stylesheet-title — the owner's non-empty title
   * attribute (an empty title is null). Read live: changing `title` on a <style>/<link>
   * re-creates the sheet with the new title in browsers.
   */
  get title(): string | null {
    const owner = this[$ownerNode] as { getAttribute(n: string): string | null } | null;
    const t = owner !== null ? owner.getAttribute("title") : this[$title];
    return t === "" ? null : t;
  }

  get media(): MediaList {
    return this[$media];
  }

  set media(text: string) {
    this[$media].mediaText = String(text);
  }

  get disabled(): boolean {
    return this[$disabled];
  }

  set disabled(value: boolean) {
    const v = !!value;
    if (v === this[$disabled]) return;
    this[$disabled] = v;
    this._changed();
  }
}

export interface CSSStyleSheetInit {
  baseURL?: string;
  media?: string | MediaList;
  disabled?: boolean;
}

function syntaxError(method: string, iface: string, rule: string): DOMException {
  return new DOMException(
    `Failed to execute '${method}' on '${iface}': Failed to parse the rule '${rule}'.`,
    "SyntaxError",
  );
}

/**
 * https://drafts.csswg.org/cssom/#insert-a-css-rule step 2 / https://drafts.csswg.org/cssom/#remove-a-css-rule
 * step 2: `index` (an unsigned long) must be at most the list's length to insert, length - 1 to remove.
 * The length is read after converting `index`, whose valueOf() can change the list.
 */
function ruleIndex(index: number, rules: readonly unknown[], remove: boolean, method: string, iface: string): number {
  const i = index >>> 0;
  const max = remove ? rules.length - 1 : rules.length;
  if (i > max)
    throw new DOMException(
      `Failed to execute '${method}' on '${iface}': The index provided (${i}) is larger than the maximum index (${Math.max(0, max)}).`,
      "IndexSizeError",
    );
  return i;
}

/** https://drafts.csswg.org/cssom/#concept-css-style-sheet-disallow-modification-flag */
function checkModifiable(sheet: CSSStyleSheet, method: string): void {
  if (sheet[$disallowModification])
    throw new DOMException(
      `Failed to execute '${method}' on 'CSSStyleSheet': Cannot modify a sheet while it is being replaced.`,
      "NotAllowedError",
    );
}

/** https://drafts.csswg.org/cssom/#the-cssstylesheet-interface */
export class CSSStyleSheet extends StyleSheet {
  declare [$rules]: CSSRule[];
  declare [$list]: CSSRuleList | null;
  /** Document whose style version this sheet bumps (owner node's document, or the constructor document). */
  declare [$doc]: Document | null;
  /** https://drafts.csswg.org/cssom/#concept-css-style-sheet-constructed-flag */
  declare [$constructed]: boolean;
  /** https://drafts.csswg.org/cssom/#concept-css-style-sheet-disallow-modification-flag */
  declare [$disallowModification]: boolean;
  declare [$ownerRule]: CSSImportRule | null;
  /** @namespace declarations (prefix → URI), for selector compilation. */
  declare [$namespaces]: Map<string, string | null> | null;
  declare [$defaultNamespace]: string | null | undefined;
  /** Bumped on every change (rule index cache key). */
  declare [$version]: number;
  /**
   * `$version` at the last change other than appending a rule a rule index can add to itself
   * (see appendableRule): cascade.ts extends its index over rules appended since, and rebuilds it
   * after any other change.
   */
  declare [$rebuildVersion]: number;
  /** True when this sheet's last parse ended cleanly at top-level (safe for incremental text appends). */
  declare [$cleanEnd]: boolean;
  /** True once script has observed this sheet via `el.sheet` or `document.styleSheets`. */
  declare [$exposed]: boolean;

  constructor(options?: CSSStyleSheetInit) {
    const media = options?.media;
    super(null, media === undefined ? "" : typeof media === "string" ? media : media.mediaText, null, null);
    this[$rules] = [];
    this[$list] = null;
    this[$doc] = null;
    this[$constructed] = true;
    this[$disallowModification] = false;
    this[$ownerRule] = null;
    this[$namespaces] = null;
    this[$defaultNamespace] = undefined;
    this[$version] = 0;
    this[$rebuildVersion] = 0;
    this[$cleanEnd] = true;
    this[$exposed] = false;
    if (options?.disabled) this[$disabled] = true;
    this[$doc] = (currentWindowOrNull()?.document as Document | undefined) ?? null;
    if (options?.baseURL !== undefined) this[$href] = null;
  }

  /** @internal Create a non-constructed sheet for a <style>/<link> owner. */
  static _forOwner(owner: Element, text: string, media: string, href: string | null): CSSStyleSheet {
    const sheet = new CSSStyleSheet();
    sheet[$constructed] = false;
    sheet[$ownerNode] = owner;
    sheet[$doc] = owner[$impl].doc;
    sheet[$href] = href;
    sheet[$title] = owner.getAttribute("title");
    if (media !== "") sheet[$media].mediaText = media;
    if (text !== "") sheet._parseInto(text);
    return sheet;
  }

  /**
   * @internal Fast path for `<style>.appendChild(TextNode)` when script has never observed this
   * sheet (`![$exposed]`, e.g. Emotion dev mode): incrementally parses and indexes only the new
   * rules without reparsing earlier text.
   */
  _appendChunk(chunk: string): boolean {
    if (this[$exposed] || this[$disabled] || !this[$cleanEnd]) return false;
    if (chunk === "") return true;
    const { rules: raws, cleanEnd } = parseStylesheetClean(chunk);
    if (!cleanEnd) return false;
    const created: CSSRule[] = [];
    const batch = selectorBatch(raws.length);
    for (let i = 0; i < raws.length; i++) {
      const raw = raws[i];
      if (raw.kind === RULE_AT) {
        const name = raw.name.toLowerCase();
        if (name === "import" || name === "namespace" || name === "charset") return false;
      }
      const rule = createRule(raw, null, this, false, batch);
      if (rule === null) continue;
      if (!appendableRule(rule)) return false;
      created.push(rule);
    }
    for (let i = 0; i < created.length; i++) {
      const rule = created[i];
      rule[$sheet] = this;
      this[$rules].push(rule);
    }
    this[$version]++;
    sheetChanged(this);
    return true;
  }

  override _changed(): void {
    this[$version]++;
    this[$rebuildVersion] = this[$version];
    sheetChanged(this);
  }

  /** _changed() for a rule inserted at `index`: an appended appendableRule leaves $rebuildVersion. */
  _inserted(rule: CSSRule, index: number): void {
    if (index !== this[$rules].length - 1 || !appendableRule(rule)) return this._changed();
    this[$version]++;
    sheetChanged(this);
  }

  /** Populates `this[$rules]` from `text` without bumping versions. */
  _parseInto(text: string): void {
    if (text === "") {
      this[$cleanEnd] = true;
      return;
    }
    const { rules: raws, cleanEnd } = parseStylesheetClean(text);
    this[$cleanEnd] = cleanEnd;
    const batch = selectorBatch(raws.length);
    let seenOther = false;
    for (const raw of raws) {
      const name = raw.kind === RULE_AT ? raw.name.toLowerCase() : "";
      // https://drafts.csswg.org/cssom/#synchronously-replace-the-rules-of-a-cssstylesheet
      // step 2: constructed sheets drop @import rules (parsed as rules, so text inside strings
      // and comments is untouched).
      if (name === "import" && this[$constructed]) continue;
      if (name === "import" || name === "namespace") {
        if (seenOther && name === "import") continue;
        if (
          seenOther &&
          this[$rules].some(
            (r) =>
              !(r instanceof CSSImportRule) &&
              !(r instanceof CSSNamespaceRule) &&
              !(r instanceof CSSLayerStatementRule),
          )
        )
          continue;
      }
      const rule = createRule(raw, null, this, false, batch);
      if (rule === null) continue;
      if (
        !(rule instanceof CSSImportRule) &&
        !(rule instanceof CSSLayerStatementRule) &&
        !(rule instanceof CSSNamespaceRule)
      )
        seenOther = true;
      rule[$sheet] = this;
      this[$rules].push(rule);
      if (rule instanceof CSSNamespaceRule) this._registerNamespace(rule);
    }
  }

  /** Replaces all rules from stylesheet text (no @import fetching). */
  _setText(text: string): void {
    // https://drafts.csswg.org/cssom/#synchronously-replace-the-rules-of-a-cssstylesheet: the
    // old rules are detached (their parentStyleSheet becomes null).
    if (this[$rules].length !== 0) discardSheetRuleIndexes(this);
    for (const old of this[$rules]) old[$sheet] = null;
    this[$rules] = [];
    this[$namespaces] = null;
    this[$defaultNamespace] = undefined;
    this._parseInto(text);
    this[$list]?._setRules(this[$rules]);
    this._changed();
  }

  _registerNamespace(rule: CSSNamespaceRule): void {
    if (rule[$prefix] === "") this[$defaultNamespace] = rule[$uri] === "" ? null : rule[$uri];
    else (this[$namespaces] ??= new Map()).set(rule[$prefix], rule[$uri] === "" ? null : rule[$uri]);
  }

  override get parentStyleSheet(): CSSStyleSheet | null {
    return this[$ownerRule] === null ? null : this[$ownerRule].parentStyleSheet;
  }

  get ownerRule(): CSSImportRule | null {
    return this[$ownerRule];
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstylesheet-cssrules */
  get cssRules(): CSSRuleList {
    this[$exposed] = true;
    return (this[$list] ??= new CSSRuleList(this[$rules]));
  }

  get rules(): CSSRuleList {
    return this.cssRules;
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstylesheet-insertrule */
  insertRule(rule: string, index: number = 0): number {
    if (arguments.length === 0) argumentsRequired("insertRule", "CSSStyleSheet", 1, 0);
    checkModifiable(this, "insertRule");
    const text = String(rule);
    const i = ruleIndex(index, this[$rules], false, "insertRule", "CSSStyleSheet");
    const raw = parseRule(text);
    if (raw === null) throw syntaxError("insertRule", "CSSStyleSheet", text);
    const name = raw.kind === RULE_AT ? raw.name.toLowerCase() : "";
    if (name === "import" && this[$constructed]) throw syntaxError("insertRule", "CSSStyleSheet", text);
    const created = createRule(raw, null, this, false);
    if (created === null) throw syntaxError("insertRule", "CSSStyleSheet", text);
    // https://drafts.csswg.org/cssom/#insert-a-css-rule step 6 constraints.
    if (created instanceof CSSImportRule) {
      for (let k = 0; k < i; k++) {
        const r = this[$rules][k];
        if (!(r instanceof CSSImportRule) && !(r instanceof CSSLayerStatementRule)) {
          throw new DOMException(
            "Failed to execute 'insertRule' on 'CSSStyleSheet': @import rules must precede all rules except @charset and @layer statements.",
            "HierarchyRequestError",
          );
        }
      }
    } else if (!(created instanceof CSSNamespaceRule) && !(created instanceof CSSLayerStatementRule)) {
      for (let k = i; k < this[$rules].length; k++) {
        if (this[$rules][k] instanceof CSSImportRule || this[$rules][k] instanceof CSSNamespaceRule) {
          throw new DOMException(
            "Failed to execute 'insertRule' on 'CSSStyleSheet': Rules cannot be inserted before @import or @namespace rules.",
            "HierarchyRequestError",
          );
        }
      }
    } else if (created instanceof CSSNamespaceRule) {
      for (const r of this[$rules]) {
        if (
          !(r instanceof CSSImportRule) &&
          !(r instanceof CSSNamespaceRule) &&
          !(r instanceof CSSLayerStatementRule)
        ) {
          throw new DOMException(
            "Failed to execute 'insertRule' on 'CSSStyleSheet': Failed to insert a @namespace rule after other rules.",
            "InvalidStateError",
          );
        }
      }
      this._registerNamespace(created);
    }
    created[$sheet] = this;
    if (i === this[$rules].length) this[$rules].push(created);
    else this[$rules].splice(i, 0, created);
    this[$list]?._sync(i);
    this._inserted(created, i);
    return i;
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstylesheet-deleterule */
  deleteRule(index: number): void {
    if (arguments.length === 0) argumentsRequired("deleteRule", "CSSStyleSheet", 1, 0);
    checkModifiable(this, "deleteRule");
    const i = ruleIndex(index, this[$rules], true, "deleteRule", "CSSStyleSheet");
    // https://drafts.csswg.org/cssom/#remove-a-css-rule step 4: an @namespace rule stays while the
    // list holds anything but @import and @namespace rules (and @layer statements, which may
    // precede them, as in insertRule).
    if (this[$rules][i] instanceof CSSNamespaceRule) {
      for (const r of this[$rules]) {
        if (
          !(r instanceof CSSImportRule) &&
          !(r instanceof CSSNamespaceRule) &&
          !(r instanceof CSSLayerStatementRule)
        ) {
          throw new DOMException(
            "Failed to execute 'deleteRule' on 'CSSStyleSheet': Failed to delete an @namespace rule when there are other rules.",
            "InvalidStateError",
          );
        }
      }
    }
    const [removed] = this[$rules].splice(i, 1);
    discardSheetRuleIndexes(this);
    removed[$sheet] = null;
    this[$list]?._sync(i);
    this._changed();
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstylesheet-addrule (legacy) */
  addRule(selector: string = "undefined", style: string = "undefined", index?: number): number {
    let rule = String(selector) + " { " + String(style) + " }";
    if (String(style) === "") rule = String(selector) + " { }";
    this.insertRule(rule, index === undefined ? this[$rules].length : index);
    return -1;
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstylesheet-removerule (legacy) */
  removeRule(index: number = 0): void {
    this.deleteRule(index);
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstylesheet-replace */
  replace(text: string): Promise<CSSStyleSheet> {
    if (!this[$constructed] || this[$disallowModification]) {
      return Promise.reject(
        new DOMException(
          "Failed to execute 'replace' on 'CSSStyleSheet': Can't call replace on non-constructed CSSStyleSheets.",
          "NotAllowedError",
        ),
      );
    }
    this[$disallowModification] = true;
    const value = String(text);
    return Promise.resolve().then(() => {
      this._setText(value);
      this[$disallowModification] = false;
      return this;
    });
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstylesheet-replacesync */
  replaceSync(text: string): void {
    if (!this[$constructed] || this[$disallowModification]) {
      throw new DOMException(
        "Failed to execute 'replaceSync' on 'CSSStyleSheet': Can't call replaceSync on non-constructed CSSStyleSheets.",
        "NotAllowedError",
      );
    }
    this._setText(String(text));
  }

  get [Symbol.toStringTag](): string {
    return "CSSStyleSheet";
  }
}

// --- rules -------------------------------------------------------------------------------------

/** https://drafts.csswg.org/cssom/#the-cssrule-interface */
export class CSSRule {
  /** Owning sheet for top-level rules (nested rules find it through their parent). */
  declare [$sheet]: CSSStyleSheet | null;
  declare [$parent]: CSSRule | null;

  static readonly STYLE_RULE = 1;
  static readonly CHARSET_RULE = 2;
  static readonly IMPORT_RULE = 3;
  static readonly MEDIA_RULE = 4;
  static readonly FONT_FACE_RULE = 5;
  static readonly PAGE_RULE = 6;
  static readonly KEYFRAMES_RULE = 7;
  static readonly KEYFRAME_RULE = 8;
  static readonly MARGIN_RULE = 9;
  static readonly NAMESPACE_RULE = 10;
  static readonly COUNTER_STYLE_RULE = 11;
  static readonly SUPPORTS_RULE = 12;
  static readonly DOCUMENT_RULE = 13;
  static readonly FONT_FEATURE_VALUES_RULE = 14;
  static readonly VIEWPORT_RULE = 15;
  static readonly REGION_STYLE_RULE = 16;

  constructor() {
    if (new.target === CSSRule) throw new TypeError("Illegal constructor");
    this[$sheet] = null;
    this[$parent] = null;
  }

  get type(): number {
    return 0;
  }

  get cssText(): string {
    return "";
  }

  /** https://drafts.csswg.org/cssom/#dom-cssrule-csstext — setting does nothing. */
  set cssText(_value: string) {}

  get parentRule(): CSSRule | null {
    return this[$parent];
  }

  get parentStyleSheet(): CSSStyleSheet | null {
    let r: CSSRule = this;
    while (r[$parent] !== null) r = r[$parent];
    return r[$sheet];
  }

  /** Bumps the owning sheet (and document) style version. */
  _changed(): void {
    this.parentStyleSheet?._changed();
  }

  _declarationsChanged(): void {
    this._changed();
  }

  _accepts(_name: string, _important: boolean): boolean {
    return true;
  }

  _restrict(_block: DeclBlock): boolean {
    return false;
  }
}

exposeConstants(CSSRule, false);

/** `<prefix> { <declarations> }`, `<prefix> { }` when the block is empty. */
function declBlockText(prefix: string, block: DeclBlock): string {
  const d = block.serialize();
  return d === "" ? prefix + " { }" : `${prefix} { ${d} }`;
}

function indent(text: string): string {
  return "  " + text.replace(/\n/g, "\n  ");
}

function blockText(prefix: string, rules: CSSRule[]): string {
  if (rules.length === 0) return prefix + " {\n}";
  let out = prefix + " {";
  for (const r of rules) out += "\n" + indent(r.cssText);
  return out + "\n}";
}

/** https://drafts.csswg.org/cssom/#the-cssgroupingrule-interface */
export class CSSGroupingRule extends CSSRule {
  declare [$rules]: CSSRule[];
  declare [$list]: CSSRuleList | null;

  constructor() {
    super();
    this[$rules] = [];
    this[$list] = null;
  }

  get cssRules(): CSSRuleList {
    return (this[$list] ??= new CSSRuleList(this[$rules]));
  }

  /** Whether rules inside are nested in a style rule (relative selectors, nested declarations). */
  _nestedContext(): boolean {
    for (let r: CSSRule | null = this; r !== null; r = r[$parent]) if (r instanceof CSSStyleRule) return true;
    return false;
  }

  /** https://drafts.csswg.org/cssom/#dom-cssgroupingrule-insertrule */
  insertRule(rule: string, index: number = 0): number {
    const iface = this.constructor.name;
    if (arguments.length === 0) argumentsRequired("insertRule", iface, 1, 0);
    const text = String(rule);
    const i = ruleIndex(index, this[$rules], false, "insertRule", iface);
    const raw = parseRule(text);
    if (raw === null) throw syntaxError("insertRule", iface, text);
    const nested = this._nestedContext();
    const created = createRule(raw, this, this.parentStyleSheet, nested);
    if (created === null || created instanceof CSSImportRule || created instanceof CSSNamespaceRule) {
      if (created instanceof CSSImportRule || created instanceof CSSNamespaceRule) {
        throw new DOMException(
          `Failed to execute 'insertRule' on '${iface}': '${text}' is not allowed here.`,
          "HierarchyRequestError",
        );
      }
      throw syntaxError("insertRule", iface, text);
    }
    this[$rules].splice(i, 0, created);
    this[$list]?._sync(i);
    this._changed();
    return i;
  }

  /** https://drafts.csswg.org/cssom/#dom-cssgroupingrule-deleterule */
  deleteRule(index: number): void {
    const iface = this.constructor.name;
    if (arguments.length === 0) argumentsRequired("deleteRule", iface, 1, 0);
    removeChildRule(this, ruleIndex(index, this[$rules], true, "deleteRule", iface));
  }
}

/** Removes the child rule at `i` of a grouping or @keyframes rule and detaches it. */
function removeChildRule(parent: CSSGroupingRule | CSSKeyframesRule, i: number): void {
  const [removed] = parent[$rules].splice(i, 1);
  const sheet = parent.parentStyleSheet;
  if (sheet !== null) discardSheetRuleIndexes(sheet);
  removed[$parent] = null;
  parent[$list]?._sync(i);
  parent._changed();
}

/** Bitmask of hot layout/visibility properties a rule may declare (used by cascade.ts RuleIndex). */
export const HOT_DISPLAY = 1;
export const HOT_DISPLAY_NONE = 2;
export const HOT_VISIBILITY = 4;
export const HOT_POINTER_EVENTS = 8;
export const HOT_OPACITY = 16;
export const HOT_LAYOUT = 32;
export const HOT_CONTENT_VISIBILITY = 64;
export const HOT_DIRECTION = 128;
export const HOT_CONTAINING_BLOCK = 256;
export const HOT_MARGIN = 512;
export const HOT_OVERFLOW = 1024;
export const HOT_ALL =
  HOT_MARGIN |
  HOT_OVERFLOW |
  HOT_CONTAINING_BLOCK |
  HOT_LAYOUT |
  HOT_CONTENT_VISIBILITY |
  HOT_DIRECTION |
  HOT_DISPLAY |
  HOT_DISPLAY_NONE |
  HOT_VISIBILITY |
  HOT_POINTER_EVENTS |
  HOT_OPACITY;

// The raw declaration scan and parsed blocks must recognize the same properties.
// A group bit only rules out a shortcut, so related properties can share one bit.
const HOT_PROPERTIES = new Map<string, number>([
  ["display", HOT_DISPLAY],
  ["visibility", HOT_VISIBILITY],
  ["pointer-events", HOT_POINTER_EVENTS],
  ["opacity", HOT_OPACITY],
  ["direction", HOT_DIRECTION],
  ["content-visibility", HOT_CONTENT_VISIBILITY],
  ["margin", HOT_MARGIN],
  ["margin-left", HOT_MARGIN],
  ["margin-right", HOT_MARGIN],
  ["margin-top", HOT_MARGIN],
  ["margin-bottom", HOT_MARGIN],
  ["width", HOT_LAYOUT],
  ["height", HOT_LAYOUT],
  ["position", HOT_LAYOUT],
  ["overflow", HOT_OVERFLOW],
  ["overflow-x", HOT_OVERFLOW],
  ["overflow-y", HOT_OVERFLOW],
  ["scrollbar-gutter", HOT_LAYOUT],
  ["transform", HOT_CONTAINING_BLOCK],
  ["translate", HOT_CONTAINING_BLOCK],
  ["scale", HOT_CONTAINING_BLOCK],
  ["rotate", HOT_CONTAINING_BLOCK],
  ["perspective", HOT_CONTAINING_BLOCK],
  ["backdrop-filter", HOT_CONTAINING_BLOCK],
  ["filter", HOT_CONTAINING_BLOCK],
  ["will-change", HOT_CONTAINING_BLOCK],
  ["contain", HOT_CONTAINING_BLOCK],
  ["-webkit-transform", HOT_CONTAINING_BLOCK],
  ["-webkit-perspective", HOT_CONTAINING_BLOCK],
  ["-webkit-filter", HOT_CONTAINING_BLOCK],
]);
const HOT_PROP_RE = new RegExp(String.raw`(?:^|[;\s{])(all|${[...HOT_PROPERTIES.keys()].join("|")})\s*:`, "gi");

function displayValueMayBeNone(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  switch (v) {
    case "block":
    case "inline":
    case "inline-block":
    case "flex":
    case "inline-flex":
    case "grid":
    case "inline-grid":
    case "contents":
    case "table":
    case "inline-table":
    case "table-row":
    case "table-cell":
    case "table-row-group":
    case "table-header-group":
    case "table-footer-group":
    case "table-column":
    case "table-column-group":
    case "table-caption":
    case "list-item":
    case "flow-root":
    case "initial":
      return false;
    default:
      return true;
  }
}

export function blockHotPropMask(block: DeclBlock): number {
  let mask = 0;
  const names = block.names;
  const values = block.values;
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (name === "all") return HOT_ALL;
    if (name === "display") {
      mask |= HOT_DISPLAY;
      if (displayValueMayBeNone(values[i])) mask |= HOT_DISPLAY_NONE;
    } else mask |= HOT_PROPERTIES.get(name) ?? 0;
  }
  return mask;
}

function rawHotPropMask(text: string): number {
  if (text.indexOf("\\") !== -1 || text.indexOf("/*") !== -1) return HOT_ALL;
  let mask = 0;
  HOT_PROP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HOT_PROP_RE.exec(text)) !== null) {
    const prop = m[1].toLowerCase();
    if (prop === "all") return HOT_ALL;
    if (prop === "display") {
      mask |= HOT_DISPLAY;
      if ((mask & HOT_DISPLAY_NONE) === 0) {
        const start = m.index + m[0].length;
        const semi = text.indexOf(";", start);
        const end = semi === -1 ? text.length : semi;
        let val = text.slice(start, end);
        const bang = val.indexOf("!");
        if (bang !== -1) val = val.slice(0, bang);
        if (displayValueMayBeNone(val)) mask |= HOT_DISPLAY_NONE;
      }
    } else mask |= HOT_PROPERTIES.get(prop) ?? 0;
  }
  return mask;
}

/** https://drafts.csswg.org/cssom/#the-cssstylerule-interface (+ CSS Nesting: nested cssRules) */
export class CSSStyleRule extends CSSGroupingRule implements DeclarationOwnerRule {
  declare [$selector]: string;
  /** The declarations, once something asked for them (`[$block]`). */
  declare [$blockParsed]: DeclBlock | null;
  /** The block as written, until then: parsed for the first element the rule matches (parser.ts flatBlockEnd). */
  declare [$blockText]: string | null;
  declare [$style]: CSSStyleDeclaration | null;
  /** Compiled (nesting-resolved) selector list, cached until selectorText or an ancestor selector changes. */
  declare [$compiled]: CompiledSelectorList | null;
  declare [$compiledFor]: string;

  constructor(selector: string, block: DeclBlock | null, text: string | null = null) {
    super();
    this[$selector] = selector;
    this[$blockParsed] = block;
    this[$blockText] = text;
    this[$style] = null;
    this[$compiled] = null;
    this[$compiledFor] = "";
  }

  override get type(): number {
    return 1;
  }

  get [$block](): DeclBlock {
    let block = this[$blockParsed];
    if (block === null) {
      this[$blockParsed] = block = new DeclBlock();
      block.addRaw(parseDeclarationList(this[$blockText]!));
      this[$blockText] = null;
    }
    return block;
  }

  /** Whether the rule declares anything, without parsing a block nothing has asked for: one with text in it may. */
  _mayDeclare(): boolean {
    const block = this[$blockParsed];
    return block !== null ? block.names.length !== 0 : /\S/.test(this[$blockText]!);
  }

  /** Bitmask of hot properties this rule may declare. */
  _hotPropMask(): number {
    const block = this[$blockParsed];
    return block !== null ? blockHotPropMask(block) : rawHotPropMask(this[$blockText]!);
  }

  /** https://drafts.csswg.org/cssom/#dom-cssstylerule-selectortext */
  get selectorText(): string {
    if (containsNesting(this[$selector])) return this[$selector];
    return serializeSelector(this[$selector], namespaceOptions(this.parentStyleSheet)) ?? this[$selector];
  }

  set selectorText(value: string) {
    const text = String(value).trim();
    const nested = this._nestedContextForSelf();
    const compiled = validateSelectorFor(text, nested, this.parentStyleSheet);
    if (compiled === null) return;
    this[$selector] = text;
    if (!nested && !containsNesting(text)) {
      this[$compiled] = compiled;
      this[$compiledFor] = text;
    } else {
      this[$compiled] = null;
    }
    this._changed();
  }

  _nestedContextForSelf(): boolean {
    for (let r: CSSRule | null = this[$parent]; r !== null; r = r[$parent]) if (r instanceof CSSStyleRule) return true;
    return false;
  }

  get style(): CSSStyleDeclaration {
    return (this[$style] ??= new CSSStyleDeclaration(null, this[$block], this));
  }

  set style(text: string) {
    this.style.cssText = String(text);
  }

  override get cssText(): string {
    if (this[$rules].length === 0) return declBlockText(this.selectorText, this[$block]);
    const decls = this[$block].serialize();
    let out = `${this.selectorText} {`;
    if (decls !== "") out += "\n  " + decls;
    for (const r of this[$rules]) out += "\n" + indent(r.cssText);
    return out + "\n}";
  }

  /**
   * Nesting-resolved selector texts (https://drafts.csswg.org/css-nesting-1/#nest-selector).
   * Top-level rules resolve to their own selector list.
   */
  _resolvedSelectors(): string[] {
    let parent: CSSRule | null = this[$parent];
    while (parent !== null && !(parent instanceof CSSStyleRule)) parent = parent[$parent];
    if (parent === null) {
      if (!containsNesting(this[$selector])) return [this[$selector]];
      return resolveNested(this[$selector], [":scope"]);
    }
    return resolveNested(this[$selector], (parent as CSSStyleRule)._resolvedSelectors());
  }

  /** Compiled selector list for matching (null if the engine rejects it). */
  _compile(): CompiledSelectorList | null {
    let parent: CSSRule | null = this[$parent];
    while (parent !== null && !(parent instanceof CSSStyleRule)) parent = parent[$parent];
    if (parent === null) {
      if (this[$compiled] !== null && this[$compiledFor] === this[$selector]) return this[$compiled];
      const resolved = containsNesting(this[$selector])
        ? resolveNested(this[$selector], [":scope"]).join(", ")
        : this[$selector];
      if (this[$compiled] !== null && this[$compiledFor] === resolved) return this[$compiled];
      this[$compiled] = compileSelectorList(resolved, namespaceOptions(this.parentStyleSheet));
      this[$compiledFor] = resolved;
      return this[$compiled];
    }
    const resolved = resolveNested(this[$selector], (parent as CSSStyleRule)._resolvedSelectors()).join(", ");
    if (this[$compiled] !== null && this[$compiledFor] === resolved) return this[$compiled];
    this[$compiled] = compileSelectorList(resolved, namespaceOptions(this.parentStyleSheet));
    this[$compiledFor] = resolved;
    return this[$compiled];
  }

  get [Symbol.toStringTag](): string {
    return "CSSStyleRule";
  }
}

/** https://drafts.csswg.org/css-nesting-1/#cssnesteddeclarations — declarations after/inside nested group rules. */
export class CSSNestedDeclarations extends CSSRule implements DeclarationOwnerRule {
  declare [$block]: DeclBlock;
  declare [$style]: CSSStyleDeclaration | null;

  constructor(block: DeclBlock) {
    super();
    this[$block] = block;
    this[$style] = null;
  }

  override get type(): number {
    return 0;
  }

  get style(): CSSStyleDeclaration {
    return (this[$style] ??= new CSSStyleDeclaration(null, this[$block], this));
  }

  override get cssText(): string {
    return this[$block].serialize();
  }
}

/** https://drafts.csswg.org/css-conditional-3/#the-cssconditionrule-interface */
export class CSSConditionRule extends CSSGroupingRule {
  get conditionText(): string {
    return "";
  }
}

/** https://drafts.csswg.org/css-conditional-3/#the-cssmediarule-interface */
export class CSSMediaRule extends CSSConditionRule {
  declare [$media]: MediaList;

  constructor(media: string) {
    super();
    this[$media] = new MediaList(media, this);
  }

  override get type(): number {
    return 4;
  }

  get media(): MediaList {
    return this[$media];
  }

  set media(text: string) {
    this[$media].mediaText = String(text);
  }

  override get conditionText(): string {
    return this[$media].mediaText;
  }

  /**
   * https://drafts.csswg.org/css-conditional-3/#dom-cssmediarule-matches: the media query list
   * against the window of the document whose element owns the rule's top-level style sheet; false
   * for a sheet no element owns.
   */
  get matches(): boolean {
    let sheet = this.parentStyleSheet;
    if (sheet === null) return false;
    while (sheet.parentStyleSheet !== null) sheet = sheet.parentStyleSheet;
    const window = sheet[$ownerNode]?.[$impl].doc[$window] ?? null;
    return window !== null && evaluateMediaQueryList(this[$media][$queries], mediaEnvironment(window));
  }

  override get cssText(): string {
    return blockText("@media " + this[$media].mediaText, this[$rules]);
  }
}

/** https://drafts.csswg.org/css-conditional-3/#the-csssupportsrule-interface */
export class CSSSupportsRule extends CSSConditionRule {
  declare [$condition]: string;
  declare [$matches]: boolean;

  constructor(condition: string) {
    super();
    this[$condition] = condition;
    this[$matches] = evaluateSupportsCondition(condition);
  }

  override get type(): number {
    return 12;
  }

  override get conditionText(): string {
    return this[$condition];
  }

  /** https://drafts.csswg.org/css-conditional-3/#dom-csssupportsrule-matches */
  get matches(): boolean {
    return this[$matches];
  }

  override get cssText(): string {
    return blockText("@supports " + this[$condition], this[$rules]);
  }
}

/** https://drafts.csswg.org/css-contain-3/#the-csscontainerrule-interface — stored, never matches (no layout). */
export class CSSContainerRule extends CSSConditionRule {
  declare [$condition]: string;
  #conditions: readonly CSSContainerCondition[] | null = null;

  constructor(condition: string) {
    super();
    this[$condition] = condition;
  }

  override get conditionText(): string {
    return this[$condition];
  }

  /** https://drafts.csswg.org/css-conditional-5/#dom-csscontainerrule-conditions (a FrozenArray: the same object each time) */
  get conditions(): readonly CSSContainerCondition[] {
    if (this.#conditions === null) {
      const parts = splitSelectorList(this[$condition]);
      const conditions: CSSContainerCondition[] = [];
      for (let i = 0; i < parts.length; i++) conditions.push(Object.freeze(containerCondition(parts[i])));
      this.#conditions = Object.freeze(conditions);
    }
    return this.#conditions;
  }

  /** https://drafts.csswg.org/css-conditional-5/#dom-csscontainerrule-containername: "" for a list of conditions. */
  get containerName(): string {
    const conditions = this.conditions;
    return conditions.length === 1 ? conditions[0].name : "";
  }

  /** https://drafts.csswg.org/css-conditional-5/#dom-csscontainerrule-containerquery: "" for a list of conditions. */
  get containerQuery(): string {
    const conditions = this.conditions;
    return conditions.length === 1 ? conditions[0].query : "";
  }

  override get cssText(): string {
    return blockText("@container " + this[$condition], this[$rules]);
  }
}

/** https://drafts.csswg.org/css-conditional-5/#dictdef-csscontainercondition */
export interface CSSContainerCondition {
  name: string;
  query: string;
}

/** One `<container-condition>`: an optional `<container-name>` (not `not`), then its query. */
function containerCondition(text: string): CSSContainerCondition {
  const m = /^([^\s(]+)\s/.exec(text);
  const name = m !== null && m[1].toLowerCase() !== "not" ? m[1] : "";
  return { name, query: name === "" ? text : text.slice(name.length).trim() };
}

/** https://drafts.csswg.org/css-cascade-5/#the-csslayerblockrule-interface */
export class CSSLayerBlockRule extends CSSGroupingRule {
  declare [$name]: string;

  constructor(name: string) {
    super();
    this[$name] = name;
  }

  get name(): string {
    return this[$name];
  }

  override get cssText(): string {
    return blockText(this[$name] === "" ? "@layer" : "@layer " + this[$name], this[$rules]);
  }
}

/** https://drafts.csswg.org/css-cascade-5/#the-csslayerstatementrule-interface */
export class CSSLayerStatementRule extends CSSRule {
  declare [$names]: string[];

  constructor(names: string[]) {
    super();
    this[$names] = names;
  }

  get nameList(): readonly string[] {
    return Object.freeze(this[$names].slice());
  }

  override get cssText(): string {
    return "@layer " + this[$names].join(", ") + ";";
  }
}

/** https://drafts.csswg.org/css-cascade-6/#the-cssscoperule-interface — stored, applied unscoped is wrong, so not applied. */
export class CSSScopeRule extends CSSGroupingRule {
  declare [$prelude]: string;

  constructor(prelude: string) {
    super();
    this[$prelude] = prelude;
  }

  /** https://drafts.csswg.org/css-cascade-6/#dom-cssscoperule-start — prelude `[(<scope-start>)]? [to (<scope-end>)]?` */
  get start(): string | null {
    const p = this[$prelude];
    return p.charCodeAt(0) === 0x28 /* ( */ ? parenContents(p, 0) : null;
  }

  /** https://drafts.csswg.org/css-cascade-6/#dom-cssscoperule-end */
  get end(): string | null {
    const p = this[$prelude];
    let i = 0;
    if (p.charCodeAt(0) === 0x28) {
      i = matchingParen(p, 0);
      if (i === -1) return null;
      i++;
    }
    const m = /^\s*to\s*\(/i.exec(p.slice(i));
    return m === null ? null : parenContents(p, i + m[0].length - 1);
  }

  override get cssText(): string {
    return blockText(this[$prelude] === "" ? "@scope" : "@scope " + this[$prelude], this[$rules]);
  }
}

/** Index of the ")" matching the "(" at `open` (nested parentheses and quoted strings skipped), or -1. */
function matchingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x5c /* \ */) i++;
    else if (c === 0x22 || c === 0x27) {
      for (i++; i < text.length && text.charCodeAt(i) !== c; i++) if (text.charCodeAt(i) === 0x5c) i++;
    } else if (c === 0x28) depth++;
    else if (c === 0x29 && --depth === 0) return i;
  }
  return -1;
}

/** Trimmed text between the "(" at `open` and its matching ")", or null if unbalanced. */
function parenContents(text: string, open: number): string | null {
  const close = matchingParen(text, open);
  return close === -1 ? null : text.slice(open + 1, close).trim();
}

/** https://drafts.csswg.org/css-transitions-2/#the-cssstartingstylerule-interface — stored, not applied. */
export class CSSStartingStyleRule extends CSSGroupingRule {
  override get cssText(): string {
    return blockText("@starting-style", this[$rules]);
  }
}

/** https://drafts.csswg.org/cssom/#the-cssimportrule-interface — never fetched (styleSheet is null). */
export class CSSImportRule extends CSSRule {
  declare [$href]: string;
  declare [$media]: MediaList;
  declare [$layerName]: string | null;
  declare [$supportsText]: string | null;

  constructor(href: string, media: string, layerName: string | null, supportsText: string | null) {
    super();
    this[$href] = href;
    this[$media] = new MediaList(media, this);
    this[$layerName] = layerName;
    this[$supportsText] = supportsText;
  }

  override get type(): number {
    return 3;
  }

  get href(): string {
    return this[$href];
  }

  get media(): MediaList {
    return this[$media];
  }

  get styleSheet(): CSSStyleSheet | null {
    return null;
  }

  get layerName(): string | null {
    return this[$layerName];
  }

  get supportsText(): string | null {
    return this[$supportsText];
  }

  override get cssText(): string {
    let out = "@import " + serializeUrl(this[$href]);
    if (this[$layerName] !== null) out += this[$layerName] === "" ? " layer" : ` layer(${this[$layerName]})`;
    if (this[$supportsText] !== null) out += ` supports(${this[$supportsText]})`;
    const media = this[$media].mediaText;
    if (media !== "") out += " " + media;
    return out + ";";
  }
}

/** https://drafts.csswg.org/cssom/#the-cssnamespacerule-interface */
export class CSSNamespaceRule extends CSSRule {
  declare [$prefix]: string;
  declare [$uri]: string;

  constructor(prefix: string, uri: string) {
    super();
    this[$prefix] = prefix;
    this[$uri] = uri;
  }

  override get type(): number {
    return 10;
  }

  get namespaceURI(): string {
    return this[$uri];
  }

  get prefix(): string {
    return this[$prefix];
  }

  override get cssText(): string {
    return "@namespace " + (this[$prefix] === "" ? "" : this[$prefix] + " ") + serializeUrl(this[$uri]) + ";";
  }
}

/** Rules holding a declaration block of descriptors. */
class DescriptorRule extends CSSRule implements DeclarationOwnerRule {
  declare [$block]: DeclBlock;
  declare [$style]: CSSStyleDeclaration | null;

  constructor(block: DeclBlock) {
    super();
    this[$block] = block;
    this[$style] = null;
  }

  get style(): CSSStyleDeclaration {
    return (this[$style] ??= new (this._descriptors())(null, this[$block], this));
  }

  /** The CSSStyleDeclaration interface `style` is: a descriptors interface for at-rules. */
  _descriptors(): typeof CSSStyleDeclaration {
    return CSSStyleDeclaration;
  }
}

/** https://drafts.csswg.org/css-fonts-4/#cssfontfacerule */
export class CSSFontFaceRule extends DescriptorRule {
  override get type(): number {
    return 5;
  }

  override _descriptors(): typeof CSSStyleDeclaration {
    return CSSFontFaceDescriptors;
  }

  override get cssText(): string {
    return declBlockText("@font-face", this[$block]);
  }
}

/**
 * https://drafts.csswg.org/cssom/#the-csspagerule-interface — a grouping rule since margin rules
 * (https://drafts.csswg.org/cssom/#the-cssmarginrule-interface) nest in it, as in jsdom 31.
 */
export class CSSPageRule extends CSSGroupingRule implements DeclarationOwnerRule {
  declare [$selector]: string;
  declare [$block]: DeclBlock;
  declare [$style]: CSSStyleDeclaration | null;

  constructor(selector: string, block: DeclBlock) {
    super();
    this[$selector] = selector;
    this[$block] = block;
    this[$style] = null;
  }

  override get type(): number {
    return 6;
  }

  get selectorText(): string {
    return this[$selector];
  }

  set selectorText(v: string) {
    this[$selector] = String(v).trim();
  }

  get style(): CSSStyleDeclaration {
    return (this[$style] ??= new CSSPageDescriptors(null, this[$block], this));
  }

  override _accepts(name: string, _important: boolean): boolean {
    return pageAccepts(name);
  }

  override _restrict(block: DeclBlock): boolean {
    return restrictBlock(block, pageAccepts);
  }

  /** Only margin rules nest in a page rule. */
  override insertRule(rule: string, index: number = 0): number {
    if (arguments.length === 0) argumentsRequired("insertRule", "CSSPageRule", 1, 0);
    const text = String(rule);
    const i = ruleIndex(index, this[$rules], false, "insertRule", "CSSPageRule");
    const raw = parseRule(text);
    if (raw === null) throw syntaxError("insertRule", "CSSPageRule", text);
    const created = marginRule(raw);
    if (created === null) {
      throw new DOMException(
        `Failed to execute 'insertRule' on 'CSSPageRule': '${text}' is not allowed here.`,
        "HierarchyRequestError",
      );
    }
    created[$parent] = this;
    this[$rules].splice(i, 0, created);
    this[$list]?._sync(i);
    this._changed();
    return i;
  }

  /** `@page <selector> { <descriptors> <margin rules> }` on one line, as jsdom serializes it. */
  override get cssText(): string {
    const parts: string[] = [];
    const d = this[$block].serialize();
    if (d !== "") parts.push(d);
    for (const r of this[$rules]) parts.push(r.cssText);
    const prefix = this[$selector] === "" ? "@page" : "@page " + this[$selector];
    return parts.length === 0 ? prefix + " { }" : `${prefix} { ${parts.join(" ")} }`;
  }
}

/** https://drafts.csswg.org/cssom/#the-cssmarginrule-interface */
export class CSSMarginRule extends DescriptorRule {
  declare [$name]: string;

  constructor(name: string, block: DeclBlock) {
    super(block);
    this[$name] = name;
  }

  override get type(): number {
    return 9;
  }

  get name(): string {
    return this[$name];
  }

  override _descriptors(): typeof CSSStyleDeclaration {
    return CSSMarginDescriptors;
  }

  override _accepts(name: string, _important: boolean): boolean {
    return marginAccepts(name);
  }

  override _restrict(block: DeclBlock): boolean {
    return restrictBlock(block, marginAccepts);
  }

  override get cssText(): string {
    return declBlockText("@" + this[$name], this[$block]);
  }
}

/** https://drafts.csswg.org/css-anchor-position-1/#interfaces */
export class CSSPositionTryRule extends DescriptorRule {
  declare [$name]: string;

  constructor(name: string, block: DeclBlock) {
    super(block);
    this[$name] = name;
  }

  get name(): string {
    return this[$name];
  }

  override _descriptors(): typeof CSSStyleDeclaration {
    return CSSPositionTryDescriptors;
  }

  override get cssText(): string {
    return declBlockText("@position-try " + this[$name], this[$block]);
  }
}

/**
 * A rule whose block is a fixed set of descriptors exposed as attributes (@counter-style,
 * @font-palette-values, @view-transition): values as written, `cssText` lists the ones present
 * in the descriptor table's order, as jsdom 31 serializes them.
 */
class DescriptorAttributesRule extends CSSRule {
  declare [$names]: Map<string, string>;

  constructor(values: Map<string, string>) {
    super();
    this[$names] = values;
  }

  _descriptor(name: string): string {
    return this[$names].get(name) ?? "";
  }

  _descriptorsText(order: readonly string[]): string {
    const parts: string[] = [];
    for (const name of order) {
      const v = this[$names].get(name);
      if (v !== undefined && v !== "") parts.push(`${name}: ${v};`);
    }
    return parts.length === 0 ? "{ }" : `{ ${parts.join(" ")} }`;
  }
}

/**
 * Every declaration of `raw`'s block whose name is in `names` (the last valid one wins);
 * `valid` maps a value to its serialization, or null to ignore the declaration.
 */
function descriptorValues(
  raw: RawRule,
  names: readonly string[],
  valid?: (name: string, value: string) => string | null,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const d of rawDecls(raw)) {
    const name = asciiLowercase(d.name);
    if (!names.includes(name)) continue;
    let value = serializeComponents(d.value);
    if (value !== null && valid !== undefined) value = valid(name, value);
    if (value !== null) out.set(name, value);
  }
  return out;
}

/**
 * https://drafts.csswg.org/css-view-transitions-2/#descdef-view-transition-navigation
 * (`auto | none`) and https://drafts.csswg.org/css-view-transitions-2/#descdef-view-transition-types
 * (`none | <view-transition-type>+`, a `<custom-ident>` other than none and not starting with
 * `-ua-`).
 */
function viewTransitionDescriptor(name: string, value: string): string | null {
  const groups = commaGroups(value);
  if (groups === null || groups.length !== 1) return null;
  const comps = groups[0];
  for (const c of comps) if (c.type !== TK_IDENT) return null;
  if (comps.length === 1 && (comps[0].lower === "none" || (name === "navigation" && comps[0].lower === "auto"))) {
    return comps[0].lower;
  }
  if (name === "navigation") return null;
  for (const c of comps) {
    const lower = c.lower;
    if (lower === "none" || lower === "default" || isCSSWideKeyword(lower) || lower.startsWith("-ua-")) return null;
  }
  return value;
}

// https://drafts.csswg.org/css-counter-styles-3/#the-csscounterstylerule-interface
const COUNTER_STYLE_DESCRIPTORS = [
  "additive-symbols",
  "fallback",
  "negative",
  "pad",
  "prefix",
  "range",
  "speak-as",
  "suffix",
  "symbols",
  "system",
] as const;

/** https://drafts.csswg.org/css-counter-styles-3/#the-csscounterstylerule-interface */
export class CSSCounterStyleRule extends DescriptorAttributesRule {
  declare [$name]: string;

  constructor(name: string, values: Map<string, string>) {
    super(values);
    this[$name] = name;
  }

  override get type(): number {
    return 11;
  }

  /** https://drafts.csswg.org/css-counter-styles-3/#dom-csscounterstylerule-name: ignored unless a valid `<counter-style-name>`. */
  get name(): string {
    return this[$name];
  }

  set name(value: string) {
    const name = counterStyleName(String(value));
    if (name === null) return;
    this[$name] = name;
    this._changed();
  }

  override get cssText(): string {
    return `@counter-style ${this[$name]} ${this._descriptorsText(COUNTER_STYLE_DESCRIPTORS)}`;
  }
}

for (const name of COUNTER_STYLE_DESCRIPTORS) {
  // https://drafts.csswg.org/css-counter-styles-3/#dom-csscounterstylerule-system and the others:
  // a value that does not match the descriptor's grammar is ignored.
  Object.defineProperty(CSSCounterStyleRule.prototype, cssPropertyToIDLAttribute(name, false), {
    get(this: CSSCounterStyleRule): string {
      return this._descriptor(name);
    },
    set(this: CSSCounterStyleRule, value: unknown) {
      const v = counterStyleDescriptor(name, String(value));
      if (v === null) return;
      const values = this[$names];
      // https://drafts.csswg.org/css-counter-styles-3/#the-csscounterstylerule-interface: ignored
      // when it would change the system's algorithm or leave the rule defining no counter style.
      if (name === "system" && counterAlgorithm(v) !== counterAlgorithm(values.get("system"))) return;
      const previous = values.get(name);
      values.set(name, v);
      if (DEFINING_DESCRIPTORS.has(name) && !definesCounterStyle(values)) {
        if (previous === undefined) values.delete(name);
        else values.set(name, previous);
        return;
      }
      this._changed();
    },
    enumerable: true,
    configurable: true,
  });
}

/**
 * The name of a @counter-style rule: a `<counter-style-name>` other than the styles that cannot
 * be overridden (https://drafts.csswg.org/css-counter-styles-3/#the-counter-style-rule).
 */
function counterStyleName(text: string): string | null {
  const comps = splitComponents(text.trim());
  if (comps === null || comps.length !== 1) return null;
  const name = counterStyleNameComp(comps[0]);
  return name === null || NON_OVERRIDABLE_COUNTER_STYLES.has(name) ? null : name;
}

/**
 * https://drafts.csswg.org/css-counter-styles-3/#typedef-counter-style-name: a `<custom-ident>`
 * other than `none`; the predefined names are ASCII lowercased on parse.
 */
function counterStyleNameComp(c: Comp): string | null {
  if (c.type !== TK_IDENT || c.lower === "none" || !isCustomIdent(c.lower)) return null;
  return PREDEFINED_COUNTER_STYLES.has(c.lower) ? c.lower : c.text;
}

/** https://drafts.csswg.org/css-values-4/#identifier-value: not a CSS-wide keyword or `default`. */
function isCustomIdent(lower: string): boolean {
  return lower !== "default" && !isCSSWideKeyword(lower);
}

// https://drafts.csswg.org/css-counter-styles-3/#non-overridable-counter-styles
const NON_OVERRIDABLE_COUNTER_STYLES = new Set([
  "decimal",
  "disc",
  "square",
  "circle",
  "disclosure-open",
  "disclosure-closed",
]);

// https://drafts.csswg.org/css-counter-styles-3/#predefined-counters and
// https://drafts.csswg.org/css-counter-styles-3/#complex-predefined-counters
// oxfmt-ignore
const PREDEFINED_COUNTER_STYLES = new Set([
  ...NON_OVERRIDABLE_COUNTER_STYLES,
  "arabic-indic", "armenian", "bengali", "cambodian", "cjk-decimal", "decimal-leading-zero",
  "devanagari", "georgian", "gujarati", "gurmukhi", "hebrew", "kannada", "khmer", "lao",
  "lower-armenian", "lower-roman", "malayalam", "mongolian", "myanmar", "oriya", "persian",
  "tamil", "telugu", "thai", "tibetan", "upper-armenian", "upper-roman",
  "hiragana", "hiragana-iroha", "katakana", "katakana-iroha", "lower-alpha", "lower-greek",
  "lower-latin", "upper-alpha", "upper-latin",
  "cjk-earthly-branch", "cjk-heavenly-stem", "japanese", "japanese-formal", "korean-hangul",
  "korean-hanja", "korean-hanja-formal", "simp-chinese", "simp-chinese-formal", "trad-chinese",
  "trad-chinese-formal", "ethiopic-numeric", "nko-ordinal",
  // Legacy aliases of the East Asian styles (https://drafts.csswg.org/css-counter-styles-3/#limited-chinese).
  "japanese-informal", "korean-hangul-formal", "korean-hanja-informal", "simp-chinese-informal",
  "trad-chinese-informal", "cjk-ideographic",
]);

/** `value`'s components without whitespace, split on top-level commas; null if it does not tokenize. */
function commaGroups(value: string): Comp[][] | null {
  const comps = splitComponents(value.trim());
  if (comps === null || comps.length === 0) return null;
  const groups: Comp[][] = [[]];
  for (const c of comps) {
    if (c.type === COMP_SPACE) continue;
    if (c.type === TK_COMMA) groups.push([]);
    else groups[groups.length - 1].push(c);
  }
  for (const g of groups) if (g.length === 0) return null;
  return groups;
}

function isNonNegativeInteger(c: Comp): boolean {
  return c.type === TK_NUMBER && c.isInteger && c.num >= 0;
}

/**
 * https://drafts.csswg.org/css-counter-styles-3/#typedef-symbol: `<string> | <image> |
 * <custom-ident>`, serialized; null otherwise.
 */
function counterSymbol(c: Comp): string | null {
  if (c.type === TK_STRING || c.type === TK_URL) return serializeComponents(c.text);
  if (c.type === TK_IDENT) return isCustomIdent(c.lower) ? c.text : null;
  if (c.type === TK_FUNCTION && (IMAGE_FUNCTIONS.has(c.lower) || c.lower.endsWith("gradient")))
    return serializeComponents(c.text);
  return null;
}

// https://drafts.csswg.org/css-images-4/#typedef-image
const IMAGE_FUNCTIONS = new Set(["url", "src", "image", "image-set", "-webkit-image-set", "cross-fade", "element"]);

const COUNTER_SYSTEMS = new Set(["cyclic", "numeric", "alphabetic", "symbolic", "additive"]);
const SPEAK_AS = new Set(["auto", "bullets", "numbers", "words", "spell-out"]);

/**
 * A @counter-style descriptor's value checked against its grammar
 * (https://drafts.csswg.org/css-counter-styles-3/#counter-style-system and the sections after it)
 * and serialized; null when invalid.
 */
function counterStyleDescriptor(name: string, value: string): string | null {
  const groups = commaGroups(value);
  if (groups === null) return null;
  const list = name === "range" || name === "additive-symbols";
  if (!list && groups.length !== 1) return null;
  const comps = groups[0];
  const first = comps[0];
  switch (name) {
    case "system": {
      if (first.type !== TK_IDENT) return null;
      if (comps.length === 1 && (COUNTER_SYSTEMS.has(first.lower) || first.lower === "fixed")) return first.lower;
      if (comps.length !== 2) return null;
      if (first.lower === "fixed") {
        return comps[1].type === TK_NUMBER && comps[1].isInteger ? `fixed ${comps[1].num}` : null;
      }
      const base = first.lower === "extends" ? counterStyleNameComp(comps[1]) : null;
      return base === null ? null : `extends ${base}`;
    }
    case "negative":
    case "prefix":
    case "suffix":
    case "symbols": {
      const max = name === "symbols" ? Infinity : name === "negative" ? 2 : 1;
      if (comps.length > max) return null;
      const out: string[] = [];
      for (const c of comps) {
        const symbol = counterSymbol(c);
        if (symbol === null) return null;
        out.push(symbol);
      }
      return out.join(" ");
    }
    case "pad": {
      // `<integer [0,∞]> && <symbol>`, serialized integer first.
      if (comps.length !== 2) return null;
      const n = isNonNegativeInteger(comps[0]) ? 0 : isNonNegativeInteger(comps[1]) ? 1 : -1;
      const symbol = n === -1 ? null : counterSymbol(comps[1 - n]);
      return symbol === null ? null : `${comps[n].num} ${symbol}`;
    }
    case "fallback":
      return comps.length === 1 ? counterStyleNameComp(first) : null;
    case "speak-as":
      if (comps.length !== 1) return null;
      if (first.type === TK_IDENT && SPEAK_AS.has(first.lower)) return first.lower;
      return counterStyleNameComp(first);
    case "range": {
      // `[ [ <integer> | infinite ]{2} ]# | auto`; a range whose lower bound is above its upper
      // bound makes the descriptor invalid.
      if (groups.length === 1 && comps.length === 1 && first.type === TK_IDENT && first.lower === "auto") return "auto";
      const out: string[] = [];
      for (const g of groups) {
        if (g.length !== 2) return null;
        const lower = rangeBound(g[0], -Infinity);
        const upper = rangeBound(g[1], Infinity);
        if (Number.isNaN(lower) || Number.isNaN(upper) || lower > upper) return null;
        out.push(`${lower === -Infinity ? "infinite" : lower} ${upper === Infinity ? "infinite" : upper}`);
      }
      return out.join(", ");
    }
    case "additive-symbols": {
      // `[ <integer [0,∞]> && <symbol> ]#`, weights strictly descending.
      const out: string[] = [];
      let previous = Infinity;
      for (const g of groups) {
        if (g.length !== 2) return null;
        const n = isNonNegativeInteger(g[0]) ? 0 : isNonNegativeInteger(g[1]) ? 1 : -1;
        const symbol = n === -1 ? null : counterSymbol(g[1 - n]);
        if (symbol === null || g[n].num >= previous) return null;
        previous = g[n].num;
        out.push(`${previous} ${symbol}`);
      }
      return out.join(", ");
    }
  }
  return null;
}

// The descriptors that decide whether a @counter-style rule defines a counter style.
const DEFINING_DESCRIPTORS = new Set(["system", "symbols", "additive-symbols"]);

/** The algorithm a `system` value names (its first keyword; `symbolic` when absent). */
function counterAlgorithm(system: string | undefined): string {
  if (system === undefined) return "symbolic";
  const space = system.indexOf(" ");
  return space === -1 ? system : system.slice(0, space);
}

/**
 * Whether a @counter-style rule's descriptors define a counter style
 * (https://drafts.csswg.org/css-counter-styles-3/#counter-style-system): enough symbols or
 * additive symbols for its system, and neither with `extends`.
 */
function definesCounterStyle(values: Map<string, string>): boolean {
  const symbols = values.get("symbols");
  const additive = values.get("additive-symbols");
  switch (counterAlgorithm(values.get("system"))) {
    case "extends":
      return symbols === undefined && additive === undefined;
    case "additive":
      return additive !== undefined;
    case "alphabetic":
    case "numeric":
      return symbols !== undefined && significantCount(symbols) >= 2;
    default:
      return symbols !== undefined;
  }
}

function significantCount(value: string): number {
  let n = 0;
  for (const c of splitComponents(value) ?? []) if (c.type !== COMP_SPACE) n++;
  return n;
}

/** One `<integer> | infinite` range bound (`infinite` is `whenInfinite`); NaN when invalid. */
function rangeBound(c: Comp, whenInfinite: number): number {
  if (c.type === TK_IDENT) return c.lower === "infinite" ? whenInfinite : NaN;
  return c.type === TK_NUMBER && c.isInteger ? c.num : NaN;
}

export interface CSSCounterStyleRule {
  additiveSymbols: string;
  fallback: string;
  negative: string;
  pad: string;
  prefix: string;
  range: string;
  speakAs: string;
  suffix: string;
  symbols: string;
  system: string;
}

// https://drafts.csswg.org/css-fonts-4/#cssfontpalettevaluesrule
const FONT_PALETTE_DESCRIPTORS = ["base-palette", "font-family", "override-colors"] as const;

/** https://drafts.csswg.org/css-fonts-4/#om-fontpalettevalues */
export class CSSFontPaletteValuesRule extends DescriptorAttributesRule {
  declare [$name]: string;

  constructor(name: string, values: Map<string, string>) {
    super(values);
    this[$name] = name;
  }

  get name(): string {
    return this[$name];
  }

  get fontFamily(): string {
    return this._descriptor("font-family");
  }

  get basePalette(): string {
    return this._descriptor("base-palette");
  }

  get overrideColors(): string {
    return this._descriptor("override-colors");
  }

  override get cssText(): string {
    return `@font-palette-values ${this[$name]} ${this._descriptorsText(FONT_PALETTE_DESCRIPTORS)}`;
  }
}

/** https://drafts.csswg.org/css-view-transitions-2/#cssviewtransitionrule */
export class CSSViewTransitionRule extends DescriptorAttributesRule {
  #types: readonly string[] | null = null;

  get navigation(): string {
    return this._descriptor("navigation");
  }

  /** https://drafts.csswg.org/css-view-transitions-2/#dom-cssviewtransitionrule-types (a FrozenArray) */
  get types(): readonly string[] {
    if (this.#types === null) {
      const comps = splitComponents(this._descriptor("types")) ?? [];
      const types: string[] = [];
      // Validated on parse (viewTransitionDescriptor): `none` or the types.
      for (const c of comps) if (c.type === TK_IDENT && c.lower !== "none") types.push(c.text);
      this.#types = Object.freeze(types);
    }
    return this.#types;
  }

  override get cssText(): string {
    return `@view-transition ${this._descriptorsText(["navigation", "types"])}`;
  }
}

// https://drafts.csswg.org/css-fonts-4/#font-feature-values-syntax, in jsdom 31's serialization order.
const FEATURE_VALUE_BLOCKS = [
  "annotation",
  "character-variant",
  "historical-forms",
  "ornaments",
  "styleset",
  "stylistic",
  "swash",
] as const;

/** https://drafts.csswg.org/css-fonts-4/#om-fontfeaturevalues */
export class CSSFontFeatureValuesRule extends CSSRule {
  #fontFamily: string;
  #fontDisplay: string;
  /** Feature block name (without "@") → its feature value names and values, as written. */
  #blocks: Map<string, Map<string, string>>;

  constructor(fontFamily: string, fontDisplay: string, blocks: Map<string, Map<string, string>>) {
    super();
    this.#fontFamily = fontFamily;
    this.#fontDisplay = fontDisplay;
    this.#blocks = blocks;
  }

  override get type(): number {
    return 14;
  }

  /** https://drafts.csswg.org/css-fonts-4/#dom-cssfontfeaturevaluesrule-fontfamily */
  get fontFamily(): string {
    return this.#fontFamily;
  }

  set fontFamily(value: string) {
    const family = fontFamilyList(String(value));
    if (family !== null) {
      this.#fontFamily = family;
      this._changed();
    }
  }

  override get cssText(): string {
    const parts: string[] = [];
    if (this.#fontDisplay !== "") parts.push(`font-display: ${this.#fontDisplay};`);
    for (const name of FEATURE_VALUE_BLOCKS) {
      const values = this.#blocks.get(name);
      if (values === undefined || values.size === 0) continue;
      const decls: string[] = [];
      for (const [key, value] of values) decls.push(`${key}: ${value}`);
      parts.push(`@${name} { ${decls.join("; ")}; }`);
    }
    const body = parts.length === 0 ? "{ }" : `{ ${parts.join(" ")} }`;
    return `@font-feature-values ${this.#fontFamily} ${body}`;
  }
}

/**
 * `<family-name>#` serialized as jsdom 31 does (quoted names unquoted, separated by ", "); null
 * if invalid. Per https://drafts.csswg.org/css-fonts-4/#font-family-name-syntax an unquoted name cannot
 * start with a generic family keyword nor use a CSS-wide keyword or `default`.
 */
function fontFamilyList(text: string): string | null {
  const names = splitSelectorList(text);
  const out: string[] = [];
  for (const name of names) {
    const comps = splitComponents(name);
    if (comps === null || comps.length === 0) return null;
    if (comps.length === 1 && comps[0].type === TK_STRING) out.push(comps[0].value);
    else {
      let words = "";
      for (const c of comps) {
        if (c.type === COMP_SPACE) continue;
        if (c.type !== TK_IDENT || !isCustomIdent(c.lower)) return null;
        if (words === "" && GENERIC_FAMILIES.has(c.lower)) return null;
        words += words === "" ? c.text : " " + c.text;
      }
      out.push(words);
    }
  }
  return out.join(", ");
}

// https://drafts.csswg.org/css-fonts-4/#generic-family-name-syntax
// oxfmt-ignore
const GENERIC_FAMILIES = new Set([
  "serif", "sans-serif", "cursive", "fantasy", "monospace", "system-ui", "emoji", "math",
  "fangsong", "ui-serif", "ui-sans-serif", "ui-monospace", "ui-rounded",
]);

/**
 * A @font-palette-values descriptor's value checked against its grammar
 * (https://drafts.csswg.org/css-fonts-4/#font-palette-values) and serialized; null when invalid.
 */
function fontPaletteDescriptor(name: string, value: string): string | null {
  if (name === "font-family") return fontFamilyList(value);
  const groups = commaGroups(value);
  if (groups === null) return null;
  if (name === "base-palette") {
    // https://drafts.csswg.org/css-fonts-4/#descdef-font-palette-values-base-palette
    const c = groups[0][0];
    if (groups.length !== 1 || groups[0].length !== 1) return null;
    if (c.type === TK_IDENT) return c.lower === "light" || c.lower === "dark" ? c.lower : null;
    return isNonNegativeInteger(c) ? String(c.num) : null;
  }
  // https://drafts.csswg.org/css-fonts-4/#descdef-font-palette-values-override-colors:
  // `[ <integer [0,∞]> <absolute-color-base> ]#`.
  const out: string[] = [];
  for (const g of groups) {
    if (g.length !== 2 || !isNonNegativeInteger(g[0])) return null;
    const color = g[1].type === TK_IDENT && !isAbsoluteColorKeyword(g[1].lower) ? null : normalizeColor(g[1].text);
    if (color === null) return null;
    out.push(`${g[0].num} ${color}`);
  }
  return out.join(", ");
}

/** https://drafts.csswg.org/css-mixins-1/#cssfunctionrule */
export interface FunctionParameter {
  name: string;
  type: string;
  defaultValue?: string;
}

/** https://drafts.csswg.org/css-mixins-1/#cssfunctionrule */
export class CSSFunctionRule extends CSSGroupingRule {
  declare [$name]: string;
  #parameters: string;
  #returnType: string;

  constructor(name: string, parameters: string, returnType: string) {
    super();
    this[$name] = name;
    this.#parameters = parameters;
    this.#returnType = returnType;
  }

  get name(): string {
    return this[$name];
  }

  /** https://drafts.csswg.org/css-mixins-1/#dom-cssfunctionrule-returntype: "*" when omitted. */
  get returnType(): string {
    return this.#returnType === "" ? "*" : syntaxType(this.#returnType);
  }

  /** https://drafts.csswg.org/css-mixins-1/#dom-cssfunctionrule-getparameters */
  getParameters(): FunctionParameter[] {
    const out: FunctionParameter[] = [];
    if (this.#parameters === "") return out;
    for (const text of splitSelectorList(this.#parameters)) {
      const colon = topLevelColon(text);
      const head = (colon === -1 ? text : text.slice(0, colon)).trim();
      const space = head.search(/\s/);
      const name = space === -1 ? head : head.slice(0, space);
      const type = space === -1 ? "*" : syntaxType(head.slice(space).trim());
      const parameter: FunctionParameter = { name, type };
      if (colon !== -1) parameter.defaultValue = text.slice(colon + 1).trim();
      out.push(parameter);
    }
    return out;
  }

  override get cssText(): string {
    let text = `@function ${this[$name]}(${this.#parameters}) `;
    if (this.#returnType !== "") text += `returns ${this.#returnType} `;
    const rules: string[] = [];
    for (const r of this[$rules]) rules.push(r.cssText);
    return text + (rules.length === 0 ? "{ }" : `{ ${rules.join(" ")} }`);
  }
}

/** A `<css-type>`: `type(<syntax>)` exposes its syntax. */
function syntaxType(text: string): string {
  return /^type\(/i.test(text) && text.endsWith(")") ? text.slice(5, -1).trim() : text;
}

function topLevelColon(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === ":" && depth === 0) return i;
  }
  return -1;
}

/** https://drafts.csswg.org/css-mixins-1/#cssfunctiondeclarations */
export class CSSFunctionDeclarations extends DescriptorRule {
  override _descriptors(): typeof CSSStyleDeclaration {
    return CSSFunctionDescriptors;
  }

  override get cssText(): string {
    return this[$block].serialize();
  }
}

// --- descriptor interfaces -------------------------------------------------------------------
// CSSStyleDeclaration subclasses for at-rule blocks, with an accessor (dashed and camel-cased)
// for each descriptor that is not also a property (those keep CSSStyleDeclaration's own).

/** https://drafts.csswg.org/css-fonts-4/#cssfontfacedescriptors */
export class CSSFontFaceDescriptors extends CSSStyleDeclaration {}
/** https://drafts.csswg.org/cssom/#csspagedescriptors */
export class CSSPageDescriptors extends CSSStyleDeclaration {
  override _descriptorValue(name: string, text: string): string | null {
    return pageDescriptor(name, text);
  }
}
/** https://drafts.csswg.org/cssom/#cssmargindescriptors */
export class CSSMarginDescriptors extends CSSStyleDeclaration {
  override _descriptorValue(name: string, text: string): string | null {
    return pageDescriptor(name, text);
  }
}
/** https://drafts.csswg.org/css-anchor-position-1/#csspositiontrydescriptors */
export class CSSPositionTryDescriptors extends CSSStyleDeclaration {
  /** Only the accepted @position-try properties, never `!important`. */
  override setProperty(property: string, value: string | null, priority: string = ""): void {
    if (priority !== "" && priority !== null) return;
    if (isPositionTryProperty(asciiLowercase(String(property)))) super.setProperty(property, value);
  }

  override get cssText(): string {
    return super.cssText;
  }

  override set cssText(text: string) {
    this._checkWritable();
    const block = this[$block];
    block.parse("");
    positionTryBlock(parseDeclarationList(text === null ? "" : String(text)), block);
    this._changed();
  }
}
/** https://drafts.csswg.org/css-mixins-1/#cssfunctiondescriptors */
export class CSSFunctionDescriptors extends CSSStyleDeclaration {}

// Descriptor names that are not properties, per interface.
const FONT_FACE_ONLY = [
  "ascent-override",
  "descent-override",
  "font-display",
  "font-named-instance",
  "font-width",
  "line-gap-override",
  "size-adjust",
  "src",
  "subscript-position-override",
  "subscript-size-override",
  "superscript-position-override",
  "superscript-size-override",
  "unicode-range",
];
const FUNCTION_DESCRIPTORS = ["result"];
const PAGE_ONLY = ["bleed", "marks", "page-margin-safety", "page-orientation", "size"];
const MARGIN_ONLY = ["page-margin-safety"];
const DESCRIPTOR_SETS: ReadonlyArray<readonly [{ prototype: object }, readonly string[]]> = [
  [CSSFontFaceDescriptors, FONT_FACE_ONLY],
  [CSSPageDescriptors, PAGE_ONLY],
  [CSSMarginDescriptors, MARGIN_ONLY],
  [CSSPositionTryDescriptors, ["position-anchor", "position-area"]],
  [CSSFunctionDescriptors, FUNCTION_DESCRIPTORS],
];
for (const [C, names] of DESCRIPTOR_SETS) {
  for (const name of names) {
    const descriptor: PropertyDescriptor = {
      get(this: CSSStyleDeclaration): string {
        return this[$block].getPropertyValue(name);
      },
      set(this: CSSStyleDeclaration, value: unknown) {
        this._setDescriptor(name, value);
      },
      enumerable: true,
      configurable: true,
    };
    Object.defineProperty(C.prototype, name, descriptor);
    Object.defineProperty(C.prototype, cssPropertyToIDLAttribute(name, false), descriptor);
  }
}
// https://drafts.csswg.org/cssom/#csspagedescriptors also declares the margin descriptors, which
// are properties too: own accessors with CSSStyleDeclaration's setProperty steps.
for (const name of ["margin", "margin-top", "margin-right", "margin-bottom", "margin-left"]) {
  const descriptor: PropertyDescriptor = {
    get(this: CSSStyleDeclaration): string {
      return this.getPropertyValue(name);
    },
    set(this: CSSStyleDeclaration, value: unknown) {
      this.setProperty(name, value === null ? "" : String(value));
    },
    enumerable: true,
    configurable: true,
  };
  Object.defineProperty(CSSPageDescriptors.prototype, name, descriptor);
  Object.defineProperty(CSSPageDescriptors.prototype, cssPropertyToIDLAttribute(name, false), descriptor);
}

/**
 * A descriptor block: names in `descriptors` checked by `validate` (kept as written without one),
 * other declarations validated as properties.
 */
function descriptorBlock(
  decls: RawDecl[],
  descriptors: readonly string[],
  validate: ((name: string, value: string) => string | null) | null = null,
  block = new DeclBlock(),
): DeclBlock {
  for (const d of decls) {
    const name = isCustomPropertyName(d.name) ? d.name : asciiLowercase(d.name);
    if (!descriptors.includes(name)) block.setValue(name, d.value, d.important, true);
    else {
      const value = validate === null ? serializeComponents(d.value) : validate(name, d.value);
      if (value !== null) block.putParsed(name, value, d.important);
    }
  }
  return block;
}

/** Removes the declarations `accepts` rejects; true if any were removed. */
function restrictBlock(block: DeclBlock, accepts: (name: string, important: boolean) => boolean): boolean {
  let removed = false;
  const names = block.names;
  for (let i = names.length - 1; i >= 0; i--) {
    if (i < names.length && !accepts(names[i], block.isImportant(i)) && block.remove(names[i])) removed = true;
  }
  return removed;
}

/**
 * https://drafts.csswg.org/css-page-3/#page-property-list: the properties that apply in a page
 * context (as jsdom 31 lists them), with the longhands of the shorthands among them.
 */
const PAGE_PROPERTIES: ReadonlySet<string> = /* @__PURE__ */ (() => {
  const set = new Set<string>(PAGE_ONLY);
  for (const name of [
    "background",
    "background-attachment",
    "background-color",
    "background-image",
    "background-position",
    "background-repeat",
    "border",
    "border-bottom",
    "border-color",
    "border-left",
    "border-right",
    "border-style",
    "border-top",
    "border-width",
    "color",
    "counter-increment",
    "counter-reset",
    "direction",
    "font",
    "font-family",
    "font-size",
    "font-style",
    "font-variant",
    "font-weight",
    "height",
    "letter-spacing",
    "line-height",
    "margin",
    "max-height",
    "max-width",
    "min-height",
    "min-width",
    "outline",
    "padding",
    "quotes",
    "text-align",
    "text-decoration",
    "text-indent",
    "text-transform",
    "visibility",
    "white-space",
    "width",
    "word-spacing",
  ]) {
    set.add(name);
    const longhands = longhandsOf(name);
    if (longhands !== undefined) for (const l of longhands) set.add(l);
  }
  return set;
})();

function pageAccepts(name: string): boolean {
  return isCustomPropertyName(name) || PAGE_PROPERTIES.has(name);
}

/** https://drafts.csswg.org/css-page-3/#page-margin-property-list: the page context's properties and these. */
const MARGIN_PROPERTIES = new Set([
  "content",
  "overflow",
  "overflow-x",
  "overflow-y",
  "unicode-bidi",
  "vertical-align",
  "z-index",
]);

function marginAccepts(name: string): boolean {
  return pageAccepts(name) || MARGIN_PROPERTIES.has(name);
}

/**
 * https://drafts.csswg.org/css-animations-1/#keyframes: a keyframe block accepts any property but
 * the animation properties (save animation-timing-function), and ignores `!important` ones.
 */
function keyframeAccepts(name: string, important: boolean): boolean {
  if (important) return false;
  const unprefixed = name.startsWith("-webkit-") ? name.slice(8) : name;
  return !unprefixed.startsWith("animation") || unprefixed === "animation-timing-function";
}

/** https://drafts.csswg.org/css-page-3/#typedef-page-size-page-size */
const PAGE_SIZES = new Set(["a5", "a4", "a3", "b5", "b4", "jis-b5", "jis-b4", "letter", "legal", "ledger"]);

/** An @page or margin-rule descriptor checked against its grammar and serialized; null if invalid. */
function pageDescriptor(name: string, value: string): string | null {
  const comps = splitComponents(value.trim());
  if (comps === null) return null;
  const parts: Comp[] = [];
  for (const c of comps) if (c.type !== COMP_SPACE) parts.push(c);
  if (parts.length === 0) return null;
  const first = parts[0];
  const keyword = parts.length === 1 && first.type === TK_IDENT ? first.lower : null;
  switch (name) {
    case "size":
      return pageSize(parts);
    case "page-orientation":
      // https://drafts.csswg.org/css-page-3/#page-orientation-prop
      return keyword === "upright" || keyword === "rotate-left" || keyword === "rotate-right" ? keyword : null;
    case "page-margin-safety":
      // https://drafts.csswg.org/css-page-3/#descdef-page-page-margin-safety
      return keyword === "none" || keyword === "auto" || keyword === "clamp" || keyword === "add" ? keyword : null;
    case "bleed":
      // https://drafts.csswg.org/css-page-3/#bleed: `auto | <length>`.
      return keyword === "auto" ? keyword : parts.length === 1 ? lengthComp(first) : null;
    case "marks": {
      // https://drafts.csswg.org/css-page-3/#marks: `none | [ crop || cross ]`.
      if (keyword === "none") return keyword;
      let crop = false;
      let cross = false;
      for (const c of parts) {
        if (c.type === TK_IDENT && c.lower === "crop" && !crop) crop = true;
        else if (c.type === TK_IDENT && c.lower === "cross" && !cross) cross = true;
        else return null;
      }
      return crop && cross ? "crop cross" : crop ? "crop" : "cross";
    }
  }
  return null;
}

/**
 * https://drafts.csswg.org/css-page-3/#page-size-prop: `<length [0,∞]>{1,2} | auto |
 * [ <page-size> || [ portrait | landscape ] ]`, the size before the orientation.
 */
function pageSize(parts: Comp[]): string | null {
  if (parts.length > 2) return null;
  if (parts[0].type !== TK_IDENT) {
    const out: string[] = [];
    for (const c of parts) {
      const length = c.type === TK_DIMENSION && c.num < 0 ? null : lengthComp(c);
      if (length === null) return null;
      out.push(length);
    }
    return out.join(" ");
  }
  if (parts.length === 1 && parts[0].lower === "auto") return "auto";
  let size: string | null = null;
  let orientation: string | null = null;
  for (const c of parts) {
    if (c.type !== TK_IDENT) return null;
    if (size === null && PAGE_SIZES.has(c.lower)) size = c.lower;
    else if (orientation === null && (c.lower === "portrait" || c.lower === "landscape")) orientation = c.lower;
    else return null;
  }
  return size === null ? orientation : orientation === null ? size : `${size} ${orientation}`;
}

/** https://drafts.csswg.org/css-page-3/#margin-at-rules */
const MARGIN_RULES = new Set([
  "top-left-corner",
  "top-left",
  "top-center",
  "top-right",
  "top-right-corner",
  "bottom-left-corner",
  "bottom-left",
  "bottom-center",
  "bottom-right",
  "bottom-right-corner",
  "left-top",
  "left-middle",
  "left-bottom",
  "right-top",
  "right-middle",
  "right-bottom",
]);

/**
 * https://drafts.csswg.org/css-anchor-position-1/#accepted-position-try-properties: inset, margin,
 * sizing and self-alignment properties with position-anchor and position-area; `!important`
 * declarations are invalid.
 */
function positionTryBlock(decls: RawDecl[], block = new DeclBlock()): DeclBlock {
  const accepted: RawDecl[] = [];
  for (const d of decls) if (!d.important && isPositionTryProperty(asciiLowercase(d.name))) accepted.push(d);
  return descriptorBlock(accepted, ["position-anchor", "position-area"], null, block);
}

function isPositionTryProperty(name: string): boolean {
  return (
    POSITION_TRY_PROPERTIES.has(name) ||
    name.startsWith("inset") ||
    name.startsWith("margin") ||
    /^(?:min-|max-)?(?:width|height|block-size|inline-size)$/.test(name)
  );
}

const POSITION_TRY_PROPERTIES = new Set([
  "top",
  "right",
  "bottom",
  "left",
  "align-self",
  "justify-self",
  "place-self",
  "position-anchor",
  "position-area",
]);

function marginRule(raw: RawRule): CSSMarginRule | null {
  const name = asciiLowercase(raw.name);
  if (raw.kind !== RULE_AT || !raw.hasBlock || !MARGIN_RULES.has(name)) return null;
  const block = descriptorBlock(rawDecls(raw), MARGIN_ONLY, pageDescriptor);
  restrictBlock(block, marginAccepts);
  return new CSSMarginRule(name, block);
}

function isDashedIdent(text: string): boolean {
  const comps = splitComponents(text);
  return comps !== null && comps.length === 1 && comps[0].type === TK_IDENT && comps[0].text.startsWith("--");
}

/** `<dashed-function> <function-parameter>#? ) [returns <css-type>]?` (https://drafts.csswg.org/css-mixins-1/#function-rule). */
function parseFunctionPrelude(text: string): { name: string; parameters: string; returnType: string } | null {
  const open = text.indexOf("(");
  if (open === -1 || !isDashedIdent(text.slice(0, open))) return null;
  let depth = 0;
  let close = -1;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) {
      close = i;
      break;
    }
  }
  if (close === -1) return null;
  const rest = text.slice(close + 1).trim();
  let returnType = "";
  if (rest !== "") {
    const m = /^returns\s+(.+)$/i.exec(rest);
    if (m === null) return null;
    returnType = m[1].trim();
  }
  return { name: text.slice(0, open), parameters: text.slice(open + 1, close).trim(), returnType };
}

/** https://drafts.css-houdini.org/css-properties-values-api/#the-css-property-rule-interface */
export class CSSPropertyRule extends CSSRule {
  declare [$name]: string;
  declare [$block]: DeclBlock;
  #names: readonly string[] | null = null;

  constructor(name: string, block: DeclBlock) {
    super();
    this[$name] = name;
    this[$block] = block;
  }

  /**
   * The rule's names, as jsdom 31 exposes them for `@property --a, --b` (a frozen array, the same
   * object each time). Not in the spec yet: https://github.com/w3c/csswg-drafts/issues/12258
   */
  get names(): readonly string[] {
    return (this.#names ??= Object.freeze(splitSelectorList(this[$name])));
  }

  /** https://drafts.css-houdini.org/css-properties-values-api/#dom-csspropertyrule-name: "" for a list of names. */
  get name(): string {
    const names = this.names;
    return names.length === 1 ? names[0] : "";
  }

  get syntax(): string {
    return unquote(this[$block].getPropertyValue("syntax"));
  }

  get inherits(): boolean {
    return this[$block].getPropertyValue("inherits").toLowerCase() === "true";
  }

  get initialValue(): string | null {
    const i = this[$block].indexOf("initial-value");
    return i === -1 ? null : this[$block].values[i];
  }

  override get cssText(): string {
    return declBlockText("@property " + this[$name], this[$block]);
  }
}

function unquote(s: string): string {
  return s.length >= 2 && (s[0] === '"' || s[0] === "'") ? s.slice(1, -1) : s;
}

/** https://drafts.csswg.org/css-animations-1/#interface-csskeyframerule */
export class CSSKeyframeRule extends DescriptorRule {
  declare [$keyText]: string;

  constructor(keyText: string, block: DeclBlock) {
    super(block);
    this[$keyText] = keyText;
  }

  override get type(): number {
    return 8;
  }

  get keyText(): string {
    return this[$keyText];
  }

  set keyText(value: string) {
    const k = normalizeKeyText(String(value));
    if (k === null)
      throw new DOMException(
        `Failed to set the 'keyText' property on 'CSSKeyframeRule': The key '${value}' is invalid and cannot be parsed`,
        "SyntaxError",
      );
    this[$keyText] = k;
    this._changed();
  }

  override get cssText(): string {
    return declBlockText(this[$keyText], this[$block]);
  }

  override _accepts(name: string, important: boolean): boolean {
    return keyframeAccepts(name, important);
  }

  override _restrict(block: DeclBlock): boolean {
    return restrictBlock(block, keyframeAccepts);
  }
}

/** https://drafts.csswg.org/css-animations-1/#interface-csskeyframesrule */
export class CSSKeyframesRule extends CSSRule {
  declare [$name]: string;
  declare [$rules]: CSSKeyframeRule[];
  declare [$list]: CSSRuleList | null;

  constructor(name: string) {
    super();
    this[$name] = name;
    this[$rules] = [];
    this[$list] = null;
  }

  override get type(): number {
    return 7;
  }

  get name(): string {
    return this[$name];
  }

  set name(v: string) {
    this[$name] = String(v);
    this._changed();
  }

  get cssRules(): CSSRuleList {
    return (this[$list] ??= new CSSRuleList(this[$rules]));
  }

  get length(): number {
    return this[$rules].length;
  }

  appendRule(rule: string): void {
    const raw = parseRule(String(rule));
    if (raw === null || raw.kind !== RULE_QUALIFIED) return;
    const created = createKeyframe(raw);
    if (created === null) return;
    created[$parent] = this;
    this[$rules].push(created);
    this[$list]?._sync(this[$rules].length - 1);
    this._changed();
  }

  deleteRule(select: string): void {
    const i = this._findIndex(String(select));
    if (i !== -1) removeChildRule(this, i);
  }

  findRule(select: string): CSSKeyframeRule | null {
    const i = this._findIndex(String(select));
    return i === -1 ? null : this[$rules][i];
  }

  _findIndex(select: string): number {
    const k = normalizeKeyText(select);
    if (k === null) return -1;
    for (let i = this[$rules].length - 1; i >= 0; i--) if (this[$rules][i][$keyText] === k) return i;
    return -1;
  }

  override get cssText(): string {
    return blockText("@keyframes " + serializeKeyframesName(this[$name]), this[$rules]);
  }
}

/**
 * Whether a lowercased keyframes name can be a <custom-ident>: not a CSS-wide keyword, `default`
 * (https://drafts.csswg.org/css-values-4/#custom-idents) or `none`
 * (https://drafts.csswg.org/css-animations-1/#typedef-keyframes-name).
 */
function isKeyframesCustomIdent(lower: string): boolean {
  return !isCSSWideKeyword(lower) && lower !== "default" && lower !== "none";
}

/**
 * https://drafts.csswg.org/css-animations-1/#dom-csskeyframesrule-name: the name serializes as an
 * identifier when it is a valid <custom-ident>, else as a string (`@keyframes "initial"`).
 */
function serializeKeyframesName(name: string): string {
  return name !== "" && isKeyframesCustomIdent(asciiLowercase(name))
    ? serializeIdentifier(name)
    : serializeString(name);
}

// --- rule creation -----------------------------------------------------------------------------

/** The sheet's @namespace declarations as selector compile options (undefined when none). */
function namespaceOptions(
  sheet: CSSStyleSheet | null,
): { namespaces?: Map<string, string | null>; defaultNamespace?: string | null } | undefined {
  return sheet !== null && (sheet[$namespaces] !== null || sheet[$defaultNamespace] !== undefined)
    ? { namespaces: sheet[$namespaces] ?? undefined, defaultNamespace: sheet[$defaultNamespace] }
    : undefined;
}

/**
 * Validates and compiles a style rule prelude against the sheet's @namespace rules
 * (https://drafts.csswg.org/css-namespaces-3/#prefixes). Returns the compiled list so top-level
 * rules can reuse it directly without compiling a second time when indexed.
 */
function validateSelectorFor(
  text: string,
  nested: boolean,
  sheet: CSSStyleSheet | null,
  batch?: CompileOptions,
): CompiledSelectorList | null {
  if (text === "") return null;
  const options = namespaceOptions(sheet) ?? batch;
  if (nested) return compileSelectorList(resolveNested(text, ["*"]).join(", "), options);
  if (containsNesting(text)) return compileSelectorList(resolveNested(text, [":scope"]).join(", "), options);
  return compileSelectorList(text, options);
}

/** https://drafts.csswg.org/css-animations-1/#typedef-keyframe-selector */
function normalizeKeyText(text: string): string | null {
  const parts = text.split(",");
  const out: string[] = [];
  for (const p of parts) {
    const s = p.trim().toLowerCase();
    if (s === "from") out.push("0%");
    else if (s === "to") out.push("100%");
    else {
      const m = /^([+]?\d*\.?\d+(?:e[+-]?\d+)?)%$/.exec(s);
      if (m === null) return null;
      const n = Number(m[1]);
      if (n < 0 || n > 100) return null;
      out.push(String(n) + "%");
    }
  }
  return out.join(", ");
}

function createKeyframe(raw: RawRule): CSSKeyframeRule | null {
  const key = normalizeKeyText(raw.prelude);
  if (key === null) return null;
  const block = new DeclBlock();
  block.addRaw(rawDecls(raw));
  restrictBlock(block, keyframeAccepts);
  return new CSSKeyframeRule(key, block);
}

/** The declarations before the block's first nested rule (all of them when there is none). */
function leadingDecls(raw: RawRule): RawDecl[] {
  const decls = rawDecls(raw);
  return raw.leading === decls.length ? decls : decls.slice(0, raw.leading);
}

function nestedDeclarations(parent: CSSGroupingRule, decls: RawDecl[]): CSSRule {
  // https://drafts.csswg.org/css-mixins-1/#cssfunctiondeclarations: in a @function body (or a
  // conditional rule in one) declarations are custom properties and the `result` descriptor.
  for (let r: CSSRule | null = parent; r !== null; r = r[$parent]) {
    if (r instanceof CSSFunctionRule) {
      const fd = new CSSFunctionDeclarations(descriptorBlock(decls, FUNCTION_DESCRIPTORS));
      fd[$parent] = parent;
      return fd;
    }
  }
  const block = new DeclBlock();
  block.addRaw(decls);
  const nd = new CSSNestedDeclarations(block);
  nd[$parent] = parent;
  return nd;
}

/** Creates child rules of a grouping rule (and the nested declarations of a nested group). */
function fillChildren(
  rule: CSSGroupingRule,
  raw: RawRule,
  sheet: CSSStyleSheet | null,
  nested: boolean,
  batch?: CompileOptions,
): void {
  const inStyle = nested || rule instanceof CSSStyleRule;
  if (nested && raw.leading !== 0 && !(rule instanceof CSSStyleRule))
    rule[$rules].push(nestedDeclarations(rule, leadingDecls(raw)));
  for (const child of raw.rules) {
    // Declarations after a nested rule keep their position in the rule list
    // (https://drafts.csswg.org/css-nesting-1/#nested-declarations-rule); outside style rules they are invalid.
    if (child.kind === RULE_DECLS) {
      if (inStyle) rule[$rules].push(nestedDeclarations(rule, rawDecls(child)));
      continue;
    }
    const c = createRule(child, rule, sheet, inStyle, batch);
    if (c === null || c instanceof CSSImportRule || c instanceof CSSNamespaceRule) continue;
    rule[$rules].push(c);
  }
}

/** Parses an @import prelude: url-or-string [layer|layer(name)] [supports(...)] media-list. */
function parseImportPrelude(
  prelude: string,
): { href: string; layer: string | null; supports: string | null; media: string } | null {
  const comps = splitComponents(prelude);
  if (comps === null) return null;
  let i = 0;
  while (i < comps.length && comps[i].type === COMP_SPACE) i++;
  const first = comps[i];
  if (first === undefined) return null;
  let href: string;
  if (first.type === TK_STRING || first.type === TK_URL) href = first.value;
  else if (first.type === TK_FUNCTION && first.lower === "url") {
    const inner = splitComponents(first.text.slice(4, -1).trim());
    if (inner === null || inner.length !== 1 || inner[0].type !== TK_STRING) return null;
    href = inner[0].value;
  } else return null;
  i++;
  let layer: string | null = null;
  let supports: string | null = null;
  const rest = comps.slice(i);
  let j = 0;
  const skipWs = (): void => {
    while (j < rest.length && rest[j].type === COMP_SPACE) j++;
  };
  skipWs();
  if (j < rest.length && rest[j].type === TK_IDENT && rest[j].lower === "layer") {
    layer = "";
    j++;
  } else if (j < rest.length && rest[j].type === TK_FUNCTION && rest[j].lower === "layer") {
    layer = rest[j].text.slice(6, -1).trim();
    j++;
  }
  skipWs();
  if (j < rest.length && rest[j].type === TK_FUNCTION && rest[j].lower === "supports") {
    supports = rest[j].text.slice(9, -1).trim();
    j++;
  }
  let media = "";
  for (; j < rest.length; j++) media += rest[j].text;
  return { href, layer, supports, media: media.trim() };
}

/**
 * Whether a rule appended at the end of a sheet can be added to a rule index already built over
 * the sheet by indexing just the rule (cascade.ts extendIndex): anything but layers, @import and
 * @namespace, which change the order or meaning of the rules already indexed, also nested in
 * style rules, @media and @supports.
 */
export function appendableRule(rule: CSSRule): boolean {
  if (
    rule instanceof CSSLayerBlockRule ||
    rule instanceof CSSLayerStatementRule ||
    rule instanceof CSSImportRule ||
    rule instanceof CSSNamespaceRule
  )
    return false;
  if (rule instanceof CSSStyleRule || rule instanceof CSSMediaRule || rule instanceof CSSSupportsRule) {
    const children = rule[$rules];
    for (let i = 0; i < children.length; i++) if (!appendableRule(children[i])) return false;
  }
  return true;
}

/** https://drafts.csswg.org/cssom/#parse-a-css-rule + CSSOM rule construction. */
export function createRule(
  raw: RawRule,
  parent: CSSRule | null,
  sheet: CSSStyleSheet | null,
  nested: boolean,
  batch?: CompileOptions,
): CSSRule | null {
  let rule: CSSRule | null = null;
  if (raw.kind === RULE_QUALIFIED) {
    if (!raw.hasBlock) return null;
    const compiled = validateSelectorFor(raw.prelude, nested, sheet, batch);
    if (compiled === null) return null;
    let sr: CSSStyleRule;
    if (raw.lazy !== null) sr = new CSSStyleRule(raw.prelude, null, raw.lazy);
    else {
      const block = new DeclBlock();
      // https://drafts.csswg.org/css-syntax-3/#consume-qualified-rule: only the leading
      // declarations are the style rule's own; later runs become CSSNestedDeclarations.
      block.addRaw(leadingDecls(raw));
      sr = new CSSStyleRule(raw.prelude, block);
    }
    if (!nested && !containsNesting(raw.prelude)) {
      sr[$compiled] = compiled;
      sr[$compiledFor] = raw.prelude;
    }
    sr[$parent] = parent;
    fillChildren(sr, raw, sheet, true, batch);
    return sr;
  }
  const name = raw.name.toLowerCase();
  const prelude = raw.prelude;
  switch (name) {
    case "media": {
      if (!raw.hasBlock) return null;
      const r = new CSSMediaRule(prelude);
      r[$parent] = parent;
      fillChildren(r, raw, sheet, nested, batch);
      rule = r;
      break;
    }
    case "supports": {
      if (!raw.hasBlock || prelude === "") return null;
      const r = new CSSSupportsRule(prelude);
      r[$parent] = parent;
      fillChildren(r, raw, sheet, nested, batch);
      rule = r;
      break;
    }
    case "container": {
      if (!raw.hasBlock) return null;
      const r = new CSSContainerRule(prelude);
      r[$parent] = parent;
      fillChildren(r, raw, sheet, nested, batch);
      rule = r;
      break;
    }
    case "layer": {
      const names = prelude === "" ? [] : prelude.split(",").map((s) => s.trim());
      for (const n of names)
        if (!/^-?[_a-zA-Z\u0080-￿][-_a-zA-Z0-9\u0080-￿]*(\.-?[_a-zA-Z\u0080-￿][-_a-zA-Z0-9\u0080-￿]*)*$/.test(n))
          return null;
      if (raw.hasBlock) {
        if (names.length > 1) return null;
        const r = new CSSLayerBlockRule(names[0] ?? "");
        r[$parent] = parent;
        fillChildren(r, raw, sheet, nested, batch);
        rule = r;
      } else {
        if (names.length === 0) return null;
        rule = new CSSLayerStatementRule(names);
      }
      break;
    }
    case "scope": {
      if (!raw.hasBlock) return null;
      const r = new CSSScopeRule(prelude);
      r[$parent] = parent;
      fillChildren(r, raw, sheet, true, batch);
      rule = r;
      break;
    }
    case "starting-style": {
      if (!raw.hasBlock) return null;
      const r = new CSSStartingStyleRule();
      r[$parent] = parent;
      fillChildren(r, raw, sheet, nested, batch);
      rule = r;
      break;
    }
    case "keyframes":
    case "-webkit-keyframes":
    case "-moz-keyframes": {
      if (!raw.hasBlock || nested) return null;
      const comps = splitComponents(prelude);
      if (comps === null || comps.length !== 1 || (comps[0].type !== TK_IDENT && comps[0].type !== TK_STRING))
        return null;
      // https://drafts.csswg.org/css-animations-1/#typedef-keyframes-name: a <custom-ident>
      // (not `none`) or a <string>; the rule's name is the ident's or string's value.
      if (comps[0].type === TK_IDENT && !isKeyframesCustomIdent(comps[0].lower)) return null;
      const r = new CSSKeyframesRule(comps[0].value);
      for (const child of raw.rules) {
        if (child.kind !== RULE_QUALIFIED) continue;
        const k = createKeyframe(child);
        if (k === null) continue;
        k[$parent] = r;
        r[$rules].push(k);
      }
      rule = r;
      break;
    }
    case "font-face": {
      if (!raw.hasBlock || prelude !== "") return null;
      const block = new DeclBlock();
      for (const d of rawDecls(raw)) {
        const value = serializeComponents(d.value);
        if (value !== null) block.putParsed(asciiLowercase(d.name), value, d.important);
      }
      rule = new CSSFontFaceRule(block);
      break;
    }
    case "page": {
      if (!raw.hasBlock || nested) return null;
      const block = descriptorBlock(leadingDecls(raw), PAGE_ONLY, pageDescriptor);
      restrictBlock(block, pageAccepts);
      const r = new CSSPageRule(prelude, block);
      for (const child of raw.rules) {
        const m = marginRule(child);
        if (m === null) continue;
        m[$parent] = r;
        r[$rules].push(m);
      }
      rule = r;
      break;
    }
    case "counter-style": {
      if (!raw.hasBlock || nested) return null;
      const name = counterStyleName(prelude);
      if (name === null) return null;
      rule = new CSSCounterStyleRule(name, descriptorValues(raw, COUNTER_STYLE_DESCRIPTORS, counterStyleDescriptor));
      break;
    }
    case "font-palette-values": {
      if (!raw.hasBlock || nested || !isDashedIdent(prelude)) return null;
      // https://drafts.csswg.org/css-fonts-4/#font-palette-values: invalid without font-family.
      const values = descriptorValues(raw, FONT_PALETTE_DESCRIPTORS, fontPaletteDescriptor);
      if (!values.has("font-family")) return null;
      rule = new CSSFontPaletteValuesRule(prelude, values);
      break;
    }
    case "position-try": {
      if (!raw.hasBlock || nested || !isDashedIdent(prelude)) return null;
      rule = new CSSPositionTryRule(prelude, positionTryBlock(rawDecls(raw)));
      break;
    }
    case "view-transition": {
      if (!raw.hasBlock || nested || prelude !== "") return null;
      rule = new CSSViewTransitionRule(descriptorValues(raw, ["navigation", "types"], viewTransitionDescriptor));
      break;
    }
    case "font-feature-values": {
      if (!raw.hasBlock || nested) return null;
      const family = fontFamilyList(prelude);
      if (family === null) return null;
      let display = "";
      for (const d of leadingDecls(raw)) if (asciiLowercase(d.name) === "font-display") display = d.value.trim();
      const blocks = new Map<string, Map<string, string>>();
      for (const child of raw.rules) {
        const name = asciiLowercase(child.name);
        if (child.kind !== RULE_AT || !child.hasBlock || !(FEATURE_VALUE_BLOCKS as readonly string[]).includes(name))
          continue;
        let values = blocks.get(name);
        if (values === undefined) blocks.set(name, (values = new Map()));
        for (const d of rawDecls(child)) values.set(d.name, d.value.trim());
      }
      rule = new CSSFontFeatureValuesRule(family, display, blocks);
      break;
    }
    case "function": {
      if (!raw.hasBlock || nested) return null;
      const head = parseFunctionPrelude(prelude);
      if (head === null) return null;
      const r = new CSSFunctionRule(head.name, head.parameters, head.returnType);
      r[$parent] = parent;
      if (raw.leading !== 0) r[$rules].push(nestedDeclarations(r, leadingDecls(raw)));
      for (const child of raw.rules) {
        if (child.kind === RULE_DECLS) {
          r[$rules].push(nestedDeclarations(r, rawDecls(child)));
          continue;
        }
        const name = asciiLowercase(child.name);
        if (child.kind !== RULE_AT || (name !== "media" && name !== "supports" && name !== "container")) continue;
        const c = createRule(child, r, sheet, true, batch);
        if (c !== null) r[$rules].push(c);
      }
      rule = r;
      break;
    }
    case "property": {
      if (!raw.hasBlock || !prelude.startsWith("--")) return null;
      const block = new DeclBlock();
      for (const d of rawDecls(raw)) block.putParsed(d.name.toLowerCase(), d.value, false);
      rule = new CSSPropertyRule(prelude, block);
      break;
    }
    case "import": {
      if (raw.hasBlock || nested) return null;
      const p = parseImportPrelude(prelude);
      if (p === null) return null;
      rule = new CSSImportRule(p.href, p.media, p.layer, p.supports);
      break;
    }
    case "namespace": {
      if (raw.hasBlock || nested) return null;
      const comps = splitComponents(prelude);
      if (comps === null) return null;
      const sig = comps.filter((c) => c.type !== COMP_SPACE);
      let prefix = "";
      let k = 0;
      if (sig.length === 2 && sig[0].type === TK_IDENT) {
        prefix = sig[0].text;
        k = 1;
      } else if (sig.length !== 1) return null;
      const u = sig[k];
      let uri: string;
      if (u.type === TK_STRING || u.type === TK_URL) uri = u.value;
      else if (u.type === TK_FUNCTION && u.lower === "url") {
        const inner = splitComponents(u.text.slice(4, -1).trim());
        if (inner === null || inner.length !== 1 || inner[0].type !== TK_STRING) return null;
        uri = inner[0].value;
      } else return null;
      rule = new CSSNamespaceRule(prefix, uri);
      break;
    }
    default:
      // @charset and unknown at-rules are not represented in the CSSOM.
      return null;
  }
  if (rule !== null) rule[$parent] = parent;
  return rule;
}

// https://drafts.csswg.org/cssom/#dom-cssrule-csstext: "On setting the cssText attribute must
// do nothing." A subclass `get cssText` alone shadows CSSRule's accessor pair and would make
// assignment throw in strict code, so each subclass gets the inherited no-op setter back.
{
  const base = Object.getOwnPropertyDescriptor(CSSRule.prototype, "cssText")!;
  for (const C of [
    CSSStyleRule,
    CSSNestedDeclarations,
    CSSMediaRule,
    CSSSupportsRule,
    CSSContainerRule,
    CSSLayerBlockRule,
    CSSLayerStatementRule,
    CSSScopeRule,
    CSSStartingStyleRule,
    CSSImportRule,
    CSSNamespaceRule,
    DescriptorRule,
    CSSFontFaceRule,
    CSSPageRule,
    CSSMarginRule,
    CSSPositionTryRule,
    DescriptorAttributesRule,
    CSSCounterStyleRule,
    CSSFontPaletteValuesRule,
    CSSViewTransitionRule,
    CSSFontFeatureValuesRule,
    CSSFunctionRule,
    CSSFunctionDeclarations,
    CSSPropertyRule,
    CSSKeyframeRule,
    CSSKeyframesRule,
  ]) {
    const own = Object.getOwnPropertyDescriptor(C.prototype, "cssText");
    if (own !== undefined && own.set === undefined)
      Object.defineProperty(C.prototype, "cssText", { ...own, set: base.set });
  }
}

export interface CSSRuleList {
  readonly [index: number]: CSSRule;
}
export interface MediaList {
  readonly [index: number]: string;
}
export interface StyleSheetList {
  readonly [index: number]: CSSStyleSheet;
}
