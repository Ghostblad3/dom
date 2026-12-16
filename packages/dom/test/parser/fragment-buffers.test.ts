/**
 * Reuse during HTML fragment parsing and reconstruction of active formatting elements.
 * https://html.spec.whatwg.org/#html-fragment-parsing-algorithm
 * https://html.spec.whatwg.org/#reconstruct-the-active-formatting-elements
 * https://html.spec.whatwg.org/#adoption-agency-algorithm
 * https://html.spec.whatwg.org/#insert-a-foreign-element
 */
import { JSDOM } from "jsdom";
import { expect, test } from "vitest";
import { createWindow } from "@ctrl/dom";
import { $impl } from "../../src/keys.ts";
import { Document } from "../../src/nodes/Document.ts";
import { parseFragment } from "../../src/parser/index.ts";

test("a nested parse cannot overwrite the outer parser's scripting flag", () => {
  const context = Document._createHTML(null).createElement("section")[$impl];
  const html = "<noscript><b>text</b></noscript>";
  const outer = parseFragment(html, context, {
    scripting: true,
    get processingInstructions() {
      const nested = parseFragment(html, context, { scripting: false });
      expect(nested.node.textContent).toBe("text");
      return false;
    },
  });
  expect(outer.node.textContent).toBe("<b>text</b>");
});

test("reconstructing a formatting element uses its own attributes after earlier entries were recycled", () => {
  const w = createWindow();
  const oracle = new JSDOM();
  const actual = w.document.createElement("section");
  const expected = oracle.window.document.createElement("section");
  try {
    for (const html of [
      '<a href="/old" title="old">old</a><p><b>bold<i class="new">both</b>italic</i>',
      '<strong data-old="1">prev</strong><i><b class="x"><p>both</i>bold</b>',
      '<table><tr><td><i id="old">one<td><em>two</table><b><p>three</b>four',
      '<p><b x="1" y="2"><b y="2" x="1"><b x="1" y="2"><b y="2" x="1">four</p>three',
    ]) {
      actual.innerHTML = html;
      expected.innerHTML = html;
      expect(actual.innerHTML).toBe(expected.innerHTML);
    }
  } finally {
    oracle.window.close();
    w.close();
  }
});

test("foreign attributes keep their spelling and namespace as the tokenizer reuses slots", () => {
  const w = createWindow();
  try {
    const root = w.document.body!;
    root.innerHTML = `
      <svg viewbox="0 0 1 1" class="icon" id="s">
        <use xlink:href="#s" xml:lang="fr"/><path id="p" strokeWidth="2"/>
      </svg>
      <math><mi definitionurl="math">x</mi></math><a href="#p">path</a>`;
    const svg = w.document.getElementById("s")!;
    expect(svg.getAttribute("viewBox")).toBe("0 0 1 1");
    expect(root.querySelector(".icon")).toBe(svg);
    const use = svg.firstElementChild!;
    expect(use.getAttributeNS("http://www.w3.org/1999/xlink", "href")).toBe("#s");
    expect(use.getAttributeNS("http://www.w3.org/XML/1998/namespace", "lang")).toBe("fr");
    const path = w.document.getElementById("p")!;
    expect(path.getAttributeNames()).toEqual(["id", "strokewidth"]);
    expect(root.querySelector("mi")!.getAttribute("definitionURL")).toBe("math");
    expect(root.lastElementChild!.getAttributeNS(null, "href")).toBe("#p");
  } finally {
    w.close();
  }
});
