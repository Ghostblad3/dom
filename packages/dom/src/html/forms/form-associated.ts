// Form-associated element machinery: categories, form owner, labels, disabledness.
// https://html.spec.whatwg.org/#form-associated-element
// https://html.spec.whatwg.org/#categories
//
// Design: the form owner is computed on demand (nearest ancestor <form>, or the element named
// by the `form` attribute when connected) instead of being stored and reset from insertion /
// removal / attribute-change hooks. Trees built by the parser and by cloning never run those
// hooks, and computing on demand costs one ancestor walk. This matches the "reset the form
// owner" algorithm (https://html.spec.whatwg.org/#reset-the-form-owner). The parser's
// form-element-pointer association (misnested markup like `<form><table><tr><td><input>` or
// a `</form>`-less form) is recorded separately (`parserAssociateForm`) and consulted first.

import {
  ELEMENT_NODE,
  F_CONNECTED,
  F_CONNECT_HOOK,
  F_PARSER_FORM,
  F_FACE,
  DOCUMENT_NODE,
} from "../../nodes/constants.ts";
import type { Document } from "../../nodes/Document.ts";
import type { NodeImpl } from "../../nodes/NodeImpl.ts";
import { T } from "../../nodes/tags.ts";
import { attr, indexConnectedElements, type ElementIndex } from "../../nodes/attributes.ts";
import { compareTreeOrder, nextElementInTree, treeRoot } from "../../nodes/traverse.ts";
import { I_HIDDEN, I_IMAGE, inputType } from "./input-type.ts";
import { $disabledFieldsetSeen, $forLabels, $formControlsVersion, $formAttrSeen, $impl } from "../../keys.ts";

// --- categories ---------------------------------------------------------------------------

/** https://html.spec.whatwg.org/#category-listed — button, fieldset, input, object, output, select, textarea. */
export function isListed(el: NodeImpl): boolean {
  const t = el.tag;
  return (
    (el.flags & F_FACE) !== 0 ||
    t === T.input ||
    t === T.button ||
    t === T.select ||
    t === T.textarea ||
    t === T.fieldset ||
    t === T.output ||
    t === T.object
  );
}

/** https://html.spec.whatwg.org/#category-submit — button, input, select, textarea (object is never submitted here). */
export function isSubmittable(el: NodeImpl): boolean {
  const t = el.tag;
  return (el.flags & F_FACE) !== 0 || t === T.input || t === T.button || t === T.select || t === T.textarea;
}

/** https://html.spec.whatwg.org/#category-reset — input, output, select, textarea. */
export function isResettable(el: NodeImpl): boolean {
  const t = el.tag;
  return (el.flags & F_FACE) !== 0 || t === T.input || t === T.select || t === T.textarea || t === T.output;
}

/** https://html.spec.whatwg.org/#category-label — button, input (not hidden), meter, output, progress, select, textarea. */
export function isLabelable(el: NodeImpl): boolean {
  switch (el.tag) {
    case T.button:
    case T.meter:
    case T.output:
    case T.progress:
    case T.select:
    case T.textarea:
      return true;
    case T.input:
      return inputType(el) !== I_HIDDEN;
  }
  return (el.flags & F_FACE) !== 0;
}

// --- id lookup ------------------------------------------------------------------------------

/** First element in `el`'s tree (shadow-root aware) whose id is `id`, or null. */
export function elementByIdInTree(el: NodeImpl, id: string): NodeImpl | null {
  if (id === "") return null;
  const root = treeRoot(el);
  // Connected and in the document tree (not a shadow tree): use the document's id index.
  if (root.type === DOCUMENT_NODE) return el.doc._idLookup(id);
  return walkForId(root, id);
}

function walkForId(root: NodeImpl, id: string): NodeImpl | null {
  for (let n = nextElementInTree(root, root); n !== null; n = nextElementInTree(n, root)) {
    if (n.id === id) return n;
  }
  return null;
}

// --- form owner -----------------------------------------------------------------------------

/**
 * The form owner of a form-associated element: https://html.spec.whatwg.org/#form-owner
 * (computed per https://html.spec.whatwg.org/#reset-the-form-owner, steps 3–4).
 */
export function formOwner(el: NodeImpl): NodeImpl | null {
  if ((el.flags & F_PARSER_FORM) !== 0 && el.tag !== T.form) {
    // F_PARSER_FORM and the parserLinks entry are set and cleared together.
    const form = parserLinks.get(el)!.form;
    if (form !== null && (el.tag === T.img || attr(el, "form") === null) && treeRoot(el) === treeRoot(form))
      return form;
    clearParserAssociation(el);
  }
  if (el.tag !== T.img) {
    const formId = attr(el, "form");
    if (formId !== null) {
      // Step 4: a listed element with a form attribute that is connected is associated with
      // the first element in its tree with that id, if it is a form, and nothing otherwise.
      if ((el.flags & F_CONNECTED) !== 0) {
        const target = elementByIdInTree(el, formId);
        return target !== null && target.tag === T.form ? target : null;
      }
    }
  }
  for (let p = el.parent; p !== null; p = p.parent) {
    if (p.tag === T.form) return p;
  }
  return null;
}

// --- parser association ------------------------------------------------------------------
// https://html.spec.whatwg.org/#association-of-controls-and-forms ("parser inserted" with the
// form element pointer). The form and its controls share a mutable link cell instead of a
// WeakRef: WeakRefs add `form` to V8's KeptObjects until the next macrotask, pinning closed
// windows across synchronous GC. Disconnecting the form clears `link.form`, releasing it for
// every control immediately, and an unreachable document's ephemeron entries collect together.
interface ParserFormLink {
  form: NodeImpl | null;
}
const parserLinks = new WeakMap<NodeImpl, ParserFormLink>();

export function parserAssociateForm(el: NodeImpl, form: NodeImpl): void {
  if (form.tag !== T.form) return;
  let link = parserLinks.get(form);
  if (link === undefined) parserLinks.set(form, (link = { form }));
  parserLinks.set(el, link);
  el.doc[$formControlsVersion]++;
  el.flags |= F_PARSER_FORM | F_CONNECT_HOOK;
  form.flags |= F_PARSER_FORM | F_CONNECT_HOOK;
}

/** The element or form's removal steps reset parser ownership. */
export function clearParserAssociation(el: NodeImpl): void {
  if ((el.flags & F_PARSER_FORM) !== 0) {
    el.flags &= ~F_PARSER_FORM;
    const link = parserLinks.get(el);
    if (link !== undefined) {
      if (link.form === el) link.form = null;
      parserLinks.delete(el);
    }
  }
}

/**
 * The subtree holding every element whose form owner is `form` (https://html.spec.whatwg.org/#form-owner).
 * Outside it only the parser's form element pointer or, for listed elements, a `form` attribute
 * naming the form's ID can associate an element, so without either the form itself is enough.
 * Forms usually have an ID and `form` attributes are rare: a document none of whose elements has
 * ever had one (Document[$formAttrSeen]) needs no walk of the whole tree for a form with an ID
 * (in a 10,000-node page, `form.elements` after a mutation 119 → 4 µs).
 */
export function formOwnerScope(form: NodeImpl, listed: boolean): NodeImpl {
  return (form.flags & F_PARSER_FORM) === 0 && (!listed || form.id === "" || !form.doc[$formAttrSeen])
    ? form
    : treeRoot(form);
}

/** The listed-control scan also covers every possible legacy named image. */
export interface FormControlsSnapshot extends Array<NodeImpl> {
  hasImage?: true;
}

/** All listed elements (excluding image buttons) whose form owner is `form`, in tree order: form.elements. */
export function formControls(
  form: NodeImpl,
  out: FormControlsSnapshot,
  includeImageButtons: boolean,
): FormControlsSnapshot {
  const root = formOwnerScope(form, true);
  for (
    let n = root.type === ELEMENT_NODE ? root : nextElementInTree(root, root);
    n !== null;
    n = nextElementInTree(n, root)
  ) {
    if (n.tag === T.img && !includeImageButtons) out.hasImage = true;
    if (!isListed(n)) continue;
    if (!includeImageButtons && n.tag === T.input && inputType(n) === I_IMAGE) continue;
    if (formOwner(n) === form) out.push(n);
  }
  return out;
}

// --- disabledness -------------------------------------------------------------------------

/** First legend element child of a fieldset. */
export function firstLegend(fieldset: NodeImpl): NodeImpl | null {
  for (let c = fieldset.first; c !== null; c = c.next) if (c.tag === T.legend) return c;
  return null;
}

/**
 * Whether `el` is a descendant of a disabled fieldset and not inside that fieldset's first legend.
 * https://html.spec.whatwg.org/#concept-fe-disabled
 */
export function inDisabledFieldset(el: NodeImpl): boolean {
  if (!el.doc[$disabledFieldsetSeen]) return false;
  let child = el;
  for (let p = el.parent; p !== null; child = p, p = p.parent) {
    if (p.tag === T.fieldset && attr(p, "disabled") !== null) {
      if (child.tag === T.legend && firstLegend(p) === child) continue;
      return true;
    }
  }
  return false;
}

/**
 * https://html.spec.whatwg.org/#concept-fe-disabled (button, input, select, textarea, fieldset),
 * https://html.spec.whatwg.org/#concept-option-disabled, optgroup's disabled attribute.
 * This is what `:disabled` matches.
 */
export function isActuallyDisabled(el: NodeImpl): boolean {
  if ((el.flags & F_FACE) !== 0) return attr(el, "disabled") !== null || inDisabledFieldset(el);
  switch (el.tag) {
    case T.button:
    case T.input:
    case T.select:
    case T.textarea:
    case T.fieldset:
      return attr(el, "disabled") !== null || inDisabledFieldset(el);
    case T.optgroup:
      return attr(el, "disabled") !== null;
    case T.option: {
      if (attr(el, "disabled") !== null) return true;
      const p = el.parent;
      return p !== null && p.tag === T.optgroup && attr(p, "disabled") !== null;
    }
  }
  return false;
}

/** Ancestor <datalist> bars an element from constraint validation and submission. */
export function hasDatalistAncestor(el: NodeImpl): boolean {
  for (let p = el.parent; p !== null; p = p.parent) if (p.tag === T.datalist) return true;
  return false;
}

// --- labels ---------------------------------------------------------------------------------

/** https://html.spec.whatwg.org/#labeled-control */
export function labeledControl(label: NodeImpl): NodeImpl | null {
  const forId = attr(label, "for");
  if (forId !== null) {
    const target = elementByIdInTree(label, forId);
    return target !== null && isLabelable(target) ? target : null;
  }
  for (let n = nextElementInTree(label, label); n !== null; n = nextElementInTree(n, label)) {
    if (isLabelable(n)) return n;
  }
  return null;
}

/** A controlled radio leaves and rejoins its name on each React update. A set keeps removal O(1). */
export function radioIndexAdd(index: Map<string, Set<NodeImpl>>, name: string, el: NodeImpl): void {
  const set = index.get(name);
  if (set === undefined) index.set(name, new Set<NodeImpl>().add(el));
  else set.add(el);
}

export function radioIndexRemove(index: Map<string, Set<NodeImpl>>, name: string, el: NodeImpl): void {
  const set = index.get(name)!;
  if (set.size === 1) index.delete(name);
  else set.delete(el);
}

function forLabelsIndex(doc: Document): ElementIndex {
  let map = doc[$forLabels];
  if (map === null) {
    map = new Map();
    doc[$forLabels] = map;
    indexConnectedElements(doc[$impl], map, "for");
  }
  return map;
}

const NO_LABELS: readonly NodeImpl[] = Object.freeze([]);

/**
 * Label elements whose labeled control is `el`, in tree order. https://html.spec.whatwg.org/#dom-lfe-labels
 *
 * A label names `el` by `for` (only when `el` has an ID), or is an ancestor without `for` whose
 * first labelable descendant is `el`. The ancestors are O(depth) and the document lazily indexes
 * its connected labels by `for` on first lookup, so only a detached control with an ID walks its tree.
 */
export function labelsFor(el: NodeImpl): readonly NodeImpl[] {
  if (el.id !== "" && (el.flags & F_CONNECTED) === 0) {
    const out: NodeImpl[] = [];
    const root = treeRoot(el);
    for (
      let n = root.type === ELEMENT_NODE ? root : nextElementInTree(root, root);
      n !== null;
      n = nextElementInTree(n, root)
    ) {
      if (n.tag === T.label && labeledControl(n) === el) out.push(n);
    }
    return out;
  }
  // Most controls have no label (buttons) or just one. Avoid growing an array for either case.
  let out: NodeImpl[] | undefined;
  for (let p = el.parent; p !== null; p = p.parent) {
    if (p.tag !== T.label || attr(p, "for") !== null || labeledControl(p) !== el) continue;
    if (out === undefined) out = [p];
    else out.unshift(p);
  }
  const named = el.id === "" ? undefined : forLabelsIndex(el.doc).get(el.id);
  if (named === undefined) return out ?? NO_LABELS;
  // labeledControl resolves `for` in the label's own tree, so a match shares el's tree.
  if (Array.isArray(named)) {
    out ??= [];
    for (const label of named) if (labeledControl(label) === el) out.push(label);
  } else if (labeledControl(named) === el) {
    if (out === undefined) return [named];
    out.push(named);
  } else return out ?? NO_LABELS;
  if (out.length > 1) out.sort(compareTreeOrder);
  return out;
}
