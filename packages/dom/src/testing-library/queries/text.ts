// Port of @testing-library/dom src/queries/text.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/queries/text.ts
//
// With the default `selector` ('*') and `ignore` ('script, style') the query is a single
// NodeImpl walk; other values use `querySelectorAll` relative to the container, like upstream.

import { F_HTML, firstElementChild, nextElementInTree, T, type NodeImpl } from "@ctrl/dom/internal";
import { wrapAllByQueryWithSuggestion, buildQueries, type GetErrorFunction } from "../query-helpers.ts";
import { checkContainerType, implOf, NO_OPTIONS } from "../helpers.ts";
import { makeNormalizer, resolveNormalizer, textMatcher, type Matcher } from "../matches.ts";
import { queryValues } from "../query-values.ts";
import { getNodeTextImpl } from "../get-node-text.ts";
import { getConfig } from "../config.ts";
import { envDebugFormat } from "../agent-debug.ts";
import { textCandidates } from "../candidates.ts";

export interface SelectorMatcherOptions {
  selector?: string;
  ignore?: boolean | string;
  exact?: boolean;
  collapseWhitespace?: boolean;
  trim?: boolean;
  normalizer?: (text: string) => string;
  suggest?: boolean;
}

/** Whether `ignore` is exactly the default "script, style" list (any element named script/style). */
function isScriptStyleIgnore(ignore: unknown): boolean {
  return ignore === "script, style" || ignore === "script,style";
}

function isScriptOrStyle(n: NodeImpl): boolean {
  // Type selectors match the local name; HTML names are already lowercase.
  if ((n.flags & F_HTML) !== 0) return n.tag === T.script || n.tag === T.style;
  const name = n.name;
  return name === "script" || name === "style";
}

function queryAllByText(
  container: any,
  text: Matcher,
  {
    selector = "*",
    exact = true,
    collapseWhitespace,
    trim,
    ignore = getConfig().defaultIgnore,
    normalizer,
  }: SelectorMatcherOptions = NO_OPTIONS,
): any[] {
  checkContainerType(container);
  const matchNormalizer = resolveNormalizer(trim, collapseWhitespace, normalizer);
  const match = textMatcher(exact, text, matchNormalizer);
  const root = implOf(container);
  const includeRoot = typeof container.matches === "function" && container.matches(selector);
  if (selector === "*" && isScriptStyleIgnore(ignore)) {
    // Ours: one walk with the matcher run inline. Upstream collects the candidates first; the
    // results differ only if a matcher or normalizer edits the tree (docs/deviations.md).
    const out: any[] = [];
    // The buffer contains only descendants. Match the container live and put it first.
    if (includeRoot && !isScriptOrStyle(root) && match(getNodeTextImpl(root), root.node)) out.push(root.node);
    const values = queryValues(root, queryAllByText, text, normalizer);
    if (values?.ready) return values.collect(match, out, exact ? text : null, matchNormalizer);
    for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
      if (!isScriptOrStyle(n) && match(getNodeTextImpl(n, values), n.node)) out.push(n.node);
    }
    values?.finish();
    return out;
  }
  // querySelectorAll fixes membership even if a callback detaches later candidates.
  const candidates: NodeListOf<Element> = container.querySelectorAll(selector);
  const out: Element[] = [];
  if (ignore && !isScriptStyleIgnore(ignore)) {
    // Custom ignore selectors must run before a matcher or normalizer can change the DOM.
    if (includeRoot && !container.matches(ignore)) out.push(container);
    for (let i = 0; i < candidates.length; i++) {
      const node = candidates[i];
      if (!node.matches(ignore as string)) out.push(node);
    }
    return out.filter((node) => match(getNodeTextImpl(implOf(node)), node));
  }
  // Script and style names cannot change, so a single pass is enough.
  if (includeRoot && (!ignore || !isScriptOrStyle(root)) && match(getNodeTextImpl(root), container))
    out.push(container);
  for (let i = 0; i < candidates.length; i++) {
    const node = candidates[i];
    const impl = implOf(node);
    if ((!ignore || !isScriptOrStyle(impl)) && match(getNodeTextImpl(impl), node)) out.push(node);
  }
  return out;
}

const getMultipleError: GetErrorFunction<[unknown]> = (c, text) => `Found multiple elements with the text: ${text}`;
const getMissingError: GetErrorFunction<[Matcher, SelectorMatcherOptions]> = (c, text, options = {}) => {
  const { collapseWhitespace, trim, normalizer, selector } = options;
  const matchNormalizer = makeNormalizer({ collapseWhitespace, trim, normalizer });
  const normalizedText = matchNormalizer(text.toString());
  const isNormalizedDifferent = normalizedText !== text.toString();
  const isCustomSelector = (selector ?? "*") !== "*";
  const message = `Unable to find an element with the text: ${
    isNormalizedDifferent ? `${normalizedText} (normalized from '${text}')` : text
  }${isCustomSelector ? `, which matches selector '${selector}'` : ""}. This could be because the text is broken up by multiple elements. In this case, you can provide a function for your text matcher to make your matcher more flexible.`;
  // Ours: under CTRL_DOM_DEBUG, list similar and split-up text.
  if (envDebugFormat() === null) return message;
  const { exact = true, ignore = getConfig().defaultIgnore } = options;
  const candidates = textCandidates(c, text, matchNormalizer, selector ?? "*", ignore, exact);
  return candidates === "" ? message : `${message}\n\n${candidates}`;
};

const queryAllByTextWithSuggestions = wrapAllByQueryWithSuggestion(queryAllByText, queryAllByText.name, "queryAll");

const [queryByText, getAllByText, getByText, findAllByText, findByText] = buildQueries(
  queryAllByText,
  getMultipleError,
  getMissingError as GetErrorFunction<any[]>,
);

export {
  queryByText,
  queryAllByTextWithSuggestions as queryAllByText,
  getByText,
  getAllByText,
  findAllByText,
  findByText,
};
