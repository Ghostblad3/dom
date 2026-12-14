/**
 * Cloning nodes — differential against jsdom.
 *
 * Spec:
 *   - clone a node:  https://dom.spec.whatwg.org/#concept-node-clone
 *   - importNode():  https://dom.spec.whatwg.org/#dom-document-importnode
 */
import { describe } from "vitest";
import { differential, type AnyWindow } from "../../src/harness.ts";

const CLONES: [string, (w: AnyWindow, node: AnyWindow) => AnyWindow][] = [
  ["cloneNode", (_w, node) => node.cloneNode(true)],
  ["importNode", (w, node) => w.document.importNode(node, true)],
];

describe("clone a node — https://dom.spec.whatwg.org/#concept-node-clone", () => {
  differential("shallow and deep document clones keep the original base URL", (w) => {
    const base = w.document.createElement("base");
    base.href = "/original/";
    w.document.head.append(base);
    const shallow = w.document.cloneNode();
    const deep = w.document.cloneNode(true);
    base.href = "/changed/";
    return [shallow.baseURI, deep.baseURI];
  });

  for (const [method, clone] of CLONES) {
    differential(`${method} copies processing instruction data containing "?>" without validating it`, (w) => {
      const pi = w.document.createProcessingInstruction("target", "data");
      pi.data = "a?>b";
      const copy = clone(w, pi);
      return { target: copy.target, data: copy.data, same: copy === pi };
    });
  }
});
