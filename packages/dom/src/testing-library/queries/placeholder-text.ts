// Port of @testing-library/dom src/queries/placeholder-text.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/queries/placeholder-text.ts

import { queryAllByAttribute, buildSimpleQueries } from "../query-helpers.ts";
import type { Matcher, MatcherOptions } from "../matches.ts";
import { checkContainerType } from "../helpers.ts";

function queryAllByPlaceholderText(container: any, text: Matcher, options?: MatcherOptions): any[] {
  checkContainerType(container);
  return queryAllByAttribute("placeholder", container, text, options);
}
const [
  queryByPlaceholderText,
  getAllByPlaceholderText,
  getByPlaceholderText,
  findAllByPlaceholderText,
  findByPlaceholderText,
  queryAllByPlaceholderTextWithSuggestions,
] = buildSimpleQueries(queryAllByPlaceholderText, (text) => `with the placeholder text of: ${text}`);

export {
  queryByPlaceholderText,
  queryAllByPlaceholderTextWithSuggestions as queryAllByPlaceholderText,
  getByPlaceholderText,
  getAllByPlaceholderText,
  findAllByPlaceholderText,
  findByPlaceholderText,
};
