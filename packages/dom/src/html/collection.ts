// HTMLCollection over a custom membership function (table.rows, tBodies, map.areas, cells).
// Keeps dom-core's version-stamped caching by overriding `_collect`. The collection is structural
// (stamped with the tree version), so a fill must depend only on the tree and tag names. The class
// is named HTMLCollection so pretty-format and `constructor.name` match browsers.

import { HTMLCollection as Base, indexDescendants } from "../collections/HTMLCollection.ts";
import type { Element } from "../nodes/Element.ts";
import type { NodeImpl } from "../nodes/NodeImpl.ts";
import { $fill } from "../keys.ts";

export type Fill = (root: NodeImpl, out: Element[]) => void;

const FnCollection = class HTMLCollection extends Base {
  declare [$fill]: Fill;

  constructor(root: NodeImpl, fill: Fill) {
    super(root, false, null, true);
    Object.defineProperty(this, $fill, { value: fill });
  }

  override _collect(out: Element[]): void {
    this[$fill](this._s.root, out);
  }
};

export function fnCollection(root: NodeImpl, fill: Fill, indexed = true): Base {
  const collection = new FnCollection(root, fill);
  return indexed ? indexDescendants(collection) : collection;
}

interface PositionState {
  last: number;
  scanBudget: number;
  positions: Map<Element, number> | null;
}

// Snapshots contain each member once and are never edited in place. Keying by the
// array (not the collection) lets mutation discard an index without touching it.
// The weak key also lets GC release the index and its members if nobody reads again.
const positionStates = new WeakMap<Element[], PositionState>();

export function indexInSnapshot(items: Element[], target: NodeImpl): number {
  const element = target.node as Element;
  // Scanning a small snapshot is cheaper than even consulting the weak cache.
  if (items.length < 32) return items.indexOf(element);
  let state = positionStates.get(items);
  if (state?.positions != null) return state.positions.get(element) ?? -1;
  const last = state?.last ?? 0;
  if (items[last] === element) return last;
  if (state === undefined) {
    // Budget in entries visited by slow scans, not in getter calls.
    state = { last, scanBudget: items.length * 8, positions: null };
    positionStates.set(items, state);
  }
  // Sequential, reverse and repeated reads don't spend the budget.
  if (last + 1 < items.length && items[last + 1] === element) return ++state.last;
  if (last > 0 && items[last - 1] === element) return --state.last;

  const index = items.indexOf(element);
  if (index >= 0) state.last = index;
  // Native indexOf is cheaper per entry than a Map insertion. Let it scan
  // several snapshots' worth of entries before paying O(n) to stop scanning.
  state.scanBudget -= index >= 0 ? index + 1 : items.length;
  if (state.scanBudget <= 0) {
    const positions = new Map<Element, number>();
    for (let i = 0; i < items.length; i++) positions.set(items[i], i);
    state.positions = positions;
  }
  return index;
}
