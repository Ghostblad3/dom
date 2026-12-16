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
  firstElementChild,
  nextElementInTree,
  prefixFlag,
  tracePromise,
  traceSync,
  tracing,
  type SpanContext,
} from "@ctrl/dom/internal";
import { queryValues } from "./query-values.ts";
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

// Bound storage to the fixed attributes used by the built-in queries.
const attributeKeys = new Map([
  ["data-testid", {}],
  ["placeholder", {}],
  ["alt", {}],
]);

export function queryAllByAttribute(
  attribute: string,
  container: any,
  text: Matcher,
  { exact = true, collapseWhitespace, trim, normalizer }: MatcherOptions = NO_OPTIONS,
): any[] {
  const matchNormalizer = resolveNormalizer(trim, collapseWhitespace, normalizer);
  const match = textMatcher(exact, text, matchNormalizer);
  const root = implOf(container);
  const out: any[] = [];
  const key = attributeKeys.get(attribute);
  const values = key && queryValues(root, key, text, normalizer);
  if (values?.ready) return values.collect(match, out, exact ? text : null, matchNormalizer);
  const lower = asciiLowercase(attribute);
  // Ours: elements without any aria-* / data-* attribute are skipped without a scan.
  const lowerFlag = prefixFlag(lower);
  const exactFlag = attribute === lower ? lowerFlag : prefixFlag(attribute);
  // Ours: the matcher runs during the walk. Upstream collects `[attribute]` first; the results
  // differ only if a matcher or normalizer edits the tree (docs/deviations.md).
  for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
    if (n.attrs === null) continue;
    const html = (n.flags & F_HTML) !== 0;
    const flag = html ? lowerFlag : exactFlag;
    if (flag !== 0 && (n.flags & flag) === 0) continue;
    const value = attr(n, html ? lower : attribute);
    if (value === null) continue;
    values?.add(value, n);
    if (match(value, n.node)) out.push(n.node);
  }
  values?.finish();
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

type QueryError = GetErrorFunction<any[]>;

function singleResult(els: any[], container: any, args: any[], getMultipleError: QueryError): any {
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
}

function requireMatches(els: any[], container: any, args: any[], getMissingError: QueryError): any[] {
  if (!els.length) throw getConfig().getElementError(getMissingError(container, ...args), container);
  return els;
}

export function makeSingleQuery(allQuery: AnyQuery, getMultipleError: QueryError): AnyQuery {
  return (container, ...args) => singleResult(allQuery(container, ...args), container, args, getMultipleError);
}

export function makeGetAllQuery(allQuery: AnyQuery, getMissingError: QueryError): AnyQuery {
  return (container, ...args) => requireMatches(allQuery(container, ...args), container, args, getMissingError);
}

// Ours: `name` labels the span recorded when something subscribes to @ctrl/dom's tracing channel
// (one span per find, with how many times the getter ran).
export function makeFindQuery(getter: AnyQuery, name = "find"): AnyQuery {
  return (container: any, text: any, options: any, waitForOptions: any) => {
    const find = (span: SpanContext | null) =>
      waitForInSpan(() => getter(container, text, options), { container, ...waitForOptions }, span);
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

function checkSuggestion(container: any, elements: any[], name: string, variant: Variant): void {
  const first = getSuggestedQuery(elements[0], variant);
  if (!first || name.endsWith(first.queryName)) return;
  const message = first.toString();
  for (let i = 1; i < elements.length; i++) {
    if (getSuggestedQuery(elements[i], variant)?.toString() !== message) return;
  }
  throw getConfig().getElementError(
    `A better query is available, try this:
${message}
`,
    container,
  );
}

export function wrapSingleQueryWithSuggestion(query: AnyQuery, name: string, variant: Variant): AnyQuery {
  return (container, ...args) => {
    const element = query(container, ...args);
    if (element && shouldSuggest(args)) checkSuggestion(container, [element], name, variant);
    return element;
  };
}

export function wrapAllByQueryWithSuggestion(query: AnyQuery, name: string, variant: Variant): AnyQuery {
  return (container, ...args) => {
    const els = query(container, ...args);
    if (els.length && shouldSuggest(args)) checkSuggestion(container, els, name, variant);
    return els;
  };
}

export function buildQueries(
  queryAllBy: AnyQuery,
  getMultipleError: QueryError,
  getMissingError: QueryError,
): AnyQuery[] {
  const queryName = queryAllBy.name;
  const by = queryName.startsWith("queryAll") ? queryName.slice("queryAll".length) : "";
  // Forward one argument list through matching, validation and suggestions.
  // Custom queries can accept any number of arguments.
  function build(variant: Exclude<Variant, "queryAll">): AnyQuery {
    const name = variant + by;
    const all = variant === "getAll" || variant === "findAll";
    const run = (container: any, args: any[]) => {
      const els = queryAllBy(container, ...args);
      if (variant !== "query") requireMatches(els, container, args, getMissingError);
      const result = all ? els : singleResult(els, container, args, getMultipleError);
      if (els.length && shouldSuggest(args)) checkSuggestion(container, els, queryName, variant);
      return result;
    };
    if (variant === "find" || variant === "findAll") {
      return makeFindQuery((container, ...args) => run(container, args), name);
    }
    return (container, ...args) => {
      if (!tracing()) return run(container, args);
      return traceSync(QUERY_OP, describeCall(name, args), (span) => {
        const result = run(container, args);
        span.data.matches = matchCount(result);
        return result;
      });
    };
  }
  return [build("query"), build("getAll"), build("get"), build("findAll"), build("find")];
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
