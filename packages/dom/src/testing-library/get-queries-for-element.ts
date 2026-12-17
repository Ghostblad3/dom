// Port of @testing-library/dom src/get-queries-for-element.js (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/get-queries-for-element.js

import { queries as defaultQueries } from "./queries/ordered.ts";

type FuncMap = Record<string, (...args: any[]) => any>;

/**
 * @param element container
 * @param queries object of functions
 * @param initialValue for reducer
 * @returns object of functions bound to container
 */
export function getQueriesForElement(element: any, queries: FuncMap = defaultQueries, initialValue?: FuncMap): any {
  const keys = Object.keys(queries);
  let start = 0;
  let helpers = initialValue;
  if (helpers === undefined) {
    if (hasDefaultPrefix(keys)) {
      // MUI's createRenderer adds a few queries after the 48 defaults. The
      // literal binds the prefix in order, including any replaced functions.
      helpers = bindDefaultQueries(queries, element);
      start = DEFAULT_KEYS.length;
    } else {
      // A spread copy keeps large custom sets out of dictionary mode. Read
      // from the copy so a module namespace's getters run only once.
      helpers = { ...queries };
      queries = helpers;
    }
  }
  for (let i = start; i < keys.length; i++) {
    const key = keys[i];
    helpers[key] = queries[key].bind(null, element);
  }
  return helpers;
}

const DEFAULT_KEYS = Object.keys(defaultQueries);

function hasDefaultPrefix(keys: string[]): boolean {
  if (keys.length < DEFAULT_KEYS.length) return false;
  for (let i = 0; i < DEFAULT_KEYS.length; i++) if (keys[i] !== DEFAULT_KEYS[i]) return false;
  // Spread creates an own property for this name. Assignment would use the prototype setter.
  return keys.length === DEFAULT_KEYS.length || !keys.includes("__proto__", DEFAULT_KEYS.length);
}

function bindDefaultQueries(q: FuncMap, element: any): FuncMap {
  return {
    findAllByLabelText: q.findAllByLabelText.bind(null, element),
    findByLabelText: q.findByLabelText.bind(null, element),
    getAllByLabelText: q.getAllByLabelText.bind(null, element),
    getByLabelText: q.getByLabelText.bind(null, element),
    queryAllByLabelText: q.queryAllByLabelText.bind(null, element),
    queryByLabelText: q.queryByLabelText.bind(null, element),
    findAllByPlaceholderText: q.findAllByPlaceholderText.bind(null, element),
    findByPlaceholderText: q.findByPlaceholderText.bind(null, element),
    getAllByPlaceholderText: q.getAllByPlaceholderText.bind(null, element),
    getByPlaceholderText: q.getByPlaceholderText.bind(null, element),
    queryAllByPlaceholderText: q.queryAllByPlaceholderText.bind(null, element),
    queryByPlaceholderText: q.queryByPlaceholderText.bind(null, element),
    findAllByText: q.findAllByText.bind(null, element),
    findByText: q.findByText.bind(null, element),
    getAllByText: q.getAllByText.bind(null, element),
    getByText: q.getByText.bind(null, element),
    queryAllByText: q.queryAllByText.bind(null, element),
    queryByText: q.queryByText.bind(null, element),
    findAllByDisplayValue: q.findAllByDisplayValue.bind(null, element),
    findByDisplayValue: q.findByDisplayValue.bind(null, element),
    getAllByDisplayValue: q.getAllByDisplayValue.bind(null, element),
    getByDisplayValue: q.getByDisplayValue.bind(null, element),
    queryAllByDisplayValue: q.queryAllByDisplayValue.bind(null, element),
    queryByDisplayValue: q.queryByDisplayValue.bind(null, element),
    findAllByAltText: q.findAllByAltText.bind(null, element),
    findByAltText: q.findByAltText.bind(null, element),
    getAllByAltText: q.getAllByAltText.bind(null, element),
    getByAltText: q.getByAltText.bind(null, element),
    queryAllByAltText: q.queryAllByAltText.bind(null, element),
    queryByAltText: q.queryByAltText.bind(null, element),
    findAllByTitle: q.findAllByTitle.bind(null, element),
    findByTitle: q.findByTitle.bind(null, element),
    getAllByTitle: q.getAllByTitle.bind(null, element),
    getByTitle: q.getByTitle.bind(null, element),
    queryAllByTitle: q.queryAllByTitle.bind(null, element),
    queryByTitle: q.queryByTitle.bind(null, element),
    findAllByRole: q.findAllByRole.bind(null, element),
    findByRole: q.findByRole.bind(null, element),
    getAllByRole: q.getAllByRole.bind(null, element),
    getByRole: q.getByRole.bind(null, element),
    queryAllByRole: q.queryAllByRole.bind(null, element),
    queryByRole: q.queryByRole.bind(null, element),
    findAllByTestId: q.findAllByTestId.bind(null, element),
    findByTestId: q.findByTestId.bind(null, element),
    getAllByTestId: q.getAllByTestId.bind(null, element),
    getByTestId: q.getByTestId.bind(null, element),
    queryAllByTestId: q.queryAllByTestId.bind(null, element),
    queryByTestId: q.queryByTestId.bind(null, element),
  };
}
