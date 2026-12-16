import { expect, test } from "vitest";
import { compareFailures, parseReport, roundOrder, testSelection, validateSamples } from "./results.ts";

test("rotates the first mode and preserves the requested order for the next cycle", () => {
  const modes = ["jsdom", "ctrl-dom", "ctrl-dom-full"];
  expect([1, 2, 3, 4].map((round) => roundOrder(modes, round))).toEqual([
    modes,
    ["ctrl-dom", "ctrl-dom-full", "jsdom"],
    ["ctrl-dom-full", "jsdom", "ctrl-dom"],
    modes,
  ]);
  expect(roundOrder(["jsdom", "ctrl-dom"], 2)).toEqual(["ctrl-dom", "jsdom"]);
});

function report(...tests: [string, string][]) {
  const assertionResults = tests.map(([fullName, status]) => ({ fullName, status }));
  return parseReport({ startTime: 1, testResults: [{ name: "/checkout/a.test.ts", assertionResults }] }, "/checkout");
}

test("checks names and skips even when counts match, ignoring execution order and pass vs fail", () => {
  const selection = (...tests: [string, string][]) => testSelection(report(...tests).assertions);
  const original = selection(["A", "passed"], ["B", "pending"]);
  expect(selection(["B", "skipped"], ["A", "failed"])).toBe(original);
  expect(selection(["A", "pending"], ["B", "passed"])).not.toBe(original);
  expect(selection(["C", "passed"], ["B", "pending"])).not.toBe(original);
});

test("keeps both copies of the same test title", () => {
  const run = report(["A", "passed"], ["A", "failed"]);
  expect(run.assertions.size).toBe(2);
  expect(run.assertions.get("a.test.ts :: A [2]")?.status).toBe("failed");
});

test("rejects interrupted rounds, partial samples and earlier guard failures", () => {
  const run = { runId: "a", round: 2, rounds: 2, guards: [], wallSamples: [101, 102], rssSamples: [200, 201] };
  expect(() => validateSamples(run, "suite")).not.toThrow();
  for (const change of [
    { runId: "" },
    { round: 1 },
    { wallSamples: [101] },
    { rssSamples: [200] },
    { wallSamples: [0, 102] },
    { guards: ["wrong environment"] },
  ])
    expect(() => validateSamples({ ...run, ...change }, "suite")).toThrow(/suite/);
});

test("a passing last round cannot hide a failure or claim a fix", () => {
  const baseline = { failing: ["still intermittent", "fixed"], flaky: ["known race"] };
  const run = { failing: ["known race"], unstable: ["still intermittent", "new race"] };
  expect(compareFailures(baseline, run)).toEqual({ newlyFailing: ["new race"], fixed: ["fixed"] });
  expect(compareFailures(run, run).newlyFailing).toEqual([]);
  expect(compareFailures(run, { failing: ["new race"] }).newlyFailing).toEqual(["new race"]);
});
