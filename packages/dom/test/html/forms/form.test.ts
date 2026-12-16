/**
 * Form-associated elements, the form element, submission, reset and FormData.
 *
 * Spec: HTML Standard §4.10.3 "The form element", §4.10.17 "Association of controls and forms",
 * §4.10.21 "Form submission", §4.10.22 "Resetting a form"; XHR Standard "FormData".
 *   form owner             https://html.spec.whatwg.org/#reset-the-form-owner
 *   form.elements          https://html.spec.whatwg.org/#dom-form-elements
 *   requestSubmit          https://html.spec.whatwg.org/#dom-form-requestsubmit
 *   submit algorithm       https://html.spec.whatwg.org/#concept-form-submit
 *   reset                  https://html.spec.whatwg.org/#concept-form-reset
 *   implicit submission    https://html.spec.whatwg.org/#implicit-submission
 *   entry list             https://html.spec.whatwg.org/#constructing-the-form-data-set
 *   FormData constructor   https://xhr.spec.whatwg.org/#dom-formdata
 *   labels                 https://html.spec.whatwg.org/#the-label-element
 *   form owner scope       https://html.spec.whatwg.org/#form-owner
 *   disabled               https://html.spec.whatwg.org/#concept-fe-disabled
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createWindow, type Document } from "@ctrl/dom";
import { implicitSubmission } from "../../../src/html/forms/index.ts";
import { isActuallyDisabled } from "../../../src/html/forms/form-associated.ts";
import { $impl } from "../../../src/keys.ts";

// biome-ignore lint: untyped DOM surface in tests
let window: any;
let document: Document;
// biome-ignore lint: untyped DOM surface in tests
const $ = (id: string): any => document.getElementById(id);

beforeEach(() => {
  window = createWindow();
  document = window.document;
});

afterEach(() => window.close());

describe("form owner — https://html.spec.whatwg.org/#reset-the-form-owner", () => {
  test("nearest ancestor form", () => {
    document.body!.innerHTML = "<form id=f><div><input id=i></div></form>";
    expect($("i").form).toBe($("f"));
  });

  test("the form attribute wins over ancestors when connected; a non-form target gives null", () => {
    document.body!.innerHTML = "<form id=f1><input id=i form=f2></form><form id=f2></form><div id=d></div>";
    expect($("i").form).toBe($("f2"));
    $("i").setAttribute("form", "d");
    expect($("i").form).toBeNull();
  });

  test("label.form is its control's form owner; legend.form is its fieldset's", () => {
    document.body!.innerHTML =
      "<form id=f><fieldset><legend id=l>x</legend><label id=lb>a <input id=i></label></fieldset></form>";
    expect($("lb").form).toBe($("f"));
    expect($("lb").control).toBe($("i"));
    expect($("l").form).toBe($("f"));
  });
});

describe("form.elements — https://html.spec.whatwg.org/#dom-form-elements", () => {
  test("listed elements in tree order, excluding image buttons, including form= associations", () => {
    document.body!.innerHTML =
      "<input id=before form=f><form id=f><input id=a name=a><input type=image id=img><fieldset id=fs></fieldset><output id=o></output><select id=s></select></form>";
    const ids = [...$("f").elements].map((e: any) => e.id);
    expect(ids).toEqual(["before", "a", "fs", "o", "s"]);
    expect($("f").length).toBe(5);
    expect($("f").elements[1]).toBe($("a"));
  });

  test("named access returns an element, or a RadioNodeList for several matches", () => {
    document.body!.innerHTML =
      "<form id=f><input name=user id=u><input type=radio name=r value=1><input type=radio name=r value=2 checked></form>";
    const els = $("f").elements;
    expect(els.user).toBe($("u"));
    expect(els.namedItem("user")).toBe($("u"));
    const list = els.r;
    expect(Object.prototype.toString.call(list)).toBe("[object RadioNodeList]");
    expect(list.length).toBe(2);
    expect(list.value).toBe("2");
    list.value = "1";
    expect(list[0].checked).toBe(true);
  });

  test("named lookups and high numeric indices work before reading the collection length", () => {
    document.body!.innerHTML = `<form id=f>${"<input>".repeat(800)}<input id=last name=9000></form>`;
    const controls = $("f").elements;
    expect(controls.namedItem("last")).toBe($("last"));
    expect(controls[800]).toBe($("last"));
    expect(controls.namedItem("9000")).toBe($("last"));
    expect(controls[9000]).toBeUndefined();
  });
});

// formControls walks only an ID-less form's subtree (formOwnerScope); each case checks
// form.elements against every listed element's own `.form`.
describe("form owner scope — https://html.spec.whatwg.org/#form-owner", () => {
  const LISTED = "input:not([type=image]), button, select, textarea, fieldset, output, object";
  const check = () => {
    const all = [...document.querySelectorAll(LISTED)] as any[];
    for (const form of document.querySelectorAll("form") as any)
      expect([...form.elements]).toEqual(all.filter((el) => el.form === form));
  };

  test("an ID-less form owns its descendants, but not those naming another form", () => {
    document.body!.innerHTML =
      "<input name=x><form><input name=a><div><select></select><input form=g></div></form>" +
      "<form id=g><button></button></form><input form=g><textarea></textarea>";
    check();
  });

  test("a form with an ID also owns controls naming it from outside, and loses them when the ID changes", () => {
    document.body!.innerHTML = "<input form=f id=out><form id=f><input></form><output form=f></output>";
    check();
    $("f").removeAttribute("id");
    check();
    expect($("out").form).toBeNull();
  });

  // A form with an ID is searched beyond its subtree only in a document that has had a `form`
  // attribute (Document[$formAttrSeen]): every way one can arrive must be seen.
  test.each([
    ["setAttribute on a connected control", (out: any) => out.setAttribute("form", "f")],
    [
      "an attribute node",
      (out: any) => out.setAttributeNode(Object.assign(document.createAttribute("form"), { value: "f" })),
    ],
    [
      "a control given the attribute while detached",
      (out: any) => {
        const parent = out.parentNode;
        parent.removeChild(out);
        out.setAttribute("form", "f");
        parent.append(out);
      },
    ],
    [
      "a clone of another document's control",
      (out: any) => {
        const source = createWindow().document.createElement("input");
        source.setAttribute("form", "f");
        out.replaceWith(Object.assign(document.importNode(source, true), { id: "out" }));
      },
    ],
    [
      "a control adopted from another document",
      (out: any) => {
        const source = createWindow().document.createElement("input");
        source.setAttribute("form", "f");
        source.id = "out";
        out.replaceWith(document.adoptNode(source));
      },
    ],
    ["markup", (out: any) => (out.outerHTML = "<input id=out form=f>")],
  ])("a form with an ID owns an outside control that names it through %s", (_how, give) => {
    document.body!.innerHTML = "<form id=f><input id=in></form><input id=out>";
    expect([...$("f").elements]).toEqual([$("in")]);
    give($("out"));
    expect([...$("f").elements]).toEqual([$("in"), $("out")]);
    expect($("out").form).toBe($("f"));
    check();
  });

  test("cached controls reflect image type changes and a form-associated custom element upgrade", () => {
    document.body!.innerHTML = "<form id=f><input id=i name=edit><x-form-entry id=custom></x-form-entry></form>";
    const f = $("f"),
      i = $("i");
    expect(f.length).toBe(1);
    i.type = "image";
    expect(f.elements.namedItem("edit")).toBeNull();
    expect(f.length).toBe(0);
    i.type = "text";
    expect(f.elements.namedItem("edit")).toBe(i);
    window.customElements.define(
      "x-form-entry",
      class extends window.HTMLElement {
        static formAssociated = true;
      },
    );
    expect(f.length).toBe(2);
    expect(f.elements.namedItem("custom")).toBe($("custom"));
  });

  test("a control the parser associated from outside the form is listed", () => {
    // Document parsing only: fragment parsing never uses the form element pointer.
    window = createWindow({ html: "<div><form id=p></div><input id=after><input type=radio name=r id=r1>" });
    document = window.document;
    expect($("after").form).toBe($("p"));
    $("p").removeAttribute("id");
    check();
  });

  test("radio groups of an ID-less form stay within the form", () => {
    document.body!.innerHTML =
      "<form><input type=radio name=r id=a checked><input type=radio name=r id=b></form><input type=radio name=r id=c checked>";
    $("b").checked = true;
    expect([$("a").checked, $("b").checked, $("c").checked]).toEqual([false, true, true]);
    $("c").checked = true;
    expect([$("a").checked, $("b").checked, $("c").checked]).toEqual([false, true, true]);
  });

  test("a click inside a form reads no named property of the form", () => {
    document.body!.innerHTML = "<form><input name=a><span id=s>x</span></form>";
    const spy = vi.spyOn(window.HTMLFormElement.prototype, "_namedProperty");
    $("s").click();
    $("s").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("form named properties — https://html.spec.whatwg.org/#the-form-element:supported-property-names", () => {
  test("elements enumerates each ID and name in first-seen order, skipping built-ins", () => {
    document.body!.innerHTML =
      '<form id="f"><input id="a" name="first"><input name="first"><input id="b" name="a"><input name="item"></form>';
    const elements = $("f").elements;
    expect(Object.getOwnPropertyNames(elements)).toEqual(["0", "1", "2", "3", "a", "first", "b"]);
    elements[0].remove();
    expect(Object.getOwnPropertyNames(elements)).toEqual(["0", "1", "2", "first", "b", "a"]);
  });

  test("form.name and form[i] return controls; the past names map survives a rename", () => {
    document.body!.innerHTML =
      "<form id=f><input name=email id=e><img name=logo id=i><input type=radio name=r><input type=radio name=r></form>";
    const f = $("f");
    expect(f.email).toBe($("e"));
    expect(f.logo).toBe($("i"));
    expect(f[0]).toBe($("e"));
    expect(f.r.length).toBe(2);
    $("e").name = "renamed";
    expect(f.email).toBe($("e"));
    expect(f.renamed).toBe($("e"));
    expect("email" in f).toBe(true);
    expect(f.action).toBe(document.URL); // built-ins are never shadowed
  });

  test("enumeration lists indices, visible names, past names and expandos once and in order", () => {
    document.body!.innerHTML =
      '<form id=f><input name="1" id="email"><input name="email" id="original"><input name="submit"></form>';
    const form = $("f");
    const second = form.original;
    second.id = "current";
    form.extra = true;
    second.name = "extra";
    expect(Object.getOwnPropertyNames(form)).toEqual(["0", "1", "2", "email", "current", "original", "extra"]);
    expect(Object.keys(form)).toEqual(["0", "1", "2", "extra"]);
    expect(form[1]).toBe(second);
    second.remove();
    expect(Object.getOwnPropertyNames(form)).toEqual(["0", "1", "email", "extra"]);
  });

  test("old names survive a move within the form and expire when the control leaves it", () => {
    document.body!.innerHTML = "<form id=f><div><input id=i name=original></div><section></section></form>";
    const f = $("f"),
      input = $("i"),
      row = input.parentNode;
    expect(f.original).toBe(input);
    expect(f.i).toBe(input);
    input.name = "next";
    input.id = "updated";
    f.querySelector("section").moveBefore(row, null);
    expect(f.original).toBe(input);
    expect(f.i).toBe(input);
    row.remove();
    f.append(row);
    expect(f.original).toBeUndefined();
    expect(f.i).toBeUndefined();
    expect(f.next).toBe(input);
  });

  test("a past name overwritten by another control stays with its new owner", () => {
    document.body!.innerHTML = "<form id=f><input id=a name=edit><input id=b></form>";
    const f = $("f"),
      a = $("a"),
      b = $("b");
    expect(f.edit).toBe(a);
    expect(f.a).toBe(a);
    a.name = "renamed";
    b.name = "edit";
    expect(f.edit).toBe(b);
    b.name = "other";
    a.remove();
    expect(f.edit).toBe(b);
    b.remove();
    f.append(b);
    expect(f.edit).toBeUndefined();
  });

  test("a temporary change of external owner expires its past names", () => {
    document.body!.innerHTML = "<form id=f></form><input id=i name=edit form=f>";
    const f = $("f"),
      input = $("i");
    expect(f.edit).toBe(input);
    input.name = "next";
    f.id = "renamed";
    f.id = "f";
    expect(f.edit).toBeUndefined();
    expect(f.next).toBe(input);
    input.name = "last";
    const blocker = document.createElement("div");
    blocker.id = "f";
    f.before(blocker);
    blocker.remove();
    expect(f.next).toBeUndefined();
    expect(f.last).toBe(input);
    input.name = "end";
    input.removeAttribute("form");
    input.setAttribute("form", "f");
    expect(f.last).toBeUndefined();
  });

  test("an adopted form tracks name changes after its controls reconnect in a shadow tree", () => {
    const f = document.createElement("form") as any;
    const input = document.createElement("input") as any;
    f.id = "target";
    input.name = "field";
    input.setAttribute("form", "target");
    f.append(input);
    expect(f.field).toBe(input);
    input.name = "renamed";
    const other = createWindow().document;
    other.adoptNode(f);
    const host = other.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    root.append(f);
    other.body!.append(host);
    expect(f.field).toBe(input);
    const duplicate = other.createElement("div");
    duplicate.id = "target";
    root.insertBefore(duplicate, f);
    duplicate.remove();
    expect(f.field).toBeUndefined();
    expect(f.renamed).toBe(input);
  });

  test("an image added after a named lookup miss becomes visible by name", () => {
    document.body!.innerHTML = "<form id=f><input name=field></form>";
    const form = $("f");
    expect(form.photo).toBeUndefined();
    const img = document.createElement("img");
    form.append(img);
    expect(form.photo).toBeUndefined();
    img.setAttribute("name", "photo");
    expect(form.photo).toBe(img);
    img.remove();
    expect(form.photo).toBeUndefined();
  });

  test("held named lists stay live and distinguish listed controls from legacy images", () => {
    document.body!.innerHTML = "<form id=f><img name=photo><img name=photo></form>";
    const f = $("f"),
      images = f.photo;
    expect([...images].map((el) => el.localName)).toEqual(["img", "img"]);
    expect(f.elements.namedItem("photo")).toBeNull();
    f.insertAdjacentHTML("beforeend", "<input name=photo><input name=photo>");
    const inputs = f.elements.namedItem("photo");
    expect(f.photo).toBe(inputs);
    expect(f.elements.photo).toBe(inputs);
    expect(images).not.toBe(inputs);
    f.replaceChildren();
    expect(images.length).toBe(0);
    expect(inputs.length).toBe(0);
    f.innerHTML = "<img name=photo><img name=photo>";
    expect(f.photo).toBe(images);
    expect(inputs.length).toBe(0);
    f.innerHTML = "<input name=photo><input name=photo>";
    expect(f.photo).toBe(inputs);
  });

  test("the form wrapper is the same object everywhere", () => {
    document.body!.innerHTML = "<form id=f><input id=i></form>";
    expect($("i").form).toBe($("f"));
    expect(document.querySelector("form")).toBe($("f"));
  });

  // https://webidl.spec.whatwg.org/#legacy-platform-object-getownproperty step 2: a name is only
  // visible when neither the object nor its prototype chain has the property, whatever its value.
  test("an own or inherited property wins over a control of the same name, even when undefined", () => {
    document.body!.innerHTML = "<form id=f><input name=a><input name=inherited><input name=action></form>";
    const f = $("f");
    f.own = undefined; // an expando first (a visible name refuses [[Set]]), then a control takes the name
    f.elements[0].name = "own";
    window.HTMLFormElement.prototype.inherited = undefined;
    try {
      expect(f.own).toBeUndefined();
      expect(f.inherited).toBeUndefined();
      expect("inherited" in f).toBe(true);
      expect(Object.getOwnPropertyDescriptor(f, "inherited")).toBeUndefined();
      expect(f.action).toBe(document.URL);
      expect(f.elements.own).toBe(f.elements[0]); // the collection still sees them
    } finally {
      delete window.HTMLFormElement.prototype.inherited;
    }
  });

  // https://webidl.spec.whatwg.org/#legacy-platform-object-set: no indexed or named setter, so an
  // expando is an ordinary data property; a supported index or visible name refuses (jsdom and
  // browsers agree on the indexed half, jsdom has no named getter).
  test("[[Set]] creates and updates expandos (React's __reactFiber$/__reactProps$), refuses indices and visible names", () => {
    document.body!.innerHTML = "<form id=f><input name=email></form>";
    const f = $("f");
    f.__reactProps$ = { a: 1 };
    expect(Object.getOwnPropertyDescriptor(f, "__reactProps$")).toEqual({
      value: { a: 1 },
      writable: true,
      enumerable: true,
      configurable: true,
    });
    f.__reactProps$ = { a: 2 };
    expect(f.__reactProps$).toEqual({ a: 2 });
    expect(Reflect.set(f, "email", 1)).toBe(false);
    expect(() => {
      "use strict";
      f.email = 1;
    }).toThrow(TypeError);
    expect(f.email).toBe(f.elements[0]);
    expect(Reflect.set(f, "0", 1)).toBe(false);
    expect(Reflect.set(f, "99", 1)).toBe(false); // https://webidl.spec.whatwg.org/#legacy-platform-object-defineownproperty step 1
    expect(Object.hasOwn(f, "99")).toBe(false);
    expect(Reflect.defineProperty(f, "99", { value: 1, configurable: true })).toBe(false);
    expect(Reflect.defineProperty(f, "email", { value: 1, configurable: true })).toBe(false);
    expect(Reflect.deleteProperty(f, "email")).toBe(false);
    expect(Reflect.deleteProperty(f, "0")).toBe(false);
    expect(Reflect.deleteProperty(f, "99")).toBe(true);
    // An existing expando keeps winning once a control takes its name.
    f.k = 1;
    f.elements[0].name = "k";
    expect(Reflect.set(f, "k", 2)).toBe(true);
    expect(f.k).toBe(2);
    // Non-writable own data properties refuse; an inheriting object gets its own copy.
    Object.defineProperty(f, "ro", { value: 1, writable: false, configurable: true });
    expect(Reflect.set(f, "ro", 2)).toBe(false);
    const o = Object.create(f);
    o.z = 5;
    expect([Object.hasOwn(o, "z"), Object.hasOwn(f, "z")]).toEqual([true, false]);
    expect(Reflect.set(o, "0", 5)).toBe(false); // the index is a non-writable own descriptor of the form
    expect(Reflect.set(o, "5", 5)).toBe(true);
  });

  test("accessors run with the form (the proxy) as `this`, including spies on prototype getters", () => {
    document.body!.innerHTML = "<form id=f><input name=email></form>";
    const f = $("f");
    const seen: unknown[] = [];
    Object.defineProperty(f, "ownAcc", {
      get() {
        return this;
      },
      set(v: unknown) {
        seen.push(this, v);
      },
      configurable: true,
    });
    Object.defineProperty(window.HTMLFormElement.prototype, "protoAcc", {
      get() {
        return this;
      },
      set(v: unknown) {
        seen.push(this, v);
      },
      configurable: true,
    });
    const nodeName = vi.spyOn(window.Node.prototype, "nodeName", "get").mockImplementation(function (this: unknown) {
      return this === f ? "SPIED" : "WRONG THIS";
    });
    try {
      expect(f.ownAcc).toBe(f);
      expect(f.protoAcc).toBe(f);
      f.ownAcc = 1;
      f.protoAcc = 2;
      expect(seen).toEqual([f, 1, f, 2]);
      expect(f.nodeName).toBe("SPIED");
      expect(nodeName).toHaveBeenCalledTimes(1);
    } finally {
      nodeName.mockRestore();
      delete window.HTMLFormElement.prototype.protoAcc;
    }
    expect(f.nodeName).toBe("FORM");
  });
});

describe("disabled — https://html.spec.whatwg.org/#concept-fe-disabled", () => {
  test("a disabled fieldset disables descendants except inside its first legend", () => {
    document.body!.innerHTML =
      "<fieldset disabled><legend><input id=inlegend></legend><input id=a><legend><input id=second></legend></fieldset>";
    expect(isActuallyDisabled($("inlegend")[$impl])).toBe(false);
    expect(isActuallyDisabled($("a")[$impl])).toBe(true);
    expect(isActuallyDisabled($("second")[$impl])).toBe(true);
    expect($("a").matches(":disabled")).toBe(true);
  });

  test("options inside a disabled optgroup are disabled", () => {
    document.body!.innerHTML = "<select><optgroup disabled><option id=o>x</option></optgroup></select>";
    expect(isActuallyDisabled($("o")[$impl])).toBe(true);
  });
});

describe("requestSubmit / submit — https://html.spec.whatwg.org/#concept-form-submit", () => {
  test("requestSubmit() fires a bubbling, cancelable SubmitEvent with submitter null", () => {
    document.body!.innerHTML = "<form id=f></form>";
    const seen: any[] = [];
    document.addEventListener("submit", (e: any) =>
      seen.push([e.constructor.name, e.bubbles, e.cancelable, e.submitter]),
    );
    $("f").requestSubmit();
    expect(seen).toEqual([["SubmitEvent", true, true, null]]);
  });

  test("requestSubmit(button) passes the submitter; non-submit buttons throw TypeError, foreign ones NotFoundError", () => {
    document.body!.innerHTML =
      "<form id=f><button id=b>go</button><button id=n type=button></button></form><form id=g><button id=o></button></form>";
    let submitter: unknown;
    $("f").addEventListener("submit", (e: any) => (submitter = e.submitter));
    $("f").requestSubmit($("b"));
    expect(submitter).toBe($("b"));
    expect(() => $("f").requestSubmit($("n"))).toThrow(TypeError);
    expect(() => $("f").requestSubmit($("o"))).toThrow(expect.objectContaining({ name: "NotFoundError" }));
  });

  // Deviation (docs/deviations.md): "report the problems" moves no focus, like jsdom/happy-dom.
  test("an invalid form fires invalid events and no submit (focus stays put); novalidate skips validation", () => {
    document.body!.innerHTML = "<form id=f><input id=i required></form>";
    const events: string[] = [];
    $("i").addEventListener("invalid", () => events.push("invalid"));
    $("f").addEventListener("submit", () => events.push("submit"));
    $("f").requestSubmit();
    expect(events).toEqual(["invalid"]);
    expect($("i").matches(":focus")).toBe(false);
    $("f").noValidate = true;
    $("f").requestSubmit();
    expect(events).toEqual(["invalid", "submit"]);
  });

  // https://html.spec.whatwg.org/#statically-validate-the-constraints steps 3-6: the result is
  // negative whenever an invalid control exists; canceling `invalid` only keeps it out of the
  // "unhandled" list (no problem report). React Aria's useFormValidation cancels it.
  test("canceling every invalid event still blocks submission and checkValidity() stays false", () => {
    document.body!.innerHTML = "<form id=f><input id=i required></form>";
    const events: string[] = [];
    $("i").addEventListener("invalid", (e: Event) => (e.preventDefault(), events.push("invalid")));
    $("f").addEventListener("submit", () => events.push("submit"));
    $("f").requestSubmit();
    expect(events).toEqual(["invalid"]);
    expect($("i").matches(":focus")).toBe(false);
    expect($("f").checkValidity()).toBe(false);
    expect($("f").reportValidity()).toBe(false);
    expect(events).toEqual(["invalid", "invalid", "invalid"]);
  });

  test("submit() closes a method=dialog form's dialog without firing invalid or submit", () => {
    document.body!.innerHTML = "<dialog id=d open><form id=f method=dialog><input id=i required></form></dialog>";
    const events: string[] = [];
    $("i").addEventListener("invalid", () => events.push("invalid"));
    $("f").addEventListener("submit", () => events.push("submit"));
    expect($("i").validity.valueMissing).toBe(true);
    expect($("d").open).toBe(true);
    $("f").submit();
    expect(events).toEqual([]);
    expect($("d").open).toBe(false);
  });

  test("requestSubmit() on a disconnected form does not fire submit", () => {
    const detached = document.createElement("form") as any;
    const submit = vi.fn();
    detached.addEventListener("submit", submit);
    detached.requestSubmit();
    expect(submit).not.toHaveBeenCalled();
  });

  test("implicit submission clicks the default button, or submits when only one field blocks", () => {
    document.body!.innerHTML =
      "<form id=f><input id=t><button id=b>go</button></form><form id=g><input></form><form id=h><input><input></form>";
    const log: string[] = [];
    $("b").addEventListener("click", () => log.push("click"));
    for (const id of ["f", "g", "h"])
      $(id).addEventListener("submit", (e: any) => (e.preventDefault(), log.push("submit:" + id)));
    implicitSubmission($("f")[$impl]);
    implicitSubmission($("g")[$impl]);
    implicitSubmission($("h")[$impl]);
    expect(log).toEqual(["click", "submit:f", "submit:g"]);
  });
});

describe("reset — https://html.spec.whatwg.org/#concept-form-reset", () => {
  test("reset() fires reset and runs every control's reset algorithm", () => {
    document.body!.innerHTML =
      "<form id=f><input id=t value=a><input id=c type=checkbox checked><textarea id=ta>x</textarea><select id=s><option>1<option selected>2</select><output id=o>d</output></form>";
    $("t").value = "b";
    $("c").checked = false;
    $("ta").value = "y";
    $("s").selectedIndex = 0;
    $("o").value = "v";
    let fired = 0;
    $("f").addEventListener("reset", () => fired++);
    $("f").reset();
    expect([fired, $("t").value, $("c").checked, $("ta").value, $("s").selectedIndex, $("o").value]).toEqual([
      1,
      "a",
      true,
      "x",
      1,
      "d",
    ]);
  });

  test("a canceled reset keeps the current values", () => {
    document.body!.innerHTML = "<form id=f><input id=t value=a></form>";
    $("t").value = "b";
    $("f").addEventListener("reset", (e: any) => e.preventDefault());
    $("f").reset();
    expect($("t").value).toBe("b");
  });
});

describe("FormData — https://html.spec.whatwg.org/#constructing-the-form-data-set", () => {
  test("constructs the entry list in tree order with the browser's skip rules", () => {
    document.body!.innerHTML = `<form id=f>
      <input name=t value=hello><input name="" value=skip><input value=noname>
      <input type=checkbox name=c1 checked><input type=checkbox name=c2>
      <input type=radio name=r value=x><input type=radio name=r value=y checked>
      <select name=s multiple><option selected>a<option>b<option selected disabled>c</select>
      <textarea name=ta>line1\nline2</textarea>
      <input name=dis disabled value=d><fieldset disabled><input name=fsd value=e></fieldset>
      <button name=btn value=v>b</button><input type=hidden name=_charset_ value=x>
    </form>`;
    const fd = new window.FormData($("f"));
    expect([...fd]).toEqual([
      ["t", "hello"],
      ["c1", "on"],
      ["r", "y"],
      ["s", "a"],
      ["ta", "line1\nline2"],
      ["_charset_", "UTF-8"],
    ]);
  });

  test("the submitter is included; an image submitter adds name.x/name.y", () => {
    document.body!.innerHTML =
      "<form id=f><button id=b name=go value=1></button><input type=image id=i name=pos></form>";
    expect([...new window.FormData($("f"), $("b"))]).toEqual([["go", "1"]]);
    expect([...new window.FormData($("f"), $("i"))]).toEqual([
      ["pos.x", "0"],
      ["pos.y", "0"],
    ]);
  });

  // https://html.spec.whatwg.org/#image-button-state-(type=image): activation selects the click's
  // coordinate (offsetX/offsetY, = clientX/Y without layout, as in jsdom); step 5.2 of
  // https://html.spec.whatwg.org/#constructing-the-form-data-set appends it. React Router's
  // data-browser-router "submitter value(s) in tree order" test
  // (downstream/react-router/repros/image-button-selected-coordinate.test.ts).
  test("an image submitter's name.x/name.y are the coordinate the activating click selected", () => {
    document.body!.innerHTML =
      "<form id=f><input name=a value=1><input type=image id=i name=pos><input type=image id=n></form>";
    const submitted: string[][][] = [];
    $("f").addEventListener("submit", (e: any) => {
      e.preventDefault();
      submitted.push([...new window.FormData($("f"), e.submitter)]);
    });
    $("i").dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, clientX: 1, clientY: 2 }));
    $("n").dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, clientX: 3, clientY: 4 }));
    // click()'s synthetic click is at (0,0): the earlier coordinate does not stick.
    $("i").click();
    expect(submitted).toEqual([
      [
        ["a", "1"],
        ["pos.x", "1"],
        ["pos.y", "2"],
      ],
      [
        ["a", "1"],
        ["x", "3"],
        ["y", "4"],
      ],
      [
        ["a", "1"],
        ["pos.x", "0"],
        ["pos.y", "0"],
      ],
    ]);
  });

  // https://html.spec.whatwg.org/#concept-form-submit step 9.3: method=dialog returns "x,y".
  test("an image button submitting a method=dialog form returns its selected coordinate", () => {
    document.body!.innerHTML = "<dialog id=d open><form method=dialog><input type=image id=i></form></dialog>";
    $("i").dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, clientX: 5, clientY: 6 }));
    expect($("d").returnValue).toBe("5,6");
  });

  test("a file input with no selection contributes an empty application/octet-stream File", () => {
    document.body!.innerHTML = "<form id=f><input type=file name=f></form>";
    const [[name, file]] = [...new window.FormData($("f"))] as [string, File][];
    expect([name, file.name, file.type, file.size]).toEqual(["f", "", "application/octet-stream", 0]);
  });

  test("fires formdata at the form; listeners can append", () => {
    document.body!.innerHTML = "<form id=f><input name=a value=1></form>";
    $("f").addEventListener("formdata", (e: any) => e.formData.append("extra", "2"));
    expect([...new window.FormData($("f"))]).toEqual([
      ["a", "1"],
      ["extra", "2"],
    ]);
  });

  test("is still Node's FormData (fetch accepts it)", () => {
    const fd = new window.FormData();
    fd.append("k", "v");
    expect(fd instanceof globalThis.FormData).toBe(true);
  });
});

describe("labels — https://html.spec.whatwg.org/#dom-lfe-labels", () => {
  test("labels lists for= and ancestor labels in tree order, and is live", () => {
    document.body!.innerHTML = "<label id=l1 for=i>a</label><label id=l2>b <input id=i></label>";
    const labels = $("i").labels;
    expect([...labels]).toEqual([$("l1"), $("l2")]);
    $("l1").remove();
    expect(labels.length).toBe(1);
    expect(labels[0]).toBe($("l2"));
  });

  test("removing the first of several labels or same-id controls preserves tree order", () => {
    document.body!.innerHTML =
      '<label for="x">a</label><label for="x">b</label><label for="x">c</label>' +
      '<input id="x"><input id="x"><input id="x">';
    const [a, b, c] = document.querySelectorAll("label");
    const [first, second, third] = document.querySelectorAll("input");
    const labels = $("x").labels;
    expect([...labels]).toEqual([a, b, c]);
    a.remove();
    expect([...labels]).toEqual([b, c]);
    first.remove();
    expect($("x")).toBe(second);
    expect([...labels]).toEqual([]);
    expect([...$("x").labels]).toEqual([b, c]);
    second.remove();
    b.remove();
    expect($("x")).toBe(third);
    expect([...$("x").labels]).toEqual([c]);
  });

  test("hidden inputs have no labels; for= pointing at a non-labelable element gives no control", () => {
    document.body!.innerHTML = "<label id=l for=d></label><div id=d></div><input type=hidden id=h>";
    expect($("h").labels).toBeNull();
    expect($("l").control).toBeNull();
  });

  // labelsFor finds ancestor labels and the document's index of `for` labels instead of walking the
  // tree; `labels` must stay the labels whose `control` is the element.
  const expectLabelsMatchControls = (selector: string) => {
    const labels = [...document.querySelectorAll("label")] as any[];
    for (const el of document.querySelectorAll(selector) as any)
      expect([...el.labels]).toEqual(labels.filter((l) => l.control === el));
  };

  test("a control without an ID is labelled only by ancestor labels whose first labelable descendant it is", () => {
    document.body!.innerHTML =
      "<label id=o>Outer <label id=n>Inner <button></button></label></label>" +
      "<label id=f for=t><button></button></label><input id=t>" +
      "<label id=w><input type=hidden><output></output><meter></meter></label>";
    const [a, b] = document.querySelectorAll("button") as any;
    expect([...a.labels]).toEqual([$("o"), $("n")]);
    expect([...b.labels]).toEqual([]);
    expect([...(document.querySelector("output") as any).labels]).toEqual([$("w")]);
    expect([...(document.querySelector("meter") as any).labels]).toEqual([]);
    expect([...$("t").labels]).toEqual([$("f")]);
    document.body!.innerHTML =
      "<label>A <input><input></label><label for=x>B <button></button></label><select id=x></select>" +
      "<label>C <span><textarea></textarea></span></label><label><label for=''>D <meter></meter></label></label>";
    expectLabelsMatchControls("input, button, select, textarea, meter");
  });

  test("labels track for= labels through insertion, removal, for/id changes and moves", () => {
    const check = () => expectLabelsMatchControls("input, button");
    document.body!.innerHTML = "<div id=box><input id=x><button id=y></button></div><label id=a for=x>A</label>";
    check();
    const b = document.createElement("label") as any;
    b.htmlFor = "x";
    document.body!.prepend(b);
    check();
    $("a").htmlFor = "y";
    check();
    $("a").removeAttribute("for");
    check();
    $("a").append($("x"));
    check();
    b.setAttribute("for", "y");
    $("y").id = "x";
    check();
    const twin = document.createElement("input");
    twin.id = "y";
    document.body!.prepend(twin);
    check();
    b.remove();
    check();
    document.body!.append(b);
    check();
    $("box").moveBefore(b, null);
    check();
    document.body!.append($("box"));
    check();
  });

  test("a for= label in a shadow tree names only controls of that tree", () => {
    document.body!.innerHTML = "<input id=x><div id=host></div>";
    const shadow = $("host").attachShadow({ mode: "open" });
    shadow.innerHTML = "<label for=x>S</label><input id=x>";
    expect([...$("x").labels]).toEqual([]);
    expect([...shadow.getElementById("x").labels]).toEqual([shadow.querySelector("label")]);
  });
});

// A large form's controls are indexed by ID and name after a second lookup (collections.ts
// namedControl), and the index is kept across attribute changes that are not names. Whatever
// edits come between two lookups, each lookup has to return what a scan of the controls returns.
describe("named lookups in a large form, against a scan — https://html.spec.whatwg.org/#dom-form-nameditem", () => {
  test("a partial scan or a rename cannot hide a longer field name", () => {
    document.body!.innerHTML = '<form id="f">' + '<input name="x">'.repeat(40) + '<input id="last"></form>';
    const fields = $("f").elements;
    expect(fields.namedItem("x")).toHaveLength(40);
    expect(fields.namedItem("last")).toBe($("last"));
    const last = $("last");
    last.name = "city";
    expect(fields.namedItem("longer-than-any-field")).toBeNull();
    expect(fields.namedItem("another-missing-name")).toBeNull();
    last.name = "shipping-address";
    expect(fields.namedItem("shipping-address")).toBe(last);
    last.id = "shipping-address-street";
    expect(fields.namedItem("shipping-address-street")).toBe(last);
  });

  function mulberry32(seed: number): (n: number) => number {
    let a = seed >>> 0;
    return (n) => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n) | 0;
    };
  }

  // biome-ignore lint: untyped DOM surface in tests
  function scan(form: any, name: string): any[] {
    // biome-ignore lint: untyped DOM surface in tests
    return Array.from(form.elements as ArrayLike<any>).filter((c) => c.id === name || c.getAttribute("name") === name);
  }

  // biome-ignore lint: untyped DOM surface in tests
  function observeLookup(form: any, name: string, context: string) {
    const expected = scan(form, name);
    const item = form.elements.namedItem(name);
    const property = form.elements[name];
    const onForm = form[name];
    // Snapshot the live lists before the next edit.
    const lists = [item, property, onForm].map((value) => Array.from(value ?? []));
    return { expected, item, property, onForm, lists, context };
  }

  type Lookup = ReturnType<typeof observeLookup>;

  function runEdits(document: Document, seed: number) {
    const random = mulberry32(seed);
    const doc = document as any;
    const form = doc.createElement("form");
    const names = Array.from({ length: 12 }, (_, i) => `n${i}`);
    const pickName = () => names[random(names.length)];
    const addControl = () => {
      const input = doc.createElement(random(5) === 0 ? "select" : "input");
      if (random(4) !== 0) input.name = pickName();
      if (random(4) === 0) input.id = pickName();
      form.appendChild(input);
    };
    for (let i = 0; i < 60; i++) addControl();
    doc.body.appendChild(form);
    const control = () => form.elements[random(form.elements.length)];
    const history: string[] = [];
    const lookups: Lookup[] = [];
    for (let step = 0; step < 150; step++) {
      const op = random(16);
      if (op < 6) {
        history.push("lookup");
      } else if (op === 6) {
        control().name = pickName();
        history.push("rename");
      } else if (op === 7) {
        control().id = pickName();
        history.push("id");
      } else if (op === 8) {
        control().removeAttribute(random(2) === 0 ? "name" : "id");
        history.push("remove attribute");
      } else if (op === 9) {
        // react-dom's updateInput: the name to "" and back around an update.
        const input = control();
        const name = input.name;
        input.name = "";
        input.setAttribute("value", `v${step}`);
        input.name = name;
        history.push("blank and restore");
      } else if (op === 10) {
        // Left blank: a lookup must see it.
        control().name = "";
        history.push("blank");
      } else if (op === 11) {
        // Blank one, then rename another before the first is restored.
        const first = control();
        const name = first.name;
        first.name = "";
        control().name = pickName();
        first.name = name;
        history.push("blank, rename another, restore");
      } else if (op === 12) {
        control().remove();
        history.push("remove");
      } else if (op === 13) {
        addControl();
        history.push("add");
      } else if (op === 14) {
        control().setAttribute("data-x", String(step));
        history.push("unrelated attribute");
      } else {
        // Blank a name and remove the element before restoring it.
        const input = control();
        input.name = "";
        input.remove();
        history.push("blank and remove");
      }
      const context = `seed ${seed}, step ${step}, name lookups after: ${history.slice(-12).join(", ")}`;
      const lookupNames = [pickName(), pickName()];
      if (random(3) === 0) lookupNames.push("missing");
      for (const name of lookupNames) {
        lookups.push(observeLookup(form, name, `${context} (${name})`));
      }
    }
    return { lookups, stepCount: history.length };
  }

  const lookupCases = [
    {
      result: "no match",
      matches: (count: number) => count === 0,
      assertLookup({ item, property, context }: Lookup) {
        // The form itself can still resolve a past name.
        expect(item, context).toBeNull();
        expect(property, context).toBeUndefined();
      },
    },
    {
      result: "one match",
      matches: (count: number) => count === 1,
      assertLookup({ expected, item, property, onForm, context }: Lookup) {
        expect(item, context).toBe(expected[0]);
        expect(property, context).toBe(expected[0]);
        expect(onForm, context).toBe(expected[0]);
      },
    },
    {
      result: "multiple matches",
      matches: (count: number) => count > 1,
      assertLookup({ expected, lists, context }: Lookup) {
        for (const list of lists) expect(list, context).toEqual(expected);
      },
    },
  ];

  test.each(lookupCases)(
    "named lookups with $result across 30 seeds of 150 edits on a 60-control form",
    ({ matches, assertLookup }) => {
      let checked = 0;
      for (let seed = 1; seed <= 30; seed++) {
        const window = createWindow();
        try {
          const { lookups, stepCount } = runEdits(window.document, seed);
          expect(stepCount, `seed ${seed}`).toBe(150);
          const matchingLookups = lookups.filter(({ expected }) => matches(expected.length));
          for (const lookup of matchingLookups) assertLookup(lookup);
          checked += matchingLookups.length;
        } finally {
          window.close();
        }
      }
      expect(checked).toBeGreaterThan(0);
    },
  );

  test("a form below the index size is scanned every time and behaves the same", () => {
    const doc = createWindow().document as any;
    doc.body.innerHTML = '<form><input name="a"><input name="b" id="a"><input name="c"></form>';
    const form = doc.body.firstChild;
    expect(Array.from(form.elements.namedItem("a"))).toEqual([form.children[0], form.children[1]]);
    form.children[1].id = "";
    expect(form.elements.namedItem("a")).toBe(form.children[0]);
    form.children[0].name = "";
    expect(form.elements.namedItem("a")).toBeNull();
    form.children[0].name = "a";
    expect(form.elements.a).toBe(form.children[0]);
  });
});
