import type { ExternalNames } from "../html/forms/past-names.ts";
// https://dom.spec.whatwg.org/#interface-document
// https://html.spec.whatwg.org/#the-document-object

import { argumentsRequired, defineHidden, hideProperty } from "../webidl-runtime.ts";
import { checkPointArguments } from "../webidl-convert.ts";
import { installEventHandlers } from "../events/handlers.ts";
import { DOCUMENT_NODE, ELEMENT_NODE, HTML_NS, SVG_NS, DOCUMENT_TYPE_NODE, F_CONNECTED } from "./constants.ts";
import { Node } from "./Node.ts";
import type { NodeImpl } from "./NodeImpl.ts";
import type { Element } from "./Element.ts";
import { Text, Comment, CDATASection, ProcessingInstruction } from "./CharacterData.ts";
import { DocumentFragment } from "./DocumentFragment.ts";
import { DocumentType } from "./DocumentType.ts";
import { Attr } from "./Attr.ts";
import {
  ceReactionsPending,
  createElementImplSync,
  createHtmlWrapperByTag,
  flushCEReactions,
  svgElementClasses,
} from "./create.ts";
import {
  addToElementIndex,
  indexConnectedElements,
  removeFromElementIndex,
  asciiLowercase,
  attr,
  isValidAttributeLocalName,
  type ElementIndex,
} from "./attributes.ts";
import { firstElementChild, nextElementInTree, treeRoot } from "./traverse.ts";
import { cloneNode } from "./clone.ts";
import { adopt, connectingRoot } from "./tree.ts";
import {
  installNonElementParentNode,
  installParentNode,
  type NonElementParentNode,
  type ParentNode,
} from "./mixins.ts";
import { cachedCollection, getElementsByClassName, getElementsByTagName, getElementsByTagNameNS } from "./Element.ts";
import { isValidDoctypeName, isValidElementLocalName, isXMLName, validateAndExtract } from "./names.ts";
import { Range } from "../traversal/Range.ts";
import { TreeWalker, NodeIterator, type NodeFilterArg } from "../traversal/TreeWalker.ts";
import { Selection } from "../traversal/Selection.ts";
import { withNamedProperties, HTMLCollection } from "../collections/HTMLCollection.ts";
import { inheritsAboutBase } from "../window/origin.ts";
import type { Window } from "../window/Window.ts";
import type { Location } from "../window/Location.ts";
import { T, tagId } from "./tags.ts";
import type { NodeList } from "../collections/NodeList.ts";
import { NameNodeList } from "../html/forms/collections.ts";
import type { ElementCreationOptions } from "../webidl.ts";
import { setToStringTag } from "../webidl-runtime.ts";
import type { Event } from "../events/Event.ts";
import { createEvent } from "../events/createEvent.ts";
import { parseDocument } from "../parser/index.ts";
import {
  $aboutBase,
  $baseFor,
  $baseOverride,
  $baseURL,
  $baseVersion,
  $benign,
  $contentType,
  $css,
  $derived,
  $disabledFieldsetSeen,
  $inlineStyleCount,
  $tableCollapseTagSeen,
  $doc,
  $externalFormNames,
  $focused,
  $forLabels,
  $formAttrSeen,
  $controlNamesVersion,
  $labelsVersion,
  $formControlsVersion,
  $nameBlanked,
  $nameBlankedValue,
  $forms,
  $idMutations,
  $idScanSize,
  $ids,
  $impl,
  $implementation,
  $isHTML,
  $mode,
  $radios,
  $ranges,
  $iterators,
  $observed,
  $descendantCollections,
  $shadowSeen,
  $customSeen,
  $selection,
  $styleVersion,
  $templateContentsOwner,
  $treeVersion,
  $url,
  $version,
  $window,
  $writeBuffer,
} from "../keys.ts";

export class Document extends Node {
  /** Browsing context's window, or null for documents created via DOMImplementation / new Document(). */
  declare [$window]: Window | null;
  /** Bumped on every tree, attribute and character-data mutation of nodes owned by this document. */
  declare [$version]: number;
  /**
   * Bumped by tree mutations only (nodes/tree.ts), not attribute, character data or form state
   * changes: stamps live collections whose members depend only on the tree and tag names.
   */
  declare [$treeVersion]: number;
  /** Bumped when author style sheets change (src/css). */
  declare [$styleVersion]: number;
  /** Version bumps that left every computed style as it was (css/style-deps.ts). */
  declare [$benign]: number;
  /** Connected elements by id (lazy: null until first id lookup, dropped on bulk id churn). */
  declare [$ids]: ElementIndex | null;
  /** Number of `_idAdd` / `_idRemove` mutations since the last id lookup while `[$ids]` is active. */
  declare [$idMutations]: number;
  /** Connected element count (including shadow trees) while `[$ids]` is active. */
  declare [$idScanSize]: number;
  /** Focused element (https://html.spec.whatwg.org/#focused-area-of-the-document), null = viewport/body. */
  declare [$focused]: NodeImpl | null;
  declare [$isHTML]: boolean;
  declare [$contentType]: string;
  declare [$url]: string;
  declare [$mode]: "no-quirks" | "quirks" | "limited-quirks";
  declare [$implementation]: DOMImplementation | null;
  /** Opaque per-document state owned by src/css (style sheet list, rule index). */
  declare [$css]: object | null;
  declare [$templateContentsOwner]?: Document;
  /** Markup written since document.open() (null when no open() is in effect). */
  declare [$writeBuffer]: string | null;
  /** https://w3c.github.io/selection-api/#dfn-selection — created on first getSelection(). */
  declare [$selection]: Selection | null;
  /** Live ranges whose boundary points are in this document (traversal/live.ts); null when none. */
  declare [$ranges]: object | null;
  /** NodeIterators whose root is in this document (traversal/live.ts); null when none. */
  declare [$iterators]: object | null;
  /**
   * A node of this document has had a MutationObserver registration (sticky; observers/queue.ts).
   * Mutations of a document that never had one skip record queueing even while observers in
   * other windows are active.
   */
  declare [$observed]: boolean;
  /** An element of this document has had a shadow root attached (sticky; gates slot assignment, nodes/slots.ts). */
  declare [$shadowSeen]: boolean;
  /** A live descendant collection may need more index getters on insertion. */
  declare [$descendantCollections]: boolean;
  /**
   * Custom elements are in use for this document (sticky): its window's registry has a definition,
   * or an element of it got an "is" value or a definition (html/custom-elements.ts).
   */
  declare [$customSeen]: boolean;
  /**
   * Derived per-document caches (selector results, snapshot holders, ...) keyed by owner token; see
   * nodes/derived.ts. Dropped whenever a node is removed from a tree of this document, so caches
   * never keep removed subtrees alive.
   */
  declare [$derived]: WeakMap<object, unknown> | null;
  /**
   * Connected <label> elements by `for` attribute value, or null before the first. Multiple labels
   * for one ID are stored in no particular order. Used by `element.labels`.
   */
  declare [$forLabels]: ElementIndex | null;
  /** An element of this document has had a `form` attribute (never reset): formOwnerScope. */
  declare [$formAttrSeen]: boolean;
  /** A `<fieldset>` of this document has had a `disabled` attribute (never reset): inDisabledFieldset. */
  declare [$disabledFieldsetSeen]: boolean;
  declare [$inlineStyleCount]: number;
  /** A table element subject to the UA visibility:collapse rule has belonged to this document. */
  declare [$tableCollapseTagSeen]: boolean;
  /** Non-structural changes to form ownership or the category of listed controls. */
  declare [$formControlsVersion]: number;
  /** Changes to label associations other than the tree's (keys.ts $labelsVersion). */
  declare [$labelsVersion]: number;
  /** `id` and `name` attribute changes: stamps a form's index of its controls by name. */
  declare [$controlNamesVersion]: number;
  /** An element whose `name` was set to "" and not yet set again, with the name it had (attributes.ts). */
  declare [$nameBlanked]: NodeImpl | null;
  declare [$nameBlankedValue]: string;
  /** Named controls whose form owner can change on a mutation elsewhere in the tree. */
  declare [$externalFormNames]?: ExternalNames;
  /**
   * Connected radio buttons with a non-empty name, by name, each list in no particular order, or
   * null before the first (html/forms/HTMLInputElement.ts). A radio's group is looked up here
   * instead of walking the tree.
   */
  declare [$radios]: Map<string, Set<NodeImpl>> | null;
  /** document.forms (named-properties proxy), created on first read. */
  declare [$forms]: HTMLCollection | null;
  /** https://html.spec.whatwg.org/#concept-document-about-base-url (about:blank / about:srcdoc documents of nested browsing contexts). */
  declare [$aboutBase]: string | null;
  /** https://dom.spec.whatwg.org/#document-base-url-override (set when cloning a document). */
  declare [$baseOverride]: string | null;
  /** Cached document base URL, stamped with the tree version and document URL. */
  declare [$baseURL]: string;
  /** null = no HTML base seen; -1 = dirty; otherwise the tree version of the cached URL. */
  declare [$baseVersion]: number | null;
  declare [$baseFor]: string;

  constructor() {
    super(DOCUMENT_NODE, null);
    // Documents are few: their internals are non-enumerable so object walks (Jest's diff printer)
    // stop here instead of following [$window] into the host global (see Window's constructor).
    // Node's fields are hidden after the fact; Document's own are defined hidden up front, which
    // is several times cheaper than reconfiguring them (the fields are `declare`d, so class
    // syntax does not create them as enumerable properties first).
    hideProperty(this, $impl);
    // A document is the root of its own tree, so it is always connected.
    this[$impl].flags |= F_CONNECTED;
    defineHidden(this, $window, null);
    defineHidden(this, $version, 0);
    defineHidden(this, $treeVersion, 0);
    defineHidden(this, $styleVersion, 0);
    defineHidden(this, $benign, 0);
    defineHidden(this, $ids, null);
    defineHidden(this, $idMutations, 0);
    defineHidden(this, $idScanSize, 0);
    defineHidden(this, $focused, null);
    defineHidden(this, $isHTML, false);
    defineHidden(this, $contentType, "application/xml");
    defineHidden(this, $url, "about:blank");
    defineHidden(this, $mode, "no-quirks");
    defineHidden(this, $implementation, null);
    defineHidden(this, $css, null);
    defineHidden(this, $writeBuffer, null);
    defineHidden(this, $selection, null);
    defineHidden(this, $ranges, null);
    defineHidden(this, $iterators, null);
    defineHidden(this, $observed, false);
    defineHidden(this, $shadowSeen, false);
    defineHidden(this, $descendantCollections, false);
    defineHidden(this, $customSeen, false);
    defineHidden(this, $derived, null);
    defineHidden(this, $forLabels, null);
    defineHidden(this, $formAttrSeen, false);
    defineHidden(this, $disabledFieldsetSeen, false);
    defineHidden(this, $inlineStyleCount, 0);
    defineHidden(this, $tableCollapseTagSeen, false);
    defineHidden(this, $formControlsVersion, 0);
    defineHidden(this, $controlNamesVersion, 0);
    defineHidden(this, $labelsVersion, 0);
    defineHidden(this, $nameBlanked, null);
    defineHidden(this, $nameBlankedValue, "");
    defineHidden(this, $radios, null);
    defineHidden(this, $forms, null);
    defineHidden(this, $aboutBase, null);
    defineHidden(this, $baseOverride, null);
    defineHidden(this, $baseURL, "");
    defineHidden(this, $baseVersion, null);
    defineHidden(this, $baseFor, "");
  }

  /** @internal Create an HTML document (what a Window and DOMImplementation.createHTMLDocument use). */
  static _createHTML(window: Window | null, url = "about:blank"): Document {
    const doc = new Document();
    doc[$window] = window;
    doc[$isHTML] = true;
    doc[$contentType] = "text/html";
    doc[$url] = url;
    return doc;
  }

  // --- id index ---------------------------------------------------------------------------
  // Lazy: null until the first id lookup (`getElementById`, `#id` / `[id=...]` selector,
  // `label.control`, ARIA idrefs, `:target`). Maintained incrementally while active, and dropped
  // back to null when sustained id churn without a lookup exceeds a fraction of the tree size
  // (e.g. clearing and rebuilding 1,000 rows between tests), keeping both bulk builds and
  // interleaved mutate+lookup workloads amortized O(1).

  /** @internal Ensure the connected id index is populated and return it. */
  _idIndex(): ElementIndex {
    this[$idMutations] = 0;
    return this[$ids] ?? buildIdIndex(this);
  }

  /** @internal */
  _idAdd(el: NodeImpl): void {
    const ids = indexForMutation(this);
    if (ids !== null) addToElementIndex(ids, el.id, el);
  }

  /** @internal */
  _idRemove(el: NodeImpl): void {
    const ids = indexForMutation(this);
    if (ids !== null) removeFromElementIndex(ids, el.id, el);
  }

  /** @internal First connected element in document tree order with this id. */
  _idLookup(id: string): NodeImpl | null {
    const ids = this._idIndex();
    const found = ids.get(id);
    if (found === undefined) return null;
    if (!Array.isArray(found)) {
      return !this[$shadowSeen] || treeRoot(found) === this[$impl] ? found : null;
    }
    // Duplicate ids: resolve document tree order by walking (rare).
    const root = this[$impl];
    for (let n = nextElementInTree(root, root); n !== null; n = nextElementInTree(n, root)) {
      if (n.id === id) return n;
    }
    return null;
  }

  // --- properties -------------------------------------------------------------------------

  get URL(): string {
    return this[$url];
  }

  get documentURI(): string {
    return this[$url];
  }

  /**
   * https://html.spec.whatwg.org/#document-base-url — unrelated attribute and text
   * writes (e.g. decorating links) cannot change which base to use.
   */
  override get baseURI(): string {
    if (this[$baseVersion] === null) return this[$baseOverride] ?? fallbackBaseURL(this);
    // Connected steps can read between sibling insertions sharing one tree version.
    if (connectingRoot() !== null) return documentBaseURL(this);
    if (this[$baseVersion] === this[$treeVersion] && this[$baseFor] === this[$url]) return this[$baseURL];
    const url = documentBaseURL(this);
    this[$baseURL] = url;
    this[$baseVersion] = this[$treeVersion];
    this[$baseFor] = this[$url];
    return url;
  }

  get compatMode(): string {
    return this[$mode] === "quirks" ? "BackCompat" : "CSS1Compat";
  }

  get characterSet(): string {
    return "UTF-8";
  }

  get charset(): string {
    return "UTF-8";
  }

  get inputEncoding(): string {
    return "UTF-8";
  }

  get contentType(): string {
    return this[$contentType];
  }

  get defaultView(): Window | null {
    return this[$window];
  }

  get implementation(): DOMImplementation {
    return (this[$implementation] ??= new DOMImplementation(this));
  }

  get doctype(): DocumentType | null {
    for (let c = this[$impl].first; c !== null; c = c.next)
      if (c.type === DOCUMENT_TYPE_NODE) return c.node as DocumentType;
    return null;
  }

  get documentElement(): Element | null {
    const el = firstElementChild(this[$impl]);
    return el === null ? null : (el.node as Element);
  }

  /** https://html.spec.whatwg.org/#dom-document-head */
  get head(): Element | null {
    const html = firstElementChild(this[$impl]);
    if (html === null || html.tag !== T.html) return null;
    for (let c = html.first; c !== null; c = c.next)
      if (c.type === ELEMENT_NODE && c.tag === T.head) return c.node as Element;
    return null;
  }

  /** https://html.spec.whatwg.org/#dom-document-body */
  get body(): Element | null {
    const html = firstElementChild(this[$impl]);
    if (html === null || html.tag !== T.html) return null;
    for (let c = html.first; c !== null; c = c.next) {
      if (c.type === ELEMENT_NODE && (c.tag === T.body || c.tag === T.frameset)) return c.node as Element;
    }
    return null;
  }

  /** https://html.spec.whatwg.org/#dom-document-body (setter) */
  set body(value: Element | null) {
    const impl = value === null || value === undefined ? null : value[$impl];
    // Step 1.
    if (impl === null || impl.ns !== HTML_NS || (impl.tag !== T.body && impl.tag !== T.frameset)) {
      throw new DOMException("The new body element must be a 'body' or 'frameset' element.", "HierarchyRequestError");
    }
    // Step 2.
    const current = this.body;
    if (value === current) return;
    // Step 3.
    if (current !== null) {
      current.parentNode!.replaceChild(value!, current);
      return;
    }
    // Steps 4-5.
    const root = this.documentElement;
    if (root === null) throw new DOMException("The document has no document element.", "HierarchyRequestError");
    root.appendChild(value!);
  }

  // --- factories --------------------------------------------------------------------------

  /** https://dom.spec.whatwg.org/#dom-document-createelement */
  createElement(localName: string, _options?: string | ElementCreationOptions): Element {
    if (this[$isHTML] && _options === undefined && typeof localName === "string") {
      const tag = tagId(localName);
      if (tag !== 0) return createHtmlWrapperByTag(this, localName, tag);
    }
    let name = String(localName);
    if (!isValidElementLocalName(name)) {
      throw new DOMException(`"${name}" is not a valid element name.`, "InvalidCharacterError");
    }
    if (this[$isHTML]) name = asciiLowercase(name);
    const ns = this[$isHTML] || this[$contentType] === "application/xhtml+xml" ? HTML_NS : null;
    // Synchronous custom element construction + customized built-ins (`is`): html/custom-elements.ts.
    const is =
      typeof _options === "object" && _options !== null && _options.is !== undefined ? String(_options.is) : null;
    return createElementImplSync(this, name, ns, null, is).node as Element;
  }

  /** https://dom.spec.whatwg.org/#dom-document-createelementns */
  createElementNS(
    namespace: string | null,
    qualifiedName: string,
    _options?: string | ElementCreationOptions,
  ): Element {
    // The SVG registry contains only valid unprefixed names, matched case-sensitively.
    // Only HTML elements can have a custom element definition.
    if (namespace === SVG_NS && _options === undefined && typeof qualifiedName === "string") {
      const Ctor = svgElementClasses.get(qualifiedName);
      if (Ctor !== undefined) return new Ctor(this, qualifiedName, SVG_NS, null);
    }
    const {
      namespace: ns,
      prefix,
      localName,
    } = validateAndExtract(namespace === undefined ? null : namespace, String(qualifiedName), "element");
    const is =
      typeof _options === "object" && _options !== null && _options.is !== undefined ? String(_options.is) : null;
    return createElementImplSync(this, localName, ns, prefix, is).node as Element;
  }

  createDocumentFragment(): DocumentFragment {
    return new DocumentFragment(this);
  }

  createTextNode(data: string): Text {
    return new Text(String(data), this);
  }

  createCDATASection(data: string): CDATASection {
    if (this[$isHTML])
      throw new DOMException("CDATA sections are not supported in HTML documents.", "NotSupportedError");
    if (String(data).includes("]]>")) throw new DOMException('Data contains "]]>".', "InvalidCharacterError");
    return new CDATASection(String(data), this);
  }

  createComment(data: string): Comment {
    return new Comment(String(data), this);
  }

  /** https://dom.spec.whatwg.org/#dom-document-createprocessinginstruction */
  createProcessingInstruction(target: string, data: string): ProcessingInstruction {
    if (!isXMLName(String(target)))
      throw new DOMException(`"${target}" is not a valid processing instruction target.`, "InvalidCharacterError");
    if (String(data).includes("?>")) throw new DOMException('Data contains "?>".', "InvalidCharacterError");
    return new ProcessingInstruction(String(target), String(data), this);
  }

  createAttribute(localName: string): Attr {
    let name = String(localName);
    if (!isValidAttributeLocalName(name))
      throw new DOMException(`"${name}" is not a valid attribute name.`, "InvalidCharacterError");
    if (this[$isHTML]) name = asciiLowercase(name);
    return new Attr(this, name, "", null, null, null);
  }

  createAttributeNS(namespace: string | null, qualifiedName: string): Attr {
    const {
      namespace: ns,
      prefix,
      localName,
    } = validateAndExtract(namespace === undefined ? null : namespace, String(qualifiedName), "attribute");
    return new Attr(this, localName, "", ns, prefix, null);
  }

  /** https://dom.spec.whatwg.org/#dom-document-importnode */
  importNode<T extends Node>(node: T, deep = false): T {
    if (node[$impl].type === DOCUMENT_NODE || (node[$impl].flags & 0x20) !== 0) {
      throw new DOMException("Documents and shadow roots cannot be imported.", "NotSupportedError");
    }
    return cloneNode(node[$impl], this, deep).node as T;
  }

  /** https://dom.spec.whatwg.org/#dom-document-adoptnode */
  adoptNode<T extends Node>(node: T): T {
    if (node[$impl].type === DOCUMENT_NODE) throw new DOMException("Documents cannot be adopted.", "NotSupportedError");
    if ((node[$impl].flags & 0x20) !== 0)
      throw new DOMException("Shadow roots cannot be adopted.", "HierarchyRequestError");
    adopt(node[$impl], this);
    // [CEReactions]: adoptedCallback reactions (html/custom-elements.ts).
    if (ceReactionsPending) flushCEReactions();
    return node;
  }

  getElementsByTagName(qualifiedName: string): HTMLCollection {
    return getElementsByTagName(this[$impl], String(qualifiedName));
  }

  getElementsByTagNameNS(namespace: string | null, localName: string): HTMLCollection {
    return getElementsByTagNameNS(this[$impl], namespace, String(localName));
  }

  getElementsByClassName(classNames: string): HTMLCollection {
    return getElementsByClassName(this[$impl], String(classNames));
  }

  /** https://html.spec.whatwg.org/#dom-document-getelementsbyname */
  getElementsByName(elementName: string): NodeList {
    return new NameNodeList(this[$impl], String(elementName));
  }

  // --- HTML document collections (https://html.spec.whatwg.org/#dom-document-forms and following) ---

  /** document.forms supports named access (`document.forms.login`), so it is the Proxy-wrapped variant. */
  get forms(): HTMLCollection {
    return (this[$forms] ??= withNamedProperties(
      new HTMLCollection(this[$impl], false, (el) => el.tag === T.form && el.ns === HTML_NS, true),
    ));
  }

  get images(): HTMLCollection {
    return cachedCollection(this[$impl], "\u0001images", true, (el) => el.tag === T.img && el.ns === HTML_NS);
  }

  get embeds(): HTMLCollection {
    return cachedCollection(this[$impl], "\u0001embeds", true, (el) => el.tag === T.embed && el.ns === HTML_NS);
  }

  get plugins(): HTMLCollection {
    return this.embeds;
  }

  get scripts(): HTMLCollection {
    return cachedCollection(this[$impl], "\u0001scripts", true, (el) => el.tag === T.script && el.ns === HTML_NS);
  }

  /** a and area elements with an href attribute. */
  get links(): HTMLCollection {
    return cachedCollection(
      this[$impl],
      "\u0001links",
      false,
      (el) => (el.tag === T.a || el.tag === T.area) && el.ns === HTML_NS && attr(el, "href") !== null,
    );
  }

  /** a elements with a name attribute. */
  get anchors(): HTMLCollection {
    return cachedCollection(
      this[$impl],
      "\u0001anchors",
      false,
      (el) => el.tag === T.a && el.ns === HTML_NS && attr(el, "name") !== null,
    );
  }

  get applets(): HTMLCollection {
    return cachedCollection(this[$impl], "\u0001applets", true, () => false);
  }

  // --- ranges, traversal, selection --------------------------------------------------------

  /** https://dom.spec.whatwg.org/#dom-document-createrange */
  createRange(): Range {
    return new Range(this);
  }

  /** https://dom.spec.whatwg.org/#dom-document-createtreewalker */
  createTreeWalker(root: Node, whatToShow = 0xffffffff, filter: NodeFilterArg = null): TreeWalker {
    return new TreeWalker(root, whatToShow, filter);
  }

  /** https://dom.spec.whatwg.org/#dom-document-createnodeiterator */
  createNodeIterator(root: Node, whatToShow = 0xffffffff, filter: NodeFilterArg = null): NodeIterator {
    return new NodeIterator(root, whatToShow, filter);
  }

  /**
   * https://drafts.csswg.org/cssom-view/#dom-document-elementfrompoint — the DocumentOrShadowRoot
   * hit test (ShadowRoot.ts has the same pair). With no layout there is no box at any point, so
   * the result is null, as for a point outside the viewport. jsdom has neither method, and
   * axe-core depends on that, so only the "modern" profile exposes them (window/compat.ts).
   */
  elementFromPoint(x: number, y: number): Element | null {
    checkPointArguments("elementFromPoint", "Document", arguments.length, x, y);
    return null;
  }

  /** https://drafts.csswg.org/cssom-view/#dom-document-elementsfrompoint — an empty sequence, as above. */
  elementsFromPoint(x: number, y: number): Element[] {
    checkPointArguments("elementsFromPoint", "Document", arguments.length, x, y);
    return [];
  }

  /** https://w3c.github.io/selection-api/#dom-document-getselection */
  getSelection(): Selection | null {
    // "the selection associated with this if this has an associated browsing context, and null otherwise"
    if (this[$window] === null) return null;
    return (this[$selection] ??= new Selection(this));
  }

  /**
   * https://html.spec.whatwg.org/#dom-document-open — simplified for tests: there is no
   * script-inserted parser, so open() empties the document and starts a write buffer that each
   * write() re-parses synchronously (content is queryable right after write(), as in browsers).
   * `open(url, name, features)` is window.open.
   */
  open(...args: unknown[]): Document | Window | null {
    if (args.length >= 3)
      return (this[$window] as unknown as { open?: (...a: unknown[]) => Window | null })?.open?.(...args) ?? null;
    if (!this[$isHTML]) throw new DOMException("Only HTML documents can be opened.", "InvalidStateError");
    this._replaceAll(null);
    this[$writeBuffer] = "";
    return this;
  }

  /** https://html.spec.whatwg.org/#dom-document-write */
  write(...text: string[]): void {
    if (!this[$isHTML]) throw new DOMException("Only HTML documents can be written to.", "InvalidStateError");
    // No open insertion point: write() implicitly runs the document open steps.
    if (this[$writeBuffer] === null) this.open();
    this[$writeBuffer] += text.map(String).join("");
    this._replaceAll(null);
    parseDocument(this[$writeBuffer]!, this);
  }

  /** https://html.spec.whatwg.org/#dom-document-writeln */
  writeln(...text: string[]): void {
    this.write(...text, "\n");
  }

  /** https://html.spec.whatwg.org/#dom-document-close */
  close(): void {
    if (!this[$isHTML]) throw new DOMException("Only HTML documents can be closed.", "InvalidStateError");
    this[$writeBuffer] = null;
  }

  /** https://html.spec.whatwg.org/#dom-document-clear: must do nothing. */
  clear(): void {}

  /** https://html.spec.whatwg.org/#dom-document-captureevents: must do nothing. */
  captureEvents(): void {}

  /** https://html.spec.whatwg.org/#dom-document-releaseevents: must do nothing. */
  releaseEvents(): void {}

  /** @internal Clone steps for Document nodes (cloneNode on a document). */
  _cloneDocument(): Document {
    // https://dom.spec.whatwg.org/#concept-node-clone step 2.1: same interface (XMLDocument stays XMLDocument).
    const doc = this instanceof XMLDocument ? new XMLDocument() : new Document();
    // Step 2.1 (continued): copy's base URL override is node's base URL.
    doc[$baseOverride] = this.baseURI;
    doc[$isHTML] = this[$isHTML];
    doc[$contentType] = this[$contentType];
    doc[$url] = this[$url];
    doc[$mode] = this[$mode];
    return doc;
  }

  /** https://dom.spec.whatwg.org/#dom-document-createevent (table and algorithm in events/createEvent.ts) */
  createEvent(interfaceName: string): Event {
    if (arguments.length === 0) argumentsRequired("createEvent", "Document", 1, 0);
    return createEvent(interfaceName);
  }

  /** https://dom.spec.whatwg.org/#get-the-parent — a document's parent is its window for non-load events. */
  override _getTheParent(event: Event): import("../events/EventTarget.ts").EventTarget | null {
    if (event.type === "load" || this[$window] === null) return null;
    return this[$window] as unknown as import("../events/EventTarget.ts").EventTarget;
  }
}

type DocumentReadyState = "loading" | "interactive" | "complete";
type DocumentVisibilityState = "visible" | "hidden";

export interface Document extends ParentNode, NonElementParentNode {
  cookie: string;
  readonly referrer: string;
  readonly currentScript: null;
  readonly readyState: DocumentReadyState;
  readonly visibilityState: DocumentVisibilityState;
  readonly hidden: boolean;
  get location(): Location | null;
  set location(value: string);
  readonly lastModified: string;
  domain: string;
  designMode: string;
}
installParentNode(Document);
installNonElementParentNode(Document);
installEventHandlers(Document.prototype, "document"); // GlobalEventHandlers + onreadystatechange/onvisibilitychange

function buildIdIndex(doc: Document): ElementIndex {
  const ids: ElementIndex = new Map();
  doc[$ids] = ids;
  doc[$idScanSize] = indexConnectedElements(doc[$impl], ids, "id");
  return ids;
}

function indexForMutation(doc: Document): ElementIndex | null {
  const ids = doc[$ids];
  if (ids === null) return null;
  const m = ++doc[$idMutations];
  if (m >= 32 && m * 8 >= doc[$idScanSize]) {
    doc[$ids] = null;
    return null;
  }
  return ids;
}

/** https://html.spec.whatwg.org/#fallback-base-url */
function fallbackBaseURL(doc: Document): string {
  const url = doc[$url];
  return doc[$aboutBase] !== null && inheritsAboutBase(url) ? doc[$aboutBase] : url;
}

/** https://html.spec.whatwg.org/#document-base-url */
function documentBaseURL(doc: Document): string {
  const fallback = fallbackBaseURL(doc);
  const root = doc[$impl];
  // Step 1: the frozen base URL of the first base element with an href attribute, in tree order.
  for (let n = nextElementInTree(root, root); n !== null; n = nextElementInTree(n, root)) {
    if (n.tag !== T.base || n.ns !== HTML_NS) continue;
    const href = attr(n, "href");
    if (href === null) continue;
    // https://html.spec.whatwg.org/#set-the-frozen-base-url steps 2-4.
    const parsed = URL.parse(href, fallback);
    if (parsed === null || parsed.protocol === "data:" || parsed.protocol === "javascript:") return fallback;
    return parsed.href;
  }
  // Step 2-3.
  return doc[$baseOverride] ?? fallback;
}

/**
 * https://dom.spec.whatwg.org/#xmldocument — what DOMImplementation.createDocument() returns
 * (https://dom.spec.whatwg.org/#dom-domimplementation-createdocument step 1). No members of its
 * own (the HTML `load()` extension is not implemented: no network).
 */
export class XMLDocument extends Document {}
setToStringTag(XMLDocument);

/** https://dom.spec.whatwg.org/#interface-domimplementation */
export class DOMImplementation {
  declare [$doc]: Document;

  /** @internal Use document.implementation. */
  constructor(doc: Document) {
    if (!(doc instanceof Document)) throw new TypeError("Illegal constructor");
    this[$doc] = doc;
  }

  /** https://dom.spec.whatwg.org/#dom-domimplementation-createdocumenttype */
  createDocumentType(qualifiedName: string, publicId: string, systemId: string): DocumentType {
    if (!isValidDoctypeName(String(qualifiedName)))
      throw new DOMException(`"${qualifiedName}" is not a valid doctype name.`, "InvalidCharacterError");
    return new DocumentType(this[$doc], String(qualifiedName), String(publicId), String(systemId));
  }

  createHTMLDocument(title?: string): Document {
    const doc = Document._createHTML(null);
    doc.appendChild(new DocumentType(doc, "html", "", ""));
    const html = doc.createElement("html");
    doc.appendChild(html);
    const head = doc.createElement("head");
    html.appendChild(head);
    if (title !== undefined) {
      const t = doc.createElement("title");
      t.appendChild(doc.createTextNode(String(title)));
      head.appendChild(t);
    }
    html.appendChild(doc.createElement("body"));
    return doc;
  }

  /** https://dom.spec.whatwg.org/#dom-domimplementation-createdocument */
  createDocument(
    namespace: string | null,
    qualifiedName: string | null,
    doctype: DocumentType | null = null,
  ): XMLDocument {
    if (arguments.length < 2) argumentsRequired("createDocument", "DOMImplementation", 2, arguments.length);
    // Step 1: a new XMLDocument.
    const doc = new XMLDocument();
    if (namespace === HTML_NS) doc[$contentType] = "application/xhtml+xml";
    else if (namespace === SVG_NS) doc[$contentType] = "image/svg+xml";
    if (doctype !== null) doc.appendChild(doctype);
    if (qualifiedName !== null && qualifiedName !== "") doc.appendChild(doc.createElementNS(namespace, qualifiedName));
    return doc;
  }

  hasFeature(): boolean {
    return true;
  }
}
