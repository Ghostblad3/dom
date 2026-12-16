// Port of @testing-library/dom src/queries/label-text.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/queries/label-text.ts
//
// Same matching semantics as upstream; LabelContext resolves labels from aria's labelMapForTree
// (one walk of the tree, reused until the document changes).

import { $impl, ariaAttr, F_ARIA_ATTRS, firstElementChild, nextElementInTree, type NodeImpl } from "@ctrl/dom/internal";
import { isLabelable } from "@ctrl/dom/aria/internal";
import { checkContainerType, implOf, NO_OPTIONS } from "../helpers.ts";
import {
  getLabelContentImpl,
  getLabelsImpl,
  LabelContext,
  type LabelEntry,
  labelledFormControl,
} from "../label-helpers.ts";
import { resolveNormalizer, textMatcher, type Matcher } from "../matches.ts";
import { buildQueries, wrapAllByQueryWithSuggestion } from "../query-helpers.ts";
import { queryValues, type QueryValues } from "../query-values.ts";
import { matchesSelector } from "../selectors.ts";
import type { SelectorMatcherOptions } from "./text.ts";
import { envDebugFormat } from "../agent-debug.ts";
import { labelCandidates } from "../candidates.ts";

function queryAllByLabelText(
  container: any,
  text: Matcher,
  { selector = "*", exact = true, collapseWhitespace, trim, normalizer }: SelectorMatcherOptions = NO_OPTIONS,
): any[] {
  checkContainerType(container);

  const matchNormalizer = resolveNormalizer(trim, collapseWhitespace, normalizer);
  const match = textMatcher(exact, text, matchNormalizer);
  const root = implOf(container);
  const values = selector === "*" ? queryValues(root, queryAllByLabelText, text, normalizer) : null;
  const labelledElements: any[] = [];
  if (values?.ready) {
    values.collect(match, labelledElements, exact ? text : null, matchNormalizer);
  } else {
    const ctx = new LabelContext(root, true);
    const matchOnce = selector === "*" && !normalizer && (typeof text === "string" || typeof text === "number");
    // `queryAllByAttribute('aria-label', container, …)` in the same walk: its elements are found
    // here and matched after the labelled ones, in upstream's order (a matcher function sees the
    // same calls).
    let ariaLabelled: NodeImpl[] | null = null;
    for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
      let labelledBy: string | null = null;
      if ((n.flags & F_ARIA_ATTRS) !== 0) {
        if (ariaAttr(n, "aria-label") !== null) (ariaLabelled ??= []).push(n);
        labelledBy = ariaAttr(n, "aria-labelledby");
      }
      // `getRealLabels(element).length || element.hasAttribute('aria-labelledby')`
      // Only labelable elements have labels (the label map's keys): the rest skip the lookup.
      if (labelledBy !== null || isLabelable(n))
        collectLabelled(ctx, n, labelledBy, selector, match, labelledElements, matchOnce, values);
    }

    if (ariaLabelled !== null) {
      for (let i = 0; i < ariaLabelled.length; i++) {
        const n = ariaLabelled[i];
        const label = ariaAttr(n, "aria-label");
        if (label !== null) values?.add(label, n);
        if (match(label, n.node)) labelledElements.push(n.node);
      }
    }

    values?.finish();
  }
  const unique = labelledElements.length > 1 ? Array.from(new Set(labelledElements)) : labelledElements;
  return selector === "*" ? unique : unique.filter((element) => matchesSelector(element[$impl], selector));
}

function collectLabelled(
  ctx: LabelContext,
  labelledElement: NodeImpl,
  labelledBy: string | null,
  selector: string,
  match: ReturnType<typeof textMatcher>,
  labelledElements: any[],
  matchOnce: boolean,
  values: QueryValues | null,
): void {
  if (!labelledBy) {
    const labels = ctx.labelsOf(labelledElement);
    if (labels.length === 0 && labelledBy === null) return;
    if (labels.length === 1) {
      const label = labels[0];
      const content = getLabelContentImpl(label);
      // A miss can skip the descendant search unless we're recording every
      // candidate. With a user matcher, both calls are observable.
      const skip = matchOnce && !match(content, labelledElement.node);
      if (skip && !values) return;
      const control = labelledFormControl(label, selector);
      if (values && content) {
        if (control && control !== labelledElement) values.add(content, control);
        values.add(content, labelledElement);
      }
      if (skip) return;
      const matched = control && (matchOnce || match(content, control.node));
      if (matched) labelledElements.push(control.node);
      if ((matchOnce || match(content, labelledElement.node)) && !(matched && control === labelledElement)) {
        labelledElements.push(labelledElement.node);
      }
      return;
    }
  }
  // Combined labels and ARIA references use the live matcher and may read user getters.
  values?.disable();
  if (labelledBy && !labelledBy.includes(" ")) {
    const label = ctx.byIdInContainer(labelledBy);
    const content = label === null ? "" : getLabelContentImpl(label);
    // The general path joins label contents, coercing even an overridden value to a string.
    if (match(`${content || ""}`, labelledElement.node)) labelledElements.push(labelledElement.node);
    return;
  }
  matchLabels(getLabelsImpl(ctx, labelledElement, selector), labelledElement.node, match, labelledElements);
}

function matchLabels(
  labels: LabelEntry[],
  node: NodeImpl["node"],
  match: ReturnType<typeof textMatcher>,
  labelledElements: any[],
): void {
  const labelsValue: string[] = [];
  for (let i = 0; i < labels.length; i++) {
    const { content, formControl } = labels[i];
    if (formControl && match(content, formControl.node)) labelledElements.push(formControl.node);
    if (content) labelsValue.push(content);
  }
  if (match(labelsValue.join(" "), node)) {
    labelledElements.push(node);
  }
  if (labelsValue.length < 2) return;
  for (let index = 0; index < labelsValue.length; index++) {
    if (match(labelsValue[index], node)) labelledElements.push(node);
    if (labelsValue.length > 2) {
      const labelsFiltered = [...labelsValue];
      labelsFiltered.splice(index, 1);
      if (match(labelsFiltered.join(" "), node)) labelledElements.push(node);
    }
  }
}

// Only the missing-label diagnostic also considers unassociated labels.
// Snapshot values before invoking a matcher that can change the tree.
function getMissingError(container: any, text: Matcher, options: SelectorMatcherOptions = {}): string {
  const { exact = true, trim, collapseWhitespace, normalizer } = options;
  const normalize = resolveNormalizer(trim, collapseWhitespace, normalizer);
  const match = textMatcher(exact, text, normalize);
  const root = implOf(container);
  const candidates: { node: any; value: string }[] = [];
  for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
    if (n.name !== "label" && n.name !== "input") continue;
    const value = getLabelContentImpl(n);
    if (value !== null) candidates.push({ node: n.node, value });
  }
  const labels = candidates.filter(({ node, value }) => match(value, node));
  if (labels.length) {
    const ctx = new LabelContext(root);
    const messages: string[] = [];
    for (const { node } of labels) {
      const id = node.getAttribute("for");
      const target = id && ctx.byIdInContainer(id);
      if (!target) continue;
      const tagName = (target.node as any).tagName.toLowerCase();
      messages.push(
        `Found a label with the text of: ${text}, however the element associated with this label (<${tagName} />) is non-labellable [https://html.spec.whatwg.org/multipage/forms.html#category-label]. If you really need to label a <${tagName} />, you can use aria-label or aria-labelledby instead.`,
      );
    }
    return messages.length
      ? messages.join("\n\n")
      : `Found a label with the text of: ${text}, however no form control was found associated to that label. Make sure you're using the "for" attribute or "aria-labelledby" attribute correctly.`;
  }
  const message = `Unable to find a label with the text of: ${text}`;
  if (envDebugFormat() === null) return message;
  const similar = labelCandidates(container, text, normalize, exact);
  return similar === "" ? message : `${message}\n\n${similar}`;
}

const queryAllByLabelTextWithSuggestions = wrapAllByQueryWithSuggestion(
  queryAllByLabelText,
  queryAllByLabelText.name,
  "queryAll",
);
const [queryByLabelText, getAllByLabelText, getByLabelText, findAllByLabelText, findByLabelText] = buildQueries(
  queryAllByLabelText,
  (_, text) => `Found multiple elements with the text of: ${text}`,
  getMissingError,
);

export {
  queryByLabelText,
  queryAllByLabelTextWithSuggestions as queryAllByLabelText,
  getByLabelText,
  getAllByLabelText,
  findAllByLabelText,
  findByLabelText,
};
