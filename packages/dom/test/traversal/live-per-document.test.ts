/**
 * Live ranges and NodeIterators are kept per node document, so a mutation only pays for the
 * ranges and iterators of its own document. A test worker holds many documents: other test
 * files' windows, and throwaway documents such as the one DOMPurify parses into and walks with
 * a NodeIterator on every `sanitize()`.
 *
 * Spec: DOM Standard
 *   - NodeIterator pre-removing steps, run for "each NodeIterator object iterator whose root's
 *     node document is node's node document": https://dom.spec.whatwg.org/#concept-node-remove (step 7),
 *     https://dom.spec.whatwg.org/#nodeiterator-pre-removing-steps
 *   - adopt: https://dom.spec.whatwg.org/#concept-node-adopt
 *   - live ranges: https://dom.spec.whatwg.org/#concept-live-range
 */
import { describe, expect, test } from "vitest";
import { differential, makeCtrlDomWindow, type AnyWindow } from "../../../../tests/compat/src/harness.ts";
import { $iterators, $ranges } from "../../src/keys.ts";

interface Filed {
  [$iterators]: { refs: unknown[] } | null;
  [$ranges]: { refs: unknown[] } | null;
}

const filed = (document: unknown) => document as Filed;

function iteratorAtA(w: AnyWindow) {
  w.document.body.innerHTML = '<div id="root"><p id="a"></p><p id="b"></p></div>';
  const root = w.document.getElementById("root");
  const it = w.document.createNodeIterator(root, w.NodeFilter.SHOW_ELEMENT);
  it.nextNode();
  it.nextNode();
  return { root, it };
}

describe("NodeIterator pre-removing steps — https://dom.spec.whatwg.org/#nodeiterator-pre-removing-steps", () => {
  differential("step 7 of remove still reaches an iterator whose root was adopted into another document", (w) => {
    const { root, it } = iteratorAtA(w);
    const other = w.document.implementation.createHTMLDocument("other");
    other.body.appendChild(root);
    other.getElementById("a").remove();
    return [it.referenceNode.id, it.pointerBeforeReferenceNode, it.nextNode()?.id];
  });

  differential("removing the current node inside template content preserves traversal", (w) => {
    const template = w.document.createElement("template");
    template.innerHTML = "<p>a</p><p>b</p>";
    const it = w.document.createNodeIterator(template.content, w.NodeFilter.SHOW_ELEMENT);
    it.nextNode().remove();
    return [it.referenceNode === template.content, it.nextNode()?.textContent];
  });

  differential("an iterator whose root stayed behind is not moved by an adoption elsewhere in its document", (w) => {
    const { it } = iteratorAtA(w);
    const other = w.document.implementation.createHTMLDocument("other");
    other.body.appendChild(w.document.getElementById("b"));
    w.document.getElementById("a").remove();
    return [it.referenceNode.id, it.pointerBeforeReferenceNode, it.nextNode() === null];
  });
});

describe("per-document bookkeeping — https://dom.spec.whatwg.org/#concept-node-remove", () => {
  test("a NodeIterator is filed under its root's node document only", () => {
    const w = makeCtrlDomWindow();
    const parsed = new w.DOMParser().parseFromString("<p>one</p><p>two</p>", "text/html");
    const it = parsed.createNodeIterator(parsed.body);
    expect(it.nextNode()).toBe(parsed.body);
    expect(filed(parsed)[$iterators]?.refs).toHaveLength(1);
    expect(filed(w.document)[$iterators]).toBeNull();
  });

  test("adoption moves the iterator's entry to the new document and empties the old list", () => {
    const w = makeCtrlDomWindow();
    const { root, it } = iteratorAtA(w);
    const other = w.document.implementation.createHTMLDocument("other");
    other.body.appendChild(root);
    expect(it.root).toBe(root);
    expect(filed(w.document)[$iterators]).toBeNull();
    expect(filed(other)[$iterators]?.refs).toHaveLength(1);
  });

  test("a live range in one window leaves another window's document without range bookkeeping", () => {
    const first = makeCtrlDomWindow();
    const range = first.document.createRange();
    range.selectNodeContents(first.document.body);
    const second = makeCtrlDomWindow();
    second.document.body.innerHTML = "<p>a</p><p>b</p>";
    second.document.body.replaceChildren();
    expect(range.collapsed).toBe(true);
    expect(filed(first.document)[$ranges]?.refs).toHaveLength(1);
    expect(filed(second.document)[$ranges]).toBeNull();
  });
});
