/**
 * DOM collections: NodeList, HTMLCollection, DOMTokenList, DOMStringMap, NamedNodeMap.
 *
 * Spec:
 *   - NodeList — https://dom.spec.whatwg.org/#interface-nodelist
 *   - HTMLCollection — https://dom.spec.whatwg.org/#interface-htmlcollection
 *   - getElementsByTagName / ClassName — https://dom.spec.whatwg.org/#concept-getelementsbytagname
 *   - DOMTokenList — https://dom.spec.whatwg.org/#interface-domtokenlist
 *   - DOMStringMap (dataset) — https://html.spec.whatwg.org/#domstringmap
 *   - NamedNodeMap / Attr — https://dom.spec.whatwg.org/#interface-namednodemap
 *   - indexed iterable interfaces — https://webidl.spec.whatwg.org/#es-iterable
 */
import { beforeEach, describe, expect, test, vi } from "vitest";
import { NodeList, HTMLCollection, type Document, type HTMLFormElement, type HTMLInputElement } from "@ctrl/dom";
import { createTestWindow } from "../create-test-window.ts";
import { $mode } from "../../src/keys.ts";

let document: Document;

beforeEach(() => {
  document = createTestWindow().document;
});

describe("NodeList — https://dom.spec.whatwg.org/#interface-nodelist", () => {
  test("childNodes is live, and indices are own data properties kept in sync by the mutation algorithms", () => {
    const div = document.createElement("div");
    const list = div.childNodes;
    expect(list).toBe(div.childNodes);
    const a = div.appendChild(document.createElement("a"));
    const b = div.appendChild(document.createTextNode("b"));
    expect(list.length).toBe(2);
    expect([list[0], list[1], list[2]]).toEqual([a, b, undefined]);
    expect(Object.keys(list)).toEqual(["0", "1"]);
    div.insertBefore(document.createComment("c"), a);
    expect(list[0].nodeType).toBe(8);
    expect(list[1]).toBe(a);
    a.remove();
    expect(Object.keys(list)).toEqual(["0", "1"]);
    div.textContent = "";
    expect(list.length).toBe(0);
    expect(list[0]).toBeUndefined();
  });

  test("a held childNodes list keeps its own indices across moves and edits before a fixed last child", () => {
    const root = document.createElement("div");
    const a = document.createTextNode("a");
    const b = document.createElement("b");
    const c = document.createComment("c");
    const end = document.createElement("footer");
    root.append(a, b, end);
    const list = root.childNodes;
    root.insertBefore(c, end);
    expect([...list]).toEqual([a, b, c, end]);
    root.moveBefore(b, end);
    expect([...list]).toEqual([a, c, b, end]);
    root.removeChild(b);
    expect(list.item(2)).toBe(end);
    expect(Object.keys(list)).toEqual(["0", "1", "2"]);
    root.moveBefore(end, a);
    expect([...list]).toEqual([end, a, c]);
  });

  test("iteration: keys/entries are Array.prototype's (WebIDL indexed iterable), forEach, values and @@iterator our fast versions, and it sees live changes", () => {
    const div = document.createElement("div");
    div.append("a", "b");
    // Intentional difference (docs/deviations.md): values/@@iterator are not %Array.prototype.values%.
    expect(NodeList.prototype[Symbol.iterator]).toBe(NodeList.prototype.values);
    expect(NodeList.prototype.values).not.toBe(Array.prototype.values);
    expect(NodeList.prototype.values.name).toBe("values");
    // Intentional difference (docs/deviations.md): forEach is not %Array.prototype.forEach% either.
    expect(NodeList.prototype.forEach).not.toBe(Array.prototype.forEach);
    expect(NodeList.prototype.forEach.name).toBe("forEach");
    expect(NodeList.prototype.keys).toBe(Array.prototype.keys);
    expect(NodeList.prototype.entries).toBe(Array.prototype.entries);
    expect(Array.from(div.childNodes).length).toBe(2);
    expect([...div.childNodes.keys()]).toEqual([0, 1]);
    const nodes = div.childNodes[Symbol.iterator]();
    const first = nodes.next().value!.textContent;
    div.append("c");
    expect([first, ...Array.from(nodes, (n) => n.textContent)]).toEqual(["a", "b", "c"]);
    expect(Object.prototype.toString.call(div.childNodes)).toBe("[object NodeList]");
  });

  test("forEach follows Array.prototype.forEach: length read once, `k in O` per step, callback(value, k, list) with thisArg (https://tc39.es/ecma262/#sec-array.prototype.foreach)", () => {
    const div = document.createElement("div");
    div.append("a", "b");
    const thisArg = {};
    const calls: unknown[][] = [];
    div.childNodes.forEach(function (this: unknown, n, k, list) {
      calls.push([n.textContent, k, list === div.childNodes, this === thisArg]);
      if (k === 0) div.append("c");
    }, thisArg);
    expect(calls).toEqual([
      ["a", 0, true, true],
      ["b", 1, true, true],
    ]);
    // On any array-like, like the builtin; errors are V8's own.
    const seen: unknown[] = [];
    NodeList.prototype.forEach.call({ length: 3, 0: "x", 2: "z" }, (v: unknown) => seen.push(v));
    expect(seen).toEqual(["x", "z"]);
    expect(() => NodeList.prototype.forEach.call(null, () => {})).toThrow(
      "Array.prototype.forEach called on null or undefined",
    );
    expect(document.body!.classList.forEach).toBe(NodeList.prototype.forEach);
  });

  test.each([
    ["undefined", undefined],
    ["an object", {}],
    ["a string", "f"],
  ])("forEach throws V8's callback error for %s", (_name, callback) => {
    const nativeForEach = vi.fn(() => Array.prototype.forEach.call([], callback as never));
    expect(nativeForEach).toThrow(TypeError);
    const div = document.createElement("div");
    div.append("a", "b", "c");
    expect(() => div.childNodes.forEach(callback as never)).toThrow(nativeForEach.mock.results[0]!.value.message);
  });

  test("values() follows %ArrayIteratorPrototype%.next: index and length read each step, done stays done (https://tc39.es/ecma262/#sec-%arrayiteratorprototype%.next)", () => {
    const div = document.createElement("div");
    div.append("a");
    const it = div.childNodes.values();
    expect(Object.prototype.toString.call(it)).toBe("[object Array Iterator]");
    expect(it.next()).toEqual({ value: div.firstChild, done: false });
    expect(it.next()).toEqual({ value: undefined, done: true });
    div.append("b"); // exhausted iterators stay exhausted, as Array iterators do
    expect(it.next()).toEqual({ value: undefined, done: true });
    // Removal during iteration: the next index is read against the current list.
    div.append("c");
    const nodes = div.childNodes.values();
    const first = nodes.next().value!.textContent;
    div.removeChild(div.firstChild!);
    expect([first, ...Array.from(nodes, (n) => n.textContent)]).toEqual(["a", "c"]);
  });

  test("values() works on static lists, through iterator helpers, and on any array-like like Array.prototype.values", () => {
    document.body!.innerHTML = "<p>1</p><p>2</p><p>3</p>";
    const list = document.querySelectorAll("p");
    expect(Array.from(list).map((p) => p.textContent)).toEqual(["1", "2", "3"]);
    expect([...list].length).toBe(3);
    expect(
      list
        .values()
        .map((p) => p.textContent)
        .toArray(),
    ).toEqual(["1", "2", "3"]);
    expect([...NodeList.prototype.values.call({ length: 2, 0: "x", 1: "y" } as never)]).toEqual(["x", "y"]);
    expect(() => NodeList.prototype.values.call(null as never)).toThrow(TypeError);
  });

  test("computed NodeLists share growing index getters without leaking members between lists", () => {
    const body = document.body!;
    body.innerHTML = '<input id="field">' + '<label for="field"></label><input name="field">'.repeat(80);
    const fields = document.getElementsByName("field");
    const labels = (body.firstChild as HTMLInputElement).labels!;
    expect(fields.length).toBe(80);
    expect(labels.length).toBe(80);
    expect(fields[79]).toBe(body.lastChild);
    expect(labels[79]).toBe(fields[79].previousSibling);
    body.removeChild(labels[0]);
    expect(labels[79]).toBeUndefined();
    expect(fields[79]).toBe(body.lastChild);
    expect(body.childNodes[1]).toBe(fields[0]);
  });

  test("static and live NodeLists preserve tree order across the presizing boundary", () => {
    const root = document.createElement("div");
    const live = root.childNodes;
    for (const count of [1024, 1025, 3]) {
      root.innerHTML = "<i></i>".repeat(count);
      const matches = root.querySelectorAll("i");
      expect(live.length).toBe(count);
      expect(matches.length).toBe(count);
      expect(live[count]).toBeUndefined();
      expect(live[0]).toBe(root.firstChild);
      expect(matches[count - 1]).toBe(root.lastChild);
      expect(Array.from(matches).every((node, i) => node === live[i])).toBe(true);
    }
  });

  test("querySelectorAll returns a static NodeList", () => {
    document.body!.innerHTML = "<p></p><p></p>";
    const list = document.querySelectorAll("p");
    document.body!.append(document.createElement("p"));
    expect(list.length).toBe(2);
    expect(list.item(5)).toBeNull();
  });
});

describe("HTMLCollection — https://dom.spec.whatwg.org/#interface-htmlcollection", () => {
  test("children stays live across mixed nodes, a moving iterator and middle edits", () => {
    const root = document.createElement("div");
    const children = root.children;
    expect(children.length).toBe(0);
    const a = document.createElement("a");
    const b = document.createElement("b");
    const c = document.createElement("i");
    root.append("start", a, document.createComment("gap"), b, "end");
    const it = children[Symbol.iterator]();
    expect(it.next().value).toBe(a);
    a.remove();
    root.appendChild(c);
    expect(it.next().value).toBe(c);
    expect(root.childElementCount).toBe(2);
    root.insertBefore(a, c);
    expect([...children]).toEqual([b, a, c]);
    // Web IDL converts the index before the lookup, and conversion can edit the list.
    const index = {
      valueOf() {
        a.remove();
        return 1;
      },
    };
    expect(children.item(index as unknown as number)).toBe(c);
    c.remove();
    expect(children[0]).toBe(b);
    expect(children[1]).toBeUndefined();
    expect(root.childElementCount).toBe(1);
  });

  test("both children collections follow a fragment splice and bulk replacement", () => {
    const root = document.createElement("div");
    const fragment = document.createDocumentFragment();
    const source = fragment.children;
    const destination = root.children;
    const first = document.createElement("i");
    const last = document.createElement("b");
    fragment.append(first, "text", last);
    expect(source.length).toBe(2);
    expect(destination.length).toBe(0);
    root.appendChild(fragment);
    expect(source.length).toBe(0);
    expect([...destination]).toEqual([first, last]);
    fragment.append(first);
    expect(source[0]).toBe(first);
    expect(destination[0]).toBe(last);
    root.insertBefore(fragment, last);
    expect(source[0]).toBeUndefined();
    expect([...destination]).toEqual([first, last]);
    root.replaceChildren("text");
    expect(destination.length).toBe(0);
    root.innerHTML = "<span></span> <p></p>";
    expect([...destination].map((el) => el.localName)).toEqual(["span", "p"]);
  });

  test("children indices and counts stay live while draining a large mixed list", () => {
    const root = document.createElement("div");
    root.innerHTML = "<i></i> ".repeat(300);
    const children = root.children;
    const original = [...children];
    const iterator = children[Symbol.iterator]();
    expect(iterator.next().value).toBe(original[0]);
    for (let i = 0; i < 180; i++) {
      expect(children[0]).toBe(original[i]);
      children[0].remove();
    }
    original[299].remove();
    const end = document.createElement("b");
    end.id = "end";
    root.append(end);
    expect(root.childElementCount).toBe(120);
    expect(children.length).toBe(120);
    expect(children.item(119)).toBe(end);
    expect(children[120]).toBeUndefined();
    expect(iterator.next().value).toBe(original[181]);
    expect(children.namedItem("end")).toBe(end);
    expect([...children]).toEqual([...original.slice(180, 299), end]);
    expect(root.textContent).toBe(" ".repeat(300));
  });

  test("children / getElementsByTagName are live and support item(), namedItem(), indices and iteration", () => {
    document.body!.innerHTML = '<div id="a"></div><span name="n"></span>';
    const children = document.body!.children;
    const spans = document.getElementsByTagName("span");
    expect(children).toBeInstanceOf(HTMLCollection);
    expect(children.length).toBe(2);
    expect(children[1]).toBe(spans[0]);
    expect(children.namedItem("a")).toBe(children[0]);
    expect(children.namedItem("n")).toBe(spans[0]);
    document.body!.append(document.createElement("span"));
    expect(spans.length).toBe(2);
    expect([...spans].length).toBe(2);
    expect(Object.keys(children)).toEqual([]);
  });

  test("@@iterator sees elements appended after iteration starts (https://webidl.spec.whatwg.org/#es-iterable)", () => {
    document.body!.innerHTML = "<i>1</i><i>2</i>";
    const items = document.getElementsByTagName("i");
    expect(HTMLCollection.prototype[Symbol.iterator]).not.toBe(Array.prototype.values); // docs/deviations.md
    const iter = items[Symbol.iterator]();
    expect(iter.next().value?.textContent).toBe("1");
    document.body!.append(Object.assign(document.createElement("i"), { textContent: "3" }));
    expect(Array.from(iter, (el) => el.textContent)).toEqual(["2", "3"]);
  });

  test("@@iterator reads the next index after an earlier element is removed", () => {
    document.body!.innerHTML = "<i>1</i><i>2</i><i>3</i>";
    const items = document.getElementsByTagName("i");
    const iter = items[Symbol.iterator]();
    expect(iter.next().value?.textContent).toBe("1");
    items[0].remove();
    expect(Array.from(iter, (el) => el.textContent)).toEqual(["3"]);
  });

  test("getElementsBy* return the same collection object for the same root and argument", () => {
    expect(document.getElementsByTagName("p")).toBe(document.getElementsByTagName("p"));
    expect(document.getElementsByClassName("a b")).toBe(document.getElementsByClassName("a b"));
    expect(document.body!.getElementsByTagNameNS("*", "p")).toBe(document.body!.getElementsByTagNameNS("*", "p"));
  });

  test("getElementsByClassName matches all tokens, and ASCII case-insensitively in quirks mode", () => {
    document.body!.innerHTML = '<p class="a b"></p><p class="a"></p><p class="A B"></p>';
    expect(document.getElementsByClassName(" b  a ").length).toBe(1);
    expect(document.getElementsByClassName("").length).toBe(0);
    (document as unknown as { [$mode]: string })[$mode] = "quirks";
    expect(document.getElementsByClassName("a b").length).toBe(2);
  });

  test("indices beyond the initial prototype getters still work", () => {
    const div = document.createElement("div");
    for (let i = 0; i < 600; i++) div.append(document.createElement("i"));
    expect(div.children.length).toBe(600);
    expect(div.children[599]).toBe(div.lastElementChild);
  });

  // Direct children have a parent-local array. Descendant collections use either the tree
  // or full document version. Each must still see every change that can alter its members.
  test("tree-only collections follow tree changes; attribute- and state-dependent ones also attribute and state changes", () => {
    document.body!.innerHTML =
      '<div id="box"><p class="x"></p><a href="#">l</a><a>no</a></div>' +
      '<select id="s" multiple><option>a</option><optgroup><option>b</option></optgroup></select>' +
      '<form id="f"><input name="u"></form><input id="outside">';
    const box = document.getElementById("box")!;
    const select = document.getElementById("s")!;
    const { options, selectedOptions: selected } = select as unknown as {
      options: HTMLCollection;
      selectedOptions: HTMLCollection;
    };
    const children = box.children;
    const ps = document.getElementsByTagName("p");
    const xs = document.getElementsByClassName("x");
    const links = document.links;
    const elements = (document.getElementById("f") as unknown as { elements: HTMLCollection }).elements;
    const lengths = () => [children, ps, xs, links, options, selected, elements].map((c) => c.length);
    expect(lengths()).toEqual([3, 1, 1, 1, 2, 0, 1]);
    // Attribute and state changes: tree-only collections keep their members.
    box.firstElementChild!.className = "y";
    box.lastElementChild!.setAttribute("href", "#2");
    (options[1] as unknown as { selected: boolean }).selected = true;
    document.getElementById("outside")!.setAttribute("form", "f");
    expect(lengths()).toEqual([3, 1, 0, 2, 2, 1, 2]);
    // Tree changes.
    box.append(document.createElement("p"));
    select.querySelector("optgroup")!.append(document.createElement("option"));
    box.firstElementChild!.remove();
    expect([children.length, ps.length, options.length]).toEqual([3, 1, 3]);
    expect(children[2]!.localName).toBe("p");
  });

  test("document.forms supports named access (https://html.spec.whatwg.org/#dom-document-forms)", () => {
    document.body!.innerHTML = '<form name="login"></form><form id="other"></form>';
    const forms = document.forms as HTMLCollection & Record<string, unknown>;
    expect(forms.length).toBe(2);
    expect(forms.login).toBe(forms[0]);
    expect(forms.other).toBe(forms[1]);
  });

  // The prototype getters are shared across all collections in this worker.
  function firstUncoveredIndex(): number {
    let i = 256;
    while (Object.hasOwn(HTMLCollection.prototype, i)) i++;
    return i;
  }

  test("plain collections inherit directly from HTMLCollection.prototype and Object.prototype", () => {
    const items = document.getElementsByTagName("i");
    expect(Object.getPrototypeOf(items)).toBe(HTMLCollection.prototype);
    expect(Object.getPrototypeOf(HTMLCollection.prototype)).toBe(Object.prototype);
  });

  test("moving the same descendants repeatedly does not grow the getter table", () => {
    const root = document.createElement("div");
    root.innerHTML = "<section><i></i></section><section><i></i></section>";
    const items = root.getElementsByTagName("i");
    const count = firstUncoveredIndex();
    for (let i = 0; i < count; i++) root.append(root.firstChild!);
    expect(firstUncoveredIndex()).toBe(count);
    expect(items[0]).toBe(root.firstChild!.firstChild);
  });

  test("form.elements handles new indices for controls outside the form before length is read", () => {
    document.body!.innerHTML = '<form id="login"></form>';
    const controls = (document.forms[0] as HTMLFormElement).elements;
    const index = firstUncoveredIndex();
    const fields = document.body!.appendChild(document.createElement("section"));
    fields.innerHTML = '<input form="login">'.repeat(index + 1);
    expect(controls[index]).toBe(fields.lastElementChild);
    expect(controls[index + 1]).toBeUndefined();
  });

  test("a descendant index can be the first read after adoption and nested fragment insertion", () => {
    const root = document.createElement("div");
    const items = root.getElementsByTagName("i");
    const other = document.implementation.createHTMLDocument();
    other.adoptNode(root);
    const index = firstUncoveredIndex();
    root.innerHTML = `text<section>${"<i></i>".repeat(index + 1)}</section>`;
    const last = root.firstElementChild!.lastElementChild!;
    expect(items[index]).toBe(last);
    last.remove();
    expect(items[index]).toBeUndefined();
  });

  test("a held class collection gains an index on an attribute change", () => {
    const root = document.createElement("div");
    const index = firstUncoveredIndex();
    root.innerHTML = '<i class="x"></i>'.repeat(index) + "<b></b>";
    const items = root.getElementsByClassName("x");
    expect(items[index]).toBeUndefined();
    expect(Reflect.set(items, index, root)).toBe(false);
    const last = root.lastElementChild!;
    last.className = "x";
    expect(items[index]).toBe(last);
    expect(Object.hasOwn(items, index)).toBe(false);
    expect(items[4294967294]).toBeUndefined();
  });

  test("children[i] works on first access and repeated reads don't compact a partially drained list", () => {
    const root = document.createElement("div");
    const index = firstUncoveredIndex();
    root.innerHTML = "<i></i> ".repeat(index + 1);
    expect(root.children[index]).toBe(root.lastElementChild);
    const snapshot = vi.spyOn(root.children, "_snapshot");
    root.children[0].remove();
    expect(root.children[0]).toBe(root.firstElementChild);
    expect(snapshot).not.toHaveBeenCalled();
  });

  test("a held collection grows before any snapshot and after bulk replacement", () => {
    const root = document.createElement("div");
    const children = root.children;
    const index = firstUncoveredIndex();
    for (let i = 0; i <= index; i++) root.append(document.createElement("i"));
    expect(children[index]).toBe(root.lastElementChild);

    const next = firstUncoveredIndex();
    root.innerHTML = "<b></b>".repeat(next + 1);
    expect(children[next]).toBe(root.lastElementChild);
  });

  test.each(["append", "prepend", "fragment"] as const)("held indices stay live after %s", (operation) => {
    const root = document.body!;
    const index = firstUncoveredIndex();
    root.innerHTML = "<i></i>".repeat(index);
    const children = root.children;
    expect(children.length).toBe(index);
    const added = document.createElement("b");
    added.id = "added";
    if (operation === "fragment") {
      const fragment = document.createDocumentFragment();
      fragment.append(added);
      root.append(fragment);
    } else root[operation](added);
    if (operation === "append") expect(children.namedItem("added")).toBe(added);
    expect(children[index]).toBe(root.lastElementChild);
  });
});

describe("DOMTokenList — https://dom.spec.whatwg.org/#interface-domtokenlist", () => {
  test("classList add/remove/toggle/replace/contains run the update steps on the class attribute", () => {
    const el = document.createElement("div");
    const list = el.classList;
    expect(list).toBe(el.classList);
    list.add("a", "b", "a");
    expect(el.className).toBe("a b");
    expect(list.length).toBe(2);
    expect(list[1]).toBe("b");
    expect(list.toggle("a")).toBe(false);
    expect(list.toggle("c", true)).toBe(true);
    expect(list.replace("c", "d")).toBe(true);
    expect(list.contains("d")).toBe(true);
    list.remove("b", "d");
    expect(el.getAttribute("class")).toBe("");
    expect([...list]).toEqual([]);
  });

  test("tokens are an ordered set; the value getter returns the raw attribute", () => {
    const el = document.createElement("div");
    el.className = "  x y x ";
    expect([...el.classList]).toEqual(["x", "y"]);
    expect(el.classList.value).toBe("  x y x ");
  });

  test("empty and whitespace tokens throw SyntaxError / InvalidCharacterError", () => {
    const list = document.createElement("div").classList;
    expect(() => list.add("")).toThrow(expect.objectContaining({ name: "SyntaxError" }));
    expect(() => list.add("a b")).toThrow(expect.objectContaining({ name: "InvalidCharacterError" }));
  });

  test("the update steps do not create the attribute for an empty set (https://dom.spec.whatwg.org/#concept-dtl-update)", () => {
    const el = document.createElement("div");
    el.classList.remove("a");
    expect(el.hasAttribute("class")).toBe(false);
  });
});

describe("dataset — https://html.spec.whatwg.org/#domstringmap", () => {
  test("camelCase properties map to data-* attributes both ways", () => {
    const el = document.createElement("div");
    el.dataset.testId = "x";
    expect(el.getAttribute("data-test-id")).toBe("x");
    el.setAttribute("data-foo-bar", "y");
    expect(el.dataset.fooBar).toBe("y");
    expect("fooBar" in el.dataset).toBe(true);
    expect(Object.keys(el.dataset)).toEqual(["testId", "fooBar"]);
    delete el.dataset.testId;
    expect(el.hasAttribute("data-test-id")).toBe(false);
  });

  test("setting a name with '-' followed by a lowercase letter throws SyntaxError", () => {
    const el = document.createElement("div");
    expect(() => {
      el.dataset["a-b"] = "1";
    }).toThrow(expect.objectContaining({ name: "SyntaxError" }));
  });
});

describe("NamedNodeMap and Attr nodes — https://dom.spec.whatwg.org/#interface-namednodemap", () => {
  test("attributes exposes lazily created, cached Attr nodes that reflect the element", () => {
    const el = document.createElement("div");
    el.setAttribute("id", "a");
    el.setAttribute("title", "t");
    const attrs = el.attributes;
    expect(attrs.length).toBe(2);
    const id = attrs[0];
    expect(id).toBe(el.getAttributeNode("id"));
    expect(id.ownerElement).toBe(el);
    id.value = "b";
    expect(el.id).toBe("b");
    expect(Array.from(attrs, (a) => a.name)).toEqual(["id", "title"]);
  });

  // https://webidl.spec.whatwg.org/#LegacyUnenumerableNamedProperties and
  // https://dom.spec.whatwg.org/#ref-for-dfn-supported-property-names. react-hook-form's
  // getCheckboxValue reads a checked checkbox's value only when `'value' in option.attributes`
  // (downstream/react-hook-form/repros/namednodemap-named-properties.test.ts).
  test("named properties: supported names are the attributes' qualified names, unenumerable, shadowed by members", () => {
    const el = document.createElement("input");
    el.setAttribute("value", "test");
    el.setAttribute("data-x", "1");
    el.setAttribute("length", "9");
    const attrs = el.attributes as unknown as Record<string, any>;
    expect("value" in attrs).toBe(true);
    expect(attrs.value).toBe(el.getAttributeNode("value"));
    expect(attrs["data-x"].value).toBe("1");
    expect("type" in attrs).toBe(false);
    expect(attrs.type).toBeUndefined();
    // Names with ASCII upper alpha are not supported on HTML elements in HTML documents.
    expect("VALUE" in attrs).toBe(false);
    // Visibility: interface members win over a same-named attribute.
    expect(attrs.length).toBe(3);
    expect(typeof attrs.item).toBe("function");
    // Unenumerable: for…in / Object.keys see neither names nor the internal element slot.
    expect(Object.keys(attrs)).toEqual([]);
    expect(Object.getOwnPropertyNames(attrs)).toEqual(["value", "data-x"]);
    expect(Object.getOwnPropertyDescriptor(attrs, "value")).toMatchObject({
      writable: false,
      enumerable: false,
      configurable: true,
    });
    // Live: follows attribute changes; methods still work through the named-property layer.
    el.removeAttribute("value");
    expect("value" in attrs).toBe(false);
    expect(attrs.getNamedItem("data-x")?.value).toBe("1");
    expect(attrs.item(0)?.name).toBe("data-x");
    expect(el.attributes).toBe(attrs);
    expect(Object.prototype.toString.call(attrs)).toBe("[object NamedNodeMap]");
  });

  test("[Symbol.iterator] has %Array.prototype.values% semantics over the live attribute list (https://webidl.spec.whatwg.org/#es-iterable)", () => {
    const el = document.createElement("div");
    el.setAttribute("id", "a");
    el.setAttribute("class", "b");
    el.setAttribute("data-x", "1");
    const attrs = el.attributes;
    // Intentional difference (docs/deviations.md): not %Array.prototype.values% itself.
    expect(attrs[Symbol.iterator]).not.toBe(Array.prototype.values);
    expect(Array.from(attrs, (a) => a.name)).toEqual(["id", "class", "data-x"]);
    const it = attrs[Symbol.iterator]();
    expect(Object.prototype.toString.call(it)).toBe("[object Array Iterator]");
    expect(it.next().value?.name).toBe("id");
    el.removeAttribute("class"); // read against the current list
    expect(it.next().value?.name).toBe("data-x");
    expect(it.next()).toEqual({ value: undefined, done: true });
    el.setAttribute("z", "1"); // done stays done
    expect(it.next().done).toBe(true);
    expect(
      attrs[Symbol.iterator]()
        .map((a) => a.name)
        .toArray(),
    ).toEqual(["id", "data-x", "z"]);
    // Like the builtin, it works on any array-like.
    expect(Array.from(attrs[Symbol.iterator].call({ length: 2, 0: "p", 1: "q" } as never))).toEqual(["p", "q"]);
  });

  test("named properties keep case on non-HTML elements", () => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 1 1");
    expect("viewBox" in svg.attributes).toBe(true);
    expect((svg.attributes as any).viewBox.value).toBe("0 0 1 1");
  });

  test("removing an attribute detaches its Attr node, keeping the value", () => {
    const el = document.createElement("div");
    el.setAttribute("x", "1");
    const attr = el.getAttributeNode("x")!;
    el.removeAttribute("x");
    expect(attr.ownerElement).toBeNull();
    expect(attr.value).toBe("1");
  });

  test("setAttributeNode replaces and returns the old Attr; using an owned Attr elsewhere throws InUseAttributeError", () => {
    const a = document.createElement("div");
    const b = document.createElement("div");
    a.setAttribute("x", "1");
    const old = a.getAttributeNode("x");
    const fresh = document.createAttribute("x");
    fresh.value = "2";
    expect(a.setAttributeNode(fresh)).toBe(old);
    expect(a.getAttribute("x")).toBe("2");
    expect(() => b.setAttributeNode(fresh)).toThrow(expect.objectContaining({ name: "InUseAttributeError" }));
    expect(a.removeAttributeNode(fresh)).toBe(fresh);
    expect(a.hasAttribute("x")).toBe(false);
  });
});
