import { expect, test } from "vitest";
import { implOf } from "../../../src/testing-library/helpers.ts";
import { defaultNormalizer, textMatcher } from "../../../src/testing-library/matches.ts";
import { QueryValues } from "../../../src/testing-library/query-values.ts";

test("exact indexing favors sustained reads over isolated busy batches", () => {
  const values = new QueryValues(0);
  const node = implOf(document.createElement("p"));
  const match = textMatcher(true, "Row 0", defaultNormalizer);

  function batch(version: number, reads: number) {
    if (version) expect(values.reuse(version)).toBe(true);
    for (let i = 0; i < 100; i++) values.add(`Row ${i}`, node);
    values.finish();

    let scans = 0;
    const countScan: typeof match = (text, element) => {
      if (text === "Row 0") scans++;
      return match(text, element);
    };
    for (let i = 0; i < reads; i++) values.collect(countScan, [], "Row 0", defaultNormalizer);
    return scans;
  }

  expect(batch(0, 16)).toBe(16);
  expect(batch(1, 16)).toBe(16);
  expect(batch(2, 20)).toBe(20);
  expect(batch(3, 12)).toBe(12);
  expect(batch(4, 60)).toBeLessThan(60);
  expect(batch(5, 30)).toBeLessThan(30);
  expect(batch(6, 30)).toBeLessThan(16);
  expect(batch(7, 2)).toBe(2);
  expect(batch(8, 16)).toBe(16);
});
