import { $version, derivedCache, firstElementChild, nextElementInTree, type NodeImpl } from "@ctrl/dom/internal";
import type { textMatcher } from "./matches.ts";

interface Values {
  version: number;
  nodes: NodeImpl["node"][];
  strings: string[] | null;
}
const newCache = () => new WeakMap<NodeImpl, Values>();

// For repeated nonempty string queries with built-in normalizers, remember
// raw values in tree order. A mutation changes the version. Removal also drops
// the document's derived caches so cleanup releases the previous render.
export function repeatedValues(read: (el: NodeImpl) => string | null) {
  const seen = new WeakMap<NodeImpl, number>();
  return (root: NodeImpl, match: ReturnType<typeof textMatcher>, out: any[]): boolean => {
    const doc = root.doc;
    const version = doc[$version];
    // A single query after a render should not allocate arrays of candidates.
    if (seen.get(root) !== version) {
      seen.set(root, version);
      return false;
    }
    const cache = derivedCache(doc, seen, newCache);
    let hit = cache.get(root);
    if (hit?.version !== version) {
      const strings: string[] = [];
      const nodes: NodeImpl["node"][] = [];
      for (let n = firstElementChild(root); n !== null; n = nextElementInTree(n, root)) {
        const value = read(n);
        // A button-like input can have a user-defined value getter. Remember
        // to keep using the live walk until the next mutation.
        if (value === null) {
          cache.set(root, { version, nodes: [], strings: null });
          return false;
        }
        if (value !== "") {
          strings.push(value);
          nodes.push(n.node);
        }
      }
      hit = { version, strings, nodes };
      cache.set(root, hit);
    }
    const { strings, nodes } = hit;
    if (strings === null) return false;
    for (let i = 0; i < strings.length; i++) {
      if (match(strings[i], nodes[i])) out.push(nodes[i]);
    }
    return true;
  };
}
