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

// A row or option walk usually asks for adjacent positions. The hint holds only a
// number and is always checked against the current snapshot before use.
const previousIndex = new WeakMap<Element[], number>();

export function indexInSnapshot(items: Element[], target: NodeImpl): number {
  const element = target.node as Element;
  if (items.length < 32) return items.indexOf(element);
  const last = previousIndex.get(items) ?? 0;
  if (items[last] === element) return last;
  let index: number;
  if (last + 1 < items.length && items[last + 1] === element) index = last + 1;
  else if (last > 0 && items[last - 1] === element) index = last - 1;
  else index = items.indexOf(element);
  if (index >= 0) previousIndex.set(items, index);
  return index;
}
