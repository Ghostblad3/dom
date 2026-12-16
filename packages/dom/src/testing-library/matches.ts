// Port of @testing-library/dom src/matches.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/matches.ts

import { classifyText, isRegExpWhitespace, normalizeText, WHITESPACE_RUN } from "../text-whitespace.ts";

export type MatcherFunction = (content: string, element: any) => boolean;
export type Matcher = MatcherFunction | RegExp | number | string;
export type NormalizerFn = (text: string) => string;

export interface DefaultNormalizerOptions {
  trim?: boolean;
  collapseWhitespace?: boolean;
}

export interface NormalizerOptions extends DefaultNormalizerOptions {
  normalizer?: NormalizerFn;
}

export interface MatcherOptions {
  exact?: boolean;
  trim?: boolean;
  collapseWhitespace?: boolean;
  normalizer?: NormalizerFn;
  suggest?: boolean;
}

function assertNotNullOrUndefined<T>(matcher: T): asserts matcher is NonNullable<T> {
  if (matcher === null || matcher === undefined) {
    throw new Error(
      `It looks like ${matcher} was passed instead of a matcher. Did you do something like getByText(${matcher})?`,
    );
  }
}

export function fuzzyMatches(
  textToMatch: string | null,
  node: any,
  matcher: Matcher | null,
  normalizer: NormalizerFn,
): boolean {
  if (typeof textToMatch !== "string") {
    return false;
  }
  assertNotNullOrUndefined(matcher);

  const normalizedText = normalizer(textToMatch);

  if (typeof matcher === "string" || typeof matcher === "number") {
    return normalizedText.toLowerCase().includes(matcher.toString().toLowerCase());
  } else if (typeof matcher === "function") {
    return matcher(normalizedText, node);
  } else {
    return matchRegExp(matcher, normalizedText);
  }
}

export function matches(
  textToMatch: string | null,
  node: any,
  matcher: Matcher | null,
  normalizer: NormalizerFn,
): boolean {
  if (typeof textToMatch !== "string") {
    return false;
  }
  assertNotNullOrUndefined(matcher);

  const normalizedText = normalizer(textToMatch);
  if (matcher instanceof Function) {
    return matcher(normalizedText, node);
  } else if (matcher instanceof RegExp) {
    return matchRegExp(matcher, normalizedText);
  } else {
    return normalizedText === String(matcher);
  }
}

export function getDefaultNormalizer({
  trim = true,
  collapseWhitespace = true,
}: DefaultNormalizerOptions = {}): NormalizerFn {
  if (!collapseWhitespace) return trim ? (text) => text.trim() : (text) => text;
  return (text) => normalizeText(text, trim);
}

export const defaultNormalizer = getDefaultNormalizer();

function hasRegExpWhitespace(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (isRegExpWhitespace(s.charCodeAt(i))) return true;
  return false;
}

function isPlainAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) >= 0x80) return false;
  return true;
}

/** Allocation-free case-insensitive substring check when both `haystack` and lowercase `needle` are pure ASCII. */
function asciiIncludesLowerKnown(haystack: string, needle: string): boolean {
  const hLen = haystack.length;
  const nLen = needle.length;
  if (nLen === 0) return true;
  if (hLen < nLen) return false;
  const first = needle.charCodeAt(0);
  const firstUpper = first >= 0x61 && first <= 0x7a ? first - 32 : first;
  const lastIdx = nLen - 1;
  const last = needle.charCodeAt(lastIdx);
  const lastUpper = last >= 0x61 && last <= 0x7a ? last - 32 : last;
  const limit = hLen - nLen;
  outer: for (let i = 0; i <= limit; i++) {
    const ch = haystack.charCodeAt(i);
    if (ch !== first && ch !== firstUpper) continue;
    const endCh = haystack.charCodeAt(i + lastIdx);
    if (endCh !== last && endCh !== lastUpper) continue;
    for (let j = 1; j < lastIdx; j++) {
      let hc = haystack.charCodeAt(i + j);
      if (hc >= 0x41 && hc <= 0x5a) hc += 32;
      if (hc !== needle.charCodeAt(j)) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * `matches` (or `fuzzyMatches` when not `exact`) bound to one query's matcher and normalizer.
 * Ours: queries call it for every candidate element, so the common cases pre-check the matcher
 * once and reject most candidates without normalizing or lowercasing them.
 */
export function textMatcher(
  exact: boolean,
  matcher: Matcher,
  normalizer: NormalizerFn,
): (textToMatch: string | null, node: any) => boolean {
  if (!exact) {
    if (typeof matcher === "string" || typeof matcher === "number") {
      const needle = String(matcher).toLowerCase();
      const nLen = needle.length;
      const ascii = isPlainAscii(needle);
      if (normalizer === defaultNormalizer) {
        // Both shortcuts below hold for an ASCII needle only, because of what toLowerCase does
        // to other text (https://tc39.es/ecma262/#sec-string.prototype.tolowercase):
        // - Lowercasing gives at most one ASCII character per code unit of the text, so a text
        //   shorter than an ASCII needle cannot contain it. U+0130 İ lowercases to two code
        //   units, so a text can be shorter than a needle it contains ("İ" holds "i̇").
        // - Normalizing changes whitespace only, and an ASCII needle without whitespace is in the
        //   raw text exactly when it is in the normalized one. Σ lowercases to σ or ς depending on
        //   what follows it, and U+FEFF is whitespace here but case-ignorable there, so the
        //   lowercased raw and normalized texts can differ outside whitespace.
        const searchRaw = ascii && !hasRegExpWhitespace(needle);
        return (textToMatch) => {
          if (typeof textToMatch !== "string") return false;
          if (nLen === 0) return true;
          if (ascii && textToMatch.length < nLen) return false;
          const kind = classifyText(textToMatch);
          // ASCII text lowercases to ASCII text.
          if (kind === 0) {
            if (!ascii) return false;
            // The scan restarts at every offset: fine for the short needles queries use, quadratic
            // for a long needle that keeps almost matching, where the engine's search is not.
            return nLen <= 32
              ? asciiIncludesLowerKnown(textToMatch, needle)
              : textToMatch.toLowerCase().includes(needle);
          }
          const norm = kind === 2 && !searchRaw ? textToMatch.trim().replace(WHITESPACE_RUN, " ") : textToMatch;
          return norm.toLowerCase().includes(needle);
        };
      }
      return (textToMatch) => {
        if (typeof textToMatch !== "string") return false;
        return normalizer(textToMatch).toLowerCase().includes(needle);
      };
    }
    return (textToMatch, node) => fuzzyMatches(textToMatch, node, matcher, normalizer);
  }
  if (normalizer === defaultNormalizer) {
    if (isPlainRegExp(matcher)) {
      // Ours: a plain RegExp (no `g`/`y`, RegExp.prototype's exec) tests without side effects, so
      // the many candidates whose text is empty (rows, cells holding only elements, inputs) share
      // one test of "" instead of a normalize and a test each.
      let empty: boolean | undefined;
      return (textToMatch) => {
        if (typeof textToMatch !== "string") return false;
        if (textToMatch.length === 0) return (empty ??= matcher.test(""));
        return matcher.test(defaultNormalizer(textToMatch));
      };
    }
    if (typeof matcher === "string" || typeof matcher === "number") {
      const m = String(matcher);
      if (classifyText(m) === 2) return () => false;
      const length = m.length;
      const first = m.charCodeAt(0);
      const last = m.charCodeAt(length - 1);
      const hasSpace = m.indexOf(" ") !== -1;
      return (textToMatch) => {
        if (typeof textToMatch !== "string") return false;
        const tLen = textToMatch.length;
        if (tLen < length) return false;
        // Labels and test IDs often share a prefix. Check the last character
        // first, allowing whitespace at either end for the normalizer.
        if (length !== 0) {
          const cl = textToMatch.charCodeAt(tLen - 1);
          if (cl !== last && !isRegExpWhitespace(cl)) return false;
          const c0 = textToMatch.charCodeAt(0);
          if (c0 !== first && !isRegExpWhitespace(c0)) return false;
        }
        if (tLen === length) {
          if (textToMatch === m) return true;
          if (!hasSpace) return false;
        }
        return defaultNormalizer(textToMatch) === m;
      };
    }
  }
  return (textToMatch, node) => matches(textToMatch, node, matcher, normalizer);
}

/** True when `matcher` is a pure string, number, or side-effect-free RegExp (safe to pre-test before visibility). */
export function isPureTextMatcher(matcher: unknown): boolean {
  return typeof matcher === "string" || typeof matcher === "number" || isPlainRegExp(matcher);
}

/** Exact matcher with no normalization (used by ByRole for `name` / `description`, already flat). */
export function exactIdentityMatcher(matcher: Matcher): (textToMatch: string | null, node: any) => boolean {
  if (typeof matcher === "string" || typeof matcher === "number") {
    const m = String(matcher);
    return (textToMatch) => textToMatch === m;
  }
  if (isPlainRegExp(matcher)) {
    return (textToMatch) => typeof textToMatch === "string" && matcher.test(textToMatch);
  }
  if (typeof matcher === "function") {
    return (textToMatch, node) => typeof textToMatch === "string" && matcher(textToMatch, node);
  }
  return (textToMatch, node) => matches(textToMatch, node, matcher, identityNormalizer);
}

const identityNormalizer: NormalizerFn = (text) => text;

/** `makeNormalizer` taking the options positionally, so callers need no options object. */
export function resolveNormalizer(
  trim: boolean | undefined,
  collapseWhitespace: boolean | undefined,
  normalizer: NormalizerFn | undefined,
): NormalizerFn {
  if (!normalizer) {
    if ((trim === undefined || trim) && (collapseWhitespace === undefined || collapseWhitespace))
      return defaultNormalizer;
    return getDefaultNormalizer({ trim, collapseWhitespace });
  }
  if (typeof trim !== "undefined" || typeof collapseWhitespace !== "undefined") {
    throw new Error(
      "trim and collapseWhitespace are not supported with a normalizer. " +
        "If you want to use the default trim and collapseWhitespace logic in your normalizer, " +
        'use "getDefaultNormalizer({trim, collapseWhitespace})" and compose that into your normalizer',
    );
  }
  return normalizer;
}

/**
 * Constructs a normalizer to pass to functions in matches.ts
 * @param trim The user-specified value for `trim`, without any defaulting having been applied
 * @param collapseWhitespace The user-specified value for `collapseWhitespace`, without any defaulting having been applied
 * @param normalizer The user-specified normalizer
 */
export function makeNormalizer({ trim, collapseWhitespace, normalizer }: NormalizerOptions): NormalizerFn {
  return resolveNormalizer(trim, collapseWhitespace, normalizer);
}

const regExpExec = RegExp.prototype.exec;

/** A RegExp whose `test` has no side effects: no `g`/`y` (lastIndex), RegExp.prototype's own exec. */
function isPlainRegExp(matcher: unknown): matcher is RegExp {
  return (
    matcher instanceof RegExp &&
    !matcher.global &&
    !matcher.sticky &&
    Object.getPrototypeOf(matcher) === RegExp.prototype &&
    !Object.hasOwn(matcher, "exec") &&
    !Object.hasOwn(matcher, "test") &&
    RegExp.prototype.exec === regExpExec &&
    RegExp.prototype.test === regExpTest
  );
}

const regExpTest = RegExp.prototype.test;

function matchRegExp(matcher: RegExp, text: string): boolean {
  const match = matcher.test(text);
  if (matcher.global && matcher.lastIndex !== 0) {
    console.warn(
      `To match all elements we had to reset the lastIndex of the RegExp because the global flag is enabled. We encourage to remove the global flag from the RegExp.`,
    );
    matcher.lastIndex = 0;
  }
  return match;
}
