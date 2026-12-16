import { $version, derivedCache, type NodeImpl } from "@ctrl/dom/internal";
import { isRegExpWhitespace } from "../text-whitespace.ts";
import type { Matcher, NormalizerFn, textMatcher } from "./matches.ts";

// A live walk fills the buffer. Index it on the fourth subsequent exact
// lookup. Shorter runs rarely recover the cost of building the index.
const INDEX_AT = 4;

// All built-in normalizers preserve non-whitespace characters. Sample the
// suffix (often a row number) so raw and normalized text land in the same
// bucket without normalizing every string. The matcher resolves collisions.
function bucket(text: string, size: number): number {
  let hash = 0;
  let count = 0;
  for (let i = text.length - 1; i >= 0 && count < 3; i--) {
    const code = text.charCodeAt(i);
    if (isRegExpWhitespace(code)) continue;
    hash = (hash * 31 + code) >>> 0;
    count++;
  }
  return hash % size;
}

// The first half holds bucket heads, the second links to the next candidate.
// One-based indices leave zero as the end. Prepend in reverse for tree order.
function buildIndex(strings: string[], previous: Uint16Array | null): Uint16Array {
  const size = strings.length;
  const index = previous?.fill(0, 0, size) ?? new Uint16Array(2 * size);
  for (let i = size - 1; i >= 0; i--) {
    const slot = bucket(strings[i], size);
    index[size + i] = index[slot];
    index[slot] = i + 1;
  }
  return index;
}

// Each query records candidates during its normal walk. Only publish a
// complete buffer. Switching to a live getter or throwing leaves it unready
// so a nested lookup cannot read a partial result.
export class QueryValues {
  version: number;
  private exactReads = 0;
  private state: "recording" | "ready" | "disabled" = "recording";
  private count = 0;
  private nodes: NodeImpl["node"][] = [];
  private strings: string[] = [];
  private index: Uint16Array | null = null;

  constructor(version: number) {
    this.version = version;
  }

  get ready(): boolean {
    return this.state === "ready";
  }

  // Only refill buffers that saw repeat lookups on a large enough tree.
  reuse(version: number): boolean {
    if (!this.ready || !this.exactReads) return false;
    this.version = version;
    this.state = "recording";
    this.count = this.exactReads = 0;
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
    this.index = null;
  }

  finish(): void {
    if (this.state === "disabled") return;
    this.nodes.length = this.strings.length = this.count;
    if (this.index?.length !== this.count * 2) this.index = null;
    this.state = "ready";
  }

  collect(text: Matcher, exact: boolean, match: ReturnType<typeof textMatcher>, out: any[]): any[] {
    const { strings, nodes, count } = this;
    if (exact && typeof text === "string" && count >= 32 && count <= 0xffff) {
      this.exactReads++;
      if (this.exactReads === INDEX_AT) this.index = buildIndex(strings, this.index);
      // A reused array still contains the previous version until rebuilt.
      const index = this.index;
      if (this.exactReads >= INDEX_AT && index) {
        for (let i = index[bucket(text, count)] - 1; i >= 0; i = index[count + i] - 1) {
          if (match(strings[i], nodes[i])) out.push(nodes[i]);
        }
        return out;
      }
    }
    for (let i = 0; i < count; i++) {
      if (match(strings[i], nodes[i])) out.push(nodes[i]);
    }
    return out;
  }
}

// A first lookup stores just the version. After an edit, reuse buffers
// that actually answered a query. Removal drops the per-document map.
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
