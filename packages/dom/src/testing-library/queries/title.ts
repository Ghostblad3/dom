// Port of @testing-library/dom src/queries/title.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/queries/title.ts

import {
  asciiLowercase,
  attr,
  ELEMENT_NODE,
  firstElementChild,
  nextElementInTree,
  type NodeImpl,
} from "@ctrl/dom/internal";
import { buildSimpleQueries } from "../query-helpers.ts";
import { checkContainerType, implOf, NO_OPTIONS } from "../helpers.ts";
import { resolveNormalizer, textMatcher, type Matcher, type MatcherOptions } from "../matches.ts";
import { getNodeTextImpl } from "../get-node-text.ts";

/** `node.tagName.toLowerCase() === 'title' && node.parentElement?.tagName.toLowerCase() === 'svg'` */
function isSvgTitle(n: NodeImpl): boolean {
  const parent = n.parent;
  return (
    asciiLowercase(n.prefix === null ? n.name : n.prefix + ":" + n.name) === "title" &&
    parent !== null &&
    parent.type === ELEMENT_NODE &&
    asciiLowercase(parent.prefix === null ? parent.name : parent.prefix + ":" + parent.name) === "svg"
  );
}

function queryAllByTitle(
  container: any,
  text: Matcher,
  { exact = true, collapseWhitespace, trim, normalizer }: MatcherOptions = NO_OPTIONS,
): any[] {
  checkContainerType(container);
  const match = textMatcher(exact, text, resolveNormalizer(trim, collapseWhitespace, normalizer));
  const root = implOf(container);
  const out: any[] = [];
  for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
    // `querySelectorAll('[title], svg > title')`
    const title = n.attrs === null ? null : attr(n, "title");
    const svgTitle =
      n.name === "title" && n.parent !== null && n.parent.type === ELEMENT_NODE && n.parent.name === "svg";
    if (title === null && !svgTitle) continue;
    if (match(title, n.node) || (isSvgTitle(n) && match(getNodeTextImpl(n), n.node))) {
      out.push(n.node);
    }
  }
  return out;
}

const [queryByTitle, getAllByTitle, getByTitle, findAllByTitle, findByTitle, queryAllByTitleWithSuggestions] =
  buildSimpleQueries(queryAllByTitle, (title) => `with the title: ${title}.`);

export {
  queryByTitle,
  queryAllByTitleWithSuggestions as queryAllByTitle,
  getByTitle,
  getAllByTitle,
  findAllByTitle,
  findByTitle,
};
