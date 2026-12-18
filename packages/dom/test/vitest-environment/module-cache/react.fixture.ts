import { isProxy } from "node:util/types";
import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import { expect, test } from "vitest";

test("imports React without Vitest's CommonJS proxy", () => {
  expect(typeof React.createElement).toBe("function");
  expect(typeof ReactDOM.createPortal).toBe("function");
  expect(typeof ReactDOMClient.createRoot).toBe("function");
  for (const mod of [React, ReactDOM, ReactDOMClient]) expect(isProxy(mod)).toBe(false);
});
