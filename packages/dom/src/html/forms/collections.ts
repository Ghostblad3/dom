// Live collections owned by the forms area:
//   HTMLFormControlsCollection  https://html.spec.whatwg.org/#htmlformcontrolscollection
//   RadioNodeList               https://html.spec.whatwg.org/#radionodelist
//   HTMLOptionsCollection       https://html.spec.whatwg.org/#htmloptionscollection
//   the `labels` NodeList        https://html.spec.whatwg.org/#dom-lfe-labels
//
// All are snapshots recomputed when `Document._version` changes (version-stamped caches,
// never invalidated by walking). The HTMLCollection subclasses override `_collect()`; the
// NodeLists use their own snapshot plus prototype index getters.

import { cachedSnapshot, storeSnapshot } from "../../nodes/derived.ts";
import type { NodeImpl } from "../../nodes/NodeImpl.ts";
import type { Element } from "../../nodes/Element.ts";
import type { Node } from "../../nodes/Node.ts";
import { HTMLCollection, withNamedProperties } from "../../collections/HTMLCollection.ts";
import { ensureIndexGetters, indexGetterTable } from "../../collections/indexed.ts";
import { NodeList } from "../../collections/NodeList.ts";
import { T } from "../../nodes/tags.ts";
import { firstElementChild, nextElementInTree } from "../../nodes/traverse.ts";
import { attr, flushBlankedName } from "../../nodes/attributes.ts";
import type { HTMLSelectElement } from "./HTMLSelectElement.ts";
import type { HTMLFormElement } from "./HTMLFormElement.ts";
import { formOwner, formOwnerScope, labelsFor, type FormControlsSnapshot } from "./form-associated.ts";
import { I_RADIO, inputType } from "./input-type.ts";
import { HTML_NS } from "../../nodes/constants.ts";
import {
  $coll,
  $options,
  $treeVersion,
  $controlNamesVersion,
  $el,
  $form,
  $impl,
  $labels,
  $name,
  $version,
} from "../../keys.ts";

// --- live NodeLists ----------------------------------------------------------------------------

/**
 * Base for the live NodeLists computed from the tree (labels, RadioNodeList): a version-stamped
 * snapshot plus Proxy-free prototype index getters (collections/indexed.ts).
 */
abstract class ComputedNodeList extends NodeList {
  constructor() {
    super(null);
  }

  abstract _compute(): Node[];
  abstract _root(): NodeImpl;

  _snapshot(): Node[] {
    const doc = this._root().doc;
    const cached = cachedSnapshot<Node>(doc, this, doc[$version]);
    if (cached !== undefined) return cached;
    const items = this._compute();
    storeSnapshot(doc, this, doc[$version], items);
    if (items.length > nodeListIndex.count) ensureIndexGetters(nodeListIndex, items.length);
    return items;
  }

  override get length(): number {
    return this._snapshot().length;
  }

  override item(index: number): Node | null {
    const items = this._snapshot();
    const i = index >>> 0;
    return i < items.length ? items[i] : null;
  }
}

const nodeListIndex = indexGetterTable(ComputedNodeList.prototype, (self, i) => {
  const items = (self as ComputedNodeList)._snapshot();
  return i < items.length ? items[i] : undefined;
});

/** Live NodeList of the label elements associated with a labelable element. */
export class LabelsNodeList extends ComputedNodeList {
  declare [$el]: NodeImpl;

  /** @internal */
  constructor(el: NodeImpl) {
    super();
    Object.defineProperty(this, $el, { value: el });
  }

  _root(): NodeImpl {
    return this[$el];
  }

  _compute(): Node[] {
    const impls = labelsFor(this[$el]);
    const items: Node[] = new Array(impls.length);
    for (let i = 0; i < impls.length; i++) items[i] = impls[i].node;
    return items;
  }
}

/** `labels` of a labelable element's interface (installDefaults), [SameObject]. */
export const labelsMember = {
  /** https://html.spec.whatwg.org/#dom-lfe-labels */
  get labels(): LabelsNodeList {
    const el = this as unknown as { [$labels]?: LabelsNodeList; [$impl]: NodeImpl };
    return (el[$labels] ??= new LabelsNodeList(el[$impl]));
  },
};

/**
 * The live NodeList returned by `document.getElementsByName(name)`
 * (https://html.spec.whatwg.org/#dom-document-getelementsbyname): every HTML element in the
 * document, in tree order, whose `name` attribute value is `name`.
 */
export class NameNodeList extends ComputedNodeList {
  declare [$el]: NodeImpl;
  declare [$name]: string;

  /** @internal */
  constructor(doc: NodeImpl, name: string) {
    super();
    Object.defineProperty(this, $el, { value: doc });
    Object.defineProperty(this, $name, { value: name });
  }

  _root(): NodeImpl {
    return this[$el];
  }

  _compute(): Node[] {
    const root = this[$el];
    const name = this[$name];
    const items: Node[] = [];
    for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
      if (n.ns === HTML_NS && n.attrs !== null && attr(n, "name") === name) items.push(n.node);
    }
    return items;
  }
}

// --- RadioNodeList --------------------------------------------------------------------------

// A caller can keep a live list across name and membership changes. Only the caller needs to
// keep it alive. Finalization also removes obsolete names from a long-lived form's index.
class NamedLists {
  refs = new Map<string, WeakRef<RadioNodeList>>();
  collected = new FinalizationRegistry<string>((name) => {
    if (this.refs.get(name)?.deref() === undefined) this.refs.delete(name);
  });
}

const controlLists = new WeakMap<NodeImpl, NamedLists>();
const imageLists = new WeakMap<NodeImpl, NamedLists>();
const imagesOnly = new WeakSet<RadioNodeList>();

function namedList(form: NodeImpl, name: string, images: boolean): RadioNodeList {
  const cache = images ? imageLists : controlLists;
  let lists = cache.get(form);
  if (lists === undefined) cache.set(form, (lists = new NamedLists()));
  let list = lists.refs.get(name)?.deref();
  if (list === undefined) {
    list = new RadioNodeList(form, name);
    if (images) imagesOnly.add(list);
    lists.refs.set(name, new WeakRef(list));
    lists.collected.register(list, name);
  }
  return list;
}

/** Forms with fewer controls are scanned: the scan is cheaper than a Map until about here. */
const INDEX_FROM = 32;

// Keep the same array shape before and after the first named lookup.
interface ControlNames {
  version: number;
  maxLength: number;
  index: Map<string, NodeImpl | null> | null;
}
const controlNames = new WeakMap<FormControlsSnapshot, ControlNames>();

/**
 * The control(s) of `form` with ID or name `name`: https://html.spec.whatwg.org/#dom-form-nameditem
 * and https://html.spec.whatwg.org/#dom-htmlformcontrolscollection-nameditem.
 *
 * A large form asked a second time, while no `id` or `name` has changed in the document, is
 * indexed by name (as Blink's HTMLCollection::NamedItemCache): a handler that reads fields by
 * name on every keystroke no longer scans 250 controls per read (bench/README.md,
 * `react/validate-named-fields`). The snapshot itself lasts until the tree or a form owner
 * changes; nodes/attributes.ts counts the name changes, and lets React's set-to-""-and-back pass.
 */
export function namedControl(
  form: NodeImpl,
  controls: FormControlsSnapshot,
  name: string,
): NodeImpl | RadioNodeList | null {
  let names: ControlNames | undefined;
  if (controls.length >= INDEX_FROM) {
    const doc = form.doc;
    flushBlankedName(doc);
    const version = doc[$controlNamesVersion];
    names = controlNames.get(controls);
    if (names?.version === version) {
      if (name.length > names.maxLength) return null;
      const match = (names.index ??= controlsByName(controls)).get(name);
      if (match === undefined) return null;
      return match ?? namedList(form, name, false);
    }
    // The first scan can rule out later misses (e.g. React's listener keys)
    // without building an index. A duplicate can end the scan early.
    names = { version, maxLength: Infinity, index: null };
    controlNames.set(controls, names);
  }
  let first: NodeImpl | null = null;
  let maxLength = 0;
  for (const c of controls) {
    const field = attr(c, "name");
    if (names) maxLength = Math.max(maxLength, c.id.length, field?.length ?? 0);
    if (c.id !== name && field !== name) continue;
    if (first !== null) return namedList(form, name, false);
    first = c;
  }
  if (names) names.maxLength = maxLength;
  return first;
}

function controlsByName(controls: NodeImpl[]): Map<string, NodeImpl | null> {
  const names = new Map<string, NodeImpl | null>();
  for (const c of controls) {
    const id = c.id;
    if (id !== "") names.set(id, names.has(id) ? null : c);
    const name = attr(c, "name");
    if (name !== null && name !== "" && name !== id) names.set(name, names.has(name) ? null : c);
  }
  return names;
}

function matchesNamedImage(el: NodeImpl, form: NodeImpl, name: string): boolean {
  return el.tag === T.img && (el.id === name || attr(el, "name") === name) && formOwner(el) === form;
}

/** Images supply legacy named properties only when no listed control matches. */
export function namedImage(form: NodeImpl, name: string): NodeImpl | RadioNodeList | null {
  let first: NodeImpl | null = null;
  const root = formOwnerScope(form, false);
  for (let n = nextElementInTree(root, root); n !== null; n = nextElementInTree(n, root)) {
    if (!matchesNamedImage(n, form, name)) continue;
    if (first !== null) return namedList(form, name, true);
    first = n;
  }
  return first;
}

/** https://html.spec.whatwg.org/#radionodelist — live list of a form's controls with a given name/id. */
export class RadioNodeList extends ComputedNodeList {
  declare [$form]: NodeImpl;
  declare [$name]: string;

  /** @internal */
  constructor(form: NodeImpl, name: string) {
    super();
    Object.defineProperty(this, $form, { value: form });
    Object.defineProperty(this, $name, { value: name });
  }

  _root(): NodeImpl {
    return this[$form];
  }

  _compute(): Node[] {
    const form = this[$form];
    const name = this[$name];
    const items: Node[] = [];
    if (imagesOnly.has(this)) {
      const root = formOwnerScope(form, false);
      for (let n = nextElementInTree(root, root); n !== null; n = nextElementInTree(n, root)) {
        if (matchesNamedImage(n, form, name)) items.push(n.node);
      }
      return items;
    }
    const controls = (form.node as HTMLFormElement)._controls();
    for (let i = 0; i < controls.length; i++) {
      const c = controls[i];
      if (c.id === name || attr(c, "name") === name) items.push(c.node);
    }
    return items;
  }

  /** https://html.spec.whatwg.org/#dom-radionodelist-value */
  get value(): string {
    const items = this._snapshot();
    for (let i = 0; i < items.length; i++) {
      const impl = (items[i] as Element)[$impl];
      if (
        impl.tag === T.input &&
        inputType(impl) === I_RADIO &&
        (items[i] as unknown as { checked: boolean }).checked
      ) {
        return attr(impl, "value") ?? "on";
      }
    }
    return "";
  }

  set value(value: string) {
    const v = String(value);
    const items = this._snapshot();
    for (let i = 0; i < items.length; i++) {
      const impl = (items[i] as Element)[$impl];
      if (impl.tag === T.input && inputType(impl) === I_RADIO && (attr(impl, "value") ?? "on") === v) {
        (items[i] as unknown as { checked: boolean }).checked = true;
        return;
      }
    }
  }
}
Object.defineProperty(RadioNodeList.prototype, Symbol.toStringTag, { value: "RadioNodeList", configurable: true });

// --- HTMLFormControlsCollection -------------------------------------------------------------

/** https://html.spec.whatwg.org/#htmlformcontrolscollection */
export class HTMLFormControlsCollection extends HTMLCollection {
  /** @internal Use `createFormControlsCollection(form)` (adds named property access). */
  constructor(form: NodeImpl) {
    super(form, false, null);
  }

  override _collect(out: Element[]): void {
    const controls = (this._s.root.node as HTMLFormElement)._controls();
    for (let i = 0; i < controls.length; i++) out.push(controls[i].node as Element);
  }

  /** https://html.spec.whatwg.org/#dom-htmlformcontrolscollection-nameditem */
  override namedItem(name: string): Element | null {
    const n = String(name);
    if (n === "") return null;
    const form = this._s.root;
    const controls = (form.node as HTMLFormElement)._controls();
    const match = namedControl(form, controls, n);
    return match instanceof RadioNodeList ? (match as unknown as Element) : ((match?.node as Element) ?? null);
  }
}
Object.defineProperty(HTMLFormControlsCollection.prototype, Symbol.toStringTag, {
  value: "HTMLFormControlsCollection",
  configurable: true,
});

/** form.elements: the collection with WebIDL named properties (`form.elements.username`). */
export function createFormControlsCollection(form: NodeImpl): HTMLFormControlsCollection {
  return withNamedProperties(new HTMLFormControlsCollection(form));
}

// --- HTMLOptionsCollection ------------------------------------------------------------------

/**
 * The list of options of a select ("get the list of options"):
 * https://html.spec.whatwg.org/#concept-select-option-list — option descendants in tree order,
 * not looking inside select, hr, option and datalist elements or an optgroup nested in another
 * optgroup (within the select). The common shapes (options and optgroups as children) stay a
 * walk over children. A visitor can return a result to stop at the current option.
 */
export function scanOptions<T>(
  select: NodeImpl,
  visit: (option: NodeImpl, index: number) => T | undefined,
): T | undefined {
  // Step 2.
  let node = select.first;
  let index = 0;
  let optgroupDepth = 0; // number of optgroup ancestors of `node` inside the select
  // Step 3.
  while (node !== null) {
    let descend = false;
    if (node.type === 1) {
      const html = node.ns === HTML_NS;
      const tag = html ? node.tag : 0;
      if (tag === T.option) {
        const result = visit(node, index++);
        if (result !== undefined) return result;
      } else if (tag === T.optgroup) descend = optgroupDepth === 0;
      else descend = tag !== T.select && tag !== T.hr && tag !== T.datalist;
    }
    if (descend && node.first !== null) {
      if (node.ns === HTML_NS && node.tag === T.optgroup) optgroupDepth++;
      node = node.first;
      continue;
    }
    // Next node skipping descendants, leaving finished ancestors (never above the select).
    while (node !== null && node.next === null) {
      node = node.parent;
      if (node === select || node === null) return;
      if (node.ns === HTML_NS && node.tag === T.optgroup) optgroupDepth--;
    }
    if (node === null) return;
    node = node.next;
  }
}

/**
 * Whether inserting or removing `changed` (null: more than one node) can change a select's list
 * of options: https://html.spec.whatwg.org/#the-select-element:selectedness-setting-algorithm
 * runs only when it gains or loses an option, so an empty `<span>` or `<optgroup>` changes nothing.
 */
export function mayChangeOptions(changed: NodeImpl | null): boolean {
  if (changed === null) return true;
  if (changed.type !== 1) return false;
  for (let n: NodeImpl | null = changed; n !== null; n = nextElementInTree(n, changed)) {
    if (n.tag === T.option && n.ns === HTML_NS) return true;
  }
  return false;
}

export function listOfOptions(select: NodeImpl, out: NodeImpl[]): NodeImpl[] {
  scanOptions(select, (option) => {
    out.push(option);
  });
  return out;
}

/** Reuse the options snapshot when one was read, without installing index getters
 * for the whole list just to answer a length or position query. */
export function cachedOptions(select: NodeImpl): Element[] | undefined {
  const options = (select.node as HTMLSelectElement)[$options];
  return options === null ? undefined : cachedSnapshot<Element>(select.doc, options[$coll], select.doc[$treeVersion]);
}

/** https://html.spec.whatwg.org/#htmloptionscollection */
export class HTMLOptionsCollection extends HTMLCollection {
  /** @internal */
  constructor(select: NodeImpl) {
    // The list of options depends only on the tree and tag names.
    super(select, false, null, true);
  }

  override _collect(out: Element[]): void {
    scanOptions(this._s.root, (option) => {
      out.push(option.node as Element);
    });
    ensureOptionIndexAccessors(out.length + 1);
  }

  /** https://html.spec.whatwg.org/#dom-htmloptionscollection-setter */
  _setIndex(index: number, value: Element | null): void {
    const select = this._s.root.node as Element;
    const items = this._snapshot();
    if (value === null || value === undefined) {
      if (index < items.length) items[index].remove();
      return;
    }
    if (typeof value !== "object" || !($impl in value) || value[$impl].tag !== T.option) {
      throw new TypeError(
        "Failed to set an indexed property on 'HTMLOptionsCollection': parameter 2 is not of type 'HTMLOptionElement'.",
      );
    }
    const length = items.length;
    const n = index - length;
    if (n > 0) {
      const doc = this._s.root.doc;
      const frag = doc.createDocumentFragment();
      for (let i = 0; i < n; i++) frag.appendChild(doc.createElement("option"));
      select.appendChild(frag);
    }
    if (n >= 0) select.appendChild(value);
    else {
      const old = items[index];
      (old.parentNode as Element).replaceChild(value, old);
    }
  }

  override get length(): number {
    return this._snapshot().length;
  }

  /** https://html.spec.whatwg.org/#dom-htmloptionscollection-length */
  override set length(value: number) {
    const n = Number(value) >>> 0;
    const select = this._s.root.node as Element;
    const items = this._snapshot();
    const current = items.length;
    if (n > current) {
      // Step 2.1: a value greater than 100,000 does nothing.
      if (n > 100000) return;
      const doc = this._s.root.doc;
      const frag = doc.createDocumentFragment();
      for (let i = current; i < n; i++) frag.appendChild(doc.createElement("option"));
      select.appendChild(frag);
    } else if (n < current) {
      const remove = items.slice(n);
      for (let i = 0; i < remove.length; i++) remove[i].remove();
    }
  }

  /** https://html.spec.whatwg.org/#dom-htmloptionscollection-add */
  add(element: Element, before: Element | number | null = null): void {
    const parent = this._s.root.node as Element;
    if (element === null || typeof element !== "object" || !($impl in element)) {
      throw new TypeError(
        "Failed to execute 'add' on 'HTMLOptionsCollection': parameter 1 is not of type 'HTMLOptionElement or HTMLOptGroupElement'.",
      );
    }
    const tag = element[$impl].tag;
    if (tag !== T.option && tag !== T.optgroup) {
      throw new TypeError(
        "Failed to execute 'add' on 'HTMLOptionsCollection': parameter 1 is not of type 'HTMLOptionElement or HTMLOptGroupElement'.",
      );
    }
    // Step 1: element is an ancestor of the select → HierarchyRequestError.
    for (let p: NodeImpl | null = this._s.root; p !== null; p = p.parent) {
      if (p === element[$impl])
        throw new DOMException("The new element is an ancestor of the select element.", "HierarchyRequestError");
    }
    let reference: Element | null = null;
    if (typeof before === "number") reference = this._snapshot()[before] ?? null;
    else if (before !== null && before !== undefined) {
      reference = before;
      // Step 2: before is an element that is not a descendant of the select → NotFoundError.
      let inside = false;
      for (let p = before[$impl].parent; p !== null; p = p.parent) {
        if (p === this._s.root) {
          inside = true;
          break;
        }
      }
      if (!inside)
        throw new DOMException(
          "The node before which the new node is to be inserted is not in this select.",
          "NotFoundError",
        );
    }
    if (element === reference) return;
    const insertParent = reference === null ? parent : (reference.parentNode as Element);
    insertParent.insertBefore(element, reference);
  }

  /** https://html.spec.whatwg.org/#dom-htmloptionscollection-remove */
  remove(index: number): void {
    const items = this._snapshot();
    const i = Number(index) | 0;
    if (items.length === 0 || i < 0 || i >= items.length) return;
    items[i].remove();
  }

  /** https://html.spec.whatwg.org/#dom-htmloptionscollection-selectedindex */
  get selectedIndex(): number {
    return (this._s.root.node as unknown as { selectedIndex: number }).selectedIndex;
  }

  set selectedIndex(value: number) {
    (this._s.root.node as unknown as { selectedIndex: number }).selectedIndex = value;
  }
}

// Indexed getters + setters (options[i] = option) on HTMLOptionsCollection.prototype and
// HTMLSelectElement.prototype (select[i]); Proxy-free like collections/indexed.ts, grown on demand.
let optionIndexCount = 0;
const indexHosts: { proto: object; coll: (self: object) => HTMLOptionsCollection }[] = [
  { proto: HTMLOptionsCollection.prototype, coll: (self) => self as HTMLOptionsCollection },
];

/** @internal Register a prototype whose instances forward indices to an options collection. */
export function addOptionIndexHost(proto: object, coll: (self: object) => HTMLOptionsCollection): void {
  indexHosts.push({ proto, coll });
  defineOptionIndices(indexHosts[indexHosts.length - 1], 0, optionIndexCount);
}

function defineOptionIndices(host: (typeof indexHosts)[number], from: number, to: number): void {
  const coll = host.coll;
  for (let i = from; i < to; i++) {
    Object.defineProperty(host.proto, i, {
      get() {
        return coll(this).item(i) ?? undefined;
      },
      set(value: Element | null) {
        coll(this)._setIndex(i, value);
      },
      enumerable: false,
      configurable: true,
    });
  }
}

export function ensureOptionIndexAccessors(n: number): void {
  if (n <= optionIndexCount) return;
  const target = Math.max(n, optionIndexCount * 2, 32);
  for (const host of indexHosts) defineOptionIndices(host, optionIndexCount, target);
  optionIndexCount = target;
}
ensureOptionIndexAccessors(32);
