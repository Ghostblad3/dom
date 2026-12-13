// https://dom.spec.whatwg.org/#interface-documentfragment

import { DOCUMENT_FRAGMENT_NODE } from "./constants.ts";
import type { Document } from "./Document.ts";
import { Node } from "./Node.ts";
import { currentDocument } from "../window/current.ts";
import {
  installNonElementParentNode,
  installParentNode,
  type NonElementParentNode,
  type ParentNode,
} from "./mixins.ts";

export class DocumentFragment extends Node {
  constructor(doc: Document = currentDocument()) {
    super(DOCUMENT_FRAGMENT_NODE, doc);
  }
}

export interface DocumentFragment extends ParentNode, NonElementParentNode {}
installParentNode(DocumentFragment);
installNonElementParentNode(DocumentFragment);
