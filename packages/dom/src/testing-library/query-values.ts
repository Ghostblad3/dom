import { $version, derivedCache, type NodeImpl } from "@ctrl/dom/internal";
import { defaultNormalizer, type Matcher, type NormalizerFn, type textMatcher } from "./matches.ts";

const MIN_INDEX_VALUES = 64;
// On the 200-row React fixture, building the index costs about 20 buffer scans.
const INDEX_COST = 20;
const COLD_SCANS = 2 * INDEX_COST;

// Store buffer positions in query order. A unique value needs no array.
type ExactIndex = Map<string, number | number[]>;

// Each query records candidates during its normal walk. Only publish a
// complete buffer. Switching to a live getter or throwing leaves it unready
// so a nested lookup cannot read a partial result.
export class QueryValues {
  version: number;
  private state: "recording" | "ready" | "used" | "disabled" = "recording";
  private count = 0;
  private nodes: NodeImpl["node"][] = [];
  private strings: string[] = [];
  private exactReads = 0;
  private indexAfter = COLD_SCANS;
  private exactIndex: ExactIndex | null = null;

  constructor(version: number) {
    this.version = version;
  }

  get ready(): boolean {
    return this.state === "ready" || this.state === "used";
  }

  reuse(version: number): boolean {
    if (this.state !== "used") return false;
    this.version = version;
    this.state = "recording";
    this.count = 0;
    // One busy version can be followed by a short burst. Reduce the scan
    // budget in steps (40, 20, 2) and reset it after any quiet version.
    this.indexAfter = this.exactReads >= INDEX_COST ? Math.max(2, this.indexAfter - INDEX_COST) : COLD_SCANS;
    this.exactReads = 0;
    this.exactIndex = null;
    return true;
  }

  add(value: string, node: NodeImpl): void {
    if (!value || this.state === "disabled") return;
    const i = this.count++;
    this.strings[i] = value;
    this.nodes[i] = node.node;
  }

  disable(): void {
    if (this.state === "disabled") return;
    this.state = "disabled";
    this.nodes.length = this.strings.length = 0;
  }

  finish(): void {
    if (this.state === "disabled") return;
    this.nodes.length = this.strings.length = this.count;
    this.state = "ready";
  }

  collect(
    match: ReturnType<typeof textMatcher>,
    out: any[],
    exactText: Matcher | null,
    normalizer: NormalizerFn,
  ): any[] {
    const { strings, nodes, count } = this;
    this.state = "used";
    if (
      count >= MIN_INDEX_VALUES &&
      typeof exactText === "string" &&
      normalizer === defaultNormalizer &&
      ++this.exactReads > this.indexAfter
    ) {
      this.exactIndex ??= this.buildExactIndex();
      // Testing Library normalizes candidate values, not the search string.
      const found = this.exactIndex.get(exactText);
      if (typeof found === "number") out.push(nodes[found]);
      else if (found !== undefined) {
        for (let i = 0; i < found.length; i++) out.push(nodes[found[i]]);
      }
      return out;
    }
    // Keep raw values for fuzzy matching and non-default whitespace options.
    for (let i = 0; i < count; i++) {
      if (match(strings[i], nodes[i])) out.push(nodes[i]);
    }
    return out;
  }

  private buildExactIndex(): ExactIndex {
    const index: ExactIndex = new Map();
    for (let i = 0; i < this.count; i++) {
      const key = defaultNormalizer(this.strings[i]);
      // Empty search strings bypass the buffer, so they cannot hit this index.
      if (key === "") continue;
      const prior = index.get(key);
      if (prior === undefined) index.set(key, i);
      else if (typeof prior === "number") index.set(key, [prior, i]);
      else prior.push(i);
    }
    return index;
  }
}

// Each query kind has a per-document map keyed by container. The first lookup
// stores only the version; a repeat at that version records the buffer. After
// an edit, reuse buffers that answered a query. Subtree removal drops the map
// so stale buffers cannot keep removed nodes alive.
const newCache = () => new WeakMap<NodeImpl, number | QueryValues>();

export function queryValues(root: NodeImpl, key: object, text: Matcher, normalizer?: NormalizerFn): QueryValues | null {
  if (typeof text !== "string" || !text || normalizer) return null;
  const version = root.doc[$version];
  const cache = derivedCache(root.doc, key, newCache);
  const prior = cache.get(root);
  if (prior instanceof QueryValues) {
    if (prior.version === version) return prior.ready ? prior : null;
    if (prior.reuse(version)) return prior;
  }
  if (prior !== version) {
    cache.set(root, version);
    return null;
  }
  const values = new QueryValues(version);
  cache.set(root, values);
  return values;
}
