// Port of @testing-library/dom src/queries/test-id.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/queries/test-id.ts

import { queryAllByAttribute, buildSimpleQueries } from "../query-helpers.ts";
import type { Matcher, MatcherOptions } from "../matches.ts";
import { checkContainerType } from "../helpers.ts";
import { getConfig } from "../config.ts";

const getTestIdAttribute = () => getConfig().testIdAttribute;

function queryAllByTestId(container: any, text: Matcher, options?: MatcherOptions): any[] {
  checkContainerType(container);
  return queryAllByAttribute(getTestIdAttribute(), container, text, options);
}

const [queryByTestId, getAllByTestId, getByTestId, findAllByTestId, findByTestId, queryAllByTestIdWithSuggestions] =
  buildSimpleQueries(queryAllByTestId, (id) => `by: [${getTestIdAttribute()}="${id}"]`);

export {
  queryByTestId,
  queryAllByTestIdWithSuggestions as queryAllByTestId,
  getByTestId,
  getAllByTestId,
  findAllByTestId,
  findByTestId,
};
