// Port of @testing-library/dom src/queries/role.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/queries/role.ts
//
// Upstream: querySelectorAll(<role selector list>) → filter role → filter state → compute
// names for every candidate → isInaccessible with getComputedStyle per ancestor.
// Here: one NodeImpl walk; the role test reads the `role` attribute record or asks the
// backend for the implicit role; the (cheap, memoized per query) accessibility check runs
// before the accessible name, which is only computed for role- and state-matching, visible
// candidates. Filters are pure, so the reordering does not change results.

import {
  ariaAttr,
  attr,
  ELEMENT_NODE,
  F_ARIA_ATTRS,
  F_HIDDEN_OR_POPOVER,
  HTML_NS,
  firstElementChild,
  nextElementInTree,
  nextSkippingChildren,
  type NodeImpl,
} from "@ctrl/dom/internal";
import { aria, styleOverride } from "../aria.ts";
import {
  computeAriaSelected,
  computeAriaBusy,
  computeAriaChecked,
  computeAriaPressed,
  computeAriaCurrent,
  computeAriaExpanded,
  computeAriaValueNow,
  computeAriaValueMax,
  computeAriaValueMin,
  computeAriaValueText,
  computeHeadingLevelImpl,
  prettyRoles,
  isInaccessibleImpl,
} from "../role-helpers.ts";
import { wrapAllByQueryWithSuggestion, buildQueries, type GetErrorFunction } from "../query-helpers.ts";
import { checkContainerType, implOf, NO_OPTIONS } from "../helpers.ts";
import { exactIdentityMatcher, isPureTextMatcher, matches, type Matcher } from "../matches.ts";
import { getConfig } from "../config.ts";
import { envDebugFormat } from "../agent-debug.ts";
import { roleCandidates } from "../candidates.ts";

export interface ByRoleOptions {
  suggest?: boolean;
  hidden?: boolean;
  selected?: boolean;
  busy?: boolean;
  checked?: boolean;
  pressed?: boolean;
  current?: boolean | string;
  expanded?: boolean;
  level?: number;
  value?: { now?: number; min?: number; max?: number; text?: Matcher };
  queryFallbacks?: boolean;
  name?: string | RegExp | ((accessibleName: string, element: any) => boolean);
  description?: string | RegExp | ((accessibleDescription: string, element: any) => boolean);
}

const identity = (text: string) => text;

function assertSupported(role: string, prop: string): void {
  // guard against unknown roles
  if (!aria.roleSupportsProp(role, prop)) {
    throw new Error(`"${prop}" is not supported on role "${role}".`);
  }
}

function readState({
  selected,
  busy,
  checked,
  pressed,
  current,
  level,
  expanded,
  value: { now: valueNow, min: valueMin, max: valueMax, text: valueText } = NO_OPTIONS,
}: ByRoleOptions): StateFilter | null {
  const hasState =
    selected !== undefined ||
    busy !== undefined ||
    checked !== undefined ||
    pressed !== undefined ||
    current !== undefined ||
    level !== undefined ||
    expanded !== undefined ||
    valueNow !== undefined ||
    valueMin !== undefined ||
    valueMax !== undefined ||
    valueText !== undefined;
  return hasState
    ? {
        selected,
        busy,
        checked,
        pressed,
        current,
        level,
        expanded,
        valueNow,
        valueMin,
        valueMax,
        valueText,
      }
    : null;
}

function validateState(
  role: string,
  { selected, busy, checked, pressed, current, level, valueNow, valueMax, valueMin, valueText, expanded }: StateFilter,
): void {
  if (selected !== undefined) assertSupported(role, "aria-selected");
  if (busy !== undefined) assertSupported(role, "aria-busy");
  if (checked !== undefined) assertSupported(role, "aria-checked");
  if (pressed !== undefined) assertSupported(role, "aria-pressed");
  if (current !== undefined) assertSupported(role, "aria-current");
  if (level !== undefined) {
    // guard against using `level` option with any role other than `heading`
    if (role !== "heading") {
      throw new Error(`Role "${role}" cannot have "level" property.`);
    }
  }
  if (valueNow !== undefined) assertSupported(role, "aria-valuenow");
  if (valueMax !== undefined) assertSupported(role, "aria-valuemax");
  if (valueMin !== undefined) assertSupported(role, "aria-valuemin");
  if (valueText !== undefined) assertSupported(role, "aria-valuetext");
  if (expanded !== undefined) assertSupported(role, "aria-expanded");
}

function queryAllByRole(container: any, role: any, options: ByRoleOptions = NO_OPTIONS): any[] {
  const { hidden = getConfig().defaultHidden, name, description, queryFallbacks = false } = options;
  const state = readState(options);
  checkContainerType(container);
  if (state !== null) validateState(role, state);
  const pseudo = getConfig().computedStyleSupportsPseudoElements;
  const root = implOf(container);
  const out: any[] = [];
  // Upstream reads styles through `window.getComputedStyle`; a user-replaced one (checked once
  // per query) takes the slow path with upstream's per-query `subtreeIsInaccessibleCache`.
  const gcs = styleOverride(root);
  const memo = gcs !== null && hidden === false ? new Map<NodeImpl, boolean>() : null;

  const matchesRole = aria.roleMatcher(role, queryFallbacks);
  const nameMatch = name !== undefined ? exactIdentityMatcher(name as Matcher) : null;
  const descMatch = description !== undefined ? exactIdentityMatcher(description as Matcher) : null;
  const checkVisible = hidden === false;
  const fastHidden = checkVisible && gcs === null;
  // Skipping a hidden container's subtree leaves its elements out of the state filter, which
  // upstream runs before the hidden one: fine unless the filter is user code or a stateful RegExp.
  const pruneHidden = fastHidden && (state?.valueText === undefined || isPureTextMatcher(state.valueText));
  const canPrecheckName =
    fastHidden && !pseudo && nameMatch !== null && isPureTextMatcher(name) && !nameMatch("", null);
  for (let el = firstElementChild(root); el !== null;) {
    // Skip entire subtrees excluded by `hidden` or `aria-hidden="true"` on containers
    // (elements that actually hold child elements, so leaf controls pay no attribute scan).
    if (
      pruneHidden &&
      (el.flags & (F_ARIA_ATTRS | F_HIDDEN_OR_POPOVER)) !== 0 &&
      el.first !== null &&
      (el.first.type === ELEMENT_NODE || el.first !== el.last) &&
      (((el.flags & F_ARIA_ATTRS) !== 0 && ariaAttr(el, "aria-hidden") === "true") ||
        (el.ns === HTML_NS && attr(el, "hidden") !== null))
    ) {
      el = nextSkippingChildren(el, root);
      if (el !== null && el.type !== ELEMENT_NODE) el = nextElementInTree(el, root);
      continue;
    }
    if (matchesRole(el) && (state === null || matchesState(el, state))) {
      // A definite mismatch skips visibility. A definite match still needs the visibility
      // and description checks, but only an unresolved name needs the full computation.
      const prechecked = canPrecheckName ? aria.precheckName(el, name, nameMatch!) : null;
      if (
        prechecked !== false &&
        (!checkVisible || !(gcs === null ? isInaccessibleImpl(el) : aria.isInaccessibleWithStyle(el, gcs, memo))) &&
        (prechecked === true ||
          nameMatch === null ||
          nameMatch(aria.computeAccessibleName(el, pseudo, gcs, fastHidden), el.node)) &&
        (descMatch === null || descMatch(aria.computeAccessibleDescription(el, pseudo, gcs), el.node))
      ) {
        out.push(el.node);
      }
    }
    el = nextElementInTree(el, root);
  }
  return out;
}

interface StateFilter {
  selected?: boolean;
  busy?: boolean;
  checked?: boolean;
  pressed?: boolean;
  current?: boolean | string;
  level?: number;
  expanded?: boolean;
  valueNow?: number;
  valueMin?: number;
  valueMax?: number;
  valueText?: Matcher;
}

/** ByRole's state filters (upstream's closure `matchesState`); one object per query, no per-element allocation. */
function matchesState(element: NodeImpl, s: StateFilter): boolean {
  if (s.selected !== undefined) {
    return s.selected === computeAriaSelected(element);
  }
  if (s.busy !== undefined) {
    return s.busy === computeAriaBusy(element);
  }
  if (s.checked !== undefined) {
    return s.checked === computeAriaChecked(element);
  }
  if (s.pressed !== undefined) {
    return s.pressed === computeAriaPressed(element);
  }
  if (s.current !== undefined) {
    return s.current === computeAriaCurrent(element);
  }
  if (s.expanded !== undefined) {
    return s.expanded === computeAriaExpanded(element);
  }
  if (s.level !== undefined) {
    return s.level === computeHeadingLevelImpl(element);
  }
  return (
    (s.valueNow === undefined || s.valueNow === computeAriaValueNow(element)) &&
    (s.valueMax === undefined || s.valueMax === computeAriaValueMax(element)) &&
    (s.valueMin === undefined || s.valueMin === computeAriaValueMin(element)) &&
    (s.valueText === undefined || matches(computeAriaValueText(element) ?? null, element.node, s.valueText, identity))
  );
}

const getOptionHint = (label: string, value: ByRoleOptions["name"]): string => {
  if (value === undefined) return "";
  return typeof value === "string" ? ` and ${label} "${value}"` : ` and ${label} \`${value}\``;
};

const getMultipleError: GetErrorFunction<[any, ByRoleOptions?]> = (c, role, { name } = {}) => {
  return `Found multiple elements with the role "${role}"${getOptionHint("name", name)}`;
};

const getMissingError: GetErrorFunction<[any, ByRoleOptions?]> = (container, role, options = {}) => {
  const { hidden = getConfig().defaultHidden, name, description } = options;
  // Ours: under CTRL_DOM_DEBUG the closest candidates replace the role listing (the error
  // context that follows is the accessibility snapshot), also inside waitFor.
  if (envDebugFormat() !== null) return agentMissingError(container, role, options, hidden);
  if (getConfig()._disableExpensiveErrorDiagnostics) {
    return `Unable to find role="${role}"${getOptionHint("name", name)}`;
  }

  let roles = "";
  Array.from(container.children as ArrayLike<any>).forEach((childElement) => {
    roles += prettyRoles(childElement, {
      hidden,
      includeDescription: description !== undefined,
    });
  });
  let roleMessage;

  if (roles.length === 0) {
    if (hidden === false) {
      roleMessage =
        "There are no accessible roles. But there might be some inaccessible roles. " +
        "If you wish to access them, then set the `hidden` option to `true`. " +
        "Learn more about this here: https://testing-library.com/docs/dom-testing-library/api-queries#byrole";
    } else {
      roleMessage = "There are no available roles.";
    }
  } else {
    roleMessage = `
Here are the ${hidden === false ? "accessible" : "available"} roles:

  ${roles.replace(/\n/g, "\n  ").replace(/\n\s\s\n/g, "\n\n")}
`.trim();
  }

  return `
Unable to find an ${hidden === false ? "accessible " : ""}element with the role "${role}"${getOptionHint("name", name)}${getOptionHint("description", description)}

${roleMessage}`.trim();
};

function agentMissingError(container: any, role: any, options: ByRoleOptions, hidden: boolean): string {
  const { name, description, queryFallbacks = false } = options;
  const state = readState(options);
  const { selected, busy, checked, pressed, current, level, expanded }: StateFilter = state ?? NO_OPTIONS;
  const stateHint = Object.entries({ selected, busy, checked, pressed, current, level, expanded, value: options.value })
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(", ");
  const head = `Unable to find an ${hidden === false ? "accessible " : ""}element with the role "${role}"${getOptionHint("name", name)}${getOptionHint("description", description)}`;
  const candidates = roleCandidates(container, {
    role: String(role),
    name: name as Matcher | undefined,
    hidden,
    queryFallbacks,
    matchesState: (el) => state === null || matchesState(el, state),
    stateHint: `{ ${stateHint} }`,
  });
  return candidates === "" ? head : `${head}\n\n${candidates}`;
}

const queryAllByRoleWithSuggestions = wrapAllByQueryWithSuggestion(queryAllByRole, queryAllByRole.name, "queryAll");
const [queryByRole, getAllByRole, getByRole, findAllByRole, findByRole] = buildQueries(
  queryAllByRole,
  getMultipleError as GetErrorFunction<any[]>,
  getMissingError as GetErrorFunction<any[]>,
);

export {
  queryByRole,
  queryAllByRoleWithSuggestions as queryAllByRole,
  getAllByRole,
  getByRole,
  findAllByRole,
  findByRole,
};
