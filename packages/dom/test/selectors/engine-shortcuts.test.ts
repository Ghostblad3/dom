/**
 * Shortcuts the selector engine borrows from browser engines; each must give exactly the answer
 * of the plain right-to-left matcher.
 *
 * Specs:
 *   DOM §4.2.6 querySelectorAll — https://dom.spec.whatwg.org/#dom-parentnode-queryselectorall
 *   DOM §4.2.6 querySelector — https://dom.spec.whatwg.org/#dom-parentnode-queryselector
 *   DOM §4.2.6 scope-match a selectors string — https://dom.spec.whatwg.org/#scope-match-a-selectors-string
 *   DOM §4.9 Element.matches / closest — https://dom.spec.whatwg.org/#dom-element-matches,
 *     https://dom.spec.whatwg.org/#dom-element-closest
 *   Selectors 4 §6 attribute selectors — https://drafts.csswg.org/selectors-4/#attribute-selectors
 *   Selectors 4 §3.3 selector lists — https://drafts.csswg.org/selectors-4/#grouping
 *   Selectors 4 §17 matching a selector — https://drafts.csswg.org/selectors-4/#match-a-selector-against-an-element
 *   Selectors 4 §16 combinators — https://drafts.csswg.org/selectors-4/#combinators
 *   HTML §4.16.2 case-sensitivity of selectors — https://html.spec.whatwg.org/#case-sensitivity-of-selectors
 *   HTML §4.16.3 pseudo-classes — https://html.spec.whatwg.org/#pseudo-classes
 *
 * Sources of the techniques: WebKit SelectorFilter (ancestor hashes,
 * https://github.com/WebKit/WebKit/blob/main/Source/WebCore/css/SelectorFilter.h), WebKit
 * SelectorQuery (id-rooted traversal, https://github.com/WebKit/WebKit/blob/main/Source/WebCore/dom/SelectorQuery.cpp)
 * and Blink's RuleSet tag buckets (tag dispatch of selector lists). The differential section
 * compares against jsdom (@asamuzakjp/dom-selector).
 */
import { beforeEach, describe, expect, onTestFinished, test } from "vitest";
import { JSDOM } from "jsdom";
import { createWindow, type Document, type Element } from "@ctrl/dom";
import { compileSelectorList } from "../../src/selectors/internal.ts";
import { createTestWindow } from "../create-test-window.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEl = any;

let document: Document;
const ids = (list: ArrayLike<AnyEl>) => Array.from(list, (e: AnyEl) => e.id);
const $$ = (sel: string, root: AnyEl = document) => ids(root.querySelectorAll(sel));

beforeEach(() => {
  document = createWindow().document;
});

test("type-only lists follow tree order and mixed lists see attribute changes", () => {
  document.body!.innerHTML = '<section><button id="a"></button><input id="b"></section>';
  const section = document.querySelector("section")!;
  const input = document.getElementById("b")!;
  const types = "section > button, input";
  const mixed = "button, section.active > input";
  const original = section.querySelectorAll(types);
  expect(ids(original)).toEqual(["a", "b"]);
  expect($$(mixed)).toEqual(["a"]);
  section.className = "active";
  expect($$(mixed)).toEqual(["a", "b"]);
  section.prepend(input);
  expect($$(types, section)).toEqual(["b", "a"]);
  expect(section.querySelector(types)).toBe(input);
  expect(ids(original)).toEqual(["a", "b"]);
});

test("static lists survive shorter, empty and larger results and first-only queries", () => {
  const root = document.createElement("section");
  root.innerHTML = '<i id="a" class="x"></i><i id="b" class="x"></i><i id="c"></i>';
  const original = root.querySelectorAll(".x");
  root.children[0].className = "";
  const shorter = root.querySelectorAll(".x");
  expect(root.querySelector(".x")?.id).toBe("b");
  root.children[1].className = "";
  const empty = root.querySelectorAll(".x");
  expect(root.querySelector(".x")).toBeNull();
  for (const child of root.children) child.className = "x";
  expect($$(".x", root)).toEqual(["a", "b", "c"]);
  root.children[1].className = "";
  expect(root.querySelector(".x")?.id).toBe("a");
  expect($$(".x", root)).toEqual(["a", "c"]);
  expect(ids(original)).toEqual(["a", "b"]);
  expect(ids(shorter)).toEqual(["b"]);
  expect(ids(empty)).toEqual([]);
});

test("a nested query during an indexed write cannot overwrite an in-progress static list", () => {
  const root = document.createElement("section");
  root.innerHTML = '<i id="a" class="x"></i><i id="b" class="x"></i><i id="c" class="x"></i>';
  const proto = Object.getPrototypeOf(root.querySelectorAll(".x"));
  let nested: string[] | undefined;
  Object.defineProperty(proto, "0", {
    configurable: true,
    set(value: Element) {
      Object.defineProperty(this, "0", { value, configurable: true });
      Reflect.deleteProperty(proto, "0");
      root.children[1].className = "";
      nested = $$(".x", root);
    },
  });
  try {
    expect($$(".x", root)).toEqual(["a", "b", "c"]);
    expect(nested).toEqual(["a", "c"]);
    expect($$(".x", root)).toEqual(["a", "c"]);
  } finally {
    Reflect.deleteProperty(proto, "0");
  }
});

const hashes = (sel: string) => {
  const s = compileSelectorList(sel)!.selectors[0];
  return [s.h0, s.h1, s.h2, s.h3].filter((h) => h >= 0).length;
};

describe("ancestor hashes (WebKit SelectorFilter) — https://drafts.csswg.org/selectors-4/#combinators", () => {
  test("compounds joined by descendant or child combinators contribute their id, classes and type", () => {
    expect(hashes(".a span")).toBe(1);
    expect(hashes("#x > .a.b span")).toBe(3);
    expect(hashes("main .a > div .b p")).toBe(4); // capped at four, as in WebKit
  });

  test("compounds reached through a sibling combinator are siblings, not ancestors: no hashes", () => {
    expect(hashes(".a + span")).toBe(0);
    expect(hashes(".a ~ span")).toBe(0);
    // `.p > .a + span`: .p is the parent of .a, hence of span too.
    expect(hashes(".p > .a + span")).toBe(1);
  });

  test("no hashes from the subject, from :is()/:not()/:has() arguments or from attribute selectors", () => {
    expect(hashes(".a")).toBe(0);
    expect(hashes(":is(.a) span")).toBe(0);
    expect(hashes("[data-x] span")).toBe(0);
    expect(hashes("span:has(.a)")).toBe(0);
  });
});

describe("id-rooted querySelectorAll (WebKit SelectorQuery) — https://dom.spec.whatwg.org/#dom-parentnode-queryselectorall", () => {
  const markup = `<div id=a><ul id=list><li id=l1></li><li id=l2></li></ul><section id=s><li id=l3></li></section></div><li id=l4></li>`;

  test("an id absent from the document matches nothing", () => {
    document.body!.innerHTML = markup;
    expect($$("#nope li")).toEqual([]);
    expect(document.querySelector("#nope li")).toBeNull();
  });

  test("the id element inside the root: only its descendants are searched, in tree order", () => {
    document.body!.innerHTML = markup;
    expect($$("#list li")).toEqual(["l1", "l2"]);
    expect($$("#a > ul > li")).toEqual(["l1", "l2"]);
    expect($$("#a li", document.body)).toEqual(["l1", "l2", "l3"]);
  });

  test("the root inside the id element: the whole root is searched", () => {
    document.body!.innerHTML = markup;
    expect($$("#a li", document.getElementById("s"))).toEqual(["l3"]);
    expect($$("#a li", document.getElementById("a"))).toEqual(["l1", "l2", "l3"]);
  });

  test("the id element outside the root's tree path: nothing", () => {
    document.body!.innerHTML = markup + `<ul id=other><li id=l5></li></ul>`;
    const other = document.getElementById("other")!;
    expect(other.querySelector("li")?.id).toBe("l5");
    expect(other.querySelector("#a li")).toBeNull();
    expect($$("#a li", other)).toEqual([]);
  });

  test("duplicate ids fall back to the full walk", () => {
    document.body!.innerHTML = `<div id=d><i id=i1></i></div><div id=d><i id=i2></i></div>`;
    expect($$("#d i")).toEqual(["i1", "i2"]);
  });

  test("detached subtrees and shadow trees are searched without the document's id index", () => {
    const detached = document.createElement("div");
    detached.innerHTML = markup;
    expect($$("#list li", detached)).toEqual(["l1", "l2"]);
    document.body!.innerHTML = `<div id=host></div>`;
    const sr = (document.getElementById("host") as AnyEl).attachShadow({ mode: "open" });
    sr.innerHTML = markup;
    expect($$("#list li", sr)).toEqual(["l1", "l2"]);
  });

  test("quirks mode matches the id ASCII case-insensitively — https://html.spec.whatwg.org/#case-sensitivity-of-selectors", () => {
    const doc = createWindow({ html: `<div id=Box><span id=s1></span></div>` }).document as AnyEl;
    expect(doc.compatMode).toBe("BackCompat");
    expect(ids(doc.querySelectorAll("#box span"))).toEqual(["s1"]);
  });

  test("results follow the id element as the tree changes", () => {
    document.body!.innerHTML = markup;
    expect($$("#s li")).toEqual(["l3"]);
    document.getElementById("s")!.id = "t";
    expect($$("#s li")).toEqual([]);
    document.getElementById("l4")!.id = "s";
    document.getElementById("s")!.append(document.getElementById("l1")!);
    expect($$("#s li")).toEqual(["l1"]);
  });
});

describe("tag dispatch of selector lists (Blink RuleSet buckets) — https://drafts.csswg.org/selectors-4/#grouping", () => {
  test("Testing Library's role selectors: explicit role or implicit tags, in tree order", () => {
    document.body!.innerHTML = `<h1 id=a></h1><div id=b role="heading banner"></div><h3 id=c class=x></h3><p id=d></p><h7 id=e></h7>`;
    expect($$('*[role~="heading"],h1,h2,h3,h4,h5,h6')).toEqual(["a", "b", "c"]);
    expect($$("p,h3.x,h7")).toEqual(["c", "d", "e"]);
    expect($$("h3.y,h1,div[role]")).toEqual(["a", "b"]);
  });

  test("elements that are not HTML elements in an HTML document match type selectors by local name", () => {
    document.body!.innerHTML = `<svg><a id=svga></a><foreignObject id=fo></foreignObject></svg><a id=htmla></a>`;
    expect($$("a,b")).toEqual(["svga", "htmla"]);
    expect($$("foreignObject,b")).toEqual(["fo"]);
    expect($$("foreignobject,b")).toEqual([]);
    const xml = document.implementation.createDocument("http://www.w3.org/1999/xhtml", "html", null) as AnyEl;
    const div = xml.createElementNS("http://www.w3.org/1999/xhtml", "div");
    div.id = "xd";
    xml.documentElement.append(div, xml.createElementNS("http://www.w3.org/1999/xhtml", "DIV"));
    expect(ids(xml.querySelectorAll("div,span"))).toEqual(["xd"]);
  });

  test("lists inside :is() / :not() and Element.matches use the same dispatch", () => {
    document.body!.innerHTML = `<b id=b></b><i id=i></i><u id=u class=k></u>`;
    expect($$(":not(b,i,span.k)", document.body)).toEqual(["u"]);
    expect($$(":not(b,i,u.k)", document.body)).toEqual([]);
    expect($$("body :is(i,u.k)")).toEqual(["i", "u"]);
    expect(document.getElementById("u")!.matches("i,u.k,b")).toBe(true);
    expect(document.getElementById("u")!.matches("i,u.j,b")).toBe(false);
  });
});

describe("Element.matches without per-call setup — https://dom.spec.whatwg.org/#dom-element-matches", () => {
  test(":scope and :nth-* keep their per-call handling", () => {
    document.body!.innerHTML = `<ul id=u><li id=a></li><li id=b></li></ul>`;
    const b = document.getElementById("b")!;
    expect(b.matches(":scope")).toBe(true);
    expect(b.matches(":nth-child(2)")).toBe(true);
    expect(b.matches("li:nth-child(1)")).toBe(false);
    expect(b.matches("ul > li")).toBe(true);
  });
});

test("closest keeps :scope at the starting element and refreshes positional matches", () => {
  document.body!.innerHTML = "<ul><li></li><li id=b><span></span></li></ul>";
  const b = document.getElementById("b")!;
  const span = b.firstElementChild!;
  expect(span.closest("button,li")).toBe(b);
  expect(span.closest(":scope")).toBe(span);
  expect(span.closest("li:scope")).toBeNull();
  expect(span.closest("li:nth-child(2)")).toBe(b);
  b.parentElement!.prepend(b);
  expect(span.closest("li:nth-child(2)")).toBeNull();
});

// `[id="x"]` (stock Testing Library's aria-labelledby lookup) is answered from the document's id
// index like `#x`, but case-sensitively in every mode, and never for an empty value.
describe("[id=…] from the id index — https://drafts.csswg.org/selectors-4/#attribute-representation (differential: jsdom)", () => {
  const fixture =
    '<div id=root><span id=a></span><p id=dup></p><p id=dup></p><i id=""></i><svg><g id=s ID=S></g></svg></div><b id=out></b>';
  const selectors = [
    '[id="a"]',
    '[id="dup"]',
    '[id=""]',
    '[id="A"]',
    '[ID="S"]',
    '[id="s"]',
    '[id="out"]',
    '[id="none"]',
  ];
  const roots = [
    { name: "document", getRoot: (doc: AnyEl) => doc },
    { name: "#root", getRoot: (doc: AnyEl) => doc.getElementById("root") },
  ];
  describe.each([
    { mode: "standards", doctype: "<!doctype html>" },
    { mode: "quirks", doctype: "" },
  ])("$mode mode", ({ doctype }) => {
    test.each(selectors.flatMap((selector) => roots.map((root) => ({ selector, ...root }))))(
      "$selector gives the same matches as jsdom from $name",
      ({ selector, getRoot }) => {
        const html = `${doctype}<body>${fixture}</body>`;
        const jsdomWindow = new JSDOM(html).window;
        onTestFinished(() => jsdomWindow.close());
        const jsdom = jsdomWindow.document;
        const ours = createTestWindow({ html }).document;
        expect(ours.compatMode).toBe(jsdom.compatMode);
        const j = getRoot(jsdom);
        const o = getRoot(ours);
        expect(j).not.toBeNull();
        expect(o).not.toBeNull();
        expect(o.querySelectorAll(selector).length).toBe(j.querySelectorAll(selector).length);
        expect(o.querySelector(selector)?.outerHTML ?? null).toBe(j.querySelector(selector)?.outerHTML ?? null);
      },
    );
  });

  test("#id and [id=…] lookups during connection see a later sibling before its ID is indexed", () => {
    const container = document.createElement("section");
    const input = document.createElement("input");
    const target = document.createElement("span");
    target.id = "later";
    container.append(input, target);
    const connected = input._connectedSteps.bind(input);
    const lookups: (Element | null)[][] = [];
    input._connectedSteps = () => {
      connected();
      lookups.push([
        container.querySelector("#later"),
        document.querySelector("#later"),
        container.querySelector('[id="later"]'),
        document.querySelector('[id="later"]'),
      ]);
    };
    document.body!.append(container);
    expect(lookups).toHaveLength(1);
    for (const found of lookups[0]) expect(found).toBe(target);
  });

  test("a detached root and a shadow root resolve their own descendants", () => {
    const div = document.createElement("div") as AnyEl;
    div.innerHTML = "<span id=a></span>";
    expect(div.querySelector('[id="a"]')).toBe(div.firstChild);
    const host = document.body!.appendChild(document.createElement("div")) as AnyEl;
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = "<span id=a></span>";
    expect(shadow.querySelector('[id="a"]')).toBe(shadow.firstChild);
    expect(document.querySelector('[id="a"]')).toBeNull();
  });
});

describe("a document's elements by type, kept across attribute and state changes — https://dom.spec.whatwg.org/#dom-parentnode-queryselectorall", () => {
  // React's query for a controlled radio's group, on the document, at every change.
  const RADIOS = 'input[name="plan"][type="radio"]';
  const byId = (id: string): AnyEl => document.getElementById(id);

  test("a document query whose subject names a type follows attribute changes, insertions and removals", () => {
    document.body!.innerHTML =
      "<input id=a type=radio name=plan><div><input id=b type=radio name=other><input id=c type=text name=plan></div>";
    expect($$(RADIOS)).toEqual(["a"]);
    byId("b").setAttribute("name", "plan");
    byId("c").setAttribute("type", "radio");
    expect($$(RADIOS)).toEqual(["a", "b", "c"]);
    byId("a").removeAttribute("name");
    expect($$(RADIOS)).toEqual(["b", "c"]);
    const d: AnyEl = document.createElement("input");
    d.id = "d";
    d.setAttribute("type", "radio");
    d.setAttribute("name", "plan");
    document.body!.prepend(d);
    expect($$(RADIOS)).toEqual(["d", "b", "c"]);
    expect(document.querySelector(RADIOS)).toBe(d);
    byId("b").parentNode.removeChild(byId("b"));
    expect($$(RADIOS)).toEqual(["d", "c"]);
    document.body!.append(d);
    expect($$(RADIOS)).toEqual(["c", "d"]);
    document.body!.replaceChildren();
    expect($$(RADIOS)).toEqual([]);
  });

  test("combinators before the subject, an element root and a shadow tree answer as the plain walk does", () => {
    document.body!.innerHTML =
      "<form id=f><p><input id=a class=x></p><input id=b></form><input id=c class=x><div id=host></div>";
    const shadow = byId("host").attachShadow({ mode: "open" });
    shadow.innerHTML = "<input id=s class=x>";
    expect($$("form > p input.x")).toEqual(["a"]);
    expect($$("form input:not(.x)")).toEqual(["b"]);
    expect($$("input.x")).toEqual(["a", "c"]);
    expect($$("input.x", byId("f"))).toEqual(["a"]);
    expect($$("input.x", shadow)).toEqual(["s"]);
    byId("b").className = "x";
    expect($$("input.x")).toEqual(["a", "b", "c"]);
  });

  test("case-sensitivity of selectors: an HTML element matches the lowercased type, a foreign element the type as written — https://html.spec.whatwg.org/#case-sensitivity-of-selectors", () => {
    document.body!.innerHTML = "<input id=h data-k><svg><foreignObject id=fo data-k></foreignObject></svg>";
    const foreign: AnyEl = document.createElementNS("http://www.w3.org/2000/svg", "INPUT");
    foreign.id = "x";
    foreign.setAttribute("data-k", "");
    document.body!.append(foreign);
    expect($$("INPUT[data-k]")).toEqual(["h", "x"]);
    expect($$("input[data-k]")).toEqual(["h"]);
    expect($$("foreignObject[data-k]")).toEqual(["fo"]);
    expect($$("foreignobject[data-k]")).toEqual([]);
  });
});

describe("differential: the same selectors on jsdom", () => {
  const fixture = `<main id=app class="app"><header class="bar"><nav id=nav><a id=n1 href="#">x</a><a id=n2 class="cur" href="#">y</a></nav></header>
<section id=list class="panel"><ul class="items"><li id=i1 class="item"><span id=sp1 class="label">a</span></li><li id=i2 class="item odd"><span id=sp2>b</span></li></ul>
<form id=f><label id=lb for=t>T</label><input id=t type=text><input id=c type=checkbox><button id=btn>Go</button><textarea id=ta></textarea></form></section>
<aside id=side><h2 id=h2>Side</h2><div id=dv role=heading>h</div><p id=para class="label">p</p></aside></main><div id=out><span id=sp3 class="label"></span></div>`;
  const selectors = [
    "#app li",
    "#list .label",
    "#nav > a",
    "#side .label",
    "#out span",
    "#missing span",
    "#app #list li > span",
    "main .panel span",
    ".app .bar a.cur",
    "section > ul li span",
    "aside p",
    "form input",
    "#f > input + input",
    '*[role~="heading"],h1,h2,h3,h4,h5,h6',
    '*[role~="textbox"],input,textarea',
    "button,input,a.cur",
    "li.odd,span.label,p",
    ":is(h2,p).label,div",
    "ul li:not(.odd), a",
    "#app :is(span,button)",
    // Type selectors, namespaces and selector lists (Element.matches / closest cases below).
    "h1, h2, h3",
    'button, h2, [role="heading"]',
    "body > div, main > div, aside > div",
    "DIV",
    "Main span",
    "|div",
    "*|div",
    "div::before",
    "div:nth-child(2)",
    // Attribute names and values (attribute selectors cases below).
    '[ROLE~="heading"]',
    '[role~=""]',
    '[role~="heading x"]',
    '[class~="item"]',
    '[type="TEXT"]',
    '[type="text" s]',
    '[TYPE="CHECKBOX" i]',
  ];
  test.each(selectors)("%s", (sel) => {
    const jsdom = new JSDOM(`<!doctype html><body>${fixture}</body>`).window.document;
    const ours = createWindow({ html: `<!doctype html><body>${fixture}</body>` }).document as AnyEl;
    expect(ids(ours.querySelectorAll(sel))).toEqual(ids(jsdom.querySelectorAll(sel)));
    // Element roots are not compared: jsdom 30 drops matches whose id / ancestor compound lies
    // outside the root (`list.querySelectorAll("#app li")` is [] there, though matches() is true
    // for each li — https://dom.spec.whatwg.org/#scope-match-a-selectors-string matches against
    // the whole tree). The id-rooted section above pins those cases.
    for (const el of jsdom.querySelectorAll('[id]:not([id=""])')) {
      expect([el.id, ours.getElementById(el.id).matches(sel)]).toEqual([el.id, el.matches(sel)]);
    }
  });
});

describe("Element.matches() and closest() — https://dom.spec.whatwg.org/#dom-element-matches", () => {
  test("type selectors match HTML elements in any ASCII case and other elements only as written; |type needs a null namespace; pseudo-elements never match; repeated calls agree (https://dom.spec.whatwg.org/#dom-element-closest, https://html.spec.whatwg.org/#case-sensitivity-of-selectors)", () => {
    const win = createWindow({ html: "<!doctype html><body></body>" });
    const d = win.document as AnyEl;

    const div = d.createElement("div");
    const span = d.createElement("span");
    const upperHtmlDiv = d.createElementNS("http://www.w3.org/1999/xhtml", "DIV");
    const custom = d.createElement("x-widget");
    const svg = d.createElementNS("http://www.w3.org/2000/svg", "svg");
    const svgDiv = d.createElementNS("http://www.w3.org/2000/svg", "div");
    const svgUpperDiv = d.createElementNS("http://www.w3.org/2000/svg", "DIV");
    d.body.append(div, span, upperHtmlDiv, custom, svg, svgDiv, svgUpperDiv);

    // Warm the query cache and test repeated matches() calls across element kinds.
    for (let pass = 0; pass < 2; pass++) {
      expect(div.matches("div")).toBe(true);
      expect(div.matches("DIV")).toBe(true);
      expect(span.matches("div")).toBe(false);
      expect(upperHtmlDiv.matches("div")).toBe(false);
      expect(upperHtmlDiv.matches("DIV")).toBe(false);
      expect(custom.matches("div")).toBe(false);
      expect(custom.matches("x-widget")).toBe(true);
      expect(svgDiv.matches("div")).toBe(true);
      expect(svgDiv.matches("DIV")).toBe(false);
      expect(svgUpperDiv.matches("DIV")).toBe(true);
      expect(svgUpperDiv.matches("div")).toBe(false);

      // Explicit null namespace vs wildcard namespace.
      expect(div.matches("|div")).toBe(false);
      expect(div.matches("*|div")).toBe(true);

      // Pseudo-elements never match DOM queries.
      expect(div.matches("div::before")).toBe(false);
      expect(div.closest("div::before")).toBeNull();

      // Shared subject tag across selector lists.
      expect(div.matches("body > div, main > div")).toBe(true);
      expect(span.matches("body > div, main > div")).toBe(false);
      expect(svgDiv.matches("body > div, main > div")).toBe(true);
      expect(svgUpperDiv.matches("body > div, main > div")).toBe(false);

      // :scope and :nth-child bypass matchFn and remain accurate across calls.
      expect(div.matches(":scope")).toBe(true);
      expect(div.matches(":scope div")).toBe(false);
      expect(div.matches("div:nth-child(1)")).toBe(true);
      expect(span.matches("div:nth-child(1)")).toBe(false);
    }
  });
});

describe("attribute selectors — https://drafts.csswg.org/selectors-4/#attribute-selectors", () => {
  test("names are lowercased for HTML elements only, [type] values compare ASCII case-insensitively on HTML elements only, ~= matches one whitespace-separated token, and [style] sees the serialized inline style (https://html.spec.whatwg.org/#case-sensitivity-of-selectors)", () => {
    const win = createWindow({ html: "<!doctype html><body></body>" });
    const d = win.document as AnyEl;

    const btn = d.createElement("button");
    btn.setAttribute("role", "  button\tmenuitem  ");
    btn.setAttribute("aria-label", "Save");
    btn.setAttribute("data-testid", "save-btn");
    btn.setAttribute("type", "SUBMIT");
    btn.style.color = "red";

    const plain = d.createElement("div");

    const svgEl = d.createElementNS("http://www.w3.org/2000/svg", "rect");
    svgEl.setAttribute("ARIA-LABEL", "Upper");
    svgEl.setAttribute("TYPE", "SUBMIT");
    svgEl.setAttribute("role", "img presentation");

    d.body.append(btn, plain, svgEl);

    // OP_EXISTS & OP_EQUALS with prefix flags
    expect(d.querySelectorAll("[aria-label]")).toHaveLength(1);
    expect(d.querySelectorAll('[aria-label="Save"]')[0]).toBe(btn);
    expect(d.querySelectorAll('[data-testid="save-btn"]')[0]).toBe(btn);
    expect(plain.matches("[aria-label]")).toBe(false);
    expect(plain.matches('[data-testid="save-btn"]')).toBe(false);

    // Uppercase selector names: HTML lowercases, SVG stays case-sensitive.
    expect(btn.matches('[ARIA-LABEL="Save"]')).toBe(true);
    expect(plain.matches('[ARIA-LABEL="Save"]')).toBe(false);
    expect(svgEl.matches('[ARIA-LABEL="Upper"]')).toBe(true);
    expect(svgEl.matches('[aria-label="Upper"]')).toBe(false);

    // VC_HTML (type is ASCII case-insensitive in HTML, case-sensitive in SVG)
    expect(btn.matches('[type="submit"]')).toBe(true);
    expect(btn.matches('[type="SUBMIT"]')).toBe(true);
    expect(svgEl.matches('[TYPE="SUBMIT"]')).toBe(true);
    expect(svgEl.matches('[TYPE="submit"]')).toBe(false);
    expect(svgEl.matches('[TYPE="submit" i]')).toBe(true);

    // OP_INCLUDES (~=) with whitespace, single-token, empty, and whitespace-containing values
    expect(btn.matches('[role~="button"]')).toBe(true);
    expect(btn.matches('[role~="menuitem"]')).toBe(true);
    expect(btn.matches('[role~="but"]')).toBe(false);
    expect(btn.matches('[role~=""]')).toBe(false);
    expect(btn.matches('[role~="button menuitem"]')).toBe(false);
    expect(svgEl.matches('[role~="presentation"]')).toBe(true);
    expect(plain.matches('[role~="button"]')).toBe(false);

    // Lazy F_STYLE_DIRTY must sync before attribute value selectors match.
    expect(btn.matches('[style="color: red;"]')).toBe(true);
    expect(btn.matches('[style="COLOR: RED;" i]')).toBe(true);
    expect(btn.matches('[style~="red;"]')).toBe(true);
    expect(d.querySelector('[style="color: red;"]')).toBe(btn);
  });
});

describe("selector lists — https://drafts.csswg.org/selectors-4/#grouping", () => {
  test("an element matches a list when it matches any member, HTML or SVG; :focus and :disabled rules in a list apply and stop applying with the state (https://html.spec.whatwg.org/#pseudo-classes)", () => {
    const win = createWindow({
      html: `<!doctype html>
        <style>
          :disabled.target { color: rgb(255, 0, 0); }
          :focus.focusable { color: rgb(0, 128, 0); }
        </style>
        <body>
          <button id="b" class="target focusable">OK</button>
          <h1 id="h">Title</h1>
          <svg id="s"><rect id="r" role="heading"></rect></svg>
        </body>`,
    });
    const d = win.document as AnyEl;
    const b = d.getElementById("b");
    const h = d.getElementById("h");
    const r = d.getElementById("r");

    // tagDispatch variants (bare-only, bare + single rest, bucketed + single rest)
    expect(h.matches("h1, h2, h3")).toBe(true);
    expect(b.matches("h1, h2, h3")).toBe(false);
    expect(h.matches('*[role~="heading"], h1, h2')).toBe(true);
    expect(r.matches('*[role~="heading"], h1, h2')).toBe(true);
    expect(b.matches('*[role~="heading"], h1, h2')).toBe(false);
    expect(b.matches('button.target, h1, [role="heading"]')).toBe(true);
    expect(r.matches('button.target, h1, [role="heading"]')).toBe(true);

    // Volatile pseudo-class reordered after static class still invalidates computed styles.
    expect(win.getComputedStyle(b).color).not.toBe("rgb(0, 128, 0)");
    b.focus();
    expect(win.getComputedStyle(b).color).toBe("rgb(0, 128, 0)");
    b.blur();
    expect(win.getComputedStyle(b).color).not.toBe("rgb(0, 128, 0)");

    b.disabled = true;
    expect(win.getComputedStyle(b).color).toBe("rgb(255, 0, 0)");
    b.className = "";
    expect(win.getComputedStyle(b).color).not.toBe("rgb(255, 0, 0)");
  });
});

describe("querySelector — https://dom.spec.whatwg.org/#dom-parentnode-queryselector", () => {
  test("an ID compound finds elements of the root's own tree only (shadow-tree IDs from the shadow root, not the document), also after the document's IDs are replaced in bulk (https://dom.spec.whatwg.org/#scope-match-a-selectors-string)", () => {
    const win = createWindow({ html: "<!doctype html><body><div id='app'></div></body>" });
    const d = win.document as AnyEl;
    const app = d.getElementById("app");

    // Query with idRoot before and after bulk churn.
    const host = d.createElement("section");
    const sr = host.attachShadow({ mode: "open" });
    sr.innerHTML = '<div id="only-shadow"><span class="inner"></span></div>';
    app.append(host);

    expect(d.querySelector("#only-shadow .inner")).toBeNull();
    expect(sr.querySelector("#only-shadow .inner")).not.toBeNull();

    for (let i = 0; i < 60; i++) {
      const row = d.createElement("div");
      row.id = `r-${i}`;
      row.innerHTML = `<span class="v">${i}</span>`;
      app.append(row);
    }
    expect(d.querySelector("#r-42 .v").textContent).toBe("42");
    app.replaceChildren();
    expect(d.querySelector("#r-42 .v")).toBeNull();
  });
});
