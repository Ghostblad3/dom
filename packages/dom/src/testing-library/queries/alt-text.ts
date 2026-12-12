// Port of @testing-library/dom src/queries/alt-text.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/queries/alt-text.ts

import { queryAllByAttribute, buildSimpleQueries } from "../query-helpers.ts";
import { checkContainerType, NO_OPTIONS } from "../helpers.ts";
import type { Matcher, MatcherOptions } from "../matches.ts";

// Valid tags are img, input, area and custom elements
const VALID_TAG_REGEXP = /^(img|input|area|.+-.+)$/i;

function queryAllByAltText(container: any, alt: Matcher, options: MatcherOptions = NO_OPTIONS): any[] {
  checkContainerType(container);
  return queryAllByAttribute("alt", container, alt, options).filter((node) => VALID_TAG_REGEXP.test(node.tagName));
}

const [
  queryByAltText,
  getAllByAltText,
  getByAltText,
  findAllByAltText,
  findByAltText,
  queryAllByAltTextWithSuggestions,
] = buildSimpleQueries(queryAllByAltText, (alt) => `with the alt text: ${alt}`);

export {
  queryByAltText,
  queryAllByAltTextWithSuggestions as queryAllByAltText,
  getByAltText,
  getAllByAltText,
  findAllByAltText,
  findByAltText,
};
