/**
 * Property metadata (src/css/properties.ts): the supported property list, inheritance, initial
 * values and legacy aliases, built per property on first use from the generated table
 * (src/css/data/properties.ts).
 *
 * Specs:
 *   CSS Cascading 5 §7.2 inheritance — https://drafts.csswg.org/css-cascade-5/#inheriting
 *   CSS Cascading 5 §7.1 initial values — https://drafts.csswg.org/css-cascade-5/#initial-values
 *   Compatibility §3.2 CSS simple aliases — https://compat.spec.whatwg.org/#css-simple-aliases
 *   CSSOM §6.6.1 CSS property to IDL attribute — https://drafts.csswg.org/cssom/#css-property-to-idl-attribute
 */
import { describe, expect, test, vi } from "vitest";
import { PROPERTY_FLAGS, PROPERTY_INITIALS } from "../../src/css/data/properties.ts";
import { SHORTHANDS } from "../../src/css/shorthands.ts";
import {
  allPropertyNames,
  canonicalPropertyName,
  computedPropertyNames,
  isInherited,
  isSupportedProperty,
  propertyInfo,
} from "../../src/css/properties.ts";

describe("the generated property table — src/css/data/properties.ts", () => {
  test("rows are sorted by name in code unit order, which propertyInfo's binary search relies on", () => {
    const names = allPropertyNames();
    expect(names).toEqual(names.toSorted());
  });

  test("the generated columns have one record per supported name", () => {
    const names = allPropertyNames();
    expect(names).toHaveLength(821);
    expect(new Set(names).size).toBe(names.length);
    expect(PROPERTY_FLAGS).toHaveLength(names.length);
    expect(PROPERTY_FLAGS).toMatch(/^[0-3]+$/);
    const initials = PROPERTY_INITIALS.split("|");
    expect(initials).toHaveLength(names.length);
    for (const [i, name] of names.entries()) {
      expect(propertyInfo(name), name).toEqual({
        inherited: Number(PROPERTY_FLAGS[i]) % 2 === 1,
        initial: initials[i],
      });
    }
  });

  test("repeated lookups share records and unknown properties stay unsupported", () => {
    // Asked again: the same record.
    expect(propertyInfo("display")).toBe(propertyInfo("display"));
    for (const name of ["", "displa", "displayy", "-webkit-", "zzz", "Display", "--custom", "0"]) {
      expect(isSupportedProperty(name), name).toBe(false);
      expect(propertyInfo(name), name).toBeUndefined();
    }
  });
});

describe("§7.2 inheritance and §7.1 initial values — https://drafts.csswg.org/css-cascade-5/#inheriting", () => {
  test("inherited and initial come from the table, with getComputedStyle's serialization of the initial value", () => {
    expect(propertyInfo("color")).toMatchObject({ inherited: true, initial: "rgb(0, 0, 0)" });
    expect(propertyInfo("display")).toMatchObject({ inherited: false, initial: "inline" });
    expect(propertyInfo("visibility")).toMatchObject({ inherited: true, initial: "visible" });
    expect(isInherited("font-size")).toBe(true);
    expect(isInherited("margin-top")).toBe(false);
    // Custom properties inherit; unknown properties do not.
    expect(isInherited("--gap")).toBe(true);
    expect(isInherited("not-a-property")).toBe(false);
  });

  test("the margin shorthand expands to four supported longhands", () => {
    expect(SHORTHANDS.get("margin")).toEqual(["margin-top", "margin-right", "margin-bottom", "margin-left"]);
  });

  test.each([
    ["-webkit-text-size-adjust", "text-size-adjust"],
    ["text-size-adjust", "-webkit-text-size-adjust"],
  ])(
    "the -webkit- alias borrows inheritance and initial value when %s is looked up first — https://compat.spec.whatwg.org/#css-simple-aliases",
    async (first, second) => {
      vi.resetModules();
      const { propertyInfo } = await import("../../src/css/properties.ts");
      expect(propertyInfo(first)).toMatchObject({ inherited: true, initial: "auto" });
      expect(propertyInfo(second)).toMatchObject({ inherited: true, initial: "auto" });
    },
  );

  test("-webkit-user-select has an initial value of auto — https://compat.spec.whatwg.org/#css-simple-aliases", () => {
    const alias = propertyInfo("-webkit-user-select")!;
    expect(alias).toMatchObject({ initial: "auto" });
  });

  const legacyLonghands = allPropertyNames().filter(
    (name, i) =>
      name.startsWith("-webkit-") && propertyInfo(name.slice(8)) !== undefined && Number(PROPERTY_FLAGS[i]) < 2,
  );
  test.each(legacyLonghands)("%s has its own initial value or its standard counterpart's", (name) => {
    const initial = propertyInfo(name)!.initial;
    const baseInitial = propertyInfo(name.slice(8))!.initial;
    expect(initial !== "" || initial === baseInitial).toBe(true);
  });

  test("legacy name aliases: every -webkit- row with a standard counterpart, and no other name — https://drafts.csswg.org/css-cascade-5/#legacy-name-alias", () => {
    const aliases = Object.fromEntries(
      allPropertyNames()
        .map((name) => [name, canonicalPropertyName(name)])
        .filter(([name, target]) => name !== target),
    );
    const plain = (names: string) => names.split(" ").map((name) => [`-webkit-${name}`, name]);
    expect(aliases).toEqual(
      Object.fromEntries([
        ...plain(
          "align-content align-items align-self animation animation-delay animation-direction animation-duration " +
            "animation-fill-mode animation-iteration-count animation-name animation-play-state " +
            "animation-timing-function appearance backface-visibility background-clip background-origin " +
            "background-size border-bottom-left-radius border-bottom-right-radius border-radius " +
            "border-top-left-radius border-top-right-radius box-shadow box-sizing filter flex flex-basis " +
            "flex-direction flex-flow flex-grow flex-shrink flex-wrap justify-content mask mask-clip " +
            "mask-composite mask-image mask-origin mask-position mask-repeat mask-size order perspective " +
            "perspective-origin text-size-adjust transform transform-origin transform-style transition " +
            "transition-delay transition-duration transition-property transition-timing-function user-select",
        ),
        ["-webkit-mask-box-image", "mask-border"],
        ...["outset", "repeat", "slice", "source", "width"].map((s) => [
          `-webkit-mask-box-image-${s}`,
          `mask-border-${s}`,
        ]),
      ]),
    );
    // Not aliases: no standard counterpart, a legacy shorthand of its own, custom properties.
    for (const name of ["-webkit-box-flex", "-webkit-text-stroke", "-webkit-line-clamp", "-webkit-", "--x"])
      expect(canonicalPropertyName(name), name).toBe(name);
  });
});

describe("computed style enumeration — https://drafts.csswg.org/cssom/#dom-window-getcomputedstyle", () => {
  test("computedPropertyNames() is the unprefixed longhands, in table order", () => {
    const expected = allPropertyNames().filter((name, i) => name[0] !== "-" && Number(PROPERTY_FLAGS[i]) < 2);
    expect(expected).toHaveLength(592);
    expect(computedPropertyNames()).toEqual(expected);
    expect(computedPropertyNames()).not.toContain("margin");
    for (const name of SHORTHANDS.get("margin")!) expect(computedPropertyNames()).toContain(name);
  });
});
