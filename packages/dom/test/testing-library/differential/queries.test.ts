/**
 * Differential tests: @ctrl/dom/testing-library on @ctrl/dom vs stock @testing-library/dom@10.4.2
 * on jsdom. Every scenario renders the same markup into both DOMs, runs the same calls on
 * both libraries and compares the observable results: matched elements (by outerHTML), thrown
 * error names/messages (including the prettyDOM dump inside them), printed output.
 *
 * Spec of record: the stock library's behavior (https://github.com/testing-library/dom-testing-library).
 */

import { describe, expect, test, vi } from "vitest";
import { JSDOM } from "jsdom";
import * as stock from "@testing-library/dom";
import * as ours from "../../../src/testing-library/index.ts";

type Lib = typeof stock;

interface Scenario {
  name: string;
  html: string;
  run: (lib: Lib, container: any) => unknown;
}

function jsdomContainer(html: string): any {
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div id="root">${html}</div></body></html>`);
  return dom.window.document.getElementById("root");
}

function ctrlDomContainer(html: string): any {
  document.body.innerHTML = `<div id="root">${html}</div>`;
  return document.getElementById("root");
}

function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object" && typeof (value as any).nodeType === "number") {
    const node = value as any;
    return node.nodeType === 1 ? `<el> ${node.outerHTML}` : `<node ${node.nodeType}> ${node.textContent}`;
  }
  if (typeof value === "object" && typeof (value as any).toString === "function" && "queryMethod" in (value as any)) {
    const s = value as any;
    return {
      queryName: s.queryName,
      queryMethod: s.queryMethod,
      variant: s.variant,
      warning: s.warning,
      string: s.toString(),
    };
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as object)) out[k] = normalize(v);
    return out;
  }
  return value;
}

function outcome(lib: Lib, container: any, run: Scenario["run"]): unknown {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const result = run(lib, container);
    return {
      result: normalize(result),
      logs: log.mock.calls.map((c) => c.join(" ")),
      warnings: warn.mock.calls.slice(),
    };
  } catch (e: any) {
    return {
      error: { name: e?.name, message: e?.message },
      logs: log.mock.calls.map((c) => c.join(" ")),
      warnings: warn.mock.calls.slice(),
    };
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
}

function differential(scenarios: Scenario[]): void {
  for (const s of scenarios) {
    test(s.name, () => {
      const expected = outcome(stock, jsdomContainer(s.html), s.run);
      const actual = outcome(ours as unknown as Lib, ctrlDomContainer(s.html), s.run);
      expect(actual).toEqual(expected);
    });
  }
}

const FORM = `
  <form aria-label="Sign up">
    <h1>Create account</h1>
    <label for="first">First name</label><input id="first" placeholder="Jane" />
    <label>Last name <input id="last" value="Doe" /></label>
    <span id="email-label">Email</span><input aria-labelledby="email-label" type="email" />
    <input aria-label="Phone" type="tel" />
    <label for="terms"><input type="checkbox" id="terms" checked /> I agree</label>
    <select aria-label="Country"><option>Norway</option><option selected>Sweden</option></select>
    <textarea title="Bio">Hello there</textarea>
    <img src="a.png" alt="Avatar" />
    <button type="submit" data-testid="submit">Create</button>
    <button type="button" disabled>Cancel</button>
    <div role="alert" hidden>Hidden alert</div>
    <div aria-hidden="true"><button>Ghost</button></div>
    <a href="/x">Home link</a>
    <ul><li>One</li><li>Two</li></ul>
    <!-- a comment -->
    <script>var x = "<b>";</script>
    <style>.a { color: red }</style>
  </form>
`;

describe("ByText — https://github.com/testing-library/dom-testing-library/blob/main/src/queries/text.ts", () => {
  differential([
    { name: "exact match", html: FORM, run: (l, c) => l.getByText(c, "Home link") },
    {
      name: "queries a Document container with and without a selector",
      html: "<p>hello</p>",
      run: (l, c) => [
        l.queryAllByText(c.ownerDocument, "hello"),
        l.queryAllByText(c.ownerDocument, "not here"),
        l.queryAllByText(c.ownerDocument, "hello", { selector: "span" }),
      ],
    },
    { name: "regex, multiple", html: FORM, run: (l, c) => l.getAllByText(c, /o/) },
    { name: "fuzzy", html: FORM, run: (l, c) => l.getAllByText(c, "ONE", { exact: false }) },
    // `{ exact = true }` defaults only undefined: null is falsy, so the match is fuzzy.
    { name: "exact: null is fuzzy", html: FORM, run: (l, c) => l.queryAllByText(c, "ONE", { exact: null as any }) },
    {
      name: "exact: null is fuzzy (by attribute)",
      html: FORM,
      run: (l, c) => l.queryAllByPlaceholderText(c, "jan", { exact: null as any }),
    },
    {
      name: "exact: null is fuzzy (by label)",
      html: FORM,
      run: (l, c) => l.queryAllByLabelText(c, "first", { exact: null as any }),
    },
    {
      name: "function matcher",
      html: FORM,
      run: (l, c) => l.queryAllByText(c, (content, el) => el?.tagName === "LI" && content.length > 2),
    },
    {
      name: "scopes the selector and snapshots eligible elements before matching",
      html: "<p>first</p><p>second</p><p hidden>third</p><section><p>nested</p></section>",
      run: (l, c) => {
        const options = { selector: ":scope > p", ignore: "[hidden]" };
        const matched = l.queryAllByText(
          c,
          (text, node) => {
            if (text === "first") {
              node!.remove();
              c.firstElementChild.hidden = true;
              c.children[1].hidden = false;
              c.appendChild(c.ownerDocument.createElement("p")).textContent = "new";
            }
            return true;
          },
          options,
        );
        return [matched, l.queryAllByText(c, /./, options)];
      },
    },
    {
      name: "a container without a callable matches still searches its descendants",
      html: "Hello<span>Hello</span>",
      run: (l, c) => {
        Object.defineProperty(c, "matches", { value: undefined });
        return [l.queryAllByText(c, "Hello"), l.queryAllByText(c, "Hello", { selector: "span" })];
      },
    },
    { name: "selector", html: FORM, run: (l, c) => l.getAllByText(c, /./, { selector: "li" }) },
    {
      name: "ignore false includes script",
      html: FORM,
      run: (l, c) => l.queryAllByText(c, /var x/, { ignore: false }),
    },
    { name: "default ignore skips script", html: FORM, run: (l, c) => l.queryAllByText(c, /var x/) },
    { name: "missing (error + DOM dump)", html: FORM, run: (l, c) => l.getByText(c, "Nope") },
    { name: "missing normalized", html: FORM, run: (l, c) => l.getByText(c, "  Nope   here ") },
    { name: "multiple error", html: FORM, run: (l, c) => l.getByText(c, /o/i) },
    {
      name: "button inputs use value",
      html: `<input type="submit" value="Send"><input type="BUTTON" value="Go">`,
      run: (l, c) => l.getAllByText(c, /Send|Go/),
    },
    { name: "container itself matches", html: "x", run: (l, c) => l.getAllByText(c.firstChild ? c : c, "x") },
    { name: "whitespace normalization", html: "<p>  a \n\t b  </p>", run: (l, c) => l.getByText(c, "a b") },
    {
      name: "no collapse",
      html: "<p>a  b</p>",
      run: (l, c) => l.queryByText(c, "a  b", { collapseWhitespace: false }),
    },
  ]);
});

describe("ByLabelText", () => {
  differential([
    {
      name: "label associations follow retargeting, input type changes, and removal between queries",
      html: `<label for="a">Name</label><input id="a"><input id="b">`,
      run: (l, c) => {
        const snapshots: string[][] = [];
        const read = () => snapshots.push(l.queryAllByLabelText(c, "Name").map((node) => node.id));
        read();
        c.querySelector("label").htmlFor = "b";
        read();
        c.querySelector("#b").type = "hidden";
        read();
        c.querySelector("#b").type = "text";
        read();
        c.querySelector("label").remove();
        read();
        return snapshots;
      },
    },
    {
      name: "single-label matching preserves custom matcher and normalizer calls",
      html: `<label> One <input id="a"></label><label for="b"></label><input id="b"><span id="title">Two</span><input id="c" aria-labelledby="title">`,
      run: (l, c) => {
        const calls: unknown[] = [];
        const found = l.queryAllByLabelText(
          c,
          (text, node) => {
            calls.push([text, node?.id]);
            return text === "One";
          },
          {
            normalizer: (text) => {
              calls.push(text);
              return text.trim();
            },
          },
        );
        return { calls, found };
      },
    },
    {
      name: "multi-label matching preserves control, combined and partial matcher calls in order",
      html: `<label>One<input id="a"></label><label for="a">Two</label><label for="a"></label><label for="a">Three</label>
        <input id="b" aria-labelledby="first missing last"><span id="first">First</span><span id="last">Last</span>`,
      run: (l, c) => {
        const calls: unknown[] = [];
        const found = l.queryAllByLabelText(c, (text, node) => {
          calls.push([text, node?.id]);
          return text === "One Three" || text === "First Last";
        });
        return { calls, found };
      },
    },
    {
      name: "aria-labelledby content preserves join's string coercion",
      html: `<span id="title">Fallback</span><input aria-labelledby="title">`,
      run: (l, c) => {
        c.querySelector("span").value = 7;
        return l.getByLabelText(c, "7");
      },
    },
    { name: "for/id", html: FORM, run: (l, c) => l.getByLabelText(c, "First name") },
    { name: "wrapping label", html: FORM, run: (l, c) => l.getByLabelText(c, "Last name") },
    { name: "aria-labelledby", html: FORM, run: (l, c) => l.getByLabelText(c, "Email") },
    {
      name: "aria-labelledby resolves the first matching descendant of a connected or detached container",
      html: '<span id="title">Outside</span><section id="scope"><b id="title">First</b><b id="title">Second</b><input aria-labelledby="title"><input aria-labelledby="scope"></section>',
      run: (l, c) => {
        const scope = c.querySelector("section");
        const names = () => {
          const seen: string[] = [];
          l.queryAllByLabelText(scope, (name) => {
            seen.push(name);
            return false;
          });
          return seen;
        };
        const connected = names();
        scope.firstChild.remove();
        c.firstChild.remove();
        const unique = names();
        scope.remove();
        return [connected, unique, names()];
      },
    },
    {
      name: "aria-labelledby in a shadow root resolves its own label when the document shares the id",
      html: '<span id="title">Outside</span><div></div>',
      run: (l, c) => {
        const shadow = c.querySelector("div").attachShadow({ mode: "open" });
        shadow.innerHTML = '<span id="title">Inside</span><input aria-labelledby="title">';
        return [l.queryByLabelText(shadow, "Inside"), l.queryByLabelText(shadow, "Outside")];
      },
    },
    { name: "aria-label", html: FORM, run: (l, c) => l.getByLabelText(c, "Phone") },
    { name: "checkbox label with text after", html: FORM, run: (l, c) => l.getByLabelText(c, /agree/) },
    { name: "regex many", html: FORM, run: (l, c) => l.getAllByLabelText(c, /name/i) },
    { name: "selector", html: FORM, run: (l, c) => l.queryAllByLabelText(c, /name/i, { selector: "#last" }) },
    { name: "missing", html: FORM, run: (l, c) => l.getByLabelText(c, "Nope") },
    { name: "label without control", html: `<label>Orphan</label>`, run: (l, c) => l.getByLabelText(c, "Orphan") },
    {
      name: "label for non-labellable",
      html: `<label for="d">Div label</label><div id="d"></div>`,
      run: (l, c) => l.getByLabelText(c, "Div label"),
    },
    {
      name: "multiple labels",
      html: `<label for="m">A</label><label for="m">B</label><label for="m">C</label><input id="m">`,
      run: (l, c) => [l.getAllByLabelText(c, "A B C"), l.getAllByLabelText(c, "B"), l.getAllByLabelText(c, "A C")],
    },
    {
      name: "multiple labelledby ids",
      html: `<span id="a">Foo</span><span id="b">Bar</span><input aria-labelledby="a b">`,
      run: (l, c) => l.getByLabelText(c, "Foo Bar"),
    },
    {
      name: "hidden input not labelable",
      html: `<label for="h">Hidden</label><input type="hidden" id="h">`,
      run: (l, c) => l.queryAllByLabelText(c, "Hidden"),
    },
    {
      name: "label content skips control text",
      html: `<label>Pick <select><option>X</option></select> one</label>`,
      run: (l, c) => l.getByLabelText(c, "Pick  one", { normalizer: (s) => s }),
    },
  ]);
});

describe("ByRole — https://github.com/testing-library/dom-testing-library/blob/main/src/queries/role.ts", () => {
  differential([
    { name: "button by name", html: FORM, run: (l, c) => l.getByRole(c, "button", { name: "Create" }) },
    {
      name: "a qualified aria-labelledby lookup takes precedence over plain and icon button text",
      html: '<span id="ref">Reference</span><button>Edit</button><button><svg></svg><span>Edit</span></button>',
      run: (l, c) => {
        const buttons = c.querySelectorAll("button");
        for (const button of buttons) button.setAttributeNS("urn:test", "aria-labelledby", "ref");
        return ["Reference", "Edit"].map((name) => l.queryAllByRole(c, "button", { name }).length);
      },
    },
    {
      name: "implicit role candidates follow attribute changes in HTML and SVG",
      html: '<button id="b"></button><input id="i" type="button"><a id="a"></a><svg><a id="s" href="#"></a></svg>',
      run: (l, c) => {
        const roles = () => ["button", "checkbox", "link"].map((role) => l.queryAllByRole(c, role).map((el) => el.id));
        const before = roles();
        c.querySelector("input").type = "checkbox";
        c.querySelector("button").setAttribute("role", "");
        c.querySelector("#a").setAttribute("href", "#");
        const svgAnchor = c.querySelector("#s");
        svgAnchor.removeAttribute("href");
        const withoutSvgLink = roles();
        svgAnchor.setAttribute("href", "#");
        return [before, withoutSvgLink, roles()];
      },
    },
    {
      name: "an icon button follows its current label, references, and ancestor visibility",
      html: `<div hidden><button aria-label="Edit item"></button></div>gap<!--gap-->
        <section><button aria-label="  Edit   item  "><svg></svg></button></section>
        <span id="action">Delete item</span>`,
      run: (l, c) => {
        const button = c.querySelector("section button");
        const names = () => ["Edit item", "Delete item"].map((name) => l.queryAllByRole(c, "button", { name }).length);
        const initial = names();
        button.setAttribute("aria-labelledby", "action");
        const referenced = names();
        button.removeAttribute("aria-labelledby");
        button.setAttribute("aria-label", "Delete item");
        const renamed = names();
        button.parentElement.style.display = "none";
        return [initial, referenced, renamed, names()];
      },
    },
    {
      name: "split button labels follow inline and block spacing across edits",
      html: `<button><span>  Open </span><!-- gap --><svg style="display:inline"><path></path></svg><span> menu </span></button>`,
      run: (l, c) => {
        const button = c.querySelector("button");
        const icon = button.querySelector("svg");
        const end = button.lastElementChild;
        const names = () =>
          ["Openmenu", "Open menu", "Open", "Open list"].map((name) => l.queryAllByRole(c, "button", { name }));
        const inline = names();
        icon.style.display = "block";
        const blockIcon = names();
        icon.style.display = "inline";
        end.style.display = "block";
        const blockSpan = names();
        end.hidden = true;
        const hidden = names();
        end.hidden = false;
        end.style.display = "inline";
        end.before(" ");
        const spaced = names();
        end.setAttribute("aria-label", "list");
        return [inline, blockIcon, blockSpan, hidden, spaced, names()];
      },
    },
    {
      name: "button names with decorative icons follow edits, CSS visibility and naming overrides",
      html: `<style>.gone { visibility: hidden }</style>
        <button id="action" title="Fallback"><svg><path></path></svg><span>  Edit   item </span></button>
        <label>Referenced</label><span id="reference">Referenced</span>`,
      run: (l, c) => {
        const button = c.querySelector("button");
        const caption = button.querySelector("span");
        const names = () =>
          ["Edit item", "Rename item", "Fallback", "Referenced", "Icon Rename item"].map((name) =>
            l.queryAllByRole(c, "button", { name }),
          );
        const label = c.querySelector("label");
        const initial = names();
        caption.textContent = "Rename item";
        const renamed = names();
        caption.className = "gone";
        const hidden = names();
        caption.className = "";
        label.htmlFor = "action";
        const nativeLabel = names();
        label.removeAttribute("for");
        caption.setAttribute("aria-label", "Referenced");
        const ariaLabel = names();
        caption.removeAttribute("aria-label");
        const svg = button.querySelector("svg");
        svg.style.display = "block";
        const blockIcon = names();
        const title = c.ownerDocument.createElementNS(svg.namespaceURI, "title");
        title.textContent = "Icon";
        svg.append(title);
        const titled = names();
        svg.setAttribute("aria-hidden", "true");
        const decorative = names();
        svg.removeAttribute("aria-hidden");
        button.setAttribute("aria-labelledby", "reference");
        return [initial, renamed, hidden, nativeLabel, ariaLabel, blockIcon, titled, decorative, names()];
      },
    },
    // An icon in a control adds nothing to its name from content (aria/src/accname.ts isSilentSvg
    // skips it); each button below has an SVG that must not be skipped, or one that may.
    {
      name: "names from content skip silent icons but read SVG titles, text, labels, roles, references and embedded controls",
      html: `<button><svg viewBox="0 0 24 24"><path d="M0 0"></path><!--c--><g><circle r="1"></circle></g></svg>Plain</button>
        <button><svg><title>Pencil</title><path></path></svg>Titled</button>
        <button><svg><text>Label</text></svg>Texted</button>
        <button><svg><path aria-label="Shape"></path></svg>Labelled</button>
        <button><svg><g role="img" aria-label="Group"></g></svg>Role</button>
        <button><svg><path id="p1" title="Tip"></path></svg><span aria-labelledby="p1">Ref</span></button>
        <button><svg><foreignObject><input value="typed"></foreignObject></svg>Embedded</button>
        <button><svg><a href="#"><path></path></a></svg>Anchor</button>
        <button>Before<svg style="display: block"><path></path></svg>After</button>
        <button>Inline<svg><path></path></svg>Joined</button>`,
      run: (l, c) => {
        // SVG-namespace elements with HTML names that name themselves (the parser would move an
        // <img> out of the <svg>).
        for (const [local, attribute, value] of [
          ["img", "alt", "Alt"],
          ["progress", "value", "7"],
          ["optgroup", "label", "Group"],
        ]) {
          const button = c.appendChild(c.ownerDocument.createElement("button"));
          const svg = button.appendChild(c.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "svg"));
          svg
            .appendChild(c.ownerDocument.createElementNS("http://www.w3.org/2000/svg", local))
            .setAttribute(attribute, value);
          button.append(local);
        }
        const names: string[] = [];
        l.queryAllByRole(c, "button", { name: (name) => names.push(name) > 0 });
        return [
          names,
          l.queryAllByRole(c, "button", { name: "PlainPlain" }),
          l.queryAllByRole(c, "button", { name: "Plain" }),
          l.queryAllByRole(c, "button", { name: /^(Before After|InlineJoined)$/ }),
          l.queryAllByRole(c, "button", { name: /^(Before|Inline)$/ }),
        ];
      },
    },
    {
      name: "SVG and custom elements with and without HTML local names get implicit roles by name",
      html: `<svg><a href="#">svg link</a><g><path></path><title>Tip</title><text>t</text></g><image href="x.png"></image></svg>
        <x-link>custom</x-link><math><mi>x</mi></math><a href="#">html link</a><section aria-label="s"><span>s</span></section>`,
      run: (l, c) =>
        ["link", "img", "graphics-document", "generic", "region", "math", "presentation"].map((role) =>
          l.queryAllByRole(c, role, { hidden: true }),
        ),
    },
    {
      name: "aria-labels longer, shorter or as long as the name match only after whitespace is flattened",
      html: `<button aria-label="Save  file"></button><button aria-label=" Save"></button>
        <button aria-label="&nbsp;Open"></button><button aria-label="Sav"></button>
        <button aria-label="Savf"></button><button aria-label=" ">Save</button><button aria-label="Close ">x</button>`,
      run: (l, c) =>
        ["Save file", "Save", "Open", "Sav", "Savf", " Save", "Close", "Close "].map((name) =>
          l.queryAllByRole(c, "button", { name }),
        ),
    },
    {
      name: "blank aria-label falls back to contents and a prohibited name stays empty",
      html: '<button aria-label="  "><span>Save</span></button><p aria-label="Save">Paragraph</p>',
      run: (l, c) => [
        l.queryAllByRole(c, "button", { name: "Save" }),
        l.queryAllByRole(c, "paragraph", { name: "Save" }),
        l.queryAllByRole(c, "paragraph", { name: "" }),
      ],
    },
    { name: "all buttons (hidden excluded)", html: FORM, run: (l, c) => l.getAllByRole(c, "button") },
    { name: "hidden: true", html: FORM, run: (l, c) => l.getAllByRole(c, "button", { hidden: true }) },
    { name: "textboxes", html: FORM, run: (l, c) => l.getAllByRole(c, "textbox") },
    { name: "heading level", html: FORM, run: (l, c) => l.getByRole(c, "heading", { level: 1 }) },
    { name: "checkbox checked", html: FORM, run: (l, c) => l.getByRole(c, "checkbox", { checked: true }) },
    { name: "combobox name", html: FORM, run: (l, c) => l.getByRole(c, "combobox", { name: "Country" }) },
    { name: "option selected", html: FORM, run: (l, c) => l.getByRole(c, "option", { selected: true }) },
    { name: "link", html: FORM, run: (l, c) => l.getByRole(c, "link", { name: /home/i }) },
    { name: "listitems", html: FORM, run: (l, c) => l.getAllByRole(c, "listitem") },
    { name: "form by aria-label", html: FORM, run: (l, c) => l.getByRole(c, "form", { name: "Sign up" }) },
    { name: "img", html: FORM, run: (l, c) => l.getByRole(c, "img", { name: "Avatar" }) },
    { name: "missing role lists accessible roles", html: FORM, run: (l, c) => l.getByRole(c, "dialog") },
    { name: "missing name", html: FORM, run: (l, c) => l.getByRole(c, "button", { name: "Nope" }) },
    {
      name: "missing with hidden: true",
      html: `<div hidden><button>x</button></div>`,
      run: (l, c) => l.getByRole(c, "link", { hidden: true }),
    },
    {
      name: "no accessible roles",
      html: `<div aria-hidden="true"><button>x</button></div>`,
      run: (l, c) => l.getByRole(c, "button"),
    },
    { name: "multiple error", html: FORM, run: (l, c) => l.getByRole(c, "textbox") },
    {
      name: "explicit role first token",
      html: `<div role="button link">x</div><div role="link button">y</div>`,
      run: (l, c) => l.getAllByRole(c, "button"),
    },
    {
      name: "queryFallbacks",
      html: `<div role="button link">x</div><div role="link button">y</div>`,
      run: (l, c) => l.getAllByRole(c, "link", { queryFallbacks: true }),
    },
    { name: "unsupported state throws", html: FORM, run: (l, c) => l.getByRole(c, "link", { checked: true }) },
    { name: "level on non-heading throws", html: FORM, run: (l, c) => l.getByRole(c, "button", { level: 2 }) },
    {
      name: "pressed",
      html: `<button aria-pressed="true">B</button><button aria-pressed="false">I</button>`,
      run: (l, c) => l.getByRole(c, "button", { pressed: false }),
    },
    {
      name: "expanded",
      html: `<button aria-expanded="true">a</button><button>b</button>`,
      run: (l, c) => l.getAllByRole(c, "button", { expanded: true }),
    },
    {
      name: "current",
      html: `<a href="#" aria-current="page">a</a><a href="#">b</a>`,
      run: (l, c) => [l.getByRole(c, "link", { current: "page" }), l.getByRole(c, "link", { current: false })],
    },
    {
      name: "value filters sliders by now, min, max, and text",
      html: `
        <div role="slider" aria-valuenow="5" aria-valuemin="0" aria-valuemax="10" aria-valuetext="five"></div>
        <div role="slider" aria-valuenow="6" aria-valuemin="0" aria-valuemax="10" aria-valuetext="five"></div>
        <div role="slider" aria-valuenow="5" aria-valuemin="1" aria-valuemax="10" aria-valuetext="five"></div>
        <div role="slider" aria-valuenow="5" aria-valuemin="0" aria-valuemax="11" aria-valuetext="five"></div>
        <div role="slider" aria-valuenow="5" aria-valuemin="0" aria-valuemax="10" aria-valuetext="middle"></div>`,
      run: (l, c) => [
        l.getByRole(c, "slider", { value: { now: 5, min: 0, max: 10, text: /fi/ } }),
        l.getAllByRole(c, "slider", { value: { text: /fi/ } }),
      ],
    },
    {
      name: "description",
      html: `<button aria-describedby="d">x</button><p id="d">Deletes it</p>`,
      run: (l, c) => l.getByRole(c, "button", { description: "Deletes it" }),
    },
    {
      name: "missing description lists descriptions",
      html: `<button aria-describedby="d">x</button><p id="d">Deletes it</p>`,
      run: (l, c) => l.getByRole(c, "button", { description: "nope" }),
    },
    {
      name: "display:none inline style",
      html: `<div style="display: none"><button>a</button></div><button>b</button>`,
      run: (l, c) => l.getAllByRole(c, "button"),
    },
    {
      name: "visibility hidden",
      html: `<div style="visibility: hidden"><button>a</button></div><button>b</button>`,
      run: (l, c) => l.getAllByRole(c, "button"),
    },
    {
      name: "name function",
      html: FORM,
      run: (l, c) => l.getAllByRole(c, "button", { name: (n: string) => n.startsWith("C") }),
    },
  ]);
});

describe("other queries", () => {
  differential([
    {
      name: "visits nested elements in tree order and stops at the query container",
      html: `<section>before<!--a--><div><b data-testid="a">Hit</b></div><!--b--><b data-testid="b">Hit</b>after</section><b data-testid="outside">Hit</b>`,
      run: (l, c) => {
        const within = l.within(c.firstElementChild);
        return [within.queryAllByText("Hit"), within.queryAllByTestId(/./)];
      },
    },
    { name: "test id", html: FORM, run: (l, c) => l.getByTestId(c, "submit") },
    {
      name: "test id regex",
      html: `<i data-testid="a1"></i><i data-testid="a2"></i>`,
      run: (l, c) => l.getAllByTestId(c, /a\d/),
    },
    { name: "test id missing", html: FORM, run: (l, c) => l.getByTestId(c, "nope") },
    {
      name: "test id multiple",
      html: `<i data-testid="a"></i><i data-testid="a"></i>`,
      run: (l, c) => l.getByTestId(c, "a"),
    },
    { name: "placeholder", html: FORM, run: (l, c) => l.getByPlaceholderText(c, "Jane") },
    {
      name: "alt text",
      html: FORM + `<div alt="Avatar"></div><x-img alt="Avatar"></x-img>`,
      run: (l, c) => l.getAllByAltText(c, "Avatar"),
    },
    { name: "title", html: FORM + `<svg><title>Bio</title></svg>`, run: (l, c) => l.getAllByTitle(c, "Bio") },
    { name: "display value input", html: FORM, run: (l, c) => l.getByDisplayValue(c, "Doe") },
    { name: "display value select", html: FORM, run: (l, c) => l.getByDisplayValue(c, "Sweden") },
    { name: "display value textarea", html: FORM, run: (l, c) => l.getByDisplayValue(c, "Hello there") },
    {
      name: "queryByAttribute",
      html: `<div data-foo="bar"></div><div data-foo="rubar"></div>`,
      run: (l, c) => [l.queryByAttribute("data-foo", c, "bar"), l.queryAllByAttribute("data-foo", c, /bar/)],
    },
    { name: "within", html: FORM, run: (l, c) => l.within(c.querySelector("ul")).getAllByRole("listitem") },
    { name: "getNodeText", html: `<p>a<!--x-->b<span>c</span>d</p>`, run: (l, c) => l.getNodeText(c.firstChild) },
  ]);
});

describe("repeated exact queries", () => {
  // Keep enough candidates per query kind to exercise the index, not just the buffer scan.
  const rows = Array.from(
    { length: 70 },
    (_, i) => `<p data-testid="row-${i}">Row ${i}</p><input aria-label="Field ${i}">`,
  ).join("");

  function warm(query: () => unknown) {
    for (let i = 0; i < 50; i++) query();
  }

  differential([
    {
      name: "preserves normalized duplicates, fresh results and non-default matching after warming the index",
      html: `<p id="a" data-testid="  Row\t\u00a0match  ">  Row\t\u00a0match  </p>${rows}<p id="b" data-testid="Row match">Row match</p>`,
      run: (l, c) => {
        const out = [];
        for (const query of [l.queryAllByText, l.queryAllByTestId]) {
          warm(() => query(c, "Row match"));
          // A caller can mutate its result without changing later results or their order.
          query(c, "Row match").reverse().pop();
          out.push(
            query(c, "Row match"),
            query(c, " Row match "),
            query(c, "Row match", { collapseWhitespace: false }),
            query(c, "row match", { exact: false }),
            query(c, "  Row\t\u00a0match  ", { normalizer: (s) => s }),
          );
        }
        return out;
      },
    },
    {
      name: "rebuilds indexed labels after edits and keeps native labels before aria-label",
      html: `<input id="aria" aria-label="Shared"><label for="native">Shared</label>
        <input id="native" aria-label="Shared">${rows}`,
      run: (l, c) => {
        const query = () => l.queryAllByLabelText(c, "Shared").map((el) => el.id);
        warm(query);
        const before = query();
        c.querySelector("label").firstChild.data = "Renamed";
        const edited = query();
        warm(query);
        const rebuilt = query();
        c.querySelector("#aria").remove();
        return [before, edited, rebuilt, query()];
      },
    },
    {
      name: "invalidates an indexed attribute query on Attr.value writes and removals",
      html: rows,
      run: (l, c) => {
        const query = () => l.queryAllByTestId(c, "row-1");
        warm(query);
        const before = query().map((el) => el.textContent);
        const first = c.querySelector('[data-testid="row-0"]');
        // A live Attr write must invalidate the same cache as setAttribute.
        first.getAttributeNode("data-testid").value = "  row-1  ";
        const edited = query().map((el) => el.textContent);
        warm(query);
        const rebuilt = query().map((el) => el.textContent);
        first.removeAttribute("data-testid");
        return [before, edited, rebuilt, query().map((el) => el.textContent)];
      },
    },
    {
      name: "matches stock after repeated index rebuilds across nested roots and seeded DOM edits",
      html: (() => {
        const values = ["Repeat", " \uFEFFRepeat\u2028", "one\t\u00A0two", "İ", "__proto__", "constructor", "\u202F"];
        const items = (group: string) =>
          Array.from(
            { length: 76 },
            (_, i) => `<p id="${group}-${i}">${values[i % values.length]}<b id="${group}-b-${i}">Nested</b></p>`,
          ).join("");
        return `Repeat<section id="left">Repeat<script id="ignored">Repeat</script>${items("left")}</section>
          <section id="right">Repeat${items("right")}</section>`;
      })(),
      run: (l, c) => {
        const left = c.querySelector("#left");
        const right = c.querySelector("#right");
        const names = ["Repeat", "one two", "İ", "__proto__", "constructor", "New name"];
        const ids = (elements: HTMLElement[]) => elements.map((el) => el.id);
        const snapshots = [];
        let seed = 7;
        // Check cold, rebuilding and indexed reads at each version, in both the outer and scoped roots.
        for (let step = 0; step < 16; step++) {
          const scope = step % 2 === 0 ? left : right;
          const items = scope.querySelectorAll("p");
          seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
          const target = items[(seed >>> 16) % items.length];
          switch (step % 4) {
            case 0:
              target.firstChild.data = " \u202FNew\tname ";
              break;
            case 1:
              target.firstChild.splitText(1);
              scope.prepend(target);
              break;
            case 2:
              (scope === left ? right : left).append(target);
              break;
            case 3:
              target.insertAdjacentHTML("afterend", `<p id="replacement-${step}">Repeat</p>`);
              target.remove();
              break;
          }
          for (const root of [c, scope]) {
            const read = (name: string) => ids(l.queryAllByText(root, name));
            const cold = names.map(read);
            warm(() => l.queryAllByText(root, "Repeat"));
            snapshots.push({
              step,
              root: root.id,
              cold,
              warm: names.map(read),
              ignore: ids(l.queryAllByText(root, "Repeat", { ignore: false })),
              selector: ids(l.queryAllByText(root, "Repeat", { selector: "p" })),
              fuzzy: ids(l.queryAllByText(root, "REPEAT", { exact: false })),
              regex: ids(l.queryAllByText(root, /^(one two|New name)$/)),
              empty: ids(l.queryAllByText(root, "", { selector: "p" })),
            });
          }
        }
        return snapshots;
      },
    },
    {
      name: "does not index a live submit value introduced after warming the text index",
      html: rows,
      run: (l, c) => {
        warm(() => l.queryAllByText(c, "Row 0"));
        const input = c.ownerDocument.createElement("input");
        input.type = "submit";
        input.id = "submit";
        let value = "Before";
        Object.defineProperty(input, "value", { get: () => value });
        c.append(input);
        warm(() => l.queryAllByText(c, "Before"));
        const before = l.queryAllByText(c, "Before").map((el) => el.id);
        // The getter changes without any tree or attribute mutation to invalidate a cache.
        value = "After";
        return [before, l.queryAllByText(c, "Before"), l.queryAllByText(c, "After").map((el) => el.id)];
      },
    },
  ]);
});

describe("suggestions — https://github.com/testing-library/dom-testing-library/blob/main/src/suggestions.js", () => {
  differential([
    { name: "getSuggestedQuery button", html: FORM, run: (l, c) => l.getSuggestedQuery(c.querySelector("button")) },
    {
      name: "getSuggestedQuery input",
      html: FORM,
      run: (l, c) => l.getSuggestedQuery(c.querySelector("#first"), "query"),
    },
    {
      name: "getSuggestedQuery div text",
      html: `<div>Just text</div>`,
      run: (l, c) => l.getSuggestedQuery(c.firstChild, "get"),
    },
    {
      name: "getSuggestedQuery by method",
      html: FORM,
      run: (l, c) => l.getSuggestedQuery(c.querySelector("[data-testid]"), "get", "TestId"),
    },
    { name: "throw suggestions", html: FORM, run: (l, c) => l.getByTestId(c, "submit", { suggest: true } as any) },
    {
      name: "suggesting a hidden role exposes and emits an accessibility warning",
      html: `<div aria-hidden="true"><button>x</button></div>`,
      run: (l, c) => l.getSuggestedQuery(c.querySelector("button")),
    },
  ]);
});

describe("roles + printing", () => {
  differential([
    { name: "logRoles", html: FORM, run: (l, c) => l.logRoles(c) },
    { name: "getRoles keys", html: FORM, run: (l, c) => Object.keys(l.getRoles(c)) },
    {
      name: "isInaccessible",
      html: FORM,
      run: (l, c) => Array.from(c.querySelectorAll("button")).map((b: any) => l.isInaccessible(b)),
    },
    { name: "prettyDOM default", html: FORM, run: (l, c) => l.prettyDOM(c) },
    { name: "prettyDOM no highlight", html: FORM, run: (l, c) => l.prettyDOM(c, undefined, { highlight: false }) },
    { name: "prettyDOM maxLength", html: FORM, run: (l, c) => l.prettyDOM(c, 100) },
    { name: "prettyDOM min", html: FORM, run: (l, c) => l.prettyDOM(c, undefined, { min: true, highlight: false }) },
    {
      name: "prettyDOM maxDepth",
      html: FORM,
      run: (l, c) => l.prettyDOM(c, undefined, { maxDepth: 2, highlight: false }),
    },
    {
      name: "prettyDOM filterNode",
      html: FORM,
      run: (l, c) => l.prettyDOM(c, undefined, { filterNode: () => true, highlight: false }),
    },
    {
      name: "prettyDOM escaping",
      html: `<p title='a"b\\c'>1 &lt; 2 &amp;&gt;</p>`,
      run: (l, c) => l.prettyDOM(c, undefined, { highlight: false }),
    },
    {
      name: "prettyDOM svg",
      html: `<svg viewBox="0 0 1 1"><linearGradient id="g"/><circle r="1"/></svg>`,
      run: (l, c) => l.prettyDOM(c, undefined, { highlight: false }),
    },
    {
      name: "prettyDOM fragment child",
      html: `<template><b>x</b></template>`,
      run: (l, c) => l.prettyDOM(c.firstChild.content.firstChild),
    },
    { name: "prettyDOM invalid", html: "", run: (l) => l.prettyDOM({} as any) },
    // Inline styles written through `element.style`, as React writes a `style` prop: @ctrl/dom
    // serializes them into the attribute only when it is read, and the printer reads the
    // attribute records directly.
    {
      name: "prettyDOM inline style written through element.style",
      html: `<p id="styled" class="a">x</p>`,
      run: (l, c) => {
        const p = c.firstChild;
        p.style.color = "red";
        p.style.marginTop = "4px";
        const first = l.prettyDOM(c, undefined, { highlight: false });
        p.style.color = "blue";
        return [first, l.prettyDOM(c, undefined, { highlight: false })];
      },
    },
    {
      name: "getBy error prints an inline style written through element.style",
      html: `<p>x</p>`,
      run: (l, c) => {
        c.firstChild.style.setProperty("display", "none");
        return l.getByText(c, "missing");
      },
    },
    {
      name: "logRoles prints an inline style written through element.style",
      html: `<button>x</button>`,
      run: (l, c) => {
        c.firstChild.style.opacity = "0.5";
        return l.logRoles(c);
      },
    },
  ]);
});
