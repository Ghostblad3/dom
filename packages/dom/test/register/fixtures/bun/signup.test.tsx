// Run by test/register.test.ts as `bun test` in this directory (bunfig.toml preloads @ctrl/dom/register).
import { expect, spyOn, test } from "bun:test";
import { createElement } from "react";
import * as matchers from "@ctrl/dom/jest-dom/matchers";
import * as dom from "@ctrl/dom";
import { render, screen } from "@ctrl/dom/react";
import userEvent from "@ctrl/dom/user-event";
import { Signup } from "../signup.ts";

expect.extend(matchers as never);

declare module "bun:test" {
  interface Matchers<T> {
    toBeDisabled(): T;
    toBeEmptyDOMElement(): T;
    toHaveValue(value: unknown): T;
    toHaveTextContent(text: string | RegExp): T;
  }
}

test("indexed collections start with a getter before use and grow with their contents", () => {
  // Adding the first indexed getter after instantiation slows unrelated arrays in Bun.
  for (const ctor of [HTMLCollection, DOMTokenList, NamedNodeMap]) {
    expect(Object.getOwnPropertyDescriptor(ctor.prototype, "0")?.get).toBeFunction();
  }
  const root = document.createElement("div");
  root.innerHTML = '<i class="first second"></i>'.repeat(300);
  const children = root.children;
  expect(children.length).toBe(300);
  expect(children[299]).toBe(root.lastChild);
  expect(children[0].attributes[0].name).toBe("class");
  expect(children[0].classList[1]).toBe("second");
  const next = children[1];
  children[0].remove();
  expect(children[0]).toBe(next);
  expect(children[299]).toBeUndefined();
});

test("the window is the global and the bridged DOM instance", () => {
  expect(globalThis.HTMLElement).toBe(dom.HTMLElement);
  expect(document.body).toBeInstanceOf(dom.HTMLElement);
});

test("Bun keeps React's original key accessors and warns once", () => {
  const first = createElement("div", { key: "first" });
  const second = createElement("div", { key: "second" });
  const getter = (props: object) => Object.getOwnPropertyDescriptor(props, "key")?.get;
  expect(getter(first.props)).toBeFunction();
  expect(getter(first.props)).not.toBe(getter(second.props));

  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(Reflect.get(first.props, "key")).toBeUndefined();
    expect(Reflect.get(second.props, "key")).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain("`key` is not a prop");
  } finally {
    error.mockRestore();
  }
});

test("render, type, submit with jest-dom matchers", async () => {
  const user = userEvent.setup();
  render(<Signup />);
  expect(screen.getByRole("button", { name: "Sign up" })).toBeDisabled();
  await user.type(screen.getByLabelText("Name"), "Ada");
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Ada");
  const start = Date.now();
  await user.click(screen.getByRole("button"));
  expect(await screen.findByRole("status")).toHaveTextContent("Welcome, Ada!");
  expect(Date.now() - start).toBeGreaterThanOrEqual(500);
});

test("auto cleanup unmounted the previous test's render", () => {
  expect(document.body).toBeEmptyDOMElement();
});
