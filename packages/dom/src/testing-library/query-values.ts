import { $version, derivedCache, type NodeImpl } from "@ctrl/dom/internal";
import type { Matcher, NormalizerFn, textMatcher } from "./matches.ts";

// Each query records candidates during its normal walk. Only publish a
// complete buffer. Switching to a live getter or throwing leaves it unready
// so a nested lookup cannot read a partial result.
export class QueryValues {
  version: number;
  private state: "recording" | "ready" | "used" | "disabled" = "recording";
  private count = 0;
  private nodes: NodeImpl["node"][] = [];
  private strings: string[] = [];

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

  collect(match: ReturnType<typeof textMatcher>, out: any[]): any[] {
    const { strings, nodes, count } = this;
    this.state = "used";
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
