// Port of @testing-library/dom src/query-helpers.ts (MIT).
// https://github.com/testing-library/dom-testing-library/blob/main/src/query-helpers.ts
//
// `queryAllByAttribute` scans NodeImpl attribute records instead of running
// `querySelectorAll('[attr]')` + `getAttribute` per element.

import {
  asciiLowercase,
  attr,
  describeCall,
  F_HTML,
  F_DATA_ATTRS,
  firstElementChild,
  nextElementInTree,
  prefixFlag,
  tracePromise,
  traceSync,
  tracing,
  type SpanContext,
} from "@ctrl/dom/internal";
import { repeatedValues } from "./query-values.ts";
import { getSuggestedQuery, type Variant } from "./suggestions.ts";
import { resolveNormalizer, textMatcher, type Matcher, type MatcherOptions } from "./matches.ts";
import { waitForInSpan } from "./wait-for.ts";
import { getConfig } from "./config.ts";
import { implOf, NO_OPTIONS } from "./helpers.ts";
import { agentElementSummary, envDebugFormat } from "./agent-debug.ts";

export type GetErrorFunction<Arguments extends any[] = [string]> = (c: any, ...args: Arguments) => string;
type AnyQuery = (container: any, ...args: any[]) => any;

export function getElementError(message: string | null, container: any): Error {
  return getConfig().getElementError(message, container);
}

export function getMultipleElementsFoundError(message: string, container: any): Error {
  return getElementError(
    `${message}\n\n(If this is intentional, then use the \`*AllBy*\` variant of the query (like \`queryAllByText\`, \`getAllByText\`, or \`findAllByText\`)).`,
    container,
  );
}

const repeatedTestIds = repeatedValues((el) =>
  (el.flags & F_DATA_ATTRS) !== 0 ? (attr(el, "data-testid") ?? "") : "",
);

export function queryAllByAttribute(
  attribute: string,
  container: any,
  text: Matcher,
  { exact = true, collapseWhitespace, trim, normalizer }: MatcherOptions = NO_OPTIONS,
): any[] {
  const matchNormalizer = resolveNormalizer(trim, collapseWhitespace, normalizer);
  const match = textMatcher(exact, text, matchNormalizer);
  const root = implOf(container);
  const lower = asciiLowercase(attribute);
  // Ours: elements without any aria-* / data-* attribute are skipped without a scan.
  const lowerFlag = prefixFlag(lower);
  const exactFlag = prefixFlag(attribute);
  // Ours: the matcher runs during the walk. Upstream collects `[attribute]` first; the results
  // differ only if a matcher or normalizer edits the tree (docs/deviations.md).
  const out: any[] = [];
  if (
    attribute === "data-testid" &&
    typeof text === "string" &&
    text !== "" &&
    !normalizer &&
    repeatedTestIds(root, match, out)
  )
    return out;
  for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
    if (n.attrs === null) continue;
    const html = (n.flags & F_HTML) !== 0;
    const flag = html ? lowerFlag : exactFlag;
    if (flag !== 0 && (n.flags & flag) === 0) continue;
    const value = attr(n, html ? lower : attribute);
    if (value !== null && match(value, n.node)) out.push(n.node);
  }
  return out;
}

export function queryByAttribute(attribute: string, container: any, text: Matcher, options?: MatcherOptions): any {
  const els = queryAllByAttribute(attribute, container, text, options);
  if (els.length > 1) {
    throw getMultipleElementsFoundError(`Found multiple elements by [${attribute}=${text}]`, container);
  }
  return els[0] || null;
}

/**
 * `const [{ suggest = getConfig().throwSuggestions } = {}] = args.slice(-1)`, read only when a
 * query matched and without the slice.
 */
function shouldSuggest(args: any[]): boolean {
  const suggest = args.at(-1)?.suggest;
  return suggest !== undefined ? suggest : getConfig().throwSuggestions;
}

// this accepts a query function and returns a function which throws an error
// if more than one elements is returned, otherwise it returns the first
// element or null
export function makeSingleQuery(allQuery: AnyQuery, getMultipleError: GetErrorFunction<any[]>): AnyQuery {
  return (container: any, ...args: any[]) => {
    const els = allQuery(container, ...args);
    if (els.length > 1) {
      // Ours: under CTRL_DOM_DEBUG each element prints as its snapshot line(s).
      const elementStrings =
        envDebugFormat() !== null
          ? els.map((element: any) => agentElementSummary(element)).join("\n")
          : els.map((element: any) => getElementError(null, element).message).join("\n\n");

      throw getMultipleElementsFoundError(
        `${getMultipleError(container, ...args)}

Here are the matching elements:

${elementStrings}`,
        container,
      );
    }
    return els[0] || null;
  };
}

function getSuggestionError(suggestion: { toString(): string }, container: any): Error {
  return getConfig().getElementError(
    `A better query is available, try this:
${suggestion.toString()}
`,
    container,
  );
}

// this accepts a query function and returns a function which throws an error
// if an empty list of elements is returned
export function makeGetAllQuery(allQuery: AnyQuery, getMissingError: GetErrorFunction<any[]>): AnyQuery {
  return (container: any, ...args: any[]) => {
    const els = allQuery(container, ...args);
    if (!els.length) {
      throw getConfig().getElementError(getMissingError(container, ...args), container);
    }
    return els;
  };
}

// this accepts a getter query function and returns a function which calls
// waitFor and passing a function which invokes the getter.
// Ours: `name` labels the span recorded when something subscribes to @ctrl/dom's tracing channel
// (one span per find, with how many times the getter ran).
export function makeFindQuery(getter: AnyQuery, name = "find"): AnyQuery {
  return (container: any, text: any, options: any, waitForOptions: any) => {
    const find = (span: SpanContext | null) =>
      waitForInSpan(
        () => {
          return getter(container, text, options);
        },
        { container, ...waitForOptions },
        span,
      );
    if (!tracing()) return find(null);
    return tracePromise(QUERY_OP, describeCall(name, [text, options]), async (span) => {
      const result = await find(span);
      span.data.matches = matchCount(result);
      return result;
    });
  };
}

const QUERY_OP = "testing-library.query";

const matchCount = (result: unknown): number => (Array.isArray(result) ? result.length : result ? 1 : 0);

/** Ours: a span per call when something subscribes to @ctrl/dom's tracing channel (@ctrl/dom trace.ts). */
function traceQuery(name: string, query: AnyQuery): AnyQuery {
  return (container: any, ...args: any[]) => {
    if (!tracing()) return query(container, ...args);
    return traceSync(QUERY_OP, describeCall(name, args), (span) => {
      const result = query(container, ...args);
      span.data.matches = matchCount(result);
      return result;
    });
  };
}

export const wrapSingleQueryWithSuggestion =
  (query: AnyQuery, queryAllByName: string, variant: Variant): AnyQuery =>
  (container: any, ...args: any[]) => {
    const element = query(container, ...args);
    if (element && shouldSuggest(args)) {
      const suggestion = getSuggestedQuery(element, variant);
      if (suggestion && !queryAllByName.endsWith(suggestion.queryName)) {
        throw getSuggestionError(suggestion.toString(), container);
      }
    }
    return element;
  };

export const wrapAllByQueryWithSuggestion =
  (query: AnyQuery, queryAllByName: string, variant: Variant): AnyQuery =>
  (container: any, ...args: any[]) => {
    const els = query(container, ...args);
    if (els.length && shouldSuggest(args)) {
      // get a unique list of all suggestion messages.  We are only going to make a suggestion if
      // all the suggestions are the same
      const uniqueSuggestionMessages = [
        ...new Set(els.map((element: any) => getSuggestedQuery(element, variant)?.toString())),
      ];

      if (
        // only want to suggest if all the els have the same suggestion.
        uniqueSuggestionMessages.length === 1 &&
        !queryAllByName.endsWith(getSuggestedQuery(els[0], variant)!.queryName)
      ) {
        throw getSuggestionError(uniqueSuggestionMessages[0] as string, container);
      }
    }

    return els;
  };

export function buildQueries(
  queryAllBy: AnyQuery,
  getMultipleError: GetErrorFunction<any[]>,
  getMissingError: GetErrorFunction<any[]>,
): AnyQuery[] {
  const queryBy = wrapSingleQueryWithSuggestion(
    makeSingleQuery(queryAllBy, getMultipleError),
    queryAllBy.name,
    "query",
  );
  const getAllBy = makeGetAllQuery(queryAllBy, getMissingError);

  const getBy = makeSingleQuery(getAllBy, getMultipleError);
  const getByWithSuggestions = wrapSingleQueryWithSuggestion(getBy, queryAllBy.name, "get");
  const getAllWithSuggestions = wrapAllByQueryWithSuggestion(
    getAllBy,
    queryAllBy.name.replace("query", "get"),
    "getAll",
  );

  // Ours: span names ("getByRole") from the queryAllBy* function's name.
  const by = queryAllBy.name.startsWith("queryAll") ? queryAllBy.name.slice("queryAll".length) : "";
  const findAllBy = makeFindQuery(wrapAllByQueryWithSuggestion(getAllBy, queryAllBy.name, "findAll"), `findAll${by}`);
  const findBy = makeFindQuery(wrapSingleQueryWithSuggestion(getBy, queryAllBy.name, "find"), `find${by}`);

  return [
    traceQuery(`query${by}`, queryBy),
    traceQuery(`getAll${by}`, getAllWithSuggestions),
    traceQuery(`get${by}`, getByWithSuggestions),
    findAllBy,
    findBy,
  ];
}

/** Built-in queries whose missing and multiple-match errors use the same description. */
export function buildSimpleQueries(queryAllBy: AnyQuery, describe: (value: unknown) => string): AnyQuery[] {
  const queries = buildQueries(
    queryAllBy,
    (_, value) => `Found multiple elements ${describe(value)}`,
    (_, value) => `Unable to find an element ${describe(value)}`,
  );
  // The public buildQueries API returns only the five derived queries.
  queries.push(wrapAllByQueryWithSuggestion(queryAllBy, queryAllBy.name, "queryAll"));
  return queries;
}
