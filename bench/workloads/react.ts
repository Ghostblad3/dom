// React + testing-library workloads. Every configuration runs the same unmodified development
// React; only the DOM and (for `ctrl-dom`) the testing-library stack differ. Workloads are written
// with createElement (Node runs these files directly, without a JSX transform).
//
// Form fixtures follow ~/gh/vibedom/bench/dom-bench/react-test-workloads.mjs; the keyed list
// follows ~/gh/dom-bench/src/list-workloads.jsx.

import type { Env } from "../lib/configs.ts";
import { expectMatcher } from "../lib/configs.ts";
import type { Workload } from "./types.ts";
import { check, eq } from "./types.ts";

// oxfmt-ignore
const fieldNames = [
  "Name", "Slug", "Organization", "Team", "Email", "Website", "Environment", "Platform",
  "Release", "Repository", "Region", "Description", "Owner", "Timezone", "Language", "Endpoint",
  "Token", "Version", "Channel", "Contact",
];

/** 20-field settings form with an inactive hidden duplicate (named queries must skip it). */
function settingsForm(env: Env, state: { changes: number; submissions: number; submitted: any }) {
  const { React, window } = env;
  const h = React.createElement;
  return function Form() {
    const [values, setValues] = React.useState(() => fieldNames.map(() => ""));
    const [enabled, setEnabled] = React.useState(true);
    return h(
      "form",
      {
        onSubmit(event: any) {
          event.preventDefault();
          state.submissions++;
          state.submitted = new window.FormData(event.currentTarget);
        },
      },
      h("h1", null, "Project settings"),
      h(
        "fieldset",
        null,
        h("legend", null, "Project details"),
        fieldNames.map((name, index) =>
          h(
            "label",
            { key: name },
            name,
            h("input", {
              name: `field-${index}`,
              value: values[index],
              onChange(event: any) {
                state.changes++;
                const value = event.currentTarget.value;
                setValues((v) => v.with(index, value));
              },
            }),
          ),
        ),
      ),
      h(
        "div",
        { hidden: true },
        h("label", null, "Name", h("input", { name: "inactive-name" })),
        h("button", { type: "button" }, "Save"),
      ),
      h(
        "label",
        null,
        "Enable alerts",
        h("input", {
          type: "checkbox",
          name: "alerts",
          checked: enabled,
          onChange: (event: any) => setEnabled(event.currentTarget.checked),
        }),
      ),
      h("button", { type: "submit" }, "Save"),
    );
  };
}

function formWorkload(typing: boolean): Workload {
  return {
    id: typing ? "react/fill-10-submit" : "react/form-10-getByRole",
    title: typing
      ? "Render form, fill 10 fields with user-event, submit"
      : "Render form + 10 getByRole({name}) queries",
    kind: "react",
    iterations: typing ? 8 : 20,
    warmup: typing ? 2 : 5,
    setup(env) {
      const { React, rtl, dom, userEvent } = env;
      const state = { changes: 0, submissions: 0, submitted: null as any };
      const Form = settingsForm(env, state);
      let view: any;
      let user: any;
      let found: any[] = [];
      return {
        beforeEach() {
          found = [];
          state.changes = state.submissions = 0;
          state.submitted = null;
          if (typing) user = userEvent.setup({ document: env.document });
        },
        async run() {
          view = rtl.render(React.createElement(Form));
          if (typing) {
            for (const name of fieldNames.slice(0, 10)) {
              const input = dom.getByRole(view.container, "textbox", { name });
              found.push(input);
              await user.type(input, "100");
            }
            await user.click(dom.getByRole(view.container, "button", { name: "Save" }));
          } else {
            for (const name of fieldNames.slice(0, 8)) {
              found.push(dom.getByRole(view.container, "textbox", { name }));
            }
            found.push(dom.getByRole(view.container, "checkbox", { name: "Enable alerts" }));
            found.push(dom.getByRole(view.container, "button", { name: "Save" }));
            for (const el of found) expectMatcher(env, "toBeInTheDocument", el);
          }
        },
        verify() {
          eq(found.length, 10, "found");
          for (let i = 0; i < (typing ? 10 : 8); i++) {
            eq(found[i].name, `field-${i}`, "input name");
            eq(found[i].value, typing ? "100" : "", "input value");
          }
          eq(view.container.querySelectorAll("input").length, 22, "inputs");
          eq(state.changes, typing ? 30 : 0, "onChange calls");
          eq(state.submissions, typing ? 1 : 0, "submissions");
          if (typing) {
            for (let i = 0; i < 20; i++) {
              eq(state.submitted.get(`field-${i}`), i < 10 ? "100" : "", `FormData field-${i}`);
            }
            eq(state.submitted.get("alerts"), "on", "FormData alerts");
            eq(env.document.activeElement.textContent, "Save", "focus after click");
          } else {
            eq(found[8].checked, true, "checkbox checked");
            eq(found[9].type, "submit", "submit button");
            eq(found[9].closest("[hidden]"), null, "visible Save");
          }
        },
        afterEach() {
          view?.unmount();
          view?.container.remove();
          view = null;
        },
      };
    },
  };
}

/** n-field form: mount + 3 rerenders, each followed by named queries. */
function bigFormWorkload(n: number): Workload {
  return {
    id: `react/form-${n}-rerender`,
    title: `${n}-field form: mount + 3 rerenders with queries`,
    kind: "react",
    iterations: n >= 100 ? 6 : 15,
    warmup: n >= 100 ? 2 : 4,
    setup(env) {
      const { React, rtl, dom } = env;
      const h = React.createElement;
      const probe = [0, Math.floor(n / 2), n - 1];
      function BigForm({ revision }: { revision: number }) {
        const fields = [];
        for (let i = 0; i < n; i++) {
          fields.push(
            h(
              "div",
              { key: i, className: "field" },
              h("label", { htmlFor: `f-${i}` }, `Field ${i}`),
              h("input", { id: `f-${i}`, name: `f-${i}`, readOnly: true, value: `v${revision}-${i}` }),
              i % 5 === 0 ? h("span", { className: "hint" }, `Hint for field ${i}`) : null,
            ),
          );
        }
        return h(
          "form",
          { "aria-label": "Big form" },
          h("h2", null, `Revision ${revision}`),
          fields,
          h("button", { type: "submit", disabled: revision % 2 === 1 }, "Submit"),
        );
      }
      let view: any;
      let values: string[] = [];
      return {
        beforeEach() {
          values = [];
        },
        run() {
          view = rtl.render(h(BigForm, { revision: 0 }));
          for (let revision = 0; revision < 4; revision++) {
            if (revision > 0) view.rerender(h(BigForm, { revision }));
            dom.getByRole(view.container, "heading", { name: `Revision ${revision}` });
            for (const i of probe) {
              values.push(dom.getByRole(view.container, "textbox", { name: `Field ${i}` }).value);
            }
            dom.getByRole(view.container, "button", { name: "Submit" });
          }
        },
        verify() {
          eq(values.length, 12, "queried values");
          for (let revision = 0; revision < 4; revision++) {
            for (let k = 0; k < probe.length; k++) {
              eq(values[revision * 3 + k], `v${revision}-${probe[k]}`, "rerendered value");
            }
          }
          eq(view.container.querySelectorAll("input").length, n, "inputs");
          eq(view.container.querySelector("button").disabled, true, "button disabled at rev 3");
        },
        afterEach() {
          view?.unmount();
          view?.container.remove();
          view = null;
        },
      };
    },
  };
}

function editTextWorkload(
  field: "input" | "textarea",
  id: string,
  title: string,
  initialText: () => string,
  suffix: string,
): Workload {
  return {
    id,
    title,
    kind: "react",
    iterations: 30,
    warmup: 5,
    setup({ React, rtl, userEvent, document }) {
      const initial = initialText();
      let expected: string;
      let changes = 0;
      function Editor() {
        const [value, setValue] = React.useState(initial);
        return React.createElement(field, {
          type: field === "input" ? "search" : undefined,
          value,
          onChange(event: { currentTarget: { value: string } }) {
            changes++;
            setValue(event.currentTarget.value);
          },
        });
      }
      let view: any;
      let user: any;
      let control: any;
      return {
        beforeEach() {
          changes = 0;
          user = userEvent.setup({ document });
          view = rtl.render(React.createElement(Editor));
          control = view.getByRole(field === "input" ? "searchbox" : "textbox");
          // Each DOM exposes its own initial textarea line endings.
          expected = control.value + suffix;
        },
        async run() {
          await user.type(control, suffix);
        },
        verify() {
          eq(control.value, expected, "edited value");
          eq(control.selectionStart, expected.length, "caret");
          eq(changes, suffix.length, "onChange calls");
        },
        afterEach() {
          view.unmount();
          view.container.remove();
          view = null;
          control = null;
        },
      };
    },
  };
}

const clickRemove: Workload = {
  id: "react/click-remove",
  title: "Click 10 remove buttons in a keyed React list",
  kind: "react",
  iterations: 30,
  warmup: 5,
  setup({ React, rtl, userEvent, document }) {
    const h = React.createElement;
    const initial = Array.from({ length: 10 }, (_, i) => i);
    function List() {
      const [rows, setRows] = React.useState(initial);
      return h(
        "ul",
        null,
        rows.map((row) =>
          h(
            "li",
            { key: row },
            h(
              "button",
              { onClick: () => setRows((r) => r.filter((id) => id !== row)) },
              h("span", null, `Remove row ${row}`),
            ),
          ),
        ),
      );
    }
    let view: any;
    let user: any;
    return {
      beforeEach() {
        user = userEvent.setup({ document });
        view = rtl.render(h(List));
        eq(view.container.querySelector("ul").childElementCount, initial.length, "initial rows");
      },
      async run() {
        for (const label of view.container.querySelectorAll("button span")) await user.click(label);
      },
      verify() {
        eq(view.container.querySelector("ul").childElementCount, 0, "remaining rows");
      },
      afterEach() {
        view.unmount();
        view.container.remove();
        view = null;
      },
    };
  },
};

// Base UI's toast swipe installs document listeners on pointerdown and aborts them on release.
const pointerRelease: Workload = {
  id: "react/pointer-release",
  title: "Press and release a control with abortable document listeners",
  kind: "react",
  warmup: 10,
  iterations: 50,
  setup({ React, rtl, userEvent, document, window }) {
    let releases = 0;
    const view = rtl.render(
      React.createElement(
        "button",
        {
          onPointerDown() {
            const controller = new window.AbortController();
            const finish = () => {
              releases++;
              controller.abort();
            };
            document.addEventListener("pointerup", finish, { signal: controller.signal });
            document.addEventListener("pointercancel", finish, { signal: controller.signal });
          },
        },
        "Hold",
      ),
    );
    const button = view.container.firstChild;
    const user = userEvent.setup({ document });
    return {
      beforeEach() {
        releases = 0;
      },
      async run() {
        for (let i = 0; i < 5; i++) await user.click(button);
      },
      verify() {
        document.dispatchEvent(new window.Event("pointercancel"));
        eq(releases, 5, "each press releases once");
      },
      close() {
        view.unmount();
        view.container.remove();
      },
    };
  },
};

const dragTextSelection: Workload = {
  id: "react/drag-text-selection",
  title: "Drag to select a line of syntax-highlighted code",
  kind: "react",
  warmup: 5,
  iterations: 30,
  setup({ React, rtl, userEvent, document }) {
    const h = React.createElement;
    const tokens = ["const", " name", " =", " user", ".", "profile", "?.", "name", " ??", ' "Guest"', ";"];
    const view = rtl.render(
      h(
        "pre",
        null,
        h(
          "code",
          null,
          tokens.map((token, i) => h("span", { key: i }, token)),
        ),
      ),
    );
    const spans = Array.from(view.container.querySelectorAll("span")) as HTMLElement[];
    const user = userEvent.setup({ document });
    const actions = [
      { target: spans[0], offset: 0, keys: "[MouseLeft>]" },
      ...spans.slice(1).map((target) => ({ target })),
      "[/MouseLeft]",
    ];
    return {
      run: () => user.pointer(actions),
      verify() {
        const selection = document.getSelection();
        eq(selection.toString(), tokens.join(""), "selected text");
        eq(selection.anchorNode, spans[0].firstChild, "selection start");
        eq(selection.focusNode, spans.at(-1)!.firstChild, "selection end");
      },
      close() {
        view.unmount();
        view.container.remove();
      },
    };
  },
};

const validateNamedFields: Workload = {
  id: "react/validate-named-fields",
  title: "Read related fields by name on each edit in a 250-field form",
  kind: "react",
  warmup: 5,
  iterations: 30,
  setup({ React, rtl, userEvent, document }) {
    const h = React.createElement;
    const fields = Array.from({ length: 250 }, (_, i) =>
      h("input", { key: i, name: `setting-${i}`, defaultValue: "on" }),
    );
    let validated = 0;
    const view = rtl.render(
      h(
        "form",
        {
          onChange(event: any) {
            const controls = event.currentTarget.elements;
            if (
              controls.namedItem("setting-0").value === "on" &&
              controls.namedItem("setting-125").value === "on" &&
              controls.namedItem("setting-249").value === event.target.value
            )
              validated++;
          },
        },
        fields,
      ),
    );
    const input = view.container.querySelector('[name="setting-249"]');
    const user = userEvent.setup({ document });
    const suffix = "xxxxxxxxxx";
    return {
      beforeEach() {
        validated = 0;
        input.value = "on";
      },
      async run() {
        await user.type(input, suffix);
      },
      verify() {
        eq(validated, suffix.length, "validated edits");
        eq(input.value, "on" + suffix, "edited setting");
      },
      close() {
        view.unmount();
        view.container.remove();
      },
    };
  },
};

const editLabelledFields: Workload = {
  id: "react/edit-labelled-fields",
  title: "Find and type into six fields by label in a 200-field form",
  kind: "react",
  warmup: 5,
  iterations: 30,
  setup({ React, rtl, userEvent, document }) {
    const h = React.createElement;
    const rows = Array.from({ length: 200 }, (_, i) => {
      const id = `field-${i}`;
      const text = `Setting ${i}`;
      if (i % 3 === 0) return h("label", { key: id }, text, h("input", { id }));
      if (i % 3 === 1) return h("div", { key: id }, h("label", { htmlFor: id }, text), h("input", { id }));
      const title = `title-${i}`;
      return h("div", { key: id }, h("span", { id: title }, text), h("input", { id, "aria-labelledby": title }));
    });
    let changes = 0;
    const view = rtl.render(h("form", { onChange: () => changes++ }, rows));
    const user = userEvent.setup({ document });
    const picks = [0, 28, 65, 99, 142, 197];
    const inputs = picks.map((i) => view.container.querySelector(`#field-${i}`));
    return {
      beforeEach() {
        changes = 0;
        for (const input of inputs) input.value = "";
      },
      async run() {
        for (const i of picks) await user.type(view.getByLabelText(`Setting ${i}`), "on");
      },
      verify() {
        for (const input of inputs) eq(input.value, "on", input.id);
        eq(changes, 12, "change events");
      },
      close() {
        view.unmount();
        view.container.remove();
      },
    };
  },
};

const tabRadioGroups: Workload = {
  id: "react/tab-radio-groups",
  title: "Tab through 8 checked radios in a 50-group form",
  kind: "react",
  iterations: 50,
  warmup: 10,
  setup({ React, rtl, userEvent, document }) {
    const h = React.createElement;
    const groups = Array.from({ length: 50 }, (_, i) =>
      h(
        "fieldset",
        { key: i },
        h("legend", null, `Project ${i} notifications`),
        ["None", "Mentions", "All"].map((value) =>
          h(
            "label",
            { key: value },
            h("input", { type: "radio", name: `project-${i}`, value, defaultChecked: value === "Mentions" }),
            value,
          ),
        ),
      ),
    );
    const focused: string[] = [];
    const view = rtl.render(
      h(
        "form",
        {
          onFocus(event) {
            const input = event.target as HTMLInputElement;
            focused.push(`${input.name}/${input.value}`);
          },
        },
        groups,
      ),
    );
    const first = view.container.querySelector("input:checked");
    const user = userEvent.setup({ document });
    return {
      beforeEach() {
        first.focus();
        focused.length = 0;
      },
      async run() {
        for (let i = 0; i < 8; i++) await user.tab();
      },
      verify() {
        eq(focused.length, 8, "focus events");
        for (let i = 0; i < 8; i++) eq(focused[i], `project-${i + 1}/Mentions`, "focused radio");
      },
      close() {
        view.unmount();
        view.container.remove();
      },
    };
  },
};

const stackTrace: Workload = {
  id: "react/stack-trace",
  title: "Mount a stack trace with 200 frames, source locations and SVG icons",
  kind: "react",
  iterations: 15,
  warmup: 5,
  setup({ React, rtl, document }) {
    const h = React.createElement;
    const frames = Array.from({ length: 200 }, (_, i) => ({
      id: `frame-${i}`,
      fn: `render${i}`,
      file: `app/view${i % 10}.tsx`,
      line: i + 1,
    }));
    function Trace() {
      return h(
        "ol",
        { "aria-label": "Stack trace" },
        frames.map(({ id, fn, file, line }) =>
          h(
            "li",
            { key: id, id },
            h(
              "button",
              { type: "button", "aria-expanded": false },
              h("svg", { "aria-hidden": true, viewBox: "0 0 16 16" }, h("path", { d: "M6 3l5 5-5 5" })),
              h("code", null, fn),
              h("span", null, file, ":", line),
            ),
          ),
        ),
      );
    }
    return {
      run() {
        return rtl.render(h(Trace));
      },
      verify(view: any) {
        const list = view.container.firstChild;
        eq(list.children.length, frames.length, "frame count");
        const frame = document.getElementById("frame-199");
        eq(frame, list.lastChild, "frame ID");
        eq(frame.textContent, "render199app/view9.tsx:200", "source location");
        const path = frame.querySelector("path");
        eq(path.namespaceURI, "http://www.w3.org/2000/svg", "icon namespace");
        eq(path.parentNode.getAttribute("viewBox"), "0 0 16 16", "SVG attribute case");
      },
      afterEach() {
        rtl.cleanup();
      },
    };
  },
};

const filterOptions: Workload = {
  id: "react/filter-options",
  title: "Mount a listbox with 200 keyed filter options",
  kind: "react",
  iterations: 25,
  warmup: 8,
  setup({ React, rtl, window }) {
    const h = React.createElement;
    const keys = Array.from({ length: 200 }, (_, i) => `project:tag.${i}`);
    function FilterOptions() {
      return h(
        "ul",
        { role: "listbox", "aria-label": "Filter by" },
        keys.map((key, i) =>
          h(
            "li",
            {
              key: window.CSS.escape(key),
              id: `filter-${i}`,
              role: "option",
              className: "option",
              tabIndex: i === 0 ? 0 : -1,
              "data-key": key,
              "data-group": "project",
              "aria-selected": i === 0,
              "aria-disabled": false,
              "aria-posinset": i + 1,
              "aria-setsize": keys.length,
            },
            key,
          ),
        ),
      );
    }
    return {
      run() {
        return rtl.render(h(FilterOptions));
      },
      verify(view: any) {
        const options = view.container.firstChild.children;
        eq(options.length, keys.length, "options");
        eq(options[0].getAttribute("aria-selected"), "true", "selected option");
        const last = options[keys.length - 1];
        eq(last.getAttribute("aria-posinset"), "200", "last position");
        eq(last.getAttribute("data-key"), keys.at(-1), "last key");
        eq(last.textContent, keys.at(-1), "last label");
      },
      afterEach() {
        rtl.cleanup();
      },
    };
  },
};

function articleLinks(withBaseTarget: boolean): Workload {
  return {
    id: withBaseTarget ? "react/article-links-base-target" : "react/article-links",
    title: `Render an article and mark external links in a layout effect${withBaseTarget ? " with a document base target" : ""}`,
    kind: "react",
    iterations: 12,
    warmup: 3,
    setup({ React, rtl, window }) {
      const base = withBaseTarget ? window.document.head.appendChild(window.document.createElement("base")) : null;
      if (base !== null) base.target = "_blank";
      const html = Array.from(
        { length: 250 },
        (_, i) =>
          `<p>See <a href="/guide/${i}">Section ${i}</a> or <a href="https://example.org/${i}">reference ${i}</a>.</p>`,
      ).join("");
      function Article() {
        const ref = React.useRef<HTMLElement>(null);
        React.useLayoutEffect(() => {
          for (const link of ref.current!.querySelectorAll<HTMLAnchorElement>("a[href]")) {
            if (link.origin !== window.location.origin) {
              link.target = "_blank";
              link.rel = "noopener noreferrer";
            }
          }
        }, []);
        return React.createElement("article", { ref, dangerouslySetInnerHTML: { __html: html } });
      }
      return {
        run() {
          return rtl.render(React.createElement(Article));
        },
        verify(view: any) {
          const links = view.container.querySelectorAll("a");
          eq(links.length, 500, "links");
          for (let i = 0; i < links.length; i++) {
            eq(links[i].target, i % 2 ? "_blank" : "", "link target");
            eq(links[i].rel, i % 2 ? "noopener noreferrer" : "", "link relation");
          }
        },
        afterEach() {
          rtl.cleanup();
        },
        close() {
          base?.remove();
        },
      };
    },
  };
}

const gridIndices: Workload = {
  id: "react/grid-indices",
  title: "Sort a 500-row React table and read table and section positions",
  kind: "react",
  iterations: 14,
  warmup: 4,
  setup({ React, rtl }) {
    const h = React.createElement;
    const rows = Array.from({ length: 500 }, (_, i) =>
      h("tr", { key: i }, h("th", { scope: "row" }, "User " + i), h("td", null, i)),
    );
    const header = h("thead", null, h("tr", null, h("th", null, "User"), h("th", null, "Score")));
    const footer = h("tfoot", null, h("tr", null, h("td", { colSpan: 2 }, "Summary")));
    const descending = rows.toReversed();
    const table = (desc: boolean) => h("table", null, header, h("tbody", null, desc ? descending : rows), footer);
    let desc = false;
    const view = rtl.render(table(desc));
    const body = view.container.querySelector("tbody");
    const positions = new Int32Array(rows.length * 2);
    return {
      run() {
        desc = !desc;
        view.rerender(table(desc));
        const items = body.children;
        for (let i = 0; i < items.length; i++) {
          const row = items[i];
          positions[i * 2] = row.rowIndex;
          positions[i * 2 + 1] = row.sectionRowIndex;
        }
      },
      verify() {
        eq(body.children.length, rows.length, "rows");
        eq(body.children[0].cells[0].textContent, desc ? "User " + (rows.length - 1) : "User 0", "first row");
        for (let i = 0; i < rows.length; i++) {
          eq(positions[i * 2], i + 1, "table position");
          eq(positions[i * 2 + 1], i, "section position");
        }
      },
      close() {
        rtl.cleanup();
      },
    };
  },
};

const groupedPicker: Workload = {
  id: "react/grouped-picker",
  title: "Change selection in a grouped React picker and read option positions",
  kind: "react",
  iterations: 20,
  warmup: 5,
  setup({ React, rtl }) {
    const h = React.createElement;
    const groups = Array.from({ length: 12 }, (_, g) =>
      h(
        "optgroup",
        { key: g, label: "Team " + g },
        Array.from({ length: 50 }, (_, j) => {
          const i = g * 50 + j;
          return h("option", { key: i, value: String(i) }, "Project " + i);
        }),
      ),
    );
    const onChange = () => {};
    const picker = (index: number) => h("select", { value: String(index), onChange }, groups);
    let index = 0;
    const view = rtl.render(picker(index));
    const select = view.container.querySelector("select");
    const options = select.options;
    const positions = new Int32Array(600);
    return {
      run() {
        index = (index + 137) % positions.length;
        view.rerender(picker(index));
        for (let i = 0; i < select.length; i++) positions[i] = options[i].index;
      },
      verify() {
        eq(select.length, 600, "length");
        eq(select.selectedIndex, index, "selection");
        eq(select.value, String(index), "value");
        for (let i = 0; i < positions.length; i++) eq(positions[i], i, "option index");
      },
      close() {
        rtl.cleanup();
      },
    };
  },
};

const chooseProject: Workload = {
  id: "react/select-project",
  title: "Render a 250-option project picker and change the selection",
  kind: "react",
  iterations: 30,
  warmup: 5,
  setup({ React, rtl, userEvent, document }) {
    const h = React.createElement;
    const projects = Array.from({ length: 250 }, (_, i) => h("option", { key: i, value: String(i) }, `Project ${i}`));
    let changes = 0;
    function Picker() {
      const [value, setValue] = React.useState("0");
      return h(
        "label",
        null,
        "Project",
        h(
          "select",
          {
            value,
            onChange(event: React.ChangeEvent<HTMLSelectElement>) {
              changes++;
              setValue(event.currentTarget.value);
            },
          },
          projects,
        ),
      );
    }
    const user = userEvent.setup({ document });
    let view: any;
    let select: any;
    return {
      beforeEach() {
        changes = 0;
      },
      async run() {
        view = rtl.render(h(Picker));
        select = view.getByRole("combobox", { name: "Project" });
        await user.selectOptions(select, "249");
      },
      verify() {
        eq(select.value, "249", "selected project");
        eq(changes, 1, "onChange calls");
      },
      afterEach() {
        view.unmount();
        view.container.remove();
        select = null;
        view = null;
      },
    };
  },
};

const listSize = 1000;

const listPage: Workload = {
  id: "react/list-page",
  title: "Toggle 100 rows before a fixed footer with a live childNodes list",
  kind: "react",
  iterations: 24,
  warmup: 6,
  setup({ React, rtl }) {
    const h = React.createElement;
    const rows = Array.from({ length: listSize + 100 }, (_, i) => h("li", { key: i }, `Row ${i}`));
    const footer = h("li", { key: "footer" }, "Load more");
    const page = (count: number) => h("ul", null, ...rows.slice(0, count), footer);
    let count = listSize;
    const view = rtl.render(page(count));
    const list = view.container.firstChild.childNodes;
    const end = list[count];
    return {
      run() {
        count = count === listSize ? listSize + 100 : listSize;
        view.rerender(page(count));
      },
      verify() {
        eq(list.length, count + 1, "row count including footer");
        eq(list[count], end, "footer identity");
        eq(list[count - 1].textContent, `Row ${count - 1}`, "last row");
      },
      close() {
        rtl.cleanup();
      },
    };
  },
};

// React counterpart of dom/attr-toggle. Keep every button mounted across rerenders.
const optionalProps: Workload = {
  id: "react/optional-props",
  title: "Toggle disabled and aria-busy on 1,000 keyed buttons",
  kind: "react",
  iterations: 30,
  warmup: 10,
  setup({ React, rtl }) {
    const h = React.createElement;
    const rows = (parity: number) =>
      h(
        "div",
        null,
        Array.from({ length: listSize }, (_, i) => {
          const busy = i % 2 === parity;
          return h(
            "button",
            {
              key: i,
              type: "button",
              className: "action",
              "aria-label": "Save",
              disabled: busy,
              "aria-busy": busy ? "true" : undefined,
            },
            "Save",
          );
        }),
      );
    let parity = 0;
    const view = rtl.render(rows(parity));
    const buttons = [...view.container.querySelectorAll("button")];
    return {
      run() {
        parity = 1 - parity;
        view.rerender(rows(parity));
      },
      verify() {
        eq(buttons.length, listSize, "button count");
        for (let i = 0; i < buttons.length; i++) {
          const el = buttons[i];
          const busy = i % 2 === parity;
          eq(el.disabled, busy, "disabled");
          eq(el.getAttribute("aria-busy"), busy ? "true" : null, "aria-busy");
          check(el.isConnected, "original button still connected");
        }
      },
      close() {
        rtl.cleanup();
      },
    };
  },
};

const keyedList: Workload = {
  id: "react/keyed-list-1000",
  title: "1,000-row keyed list: reorder 200 + replace 100",
  kind: "react",
  iterations: 20,
  warmup: 5,
  setup(env) {
    const { React, createRoot, act, document } = env;
    const h = React.createElement;
    function KeyedList({ ids }: { ids: number[] }) {
      return h(
        "ul",
        null,
        ids.map((id) => h("li", { key: id, "data-id": id }, `Row ${id}`, h("button", null, "Open"))),
      );
    }
    const container = document.createElement("main");
    document.body.append(container);
    const root = createRoot(container);
    const original = Array.from({ length: listSize }, (_, i) => i);
    const updated = original.filter((id) => id % 10 !== 0);
    for (let i = 0; i < 200; i++) {
      const from = (i * 397) % updated.length;
      const to = (i * 173 + 501) % updated.length;
      const [id] = updated.splice(from, 1);
      updated.splice(to, 0, id);
    }
    for (let i = 0; i < 100; i++) updated.splice(i * 10, 0, listSize + i);
    let originalNodes: Map<number, any>;
    return {
      async beforeEach() {
        await act(async () => root.render(h(KeyedList, { ids: original })));
        originalNodes = new Map(
          Array.from(container.firstChild.children as Iterable<any>, (node) => [Number(node.dataset.id), node]),
        );
      },
      async run() {
        await act(async () => root.render(h(KeyedList, { ids: updated })));
      },
      verify() {
        const nodes = Array.from(container.firstChild.children as Iterable<any>);
        eq(nodes.length, listSize, "row count");
        for (let i = 0; i < nodes.length; i++) {
          const id = updated[i];
          eq(nodes[i].dataset.id, String(id), `row ${i} id`);
          eq(nodes[i].textContent, `Row ${id}Open`, `row ${i} text`);
          if (id < listSize) check(nodes[i] === originalNodes.get(id), `retained row ${id} identity`);
        }
        for (let id = 0; id < listSize; id += 10) {
          check(originalNodes.get(id).parentNode === null, `removed row ${id}`);
        }
      },
      async afterEach() {
        // Reset to a fresh list so every iteration reorders the same DOM.
        await act(async () => root.render(h(KeyedList, { ids: [] })));
      },
      async close() {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  },
};

// Ported from packages/jest-dom/bench: ten matchers over one login form. The document changes
// before every iteration, so version-stamped caches (roles, names, styles) carry nothing over:
// each iteration is "a new test".
const jestDomMatchers: Workload = {
  id: "react/jest-dom-matchers",
  title: "10 jest-dom matchers on a login form, after a mutation",
  kind: "react",
  iterations: 300,
  warmup: 30,
  setup(env) {
    const { document, matchers } = env;
    const host = document.createElement("main");
    host.innerHTML = `
      <form aria-label="login">
        <h1>Sign in</h1>
        <label for="user">Username</label><input id="user" name="user" required>
        <label for="pass">Password</label><input id="pass" name="pass" type="password" required aria-describedby="pass-hint">
        <p id="pass-hint">At least 12 characters</p>
        <label><input type="checkbox" name="remember" checked> Remember me</label>
        <fieldset disabled><legend>Advanced</legend><input name="proxy" aria-label="Proxy"></fieldset>
        <div hidden><span id="hidden-text">secret</span></div>
        <button type="submit" disabled>Sign in</button>
        <a href="/forgot">Forgot password?</a>
      </form>`;
    document.body.appendChild(host);
    const $ = (selector: string) => host.querySelector(selector);
    const user = $("#user");
    const pass = $("#pass");
    const cases: [name: string, pass: boolean, received: unknown, ...args: unknown[]][] = [
      ["toBeVisible", true, user],
      ["toBeVisible", false, $("#hidden-text")],
      ["toHaveAccessibleName", true, user, "Username"],
      ["toHaveAccessibleDescription", true, pass, "At least 12 characters"],
      ["toHaveRole", true, $("a"), "link"],
      ["toBeDisabled", true, $('input[name="proxy"]')],
      ["toBeDisabled", true, $("button")],
      ["toBeChecked", true, $('input[type="checkbox"]')],
      ["toBeRequired", true, user],
      ["toHaveTextContent", true, $("h1"), "Sign in"],
    ];
    const context = { isNot: false, equals: (a: unknown, b: unknown) => Object.is(a, b), utils: {} };
    let tick = 0;
    return {
      beforeEach() {
        host.setAttribute("data-tick", String(tick++));
      },
      run() {
        const out: boolean[] = [];
        for (const [name, , received, ...args] of cases) out.push(matchers[name].call(context, received, ...args).pass);
        return out;
      },
      verify(out: any) {
        eq(out.length, cases.length, "results");
        for (let i = 0; i < cases.length; i++) eq(out[i], cases[i][1], `${cases[i][0]} #${i}`);
      },
      close() {
        host.remove();
      },
    };
  },
};

const textQueries = (count: number, update: boolean): Workload => ({
  id: update ? `react/text-queries-after-edit-${count}` : "react/text-queries",
  title: `getByText / getByLabelText / getByTestId on 200 rows (${count * 3} queries${update ? " after an edit" : ""})`,
  kind: "react",
  iterations: 30,
  warmup: 5,
  setup(env) {
    const { React, rtl } = env;
    const h = React.createElement;
    const rows = 200;
    function Table() {
      return h(
        "section",
        null,
        h("h2", null, "Members"),
        Array.from({ length: rows }, (_, i) =>
          h(
            "div",
            { key: i, className: "member", "data-testid": `member-${i}` },
            h("p", null, `Member ${i} joined in ${2000 + (i % 25)}`),
            h("label", { htmlFor: `role-${i}` }, `Role for member ${i}`),
            h("input", { id: `role-${i}`, defaultValue: i % 3 ? "viewer" : "admin" }),
            h("button", { type: "button" }, `Remove member ${i}`),
          ),
        ),
      );
    }
    const view = rtl.render(h(Table));
    const screen = rtl.screen;
    const picks = Array.from({ length: count }, (_, k) => (k * 37 + 11) % rows);
    const label = view.container.querySelector(`label[for="role-${picks[0]}"]`).firstChild;
    let firstLabel = label.data;
    return {
      beforeEach: update
        ? () => {
            firstLabel = firstLabel.startsWith("Role")
              ? `Access for member ${picks[0]}`
              : `Role for member ${picks[0]}`;
            label.data = firstLabel;
          }
        : undefined,
      run() {
        const out: any[] = [];
        for (const i of picks) out.push(screen.getByText(`Member ${i} joined in ${2000 + (i % 25)}`));
        for (const i of picks) out.push(screen.getByLabelText(i === picks[0] ? firstLabel : `Role for member ${i}`));
        for (const i of picks) out.push(screen.getByTestId(`member-${i}`));
        return out;
      },
      verify(out: any) {
        eq(out.length, count * 3, "results");
        for (let k = 0; k < count; k++) {
          const i = picks[k];
          eq(out[k].tagName, "P", "getByText element");
          eq(out[count + k].id, `role-${i}`, "getByLabelText element");
          eq(out[count * 2 + k].getAttribute("data-testid"), `member-${i}`, "getByTestId element");
          check(out[count * 2 + k].contains(out[k]) && out[count * 2 + k].contains(out[count + k]), "same row");
        }
      },
      close() {
        view.unmount();
        view.container.remove();
      },
    };
  },
});

const fieldQueries = (kind: "label" | "attribute"): Workload => ({
  id: `react/${kind}-queries`,
  title: `20 ${kind} queries on 200 mounted rows`,
  kind: "react",
  iterations: 100,
  warmup: 35,
  setup({ React, rtl }) {
    const h = React.createElement;
    const rows = Array.from({ length: 200 }, (_, i) =>
      h(
        "div",
        { key: i },
        h("label", null, `Name ${i}`, h("input", { placeholder: `Type ${i}` })),
        h("img", { alt: `Image ${i}` }),
        h("button", { "aria-label": `Save ${i}` }),
      ),
    );
    const view = rtl.render(h("section", null, rows));
    const screen = rtl.screen;
    const picks = Array.from({ length: 10 }, (_, k) => (k * 37 + 11) % rows.length);
    const expected = picks.flatMap((i) => {
      const row = view.container.firstChild.children[i];
      return [row.querySelector("input"), row.querySelector(kind === "label" ? "button" : "img")];
    });
    return {
      run() {
        const out = [];
        for (const i of picks) {
          if (kind === "label") out.push(screen.getByLabelText(`Name ${i}`), screen.getByLabelText(`Save ${i}`));
          else out.push(screen.getByPlaceholderText(`Type ${i}`), screen.getByAltText(`Image ${i}`));
        }
        return out;
      },
      verify(out: any[]) {
        eq(out.length, expected.length, "results");
        for (let i = 0; i < out.length; i++) check(out[i] === expected[i], `result ${i}`);
      },
      close() {
        view.unmount();
        view.container.remove();
      },
    };
  },
});

const iconButtonQueries: Workload = {
  id: "react/icon-button-queries",
  title: "Find and relabel ten icon buttons in a 200-row list",
  kind: "react",
  warmup: 5,
  iterations: 30,
  setup({ React, rtl }) {
    const h = React.createElement;
    const rows = Array.from({ length: 200 }, (_, i) =>
      h("li", { key: i }, h("button", { "aria-label": `Star item ${i}` }, h("svg", null, h("path")))),
    );
    const view = rtl.render(h("ul", null, rows));
    const buttons = view.container.querySelectorAll("button");
    const picks = Array.from({ length: 10 }, (_, k) => (k * 37 + 11) % rows.length);
    let starred = false;
    return {
      run() {
        const before = starred ? "Unstar" : "Star";
        const after = starred ? "Star" : "Unstar";
        const found = [];
        for (const i of picks) {
          const button = view.getByRole("button", { name: `${before} item ${i}` });
          button.setAttribute("aria-label", `${after} item ${i}`);
          found.push(button);
        }
        starred = !starred;
        return found;
      },
      verify(found: any) {
        for (let k = 0; k < picks.length; k++) eq(found[k], buttons[picks[k]], "relabeled button");
      },
      close() {
        view.unmount();
        view.container.remove();
      },
    };
  },
};

const iconTextButtonQueries = (mode: "rename" | "unchanged" | "split"): Workload => ({
  id: `react/icon-text-button-queries${mode === "rename" ? "" : `-${mode}`}`,
  title: `Find${mode === "unchanged" ? "" : " and rename"} ten buttons with icons and ${mode === "split" ? "split " : ""}labels in a 200-row list`,
  kind: "react",
  warmup: 5,
  iterations: 30,
  setup({ React, rtl }) {
    const h = React.createElement;
    // Shaped like an icon library's output (lucide-react): presentation attributes and several shapes.
    const icon = () =>
      h(
        "svg",
        {
          xmlns: "http://www.w3.org/2000/svg",
          width: 16,
          height: 16,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 2,
          strokeLinecap: "round",
          strokeLinejoin: "round",
        },
        h("path", { d: "M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" }),
        h("path", { d: "m15 5 4 4" }),
        h("circle", { cx: 12, cy: 12, r: 3 }),
      );
    const split = mode === "split";
    const rows = Array.from({ length: 200 }, (_, i) => {
      const button = split
        ? h("button", null, icon(), h("span", null, "Edit"), " ", h("span", null, `item ${i}`))
        : h("button", null, icon(), h("span", null, `Edit item ${i}`));
      return h("li", { key: i }, button);
    });
    const view = rtl.render(h("ul", null, rows));
    const buttons = view.container.querySelectorAll("button");
    const picks = Array.from({ length: 10 }, (_, k) => (k * 37 + 11) % rows.length);
    let renamed = false;
    return {
      run() {
        const before = renamed ? "Rename" : "Edit";
        const after = renamed ? "Edit" : "Rename";
        const found = [];
        for (const i of picks) {
          const button = view.getByRole("button", { name: `${before} item ${i}` });
          if (mode !== "unchanged") button.querySelector("span").textContent = split ? after : `${after} item ${i}`;
          found.push(button);
        }
        if (mode !== "unchanged") renamed = !renamed;
        return found;
      },
      verify(found: any) {
        for (let k = 0; k < picks.length; k++) eq(found[k], buttons[picks[k]], "matching button");
      },
      close() {
        view.unmount();
        view.container.remove();
      },
    };
  },
});

const asyncFlows: Workload = {
  id: "react/findby-waitfor",
  title: "findBy* + waitFor flows (async load, 5 async saves)",
  kind: "react",
  iterations: 15,
  warmup: 3,
  setup(env) {
    const { React, rtl, dom } = env;
    const h = React.createElement;
    function Saver() {
      const [items, setItems] = React.useState<number[] | null>(null);
      const [saved, setSaved] = React.useState(0);
      React.useEffect(() => {
        let live = true;
        Promise.resolve().then(() => live && setItems(Array.from({ length: 10 }, (_, i) => i)));
        return () => {
          live = false;
        };
      }, []);
      if (items === null) return h("p", null, "Loading…");
      return h(
        "div",
        null,
        h("h2", null, `Loaded ${items.length} items`),
        h(
          "ul",
          null,
          items.map((i) => h("li", { key: i }, `Item ${i}`)),
        ),
        h(
          "button",
          {
            type: "button",
            onClick: () => {
              Promise.resolve().then(() => setSaved((s) => s + 1));
            },
          },
          "Save",
        ),
        h("p", { role: "status" }, saved ? `Saved ${saved}` : "Not saved"),
      );
    }
    let view: any;
    let statusText: string[] = [];
    return {
      beforeEach() {
        statusText = [];
      },
      async run() {
        view = rtl.render(h(Saver));
        await rtl.screen.findByRole("heading", { name: "Loaded 10 items" });
        const button = rtl.screen.getByRole("button", { name: "Save" });
        for (let i = 1; i <= 5; i++) {
          dom.fireEvent.click(button);
          await rtl.waitFor(() => {
            const status = rtl.screen.getByRole("status");
            if (status.textContent !== `Saved ${i}`) throw new Error("not yet");
            statusText.push(status.textContent);
          });
        }
        await rtl.screen.findByText("Item 9");
      },
      verify() {
        eq(statusText.join(","), "Saved 1,Saved 2,Saved 3,Saved 4,Saved 5", "async saves");
      },
      afterEach() {
        view?.unmount();
        view?.container.remove();
        view = null;
      },
    };
  },
};

const churn: Workload = {
  id: "react/mount-unmount-churn",
  title: "Mount/unmount churn of the 20-field form (memory slope)",
  kind: "react",
  iterations: 200,
  warmup: 20,
  setup(env) {
    const { React, rtl, dom } = env;
    const state = { changes: 0, submissions: 0, submitted: null as any };
    const Form = settingsForm(env, state);
    const gc = (globalThis as any).gc as () => void;
    const heap: Array<[number, number]> = [];
    let done = 0;
    let view: any;
    return {
      run() {
        view = rtl.render(React.createElement(Form));
        return dom.getByRole(view.container, "button", { name: "Save" });
      },
      verify(button: any) {
        eq(button.type, "submit", "Save button");
      },
      afterEach() {
        // What auto-cleanup does after each test: render() keeps every container (and its React
        // root) in Testing Library's mounted set until cleanup(), which would read as growth.
        rtl.cleanup();
        view = null;
        done++;
        if (done % 20 === 0 && gc) {
          gc();
          gc();
          heap.push([done, process.memoryUsage().heapUsed]);
        }
      },
      extra(): Record<string, number> {
        // Least-squares slope of heap-after-GC over iterations (warmup included in `done`).
        const pts = heap.slice(1);
        if (pts.length < 3) return {};
        const mx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
        const my = pts.reduce((s, p) => s + p[1], 0) / pts.length;
        let num = 0;
        let den = 0;
        for (const [x, y] of pts) {
          num += (x - mx) * (y - my);
          den += (x - mx) ** 2;
        }
        return { heapSlopeKBPerMount: num / den / 1024 };
      },
    };
  },
};

/**
 * A CSS-in-JS style sheet like the ones Emotion / styled-components / MUI inject into test
 * documents: one or two hashed classes per component, :hover/:focus variants, descendant and
 * child rules scoped under component classes, a few global tag / universal / attribute rules.
 * `n` component classes → about 6n rules.
 */
function cssInJsSheet(n: number): string {
  const rules = [
    "*, *::before, *::after { box-sizing: border-box; }",
    "html { font-size: 16px; } body { margin: 0; font-family: sans-serif; }",
    "[hidden] { display: none !important; }",
    "button { cursor: pointer; } input, textarea { font: inherit; }",
    "form > fieldset { border: 0; } fieldset legend { font-weight: 600; }",
    ".app .toolbar button.primary { color: white; }",
    "ul li + li { margin-top: 4px; }",
  ];
  for (let i = 0; i < n; i++) {
    rules.push(
      `.css-${i} { display: flex; padding: ${i % 8}px; color: rgb(${i % 255}, 10, 20); }`,
      `.css-${i}:hover { color: blue; }`,
      `.css-${i}:focus-visible { outline: 2px solid; }`,
      `.css-${i} > label { font-weight: ${i % 2 ? 400 : 500}; }`,
      `.css-${i} .hint, .theme-dark .css-${i} input { opacity: 0.8; }`,
      `.panel .css-${i} input[type="text"] { border-color: gray; }`,
    );
  }
  return rules.join("\n");
}

/** 40-field styled form under a CSS-in-JS sheet: mount + 3 rerenders with role queries. */
function styledFormWorkload(): Workload {
  const n = 40;
  return {
    id: "react/styled-form-rerender",
    title: "40-field form under a 1,200-rule CSS-in-JS sheet: mount + 3 rerenders with queries",
    kind: "react",
    iterations: 10,
    warmup: 3,
    setup(env) {
      const { React, rtl, dom, document } = env;
      const h = React.createElement;
      const style = document.createElement("style");
      style.textContent = cssInJsSheet(200);
      document.head.append(style);
      const probe = [0, Math.floor(n / 2), n - 1];
      function StyledForm({ revision }: { revision: number }) {
        const fields = [];
        for (let i = 0; i < n; i++) {
          fields.push(
            h(
              "div",
              { key: i, className: `css-${i} field` },
              h("label", { htmlFor: `s-${i}`, className: `css-${100 + (i % 50)}` }, `Field ${i}`),
              h("input", {
                id: `s-${i}`,
                className: `css-${150 + (i % 50)}`,
                readOnly: true,
                value: `v${revision}-${i}`,
              }),
              i % 5 === 0 ? h("span", { className: "hint" }, `Hint for field ${i}`) : null,
            ),
          );
        }
        return h(
          "div",
          { className: "app css-199" },
          h(
            "div",
            { className: "toolbar css-198" },
            h("button", { type: "button", className: "primary css-197" }, "New"),
          ),
          h(
            "div",
            { className: "panel css-196", hidden: revision % 2 === 1 },
            h("button", { type: "button" }, "Hidden action"),
          ),
          h(
            "form",
            { "aria-label": "Styled form", className: "css-195" },
            h("h2", { className: "css-194" }, `Revision ${revision}`),
            h("fieldset", { className: "css-193" }, h("legend", null, "Fields"), fields),
            h("button", { type: "submit", className: "css-192" }, "Submit"),
          ),
        );
      }
      let view: any;
      let values: string[] = [];
      return {
        beforeEach() {
          values = [];
        },
        run() {
          view = rtl.render(h(StyledForm, { revision: 0 }));
          for (let revision = 0; revision < 4; revision++) {
            if (revision > 0) view.rerender(h(StyledForm, { revision }));
            dom.getByRole(view.container, "heading", { name: `Revision ${revision}` });
            for (const i of probe) {
              values.push(dom.getByRole(view.container, "textbox", { name: `Field ${i}` }).value);
            }
            dom.getByRole(view.container, "button", { name: "Submit" });
            values.push(String(dom.queryAllByRole(view.container, "button").length));
          }
        },
        verify() {
          eq(values.length, 16, "queried values");
          for (let revision = 0; revision < 4; revision++) {
            for (let k = 0; k < probe.length; k++) {
              eq(values[revision * 4 + k], `v${revision}-${probe[k]}`, "rerendered value");
            }
            // The hidden panel's button is excluded on odd revisions.
            eq(values[revision * 4 + 3], revision % 2 === 1 ? "2" : "3", "visible buttons");
          }
          eq(env.window.getComputedStyle(view.container.querySelector(".css-0")).display, "flex", "class rule");
          eq(env.window.getComputedStyle(view.container.querySelector("label")).fontWeight, "500", "child rule");
        },
        afterEach() {
          view?.unmount();
          view?.container.remove();
          view = null;
        },
        close() {
          style.remove();
        },
      };
    },
  };
}

export const reactWorkloads: Workload[] = [
  formWorkload(false),
  formWorkload(true),
  editTextWorkload(
    "input",
    "react/type-search-filter",
    "Append a clause to a long controlled search field",
    () => Array.from({ length: 200 }, (_, i) => `project:service-${i}`).join(" OR "),
    " AND status:open",
  ),
  editTextWorkload(
    "textarea",
    "react/type-multiline-notes",
    "Append to a controlled textarea with 1,000 lines of CRLF text",
    () => Array.from({ length: 1_000 }, (_, i) => `Release note ${i} lists the changes for the editor.`).join("\r\n"),
    " published",
  ),
  bigFormWorkload(20),
  bigFormWorkload(100),
  styledFormWorkload(),
  keyedList,
  listPage,
  optionalProps,
  clickRemove,
  pointerRelease,
  dragTextSelection,
  editLabelledFields,
  validateNamedFields,
  tabRadioGroups,
  chooseProject,
  articleLinks(false),
  articleLinks(true),
  stackTrace,
  filterOptions,
  gridIndices,
  groupedPicker,
  textQueries(10, false),
  textQueries(3, true),
  textQueries(10, true),
  textQueries(13, true),
  textQueries(16, true),
  textQueries(20, true),
  textQueries(21, true),
  textQueries(30, true),
  fieldQueries("attribute"),
  fieldQueries("label"),
  iconButtonQueries,
  iconTextButtonQueries("rename"),
  iconTextButtonQueries("unchanged"),
  iconTextButtonQueries("split"),
  jestDomMatchers,
  asyncFlows,
  churn,
];
