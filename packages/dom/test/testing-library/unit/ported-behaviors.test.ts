/**
 * Testing Library compatibility checks for event data transfer, prettyDOM truncation,
 * accessible-name matching, and query suggestions.
 * Event data transfer — https://github.com/testing-library/dom-testing-library/blob/main/src/events.js
 * prettyDOM — https://github.com/testing-library/dom-testing-library/blob/main/src/pretty-dom.js
 * ByRole name — https://testing-library.com/docs/queries/byrole/#api
 * Pseudo-elements — https://testing-library.com/docs/dom-testing-library/api-configuration/#computedstylesupportspseudoelements
 * Query suggestions — https://testing-library.com/docs/dom-testing-library/api-configuration/#throwsuggestions-experimental
 */
import { describe, expect, test } from "vitest";
import { nodeCache } from "@ctrl/dom/internal";
import { isInaccessible } from "@ctrl/dom/testing-library";
import { implOf } from "../../../src/testing-library/helpers.ts";
import {
  buildQueries,
  configure,
  createEvent,
  getConfig,
  getSuggestedQuery,
  prettyDOM,
  within,
} from "../../../src/testing-library/index.ts";

describe("event data transfer — https://github.com/testing-library/dom-testing-library/blob/main/src/events.js", () => {
  test("copies a non-enumerable item onto a new DataTransfer", () => {
    const dataTransfer = new DataTransfer();
    const item = { kind: "string", type: "text/plain" };
    Object.defineProperty(dataTransfer, "items", { value: [item], enumerable: false });

    const event = createEvent.drop(document.createElement("div"), { dataTransfer });
    expect(event.dataTransfer).toBeInstanceOf(DataTransfer);
    expect(event.dataTransfer).not.toBe(dataTransfer);
    expect(Object.getOwnPropertyDescriptor(event.dataTransfer, "items")?.enumerable).toBe(false);
    expect(event.dataTransfer.items[0]).toBe(item);
  });
});

test("isInaccessible can be passed directly to Array.filter", () => {
  const container = document.createElement("div");
  container.innerHTML = '<button>Visible</button><button aria-hidden="true">Hidden</button>';
  expect(Array.from(container.children).filter(isInaccessible)).toEqual([container.lastElementChild]);
});

describe("prettyDOM truncation — https://github.com/testing-library/dom-testing-library/blob/main/src/pretty-dom.js", () => {
  test("a zero limit produces an empty string", () => {
    const container = document.createElement("div");
    container.textContent = "Hello World!";
    expect(prettyDOM(container, 0)).toBe("");
  });
});

describe("ByRole API — https://testing-library.com/docs/queries/byrole/#api", () => {
  test("icon button queries populate the name cache and follow stylesheet edits", () => {
    const root = document.createElement("section");
    root.innerHTML = '<style></style><button title="Fallback"><svg><path></path></svg><span>Edit</span></button>';
    document.body.append(root);
    try {
      const button = root.querySelector("button")!;
      const sheet = root.querySelector("style")!.sheet!;
      const { getByRole } = within(root);
      expect(getByRole("button", { name: "Edit" })).toBe(button);
      expect(nodeCache(implOf(button)).name).toBe("Edit");
      sheet.insertRule("button span { display: none }", 0);
      expect(getByRole("button", { name: "Fallback" })).toBe(button);
      sheet.deleteRule(0);
      expect(getByRole("button", { name: /Edit/ })).toBe(button);
    } finally {
      root.remove();
    }
  });

  test("checked reads a custom control's live properties before its ARIA attribute", () => {
    const container = document.createElement("div");
    const checkbox = Object.assign(document.createElement("custom-checkbox"), { checked: true, indeterminate: false });
    checkbox.setAttribute("role", "checkbox");
    checkbox.setAttribute("aria-checked", "false");
    container.append(checkbox);
    const { queryByRole } = within(container);
    expect(queryByRole("checkbox", { checked: true })).toBe(checkbox);
    checkbox.indeterminate = true;
    expect(queryByRole("checkbox", { checked: true })).toBeNull();
    expect(queryByRole("checkbox", { checked: false })).toBeNull();
  });

  test("role and display-value queries read an option's observable selected property", () => {
    const container = document.createElement("div");
    container.innerHTML = "<select multiple><option>Choice</option></select>";
    const option = container.querySelector("option")!;
    Object.defineProperty(option, "selected", { get: () => true });
    expect(within(container).queryByRole("option", { selected: true })).toBe(option);
    expect(within(container).queryByDisplayValue("Choice")).toBe(option.parentElement);
  });

  test("matches a string accessible name with the same case only", () => {
    const container = document.createElement("div");
    container.innerHTML = "<h1>Sign <em>up</em></h1>";
    const { queryByRole } = within(container);
    expect(queryByRole("heading", { name: "Sign up" })).toBe(container.firstElementChild);
    expect(queryByRole("heading", { name: "sign up" })).toBeNull();
  });
});

test("repeated queries use current text, test IDs, tree order and normalization", () => {
  const root = document.createElement("section");
  root.innerHTML = '<i data-testid=" A "> A </i><i data-testid="A">A</i><script>A</script>';
  const q = within(root);
  const first = root.firstElementChild!;
  const second = first.nextElementSibling!;
  for (let i = 0; i < 3; i++) {
    expect(q.queryAllByText("A")).toEqual([first, second]);
    expect(q.queryAllByTestId("A")).toEqual([first, second]);
  }
  expect(q.getByText(" A ", { trim: false })).toBe(first);
  expect(q.getByTestId(" A ", { trim: false })).toBe(first);
  expect(q.queryAllByText("a", { exact: false })).toEqual([first, second]);
  expect(q.queryAllByText("A", { ignore: false })).toHaveLength(3);
  expect(q.getByText("A", { normalizer: (s: string) => s })).toBe(second);
  first.firstChild!.nodeValue = "B";
  expect(q.getByText("B")).toBe(first);
  expect(q.getByText("A")).toBe(second);
  first.setAttribute("data-testid", "B");
  expect(q.getByTestId("B")).toBe(first);
  expect(q.getByTestId("A")).toBe(second);
  first.remove();
  expect(q.queryByText("B")).toBeNull();
  expect(q.queryByTestId("B")).toBeNull();
});

test("filtered text queries keep the root and detached matches in order", () => {
  const root = document.createElement("section");
  root.innerHTML = "Root<button>First</button><script>Ignored</script><button>Last</button>";
  const [first, script, last] = root.children;
  const result = within(root).queryAllByText(
    (text: string) => {
      if (text === "Root") last.remove();
      return true;
    },
    { selector: "section, button, script" },
  );
  expect(result).toEqual([root, first, last]);
  expect(within(root).queryAllByText("Ignored", { selector: "script", ignore: false })).toEqual([script]);
});

test("custom ignore selectors run before text matchers can change later candidates", () => {
  const root = document.createElement("section");
  root.innerHTML = "<button>First</button><button hidden>Ignored</button><button>Last</button>";
  const [first, ignored, last] = root.children;
  const result = within(root).queryAllByText(
    (text: string) => {
      if (text === "First") {
        ignored.removeAttribute("hidden");
        last.setAttribute("hidden", "");
      }
      return true;
    },
    { selector: "button", ignore: "[hidden]" },
  );
  expect(result).toEqual([first, last]);
});

test("query buffers keep duplicate matches in order and drop stale values when refilled", () => {
  const root = document.createElement("section");
  const padded = "\uFEFFRed\t  apple\u00a0";
  root.innerHTML = `<label data-testid="${padded}">${padded}<input></label>
    <label data-testid="Red apple">Red apple<input></label>`;
  const q = within(root);
  const [first, last] = root.children;
  for (let i = 0; i < 3; i++) {
    expect(q.queryAllByText("Red apple")).toEqual([first, last]);
    expect(q.queryAllByTestId("Red apple")).toEqual([first, last]);
    expect(q.queryAllByLabelText("Red apple")).toEqual([first.firstElementChild, last.firstElementChild]);
  }
  expect(q.getByText(" Red apple ", { trim: false })).toBe(first);
  expect(q.getByTestId("Red\t  apple", { collapseWhitespace: false })).toBe(first);
  expect(q.queryAllByLabelText("RED", { exact: false })).toHaveLength(2);
  expect(q.getByLabelText("Red apple", { normalizer: (s: string) => s })).toBe(last.firstElementChild);
  expect(q.queryByText("Missing apple")).toBeNull();

  first.firstChild!.nodeValue = "Pear";
  first.setAttribute("data-testid", "Pear");
  expect(q.getByText("Pear")).toBe(first);
  expect(q.getByTestId("Pear")).toBe(first);
  expect(q.getByLabelText("Pear")).toBe(first.firstElementChild);
  expect(q.getByText("Red apple")).toBe(last);
  expect(q.getByTestId("Red apple")).toBe(last);
  expect(q.getByLabelText("Red apple")).toBe(last.firstElementChild);
  first.firstChild!.nodeValue = "";
  first.removeAttribute("data-testid");
  expect(q.getByText("Red apple")).toBe(last);
  expect(q.getByTestId("Red apple")).toBe(last);
  expect(q.getByLabelText("Red apple")).toBe(last.firstElementChild);
  expect(q.queryByText("Pear")).toBeNull();
  expect(q.queryByTestId("Pear")).toBeNull();
  expect(q.queryByLabelText("Pear")).toBeNull();
});

test("repeated label queries follow external labels and fall back for compound associations and live values", () => {
  const root = document.createElement("section");
  root.innerHTML = '<label for="a">City</label><div><input id="a"><input id="b"></div>';
  const label = root.firstElementChild!;
  const fields = root.lastElementChild!;
  const [a, b] = fields.children;
  const q = within(fields);
  for (let i = 0; i < 4; i++) expect(q.getByLabelText("City")).toBe(a);
  label.setAttribute("for", "b");
  for (let i = 0; i < 4; i++) expect(q.getByLabelText("City")).toBe(b);
  fields.insertAdjacentHTML("beforeend", '<label for="b">Name</label>');
  for (let i = 0; i < 4; i++) expect(q.getByLabelText("City Name")).toBe(b);
  fields.innerHTML = '<label for="b">Name<input></label><input id="b"><button aria-label="Name"></button>';
  const [wrapped, target, button] = fields.querySelectorAll("input,button");
  for (let i = 0; i < 4; i++) expect(q.queryAllByLabelText("Name")).toEqual([wrapped, target, button]);
  fields.innerHTML = '<span id="title"></span><input aria-labelledby="title">';
  let count = 0;
  Object.defineProperty(fields.firstElementChild!, "value", { get: () => String(++count) });
  for (let i = 1; i <= 5; i++) expect(q.getByLabelText(String(i))).toBe(fields.lastElementChild);
  expect(count).toBe(5);
});

test("label, placeholder, alt and test ID buffers remain independent and keep native labels before aria-label", () => {
  const root = document.createElement("div");
  root.innerHTML = `<button aria-label="Name"></button><label>Name<input placeholder="Name" aria-label="Name"></label>
    <img alt="Name"><div data-testid="Name"></div><div alt="Name"></div>`;
  const [button, input, image, div] = root.querySelectorAll("button,input,img,[data-testid]");
  const q = within(root);
  function checkQueries(text: string) {
    for (let i = 0; i < 4; i++) {
      expect(q.queryAllByLabelText("Name")).toEqual([input, button]);
      expect(q.getByPlaceholderText(text)).toBe(input);
      expect(q.getByAltText(text)).toBe(image);
      expect(q.getByTestId(text)).toBe(div);
    }
  }
  checkQueries("Name");
  input.setAttribute("placeholder", "City");
  image.setAttribute("alt", "City");
  div.setAttribute("data-testid", "City");
  checkQueries("City");
});

test("a reentrant button getter never reads a partially collected text buffer", () => {
  const root = document.createElement("section");
  root.innerHTML = "<b>Before</b><input type=submit><i>After</i>";
  const q = within(root);
  const input = root.querySelector("input")!;
  let nested = false;
  Object.defineProperty(input, "value", {
    get() {
      if (!nested) {
        nested = true;
        expect(q.getByText("After")).toBe(root.lastChild);
        nested = false;
      }
      return "Submit";
    },
  });
  for (let i = 0; i < 4; i++) expect(q.getByText("Submit")).toBe(input);
});

test("custom queries forward extra arguments to matching and both error callbacks", () => {
  const root = document.createElement("div");
  root.innerHTML = "<i></i><i></i>";
  const [query, getAll, get] = buildQueries(
    (container, tag, start, end) => Array.from(container.querySelectorAll(tag)).slice(start, end),
    (_, tag, start, end) => `multiple ${tag} at ${start}-${end}`,
    (_, tag, start, end) => `missing ${tag} at ${start}-${end}`,
  );
  expect(query(root, "i", 2, 3)).toBeNull();
  expect(get(root, "i", 1, 2)).toBe(root.lastChild);
  expect(() => getAll(root, "i", 2, 3)).toThrow("missing i at 2-3");
  expect(() => get(root, "i", 0, 2)).toThrow("multiple i at 0-2");
});

test("an ignored element without a suggested query is still returned", () => {
  const root = document.createElement("section");
  root.innerHTML = '<script data-testid="code"></script>';
  expect(within(root).getAllByTestId("code", { suggest: true })).toEqual([root.firstChild]);
});

test("repeated text queries still read button input values on every call", () => {
  const root = document.createElement("section");
  root.innerHTML = '<input type="submit">';
  const input = root.firstElementChild!;
  let count = 0;
  Object.defineProperty(input, "value", { get: () => String(++count) });
  const q = within(root);
  for (let i = 1; i <= 4; i++) expect(q.getByText(String(i))).toBe(input);
  expect(count).toBe(4);
});

test("a wrapping label calls the matcher twice but returns its control once", () => {
  const container = document.createElement("div");
  container.innerHTML = "<label>City<input /></label>";
  const input = container.querySelector("input")!;
  const seen: unknown[] = [];
  const { queryAllByLabelText } = within(container);
  expect(
    queryAllByLabelText((_text: string, node: unknown) => {
      seen.push(node);
      return true;
    }),
  ).toEqual([input]);
  expect(seen).toEqual([input, input]);
  let calls = 0;
  expect(queryAllByLabelText(() => ++calls === 2)).toEqual([input]);
});

test("detached labels use the first matching ID, including the root", () => {
  const root = document.createElement("div");
  root.id = "city";
  root.innerHTML = '<label for="city">City</label><input id="city"><input id="city">';
  const { queryByLabelText } = within(root);
  expect(queryByLabelText("City")).toBeNull();
  root.removeAttribute("id");
  expect(queryByLabelText("City")).toBe(root.querySelector("input"));
});

test("ByTitle reads SVG title text from mixed-case elements matched by the title attribute", () => {
  const container = document.createElement("div");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "SVG");
  const title = document.createElementNS(svg.namespaceURI, "TITLE");
  title.setAttribute("title", "fallback");
  title.textContent = "Chart";
  svg.append(title);
  container.append(svg);
  expect(within(container).queryByTitle("Chart")).toBe(title);
  title.removeAttribute("title");
  expect(within(container).queryByTitle("Chart")).toBeNull();
});

describe("computedStyleSupportsPseudoElements — https://testing-library.com/docs/dom-testing-library/api-configuration/#computedstylesupportspseudoelements", () => {
  test("the computed-style setting includes both pseudo-elements in the accessible name", () => {
    const { computedStyleSupportsPseudoElements } = getConfig();
    const container = document.createElement("div");
    container.innerHTML = `
      <style>
        button::before { content: "Before "; }
        button::after { content: " After"; }
      </style>
      <button>Submit</button>
    `;
    document.body.append(container);
    try {
      const { queryByRole } = within(container);
      const button = container.querySelector("button");

      configure({ computedStyleSupportsPseudoElements: true });
      expect(queryByRole("button", { name: "Before Submit After" })).toBe(button);
      expect(queryByRole("button", { name: "Submit" })).toBeNull();

      configure({ computedStyleSupportsPseudoElements: false });
      expect(queryByRole("button", { name: "Submit" })).toBe(button);
      expect(queryByRole("button", { name: "Before Submit After" })).toBeNull();
    } finally {
      configure({ computedStyleSupportsPseudoElements });
      container.remove();
    }
  });
});

describe("query suggestions — https://testing-library.com/docs/dom-testing-library/api-configuration/#throwsuggestions-experimental", () => {
  test("getAllByTestId returns both matches when only one has a better query", () => {
    const { throwSuggestions } = getConfig();
    const container = document.createElement("div");
    container.innerHTML = '<input data-testid="foo"><span data-testid="foo"></span>';
    try {
      configure({ throwSuggestions: true });
      expect(within(container).getAllByTestId("foo")).toEqual([...container.children]);
    } finally {
      configure({ throwSuggestions });
    }
  });

  test("the suggested label regex includes all aria-labelledby references in order", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <input id="first-label" value="First">
      <input id="second-label" value="Second">
      <label id="third-label">Third</label>
      <input aria-labelledby="first-label second-label third-label">
    `;
    document.body.append(container);
    try {
      const element = container.querySelector("[aria-labelledby]");
      expect(getSuggestedQuery(element, "get", "LabelText")?.queryArgs).toStrictEqual([/first second third/i]);
    } finally {
      container.remove();
    }
  });
});
