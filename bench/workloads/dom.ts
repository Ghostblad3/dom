// DOM micro workloads, ported from ~/gh/dom-bench (src/workloads.jsx) and
// ~/gh/vibedom/bench/dom-bench/render-workloads.mjs. Same operations and verification, adapted
// to this harness (fixture creation, resets and verification are untimed).

import { runInNewContext } from "node:vm";
import type { Workload } from "./types.ts";
import { check, eq } from "./types.ts";

const size = 1000;
const tags = ["div", "span", "button", "input"];
const rowsHtml = Array.from(
  { length: 250 },
  (_, i) => `<div class="row" data-testid="row-${i}"><span>Item ${i}</span></div>`,
).join("");

// React 19's listenToAllSupportedEvents on a root container, in order: type:options, where c is
// `true`, b `false`, cp `{capture: true, passive: true}` and bp `{passive: true}` (recorded from
// react-dom 19.3.1 createRoot on jsdom).
const reactRootListeners = (
  "abort:c auxclick:b auxclick:c beforetoggle:c cancel:c canplay:c canplaythrough:c click:b " +
  "click:c close:c contextmenu:b contextmenu:c copy:b copy:c cut:b cut:c drag:b drag:c " +
  "dragend:b dragend:c dragenter:b dragenter:c dragexit:b dragexit:c dragleave:b dragleave:c " +
  "dragover:b dragover:c dragstart:b dragstart:c drop:b drop:c durationchange:c emptied:c " +
  "encrypted:c ended:c error:c fullscreenchange:b fullscreenchange:c fullscreenerror:b " +
  "fullscreenerror:c gotpointercapture:b gotpointercapture:c input:b input:c invalid:c " +
  "keydown:b keydown:c keypress:b keypress:c keyup:b keyup:c load:c loadeddata:c " +
  "loadedmetadata:c loadstart:c lostpointercapture:b lostpointercapture:c mousedown:b " +
  "mousedown:c mousemove:b mousemove:c mouseout:b mouseout:c mouseover:b mouseover:c mouseup:b " +
  "mouseup:c paste:b paste:c pause:c play:c playing:c pointercancel:b pointercancel:c " +
  "pointerdown:b pointerdown:c pointermove:b pointermove:c pointerout:b pointerout:c " +
  "pointerover:b pointerover:c pointerup:b pointerup:c progress:c ratechange:c reset:b reset:c " +
  "resize:c seeked:c seeking:c stalled:c submit:b submit:c suspend:c timeupdate:c touchcancel:b " +
  "touchcancel:c touchend:b touchend:c touchstart:bp touchstart:cp volumechange:c scroll:c " +
  "toggle:c touchmove:bp touchmove:cp waiting:c wheel:bp wheel:cp scrollend:c " +
  "webkitAnimationEnd:b webkitAnimationEnd:c webkitAnimationIteration:b " +
  "webkitAnimationIteration:c webkitAnimationStart:b webkitAnimationStart:c dblclick:b " +
  "dblclick:c focusin:b focusin:c focusout:b focusout:c transitionrun:b transitionrun:c " +
  "transitionstart:b transitionstart:c transitioncancel:b transitioncancel:c transitionend:b " +
  "transitionend:c change:b change:c compositionend:b compositionend:c textInput:b textInput:c " +
  "compositionstart:b compositionstart:c compositionupdate:b compositionupdate:c"
)
  .split(" ")
  .map((entry) => {
    const [type, o] = entry.split(":");
    const options =
      o === "c" ? true : o === "b" ? false : o === "cp" ? { capture: true, passive: true } : { passive: true };
    return [type, options] as const;
  });

function liveChildren(id: string, count: number, mixed = false): Workload {
  return {
    id,
    title: `Remove ${count.toLocaleString("en-US")} elements through a live children collection${mixed ? " using mixed reads" : ""}, leaving text siblings`,
    kind: "dom",
    // Keep the large before/after probes from dominating the cross-engine suite.
    configs: count > size ? ["ctrl-dom"] : undefined,
    iterations: 16,
    warmup: 4,
    setup({ document }) {
      const host = document.createElement("div");
      document.body.append(host);
      const children = host.children;
      const html = (mixed ? '<i name="row"></i> ' : "<i></i> ").repeat(count);
      return {
        beforeEach() {
          host.innerHTML = html;
          eq(children.length, count, "initial length");
        },
        run() {
          if (mixed) {
            for (let i = 0; i < count; i += 4) {
              eq(children.length, count - i, "live length");
              children[0].remove();
              children.item(0).remove();
              children.namedItem("row").remove();
              children[Symbol.iterator]().next().value.remove();
            }
          } else {
            for (let i = 0; i < count; i++) children[0].remove();
          }
        },
        verify() {
          eq(children.length, 0, "remaining elements");
          eq(host.textContent.length, count, "remaining spaces");
        },
        close() {
          host.remove();
        },
      };
    },
  };
}

function selectorHas(
  id: string,
  depth: number,
  branches: number,
  distribution: "default" | "dense" | "sparse" = "default",
): Workload {
  return {
    id,
    title: `Find panels containing a marker (${branches} branches of depth ${depth}, ${distribution}) after an edit`,
    kind: "dom",
    iterations: 60,
    warmup: 15,
    setup({ document }) {
      const container = document.createElement("main");
      document.body.append(container);
      const matches: unknown[] = [];
      const marker = document.createElement("i");
      for (let b = 0; b < branches; b++) {
        const subjectBranch = b === 0 || distribution !== "sparse";
        let parent = container;
        for (let i = 0; i < depth; i++) {
          const panel = document.createElement("div");
          panel.className = subjectBranch ? "panel" : "other";
          parent.append(panel);
          panel.append(document.createElement("span"));
          if (b === 0 || distribution === "dense") matches.push(panel);
          parent = panel;
        }
        if (b === 0) parent.append(marker);
        else if (distribution !== "default") parent.appendChild(document.createElement("i")).className = "marker";
      }
      let active = false;
      return {
        beforeEach() {
          active = !active;
          marker.className = active ? "marker" : "";
        },
        run() {
          return container.querySelectorAll(".panel:has(.marker)");
        },
        verify(result: ArrayLike<unknown>) {
          const offset = active ? 0 : depth;
          eq(result.length, matches.length - offset, "panel count");
          for (let i = 0; i < result.length; i++) eq(result[i] === matches[i + offset], true, "panel order");
        },
        close() {
          container.remove();
        },
      };
    },
  };
}

function shuffledRowPositions(count: number, replace = false): Workload {
  return {
    id: `dom/row-positions-shuffled-${replace ? "churn" : count}`,
    title: `Read ${count.toLocaleString("en-US")} shuffled table and section row positions ${replace ? "while replacing all rows" : "after a move"}`,
    kind: "dom",
    configs: replace || count > 1024 ? ["ctrl-dom"] : undefined,
    iterations: replace ? 160 : 25,
    warmup: replace ? 40 : 10,
    setup({ document }) {
      const table = document.body.appendChild(document.createElement("table"));
      table.createTHead().insertRow();
      const body = table.createTBody();
      const source = "<tr></tr>".repeat(count);
      const readRows = () => {
        body.innerHTML = source;
        const children = body.children;
        return Array.from({ length: count }, (_, i) => children[i]);
      };
      let rows = replace ? [] : readRows();
      const positions = new Int32Array(count * 2);
      const tableRows = replace ? table.rows : null;
      const sectionRows = replace ? body.rows : null;
      const gc = (globalThis as { gc?: () => void }).gc;
      const retainedKB: number[] = [];
      let cycles = 0;
      let moved = false;
      return {
        beforeEach() {
          if (replace) {
            rows = readRows();
            return;
          }
          const last = rows[count - 1];
          moved = !moved;
          if (moved) body.prepend(last);
          else body.append(last);
        },
        run() {
          for (let i = 0; i < count; i++) {
            // An odd stride visits each row exactly once for these power-of-two sizes.
            const j = (i * 197 + 463) & (count - 1);
            positions[j * 2] = rows[j].rowIndex;
            positions[j * 2 + 1] = rows[j].sectionRowIndex;
          }
        },
        verify() {
          for (let i = 0; i < count; i++) {
            const expected = moved ? (i + 1) & (count - 1) : i;
            eq(positions[i * 2], expected + 1, "table position");
            eq(positions[i * 2 + 1], expected, "section position");
          }
        },
        afterEach() {
          if (!replace) return;
          body.replaceChildren();
          rows = [];
          // Keep the table, section and both public collections, but don't
          // refresh the row snapshots before measuring the discarded rows.
          if (++cycles % 20 === 0 && gc !== undefined) {
            gc();
            gc();
            retainedKB.push(process.memoryUsage().heapUsed / 1024);
          }
        },
        extra(): Record<string, number> {
          if (retainedKB.length < 4) return {};
          const start = retainedKB[2];
          const end = retainedKB[retainedKB.length - 1];
          return {
            cleanupHeapGrowthKB: end - start,
            cleanupHeapGrowthKBPerCycle: (end - start) / ((retainedKB.length - 3) * 20),
          };
        },
        close() {
          if (replace) {
            eq(tableRows.length, 1, "only the header remains");
            eq(sectionRows.length, 0, "section stays live");
          }
          table.remove();
        },
      };
    },
  };
}

export const domWorkloads: Workload[] = [
  {
    id: "dom/shadow-slot-rename",
    title: "Rename a slot and redistribute light children across 251 slots with 250 distinct names",
    kind: "dom",
    // happy-dom does not expose the expected assignedSlot after a slot rename.
    configs: ["jsdom", "ctrl-dom"],
    iterations: 75,
    warmup: 25,
    setup({ document }) {
      const host = document.body.appendChild(document.createElement("div"));
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML =
        `<section>${Array.from({ length: 250 }, (_, i) => `<slot name="part-${i}"></slot>`).join("")}</section>` +
        '<slot name="part-0"></slot>';
      host.innerHTML = Array.from({ length: 250 }, (_, i) => `<span slot="part-${i}"></span>`).join("");
      const first = root.querySelector("slot");
      const fallback = root.lastChild;
      const child = host.firstChild;
      const last = root.firstChild.lastChild;
      let renamed = false;
      return {
        run() {
          renamed = !renamed;
          first.name = renamed ? "unused" : "part-0";
        },
        verify() {
          const winner = renamed ? fallback : first;
          eq(child.assignedSlot, winner, "first matching slot");
          const assigned = winner.assignedNodes();
          eq(assigned.length, 1, "one assigned child");
          eq(assigned[0], child, "assigned child");
          eq((renamed ? first : fallback).assignedNodes().length, 0, "inactive slot");
          eq(last.assignedNodes()[0], host.lastChild, "unaffected assignment");
        },
        close() {
          host.remove();
        },
      };
    },
  },
  {
    id: "dom/create-4k",
    title: "Create 4,000 ordinary elements",
    kind: "dom",
    iterations: 25,
    warmup: 8,
    setup({ document }) {
      return {
        run() {
          const out: any[] = [];
          for (let i = 0; i < size * 4; i++) out.push(document.createElement(tags[i % tags.length]));
          return out;
        },
        verify(elements: any) {
          eq(elements.length, size * 4, "count");
          for (let i = 0; i < elements.length; i++) {
            const el = elements[i];
            eq(el.localName, tags[i % tags.length], "localName");
            check(el.ownerDocument === document, "ownerDocument");
            check(el.parentNode === null && el.isConnected === false, "detached");
          }
        },
      };
    },
  },
  {
    id: "dom/svg-icons",
    title: "Create 1,000 SVG icons with a group and two paths",
    kind: "dom",
    iterations: 50,
    warmup: 15,
    setup({ document }) {
      const svg = "http://www.w3.org/2000/svg";
      return {
        run() {
          const icons = new Array(size);
          for (let i = 0; i < size; i++) {
            const icon = document.createElementNS(svg, "svg");
            const group = document.createElementNS(svg, "g");
            group.appendChild(document.createElementNS(svg, "path"));
            group.appendChild(document.createElementNS(svg, "path"));
            icon.appendChild(group);
            icons[i] = icon;
          }
          return icons;
        },
        verify(icons: any) {
          eq(icons.length, size, "icon count");
          for (const icon of icons) {
            const group = icon.firstChild;
            eq(icon.localName, "svg", "icon name");
            eq(group.localName, "g", "group name");
            eq(group.childNodes.length, 2, "path count");
            eq(group.lastChild.namespaceURI, svg, "path namespace");
            eq(group.lastChild.localName, "path", "path name");
          }
        },
      };
    },
  },
  {
    id: "dom/build-1000-rows",
    title: "Build 1,000 attributed rows (label + input)",
    kind: "dom",
    iterations: 20,
    warmup: 5,
    setup({ document }) {
      const container = document.createElement("main");
      document.body.append(container);
      return {
        run() {
          for (let i = 0; i < size; i++) {
            const row = document.createElement("div");
            row.className = "row";
            row.setAttribute("data-id", String(i));
            const label = document.createElement("label");
            label.htmlFor = `control-${i}`;
            label.textContent = `Row ${i}`;
            const input = document.createElement("input");
            input.id = `control-${i}`;
            input.name = `field-${i}`;
            input.value = String(i);
            row.append(label, input);
            container.append(row);
          }
        },
        verify() {
          eq(container.children.length, size, "rows");
          for (let i = 0; i < size; i++) {
            const row = container.children[i];
            eq(row.className, "row", "className");
            eq(row.dataset.id, String(i), "dataset.id");
            eq(row.children.length, 2, "row children");
            eq(row.firstChild.textContent, `Row ${i}`, "label text");
            eq(row.firstChild.htmlFor, `control-${i}`, "htmlFor");
            eq(row.lastChild.name, `field-${i}`, "input name");
            eq(row.lastChild.value, String(i), "input value");
            check(document.getElementById(`control-${i}`) === row.lastChild, "getElementById");
            check(row.lastChild.isConnected, "connected");
          }
        },
        afterEach() {
          container.replaceChildren();
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    id: "dom/attr-revisions",
    title: "Four revisions of four attributes on 1,000 elements",
    kind: "dom",
    iterations: 20,
    warmup: 5,
    setup({ document }) {
      const container = document.createElement("main");
      const elements: any[] = [];
      for (let i = 0; i < size; i++) {
        const el = document.createElement("button");
        el.setAttribute("class", "initial");
        el.setAttribute("aria-label", "Initial");
        el.setAttribute("data-state", "initial");
        el.setAttribute("title", "Initial");
        container.append(el);
        elements.push(el);
      }
      document.body.append(container);
      let revision = 0;
      return {
        run() {
          for (let round = 0; round < 4; round++) {
            revision++;
            for (let i = 0; i < elements.length; i++) {
              const el = elements[i];
              el.setAttribute("class", `state-${revision}`);
              el.setAttribute("aria-label", `Label ${revision}`);
              el.setAttribute("data-state", String(revision));
              el.setAttribute("title", `Title ${revision}`);
            }
          }
        },
        verify() {
          for (const el of elements) {
            eq(el.className, `state-${revision}`, "className");
            eq(el.getAttribute("aria-label"), `Label ${revision}`, "aria-label");
            eq(el.dataset.state, String(revision), "dataset.state");
            eq(el.title, `Title ${revision}`, "title");
            eq(el.attributes.length, 4, "attributes.length");
          }
          eq(container.querySelectorAll(`.state-${revision}`).length, size, "class query");
          eq(container.querySelectorAll(`[data-state="${revision}"]`).length, size, "attr query");
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    id: "dom/filter-keys",
    title: "Escape 200 filter option keys across 30 list rebuilds",
    kind: "dom",
    iterations: 35,
    warmup: 8,
    setup({ window }) {
      const keys = Array.from({ length: 200 }, (_, i) => `project:tag.${i}`);
      const expected = keys.map((_, i) => `project\\:tag\\.${i}`);
      const output = new Array<string>(keys.length);
      return {
        run() {
          for (let pass = 0; pass < 30; pass++) {
            for (let i = 0; i < keys.length; i++) output[i] = window.CSS.escape(keys[i]);
          }
        },
        verify() {
          for (let i = 0; i < keys.length; i++) eq(output[i], expected[i], "escaped key");
        },
      };
    },
  },
  {
    id: "dom/attr-toggle",
    title: "Toggle optional props on 1,000 buttons with stable attributes",
    kind: "dom",
    iterations: 30,
    warmup: 6,
    setup({ document }) {
      const container = document.createElement("main");
      const buttons = Array.from({ length: size }, (_, i) => {
        const el = document.createElement("button");
        el.setAttribute("type", "button");
        el.setAttribute("class", "action");
        el.setAttribute("aria-label", "Save");
        if (i % 2 === 0) {
          el.setAttribute("disabled", "");
          el.setAttribute("aria-busy", "true");
        }
        container.append(el);
        return el;
      });
      document.body.append(container);
      // Every iteration measures the same mix of removals and appends.
      let busyParity = 0;
      return {
        run() {
          busyParity = 1 - busyParity;
          for (let i = 0; i < buttons.length; i++) {
            const el = buttons[i];
            if (i % 2 === busyParity) {
              el.setAttribute("disabled", "");
              el.setAttribute("aria-busy", "true");
            } else {
              el.removeAttribute("disabled");
              el.removeAttribute("aria-busy");
            }
          }
        },
        verify() {
          for (let i = 0; i < buttons.length; i++) {
            const el = buttons[i];
            const busy = i % 2 === busyParity;
            eq(el.disabled, busy, "disabled");
            eq(el.getAttribute("aria-busy"), busy ? "true" : null, "aria-busy");
            eq(el.getAttribute("aria-label"), "Save", "aria-label");
            eq(el.attributes.length, busy ? 5 : 3, "attribute count");
          }
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    id: "dom/table-append",
    title: "Append 500 rows of five cells with the table editing APIs",
    kind: "dom",
    iterations: 10,
    warmup: 3,
    setup({ document }) {
      const table = document.createElement("table");
      const body = table.createTBody();
      document.body.append(table);
      return {
        beforeEach() {
          body.textContent = "";
        },
        run() {
          for (let i = 0; i < 500; i++) {
            const row = table.insertRow();
            for (let j = 0; j < 5; j++) row.insertCell().textContent = `C${j}`;
          }
        },
        verify() {
          eq(table.rows.length, 500, "rows");
          eq(table.rows[499].cells.length, 5, "cells");
          eq(table.rows[499].cells[4].textContent, "C4", "last cell");
        },
        close() {
          table.remove();
        },
      };
    },
  },
  shuffledRowPositions(1024),
  shuffledRowPositions(8192),
  shuffledRowPositions(1024, true),
  liveChildren("dom/live-children", size),
  liveChildren("dom/live-children-large", 16_000),
  liveChildren("dom/live-children-mixed", 4_000, true),
  {
    id: "dom/deep-clone",
    title: "Deep-clone a 1,000-row subtree",
    kind: "dom",
    iterations: 20,
    warmup: 5,
    setup({ document }) {
      const source = document.createElement("section");
      source.innerHTML = Array.from(
        { length: size },
        (_, i) =>
          `<div class="row" data-id="${i}"><label for="item-${i}">Row ${i}</label><input id="item-${i}" name="field-${i}" value="${i}"></div>`,
      ).join("");
      return {
        run() {
          return source.cloneNode(true);
        },
        verify(clone: any) {
          check(clone.parentNode === null, "clone detached");
          check(clone.ownerDocument === document, "ownerDocument");
          eq(clone.children.length, size, "rows");
          for (let i = 0; i < size; i++) {
            const row = clone.children[i];
            const original = source.children[i];
            check(row !== original && row.firstChild !== original.firstChild, "new nodes");
            eq(row.className, "row", "className");
            eq(row.dataset.id, String(i), "dataset.id");
            eq(row.firstChild.textContent, `Row ${i}`, "label text");
            eq(row.lastChild.id, `item-${i}`, "input id");
            eq(row.lastChild.name, `field-${i}`, "input name");
            eq(row.lastChild.value, String(i), "input value");
          }
          clone.firstChild.setAttribute("class", "changed");
          eq(source.firstChild.className, "row", "source untouched");
        },
      };
    },
  },
  {
    id: "dom/innerhtml-250",
    title: "innerHTML parse, 250 rows (500 elements)",
    kind: "dom",
    iterations: 50,
    warmup: 10,
    setup({ document }) {
      const container = document.createElement("main");
      document.body.append(container);
      return {
        run() {
          container.innerHTML = rowsHtml;
          return container.childElementCount;
        },
        verify(count) {
          eq(count, 250, "childElementCount");
          eq(container.lastElementChild.getAttribute("data-testid"), "row-249", "last row");
          eq(container.lastElementChild.firstChild.textContent, "Item 249", "last row text");
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    id: "dom/innerhtml-article",
    title: "Parse 250 paragraphs with links, emphasis and inline code",
    kind: "dom",
    iterations: 40,
    warmup: 12,
    setup({ document }) {
      const container = document.createElement("article");
      document.body.append(container);
      const html = Array.from(
        { length: 250 },
        (_, i) =>
          `<p data-row="${i}"><strong>Find <a href="/post/${i}"><em>news</em></a></strong> via <code>id = ${i}</code>.</p>`,
      ).join("");
      return {
        run() {
          container.innerHTML = html;
          return container.childElementCount;
        },
        verify(count) {
          eq(count, 250, "paragraph count");
          const last = container.lastElementChild;
          eq(last.textContent, "Find news via id = 249.", "paragraph text");
          eq(last.firstChild.lastChild.getAttribute("href"), "/post/249", "link target");
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    id: "dom/innerhtml-svg",
    title: "Parse 250 SVG icons with case adjustments and namespaced references",
    kind: "dom",
    iterations: 45,
    warmup: 15,
    setup({ document }) {
      const container = document.createElement("section");
      document.body.append(container);
      const html = Array.from(
        { length: 250 },
        (_, i) =>
          `<svg viewBox="0 0 16 16" fill="none" width="16" height="16" aria-hidden="true"><g stroke="currentColor" stroke-width="1.5"><path d="M1 1L3 3" stroke-linecap="round" fill="none"/><use xlink:href="#${i}"/></g></svg>`,
      ).join("");
      return {
        run() {
          container.innerHTML = html;
          return container.childElementCount;
        },
        verify(count) {
          eq(count, 250, "icon count");
          const svg = container.lastElementChild;
          eq(svg.getAttribute("viewBox"), "0 0 16 16", "SVG case");
          eq(svg.firstChild.lastChild.getAttributeNS("http://www.w3.org/1999/xlink", "href"), "#249", "link target");
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    id: "dom/selector-siblings",
    title: "First, last and only-of-type checks on 500 siblings",
    kind: "dom",
    iterations: 100,
    warmup: 35,
    setup({ document }) {
      const parent = document.createElement("section");
      parent.innerHTML = "<span></span>".repeat(500);
      document.body.append(parent);
      const nodes = [...parent.children];
      return {
        run() {
          const matches = [];
          for (const node of nodes) {
            if (node.matches(":first-child")) matches.push(node);
            if (node.matches(":last-child")) matches.push(node);
            if (node.matches(":only-of-type")) matches.push(node);
          }
          return matches;
        },
        verify(matches: any[]) {
          eq(matches.length, 2, "match count");
          check(matches[0] === nodes[0] && matches[1] === nodes.at(-1), "first and last siblings");
        },
        close() {
          parent.remove();
        },
      };
    },
  },
  {
    id: "dom/selector-nth-of-type",
    title: "Query forward and reverse type indices on 2,000 interleaved siblings after a move",
    kind: "dom",
    iterations: 60,
    warmup: 15,
    setup({ document }) {
      const parent = document.createElement("section");
      parent.innerHTML = "<span></span><div></div>".repeat(1000);
      document.body.append(parent);
      return {
        beforeEach() {
          parent.append(parent.firstElementChild!, parent.firstElementChild!.nextElementSibling!);
        },
        run() {
          return [
            parent.querySelectorAll(":nth-of-type(4n+2)"),
            parent.querySelectorAll(":nth-last-of-type(4n+2)"),
          ] as const;
        },
        verify([forward, reverse]: readonly [ArrayLike<unknown>, ArrayLike<unknown>]) {
          const children = parent.children;
          eq(forward.length, 500, "forward matches");
          eq(reverse.length, 500, "reverse matches");
          for (let i = 0; i < 250; i++) {
            eq(forward[2 * i], children[8 * i + 2], "forward span");
            eq(forward[2 * i + 1], children[8 * i + 3], "forward div");
            eq(reverse[2 * i], children[8 * i + 4], "reverse span");
            eq(reverse[2 * i + 1], children[8 * i + 5], "reverse div");
          }
        },
        close() {
          parent.remove();
        },
      };
    },
  },
  {
    id: "dom/selector-warm",
    title: "Warm selector queries, 250 rows",
    kind: "dom",
    iterations: 200,
    warmup: 20,
    setup({ document }) {
      const container = document.createElement("main");
      container.innerHTML = rowsHtml;
      document.body.append(container);
      return {
        run() {
          let n = 0;
          for (let k = 0; k < 10; k++) {
            n +=
              container.querySelectorAll("[data-testid]").length +
              container.querySelectorAll('[data-testid="row-249"]').length;
          }
          return n;
        },
        verify(n) {
          eq(n, 2510, "match count");
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    id: "dom/selector-large",
    title: "Collect 2,000 warm selector matches into an array",
    kind: "dom",
    iterations: 100,
    warmup: 20,
    setup({ document }) {
      const container = document.createElement("main");
      container.innerHTML = "<i></i>".repeat(2000);
      document.body.append(container);
      return {
        run() {
          return Array.from(container.querySelectorAll("*"));
        },
        verify(matches: unknown[]) {
          eq(matches.length, 2000, "match count");
          check(matches[0] === container.firstChild && matches.at(-1) === container.lastChild, "tree order");
        },
        close() {
          container.remove();
        },
      };
    },
  },
  selectorHas("dom/selector-has-nested", 500, 2),
  selectorHas("dom/selector-has-flat", 1, 1000),
  selectorHas("dom/selector-has-dense", 1, 1000, "dense"),
  selectorHas("dom/selector-has-sparse", 3, 1000, "sparse"),
  {
    id: "dom/mutation-query",
    title: "Attribute mutation + selector queries, 250 rows",
    kind: "dom",
    iterations: 200,
    warmup: 20,
    setup({ document }) {
      const container = document.createElement("main");
      container.innerHTML = rowsHtml;
      document.body.append(container);
      const target = container.lastElementChild;
      return {
        run() {
          let n = 0;
          for (let k = 0; k < 10; k++) {
            target.toggleAttribute("data-dirty");
            n +=
              container.querySelectorAll("[data-testid]").length +
              container.querySelectorAll('[data-testid="row-249"]').length +
              container.querySelectorAll("[data-dirty]").length;
          }
          return n;
        },
        verify(n) {
          // 10 rounds × 251, plus [data-dirty] matching on 5 of the 10 toggles.
          eq(n, 2515, "match count");
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    // Stock Testing Library's getByRole runs `querySelectorAll(makeRoleSelector(role))` (an
    // explicit-role item plus the role's implicit tags) after every render; app code and older
    // tests use `#id descendant` queries.
    id: "dom/role-selector-query",
    title: "Attribute mutation + role selector lists and #id-rooted queries, 250 rows",
    kind: "dom",
    iterations: 100,
    warmup: 20,
    setup({ document }) {
      const container = document.createElement("main");
      container.innerHTML =
        Array.from(
          { length: 250 },
          (_, i) =>
            `<div class="row"><h3>Row ${i}</h3><label>Name ${i}<input type="text"></label><button type="button">Edit</button>${i % 10 === 0 ? `<div role="button">More</div>` : ""}</div>`,
        ).join("") + `<section id="panel"><ul>${"<li><a href='#'>x</a></li>".repeat(20)}</ul></section>`;
      document.body.append(container);
      const target = container.lastElementChild;
      return {
        run() {
          let n = 0;
          for (let k = 0; k < 5; k++) {
            target.toggleAttribute("data-dirty");
            n +=
              container.querySelectorAll('*[role~="button"],button,input').length +
              container.querySelectorAll('*[role~="textbox"],input,textarea').length +
              container.querySelectorAll('*[role~="heading"],h1,h2,h3,h4,h5,h6').length +
              container.querySelectorAll("#panel li > a").length +
              container.querySelectorAll("#missing li").length;
          }
          return n;
        },
        verify(n) {
          // Per round: 250 buttons + 25 [role=button] + 250 inputs; 250 inputs; 250 h3; 20 links.
          eq(n, 5 * (525 + 250 + 250 + 20), "match count");
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    // Rotate the class names before timing so a warm selector cache can't skip compilation.
    id: "dom/stylesheet-selectors",
    title: "Install 500 component rules and read the computed style of two siblings",
    kind: "dom",
    iterations: 25,
    warmup: 8,
    setup({ document, window }) {
      const style = document.createElement("style");
      document.head.append(style);
      const container = document.createElement("section");
      container.setAttribute("aria-busy", "true");
      container.innerHTML = "<span></span><span></span>";
      document.body.append(container);
      const first = container.firstElementChild;
      const second = container.lastElementChild;
      let revision = 0;
      let css = "";
      return {
        beforeEach() {
          const prefix = "panel-" + revision++ + "-";
          container.className = prefix + 250;
          css = Array.from(
            { length: 500 },
            (_, i) =>
              `.${prefix}${i}:is(:hover, [aria-busy="true"]) > span:nth-child(odd):not(.hidden) { display: none; }`,
          ).join("\n");
        },
        run() {
          style.textContent = css;
          return [window.getComputedStyle(first).display, window.getComputedStyle(second).display];
        },
        verify(result: any) {
          eq(style.sheet.cssRules.length, 500, "rule count");
          eq(result[0], "none", "matching sibling");
          check(result[1] !== "none", "nonmatching sibling");
        },
        close() {
          container.remove();
          style.remove();
        },
      };
    },
  },
  {
    id: "dom/first-style-reads",
    title: "Find 250 freshly mounted rows by class and check their visibility",
    kind: "dom",
    iterations: 30,
    warmup: 5,
    setup({ document, window }) {
      const container = document.createElement("main");
      document.body.append(container);
      return {
        beforeEach() {
          container.innerHTML = rowsHtml;
        },
        run() {
          let visible = 0;
          for (const row of container.querySelectorAll(".row")) {
            const style = window.getComputedStyle(row);
            if (style.display !== "none" && style.visibility !== "hidden") visible++;
          }
          return visible;
        },
        verify(visible) {
          eq(visible, 250, "visible rows");
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    // getComputedStyle (and the accessibility tree's display/visibility checks) after a mutation:
    // every element's style is recomputed under rules scoped by ancestor classes.
    id: "dom/computed-style-mutation",
    title: "Attribute mutation + computed display/visibility/color on 200 elements, 200 ancestor rules",
    kind: "dom",
    iterations: 30,
    warmup: 5,
    setup({ document, window }) {
      const sheet = document.createElement("style");
      sheet.textContent =
        Array.from(
          { length: 200 },
          (_, i) => `.scope-${i} > .item { color: rgb(${i % 255}, 10, 20); padding: ${i % 8}px; }`,
        ).join("\n") + "\n.item { display: flex } .item:hover { color: blue }";
      document.head.append(sheet);
      const container = document.createElement("main");
      container.innerHTML = Array.from(
        { length: 20 },
        (_, i) => `<section class="scope-${i}">${'<span class="item"></span>'.repeat(10)}</section>`,
      ).join("");
      document.body.append(container);
      const items = container.querySelectorAll(".item");
      return {
        run() {
          container.toggleAttribute("data-revision");
          let correct = 0;
          for (let i = 0; i < items.length; i++) {
            const style = window.getComputedStyle(items[i]);
            if (
              style.display === "flex" &&
              style.visibility === "visible" &&
              style.color === `rgb(${Math.floor(i / 10)}, 10, 20)`
            )
              correct++;
          }
          return correct;
        },
        verify(n) {
          eq(n, 200, "computed styles after mutation");
        },
        close() {
          container.remove();
          sheet.remove();
        },
      };
    },
  },
  {
    // Inline style churn: positioning libraries (Floating UI) assign left/top/transform on every
    // update, React sets style props one by one. Each write updates the style attribute.
    id: "dom/inline-style-churn",
    title: "Inline style writes: 6 properties at a time on 50 elements, 2 patterns (10 rounds)",
    kind: "dom",
    iterations: 30,
    warmup: 5,
    setup({ document }) {
      const els: any[] = [];
      for (let i = 0; i < 50; i++) els.push(document.body.appendChild(document.createElement("div")));
      let round = 0;
      return {
        run() {
          for (let r = 0; r < 10; r++) {
            const k = round++;
            for (let i = 0; i < els.length; i++) {
              const s = els[i].style;
              Object.assign(s, {
                position: "absolute",
                left: `${k % 7}px`,
                top: `${(k * 3) % 5}px`,
                transform: `translate(${k % 3}px, 0px)`,
                minWidth: "120px",
                visibility: k % 2 ? "visible" : "hidden",
              });
              s.display = k % 3 ? "flex" : "block";
              s.width = `${k % 4}0px`;
              s.opacity = String((k % 10) / 10);
              s.marginTop = "4px";
              s.setProperty("--offset", `${k % 5}px`);
            }
          }
          return round - 1;
        },
        verify(last) {
          const k = last as number;
          for (const el of els) {
            eq(el.style.left, `${k % 7}px`, "left");
            eq(el.style.width, `${k % 4}0px`, "width");
            eq(el.style.getPropertyValue("--offset"), `${k % 5}px`, "custom property");
            check(el.getAttribute("style").includes("min-width: 120px"), "style attribute");
          }
        },
        close() {
          for (const el of els) el.remove();
        },
      };
    },
  },
  {
    id: "dom/inline-style-mount",
    title: "Inline style mount: 8 properties written one at a time on 500 new elements",
    kind: "dom",
    iterations: 30,
    warmup: 5,
    setup({ document }) {
      const container = document.createElement("main");
      document.body.append(container);
      return {
        run() {
          // React's setInitialProperties: one style write per property on a detached element,
          // then the finished subtree is inserted.
          const root = document.createElement("div");
          for (let i = 0; i < 500; i++) {
            const el = document.createElement("div");
            const s = el.style;
            s.position = "absolute";
            s.left = `${i % 7}px`;
            s.top = "0px";
            s.transform = "translate(0px, 0px)";
            s.zIndex = "10";
            s.setProperty("--anchor-width", "120px");
            s.setProperty("--available-height", "768px");
            s.setProperty("--transform-origin", "center top");
            root.append(el);
          }
          container.append(root);
          return root;
        },
        verify(root: any) {
          eq(root.children.length, 500, "elements");
          for (let i = 0; i < 500; i++) {
            const el = root.children[i];
            eq(el.style.left, `${i % 7}px`, "left");
            eq(el.style.getPropertyValue("--transform-origin"), "center top", "custom property");
            check(el.getAttribute("style").includes("z-index: 10"), "style attribute");
          }
        },
        afterEach() {
          container.textContent = "";
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    id: "dom/inline-style-positions",
    title: "Inline style position updates with new values: left/top/width on 50 elements (20 rounds)",
    kind: "dom",
    iterations: 30,
    warmup: 5,
    setup({ document }) {
      const els: any[] = [];
      for (let i = 0; i < 50; i++) els.push(document.body.appendChild(document.createElement("div")));
      const left = (k: number, i: number) => `${(k * 37 + i * 11) % 997}.${((k + i) % 9) + 1}px`;
      const top = (k: number, i: number) => `${(k * 13 + i * 7) % 991}px`;
      const width = (k: number, i: number) => `${100 + ((k + i) % 300)}px`;
      let round = 0;
      return {
        run() {
          // A positioning library with layout, or an animation, writes values not written before.
          for (let r = 0; r < 20; r++) {
            const k = round++;
            for (let i = 0; i < els.length; i++) {
              const s = els[i].style;
              s.left = left(k, i);
              s.top = top(k, i);
              s.width = width(k, i);
            }
          }
          return round - 1;
        },
        verify(last) {
          const k = last as number;
          for (let i = 0; i < els.length; i++) {
            eq(els[i].style.left, left(k, i), "left");
            eq(els[i].style.top, top(k, i), "top");
            check(els[i].getAttribute("style").includes(`width: ${width(k, i)}`), "style attribute");
          }
        },
        close() {
          for (const el of els) el.remove();
        },
      };
    },
  },
  {
    id: "dom/inline-style-shorthand-mount",
    title: "Inline style mount with shorthands: a visually hidden input style on 500 new elements",
    kind: "dom",
    iterations: 30,
    warmup: 5,
    setup({ document }) {
      const container = document.createElement("main");
      document.body.append(container);
      return {
        run() {
          // Base UI's visuallyHiddenInput (packages/utils/src/visuallyHidden.ts) as React writes
          // it: one property at a time, with border/padding/margin shorthands.
          const root = document.createElement("div");
          for (let i = 0; i < 500; i++) {
            const el = document.createElement("input");
            const s = el.style;
            s.clipPath = "inset(50%)";
            s.overflow = "hidden";
            s.whiteSpace = "nowrap";
            s.border = "0";
            s.padding = "0";
            s.width = "1px";
            s.height = "1px";
            s.margin = "-1px";
            s.position = "absolute";
            root.append(el);
          }
          container.append(root);
          return root;
        },
        verify(root: any) {
          eq(root.children.length, 500, "elements");
          for (let i = 0; i < 500; i++) {
            const el = root.children[i];
            eq(el.style.marginTop, "-1px", "margin-top");
            eq(el.style.width, "1px", "width");
            check(el.getAttribute("style").includes("white-space: nowrap"), "style attribute");
          }
        },
        afterEach() {
          container.textContent = "";
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    id: "dom/performance-now",
    title: "100,000 performance.now() reads across a Jest-like VM boundary",
    kind: "dom",
    iterations: 80,
    warmup: 20,
    setup({ window }) {
      // React's scheduler holds a reference to performance inside Jest's VM.
      // A same-realm loop can inline now() and hide the boxed return values.
      const read = runInNewContext(
        `(clock => () => {
          const start = clock.now();
          let last = start;
          for (let i = 1; i < 100000; i++) {
            const next = clock.now();
            if (next < last) return -1;
            last = next;
          }
          return last - start;
        })(performance)`,
        { performance: window.performance },
      ) as () => number;
      return {
        run: read,
        verify(elapsed) {
          check(typeof elapsed === "number" && elapsed > 0, "monotonic, advancing timestamps");
        },
      };
    },
  },
  {
    id: "dom/event-propagation-30",
    title: "Event propagation, capture + bubble, 30 levels (10 dispatches)",
    kind: "dom",
    iterations: 200,
    warmup: 50,
    setup({ document, window }) {
      const container = document.createElement("main");
      document.body.append(container);
      let target = container;
      let calls = 0;
      let ordered = true;
      for (let depth = 0; depth < 30; depth++) {
        const el = document.createElement("div");
        target.append(el);
        el.addEventListener(
          "bench-propagation",
          () => {
            if (calls !== depth) ordered = false;
            calls++;
          },
          { capture: true },
        );
        el.addEventListener("bench-propagation", () => {
          if (calls !== 59 - depth) ordered = false;
          calls++;
        });
        target = el;
      }
      const event = new window.Event("bench-propagation", { bubbles: true });
      return {
        run() {
          let total = 0;
          for (let k = 0; k < 10; k++) {
            calls = 0;
            ordered = true;
            target.dispatchEvent(event);
            total += ordered ? calls : -1000;
          }
          return total;
        },
        verify(n) {
          eq(n, 600, "ordered listener calls");
        },
        close() {
          container.remove();
        },
      };
    },
  },
  {
    id: "dom/document-listeners",
    title: "Document mouseup, 2,500 bubble listeners (10 dispatches)",
    kind: "dom",
    iterations: 100,
    warmup: 20,
    setup({ document, window }) {
      const target = document.createElement("button");
      document.body.append(target);
      let calls = 0;
      const callbacks = Array.from({ length: 2500 }, (_, i) => () => {
        calls = calls === i ? calls + 1 : -1;
      });
      for (const callback of callbacks) document.addEventListener("mouseup", callback);
      const event = new window.MouseEvent("mouseup", { bubbles: true });
      return {
        run() {
          let total = 0;
          for (let i = 0; i < 10; i++) {
            calls = 0;
            target.dispatchEvent(event);
            total += calls;
          }
          return total;
        },
        verify(n) {
          eq(n, 25000, "ordered document listener calls");
        },
        close() {
          for (const callback of callbacks) document.removeEventListener("mouseup", callback);
          target.remove();
        },
      };
    },
  },
  {
    id: "dom/react-root-listeners",
    title: "React root listener registration, 142 addEventListener calls x 50 roots",
    kind: "dom",
    iterations: 200,
    warmup: 50,
    setup({ document }) {
      const listener = (_index: number) => {};
      return {
        run() {
          let total = 0;
          for (let r = 0; r < 50; r++) {
            const root = document.createElement("div");
            for (let i = 0; i < reactRootListeners.length; i++) {
              const [type, options] = reactRootListeners[i];
              // React wraps each listener in its own bound dispatcher.
              root.addEventListener(type, listener.bind(null, i), options);
            }
            total += reactRootListeners.length;
          }
          return total;
        },
        verify(n) {
          eq(n, 142 * 50, "listeners added");
        },
      };
    },
  },
  {
    id: "dom/mutation-observer-50",
    title: "MutationObserver streaming, 50 appends",
    kind: "dom",
    iterations: 100,
    warmup: 20,
    setup({ document, window }) {
      const container = document.createElement("main");
      document.body.append(container);
      const blocks: any[] = [];
      for (let i = 0; i < 50; i++) {
        const p = document.createElement("p");
        p.textContent = `Streamed paragraph ${i}`;
        blocks.push(p);
      }
      let delivered = 0;
      let resolve!: (n: number) => void;
      let reject!: (e: Error) => void;
      const observer = new window.MutationObserver((records: any[]) => {
        for (const record of records) {
          if (record.type !== "childList" || record.target !== container || record.removedNodes.length) {
            reject(new Error("unexpected streaming mutation record"));
            return;
          }
          for (const node of record.addedNodes) {
            if (node !== blocks[delivered]) {
              reject(new Error("streaming blocks delivered out of order"));
              return;
            }
            delivered++;
          }
        }
        if (delivered === blocks.length) resolve(delivered);
      });
      return {
        beforeEach() {
          delivered = 0;
          observer.observe(container, { childList: true });
        },
        run() {
          const delivery = new Promise<number>((res, rej) => {
            resolve = res;
            reject = rej;
          });
          for (const block of blocks) container.append(block);
          return delivery;
        },
        verify(n) {
          eq(n, 50, "delivered additions");
          eq(container.childElementCount, 50, "children");
        },
        afterEach() {
          observer.disconnect();
          container.replaceChildren();
        },
        close() {
          observer.disconnect();
          container.remove();
        },
      };
    },
  },
  {
    // Leak workload: windows created and closed in one process (what a reused test worker does
    // per file). Times 10 create → build → close cycles; `heapSlopeKBPerWindow` is the
    // least-squares slope of heap-after-GC per closed window (≈0 when closing releases
    // everything).
    id: "dom/window-churn",
    title: "Window churn: create, build a form, close (memory slope)",
    kind: "dom",
    iterations: 40,
    warmup: 10,
    async setup({ config }) {
      const html = `<!doctype html><html><head><style>.a { color: red }</style></head><body><form>${rowsHtml}<input id=i><button>Go</button></form></body></html>`;
      let open: () => { document: any; close(): void };
      if (config === "jsdom") {
        const { JSDOM } = await import("jsdom");
        open = () => {
          const w = new JSDOM(html).window;
          return { document: w.document, close: () => w.close() };
        };
      } else if (config === "happy-dom") {
        const { Window } = await import("happy-dom");
        open = () => {
          const w = new Window();
          w.document.write(html);
          return { document: w.document, close: () => void w.happyDOM.close() };
        };
      } else {
        const { createWindow, currentWindowOrNull, setCurrentWindow } = await import("@ctrl/dom");
        open = () => {
          // Keep the environment's window current (createWindow activates the new one).
          const previous = currentWindowOrNull();
          const w = createWindow({ html });
          setCurrentWindow(previous);
          return { document: w.document, close: () => w.close() };
        };
      }
      const gc = (globalThis as any).gc as () => void;
      const heap: Array<[number, number]> = [];
      let done = 0;
      const CYCLES = 10;
      return {
        run() {
          let rows = 0;
          for (let c = 0; c < CYCLES; c++) {
            const w = open();
            const d = w.document;
            rows += d.querySelectorAll(".row").length;
            d.getElementById("i").focus();
            d.body.addEventListener("click", () => {});
            w.close();
          }
          return rows;
        },
        verify(rows: any) {
          eq(rows, 250 * CYCLES, "rows found");
        },
        afterEach() {
          done += CYCLES;
          if (done % (CYCLES * 5) === 0 && gc) {
            gc();
            gc();
            heap.push([done, process.memoryUsage().heapUsed]);
          }
        },
        extra(): Record<string, number> {
          const pts = heap.slice(2);
          if (pts.length < 3) return {};
          const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length;
          const my = pts.reduce((a, p) => a + p[1], 0) / pts.length;
          let num = 0;
          let den = 0;
          for (const [x, y] of pts) {
            num += (x - mx) * (y - my);
            den += (x - mx) ** 2;
          }
          return { heapSlopeKBPerWindow: num / den / 1024 };
        },
      };
    },
  },
  {
    // What an app that sanitizes HTML does around its renders: DOMPurify parses into a throwaway
    // document and walks it with a NodeIterator on every `sanitize()`, removing nodes as it goes.
    // The page's own mutations afterwards must not pay for those iterators (or for ranges left in
    // other documents): they are filed per document.
    id: "dom/sanitize-then-render",
    title: "20 sanitize passes (DOMParser + NodeIterator), then replace 250 rows with innerHTML",
    kind: "dom",
    iterations: 60,
    warmup: 15,
    setup({ window, document }) {
      const dirty = `<div><p>ok <b>bold</b></p><script>x</script><a href="#" onclick="x">link</a><img src="x"></div>`;
      const host = document.createElement("div");
      document.body.appendChild(host);
      // Held for the whole run, as a component that keeps its iterators would.
      const held: unknown[] = [];
      return {
        run() {
          let removed = 0;
          for (let i = 0; i < 20; i++) {
            const parsed = new window.DOMParser().parseFromString(dirty, "text/html");
            const it = parsed.createNodeIterator(parsed.body, 1);
            held.push(it);
            for (let node = it.nextNode(); node !== null; node = it.nextNode()) {
              if (node.nodeName === "SCRIPT") {
                node.remove();
                removed++;
              }
            }
          }
          host.innerHTML = rowsHtml;
          const extra = [document.createElement("i"), document.createElement("b"), document.createElement("u")];
          host.append(...extra);
          const rows = host.querySelectorAll(".row").length;
          host.replaceChildren();
          return rows * 100 + removed;
        },
        verify(result: any) {
          eq(result, 250 * 100 + 20, "rows rendered and scripts removed");
        },
        close() {
          host.remove();
        },
      };
    },
  },
];
