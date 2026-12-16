/**
 * Differential tests of *ByRole with a `name` on elements that carry a `hidden` attribute.
 *
 * Two notions of hidden meet in a role query, and they disagree outside HTML:
 * - Testing Library's isInaccessible excludes an element when `element.hidden === true`, a
 *   property only HTML elements have, so an SVG or MathML element with a `hidden` attribute stays
 *   a candidate.
 * - The accessible name computation (step 2A, as dom-accessibility-api implements it) gives ""
 *   to any element that has a `hidden` attribute, whatever its namespace.
 * @ctrl/dom/testing-library reads the name of a one-text-child element without the full
 * computation once the element is known to be accessible (packages/aria/src/accname.ts
 * `fastLeafTextName`, `fastVisibleContentNameImpl`), so "accessible" must not be taken to mean
 * "step 2A does not apply".
 *
 * Spec of record: stock @testing-library/dom@10.4.2 on jsdom.
 *   isInaccessible — https://github.com/testing-library/dom-testing-library/blob/v10.4.1/src/role-helpers.js
 *   Accessible Name and Description Computation 1.2, step 2A — https://w3c.github.io/accname/#step2A
 *   dom-accessibility-api isHidden — https://github.com/eps1lon/dom-accessibility-api/blob/main/sources/accessible-name-and-description.ts
 *   HTML §6.1 The hidden attribute — https://html.spec.whatwg.org/#the-hidden-attribute
 */

import { describe, expect, test } from "vitest";
import { JSDOM } from "jsdom";
import * as stock from "@testing-library/dom";
import * as ours from "../../../src/testing-library/index.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */

type Lib = typeof stock;

function jsdomContainer(html: string): any {
  return new JSDOM(
    `<!doctype html><html><body><div id="root">${html}</div></body></html>`,
  ).window.document.getElementById("root");
}

function ctrlDomContainer(html: string): any {
  document.body.innerHTML = `<div id="root">${html}</div>`;
  return document.getElementById("root");
}

/** How many elements each form of the query finds: [buttons, links] per set of options. */
function counts(lib: Lib, container: any): Record<string, number[]> {
  const count = (options?: Record<string, unknown>) => [
    lib.queryAllByRole(container, "button", options as never).length,
    lib.queryAllByRole(container, "link", options as never).length,
  ];
  return {
    "no name": count(),
    "name string": count({ name: "Go" }),
    "name RegExp": count({ name: /Go/ }),
    "name function": count({ name: (name: string) => name === "Go" }),
    "hidden: true with a name": count({ hidden: true, name: "Go" }),
  };
}

const MARKUP: Array<[name: string, html: string]> = [
  ["an SVG element with hidden and an explicit role", `<svg><text role="button" hidden>Go</text></svg>`],
  ["an SVG link with hidden", `<svg><a href="#" hidden>Go</a></svg>`],
  ["a MathML element with hidden", `<math><mi role="button" hidden>Go</mi></math>`],
  ["an HTML element with hidden", `<div role="button" hidden>Go</div>`],
  ["an HTML element with hidden=until-found", `<div role="button" hidden="until-found">Go</div>`],
  ["an HTML element with hidden that is displayed", `<div role="button" style="display: block" hidden>Go</div>`],
  ["a button inside an HTML element with hidden", `<section hidden><button>Go</button></section>`],
  ["an SVG element inside an SVG element with hidden", `<svg><g hidden><text role="button">Go</text></g></svg>`],
  ["an SVG element inside aria-hidden", `<svg><g aria-hidden="true"><text role="button">Go</text></g></svg>`],
  [
    "an SVG element with aria-hidden=false and hidden",
    `<svg><text role="button" aria-hidden="false" hidden>Go</text></svg>`,
  ],
  ["nothing hidden", `<svg><text role="button">Go</text><a href="#">Go</a></svg><button>Go</button>`],
];

describe("the name of an element with a hidden attribute — https://w3c.github.io/accname/#step2A", () => {
  test.each(MARKUP)("%s: *ByRole finds what stock finds, with and without a name", (_name, html) => {
    expect(counts(ours as unknown as Lib, ctrlDomContainer(html))).toEqual(counts(stock, jsdomContainer(html)));
  });

  test("a matching leaf name still requires visibility and a matching description", () => {
    const html = `<button hidden aria-describedby="a">Go</button>
      <button aria-describedby="b">Go</button><button id="match" aria-describedby="a">Go</button>
      <span id="a">Next page</span><span id="b">Previous page</span>`;
    const options = { name: "Go", description: "Next page" };
    const expected = stock.getByRole(jsdomContainer(html), "button", options);
    expect(ours.getByRole(ctrlDomContainer(html), "button", options).id).toBe(expected.id);
  });

  test("a name that matched nothing is not remembered: the same element then answers to the empty name", () => {
    const container = ctrlDomContainer(`<svg><text role="button" hidden>Go</text></svg>`);
    const found = [
      ours.queryAllByRole(container, "button", { name: "Go" }).length,
      ours.queryAllByRole(container, "button", { name: "" }).length,
      ours.queryAllByRole(container, "button", { name: "Go" }).length,
    ];
    expect(found).toEqual([0, 1, 0]);
  });

  test("step 2A: an accessible SVG element with a hidden attribute has no name, so no name matches it", () => {
    const container = ctrlDomContainer(`<svg><text role="button" hidden>Go</text></svg>`);
    expect(ours.queryAllByRole(container, "button")).toHaveLength(1);
    expect(ours.queryAllByRole(container, "button", { name: "Go" })).toEqual([]);
    expect(ours.queryAllByRole(container, "button", { name: /Go/ })).toEqual([]);
    expect(ours.queryAllByRole(container, "button", { name: "" })).toHaveLength(1);
  });
});

const SLIDERS = `<section hidden><div role="slider" aria-valuetext="x">in a hidden section</div></section>
<div aria-hidden="true"><div role="slider" aria-valuetext="x">in an aria-hidden div</div></div>
<div role="slider" aria-valuetext="x">visible</div>`;

describe("the state filters run before the hidden filter — https://github.com/testing-library/dom-testing-library/blob/v10.4.1/src/queries/role.ts", () => {
  // Upstream filters by role, then by state (value.text among them), then by name, and by
  // accessibility last, so a value.text matcher sees the candidates inside hidden containers too.
  test.each([
    ["stock on jsdom", stock, jsdomContainer],
    ["@ctrl/dom", ours as unknown as Lib, ctrlDomContainer],
  ])(
    "%s: a value.text function is called for every slider, hidden or not, and the visible one is found",
    (_name, lib, container) => {
      const seen: string[] = [];
      const text = (valueText: string, element: any) => seen.push(element.textContent) > 0 && valueText === "x";
      const found = lib.queryAllByRole(container(SLIDERS), "slider", { value: { text } } as never);
      expect(found.map((el: any) => el.textContent)).toEqual(["visible"]);
      expect(seen).toEqual(["in a hidden section", "in an aria-hidden div", "visible"]);
    },
  );

  test.each([
    ["stock on jsdom", stock, jsdomContainer],
    ["@ctrl/dom", ours as unknown as Lib, ctrlDomContainer],
  ])(
    "%s: a sticky RegExp as value.text is advanced by a hidden slider, so the visible one after it does not match",
    (_name, lib, container) => {
      const text = /x/y;
      const found = lib.queryAllByRole(container(SLIDERS.replace(/<div aria-hidden.*\n/, "")), "slider", {
        value: { text },
      } as never);
      expect([found.length, text.lastIndex]).toEqual([0, 0]);
    },
  );
});
