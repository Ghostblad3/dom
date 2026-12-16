// HTML parsing entry points used by the DOM.
// https://html.spec.whatwg.org/#parsing
// https://html.spec.whatwg.org/#html-fragment-parsing-algorithm
//
// The tokenizer (tokenizer.ts) and tree builder (treebuilder.ts) are pure (no DOM access);
// this file is the DOM side: `DomSink` turns tree-builder operations on integer
// handles into NodeImpl operations. Trees are always built DETACHED (into a DocumentFragment)
// with the fast `appendDetached` / `appendAttributeDetached` paths — no mutation records,
// hooks or version bumps — and then inserted with the normal DOM algorithms by the caller
// (innerHTML & co.) or by `parseDocument` itself, which is where connectedness, the id index
// and connected hooks are handled.

import {
  ELEMENT_NODE,
  F_CHILDREN_HOOK,
  F_FORM_ATTR,
  F_HAS_STYLE_ATTR,
  HTML_NS,
  MATHML_NS,
  SVG_NS,
  TEXT_NODE,
  XLINK_NS,
  XML_NS,
  XMLNS_NS,
} from "../nodes/constants.ts";
import type { Document } from "../nodes/Document.ts";
import type { Element } from "../nodes/Element.ts";
import { AttrRecord, type NodeImpl } from "../nodes/NodeImpl.ts";
import { noteInlineStyle } from "../css/inline-count.ts";
import { ceParserCreated, createElementImpl, createHtmlElementByTag } from "../nodes/create.ts";
import { append, appendDetached, insertDetached, remove, replaceAll, adopt } from "../nodes/tree.ts";
import {
  appendAttributeDetached,
  parsedAttributeSteps,
  findAttributeByName,
  attr,
  prefixFlag,
} from "../nodes/attributes.ts";
import { Comment, ProcessingInstruction, Text } from "../nodes/CharacterData.ts";
import { DocumentFragment } from "../nodes/DocumentFragment.ts";
import { DocumentType } from "../nodes/DocumentType.ts";
import { T, tagId } from "../nodes/tags.ts";
import { TAG_NAMES as PARSER_TAG_NAMES } from "./tags.ts";
import { ATTR_NAMES as PARSER_ATTR_NAMES, type Tokenizer } from "./tokenizer.ts";
import {
  ANS_XLINK,
  ANS_XML,
  ANS_XMLNS,
  MODE_LIMITED_QUIRKS,
  MODE_QUIRKS,
  NS_HTML,
  NS_MATHML,
  NS_OTHER,
  NS_SVG,
  type HTMLParseOptions,
  type TokenAttributes,
  TreeBuilder,
  type TreeSink,
} from "./treebuilder.ts";
import { attachShadowRoot } from "../nodes/Element.ts";

import { parseXMLFragment } from "./xml.ts";
import {
  $availableToElementInternals,
  $customSeen,
  $declarative,
  $disabledFieldsetSeen,
  $formAttrSeen,
  $impl,
  $isHTML,
  $mode,
  $shadowRoot,
} from "../keys.ts";

export { parseXML, PARSERERROR_NS } from "./xml.ts";

export type { HTMLParseOptions } from "./treebuilder.ts";

/** Maps parser/tags.ts tag id → nodes/tags.ts tag id (0 if unknown). */
const PARSER_TO_DOM_TAG = new Uint8Array(PARSER_TAG_NAMES.length);
for (let i = 1; i < PARSER_TAG_NAMES.length; i++) PARSER_TO_DOM_TAG[i] = tagId(PARSER_TAG_NAMES[i]);

/** Precomputed prefixFlag() for every interned attribute name in tokenizer.ts. */
const PARSER_ATTR_FLAGS = new Uint32Array(PARSER_ATTR_NAMES.length);
for (let i = 1; i < PARSER_ATTR_NAMES.length; i++) PARSER_ATTR_FLAGS[i] = prefixFlag(PARSER_ATTR_NAMES[i]);

/** Populate fresh elements in one exact-size allocation. The HTML fast path has tokenizer
 * IDs for common names. Foreign elements and reconstructed tags supply only strings. */
function setAttributesDetached(
  el: NodeImpl,
  names: string[],
  values: string[],
  count: number,
  attrIds?: number[],
): void {
  const list: AttrRecord[] = new Array(count);
  let flags = el.flags;
  for (let i = 0; i < count; i++) {
    const name = names[i];
    const value = values[i];
    list[i] = new AttrRecord(name, value, null, null);
    const id = attrIds?.[i] ?? 0;
    flags |= id === 0 ? prefixFlag(name) : PARSER_ATTR_FLAGS[id];
    if (name === "id") el.id = value;
    else if (name === "style" && value !== "" && (flags & F_HAS_STYLE_ATTR) === 0) {
      flags |= F_HAS_STYLE_ATTR;
      noteInlineStyle(el.doc, 1);
    } else if (el.tag === T.fieldset && name === "disabled") {
      el.doc[$disabledFieldsetSeen] = true;
    }
  }
  el.flags = flags;
  if ((flags & F_FORM_ATTR) !== 0) el.doc[$formAttrSeen] = true;
  el.attrs = list;
}

/** The DOM side of the tree builder. Handles index `nodes`. */
class DomSink implements TreeSink {
  private nodes: (NodeImpl | null)[] = [];
  used = 0;
  /** Elements whose wrappers want `_childrenChangedSteps()` once their children are complete. */
  private hooked: NodeImpl[] = [];
  /** Document whose mode the parser sets (document parsing only). */
  modeTarget: Document | null = null;
  /** Namespace URI for NS_OTHER (fragment context in a non-HTML/SVG/MathML namespace). */
  otherNs: string | null = null;

  /** Run children-changed hooks while nested parses still get their own builder. */
  finish(): void {
    const hooked = this.hooked;
    for (let i = 0; i < hooked.length; i++) (hooked[i].node as Element)._childrenChangedSteps(null);
  }

  /** Keep the handle buffer, never the nodes or document from a finished or failed parse. */
  clear(): void {
    this.hooked.length = 0;
    this.nodes.fill(null, 0, this.used);
    this.used = 0;
    this.modeTarget = null;
    this.otherNs = null;
  }

  register(impl: NodeImpl): number {
    const handle = this.used++;
    this.nodes[handle] = impl;
    return handle;
  }

  private node(handle: number): NodeImpl {
    return this.nodes[handle]!;
  }

  private parentOf(parent: number, ref: number): NodeImpl {
    return parent >= 0 ? this.node(parent) : this.node(ref).parent!;
  }

  insertForeignElement(name: string, ns: number, parent: number, ref: number, tok: Tokenizer, hasNs: boolean): number {
    const p = this.parentOf(parent, ref);
    const nsUri = ns === NS_SVG ? SVG_NS : ns === NS_MATHML ? MATHML_NS : this.otherNs;
    const el = createElementImpl(p.doc, name, nsUri, null);
    const { attrNames: names, attrValues: values, attrIds: attrNs, attrCount: count } = tok;
    if (count !== 0) {
      if (hasNs) {
        for (let i = 0; i < count; i++) {
          const a = attrNs[i];
          if (a === 0) appendAttributeDetached(el, names[i], values[i], null, null);
          else if (a === ANS_XLINK) appendAttributeDetached(el, names[i], values[i], XLINK_NS, "xlink");
          else if (a === ANS_XML) appendAttributeDetached(el, names[i], values[i], XML_NS, "xml");
          else if (a === ANS_XMLNS)
            appendAttributeDetached(el, names[i], values[i], XMLNS_NS, names[i] === "xmlns" ? null : "xmlns");
        }
      } else {
        setAttributesDetached(el, names, values, count);
      }
    }
    if ((el.flags & F_CHILDREN_HOOK) !== 0) this.hooked.push(el);
    this.insertAt(el, p, ref);
    return this.register(el);
  }

  createHtmlElement(
    name: string,
    tag: number,
    parent: number,
    ref: number,
    attrs: TokenAttributes | null,
    insert: boolean,
  ): number {
    const p = this.parentOf(parent, ref);
    const domTag = tag < PARSER_TO_DOM_TAG.length ? PARSER_TO_DOM_TAG[tag] : 0;
    const el =
      domTag !== 0 ? createHtmlElementByTag(p.doc, name, domTag) : createElementImpl(p.doc, name, HTML_NS, null);
    if (attrs !== null && attrs.attrCount !== 0) {
      setAttributesDetached(el, attrs.attrNames, attrs.attrValues, attrs.attrCount, attrs.attrIds);
      if (domTag === T.details) parsedAttributeSteps(el, "open");
    }
    if (p.doc[$customSeen]) ceParserCreated(el);
    if ((el.flags & F_CHILDREN_HOOK) !== 0) this.hooked.push(el);
    if (insert) this.insertAt(el, p, ref);
    return this.register(el);
  }

  private insertAt(node: NodeImpl, parent: NodeImpl, ref: number): void {
    if (ref < 0) appendDetached(node, parent);
    else insertDetached(node, parent, this.node(ref));
  }

  insert(parent: number, ref: number, child: number): void {
    const c = this.node(child);
    const p = this.parentOf(parent, ref);
    if (c.parent !== null) remove(c, true);
    if (c.doc !== p.doc) adopt(c, p.doc);
    this.insertAt(c, p, ref);
  }

  insertText(parent: number, ref: number, text: string): void {
    const p = this.parentOf(parent, ref);
    const r = ref >= 0 ? this.node(ref) : null;
    const prev = r !== null ? r.prev : p.last;
    if (prev !== null && prev.type === TEXT_NODE) {
      prev.data += text;
      return;
    }
    const t = new Text(text, p.doc)[$impl];
    if (r === null) appendDetached(t, p);
    else insertDetached(t, p, r);
  }

  insertComment(parent: number, ref: number, data: string): void {
    const p = this.parentOf(parent, ref);
    const c = new Comment(data, p.doc)[$impl];
    this.insertAt(c, p, ref);
  }

  insertProcessingInstruction(parent: number, ref: number, target: string, data: string): void {
    const p = this.parentOf(parent, ref);
    const c = new ProcessingInstruction(target, data, p.doc)[$impl];
    this.insertAt(c, p, ref);
  }

  insertDoctype(doc: number, name: string, publicId: string, systemId: string): void {
    const p = this.node(doc);
    // https://html.spec.whatwg.org/#the-initial-insertion-mode: only if no doctype/element child yet.
    for (let c = p.first; c !== null; c = c.next) if (c.type === ELEMENT_NODE || c.type === 10) return;
    appendDetached(new DocumentType(p.doc, name, publicId, systemId)[$impl], p);
  }

  remove(child: number): void {
    const c = this.node(child);
    if (c.parent !== null) remove(c, true);
  }

  hasParent(node: number): boolean {
    return this.node(node).parent !== null;
  }

  reparentChildren(from: number, to: number): void {
    const f = this.node(from);
    const t = this.node(to);
    for (let c = f.first; c !== null; c = f.first) {
      remove(c, true);
      appendDetached(c, t);
    }
  }

  addMissingAttributes(node: number, names: string[], values: string[], count: number): void {
    const el = this.node(node);
    if (el.type !== ELEMENT_NODE) return;
    for (let i = 0; i < count; i++) {
      if (findAttributeByName(el, names[i]) === null) appendAttributeDetached(el, names[i], values[i], null, null);
    }
  }

  templateContents(template: number): number {
    const el = this.node(template);
    const content = (el.node as unknown as { content?: DocumentFragment }).content;
    if (content === undefined || content === null) return template;
    return this.register(content[$impl]);
  }

  attachDeclarativeShadowRoot(
    host: number,
    mode: string,
    delegatesFocus: boolean,
    serializable: boolean,
    slotAssignment: string,
    clonable: boolean,
  ): number {
    const el = this.node(host).node as Element;
    if (el[$shadowRoot] != null) return -1;
    try {
      const shadow = attachShadowRoot(
        el,
        mode === "closed" ? "closed" : "open",
        clonable,
        serializable,
        delegatesFocus,
        slotAssignment === "manual" ? "manual" : "named",
      );
      shadow[$declarative] = true;
      shadow[$availableToElementInternals] = true;
      return this.register(shadow[$impl]);
    } catch {
      return -1;
    }
  }

  associateForm(element: number, form: number): void {
    const el = this.node(element).node as unknown as { _parserAssociateForm?: (form: unknown) => void };
    if (typeof el._parserAssociateForm === "function") el._parserAssociateForm(this.node(form).node);
  }

  setDocumentMode(mode: number): void {
    const doc = this.modeTarget;
    if (doc !== null)
      doc[$mode] = mode === MODE_QUIRKS ? "quirks" : mode === MODE_LIMITED_QUIRKS ? "limited-quirks" : "no-quirks";
  }
}

// One builder + sink, reused across parses; a nested parse (e.g. a custom element constructor
// that sets innerHTML while elements are being created) gets a fresh pair.
const MAX_RETAINED_HANDLES = 16384;
let shared: TreeBuilder<DomSink> | null = null;
let sharedBusy = false;

function acquire(): TreeBuilder<DomSink> {
  if (!sharedBusy) {
    sharedBusy = true;
    return (shared ??= new TreeBuilder(new DomSink()));
  }
  return new TreeBuilder(new DomSink());
}

function release(builder: TreeBuilder<DomSink>): void {
  if (builder !== shared) return;
  // The sink allocates all handles, including those that index the builder's typed arrays.
  if (builder.sink.used > MAX_RETAINED_HANDLES) shared = null;
  else {
    builder.release();
    builder.sink.clear();
  }
  sharedBusy = false;
}

function nsCode(ns: string | null): number {
  if (ns === HTML_NS) return NS_HTML;
  if (ns === SVG_NS) return NS_SVG;
  if (ns === MATHML_NS) return NS_MATHML;
  return NS_OTHER;
}

/**
 * https://html.spec.whatwg.org/#html-fragment-parsing-algorithm
 * Parse `html` with `context` (an element) as the context element; returns a detached
 * DocumentFragment impl owned by the context's node document.
 */
export function parseFragment(html: string, context: NodeImpl, options?: HTMLParseOptions): NodeImpl {
  const doc = context.doc;
  // https://html.spec.whatwg.org/#fragment-parsing-algorithm-steps: XML documents use the XML
  // fragment parsing algorithm.
  if (!doc[$isHTML]) return parseXMLFragment(html, context);
  const fragment = new DocumentFragment(doc)[$impl];
  const builder = acquire();
  const sink = builder.sink;
  try {
    const root = sink.register(fragment);
    const ctx = sink.register(context);
    const ns = nsCode(context.ns);
    if (ns === NS_OTHER) sink.otherNs = context.ns;
    let form = -1;
    for (let n: NodeImpl | null = context; n !== null; n = n.parent) {
      if (n.type === ELEMENT_NODE && n.tag === T.form && n.ns === HTML_NS) {
        form = sink.register(n);
        break;
      }
    }
    const mode = doc[$mode] === "quirks" ? MODE_QUIRKS : doc[$mode] === "limited-quirks" ? MODE_LIMITED_QUIRKS : 0;
    const encoding = ns === NS_MATHML ? (attr(context, "encoding") ?? "") : "";
    builder.parseFragment(html, root, ctx, context.name, ns, encoding, form, mode, options);
    sink.finish();
  } finally {
    release(builder);
  }
  return fragment;
}

/**
 * https://html.spec.whatwg.org/#parsing — parse a whole document into `doc` (which must have
 * no children). Sets `doc._mode` (quirks detection).
 */
export function parseDocument(html: string, doc: Document, options?: HTMLParseOptions): void {
  const fragment = new DocumentFragment(doc)[$impl];
  const builder = acquire();
  const sink = builder.sink;
  try {
    sink.modeTarget = doc;
    doc[$mode] = "no-quirks";
    const root = sink.register(fragment);
    builder.parseDocument(html, root, options);
    sink.finish();
  } finally {
    release(builder);
  }
  // Insert with the normal algorithm: connects the tree, fills the id index, runs hooks.
  append(fragment, doc[$impl]);
}

/**
 * https://html.spec.whatwg.org/#dom-element-sethtmlunsafe (and ShadowRoot.setHTMLUnsafe):
 * fragment-parse with declarative shadow roots allowed and replace all children of `target`
 * (an element — template elements receive the result in their contents — or a shadow root).
 */
export function setHTMLUnsafe(target: NodeImpl, html: string): void {
  let context = target;
  if (target.type !== ELEMENT_NODE) {
    const host = target.fragmentHost;
    if (host === null) throw new TypeError("setHTMLUnsafe: no context element");
    context = host;
  }
  const fragment = parseFragment(html, context, { allowDeclarativeShadowRoots: true });
  let dest = target;
  if (target.type === ELEMENT_NODE && target.tag === T.template && target.ns === HTML_NS) {
    const content = (target.node as unknown as { content?: DocumentFragment }).content;
    if (content !== undefined) dest = content[$impl];
  }
  replaceAll(fragment, dest);
}

/**
 * https://html.spec.whatwg.org/#dom-parsehtmlunsafe — `doc` is a fresh HTML document (the
 * window agent creates it); declarative shadow roots are allowed.
 */
export function parseHTMLUnsafe(html: string, doc: Document): void {
  parseDocument(html, doc, { allowDeclarativeShadowRoots: true });
}
