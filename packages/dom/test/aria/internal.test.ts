/**
 * @ctrl/dom/aria internals: version-stamped caches and the NodeImpl-level role filter used by
 * @ctrl/dom/testing-library's `*ByRole`.
 *
 * Specs:
 *   https://w3c.github.io/accname/#computation-steps (names must track DOM + form state)
 *   https://www.w3.org/TR/wai-aria-1.2/#tree_exclusion (hidden must track DOM + style)
 *   https://w3c.github.io/aria/#document-handling_author-errors_roles (role tokens)
 *   https://html.spec.whatwg.org/multipage/forms.html#dom-lfe-labels (label association)
 *   https://html.spec.whatwg.org/multipage/forms.html#labeled-control (labelsOf vs labelMapForTree)
 */
import { describe, expect, test } from "vitest";
import {
  computeAccessibleName,
  getImplicitRole,
  isInaccessible,
  roleSupportsProp,
  superClassRoles,
  getRoles,
} from "@ctrl/dom/aria";
import {
  directAriaLabelMayMatch,
  labelMapForTree,
  labelsOf,
  tlRoleMatcher,
  tlRoleMatches,
  tlRole,
} from "@ctrl/dom/aria/internal";
import { createWindow, type Element } from "@ctrl/dom";
import { makeDocument } from "./helpers.ts";
import { $impl, computedVisibility, pointerEvents } from "@ctrl/dom/internal";

const { document, renderIntoDocument } = makeDocument();
const $ = (sel: string) => document.querySelector(sel) as Element;
const impl = (el: Element) => (el as unknown as { [$impl]: never })[$impl];

describe("name cache invalidation — https://w3c.github.io/accname/#computation-steps", () => {
  test("reading one query result after a CSSOM or DOM change cannot revive the others", () => {
    renderIntoDocument("<style>.other { visibility: hidden; pointer-events: none }</style><button>Save</button>");
    const button = $("button");
    const node = impl(button);
    const { sheet } = $("style") as unknown as HTMLStyleElement;
    expect(computeAccessibleName(button)).toBe("Save");
    expect(isInaccessible(button)).toBe(false);
    expect(pointerEvents(node)).toBe("auto");

    sheet!.insertRule("button { display: none; pointer-events: none }", 0);
    expect(computedVisibility(node)).toBe("visible");
    expect(pointerEvents(node)).toBe("none");
    expect(isInaccessible(button)).toBe(true);
    expect(computeAccessibleName(button)).toBe("");

    sheet!.deleteRule(0);
    expect(pointerEvents(node)).toBe("auto");
    expect(computeAccessibleName(button)).toBe("Save");
    expect(isInaccessible(button)).toBe(false);

    button.className = "other";
    expect(computeAccessibleName(button)).toBe("");
    expect(computedVisibility(node)).toBe("hidden");
    expect(pointerEvents(node)).toBe("none");
  });

  test("the aria-label precheck respects qualified names, namespaces and reference precedence", () => {
    renderIntoDocument('<span id="ref">Save</span><button>Save</button>');
    const button = $("button");
    const mayMatch = () => directAriaLabelMayMatch(impl(button), "Save");
    button.setAttributeNS("urn:x", "aria-label", "Ignore");
    expect(mayMatch()).toBeNull();
    button.setAttributeNS(null, "aria-label", "Cancel");
    button.setAttributeNS("urn:x", "x:aria-labelledby", "ref");
    expect(mayMatch()).toBe(false);
    button.setAttribute("aria-labelledby", "ref");
    expect(mayMatch()).toBeNull();
    expect(computeAccessibleName(button)).toBe("Save");
    button.removeAttributeNS(null, "aria-label");
    button.setAttributeNS(null, "aria-label", "Cancel");
    expect(mayMatch()).toBeNull();
  });

  test("a text change in a label recomputes the labelled control's name", () => {
    renderIntoDocument('<label for="i">Old</label><input id="i">');
    expect(computeAccessibleName($("#i"))).toBe("Old");
    $("label").textContent = "New";
    expect(computeAccessibleName($("#i"))).toBe("New");
  });

  test("an attribute change (aria-label) recomputes the name", () => {
    renderIntoDocument('<button aria-label="One">x</button>');
    expect(computeAccessibleName($("button"))).toBe("One");
    $("button").setAttribute("aria-label", "Two");
    expect(computeAccessibleName($("button"))).toBe("Two");
  });

  test("a value change of an embedded control is seen (dynamic state is never cached)", () => {
    renderIntoDocument('<label for="c">Qty <input id="q" value="1"> items</label><input type="checkbox" id="c">');
    expect(computeAccessibleName($("#c"))).toBe("Qty 1 items");
    ($("#q") as unknown as { value: string }).value = "5";
    expect(computeAccessibleName($("#c"))).toBe("Qty 5 items");
  });

  test("an inline style change hides content from the name", () => {
    renderIntoDocument("<button>Visible <span>extra</span></button>");
    expect(computeAccessibleName($("button"))).toBe("Visible extra");
    $("span").setAttribute("style", "display: none");
    expect(computeAccessibleName($("button"))).toBe("Visible");
  });

  test("moving a control out of its label re-associates it", () => {
    renderIntoDocument('<div id="a"><label>A <input id="x"></label></div><div id="b"></div>');
    expect(computeAccessibleName($("#x"))).toBe("A");
    $("#b").appendChild($("#x"));
    expect(computeAccessibleName($("#x"))).toBe("");
  });
});

// labelsOf is @ctrl/dom's labelsFor (ancestors plus the document's index of `for` labels);
// labelMapForTree is the batched walk ByLabelText uses. They must agree.
describe("label lookups agree — https://html.spec.whatwg.org/multipage/forms.html#labeled-control", () => {
  const labelableNodes = (root: Element) =>
    Array.from(root.querySelectorAll("button, input:not([type=hidden i]), meter, output, select, textarea"), impl);

  const matchesTreeWalk = (root: Element, count: number) => {
    const controls = labelableNodes(root);
    expect(controls).toHaveLength(count);
    const map = labelMapForTree(impl(root));
    for (const control of controls) expect(labelsOf(control)).toEqual(map.get(control) ?? []);
  };

  test("matches a walk of the tree for every labelable element", () => {
    renderIntoDocument(
      '<label>A <input><input></label><label for="x">B <button></button></label><select id="x"></select>' +
        '<label>C <span><textarea></textarea></span></label><label><label for="">D <meter></meter></label></label>' +
        '<label>E <input type="hidden"><output></output></label><label for="y">F</label><label for="y">G</label>' +
        '<label>H <input id="y"></label><input id="y"><label for="z">I <input id="z"></label>',
    );
    matchesTreeWalk(document.body as unknown as Element, 10);
  });

  test("follows for, id and tree changes", () => {
    renderIntoDocument('<div id="box"><input id="p"><button id="q"></button></div><label id="l" for="p">L</label>');
    const body = document.body as unknown as Element;
    matchesTreeWalk(body, 2);
    $("#l").setAttribute("for", "q");
    matchesTreeWalk(body, 2);
    $("#q").setAttribute("id", "p");
    matchesTreeWalk(body, 2);
    $("#box").prepend($("#l"));
    matchesTreeWalk(body, 2);
    $("#l").removeAttribute("for");
    matchesTreeWalk(body, 2);
    $("#box").remove();
    matchesTreeWalk(body, 0);
  });

  test("the map is kept across changes that cannot move a label and rebuilt after those that can: 40 seeds of 120 edits", () => {
    // The map is stamped with the tree and label versions, not the document's: every kind of edit
    // that feeds it has to move one of them, and labelsOf (no cache) is the oracle.
    const mulberry32 = (seed: number) => {
      let a = seed >>> 0;
      return (n: number) => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n) | 0;
      };
    };
    const ids = ["a", "b", "c", "d", ""];
    const controls = ["input", "select", "textarea", "button", "meter", "div"];
    const types = ["text", "hidden", "checkbox", "hidden"];
    let unrelatedEdits = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const random = mulberry32(seed);
      renderIntoDocument("<div></div>");
      const body = document.body as unknown as Element;
      const any = () => {
        const all = body.querySelectorAll("*") as unknown as Element[];
        return all[random(all.length)];
      };
      const history: string[] = [];
      let map = labelMapForTree(impl(body));
      const cacheObservations: { op: number; context: string; before: typeof map; after: typeof map }[] = [];
      for (let step = 0; step < 120; step++) {
        const op = random(14);
        const target = any();
        if (op < 2) {
          const label = document.createElement("label");
          if (random(2) === 0) label.setAttribute("for", ids[random(ids.length)]);
          label.textContent = `L${step}`;
          target.appendChild(label);
          history.push("add label");
        } else if (op < 4) {
          const control = document.createElement(controls[random(controls.length)]);
          if (random(2) === 0) control.setAttribute("id", ids[random(ids.length)]);
          if (random(4) === 0) control.setAttribute("type", types[random(types.length)]);
          target.appendChild(control);
          history.push("add control");
        } else if (op === 4) {
          target.setAttribute("for", ids[random(ids.length)]);
          history.push("for");
        } else if (op === 5) {
          target.setAttribute("id", ids[random(ids.length)]);
          history.push("id");
        } else if (op === 6) {
          target.setAttribute("type", types[random(types.length)]);
          history.push("type");
        } else if (op === 7) {
          if (target.parentNode !== body) target.remove();
          history.push("remove");
        } else if (op === 8) {
          target.removeAttribute(random(2) === 0 ? "for" : "id");
          history.push("remove attribute");
        } else if (op === 9) {
          const other = any();
          if (!target.contains(other) && !other.contains(target) && other.parentNode !== null) {
            other.parentNode.insertBefore(target, other);
          }
          history.push("move");
        } else {
          // Edits that leave every association alone: the map survives them.
          target.setAttribute("value", `v${step}`);
          target.setAttribute("class", `c${step}`);
          target.setAttribute("name", `n${step % 3}`);
          history.push("unrelated");
        }
        const nextMap = labelMapForTree(impl(body));
        const context = `seed ${seed}, step ${step}: ${history.slice(-8).join(", ")}`;
        cacheObservations.push({ op, context, before: map, after: nextMap });
        map = nextMap;
        for (const control of labelableNodes(body)) expect(labelsOf(control), context).toEqual(map.get(control) ?? []);
      }
      expect(history).toHaveLength(120);
      const unrelated = cacheObservations.filter(({ op }) => op >= 10);
      unrelatedEdits += unrelated.length;
      for (const { before, after, context } of unrelated) expect(after, context).toBe(before);
    }
    expect(unrelatedEdits).toBeGreaterThan(0);
  });

  test("a detached tree and a shadow tree resolve for within themselves", () => {
    renderIntoDocument('<input id="x"><div id="host"></div>');
    const detached = document.createElement("div");
    detached.innerHTML = '<label for="x">D</label><input id="x">';
    matchesTreeWalk(detached, 1);
    const shadow = ($("#host") as unknown as { attachShadow(o: object): Element }).attachShadow({ mode: "open" });
    shadow.innerHTML = '<label for="x">S</label><input id="x">';
    matchesTreeWalk(shadow, 1);
    expect(labelsOf(impl($("#x")))).toEqual([]);
  });
});

describe("hidden cache — https://www.w3.org/TR/wai-aria-1.2/#tree_exclusion", () => {
  test("ancestor aria-hidden toggles are observed by descendants", () => {
    renderIntoDocument('<main><section><p><button id="b">x</button></p></section></main>');
    expect(isInaccessible($("#b"))).toBe(false);
    $("section").setAttribute("aria-hidden", "true");
    expect(isInaccessible($("#b"))).toBe(true);
    $("section").setAttribute("aria-hidden", "false");
    expect(isInaccessible($("#b"))).toBe(false);
  });

  test("inherited visibility: hidden and a visible override", () => {
    renderIntoDocument(
      '<div style="visibility:hidden"><span id="s">a</span><span id="v" style="visibility:visible">b</span></div>',
    );
    expect(isInaccessible($("#s"))).toBe(true);
    expect(isInaccessible($("#v"))).toBe(false);
  });

  test("getRoles skips inaccessible elements unless hidden: true", () => {
    renderIntoDocument("<button>a</button><div hidden><button>b</button></div>");
    expect(getRoles(document.body!).button).toHaveLength(1);
    expect(getRoles(document.body!, { hidden: true }).button).toHaveLength(2);
  });
});

describe("Testing Library role filter — https://w3c.github.io/aria/#document-handling_author-errors_roles", () => {
  test("role tokens exclude exactly ASCII whitespace — https://infra.spec.whatwg.org/#ascii-whitespace", () => {
    const el = document.createElement("div");
    for (const space of [" ", "\t", "\n", "\f", "\r", "\v", "\u00a0"]) {
      const role = `a${space}b`;
      el.setAttribute("role", role);
      const valid = space === "\v" || space === "\u00a0";
      for (const fallback of [true, false]) {
        expect(tlRoleMatcher(role, fallback)(impl(el))).toBe(valid);
        expect(tlRoleMatches(impl(el), role, fallback)).toBe(valid);
      }
    }
  });

  test("first token only without queryFallbacks; any token with it", () => {
    renderIntoDocument('<div id="d" role="switch button">x</div>');
    const n = impl($("#d"));
    expect(tlRoleMatches(n, "switch", false)).toBe(true);
    expect(tlRoleMatches(n, "button", false)).toBe(false);
    expect(tlRoleMatches(n, "button", true)).toBe(true);
    expect(tlRoleMatches(n, "butto", true)).toBe(false);
    expect(tlRole(n)).toBe("switch");
  });

  test("an explicit role attribute disables implicit matching (even an empty one)", () => {
    renderIntoDocument('<button id="b" role="">x</button><button id="c">y</button>');
    expect(tlRoleMatches(impl($("#b")), "button", false)).toBe(false);
    expect(tlRoleMatches(impl($("#c")), "button", false)).toBe(true);
    expect(getImplicitRole($("#c"))).toBe("button");
  });

  test("cloning and removing role attributes preserves the null-namespace override", () => {
    renderIntoDocument('<button role="switch">Toggle</button>');
    const copy = $("button").cloneNode(true) as Element;
    const n = impl(copy);
    expect(tlRoleMatches(n, "switch", false)).toBe(true);
    copy.setAttributeNS("urn:test", "test:role", "alert");
    copy.removeAttributeNS("urn:test", "role");
    expect(tlRoleMatches(n, "switch", false)).toBe(true);
    copy.setAttributeNS("urn:test", "test:role", "alert");
    copy.removeAttribute("role");
    expect(tlRoleMatches(n, "alert", false)).toBe(false);
    expect(tlRoleMatches(n, "button", false)).toBe(true);
  });

  test("an element with a role attribute still answers its implicit role", () => {
    renderIntoDocument('<input id="s" role="switch" type="checkbox">');
    expect(tlRoleMatches(impl($("#s")), "switch", false)).toBe(true);
    expect(getImplicitRole($("#s"))).toBe("checkbox");
  });
});

describe("caches across documents — https://dom.spec.whatwg.org/#concept-node-adopt", () => {
  // Two windows build the same initial tree, so per-document mutation counts would line up: a
  // cache stamp taken in one document must never match the other document's version.
  test("a role cached in one document is recomputed after the element moves to another", ({ onTestFinished }) => {
    const first = createWindow();
    onTestFinished(() => first.close());
    const second = createWindow();
    onTestFinished(() => second.close());
    const a = first.document;
    const b = second.document;
    const el = a.createElement("input");
    el.setAttribute("type", "text");
    expect(getImplicitRole(el)).toBe("textbox");
    el.setAttribute("type", "checkbox");
    b.body!.append(el);
    expect(getImplicitRole(el)).toBe("checkbox");
    expect(tlRoleMatches(impl(el), "checkbox", false)).toBe(true);
  });

  test("a name cached in one document is recomputed after the element moves to another", ({ onTestFinished }) => {
    const first = createWindow();
    onTestFinished(() => first.close());
    const second = createWindow();
    onTestFinished(() => second.close());
    const a = first.document;
    const b = second.document;
    const el = a.createElement("button");
    el.setAttribute("aria-label", "Old");
    expect(computeAccessibleName(el)).toBe("Old");
    el.setAttribute("aria-label", "New");
    b.body!.append(el);
    expect(computeAccessibleName(el)).toBe("New");
  });
});

describe("aria-query data helpers — https://www.w3.org/TR/wai-aria-1.2/#role_definitions", () => {
  test("roleSupportsProp mirrors `roles.get(role)?.props[prop] !== undefined`", () => {
    expect(roleSupportsProp("checkbox", "aria-checked")).toBe(true);
    expect(roleSupportsProp("button", "aria-checked")).toBe(false);
    expect(roleSupportsProp("button", "aria-pressed")).toBe(true);
    expect(roleSupportsProp("nope", "aria-pressed")).toBe(false);
  });

  test("superClassRoles walks the superClass chains", () => {
    expect(superClassRoles("checkbox")).toEqual(expect.arrayContaining(["input", "widget", "roletype"]));
  });
});
