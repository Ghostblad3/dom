// Port of @testing-library/dom src/queries/display-value.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/queries/display-value.ts

import {
  HTML_NS,
  listOfOptions,
  firstElementChild,
  nextElementInTree,
  optionSelected,
  T,
  type NodeImpl,
} from "@ctrl/dom/internal";
import { buildSimpleQueries } from "../query-helpers.ts";
import { checkContainerType, implOf, NO_OPTIONS } from "../helpers.ts";
import { resolveNormalizer, textMatcher, type Matcher, type MatcherOptions } from "../matches.ts";
import { getNodeTextImpl } from "../get-node-text.ts";

function queryAllByDisplayValue(
  container: any,
  value: Matcher,
  { exact = true, collapseWhitespace, trim, normalizer }: MatcherOptions = NO_OPTIONS,
): any[] {
  checkContainerType(container);
  const match = textMatcher(exact, value, resolveNormalizer(trim, collapseWhitespace, normalizer));
  const root = implOf(container);
  const out: any[] = [];
  let opts: NodeImpl[] | null = null;
  for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
    // `querySelectorAll('input,textarea,select')`
    const name = n.name;
    if (name !== "input" && name !== "textarea" && name !== "select") continue;
    const node = n.node as any;
    if (n.tag === T.select && n.ns === HTML_NS) {
      // `Array.from(select.options).filter(o => o.selected)`
      if (opts === null) opts = [];
      else opts.length = 0;
      listOfOptions(n, opts);
      let found = false;
      for (let i = 0; i < opts.length; i++) {
        const option = opts[i];
        if (optionSelected(option) && match(getNodeTextImpl(option), option.node)) {
          found = true;
          break;
        }
      }
      if (found) out.push(node);
    } else if (match(node.value, node)) {
      out.push(node);
    }
  }
  return out;
}

const [
  queryByDisplayValue,
  getAllByDisplayValue,
  getByDisplayValue,
  findAllByDisplayValue,
  findByDisplayValue,
  queryAllByDisplayValueWithSuggestions,
] = buildSimpleQueries(queryAllByDisplayValue, (value) => `with the display value: ${value}.`);

export {
  queryByDisplayValue,
  queryAllByDisplayValueWithSuggestions as queryAllByDisplayValue,
  getByDisplayValue,
  getAllByDisplayValue,
  findAllByDisplayValue,
  findByDisplayValue,
};
