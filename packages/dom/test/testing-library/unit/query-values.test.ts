import { expect, test, vi } from "vitest";
import { implOf } from "../../../src/testing-library/helpers.ts";
import { defaultNormalizer, textMatcher } from "../../../src/testing-library/matches.ts";
import { QueryValues } from "../../../src/testing-library/query-values.ts";

test("short batches scan, and a warmed index survives a rename", () => {
  const values = new QueryValues(0);
  const node = implOf(document.createElement("p"));
  const match = vi.fn(textMatcher(true, "Row 0", defaultNormalizer));
  const query = () => values.collect(match, [], "Row 0", defaultNormalizer);

  for (let version = 0; version < 4; version++) {
    if (version) expect(values.reuse(version)).toBe(true);
    for (let i = 0; i < 100; i++) values.add(`Row ${i + version * 100}`, node);
    values.finish();
    match.mockClear();
    for (let i = 0; i < 16; i++) query();
    expect(match).toHaveBeenCalledTimes(1600);
  }

  for (let i = 0; i < 50; i++) query();
  expect(values.reuse(4)).toBe(true);
  values.add("  Row\t0 ", node);
  for (let i = 301; i < 400; i++) values.add(`Row ${i}`, node);
  values.finish();
  match.mockClear();
  expect(query()).toEqual([node.node]);
  expect(match).not.toHaveBeenCalled();
});
