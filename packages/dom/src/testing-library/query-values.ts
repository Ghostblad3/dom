import { $version, derivedCache, type NodeImpl } from "@ctrl/dom/internal";
import { defaultNormalizer, type Matcher, type NormalizerFn, type textMatcher } from "./matches.ts";

const MIN_INDEX_VALUES = 64;
const MAX_KEY_UPDATES = 4;
// Building the map costs about 20 scans of the React benchmark's 200 rows.
const INDEX_COST = 20;
const MIN_READS = 2 * INDEX_COST;

// Index positions so replacing a node with the same text needs no index update.
type ExactIndex = Map<string, number | number[]>;

// Most values occur once. Only duplicates need a list, ordered by buffer position.
function insert(index: ExactIndex, key: string, i: number): void {
  const prior = index.get(key);
  if (prior === undefined) index.set(key, i);
  else if (typeof prior === "number") index.set(key, i < prior ? [i, prior] : [prior, i]);
  else if (prior[prior.length - 1] < i) prior.push(i);
  else {
    let j = 0;
    while (prior[j] < i) j++;
    prior.splice(j, 0, i);
  }
}

function indexValues(strings: string[]): ExactIndex {
  const index: ExactIndex = new Map();
  for (let i = 0; i < strings.length; i++) insert(index, defaultNormalizer(strings[i]), i);
  return index;
}

function replaceKey(index: ExactIndex, i: number, before: string, after: string): void {
  if (before === after) return;
  const prior = index.get(before)!;
  if (typeof prior === "number") index.delete(before);
  else {
    prior.splice(prior.indexOf(i), 1);
    if (prior.length === 1) index.set(before, prior[0]);
  }
  insert(index, after, i);
}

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
  private changes = 0;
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
    this.changes = 0;
    return true;
  }

  add(value: string, node: NodeImpl): void {
    if (!value || this.state === "disabled") return;
    const i = this.count++;
    if (this.exactReads && this.changes <= MAX_KEY_UPDATES && this.strings[i] !== value) {
      this.changes++;
      if (this.exactIndex && this.changes <= MAX_KEY_UPDATES && i < this.strings.length) {
        replaceKey(this.exactIndex, i, defaultNormalizer(this.strings[i]), defaultNormalizer(value));
      }
    }
    this.strings[i] = value;
    this.nodes[i] = node.node;
  }

  disable(): void {
    if (this.state === "disabled") return;
    this.state = "disabled";
    this.exactIndex = null;
    this.nodes.length = this.strings.length = 0;
  }

  finish(): void {
    if (this.state === "disabled") return;
    if (this.strings.length !== this.count || this.changes > MAX_KEY_UPDATES) {
      this.exactIndex = null;
      // Charge a full rebuild against recent reads. A busy buffer can still
      // index immediately, but one long batch can't pay for every future edit.
      this.exactReads = Math.max(0, Math.min(MIN_READS, this.exactReads - INDEX_COST));
    }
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
      ++this.exactReads > MIN_READS
    ) {
      this.exactIndex ??= indexValues(strings);
      const positions = this.exactIndex.get(exactText);
      if (typeof positions === "number") out.push(nodes[positions]);
      else if (positions) for (let i = 0; i < positions.length; i++) out.push(nodes[positions[i]]);
      return out;
    }
    // Keep raw values for fuzzy matching and non-default whitespace options.
    for (let i = 0; i < count; i++) {
      if (match(strings[i], nodes[i])) out.push(nodes[i]);
    }
    return out;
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
