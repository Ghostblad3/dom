/**
 * Selector matching behavior of this engine: fast paths, caches, pseudo-classes, internal API.
 *
 * Specs:
 *   DOM §4.2.6 scope-match a selectors string — https://dom.spec.whatwg.org/#scope-match-a-selectors-string
 *   Selectors 4 — https://drafts.csswg.org/selectors-4/
 *     §4 logical combinations (:is/:where/:not/:has) — https://drafts.csswg.org/selectors-4/#logical-combination
 *     §14 tree-structural pseudo-classes — https://drafts.csswg.org/selectors-4/#structural-pseudos
 *     §6.3 case-sensitivity — https://drafts.csswg.org/selectors-4/#attribute-case
 *   HTML §4.16.2 case-sensitivity of selectors — https://html.spec.whatwg.org/#case-sensitivity-of-selectors
 *   HTML §4.16.3 pseudo-classes — https://html.spec.whatwg.org/#pseudo-classes
 *
 * The differential section runs the same selectors on jsdom (its engine is
 * @asamuzakjp/dom-selector) and compares the matched ids.
 */
import { assert, beforeEach, describe, expect, test } from "vitest";
import { JSDOM } from "jsdom";
import { createWindow, type Document, Element, HTMLElement } from "@ctrl/dom";
import {
  compileSelectorList,
  matchesSelector,
  matchesSelectorDirect,
  matchingSpecificity,
  selectorAttributeNames,
  serializeSelector,
  setHoverTarget,
  setActiveTarget,
  KEY_ID,
  KEY_CLASS,
  KEY_TAG,
  KEY_NONE,
} from "../../src/selectors/internal.ts";
import { $impl } from "../../src/keys.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEl = any;

let document: Document;
const ids = (list: ArrayLike<AnyEl>) => Array.from(list, (e: AnyEl) => e.id);
const $$ = (sel: string, root: AnyEl = document) => ids(root.querySelectorAll(sel));
const impl = (el: AnyEl) => el[$impl];

beforeEach(() => {
  document = createWindow().document;
});

describe("Element selector methods take one required argument — https://dom.spec.whatwg.org/#dom-element-matches", () => {
  test.each(["matches", "webkitMatchesSelector", "closest"] as const)(
    "%s() without an argument is a TypeError, and an explicit undefined is the selector `undefined`",
    (method) => {
      const el = document.createElement("undefined");
      document.body!.append(el);
      expect(() => (el[method] as () => unknown)()).toThrow(
        new TypeError(`Failed to execute '${method}' on 'Element': 1 argument required, but only 0 present.`),
      );
      expect(el[method](undefined as never)).toBe(method === "closest" ? el : true);
      el.remove();
    },
  );
});

describe("scope-match a selectors string — https://dom.spec.whatwg.org/#scope-match-a-selectors-string", () => {
  test("step 2: an invalid selector throws a SyntaxError with the browser's message shape", () => {
    expect(() => document.querySelector("div[a")).not.toThrow(); // `[` blocks close at EOF (css-syntax)
    expect(() => document.querySelector("div[")).toThrow(expect.objectContaining({ name: "SyntaxError" }));
    expect(() => document.querySelector("#1")).toThrow(
      expect.objectContaining({
        name: "SyntaxError",
        message: "Failed to execute 'querySelector' on 'Document': '#1' is not a valid selector.",
      }),
    );
    expect(() => document.body!.matches(":foo")).toThrow(
      expect.objectContaining({ message: "Failed to execute 'matches' on 'Element': ':foo' is not a valid selector." }),
    );
    expect(() => document.createDocumentFragment().querySelectorAll("a,")).toThrow(
      expect.objectContaining({
        message: "Failed to execute 'querySelectorAll' on 'DocumentFragment': 'a,' is not a valid selector.",
      }),
    );
  });

  test("invalid selectors keep throwing when served from the compiled-selector cache", () => {
    expect(() => document.querySelector(":nope")).toThrow();
    expect(() => document.querySelector(":nope")).toThrow();
  });

  test("results are descendants only, in tree order, without duplicates for overlapping lists", () => {
    document.body!.innerHTML = `<div id=a class=x><p id=b class=x><span id=c class="x y"></span></p></div>`;
    const a = document.getElementById("a")!;
    expect($$(".x, .y, span, p", a)).toEqual(["b", "c"]);
    expect($$("div .x")).toEqual(["b", "c"]);
  });

  test("selectors match against the whole tree, not just the subtree (ancestors outside the root count)", () => {
    document.body!.innerHTML = `<section id=s><div id=a><p id=b></p></div></section>`;
    const a = document.getElementById("a")!;
    expect($$("section p", a)).toEqual(["b"]);
    expect($$("section > div > p", a)).toEqual(["b"]);
  });

  test("pseudo-elements never match querySelector/matches, but are valid", () => {
    document.body!.innerHTML = `<p id=a></p>`;
    expect($$("p::before")).toEqual([]);
    expect($$("p::before, p")).toEqual(["a"]);
    expect(document.getElementById("a")!.matches("p::after")).toBe(false);
    expect(document.getElementById("a")!.closest("p::marker")).toBeNull();
  });
});

describe("fast paths — #id, .class, tag, [attr], [attr=v], *", () => {
  test("#id uses the document index for connected roots and honors duplicates in tree order", () => {
    document.body!.innerHTML = `<div id=root><p id=dup></p><span id=dup></span></div><b id=dup></b>`;
    const root = document.getElementById("root")!;
    expect(Array.from(root.querySelectorAll("#dup"), (e: AnyEl) => e.localName)).toEqual(["p", "span"]);
    expect(document.querySelector("#dup")!.localName).toBe("p");
    expect(root.querySelector("#root")).toBeNull(); // the root itself is excluded
  });

  test("#id on a detached subtree scans (detached elements are not indexed)", () => {
    const div = document.createElement("div");
    div.innerHTML = `<i id=x></i>`;
    expect(div.querySelector("#x")).toBe(div.firstChild);
  });

  test("#id index answers stay correct across id changes and moves", () => {
    document.body!.innerHTML = `<div id=a></div><div id=b></div>`;
    const a = document.getElementById("a")!;
    expect(document.querySelector("#a")).toBe(a);
    a.id = "z";
    expect(document.querySelector("#a")).toBeNull();
    expect(document.querySelector("#z")).toBe(a);
    document.getElementById("b")!.appendChild(a);
    expect(document.getElementById("b")!.querySelector("#z")).toBe(a);
  });

  test("tag selectors are ASCII case-insensitive for HTML elements, case-sensitive for SVG (https://html.spec.whatwg.org/#case-sensitivity-of-selectors)", () => {
    document.body!.innerHTML = `<DIV id=d></DIV><svg id=s><foreignObject id=f></foreignObject></svg>`;
    expect($$("div")).toEqual(["d"]);
    expect($$("DIV")).toEqual(["d"]);
    expect($$("foreignObject")).toEqual(["f"]);
    expect($$("foreignobject")).toEqual([]);
  });

  test("[attr] names are lowercased for HTML elements only", () => {
    document.body!.innerHTML = `<div id=d data-TestId=x></div><svg><g id=g viewBox="0 0 1 1"></g></svg>`;
    expect($$("[data-testid=x]")).toEqual(["d"]);
    expect($$("[DATA-TESTID]")).toEqual(["d"]);
    expect($$("[viewBox]")).toEqual(["g"]);
    expect($$("[viewbox]")).toEqual([]);
  });

  test("* returns every descendant element in tree order", () => {
    document.body!.innerHTML = `<a id=1><b id=2></b>text<!--c--><i id=3></i></a>`;
    expect($$("*", document.body)).toEqual(["1", "2", "3"]);
  });

  test("static lists: each call returns a new NodeList unaffected by later mutation", () => {
    document.body!.innerHTML = `<p id=a></p>`;
    const first = document.querySelectorAll("p");
    document.body!.append(document.createElement("p"));
    expect(first.length).toBe(1);
    expect(document.querySelectorAll("p").length).toBe(2);
    expect(document.querySelectorAll("p")).not.toBe(document.querySelectorAll("p"));
  });
});

describe("version-stamped result cache — Document[$version] (docs/ARCHITECTURE.md, performance invariant 4)", () => {
  test("repeated queries return fresh NodeLists with identical contents", () => {
    document.body!.innerHTML = `<p id=a class=x></p><p id=b class=x></p>`;
    const l1 = document.querySelectorAll(".x");
    const l2 = document.querySelectorAll(".x");
    expect(l1).not.toBe(l2);
    expect(ids(l1)).toEqual(ids(l2));
  });

  test("tree, attribute and text mutations invalidate cached results", () => {
    document.body!.innerHTML = `<p id=a class=x></p><p id=b></p>`;
    expect($$(".x")).toEqual(["a"]);
    expect(document.querySelector(".x")!.id).toBe("a");
    document.getElementById("b")!.className = "x";
    expect($$(".x")).toEqual(["a", "b"]);
    document.getElementById("a")!.remove();
    expect(document.querySelector(".x")!.id).toBe("b");
    expect($$("p:empty")).toEqual(["b"]);
    document.getElementById("b")!.textContent = "t";
    expect($$("p:empty")).toEqual([]);
    (document.getElementById("b")!.firstChild as AnyEl).data = "";
    expect($$("p:empty")).toEqual(["b"]);
  });

  test("mutations of a detached tree invalidate its cached results", () => {
    const div = document.createElement("div");
    div.innerHTML = `<i class=x></i>`;
    expect(div.querySelectorAll(".x").length).toBe(1);
    div.append(document.createElement("i"));
    (div.lastChild as AnyEl).className = "x";
    expect(div.querySelectorAll(".x").length).toBe(2);
  });

  test("results are per root", () => {
    document.body!.innerHTML = `<div id=r1><b id=x1></b></div><div id=r2><b id=x2></b></div>`;
    expect($$("b", document.getElementById("r1"))).toEqual(["x1"]);
    expect($$("b", document.getElementById("r2"))).toEqual(["x2"]);
  });

  test("state pseudo-classes (not covered by the version) are never served from the cache", () => {
    document.body!.innerHTML = `<input id=c type=checkbox><input id=i>`;
    expect($$(":checked")).toEqual([]);
    (document.getElementById("c") as AnyEl).checked = true;
    expect($$(":checked")).toEqual(["c"]);
    (document.getElementById("i") as AnyEl).focus();
    expect($$("input:focus")).toEqual(["i"]);
    (document.getElementById("c") as AnyEl).focus();
    expect($$("input:focus")).toEqual(["c"]);
  });
});

describe("attribute selectors — https://drafts.csswg.org/selectors-4/#attribute-selectors", () => {
  beforeEach(() => {
    document.body!.innerHTML = `<input id=a type=CHECKBOX title="Hello World" lang=en-US class="one two"><div id=b title=hello data-x=""></div>`;
  });

  test("HTML case-insensitive attribute values ([type] etc.) match ASCII case-insensitively (https://html.spec.whatwg.org/#case-sensitivity-of-selectors)", () => {
    expect($$("[type=checkbox]")).toEqual(["a"]);
    expect($$("[type=checkbox s]")).toEqual([]);
    expect($$("[title=hello]")).toEqual(["b"]); // title is case-sensitive
  });

  test("the i flag forces ASCII case-insensitive matching; s forces sensitive", () => {
    expect($$("[title=hello i]")).toEqual(["a", "b"].filter((id) => id === "b"));
    expect($$("[title^=HELLO i]")).toEqual(["a", "b"]);
    expect($$("[title*=WORLD i]")).toEqual(["a"]);
  });

  test("operators: ~= |= ^= $= *=, and empty-value rules", () => {
    expect($$("[class~=two]")).toEqual(["a"]);
    expect($$("[class~='one two']")).toEqual([]);
    expect($$("[lang|=en]")).toEqual(["a"]);
    expect($$("[title$=World]")).toEqual(["a"]);
    expect($$("[title^='']")).toEqual([]);
    expect($$("[data-x='']")).toEqual(["b"]);
    expect($$("[data-x]")).toEqual(["b"]);
  });

  test("namespaced attributes: [attr] matches only no-namespace attributes; [*|attr] any", () => {
    const el = document.getElementById("b")!;
    el.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", "#x");
    expect($$("[href]")).toEqual([]);
    expect($$("[*|href]")).toEqual(["b"]);
    expect(() => document.querySelector("[xlink|href]")).toThrow(expect.objectContaining({ name: "SyntaxError" }));
  });
});

describe("logical combinations — https://drafts.csswg.org/selectors-4/#logical-combination", () => {
  beforeEach(() => {
    document.body!.innerHTML = `
      <ul id=list>
        <li id=l1><a id=a1 href=#>x</a></li>
        <li id=l2 class=sel><span id=s2></span></li>
        <li id=l3></li>
      </ul>
      <p id=p1></p><p id=p2 class=x></p>`;
  });

  test(":is/:where match any argument; :is() with only invalid arguments matches nothing", () => {
    expect($$(":is(.sel, #l3)")).toEqual(["l2", "l3"]);
    expect($$("li:where(:not(.sel))")).toEqual(["l1", "l3"]);
    expect($$(":is(:unknown, #p1)")).toEqual(["p1"]);
    expect($$(":is(:unknown)")).toEqual([]);
  });

  test(":not() with complex arguments", () => {
    expect($$("li:not(ul > .sel)")).toEqual(["l1", "l3"]);
    expect($$("p:not(.x, #nope)")).toEqual(["p1"]);
  });

  test(":has() with descendant, child, next-sibling and subsequent-sibling relative selectors (https://drafts.csswg.org/selectors-4/#relational)", () => {
    expect($$("li:has(a)")).toEqual(["l1"]);
    expect($$("ul:has(> li > span)")).toEqual(["list"]);
    expect($$("li:has(+ .sel)")).toEqual(["l1"]);
    expect($$("li:has(~ #l3)")).toEqual(["l1", "l2"]);
    expect($$("p:has(+ p.x)")).toEqual(["p1"]);
    expect($$("ul:has(+ p ~ .x)")).toEqual(["list"]);
    expect($$(":has(> #l2 span)")).toEqual(["list"]);
    expect($$("li:not(:has(*))")).toEqual(["l3"]);
  });

  test(":has() with a compound containing an ancestor combinator outside the anchor", () => {
    expect($$("li:has(body li a)")).toEqual([]); // the leftmost compound must still be a descendant of the anchor
    expect($$("ul:has(li a)")).toEqual(["list"]);
  });

  test(":has() re-evaluates after mutations (no invalidation state)", () => {
    expect($$("li:has(b)")).toEqual([]);
    document.getElementById("l3")!.append(document.createElement("b"));
    expect($$("li:has(b)")).toEqual(["l3"]);
  });

  test(":has() finds strict descendant witnesses in tree order after a move or attribute change", () => {
    const root = document.createElement("section");
    root.className = "panel";
    root.innerHTML = `
      <div id="outer" class="panel"><div id="inner" class="panel"><i data-hit="yes"></i></div></div>
      <!-- branches do not share witnesses -->
      <div id="self" class="panel" data-hit="yes"></div>
      <div id="right" class="panel"><div><b data-hit="yes"></b></div></div>`;
    const selector = "div.panel:has([data-hit=yes])";
    const snapshot = root.querySelectorAll(selector);
    expect(ids(snapshot)).toEqual(["outer", "inner", "right"]);
    expect(root.querySelector(selector)).toBe(snapshot[0]);
    expect($$(".panel:has([data-hit=yes])", root)).toEqual(["outer", "inner", "right"]);

    root.querySelector("#self")!.append(root.querySelector("i")!);
    root.querySelector("b")!.setAttribute("data-hit", "no");
    expect($$(selector, root)).toEqual(["self"]);
    expect(root.querySelector(selector)?.id).toBe("self");
    expect(ids(snapshot)).toEqual(["outer", "inner", "right"]);
  });

  test(":has() stays inside the queried node tree, including for a shadow root", () => {
    const host = document.createElement("div");
    host.className = "panel";
    document.body!.append(host);
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `<div id="shadow" class="panel"><i class="marker"></i></div>`;
    const selector = ".panel:has(.marker)";
    expect($$(selector)).toEqual([]);
    expect($$(selector, shadow)).toEqual(["shadow"]);
  });

  test(":has() handles a deep detached chain without skipping ancestors or including the root", () => {
    const root = document.createDocumentFragment();
    const panels = [];
    let parent = root.appendChild(document.createElement("div"));
    for (let i = 0; i < 1500; i++) {
      parent = parent.appendChild(document.createElement("div"));
      parent.className = "panel";
      panels.push(parent);
    }
    parent.classList.add("marker");
    const selector = ".panel:has(.marker)";
    expect(Array.from(root.querySelectorAll(selector))).toEqual(panels.slice(0, -1));
    expect(Array.from(panels[0].querySelectorAll(selector))).toEqual(panels.slice(1, -1));
    parent.classList.remove("marker");
    expect(root.querySelectorAll(selector)).toHaveLength(0);
  });

  test(":has() preserves element-local matching in HTML, SVG and quirks mode", () => {
    const quirks = createWindow({
      html: `
      <main>
        <div id="upper" class="PANEL"><svg><foreignObject data-hit="YES"/></svg></div>
        <div id="lower" class="panel"><svg><foreignObject data-hit="no"/></svg></div>
      </main>`,
    });
    const root = quirks.document.querySelector("main")!;
    const svgSelector = ".panel:has(foreignObject[data-hit=yes i])";
    expect($$(svgSelector, root)).toEqual(["upper"]);
    expect($$(".panel:has(foreignobject[data-hit=yes i])", root)).toEqual([]);
    root.querySelector("#upper")!.firstElementChild!.setAttribute("id", "WITNESS");
    expect($$(".panel:has(#witness)", root)).toEqual(["upper"]);
    const target = root.querySelector("#lower")!;
    const span = target.appendChild(quirks.document.createElement("span"));
    assert(span instanceof HTMLElement);
    span.style.color = "red";
    expect($$('.panel:has([style*="color: red"])', root)).toEqual(["lower"]);
    quirks.close();
  });

  test(":has() agrees with per-element matching through branching edits", () => {
    const root = document.createElement("main");
    const left = root.appendChild(document.createElement("section"));
    const right = root.appendChild(document.createElement("section"));
    const nodes = [left, right];
    let state = 0x4ab1e418;
    const pick = (n: number) => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % n;
    for (let i = 0; i < 160; i++) {
      const parent = pick(4) === 0 ? nodes[pick(2)] : nodes[pick(nodes.length)];
      const node = document.createElement(pick(3) === 0 ? "span" : "div");
      node.id = `n${i}`;
      node.className = pick(3) === 0 ? "marker" : "panel";
      if (pick(4) === 0) node.setAttribute("data-hit", "YES");
      parent.append(node, document.createTextNode("text"), document.createComment("comment"));
      nodes.push(node);
    }
    const selectors = [
      ".panel:has(.marker)",
      "div.panel:has(span[data-hit=yes i])",
      "[data-hit]:has(.panel)",
      ":has(#n35)",
      ".panel:has(*)",
    ];
    for (let step = 0; step < 32; step++) {
      const changed = nodes[2 + pick(nodes.length - 2)];
      nodes[pick(2)].append(changed);
      changed.classList.toggle("marker");
      changed.toggleAttribute("data-hit");
      const scope = step % 3 === 0 ? nodes[pick(2)] : root;
      const candidates = Array.from(scope.querySelectorAll("*")).filter((node) => node instanceof Element);
      for (const selector of selectors) {
        const want = candidates.filter((el) => el.matches(selector));
        expect(ids(scope.querySelectorAll(selector)), `${selector}, edit ${step}`).toEqual(ids(want));
      }
    }
  });
});

describe("tree-structural pseudo-classes — https://drafts.csswg.org/selectors-4/#structural-pseudos", () => {
  function table(rows: number): void {
    document.body!.innerHTML = `<table><tbody id=tb>${Array.from({ length: rows }, (_, i) => `<tr id=r${i + 1} class=${i % 3 === 0 ? "a" : "b"}><td></td></tr>`).join("")}</tbody></table>`;
  }

  test(":nth-child(An+B) and :nth-last-child over a wide parent", () => {
    table(10);
    expect($$("tr:nth-child(odd)")).toEqual(["r1", "r3", "r5", "r7", "r9"]);
    expect($$("tr:nth-child(3n+1)")).toEqual(["r1", "r4", "r7", "r10"]);
    expect($$("tr:nth-child(-n+2)")).toEqual(["r1", "r2"]);
    expect($$("tr:nth-last-child(2)")).toEqual(["r9"]);
    expect($$("tr:nth-last-child(-n+3)")).toEqual(["r8", "r9", "r10"]);
  });

  test(":nth-child(An+B of S) counts only siblings matching S", () => {
    table(10);
    expect($$("tr:nth-child(2 of .a)")).toEqual(["r4"]);
    expect($$("tr:nth-last-child(1 of .b)")).toEqual(["r9"]);
    expect($$("tr:nth-child(odd of .b)")).toEqual(["r2", "r5", "r8"]);
  });

  test("index memos are invalidated by mutations between queries", () => {
    table(4);
    expect($$("tr:nth-child(2)")).toEqual(["r2"]);
    document.getElementById("r1")!.remove();
    expect($$("tr:nth-child(2)")).toEqual(["r3"]);
    expect(document.getElementById("r3")!.matches(":nth-child(2)")).toBe(true);
  });

  test(":nth-of-type and related pseudo-classes count siblings of the same local name in HTML", () => {
    document.body!.innerHTML = `<div id=d><p id=p1></p><span id=s1></span><p id=p2></p><span id=s2></span><p id=p3></p></div>`;
    expect($$("p:nth-of-type(2)")).toEqual(["p2"]);
    expect($$("span:last-of-type")).toEqual(["s2"]);
    expect($$("#d > :first-of-type")).toEqual(["p1", "s1"]);
    expect($$("p:nth-last-of-type(1)")).toEqual(["p3"]);
    expect($$("body > :only-of-type")).toEqual(["d"]);
  });

  test("wide type-index queries preserve namespaces and recompute after moving siblings", () => {
    const root = document.createElement("section");
    const html = Array.from({ length: 70 }, () => document.createElement("a"));
    const svg = Array.from({ length: 70 }, (_, i) =>
      document.createElementNS("http://www.w3.org/2000/svg", i % 2 === 0 ? "svg:a" : "a"),
    );
    for (let i = 0; i < html.length; i++) root.append(html[i], document.createComment("gap"), svg[i]);
    const odd = ":nth-of-type(odd)";
    const lastOdd = ":nth-last-of-type(odd)";
    const interleave = (a: Element[], b: Element[]) => a.flatMap((node, i) => [node, b[i]]);
    const evenOffsets = (_: Element, i: number) => i % 2 === 0;
    const oddOffsets = (_: Element, i: number) => i % 2 !== 0;
    expect(Array.from(root.querySelectorAll(odd))).toEqual(
      interleave(html.filter(evenOffsets), svg.filter(evenOffsets)),
    );
    expect(Array.from(root.querySelectorAll(lastOdd))).toEqual(
      interleave(html.filter(oddOffsets), svg.filter(oddOffsets)),
    );

    root.append(html[0]);
    expect(Array.from(root.querySelectorAll(odd))).toEqual(
      interleave(svg.filter(evenOffsets), html.filter(oddOffsets)),
    );
    const reverse = svg.filter(oddOffsets).flatMap((node, i) => [node, html[(2 * i + 2) % html.length]]);
    expect(Array.from(root.querySelectorAll(lastOdd))).toEqual(reverse);
    expect(root.querySelector(":nth-last-of-type(1)")).toBe(svg.at(-1));
    expect(html[0].matches(":nth-last-of-type(1)")).toBe(true);
  });

  test("wide sibling queries agree with jsdom across two parents, removals and insertions", () => {
    const markup = [0, 1]
      .map(
        (group) =>
          `<section>${Array.from({ length: 155 }, (_, i) => {
            const tag = i % 3 === 0 ? "div" : "span";
            return `text<!--gap--><${tag} id="n${group}-${i}"><b></b></${tag}>`;
          }).join("")}</section>`,
      )
      .join("");
    const reference = new JSDOM(`<body>${markup}</body>`);
    try {
      const oracle = reference.window.document;
      document.body!.innerHTML = markup;
      const selectors = [
        "section > :nth-of-type(3n-2)",
        "section > :nth-last-of-type(4n+3)",
        "section > :nth-of-type(-2n+48)",
        "section > :nth-last-of-type(-3n+71)",
        "section > :nth-of-type(52)",
        "section > :nth-last-of-type(85)",
        "section > :nth-of-type(0), section > :nth-last-of-type(-n-1)",
        "section > :is(div:nth-of-type(odd), span:nth-last-of-type(even))",
      ];
      const compare = () => {
        for (const selector of selectors) {
          expect($$(selector), selector).toEqual($$(selector, oracle));
          expect(document.querySelector(selector)?.id, selector).toBe(oracle.querySelector(selector)?.id);
          for (const id of ["n0-0", "n0-39", "n0-153", "n1-1", "n1-116", "n1-154"]) {
            const actual = document.getElementById(id)!.firstElementChild!;
            const expected = oracle.getElementById(id)!.firstElementChild!;
            expect(actual.closest(selector)?.id, `${selector} at ${id}`).toBe(expected.closest(selector)?.id);
            expect(actual.parentElement!.matches(selector), `${selector} at ${id}`).toBe(
              expected.parentElement!.matches(selector),
            );
          }
        }
      };
      compare();
      for (const doc of [document, oracle]) {
        doc.getElementById("n0-24")!.remove();
        doc.getElementById("n1-1")!.insertAdjacentHTML("beforebegin", "<span id=new></span><!--gap-->");
      }
      compare();
    } finally {
      reference.window.close();
    }
  });

  test("a stylesheet with :has() recomputes a wide type-index query after a removal", () => {
    const root = document.createElement("section");
    root.id = "rows";
    root.innerHTML = "<span></span><i></i>".repeat(80);
    const style = document.createElement("style");
    style.textContent = "#rows:has(> span:nth-last-of-type(80)) { display: none; }";
    document.head!.append(style);
    document.body!.append(root);
    const view = document.defaultView!;
    expect(view.getComputedStyle(root).display).toBe("none");
    root.firstElementChild!.remove();
    expect(view.getComputedStyle(root).display).toBe("block");
  });

  test("elements without a parent match :first-child etc. (Selectors 4)", () => {
    const el = document.createElement("div");
    expect(el.matches(":first-child:last-child:only-child:nth-child(1)")).toBe(true);
  });

  test("sibling predicates skip text and comments and distinguish namespaces after edits", () => {
    const root = document.body!;
    root.innerHTML = 'text<a id="a" class="item"></a><!--end-->';
    const a = root.firstElementChild!;
    const [only] = compileSelectorList(".item:only-of-type")!.selectors;
    expect(a.matches(":only-child")).toBe(true);
    root.append(document.createElementNS("http://www.w3.org/2000/svg", "a"));
    expect(a.matches(":first-child:not(:last-child):not(:only-child)")).toBe(true);
    expect(matchesSelectorDirect(only, impl(a), "")).toBe(true);
    root.append(document.createElement("a"));
    expect(a.matches(":first-of-type:not(:last-of-type)")).toBe(true);
    expect(matchesSelectorDirect(only, impl(a), "")).toBe(false);
  });

  test(":empty ignores comments but not text (even whitespace)", () => {
    document.body!.innerHTML = `<p id=a></p><p id=b><!--c--></p><p id=c> </p><p id=d><i></i></p>`;
    expect($$("p:empty")).toEqual(["a", "b"]);
  });

  test(":root matches only the document element", () => {
    expect(document.querySelectorAll(":root")[0]).toBe(document.documentElement);
    const frag = document.createDocumentFragment();
    frag.append(document.createElement("html"));
    expect(frag.querySelector(":root")).toBeNull();
  });

  test(":scope is the context element; on a Document it is the document element (https://drafts.csswg.org/selectors-4/#the-scope-pseudo)", () => {
    document.body!.innerHTML = `<div id=a><div id=b><div id=c></div></div></div>`;
    const a = document.getElementById("a")!;
    expect($$(":scope > div", a)).toEqual(["b"]);
    expect($$(":scope div div", a)).toEqual(["c"]);
    expect(document.querySelector(":scope")).toBe(document.documentElement);
    expect(document.getElementById("c")!.closest(":scope")!.id).toBe("c");
    expect(a.matches(":scope")).toBe(true);
  });
});

describe("element-state pseudo-classes — https://html.spec.whatwg.org/#pseudo-classes", () => {
  test(":link/:any-link match a/area with href; :visited never matches", () => {
    document.body!.innerHTML = `<a id=a href=x></a><a id=b></a><map><area id=c href=y></map><link id=l href=z>`;
    expect($$(":any-link")).toEqual(["a", "c"]);
    expect($$(":link")).toEqual(["a", "c"]);
    expect($$(":visited")).toEqual([]);
  });

  test(":hover/:active follow the pointer state hooks and match ancestors", () => {
    document.body!.innerHTML = `<div id=o><button id=b></button></div>`;
    expect($$(":hover")).toEqual([]);
    setHoverTarget(impl(document.getElementById("b")));
    setActiveTarget(impl(document.getElementById("b")));
    try {
      expect($$("div:hover, button:hover")).toEqual(["o", "b"]);
      expect($$(":active", document.body)).toEqual(["o", "b"]);
    } finally {
      setHoverTarget(null);
      setActiveTarget(null);
    }
  });

  test(":focus/:focus-within follow document focus", () => {
    document.body!.innerHTML = `<div id=o><input id=i></div>`;
    (document.getElementById("i") as AnyEl).focus();
    expect($$(":focus")).toEqual(["i"]);
    expect($$("div:focus-within")).toEqual(["o"]);
  });

  test(":checked/:disabled/:enabled/:required read form state (https://html.spec.whatwg.org/#selector-checked)", () => {
    document.body!.innerHTML = `<fieldset id=f disabled><legend><input id=inlegend></legend><input id=x></fieldset><input id=c type=checkbox><input id=r required><select><option id=o selected>a</option></select>`;
    (document.getElementById("c") as AnyEl).checked = true;
    expect($$(":checked")).toEqual(["c", "o"]);
    expect($$("input:disabled")).toEqual(["x"]);
    expect($$("input:enabled")).toEqual(["inlegend", "c", "r"]);
    expect($$(":required")).toEqual(["r"]);
  });

  test(":lang() uses inherited lang/xml:lang with extended filtering (https://drafts.csswg.org/selectors-4/#the-lang-pseudo)", () => {
    document.body!.innerHTML = `<div lang=de-Latn-DE id=a><p id=b></p></div><div lang=fr id=c></div><div lang=en-US id=d></div>`;
    expect($$(":lang(de-DE)")).toEqual(["a", "b"]);
    expect($$(':lang(fr, "*-US")')).toEqual(["c", "d"]);
    expect($$("p:lang(de)")).toEqual(["b"]);
  });

  test(":dir() uses directionality: dir attribute, auto text detection, inheritance (https://html.spec.whatwg.org/#the-directionality)", () => {
    document.body!.innerHTML = `<div id=r dir=rtl><p id=rp></p></div><div id=auto dir=auto>שלום</div><div id=l><bdi id=bd>مرحبا</bdi></div>`;
    expect($$("div:dir(rtl), p:dir(rtl), bdi:dir(rtl)")).toEqual(["r", "rp", "auto", "bd"]);
    expect($$("#l:dir(ltr)")).toEqual(["l"]);
  });

  test(":target matches the element indicated by the URL fragment", () => {
    const w = createWindow({ url: "http://localhost/page#t", html: "<p id=t></p><a name=n></a>" });
    expect(Array.from(w.document.querySelectorAll(":target"), (e: AnyEl) => e.id)).toEqual(["t"]);
  });

  test(":heading / :heading(n) (https://drafts.csswg.org/selectors-5/#headings)", () => {
    document.body!.innerHTML = `<h1 id=a></h1><h3 id=b></h3><h7 id=c></h7><header id=d></header>`;
    expect($$(":heading")).toEqual(["a", "b"]);
    expect($$(":heading(3, 4)")).toEqual(["b"]);
  });

  test("cached queries keep their own arguments across later parses", () => {
    document.body!.innerHTML = '<h2 class="title" lang="fr"></h2>';
    const title = document.body!.firstElementChild!;
    expect(title.matches(".title:heading")).toBe(true);
    expect(title.matches(".title:heading(1)")).toBe(false);
    expect(title.matches(".title:heading")).toBe(true);
    expect(title.matches(".title:lang(de, fr)")).toBe(true);
    expect(title.matches(".title:lang(en)")).toBe(false);
    expect(() => title.matches(".title:lang(en, fr):not([")).toThrow();
    expect(title.matches(".title:lang(de, fr)")).toBe(true);
    expect(title.matches(".title:lang(en)")).toBe(false);
    expect(title.matches(".title:heading(1)")).toBe(false);
  });
});

describe("quirks mode — https://drafts.csswg.org/selectors-4/#case-sensitive", () => {
  test("class and id selectors match ASCII case-insensitively in quirks mode", () => {
    const w = createWindow({ html: "<p id=Foo class=Bar></p>" });
    const doc = w.document as AnyEl;
    expect(doc.compatMode).toBe("BackCompat");
    expect(doc.querySelector(".bar")?.id).toBe("Foo");
    expect(doc.querySelector("#foo")?.id).toBe("Foo");
    const std = createWindow({ html: "<!doctype html><p id=Foo class=Bar></p>" }).document as AnyEl;
    expect(std.querySelector(".bar")).toBeNull();
  });
});

describe("internal compiled-selector API (css cascade) — https://drafts.csswg.org/selectors-4/#specificity-rules", () => {
  test("compileSelectorList returns per-complex specificity, bucketing key and pseudo-element", () => {
    const list = compileSelectorList("#a .b, div.c::before, :hover, ul li")!;
    const [a, b, c, d] = list.selectors;
    expect(a.specificityTuple).toEqual([1, 1, 0]);
    expect([a.keyKind, a.key]).toEqual([KEY_CLASS, "b"]);
    expect([b.keyKind, b.key, b.pseudoElement]).toEqual([KEY_CLASS, "c", "before"]);
    expect(b.specificityTuple).toEqual([0, 1, 2]);
    expect([c.keyKind, c.volatile]).toEqual([KEY_NONE, true]);
    expect([d.keyKind, d.key, d.volatile]).toEqual([KEY_TAG, "li", false]);
    expect(compileSelectorList("#x")!.selectors[0].keyKind).toBe(KEY_ID);
    expect(list.serialized).toBe("#a .b, div.c::before, :hover, ul li");
  });

  test("invalid lists return null (the rule is dropped)", () => {
    expect(compileSelectorList("a,,b")).toBeNull();
    expect(compileSelectorList("ns|a")).toBeNull();
  });

  test("class keys also match outside the cascade, including escapes and quirks mode", () => {
    document.body!.innerHTML = '<div class="sm:Card"></div><div class="sm:card"></div>';
    const card = impl(document.body!.firstElementChild);
    const lower = impl(document.body!.lastElementChild);
    const [plain] = compileSelectorList(".sm\\:Card")!.selectors;
    const [hover] = compileSelectorList(".sm\\:Card:hover")!.selectors;
    expect(plain.specificityTuple).toEqual([0, 1, 0]);
    expect(hover.specificityTuple).toEqual([0, 2, 0]);
    expect(matchesSelectorDirect(plain, card, "")).toBe(true);
    expect(matchesSelector(plain, lower)).toBe(false);
    expect(matchesSelector(plain, card, "::before")).toBe(false);
    expect(matchesSelector(plain, card, null, { shadowHost: card })).toBe(false);
    const names: string[] = [];
    selectorAttributeNames(hover, (name) => names.push(name));
    expect(names).toEqual([]);
    expect(matchesSelector(hover, card)).toBe(false);
    setHoverTarget(card);
    try {
      expect(matchesSelectorDirect(hover, card, "")).toBe(true);
      expect(matchesSelector(hover, lower)).toBe(false);
      expect(matchesSelector(hover, card, null, { shadowHost: card })).toBe(false);
    } finally {
      setHoverTarget(null);
    }
    const quirks = createWindow({ html: '<div class="sm:card"></div>' });
    expect(matchesSelector(plain, impl(quirks.document.body!.firstElementChild))).toBe(true);
    quirks.close();
  });

  test("nested compilation during namespace resolution leaves the outer list intact", () => {
    class Namespaces extends Map<string, string> {
      override has(prefix: string) {
        expect(serializeSelector("a:is(.nested, :unknown)>b")).toBe("a:is(.nested, :unknown) > b");
        return super.has(prefix);
      }
    }
    const namespaces = new Namespaces([["s", "http://www.w3.org/2000/svg"]]);
    const list = compileSelectorList("s|circle:first-child, h2:lang(fr):not(.hidden)", { namespaces })!;
    document.body!.innerHTML = '<svg><circle></circle></svg><h2 lang="fr"></h2>';
    expect(list.selectors).toHaveLength(2);
    expect(matchesSelector(list.selectors[0], impl(document.querySelector("circle")))).toBe(true);
    expect(matchesSelector(list.selectors[1], impl(document.querySelector("h2")))).toBe(true);
  });

  test("compact class selectors use CSS escapes and the same pseudo-classes as compound selectors", () => {
    expect(compileSelectorList(".\\31 23")!.selectors[0].key).toBe("123");
    expect(compileSelectorList(".\\z")!.serialized).toBe(".z");
    expect(compileSelectorList(".-:hover")).toBeNull();
    expect(compileSelectorList(".item:constructor")).toBeNull();
    for (const pseudo of ["current", "defined", "only-child", "disabled"]) {
      const [compact] = compileSelectorList(".item:" + pseudo)!.selectors;
      const [full] = compileSelectorList("*.item:" + pseudo)!.selectors;
      expect(compact.specificity).toBe(full.specificity);
      expect(compact.volatile).toBe(full.volatile);
    }
  });

  test("a class hash collision cannot change an earlier rule or its ancestors", () => {
    // Force every lookup into the same slot, including the two classes in each rule.
    const options = { batch: { classTests: new Array(1), predicateTests: new Map() } };
    const [first] = compileSelectorList(".outer > .first:nth-child(1)", options)!.selectors;
    const [second] = compileSelectorList(".outer > .second:nth-child(2)", options)!.selectors;
    document.body!.innerHTML = '<div class="outer"><span class="first"></span><span class="second"></span></div>';
    const outer = document.body!.firstElementChild!;
    expect(matchesSelector(first, impl(outer.firstElementChild))).toBe(true);
    expect(matchesSelector(second, impl(outer.lastElementChild))).toBe(true);
    outer.className = "other";
    expect(matchesSelector(first, impl(outer.firstElementChild))).toBe(false);
  });

  test("@namespace prefixes and default namespace", () => {
    document.body!.innerHTML = `<svg><circle id=c></circle></svg><div id=d></div>`;
    const svg = compileSelectorList("s|circle", { namespaces: new Map([["s", "http://www.w3.org/2000/svg"]]) })!;
    expect(matchesSelector(svg.selectors[0], impl(document.getElementById("c")))).toBe(true);
    const html = compileSelectorList("*", { defaultNamespace: "http://www.w3.org/1999/xhtml" })!;
    expect(matchesSelector(html.selectors[0], impl(document.getElementById("c")))).toBe(false);
    expect(matchesSelector(html.selectors[0], impl(document.getElementById("d")))).toBe(true);
  });

  test("matchesSelector targets pseudo-elements only when requested", () => {
    document.body!.innerHTML = `<p id=p class=c></p>`;
    const p = impl(document.getElementById("p"));
    const [plain, before] = compileSelectorList("p, p.c::before")!.selectors;
    expect(matchesSelector(plain, p)).toBe(true);
    expect(matchesSelector(plain, p, "::before")).toBe(false);
    expect(matchesSelector(before, p)).toBe(false);
    expect(matchesSelector(before, p, "::before")).toBe(true);
    expect(matchesSelector(before, p, ":before")).toBe(true);
    expect(matchingSpecificity(compileSelectorList("p, #p, .c")!, p)).toBe(
      compileSelectorList("#p")!.selectors[0].specificity,
    );
  });

  test("serializeSelector follows CSSOM (https://drafts.csswg.org/cssom/#serialize-a-selector)", () => {
    expect(serializeSelector("div>p+a ,  *.x[ title = 'a\"b' i ]")).toBe('div > p + a, .x[title="a\\"b" i]');
    expect(serializeSelector(":NTH-CHILD( 2N + 1 of .a )")).toBe(":nth-child(2n+1 of .a)");
    expect(serializeSelector("a,")).toBeNull();
  });
});

describe("differential vs jsdom (@asamuzakjp/dom-selector) — https://drafts.csswg.org/selectors-4/", () => {
  const html = `<!doctype html><html><body>
    <main id=main class="app root">
      <header id=hdr><h1 id=t>Title</h1><nav id=nav><a id=n1 href="/a">A</a><a id=n2>B</a><a id=n3 href="#c" class="active">C</a></nav></header>
      <form id=f action="/x">
        <label id=lb for=name>Name</label><input id=name name=name type=text required>
        <input id=cb type=checkbox checked><input id=dis disabled value=v><textarea id=ta></textarea>
        <select id=sel><option id=o1 value=1>1</option><option id=o2 selected>2</option></select>
        <button id=btn type=submit>Go</button>
      </form>
      <ul id=ul>${Array.from({ length: 12 }, (_, i) => `<li id=li${i} data-i="${i}" class="${i % 2 ? "odd" : "even"}${i === 5 ? " five" : ""}">${i % 4 === 0 ? `<b id=b${i}>x</b>` : ""}</li>`).join("")}</ul>
      <div id=empty></div><p id=para lang=en-GB>text <span id=sp dir=rtl>x</span></p>
      <svg id=svg viewBox="0 0 1 1"><g id=g class=shape><rect id=rect></rect></g></svg>
    </main></body></html>`;
  const selectors = [
    "*",
    "#main",
    ".odd",
    "li",
    "[data-i]",
    "[data-i='3']",
    "[data-i^='1']",
    "[class~=five]",
    "label[for=name]",
    "a[href]",
    "main > header a",
    "header + form",
    "h1 ~ nav",
    "li:nth-child(3n)",
    "li:nth-child(odd of .even)",
    "li:nth-last-child(-n+2)",
    "li:first-child, li:last-child",
    "li:only-child",
    "ul > :nth-of-type(2)",
    "li:not(.odd)",
    "li:not(:has(b))",
    "li:has(> b)",
    ":is(header, form) :is(a, input)",
    ":where(#nav) a.active",
    "ul:has(.five)",
    "li:has(+ .five)",
    "li:has(~ #li11)",
    ":empty",
    ":root",
    "input:checked",
    "input:disabled",
    "input:enabled",
    ":required",
    ":optional",
    "option:checked",
    ":any-link",
    "svg g",
    "g.shape > rect",
    "[viewBox]",
    "*:lang(en)",
    "p :dir(rtl)",
    "body main#main.app.root",
    "li:nth-child(2n+1):not(:last-child)",
    "form :not(input, label)",
    "#ul li:nth-last-of-type(odd)",
    "a:not([href])",
    "[class|=odd]",
    "[class$=ive]",
    "[class*=hap]",
    "input[type=TEXT]",
    "input[type=text s]",
    "li[class=EVEN i]",
  ];
  const jsdom = new JSDOM(html);
  const ctrlDom = createWindow({ html });
  for (const sel of selectors) {
    test(`${sel}`, () => {
      const want = Array.from(jsdom.window.document.querySelectorAll(sel), (e: AnyEl) => e.id);
      expect(Array.from(ctrlDom.document.querySelectorAll(sel), (e: AnyEl) => e.id)).toEqual(want);
    });
  }
});

describe("attribute names and the i flag are ASCII case-insensitive only, differential vs jsdom — https://html.spec.whatwg.org/multipage/semantics-other.html#case-sensitivity-of-selectors", () => {
  // Non-ASCII letters before, after and around ASCII capitals; U+212A KELVIN SIGN must not fold to "k"
  // (https://infra.spec.whatwg.org/#ascii-case-insensitive, https://drafts.csswg.org/selectors-4/#attribute-case).
  const html = `<!doctype html><body><p id=w1 data-word="ÉX"></p><p id=w2 data-word="KEY"></p><p id=w3 data-word="xÉX"></p><p id=n1 Éx></p><p id=n2 éx></p><p id=n3 Key></p><p id=n4 key></p>`;
  const selectors = [
    '[data-word="Éx" i]',
    '[data-word="éx" i]',
    '[data-word="ÉX" i]',
    '[data-word="Key" i]',
    '[data-word="key" i]',
    '[data-word^="xÉ" i]',
    '[data-word$="éx" i]',
    '[data-word*="Éx" i]',
    '[data-word="Éx"]',
    "[ÉX]",
    "[éX]",
    "[KEY]",
    "[KEY]",
    '[ÉX="" i]',
  ];
  const jsdom = new JSDOM(html);
  const ctrlDom = createWindow({ html });
  test.each(selectors)("%s", (sel) => {
    const want = Array.from(jsdom.window.document.querySelectorAll(sel), (e: AnyEl) => e.id);
    expect(Array.from(ctrlDom.document.querySelectorAll(sel), (e: AnyEl) => e.id)).toEqual(want);
  });
});

describe("pseudo-class names are ASCII case-insensitive only, differential vs jsdom — https://drafts.csswg.org/selectors-4/#case-sensitive", () => {
  const html = `<!doctype html><body><a id=a href=x></a><input id=c type=checkbox checked>`;
  const jsdom = new JSDOM(html);
  const ctrlDom = createWindow({ html });
  /** Matched ids, or the error name when the selector is invalid. */
  const outcome = (doc: AnyEl, sel: string) => {
    try {
      return ids(doc.querySelectorAll(sel));
    } catch (e) {
      return (e as Error).name;
    }
  };
  // U+212A KELVIN SIGN lowercases to "k" in Unicode but is not an ASCII letter: no :link, :checked.
  test.each([":LINK", ":LINK", ":linK", ":ANY-LINK", "input:CHECKED", "input:CHECKED"])("%s", (sel) => {
    expect(outcome(ctrlDom.document, sel)).toEqual(outcome(jsdom.window.document, sel));
  });
});
