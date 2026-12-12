// Port of @testing-library/dom src/queries/label-text.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/queries/label-text.ts
//
// Same matching semantics as upstream; LabelContext resolves labels from aria's labelMapForTree
// (one walk of the tree, reused until the document changes).

import { ariaAttr, F_ARIA_ATTRS, firstElementChild, nextElementInTree, type NodeImpl } from "@ctrl/dom/internal";
import { isLabelable } from "@ctrl/dom/aria/internal";
import { getConfig } from "../config.ts";
import { checkContainerType, implOf, NO_OPTIONS } from "../helpers.ts";
import {
  getLabelContentImpl,
  getLabelsImpl,
  LabelContext,
  type LabelEntry,
  labelledFormControl,
} from "../label-helpers.ts";
import { makeNormalizer, resolveNormalizer, textMatcher, type Matcher, type NormalizerFn } from "../matches.ts";
import {
  makeFindQuery,
  makeSingleQuery,
  wrapAllByQueryWithSuggestion,
  wrapSingleQueryWithSuggestion,
  type GetErrorFunction,
} from "../query-helpers.ts";
import { matchesSelector } from "../selectors.ts";
import type { SelectorMatcherOptions } from "./text.ts";
import { $impl } from "@ctrl/dom/internal";
import { envDebugFormat } from "../agent-debug.ts";
import { labelCandidates } from "../candidates.ts";

function queryAllLabels(container: any): { textToMatch: string | null; node: any }[] {
  // `container.querySelectorAll('label,input')`
  const root = implOf(container);
  const out: { textToMatch: string | null; node: any }[] = [];
  for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
    if (n.name !== "label" && n.name !== "input") continue;
    const textToMatch = getLabelContentImpl(n);
    if (textToMatch !== null) out.push({ node: n.node, textToMatch });
  }
  return out;
}

function queryAllLabelsByText(
  container: any,
  text: Matcher,
  { exact = true, trim, collapseWhitespace, normalizer }: SelectorMatcherOptions = {},
): any[] {
  const matchNormalizer = makeNormalizer({ collapseWhitespace, trim, normalizer });
  const match = textMatcher(exact, text, matchNormalizer);

  const textToMatchByLabels = queryAllLabels(container);

  return textToMatchByLabels.filter(({ node, textToMatch }) => match(textToMatch, node)).map(({ node }) => node);
}

function queryAllByLabelText(
  container: any,
  text: Matcher,
  { selector = "*", exact = true, collapseWhitespace, trim, normalizer }: SelectorMatcherOptions = NO_OPTIONS,
): any[] {
  checkContainerType(container);

  const matchNormalizer: NormalizerFn = resolveNormalizer(trim, collapseWhitespace, normalizer);
  const match = textMatcher(exact, text, matchNormalizer);
  const root = implOf(container);
  const ctx = new LabelContext(root, true);
  const matchOnce = selector === "*" && !normalizer && (typeof text === "string" || typeof text === "number");
  const labelledElements: any[] = [];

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
      collectLabelled(ctx, n, labelledBy, selector, match, labelledElements, matchOnce);
  }

  if (ariaLabelled !== null) {
    for (let i = 0; i < ariaLabelled.length; i++) {
      const n = ariaLabelled[i];
      if (match(ariaAttr(n, "aria-label"), n.node)) labelledElements.push(n.node);
    }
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
): void {
  if (!labelledBy) {
    const labels = ctx.labelsOf(labelledElement);
    if (labels.length === 0 && labelledBy === null) return;
    if (labels.length === 1) {
      const label = labels[0];
      const content = getLabelContentImpl(label);
      // With a built-in string matcher, skip the descendant search on a miss.
      // Otherwise both matcher calls are observable even for the same control.
      if (matchOnce && !match(content, labelledElement.node)) return;
      const control = labelledFormControl(label, selector);
      const matched = control && (matchOnce || match(content, control.node));
      if (matched) labelledElements.push(control.node);
      if ((matchOnce || match(content, labelledElement.node)) && !(matched && control === labelledElement)) {
        labelledElements.push(labelledElement.node);
      }
      return;
    }
  } else if (!labelledBy.includes(" ")) {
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

// the getAll* query would normally look like this:
// const getAllByLabelText = makeGetAllQuery(
//   queryAllByLabelText,
//   (c, text) => `Unable to find a label with the text of: ${text}`,
// )
// however, we can give a more helpful error message than the generic one,
// so we're writing this one out by hand.
function getAllByLabelText(container: any, text: Matcher, options?: SelectorMatcherOptions): any[] {
  const els = queryAllByLabelText(container, text, options);
  if (!els.length) {
    const labels = queryAllLabelsByText(container, text, options);
    if (labels.length) {
      const tagNames = labels
        .map((label) => getTagNameOfElementAssociatedWithLabelViaFor(container, label))
        .filter((tagName) => !!tagName);
      if (tagNames.length) {
        throw getConfig().getElementError(
          tagNames
            .map(
              (tagName) =>
                `Found a label with the text of: ${text}, however the element associated with this label (<${tagName} />) is non-labellable [https://html.spec.whatwg.org/multipage/forms.html#category-label]. If you really need to label a <${tagName} />, you can use aria-label or aria-labelledby instead.`,
            )
            .join("\n\n"),
          container,
        );
      } else {
        throw getConfig().getElementError(
          `Found a label with the text of: ${text}, however no form control was found associated to that label. Make sure you're using the "for" attribute or "aria-labelledby" attribute correctly.`,
          container,
        );
      }
    } else {
      throw getConfig().getElementError(
        withLabelCandidates(`Unable to find a label with the text of: ${text}`, container, text, options),
        container,
      );
    }
  }
  return els;
}

/** Ours: under CTRL_DOM_DEBUG, append the form controls and their names. */
function withLabelCandidates(
  message: string,
  container: any,
  text: Matcher,
  options: SelectorMatcherOptions = {},
): string {
  if (envDebugFormat() === null) return message;
  const { exact = true, trim, collapseWhitespace, normalizer } = options;
  const candidates = labelCandidates(container, text, makeNormalizer({ trim, collapseWhitespace, normalizer }), exact);
  return candidates === "" ? message : `${message}\n\n${candidates}`;
}

function getTagNameOfElementAssociatedWithLabelViaFor(container: any, label: any): string | null {
  const htmlFor = label.getAttribute("for");
  if (!htmlFor) {
    return null;
  }

  const element = new LabelContext(implOf(container)).byIdInContainer(htmlFor);
  return element ? (element.node as any).tagName.toLowerCase() : null;
}

// the reason mentioned above is the same reason we're not using buildQueries
const getMultipleError: GetErrorFunction<[unknown]> = (c, text) => `Found multiple elements with the text of: ${text}`;
const queryByLabelText = wrapSingleQueryWithSuggestion(
  makeSingleQuery(queryAllByLabelText, getMultipleError),
  queryAllByLabelText.name,
  "query",
);
const getByLabelText = makeSingleQuery(getAllByLabelText, getMultipleError);

const findAllByLabelText = makeFindQuery(
  wrapAllByQueryWithSuggestion(getAllByLabelText, getAllByLabelText.name, "findAll"),
);
const findByLabelText = makeFindQuery(wrapSingleQueryWithSuggestion(getByLabelText, getAllByLabelText.name, "find"));

const getAllByLabelTextWithSuggestions = wrapAllByQueryWithSuggestion(
  getAllByLabelText,
  getAllByLabelText.name,
  "getAll",
);
const getByLabelTextWithSuggestions = wrapSingleQueryWithSuggestion(getByLabelText, getAllByLabelText.name, "get");

const queryAllByLabelTextWithSuggestions = wrapAllByQueryWithSuggestion(
  queryAllByLabelText,
  queryAllByLabelText.name,
  "queryAll",
);

export {
  queryAllByLabelTextWithSuggestions as queryAllByLabelText,
  queryByLabelText,
  getAllByLabelTextWithSuggestions as getAllByLabelText,
  getByLabelTextWithSuggestions as getByLabelText,
  findAllByLabelText,
  findByLabelText,
};
