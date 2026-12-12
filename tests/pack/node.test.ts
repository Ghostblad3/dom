// (n) node:test, `node --import @ctrl/dom/register --test node.test.ts`: React + @ctrl/dom/react +
// /user-event, asserted with node:assert and with @ctrl/dom/jest-dom/matchers on the standalone
// `expect` package. Node strips the types but does not transform JSX, so the component is app.cjs.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { expect } from "expect";
import * as matchers from "@ctrl/dom/jest-dom/matchers";
import * as dom from "@ctrl/dom";
import { render, screen } from "@ctrl/dom/react";
import userEvent from "@ctrl/dom/user-event";
import app from "./app.cjs";

expect.extend(matchers);

test("one @ctrl/dom: the globals are the registered window's", () => {
  assert.ok(document.body instanceof dom.HTMLElement);
  assert.ok(document instanceof dom.Document);
  assert.equal(globalThis.HTMLElement, dom.HTMLElement);
});

test("ESM and CommonJS retain the public user-event action names", () => {
  const require = createRequire(import.meta.url);
  for (const api of [userEvent, require("@ctrl/dom/user-event").userEvent]) {
    const user = api.setup();
    assert.equal(api.setup.name, "setupMain");
    assert.equal(user.setup.name, "bound setupSub");
    for (const name of Object.keys(user)) {
      if (name === "setup") continue;
      assert.equal(api[name].name, name);
      assert.equal(user[name].name, name);
    }
  }
});

test("direct user-event actions preserve the async wrapper and shared input state", async () => {
  const { configure, getConfig } = await import("@ctrl/dom/testing-library");
  const { asyncWrapper } = getConfig();
  const require = createRequire(import.meta.url);
  const button = document.body.appendChild(document.createElement("button"));
  const shifts: boolean[] = [];
  button.addEventListener("click", (event) => shifts.push(event.shiftKey));
  let calls = 0;
  try {
    configure({
      asyncWrapper: async (fn) => {
        calls++;
        return fn();
      },
    });
    for (const api of [userEvent, require("@ctrl/dom/user-event").userEvent]) {
      const keyboardState = await api.keyboard("{Shift>}", { delay: null });
      const options = { delay: null, keyboardState };
      await api.click(button, options);
      assert.equal(await api.keyboard("{/Shift}", options), keyboardState);
      await api.click(button, options);
    }
    assert.deepEqual(shifts, [true, false, true, false]);
    assert.equal(calls, 8);
  } finally {
    configure({ asyncWrapper });
    button.remove();
  }
});

test("import and require share Testing Library configuration, ARIA and matchers", async () => {
  const require = createRequire(import.meta.url);
  const esm = await import("@ctrl/dom/testing-library");
  const cjs = require("@ctrl/dom/testing-library");
  const { testIdAttribute } = esm.getConfig();
  const container = document.createElement("div");
  container.innerHTML = '<button data-qa="save">Save</button>';
  try {
    cjs.configure({ testIdAttribute: "data-qa" });
    assert.equal(esm.getByTestId(container, "save"), container.firstChild);
  } finally {
    cjs.configure({ testIdAttribute });
  }
  assert.equal((await import("@ctrl/dom/aria")).roles, require("@ctrl/dom/aria").roles);
  assert.equal(matchers.toHaveRole, require("@ctrl/dom/jest-dom/matchers").toHaveRole);
});

test("both formats retain matcher names in errors and query names in suggestions", async () => {
  const require = createRequire(import.meta.url);
  const container = document.createElement("div");
  container.innerHTML = "<button>Save</button>";
  for (const api of [await import("@ctrl/dom/testing-library"), require("@ctrl/dom/testing-library")]) {
    assert.equal(api.getByRole(container, "button", { suggest: true }), container.firstChild);
    assert.throws(() => api.getByText(container, "Save", { suggest: true }), /getByRole\('button'/);
  }
  for (const api of [require("@ctrl/dom/jest-dom/matchers"), matchers]) {
    for (const name of Object.keys(api)) assert.equal(api[name].name, name);
    expect.extend(api);
    assert.throws(() => expect(null).toHaveRole("button"), /toHaveRole/);
  }
});

test("both formats retain screen and render result method names", async () => {
  const require = createRequire(import.meta.url);
  for (const api of [await import("@ctrl/dom/react/pure"), require("@ctrl/dom/react/pure")]) {
    assert.equal(api.screen.debug.name, "debug");
    assert.equal(api.screen.logTestingPlaygroundURL.name, "logTestingPlaygroundURL");
    try {
      const view = api.render(null);
      for (const name of ["debug", "rerender", "unmount", "asFragment"]) assert.equal(view[name].name, name);
      const hook = api.renderHook(() => new Error().stack);
      assert.equal(hook.rerender.name, "rerender");
      assert.match(hook.result.current, /\bTestComponent\b/);
    } finally {
      api.cleanup();
    }
  }
});

test("render, type, click, assert", async () => {
  const user = userEvent.setup();
  render(app.h(app.Signup));
  const button = screen.getByRole("button", { name: "Sign up" }) as HTMLButtonElement;
  assert.equal(button.disabled, true);
  await user.type(screen.getByLabelText("Name"), "Ada");
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Ada");
  await user.click(screen.getByRole("checkbox", { name: "Subscribe" }));
  expect(screen.getByRole("checkbox")).toBeChecked();
  await user.click(button);
  expect(await screen.findByRole("status")).toHaveTextContent("Welcome, Ada!");
});

test("Testing Library's auto cleanup ran after the previous test", () => {
  expect(document.body).toBeEmptyDOMElement();
});
