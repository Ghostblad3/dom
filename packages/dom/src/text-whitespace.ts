/**
 * Whether code unit `c` is matched by the RegExp `\s` class, which is also the set
 * `String.prototype.trim` removes (https://tc39.es/ecma262/#sec-compiletocharset — WhiteSpace
 * and LineTerminator).
 */
export function isRegExpWhitespace(c: number): boolean {
  if (c <= 0x20) return c === 0x20 || (c >= 0x09 && c <= 0x0d);
  if (c < 0xa0) return false;
  return (
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

// 0 = unchanged ASCII, 1 = unchanged with non-ASCII, 2 = needs normalization.
// Fuzzy matching uses the ASCII result to avoid allocating a lowercase copy.
export function classifyText(s: string, trim = true): number {
  const len = s.length;
  if (len === 0) return 0;
  if (trim && (isRegExpWhitespace(s.charCodeAt(0)) || isRegExpWhitespace(s.charCodeAt(len - 1)))) return 2;
  let kind = 0;
  let prevSpace = false;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x20) {
      if (prevSpace) return 2;
      prevSpace = true;
    } else {
      if (c >= 0x80) kind = 1;
      if ((c < 0x20 || c >= 0xa0) && isRegExpWhitespace(c)) return 2;
      prevSpace = false;
    }
  }
  return kind;
}

export const WHITESPACE_RUN = /\s+/g;

export function normalizeText(text: string, trim = true): string {
  if (classifyText(text, trim) !== 2) return text;
  return (trim ? text.trim() : text).replace(WHITESPACE_RUN, " ");
}
