// https://dom.spec.whatwg.org/#interface-shadowroot
//
// OWNER: dom-core. Created by Element.attachShadow (nodes/Element.ts). Slot assignment lives
// in nodes/slots.ts; event path handling (ShadowRoot "get the parent", retargeting) in
// events/dispatch.ts.

import { F_CONNECTED, F_SHADOW_ROOT } from "./constants.ts";
import type { Document } from "./Document.ts";
import type { Element } from "./Element.ts";
import type { NodeImpl } from "./NodeImpl.ts";
import { DocumentFragment } from "./DocumentFragment.ts";
import { treeRoot } from "./traverse.ts";
import { setToStringTag } from "../webidl-runtime.ts";
import { checkPointArguments } from "../webidl-convert.ts";
import { parseFragment, setHTMLUnsafe } from "../parser/index.ts";
import { getHTML, serializeChildren, type GetHTMLOptions } from "../serializer/index.ts";
import {
  $availableToElementInternals,
  $clonable,
  $declarative,
  $delegatesFocus,
  $focused,
  $impl,
  $mode,
  $serializable,
  $slotAssignment,
} from "../keys.ts";

export type ShadowRootMode = "open" | "closed";
export type SlotAssignmentMode = "manual" | "named";

/**
 * https://dom.spec.whatwg.org/#concept-attach-a-shadow-root step 11: "available to element
 * internals" when the host's custom element state is "precustomized" or "custom"
 * (html/custom-elements.ts installs the check).
 */
let customStateCheck: ((host: Element) => boolean) | null = null;

export function setShadowHostCustomStateCheck(fn: (host: Element) => boolean): void {
  customStateCheck = fn;
}

export class ShadowRoot extends DocumentFragment {
  /** https://dom.spec.whatwg.org/#shadowroot-mode */
  declare [$mode]: ShadowRootMode;
  declare [$delegatesFocus]: boolean;
  declare [$slotAssignment]: SlotAssignmentMode;
  declare [$clonable]: boolean;
  declare [$serializable]: boolean;
  /** https://dom.spec.whatwg.org/#shadowroot-declarative */
  declare [$declarative]: boolean;
  /** https://dom.spec.whatwg.org/#shadowroot-available-to-element-internals */
  declare [$availableToElementInternals]: boolean;

  /** @internal Use Element.attachShadow. */
  constructor(
    doc: Document,
    host: Element,
    mode: ShadowRootMode,
    delegatesFocus: boolean,
    slotAssignment: SlotAssignmentMode,
    clonable: boolean,
    serializable: boolean,
  ) {
    if (arguments.length < 3) throw new TypeError("Illegal constructor");
    super(doc);
    const impl = this[$impl];
    impl.flags |= F_SHADOW_ROOT;
    // Connectedness is shadow-including: a shadow root is connected iff its host is.
    if ((host[$impl].flags & F_CONNECTED) !== 0) impl.flags |= F_CONNECTED;
    impl.fragmentHost = host[$impl];
    this[$mode] = mode;
    this[$delegatesFocus] = delegatesFocus;
    this[$slotAssignment] = slotAssignment;
    this[$clonable] = clonable;
    this[$serializable] = serializable;
    this[$declarative] = false;
    this[$availableToElementInternals] = customStateCheck !== null && customStateCheck(host);
  }

  get mode(): ShadowRootMode {
    return this[$mode];
  }

  get host(): Element {
    return this[$impl].fragmentHost!.node as Element;
  }

  get delegatesFocus(): boolean {
    return this[$delegatesFocus];
  }

  get slotAssignment(): SlotAssignmentMode {
    return this[$slotAssignment];
  }

  get clonable(): boolean {
    return this[$clonable];
  }

  get serializable(): boolean {
    return this[$serializable];
  }

  /** https://html.spec.whatwg.org/#dom-shadowroot-innerhtml */
  get innerHTML(): string {
    return serializeChildren(this[$impl]);
  }

  set innerHTML(value: string) {
    const fragment = parseFragment(value === null ? "" : String(value), this[$impl].fragmentHost!);
    this._replaceAll(fragment.node);
  }

  /** https://html.spec.whatwg.org/#dom-shadowroot-gethtml (serializableShadowRoots / shadowRoots options not supported) */
  getHTML(options?: GetHTMLOptions): string {
    return getHTML(this[$impl], options);
  }

  /** https://html.spec.whatwg.org/#dom-shadowroot-sethtmlunsafe */
  setHTMLUnsafe(html: string): void {
    setHTMLUnsafe(this[$impl], String(html));
  }

  /**
   * https://html.spec.whatwg.org/#dom-documentorshadowroot-activeelement — the document's
   * focused element retargeted against this shadow root, if it is in this shadow tree.
   */
  get activeElement(): Element | null {
    const self = this[$impl];
    let candidate: NodeImpl | null = self.doc[$focused];
    while (candidate !== null) {
      const root = treeRoot(candidate);
      if (root === self) return candidate.node as Element;
      if ((root.flags & F_SHADOW_ROOT) === 0) return null;
      candidate = root.fragmentHost;
    }
    return null;
  }

  /** CSSOM View hit testing: no layout. */
  elementFromPoint(x: number, y: number): Element | null {
    checkPointArguments("elementFromPoint", "ShadowRoot", arguments.length, x, y);
    return null;
  }

  elementsFromPoint(x: number, y: number): Element[] {
    checkPointArguments("elementsFromPoint", "ShadowRoot", arguments.length, x, y);
    return [];
  }
}

setToStringTag(ShadowRoot);
