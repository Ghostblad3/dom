/**
 * Live ranges under random tree and text mutations, compared with jsdom.
 *
 * Specs:
 *   DOM live ranges — https://dom.spec.whatwg.org/#concept-live-range
 *   insert step 2 — https://dom.spec.whatwg.org/#concept-node-insert
 *   remove steps 4-7 — https://dom.spec.whatwg.org/#concept-node-remove
 *   replace data steps 8-11 — https://dom.spec.whatwg.org/#concept-cd-replace
 *   split a Text node steps 7.2-7.5 — https://dom.spec.whatwg.org/#concept-text-split
 *   normalize() step 6 — https://dom.spec.whatwg.org/#dom-node-normalize
 *   Selection — https://w3c.github.io/selection-api/#selection-interface
 *
 * The mutation algorithms skip the range steps for nodes without range marks (F_RANGE /
 * F_RANGE_BELOW in nodes/constants.ts). A missed mark leaves a boundary point stale, which only
 * shows after particular mutation sequences, so this replays seeded random sequences on both
 * implementations and compares every range and the selection after each step.
 */
import { describe, expect, onTestFinished, test } from "vitest";
import { JSDOM } from "jsdom";
import { createWindow } from "@ctrl/dom";

/** mulberry32: a seeded PRNG whose every output bit is usable (an LCG's low bits cycle). */
function mulberry32(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n) | 0;
  };
}

const MARKUP =
  "<div><p>aaaa<b>bbbb</b>cccc</p><p>dddd<i>eeee</i></p><ul><li>1111</li><li>2222</li><li>3333</li></ul></div><section><span>xxxx</span>yyyy</section>";

type Op = [kind: number, a: number, b: number, c: number];

/** Operation kinds 0-12 mutate the tree and move ranges; 13-19 move the selection (see replay). */
const TREE_OPS = 13;
const ALL_OPS = 20;

function ops(seed: number, count: number, kinds = TREE_OPS): Op[] {
  const rnd = mulberry32(seed);
  const out: Op[] = [];
  for (let i = 0; i < count; i++) out.push([rnd(kinds), rnd(1000), rnd(1000), rnd(7)]);
  return out;
}

// jsdom drops empty Text siblings before relocating their range boundaries.
// Cover that case separately below, without excluding unrelated empty nodes.
function hasEmptyMerge(root: Node): boolean {
  for (let n = root.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 3 && n.nodeValue === "" && n.previousSibling?.nodeType === 3) return true;
    if (n.firstChild && hasEmptyMerge(n)) return true;
  }
  return false;
}

/** Runs `ops` and returns one line per step: every range and the selection, with stable node IDs. */
function replay(win: any, steps: Op[]): string[] {
  const d = win.document;
  const root = d.createElement("div");
  root.innerHTML = MARKUP;
  d.body.replaceChildren(root);
  win.getSelection().removeAllRanges();
  const nodes: any[] = [];
  const walk = (n: any): void => {
    nodes.push(n);
    for (const c of n.childNodes) walk(c);
  };
  walk(root);
  // Keep observation IDs separate from the pool of nodes the generator can pick.
  const ids = new Map<unknown, string>([
    [d, "document"],
    [d.documentElement, "html"],
    [d.head, "head"],
    [d.body, "body"],
    [d.doctype, "doctype"],
    ...nodes.map((node, i): [unknown, string] => [node, `initial-${i}`]),
  ]);
  const at = (node: any): string => {
    if (node === null) return "null";
    const id = ids.get(node);
    if (id === undefined)
      throw new Error(
        `Unregistered boundary ${node?.nodeName} (${node?.data}) at step ${log.length}: ${steps[log.length]}`,
      );
    return id;
  };
  const len = (n: any): number => (n.nodeType === 3 ? n.data.length : n.childNodes.length);
  const ranges: any[] = [];
  const log: string[] = [];
  // jsdom compares the selection's old range with its new one when it moves, and throws an
  // internal error ("Boundary points should have the same root!") when a range it handed out has
  // since been moved to a removed subtree: the selection is only moved while its ends are connected.
  const movable = (): boolean => {
    const sel = win.getSelection();
    return sel.rangeCount === 0 || (sel.anchorNode.isConnected && sel.focusNode.isConnected);
  };
  for (const [step, [op, a, b, c]] of steps.entries()) {
    const x = nodes[a % nodes.length];
    const y = nodes[b % nodes.length];
    let line = "";
    try {
      switch (op) {
        case 0: {
          const r = d.createRange();
          r.setStart(x, Math.min(c, len(x)));
          ranges.push(r);
          break;
        }
        case 1:
          if (ranges.length !== 0) ranges[c % ranges.length].setEnd(y, Math.min(c % 5, len(y)));
          break;
        case 2:
          if (x !== root) x.remove();
          break;
        case 3:
          y.insertBefore(x, y.childNodes[c % (y.childNodes.length + 1)] ?? null);
          break;
        case 4:
          if (x.nodeType === 3) x.data = "zz" + c;
          break;
        case 5:
          if (x.nodeType === 3 && x.data.length > 1) {
            const tail = x.splitText(1);
            nodes.push(tail);
            ids.set(tail, `split-${step}`);
          }
          break;
        case 6:
          if (x.nodeType === 3) x.deleteData(1, 2);
          break;
        case 7: {
          const f = d.createDocumentFragment();
          ids.set(f, `fragment-${step}`);
          // Spell out the staging fragment used by append(x, y) so it has an ID even
          // after its children have been moved and a live boundary still points into it.
          const staging = d.createDocumentFragment();
          ids.set(staging, `append-staging-${step}`);
          staging.appendChild(x);
          staging.appendChild(y);
          f.appendChild(staging);
          nodes[(a + b) % nodes.length].appendChild(f);
          break;
        }
        case 8:
          if (x.nodeType === 3) x.insertData(Math.min(c, x.data.length), "ins");
          else if (!hasEmptyMerge(x)) x.normalize();
          break;
        case 9:
          if (x.nodeType === 1) {
            x.textContent = "t" + c;
            ids.set(x.firstChild, `replacement-text-${step}`);
          }
          break;
        case 10:
          if (ranges.length !== 0) ranges[c % ranges.length].selectNodeContents(x);
          break;
        case 11:
          if (movable()) win.getSelection().setBaseAndExtent(x, 0, y, 0);
          break;
        case 12:
          if (ranges.length !== 0) {
            const range = ranges[c % ranges.length];
            const start = range.startContainer;
            const inserted = d.createTextNode("n" + c);
            ids.set(inserted, `inserted-text-${step}`);
            range.insertNode(inserted);
            if (start.nodeType === 3 && inserted.nextSibling !== null)
              ids.set(inserted.nextSibling, `insert-split-${step}`);
          }
          break;
        // The selection's own moves. Its range is the selection's alone until getRangeAt() hands
        // it out, and @ctrl/dom then moves that one range in place (traversal/Selection.ts
        // #setNewRange) instead of making a new one per move as jsdom does.
        case 13:
          if (x.isConnected && movable()) win.getSelection().collapse(x, Math.min(c, len(x)));
          break;
        case 14:
          if (y.isConnected && movable() && win.getSelection().rangeCount !== 0)
            win.getSelection().extend(y, Math.min(c % 5, len(y)));
          break;
        case 15:
          if (movable() && win.getSelection().rangeCount !== 0) {
            if (c % 2 === 0) win.getSelection().collapseToStart();
            else win.getSelection().collapseToEnd();
          }
          break;
        case 16:
          if (x.isConnected && movable()) win.getSelection().selectAllChildren(x);
          break;
        case 17: {
          // Handed out: from here on it is the caller's range too, and later moves of the
          // selection must leave it where it is.
          const sel = win.getSelection();
          if (sel.rangeCount !== 0 && !ranges.includes(sel.getRangeAt(0))) ranges.push(sel.getRangeAt(0));
          break;
        }
        case 18:
          win.getSelection().removeAllRanges();
          break;
        case 19:
          if (ranges.length !== 0 && movable() && ranges[c % ranges.length].startContainer.isConnected) {
            win.getSelection().removeAllRanges();
            win.getSelection().addRange(ranges[c % ranges.length]);
          }
          break;
      }
    } catch (e: any) {
      line = `${e.name} `;
    }
    const sel = win.getSelection();
    line += ranges
      .map((r) => `${at(r.startContainer)}:${r.startOffset}-${at(r.endContainer)}:${r.endOffset}`)
      .join(",");
    line += ` | ${at(sel.anchorNode)}:${sel.anchorOffset}-${at(sel.focusNode)}:${sel.focusOffset}`;
    line += ` ${sel.rangeCount} ${sel.type}`;
    log.push(line);
  }
  return log;
}

describe("live ranges under mutation — https://dom.spec.whatwg.org/#concept-live-range", () => {
  test("boundary points and the selection match jsdom after every step of 100 random 120-step sequences", () => {
    const ours = createWindow();
    onTestFinished(() => ours.close());
    const jsdom = new JSDOM("<!doctype html><body></body>").window;
    onTestFinished(() => jsdom.close());
    expect.assertions(100);
    for (let seed = 1; seed <= 100; seed++) {
      const steps = ops(seed, 120);
      const a = replay(ours, steps);
      const b = replay(jsdom, steps);
      const i = a.findIndex((line, k) => line !== b[k]);
      expect(i, `Seed ${seed}, step ${i}, op ${steps[i]}: ${a[i]} vs ${b[i]}`).toBe(-1);
    }
  }, 30_000);

  // The sequences above only move the selection with setBaseAndExtent, which always makes a new
  // range. These also collapse, extend and select, which move the selection's own range in place
  // while nobody else has it, and hand that range out with getRangeAt() at random points: a range
  // moved in place has to take its boundary marks along (or a later removal misses it), and one
  // that was handed out must not move with the selection any more.
  test("with the selection collapsing, extending, selecting and handing out its range between the mutations: 150 random 120-step sequences match jsdom", () => {
    const ours = createWindow();
    onTestFinished(() => ours.close());
    const jsdom = new JSDOM("<!doctype html><body></body>").window;
    onTestFinished(() => jsdom.close());
    expect.assertions(150);
    for (let seed = 1001; seed <= 1150; seed++) {
      const steps = ops(seed, 120, ALL_OPS);
      const a = replay(ours, steps);
      const b = replay(jsdom, steps);
      const i = a.findIndex((line, k) => line !== b[k]);
      expect(i, `Seed ${seed}, step ${i}, op ${steps[i]}: ${a[i]} vs ${b[i]}`).toBe(-1);
    }
  }, 30_000);
});

describe("remove steps 4-7 after the boundary's subtree was inserted — https://dom.spec.whatwg.org/#concept-node-remove", () => {
  // remove() skips the range steps unless the removed node has F_RANGE_BELOW, which insertion
  // must carry up to a boundary's new ancestors (nodes/tree.ts link()). A boundary only travels
  // with its subtree when that subtree was detached (moving a connected node, or inserting a
  // fragment's children, removes them first, which moves the boundary out to the old parent).
  // Each way of inserting one:
  const inserts: [string, (d: any, node: any, into: any) => void][] = [
    ["appendChild", (_d, node, into) => into.appendChild(node)],
    ["insertBefore", (_d, node, into) => into.insertBefore(node, into.firstChild)],
    ["replaceChildren", (_d, node, into) => into.replaceChildren(node)],
  ];
  for (const [how, insert] of inserts) {
    test(`a range set in a detached subtree inserted by ${how} follows the removal of its new ancestor`, () => {
      const w = createWindow();
      const d = w.document as any;
      d.body.innerHTML = "<section><div id=b></div></section>";
      const b = d.getElementById("b");
      const section = b.parentNode;
      const span = d.createElement("span");
      span.innerHTML = "<i>hello</i>";
      const r = d.createRange();
      r.setStart(span.firstChild.firstChild, 2);
      insert(d, span, b);
      expect([r.startContainer, r.startOffset]).toEqual([span.firstChild.firstChild, 2]);
      section.removeChild(b);
      expect([r.startContainer, r.startOffset]).toEqual([section, 0]);
      w.close();
    });
  }
});

describe("normalize() — https://dom.spec.whatwg.org/#dom-node-normalize", () => {
  test("step 6: a boundary before an empty trailing Text node moves to the survivor", () => {
    const w = createWindow();
    onTestFinished(() => w.close());
    const p = w.document.createElement("p");
    p.append("ab", "");
    const range = w.document.createRange();
    range.setStart(p, 1);
    p.normalize();
    expect(range.startContainer).toBe(p.firstChild);
    expect(range.startOffset).toBe(2);
  });

  test("step 6: ranges in or between the merged Text nodes move into the first one", () => {
    const w = createWindow();
    const d = w.document;
    const p = d.createElement("p");
    d.body!.append(p);
    p.append("ab", "cd", "ef");
    const inMerged = d.createRange();
    inMerged.setStart(p.childNodes[1]!, 1);
    // Step 6.3: start node is currentNode's parent and start offset is currentNode's index.
    const between = d.createRange();
    between.setStart(p, 2);
    // A selection elsewhere must not stop either from moving.
    d.getSelection()!.collapse(d.body, 0);
    p.normalize();
    const text = p.firstChild!;
    expect(p.childNodes.length).toBe(1);
    expect([inMerged.startContainer, inMerged.startOffset]).toEqual([text, 3]);
    expect([between.startContainer, between.startOffset]).toEqual([text, 4]);
    w.close();
  });
});
