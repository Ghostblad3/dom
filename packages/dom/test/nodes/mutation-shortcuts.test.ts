/**
 * The shortcuts nodes/tree.ts takes through the mutation algorithms while nothing is watching (no
 * mutation observer, live range, NodeIterator, slot or custom element): a detached fragment's
 * children are spliced in, several detached nodes are appended without an intermediate fragment,
 * and a parent's children are cleared in one pass. Each has to leave what the general path leaves,
 * including the bookkeeping that only matters later: the marks a live range relies on, the
 * document version a connected step reads caches by, the presence flags attributes set.
 *
 * This file must not attach a shadow root, define a custom element or keep an observer or range
 * alive across cases: any of them switches the shortcuts off (some for the rest of the module
 * instance, a Range from createRange() until it is garbage collected), and the cases would then
 * pass without reaching them. Cases that need custom elements are in
 * mutation-shortcuts-custom-elements.test.ts.
 *
 * Spec: DOM Standard
 *   - insert: https://dom.spec.whatwg.org/#concept-node-insert
 *   - remove (live range pre-remove steps 4-7): https://dom.spec.whatwg.org/#concept-node-remove
 *   - replace all: https://dom.spec.whatwg.org/#concept-node-replace-all
 *   - converting nodes into a node: https://dom.spec.whatwg.org/#converting-nodes-into-a-node
 *   - ParentNode: https://dom.spec.whatwg.org/#interface-parentnode
 *   - live ranges: https://dom.spec.whatwg.org/#concept-live-range
 *   - Element.className / classList: https://dom.spec.whatwg.org/#dom-element-classname
 *   - get an attribute by namespace and local name: https://dom.spec.whatwg.org/#concept-element-attributes-get-by-namespace
 *   - ensure pre-insertion validity (step 2, host-including inclusive ancestor): https://dom.spec.whatwg.org/#concept-node-ensure-pre-insertion-validity,
 *     https://dom.spec.whatwg.org/#concept-tree-host-including-inclusive-ancestor
 *   - getElementById: https://dom.spec.whatwg.org/#dom-nonelementparentnode-getelementbyid
 * HTML Standard
 *   - document base URL: https://html.spec.whatwg.org/#document-base-url
 *   - input type states and value sanitization: https://html.spec.whatwg.org/#value-sanitization-algorithm
 * Web IDL
 *   - operations (the receiver check): https://webidl.spec.whatwg.org/#es-operations
 */
import { describe, expect, test, vi } from "vitest";
import { createTestWindow } from "../create-test-window.ts";
import { describeNode, differential, differentialEach, type AnyWindow } from "../../../../tests/compat/src/harness.ts";

const tryName = (f: () => unknown) => {
  try {
    f();
    return "no error";
  } catch (e) {
    return (e as Error).name;
  }
};

type Move = (d: AnyWindow, x: AnyWindow, p: AnyWindow) => void;

/** [how `x` gets its new parent under `p`, the calls]. `x` starts as a child of another element. */
const INSERTIONS: Array<[name: string, move: Move]> = [
  ["appendChild(x)", (_d, x, p) => p.appendChild(x)],
  [
    "appendChild(fragment)",
    (d, x, p) => {
      const f = d.createDocumentFragment();
      f.appendChild(x);
      p.appendChild(f);
    },
  ],
  [
    "appendChild(fragment) to a detached element that is then inserted",
    (d, x, p) => {
      const f = d.createDocumentFragment();
      f.appendChild(x);
      const q = d.createElement("div");
      q.appendChild(f);
      p.appendChild(q);
    },
  ],
  [
    "insertBefore(fragment, null)",
    (d, x, p) => {
      const f = d.createDocumentFragment();
      f.append(x, d.createElement("b"));
      p.insertBefore(f, null);
    },
  ],
  [
    "insertBefore(fragment, child)",
    (d, x, p) => {
      const f = d.createDocumentFragment();
      f.append(x, d.createElement("b"));
      p.insertBefore(f, p.appendChild(d.createElement("i")));
    },
  ],
  ["append(x, element)", (d, x, p) => p.append(x, d.createElement("b"))],
  ["append(x, string)", (_d, x, p) => p.append(x, "text")],
  ["append(element, x) after removing x", (d, x, p) => (x.remove(), p.append(d.createElement("b"), x))],
  ["prepend(x, element)", (d, x, p) => p.prepend(x, d.createElement("b"))],
  ["replaceChildren(x, element)", (d, x, p) => p.replaceChildren(x, d.createElement("b"))],
  [
    "replaceChildren(fragment) over existing children",
    (d, x, p) => {
      p.innerHTML = "<i></i><u></u>";
      const f = d.createDocumentFragment();
      f.appendChild(x);
      p.replaceChildren(f);
    },
  ],
  [
    "after(x, element) on the last child",
    (d, x, p) => p.appendChild(d.createElement("i")).after(x, d.createElement("b")),
  ],
  ["before(x, element)", (d, x, p) => p.appendChild(d.createElement("i")).before(x, d.createElement("b"))],
  ["replaceWith(x, element)", (d, x, p) => p.appendChild(d.createElement("i")).replaceWith(x, d.createElement("b"))],
];

describe("live range marks follow a node through every insertion — https://dom.spec.whatwg.org/#concept-node-remove", () => {
  // A node that was a range's boundary keeps a sticky mark and its ancestors one each; removal
  // only looks at ranges when the removed node or its parent is marked. So a marked node has to
  // mark its new ancestors on every way in, even while no range is live: the next range on it
  // does not mark again.
  //
  // The range here is the selection's own: unlike one from createRange(), it is unregistered the
  // moment the selection drops it, so every case starts and ends with no live range (a range left
  // for the garbage collector would switch the shortcuts off for the cases after it).
  differentialEach(
    ([name, , boundary]) =>
      `${name}: a selection set in ${boundary} afterwards moves out when x's new ancestor is removed (steps 4-7)`,
    INSERTIONS.flatMap(([name, move]): Array<[string, Move, string]> => [
      [name, move, "x"],
      [name, move, "x's text"],
    ]),
    (w, [, move, boundary]) => {
      const d = w.document;
      d.body.innerHTML = "<section><span id=x>text</span></section><div id=p></div>";
      const x = d.getElementById("x");
      const p = d.getElementById("p");
      const node = boundary === "x" ? x : x.firstChild;
      const selection = d.getSelection();
      selection.collapse(node, 1);
      selection.removeAllRanges();
      move(d, x, p);
      selection.collapse(node, 1);
      p.remove();
      const moved = [describeNode(selection.anchorNode), selection.anchorOffset, selection.isCollapsed];
      selection.removeAllRanges();
      return moved;
    },
  );
});

describe("ParentNode.append with several nodes — https://dom.spec.whatwg.org/#dom-parentnode-append", () => {
  differential(
    "a node given twice is moved to its last position, as through the fragment (converting nodes into a node)",
    (w) => {
      const d = w.document;
      const p = d.createElement("div");
      const [a, b, c] = ["a", "b", "c"].map((name) => d.createElement(name));
      p.append(a, b, a, c, b);
      return p.innerHTML;
    },
  );

  differential("a long list with one node given twice keeps the order of the last occurrences", (w) => {
    const d = w.document;
    const p = d.body.appendChild(d.createElement("div"));
    const nodes = Array.from({ length: 300 }, (_, i) => Object.assign(d.createElement("i"), { id: `n${i}` }));
    p.append(...nodes, nodes[0], nodes[150]);
    return [p.childNodes.length, p.firstChild.id, p.childNodes[149].id, p.lastChild.id, p.lastChild.previousSibling.id];
  });

  test("a Proxy of a node already in the list is the same node: it is inserted once and is not its own sibling", () => {
    const d = createTestWindow().document as AnyWindow;
    const p = d.createElement("div");
    const n = d.createElement("i");
    p.append(n, new Proxy(n, {}));
    expect([p.childNodes.length, n.previousSibling, n.nextSibling, p.firstChild === n]).toEqual([1, null, null, true]);
  });
});

describe("document base URL — https://html.spec.whatwg.org/#document-base-url", () => {
  differential("links follow the first base in an adopted subtree and subsequent href changes", (w) => {
    const d = w.document;
    const link = d.body.appendChild(d.createElement("a"));
    link.href = "guide";
    const values = [link.href];
    const other = d.implementation.createHTMLDocument();
    const box = other.createElement("div");
    box.innerHTML = '<base><base href="https://example.org/two/">';
    d.body.prepend(box);
    values.push(link.href);
    box.firstChild.href = "https://example.org/one/";
    values.push(link.href);
    box.firstChild.removeAttribute("href");
    values.push(link.href);
    box.remove();
    values.push(link.href);
    return values;
  });

  test("relative links track history updates before a base is parsed and after its removal", () => {
    const w = createTestWindow({ url: "https://example.org/start/" }) as AnyWindow;
    const d = w.document;
    const link = d.createElement("a");
    link.href = "guide";
    expect(link.href).toBe("https://example.org/start/guide");
    w.history.replaceState(null, "", "/moved/");
    expect(link.href).toBe("https://example.org/moved/guide");
    d.head.innerHTML = '<base href="../assets/">';
    expect(link.href).toBe("https://example.org/assets/guide");
    d.head.replaceChildren();
    expect(link.href).toBe("https://example.org/moved/guide");
  });

  test("unrelated, same-value and detached writes reuse the cached base URL", () => {
    const doc = createTestWindow({ url: "http://localhost/" }).document;
    const other = doc.implementation.createHTMLDocument("");
    doc.head!.innerHTML = '<base href="/assets/">';
    using parse = vi.spyOn(URL, "parse");
    expect(doc.baseURI).toBe("http://localhost/assets/");
    doc.body!.setAttribute("data-state", "active");
    doc.head!.firstElementChild!.setAttribute("href", "/assets/");
    const detached = doc.createElement("base");
    detached.setAttribute("href", "/new/");
    doc.adoptNode(other.createElement("base"));
    expect(doc.baseURI).toBe("http://localhost/assets/");
    expect(parse.mock.calls.filter(([url]) => url === "/assets/")).toHaveLength(1);
    doc.head!.prepend(detached);
    expect(doc.baseURI).toBe("http://localhost/new/");
  });

  test("relative bases are recomputed when history changes the document URL", () => {
    const w = createTestWindow({ url: "https://example.org/start/" });
    const d = w.document;
    d.head!.innerHTML = '<base href="assets/">';
    expect(d.baseURI).toBe("https://example.org/start/assets/");
    w.history.replaceState(null, "", "/other/");
    expect(d.baseURI).toBe("https://example.org/other/assets/");
  });

  differential("base lookup tracks href writes and tree order even after warming the cache", (w) => {
    const d = w.document;
    d.head.innerHTML = '<base href="https://example.org/first/"><base href="https://example.org/second/">';
    const first = d.head.firstChild;
    const second = d.head.lastChild;
    const baseURIs = [d.baseURI];
    first.setAttribute("href", "https://example.org/updated/");
    baseURIs.push(d.baseURI);
    first.getAttributeNode("href").value = "https://example.org/through-attr/";
    baseURIs.push(d.baseURI);
    d.head.insertBefore(second, first);
    baseURIs.push(d.baseURI);
    second.removeAttribute("href");
    second.setAttributeNS("urn:test", "href", "https://example.org/ignored/");
    baseURIs.push(d.baseURI);
    return baseURIs;
  });

  differential("base and relative link reads stay in sync during mixed tree and attribute churn", (w) => {
    const d = w.document;
    const link = d.body.appendChild(d.createElement("a"));
    link.href = "guide";
    const bases = Array.from({ length: 8 }, () => d.createElement("base"));
    let state = 0x757553;
    const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
    const reads: string[] = [];
    for (let i = 0; i < 384; i++) {
      const base = bases[(next() >>> 16) % bases.length];
      switch ((next() >>> 16) % 8) {
        case 0:
          d.head.append(base);
          break;
        case 1:
          d.head.prepend(base);
          break;
        case 2:
          base.remove();
          break;
        case 3:
          base.setAttributeNS(null, "href", `https://example.org/ns-${i}/`);
          break;
        case 4:
          base.removeAttribute("href");
          break;
        case 5: {
          const href = d.createAttribute("href");
          href.value = `https://example.org/attr-${i}/`;
          base.setAttributeNode(href);
          break;
        }
        case 6:
          base.setAttribute("target", "_blank");
          break;
        case 7:
          link.setAttribute("data-iteration", String(i));
          break;
      }
      reads.push(d.baseURI, link.href);
    }
    return reads;
  });
});

describe("connected steps run against the document as it is — https://dom.spec.whatwg.org/#concept-node-insert", () => {
  // Step 7.7 runs each node's insertion steps with the earlier nodes already in the document, and
  // document.baseURI is cached by tree version, which need not change between connected steps.
  test.each([
    ["append(base, iframe)", (d: AnyWindow, base: AnyWindow, frame: AnyWindow) => d.body.append(base, frame)],
    [
      "appendChild(fragment of base and iframe)",
      (d: AnyWindow, base: AnyWindow, frame: AnyWindow) => {
        const f = d.createDocumentFragment();
        f.append(base, frame);
        void d.baseURI;
        d.body.appendChild(f);
      },
    ],
  ])(
    "%s: the iframe resolves its src against the <base> inserted just before it, not a base URL read earlier",
    (_name, insert) => {
      const d = createTestWindow({ url: "http://localhost/" }).document as AnyWindow;
      const base = d.createElement("base");
      base.href = "https://example.org/new/";
      const frame = d.createElement("iframe");
      frame.setAttribute("src", "child");
      expect(d.baseURI).toBe("http://localhost/");
      insert(d, base, frame);
      expect([frame.contentDocument.URL, frame.src]).toEqual([
        "https://example.org/new/child",
        "https://example.org/new/child",
      ]);
    },
  );

  test.each(["base", "subtree"])(
    "each iframe in an inserted fragment sees only the base elements linked so far (%s)",
    (shape) => {
      const d = createTestWindow({ url: "http://localhost/" }).document as AnyWindow;
      const fragment = d.createDocumentFragment();
      const first = d.createElement("iframe");
      const last = d.createElement("iframe");
      first.src = "child";
      last.src = "child";
      const base = d.createElement("base");
      base.href = "https://example.org/new/";
      const middle = shape === "base" ? base : d.createElement("section");
      if (middle !== base) middle.appendChild(base);
      fragment.append(first, middle, last);
      expect(d.baseURI).toBe("http://localhost/");
      d.body.appendChild(fragment);
      expect(first.contentDocument.URL).toBe("http://localhost/child");
      expect(last.contentDocument.URL).toBe("https://example.org/new/child");
    },
  );
});

describe("ParentNode methods called with no nodes — https://webidl.spec.whatwg.org/#es-operations", () => {
  test.each([
    ["append", "an object that is not a node", "TypeError"],
    ["prepend", "an object that is not a node", "TypeError"],
    ["replaceChildren", "an object that is not a node", "TypeError"],
    ["append", "a Text node", "HierarchyRequestError"],
    ["prepend", "a Text node", "HierarchyRequestError"],
    ["replaceChildren", "a Text node", "HierarchyRequestError"],
  ])("%s() on %s throws %s instead of returning", (method, receiver, name) => {
    const w = createTestWindow() as AnyWindow;
    const target = receiver === "a Text node" ? w.document.createTextNode("x") : {};
    expect(() => w.Element.prototype[method].call(target)).toThrow(expect.objectContaining({ name }));
  });

  differentialEach(
    (method) => `${method}() on an element, a fragment and a document returns without changing them`,
    ["append", "prepend"],
    (w, method) => {
      const d = w.document;
      const el = d.body.appendChild(d.createElement("div"));
      el.innerHTML = "<i></i>";
      const f = d.createDocumentFragment();
      f.appendChild(d.createElement("b"));
      return [el[method](), f[method](), d[method](), el.innerHTML, f.childNodes.length, d.childNodes.length];
    },
  );
});

type Classed = (d: AnyWindow, host: AnyWindow) => AnyWindow;

/** [how the element comes to have (or lose) a class attribute, returns the element]. */
const CLASS_WAYS: Array<[name: string, make: Classed]> = [
  [
    "setAttribute('class')",
    (d, host) => (host.appendChild(d.createElement("div")).setAttribute("class", "a b"), host.firstChild),
  ],
  [
    "setAttribute('CLASS') on an HTML element",
    (d, host) => (host.appendChild(d.createElement("div")).setAttribute("CLASS", "a"), host.firstChild),
  ],
  ["className =", (d, host) => Object.assign(host.appendChild(d.createElement("div")), { className: "a b" })],
  ["classList.add", (d, host) => (host.appendChild(d.createElement("div")).classList.add("a"), host.firstChild)],
  [
    "setAttributeNS(null, 'class')",
    (d, host) => (host.appendChild(d.createElement("div")).setAttributeNS(null, "class", "a"), host.firstChild),
  ],
  [
    "setAttributeNS(ns, 'p:class'): another attribute",
    (d, host) => (host.appendChild(d.createElement("div")).setAttributeNS("urn:x", "p:class", "a"), host.firstChild),
  ],
  [
    "setAttributeNS(ns, 'class'): another attribute named class",
    (d, host) => (host.appendChild(d.createElement("div")).setAttributeNS("urn:x", "class", "a"), host.firstChild),
  ],
  [
    "setAttributeNode(createAttribute('class'))",
    (d, host) => {
      const a = d.createAttribute("class");
      a.value = "a";
      host.appendChild(d.createElement("div")).setAttributeNode(a);
      return host.firstChild;
    },
  ],
  [
    "attributes.setNamedItem",
    (d, host) => {
      const a = d.createAttribute("class");
      a.value = "b a";
      host.appendChild(d.createElement("div")).attributes.setNamedItem(a);
      return host.firstChild;
    },
  ],
  [
    "toggleAttribute('class')",
    (d, host) => (host.appendChild(d.createElement("div")).toggleAttribute("class"), host.firstChild),
  ],
  ["innerHTML", (_d, host) => ((host.innerHTML = "<div class='a  b'></div>"), host.firstChild)],
  ["insertAdjacentHTML", (_d, host) => (host.insertAdjacentHTML("beforeend", "<div class=a></div>"), host.firstChild)],
  [
    "cloneNode",
    (d, host) => host.appendChild(Object.assign(d.createElement("div"), { className: "a" }).cloneNode(true)),
  ],
  [
    "importNode from another document",
    (d, host) =>
      host.appendChild(
        d.importNode(
          Object.assign(d.implementation.createHTMLDocument("").createElement("div"), { className: "a" }),
          true,
        ),
      ),
  ],
  [
    "a clone of template contents",
    (d, host) => (
      (host.innerHTML = "<template><div class=a></div></template>"),
      host.appendChild(host.firstChild.content.cloneNode(true).firstChild)
    ),
  ],
  [
    "an SVG element",
    (d, host) => (
      host.appendChild(d.createElementNS("http://www.w3.org/2000/svg", "g")).setAttribute("class", "a"),
      host.firstChild
    ),
  ],
  [
    "an element in no namespace with CLASS",
    (d, host) => (host.appendChild(d.createElementNS(null, "x")).setAttribute("CLASS", "a"), host.firstChild),
  ],
  [
    "an Attr node's value changed",
    (d, host) => (
      (host.innerHTML = "<div class=z></div>"),
      (host.firstChild.getAttributeNode("class").value = "a"),
      host.firstChild
    ),
  ],
  [
    "set again after removeAttribute",
    (d, host) => (
      (host.innerHTML = "<div class=a></div>"),
      host.firstChild.removeAttribute("class"),
      host.firstChild.setAttribute("class", "b a"),
      host.firstChild
    ),
  ],
  [
    "removeAttribute",
    (d, host) => ((host.innerHTML = "<div class=a></div>"), host.firstChild.removeAttribute("class"), host.firstChild),
  ],
  [
    "attributes.removeNamedItem",
    (d, host) => (
      (host.innerHTML = "<div class=a></div>"),
      host.firstChild.attributes.removeNamedItem("class"),
      host.firstChild
    ),
  ],
  [
    "removeAttributeNode",
    (d, host) => (
      (host.innerHTML = "<div class=a></div>"),
      host.firstChild.removeAttributeNode(host.firstChild.getAttributeNode("class")),
      host.firstChild
    ),
  ],
  [
    "classList.remove of the only class",
    (d, host) => ((host.innerHTML = "<div class=a></div>"), host.firstChild.classList.remove("a"), host.firstChild),
  ],
  [
    "a namespaced class removed, the plain one kept",
    (d, host) => (
      (host.innerHTML = "<div class=a></div>"),
      host.firstChild.setAttributeNS("urn:x", "p:class", "q"),
      host.firstChild.removeAttributeNS("urn:x", "class"),
      host.firstChild
    ),
  ],
  [
    "the plain class removed, a namespaced one kept",
    (d, host) => (
      (host.innerHTML = "<div class=a></div>"),
      host.firstChild.setAttributeNS("urn:x", "p:class", "a"),
      host.firstChild.removeAttribute("class"),
      host.firstChild
    ),
  ],
];

describe("every way an element gets or loses a class attribute — https://dom.spec.whatwg.org/#dom-element-classname", () => {
  // The element flag for "has a class attribute" lets className, classList and class selectors skip
  // elements without one, so it has to be set and cleared on every path attributes take.
  differentialEach(
    ([name]) => `${name}: className, classList and class selectors read the class attribute in no namespace`,
    CLASS_WAYS,
    (w, [, make]) => {
      const d = w.document;
      const host = d.body.appendChild(d.createElement("section"));
      const el = make(d, host);
      const className = typeof el.className === "string" ? el.className : el.className.baseVal;
      return [
        className,
        Array.from(el.classList),
        el.matches(".a"),
        host.querySelectorAll(".a").length,
        host.getElementsByClassName("a").length,
        d.querySelector("section .a") === el,
        el.getAttribute("class"),
      ];
    },
  );
});

type Typed = (d: AnyWindow, input: AnyWindow) => AnyWindow;

/** [how the input's type attribute changes after its type was first read as text, returns the input to ask]. */
const TYPE_WAYS: Array<[name: string, change: Typed]> = [
  ["setAttribute('type', 'number')", (_d, input) => (input.setAttribute("type", "number"), input)],
  ["setAttribute('TYPE', 'NUMBER')", (_d, input) => (input.setAttribute("TYPE", "NUMBER"), input)],
  ["type = 'number'", (_d, input) => ((input.type = "number"), input)],
  [
    "setAttribute then removeAttribute",
    (_d, input) => (input.setAttribute("type", "number"), input.removeAttribute("type"), input),
  ],
  ["an invalid type", (_d, input) => (input.setAttribute("type", "bogus"), input)],
  ["setAttributeNS(null, 'type')", (_d, input) => (input.setAttributeNS(null, "type", "number"), input)],
  [
    "setAttributeNS(ns, 'p:type'): another attribute",
    (_d, input) => (input.setAttributeNS("urn:x", "p:type", "number"), input),
  ],
  ["toggleAttribute('type')", (_d, input) => (input.toggleAttribute("type"), input)],
  [
    "setAttributeNode",
    (d, input) => {
      const a = d.createAttribute("type");
      a.value = "number";
      input.setAttributeNode(a);
      return input;
    },
  ],
  [
    "an Attr node's value changed",
    (_d, input) => (input.setAttribute("type", "text"), (input.getAttributeNode("type").value = "number"), input),
  ],
  [
    "attributes.removeNamedItem",
    (_d, input) => (
      input.setAttribute("type", "number"),
      void input.value,
      input.attributes.removeNamedItem("type"),
      input
    ),
  ],
  ["cloneNode of a number input", (_d, input) => (input.setAttribute("type", "number"), input.cloneNode(true))],
  [
    "cloneNode, then the clone's type removed",
    (_d, input) => (
      input.setAttribute("type", "number"),
      Object.assign(input.cloneNode(true), {}).attributes.removeNamedItem("type").ownerElement ?? input.cloneNode(false)
    ),
  ],
  [
    "importNode of a number input",
    (d, input) => (
      input.setAttribute("type", "number"),
      d.implementation.createHTMLDocument("").importNode(input, true)
    ),
  ],
  ["innerHTML", (d) => ((d.body.innerHTML = "<input type=number>"), d.body.firstChild)],
  ["range", (_d, input) => (input.setAttribute("type", "range"), input)],
  ["color", (_d, input) => (input.setAttribute("type", "color"), input)],
  ["checkbox", (_d, input) => (input.setAttribute("type", "checkbox"), input)],
];

describe("every way an input's type changes — https://html.spec.whatwg.org/#value-sanitization-algorithm", () => {
  // The type state is remembered on the control once read, so each case reads it as text first,
  // changes the attribute, and asks for something only the new type's state gives.
  differentialEach(
    ([name]) => `${name}: the value is sanitized for the type the attribute now gives`,
    TYPE_WAYS,
    (w, [, change]) => {
      const d = w.document;
      const input = d.body.appendChild(d.createElement("input"));
      input.value = "abc";
      const before = [input.type, input.value];
      const asked = change(d, input);
      asked.value = "abc";
      return [before, asked.type, asked.value, asked.getAttribute("type")];
    },
  );
});

describe("append, replace all and fragment insertion with nothing watching — https://dom.spec.whatwg.org/#mutation-algorithms", () => {
  differential("ParentNode.append rejects Attr and ancestors and handles duplicate arguments per spec", (w) => {
    const d = w.document;
    const p = d.createElement("div");
    const a = d.createElement("a");
    const b = d.createElement("b");
    const attrNode = d.createAttribute("x");
    const attrErr = tryName(() => p.append(a, attrNode));
    const afterAttrErr = p.childNodes.length;
    p.append(a, b);
    const selfErr = tryName(() => a.append(b, p));
    const p2 = d.createElement("div");
    const c = d.createElement("i");
    p2.append(c, c);
    return {
      attrErr,
      afterAttrErr,
      selfErr,
      dupCount: p2.childNodes.length,
      dupTag: p2.firstChild?.localName,
    };
  });

  differential(
    "replaceAll and spliced fragment insert preserve child reuse, live collections, and radio groups",
    (w) => {
      const d = w.document;
      const host = d.createElement("div");
      d.body.append(host);
      const [a, b, c] = ["a", "b", "c"].map((t) => d.createElement(t));
      host.append(a, b, c);
      host.replaceChildren(b);
      const afterReuse = [...host.children].map((n: AnyWindow) => n.localName);

      const frag = d.createDocumentFragment();
      const r1 = d.createElement("input");
      r1.type = "radio";
      r1.name = "g";
      r1.setAttribute("checked", "");
      const r2 = d.createElement("input");
      r2.type = "radio";
      r2.name = "g";
      r2.setAttribute("checked", "");
      frag.append(r1, r2);
      const fragKids = frag.children;
      const beforeFragLen = fragKids.length;
      host.appendChild(frag);
      return {
        afterReuse,
        beforeFragLen,
        afterFragLen: fragKids.length,
        radios: [r1.checked, r2.checked],
        connected: [r1.isConnected, r2.isConnected],
      };
    },
  );

  differential("lazy label[for] index stays accurate across dynamic mutations and non-HTML labels", (w) => {
    const d = w.document;
    const wrap = d.createElement("div");
    wrap.innerHTML = '<label for="t1">L1</label><input id="t1"><label for="t2">L2</label>';
    d.body.append(wrap);
    const svgLabel = d.createElementNS("http://www.w3.org/2000/svg", "label");
    svgLabel.setAttribute("for", "t1");
    wrap.append(svgLabel);
    const input = d.getElementById("t1");
    const first = [...input.labels].map((l: AnyWindow) => l.textContent);
    const l2 = wrap.querySelector('label[for="t2"]');
    l2.htmlFor = "t1";
    const second = [...input.labels].map((l: AnyWindow) => l.textContent);
    l2.remove();
    const third = [...input.labels].map((l: AnyWindow) => l.textContent);
    return { first, second, third };
  });

  differential(
    "getElementById returns the first element in tree order with the ID after bulk appends, replaceChildren, duplicate IDs moved or renamed, a namespaced id attribute, and adoption into another document (https://dom.spec.whatwg.org/#dom-nonelementparentnode-getelementbyid)",
    (w) => {
      const d = w.document;
      const box = d.createElement("div");
      d.body.append(box);

      // Build 80 elements with ids before any lookup (index stays unbuilt).
      for (let i = 0; i < 80; i++) {
        const el = d.createElement("div");
        el.id = `item-${i}`;
        el.textContent = String(i);
        box.append(el);
      }
      const initial = [d.getElementById("item-0")?.textContent, d.getElementById("item-79")?.textContent];

      // Bulk clear and rebuild exceeds the churn threshold so the index drops and rebuilds lazily.
      box.replaceChildren();
      const afterClear = [d.getElementById("item-0"), d.getElementById("item-79")];
      for (let i = 0; i < 60; i++) {
        const el = d.createElement("span");
        el.id = `row-${i}`;
        el.textContent = `r${i}`;
        box.append(el);
      }
      const afterRebuild = [
        d.getElementById("row-0")?.textContent,
        d.getElementById("row-59")?.textContent,
        d.getElementById("item-0"),
      ];

      // Duplicate ids resolve in tree order across prepend / remove / attribute updates.
      const d1 = d.createElement("p");
      d1.id = "dup";
      d1.textContent = "first";
      const d2 = d.createElement("p");
      d2.id = "dup";
      d2.textContent = "second";
      box.append(d1, d2);
      const dupInitial = d.getElementById("dup")?.textContent;
      box.prepend(d2);
      const dupReordered = d.getElementById("dup")?.textContent;
      d2.setAttribute("id", "dup-renamed");
      const dupAfterRename = [d.getElementById("dup")?.textContent, d.getElementById("dup-renamed")?.textContent];
      // Namespaced id attributes are not document IDs.
      const nsEl = d.createElement("div");
      nsEl.setAttributeNS("http://example.com", "id", "ns-only");
      box.append(nsEl);
      const nsLookup = d.getElementById("ns-only");

      // Document adoption removes from the old document's id index and registers in the new one.
      const d2Doc = d.implementation.createHTMLDocument("other");
      d2Doc.body.append(d1);
      const afterAdopt = [d.getElementById("dup"), d2Doc.getElementById("dup")?.textContent];

      return {
        initial,
        afterClear,
        afterRebuild,
        dupInitial,
        dupReordered,
        dupAfterRename,
        nsLookup,
        afterAdopt,
      };
    },
  );

  differential(
    "ensure pre-insertion validity step 2: a template cannot be appended to its own content, a detached root it is a host-including inclusive ancestor of (https://dom.spec.whatwg.org/#concept-node-ensure-pre-insertion-validity)",
    (w) => {
      const d = w.document;
      const tpl = d.createElement("template");
      return tryName(() => tpl.content.append(tpl));
    },
  );
});
