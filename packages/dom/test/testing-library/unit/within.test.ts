/**
 * `within(el)` / `getQueriesForElement(el)` with the default queries builds its object from a
 * literal (src/get-queries-for-element.ts `bindDefaultQueries`). It must be what upstream's
 * reduce builds: a fresh object, upstream's keys in upstream's order, a fresh function bound to
 * the element for each, and it must follow changes to the exported `queries` object. The
 * same requirements apply when custom queries extend or replace the defaults.
 *
 * Upstream: https://github.com/testing-library/dom-testing-library/blob/main/src/get-queries-for-element.js
 */
import { afterEach, describe, expect, test } from "vitest";
import * as stock from "@testing-library/dom";
import { getQueriesForElement, queries, within } from "../../../src/testing-library/index.ts";

declare const document: any;

type QueryMap = Record<string, (...args: any[]) => unknown>;

afterEach(() => {
  document.body.innerHTML = "";
});

const custom: QueryMap = {
  queryAllByFoo: (container: any) => Array.from(container.querySelectorAll("[data-foo]")),
  getByFoo: (container: any) => container.querySelector("[data-foo]"),
  whereAmI: (container: unknown) => container,
};

/** A module namespace as Vitest's module runner and Babel's interop hand it over: enumerable getters. */
function namespaceOf(source: QueryMap): QueryMap {
  const namespace = Object.create(null) as QueryMap;
  for (const key of Object.keys(source))
    Object.defineProperty(namespace, key, { enumerable: true, get: () => source[key] });
  return namespace;
}

const CUSTOM_QUERIES: [string, () => QueryMap][] = [
  ["MUI's createRenderer, `{ ...queries, ...customQueries }`", () => ({ ...queries, ...custom })],
  ["a module namespace", () => namespaceOf({ ...queries, ...custom })],
  ["custom queries alone", () => ({ ...custom })],
];

describe("within() — https://github.com/testing-library/dom-testing-library/blob/main/src/get-queries-for-element.js", () => {
  test("has stock Testing Library's keys in its order, and bound functions like its", () => {
    const el = document.createElement("div");
    const ours = within(el);
    const theirs = stock.within(el as never) as Record<string, (...args: unknown[]) => unknown>;
    expect(Object.keys(ours)).toEqual(Object.keys(theirs));
    for (const key of Object.keys(ours)) {
      const fn = (ours as Record<string, (...args: unknown[]) => unknown>)[key]!;
      expect([key, fn.name, fn.length]).toEqual([key, theirs[key]!.name, theirs[key]!.length]);
      expect(Object.getOwnPropertyDescriptor(ours, key)).toMatchObject({
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  });

  test("returns a fresh object and fresh functions on each call, bound to the element", () => {
    document.body.innerHTML = `<p>a</p><section><p>b</p></section>`;
    const section = document.querySelector("section");
    const first = within(section);
    const second = within(section);
    expect(first).not.toBe(second);
    expect(first.getByText).not.toBe(second.getByText);
    expect(first.getByText("b")).toBe(section.firstChild);
    expect(first.queryByText("a")).toBeNull();
  });

  test("follows the exported queries object: a replaced function, and an added or removed key", () => {
    const el = document.createElement("div");
    const q = queries as Record<string, any>;
    const original = q.getByText;
    try {
      q.getByText = (container: unknown, text: string) => ["mock", container, text];
      expect(within(el).getByText("x")).toEqual(["mock", el, "x"]);
    } finally {
      q.getByText = original;
    }
    try {
      q.getByCustom = (container: unknown) => container;
      expect(Object.keys(within(el)).at(-1)).toBe("getByCustom");
      expect(within(el).getByCustom()).toBe(el);
    } finally {
      delete q.getByCustom;
    }
    // Use the last key so restoring it also preserves the original enumeration order.
    const lastKey = "queryByTestId";
    const lastQuery = q[lastKey];
    try {
      delete q[lastKey];
      expect(Object.hasOwn(within(el), lastKey)).toBe(false);
    } finally {
      q[lastKey] = lastQuery;
    }
    const keys = Object.keys(within(el));
    expect(keys).toEqual(Object.keys(queries));
  });

  test("binds custom queries into the supplied initial object", () => {
    const el = document.createElement("div");
    const initial = { existing: 1 } as Record<string, unknown>;
    const out = getQueriesForElement(el, { getByCustom: (c: unknown) => c }, initial as never);
    expect(out).toBe(initial);
    expect(Object.keys(out)).toEqual(["existing", "getByCustom"]);
    expect(out.getByCustom()).toBe(el);
  });
});

describe("getQueriesForElement(el, customQueries) — https://github.com/testing-library/dom-testing-library/blob/main/src/get-queries-for-element.js", () => {
  test.each(CUSTOM_QUERIES)("%s: stock Testing Library's keys in its order, each bound to the element", (_, make) => {
    document.body.innerHTML = `<section><b data-foo>foo</b></section>`;
    const section = document.querySelector("section");
    const source = make();
    const ours = getQueriesForElement(section, source) as QueryMap;
    const theirs = stock.getQueriesForElement(section as never, make() as never) as QueryMap;
    expect(Object.keys(ours)).toEqual(Object.keys(theirs));
    for (const key of Object.keys(ours)) {
      const fn = ours[key]!;
      expect([key, fn.name, fn.length]).toEqual([key, theirs[key]!.name, theirs[key]!.length]);
      expect(fn).not.toBe(source[key]);
    }
    expect([ours.whereAmI!(), ours.getByFoo!()]).toEqual([section, section.firstChild]);
  });

  test("an overridden default and an extra query are bound once, in key order", () => {
    const el = document.createElement("div");
    const reads: string[] = [];
    const extended = {
      ...queries,
      get getByRole() {
        reads.push("role");
        return (container: unknown) => container;
      },
      get getCustom() {
        reads.push("custom");
        return (container: unknown) => container;
      },
    };
    const result = getQueriesForElement(el, extended);
    expect(reads).toEqual(["role", "custom"]);
    expect(result.getByRole()).toBe(el);
    expect(result.getCustom()).toBe(el);
    expect(Object.keys(result)).toEqual(Object.keys(extended));
  });

  test("a query named __proto__ stays an own property after the default queries", () => {
    const el = document.createElement("div");
    const result = getQueriesForElement(el, { ...queries, ["__proto__"]: (container: unknown) => container });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, "__proto__")).toBe(true);
    expect(result["__proto__"]()).toBe(el);
  });

  test("reads each query off a namespace's getter once, as stock does", () => {
    const reads = (bind: (source: QueryMap) => unknown) => {
      const counts: Record<string, number> = {};
      const source = Object.create(null) as QueryMap;
      for (const key of Object.keys(custom)) {
        Object.defineProperty(source, key, {
          enumerable: true,
          get: () => ((counts[key] = (counts[key] ?? 0) + 1), custom[key]),
        });
      }
      bind(source);
      return counts;
    };
    const el = document.createElement("div");
    expect(reads((source) => getQueriesForElement(el, source))).toEqual(
      reads((source) => stock.getQueriesForElement(el as never, source as never)),
    );
  });

  test("reads the queries object on every call: a query replaced on it is the one bound next", () => {
    const el = document.createElement("div");
    const source: QueryMap = { ...queries, ...custom };
    expect(getQueriesForElement(el, source).whereAmI()).toBe(el);
    source.whereAmI = (container: any) => `replaced, in a ${container.localName}`;
    expect(getQueriesForElement(el, source).whereAmI()).toBe("replaced, in a div");
  });
});
