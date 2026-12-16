// NodeImpl-level API for @ctrl/dom/testing-library and @ctrl/dom/jest-dom hot paths.
// Not for end users: no stability guarantees.
//
// Typical `*ByRole` loop (see packages/testing-library):
//   const matchesRole = tlRoleMatcher(role, queryFallbacks);
//   for (let n = root.first; n !== null; n = nextInTree(n, root)) {
//     if (n.type !== ELEMENT_NODE) continue;
//     if (!matchesRole(n)) continue;
//     if (!hidden && isInaccessibleImpl(n)) continue;
//     if (name !== undefined && !matches(computeAccessibleNameImpl(n, undefined, 5), ...)) continue;
//   }

export {
  implicitRole,
  implicitRoleJestDom,
  getImplicitRoles,
  roleAttribute,
  tlRole,
  daaGetRole,
  daaExplicitRole,
  daaImplicitRole,
  anyTag,
  type Flavor,
} from "./role.ts";
export {
  computeAccessibleNameImpl,
  computeAccessibleDescriptionImpl,
  computeTextAlternativeImpl,
  fastVisibleContentNameImpl,
  directAriaLabelMayMatch,
  withStyleOverride,
} from "./accname.ts";
export { isInaccessibleImpl, isSubtreeInaccessibleImpl, isInaccessibleWithStyle } from "./hidden.ts";
export { getRolesImpl } from "./roles-list.ts";
export {
  computeAriaSelected,
  computeAriaBusy,
  computeAriaChecked,
  computeAriaPressed,
  computeAriaCurrent,
  computeAriaExpanded,
  computeHeadingLevel,
  computeAriaValueNow,
  computeAriaValueMax,
  computeAriaValueMin,
  computeAriaValueText,
  ariaCheckedState,
  ariaPressedState,
  isDisabledImpl,
} from "./states.ts";
export { labelsOf, labelMapForTree, inputType, isLabelable } from "./forms.ts";
export { isDisplayNone, isVisibilityHidden, isDisplayInline } from "./style.ts";
export { implOf, queryIdRefs } from "./tree.ts";

import { ELEMENT_NODE, hasAsciiWhitespace, TAG_COUNT, tagId, type NodeImpl } from "@ctrl/dom/internal";
import { ROLE_TAGS } from "./data/aria-query.generated.ts";
import { implicitRole, roleAttribute } from "./role.ts";

// Index only the requested roles. Most elements can be accepted or skipped by tag alone.
// Conditional tags (e.g. input) need the full implicit-role check.
const FIXED = 1;
const CONDITIONAL = 2;

interface RoleTags {
  /** FIXED / CONDITIONAL / 0 by tag id (`tagId`); 0 also for id 0, elements outside the table. */
  byTag: Uint8Array;
  /** Bit `c - 0x61` set when a name in the table starts with ASCII lowercase letter `c`. */
  firstLetters: number;
}

const tagsByRole = new Map<string, RoleTags>();
const noTags: RoleTags = { byTag: new Uint8Array(TAG_COUNT), firstLetters: 0 };

function implicitRoleTags(role: string): RoleTags {
  const cached = tagsByRole.get(role);
  if (cached !== undefined) return cached;
  const names = ROLE_TAGS.get(role);
  if (names === undefined) return noTags;
  const tags: RoleTags = { byTag: new Uint8Array(TAG_COUNT), firstLetters: 0 };
  const [fixed, conditional] = names;
  for (const name of fixed) addRoleTag(tags, name, FIXED);
  for (const name of conditional) addRoleTag(tags, name, CONDITIONAL);
  tagsByRole.set(role, tags);
  return tags;
}

function addRoleTag(tags: RoleTags, name: string, kind: number): void {
  tags.byTag[tagId(name)] = kind;
  tags.firstLetters |= 1 << (name.charCodeAt(0) - 0x61);
}

/**
 * The tag id for an element `NodeImpl.tag` leaves at 0 (SVG, MathML, custom elements), which
 * still matches the table when an SVG or MathML element reuses an HTML name (SVG `a`, `title`).
 * The name lookup is skipped when no name in the table starts with the element's first letter.
 */
function untaggedId(impl: NodeImpl, tags: RoleTags): number {
  const c = impl.name.charCodeAt(0) - 0x61;
  if (c >= 0 && c < 26 && (tags.firstLetters & (1 << c)) === 0) return 0;
  return tagId(impl.name);
}

/**
 * Whether any element can have `role`. Upstream filters the elements matching
 * `*[role~="${role}"]` or the tag of an element with that implicit role, and `~=` matches nothing
 * for a value that is empty or contains whitespace
 * (https://drafts.csswg.org/selectors-4/#attribute-representation), so a query for "", " button"
 * or "button link" finds nothing, whatever the `role` attributes say.
 * https://github.com/testing-library/dom-testing-library/blob/v10.4.1/src/queries/role.ts (makeRoleSelector)
 */
function isRoleToken(role: string): boolean {
  // Upstream compares with ===, so a role that is not a string (a RegExp, undefined) equals none.
  return typeof role === "string" && role.length !== 0 && !hasAsciiWhitespace(role);
}

const never = (): boolean => false;

/** Resolve the tag table once for a query over element descendants. */
export function tlRoleMatcher(role: string, queryFallbacks: boolean): (impl: NodeImpl) => boolean {
  if (!isRoleToken(role)) return never;
  const tags = implicitRoleTags(role);
  // One closure site keeps the per-element call monomorphic across roles and fallback modes.
  return (impl) => matchesElementRole(impl, role, queryFallbacks, tags);
}

/**
 * Testing Library's role filter for one element: with a `role` attribute, its first " "-token
 * (or any non-empty token with `queryFallbacks`) must equal `role`; otherwise the implicit
 * role must.
 */
export function tlRoleMatches(impl: NodeImpl, role: string, queryFallbacks: boolean): boolean {
  if (impl.type !== ELEMENT_NODE || !isRoleToken(role)) return false;
  return matchesElementRole(impl, role, queryFallbacks, implicitRoleTags(role));
}

function matchesElementRole(impl: NodeImpl, role: string, queryFallbacks: boolean, tags: RoleTags): boolean {
  const value = roleAttribute(impl);
  if (value !== null) return explicitRoleMatches(value, role, queryFallbacks);
  const match = tags.byTag[impl.tag !== 0 ? impl.tag : untaggedId(impl, tags)];
  return match === FIXED || (match === CONDITIONAL && implicitRole(impl) === role);
}

function explicitRoleMatches(value: string, role: string, queryFallbacks: boolean): boolean {
  if (!queryFallbacks) {
    const len = role.length;
    return value === role || (value.length > len && value.charCodeAt(len) === 0x20 && value.startsWith(role));
  }
  let start = 0;
  const len = value.length;
  while (start <= len) {
    let end = value.indexOf(" ", start);
    if (end === -1) end = len;
    if (end > start && end - start === role.length && value.startsWith(role, start)) return true;
    start = end + 1;
  }
  return false;
}
