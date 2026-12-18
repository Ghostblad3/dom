/**
 * Retention of windows, documents and nodes after `window.close()`, and of removed subtrees in a
 * live document.
 *
 * Specs: ECMAScript WeakRef liveness (https://tc39.es/ecma262/#sec-weak-ref-objects);
 * HTML window.close() (https://html.spec.whatwg.org/#dom-window-close) — @ctrl/dom closes the
 * window for good (docs/deviations.md), cancelling its animation frames, idle callbacks and tasks;
 * DOM remove (https://dom.spec.whatwg.org/#concept-node-remove); DOM remove an event listener
 * (https://dom.spec.whatwg.org/#remove-an-event-listener); CSSOM adoptedStyleSheets
 * (https://drafts.csswg.org/cssom/#dom-documentorshadowroot-adoptedstylesheets); HTML element
 * constructors (https://html.spec.whatwg.org/#html-element-constructors) for custom element
 * classes that outlive their window; deactivating event handlers
 * (https://html.spec.whatwg.org/#deactivate-an-event-handler); property registration
 * (https://drafts.css-houdini.org/css-properties-values-api/#the-registerproperty-function), whose
 * registered names live on the window's document; the cascade's ancestor-filter survivors cache
 * (https://drafts.csswg.org/selectors-4/#combinators).
 */
import { assert, describe, expect, onTestFinished, test, vi } from "vitest";
import {
  createWindow,
  currentWindowOrNull,
  DataTransfer,
  FileReader,
  HTMLElement,
  installGlobals,
  MouseEvent,
  MutationObserver,
  NodeList,
  type CSSStyleSheet,
  type CustomElementRegistry,
  type DataTransferItemList,
  type Element,
  type HTMLDialogElement,
  type HTMLFormElement,
  type HTMLIFrameElement,
  type HTMLOptionElement,
  type HTMLSelectElement,
  type HTMLInputElement,
  type HTMLSlotElement,
  type HTMLStyleElement,
  type HTMLTableElement,
  type HTMLTableRowElement,
  type HTMLTemplateElement,
  type ShadowRoot,
  type Window,
} from "@ctrl/dom";
import { $css, listenerCount } from "@ctrl/dom/internal";
import { queryAllByLabelText, queryAllByTestId, queryAllByText } from "@ctrl/dom/testing-library";
import { getActiveObservers, getSubtreeObservers } from "@ctrl/dom/internal";
import { Tracker, collectGarbage, heapSlope } from "./gc.ts";

const HTML = `<!doctype html><html><head><style>.a { color: red } @media (min-width: 10px) { .b { display: none } }</style></head>
<body><div id=root><p class=a>hi</p><iframe srcdoc="<p>nested</p>"></iframe><label for=i>Name</label><input id=i>
<select><option>1</option></select><textarea>t</textarea></div></body></html>`;

let ceCounter = 0;

/** Build a window and exercise most subsystems. */
function exercise(tracker: Tracker, { close = true, install = false } = {}): Window {
  const w = createWindow({ html: HTML });
  const uninstall = install ? installGlobals(w) : null;
  const win = w as unknown as Record<string, any>;
  const d = w.document;
  tracker.track("window", w);
  tracker.track("document", d);
  const root = d.getElementById("root")!;
  tracker.track("root", root);
  const srcdoc = (d.querySelector("iframe") as HTMLIFrameElement).contentWindow;
  const nested = (d.body!.appendChild(d.createElement("iframe")) as HTMLIFrameElement).contentWindow;
  assert(srcdoc !== null, "the srcdoc iframe has a nested window");
  assert(nested !== null, "the appended iframe has a nested window");
  tracker.track("srcdoc window", srcdoc);
  tracker.track("iframe window", nested);

  const mo = new win.MutationObserver(() => {});
  mo.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  tracker.track("MutationObserver", mo);
  const live = root.getElementsByTagName("span");
  tracker.track("HTMLCollection", live);
  const childNodes = root.childNodes;
  tracker.track("NodeList", childNodes);
  for (let k = 0; k < 50; k++) {
    const s = d.createElement("span");
    s.setAttribute("data-k", String(k));
    s.className = `c${k % 3}`;
    s.textContent = `x${k}`;
    root.appendChild(s);
  }
  void live.length;
  void childNodes.length;
  root.querySelectorAll("span[data-k]");
  d.querySelector(".c1");
  root.matches("div#root");
  const range = d.createRange();
  range.selectNodeContents(root);
  tracker.track("Range", range);
  win.getSelection().selectAllChildren(root);
  const walker = d.createTreeWalker(root);
  walker.nextNode();
  const iterator = d.createNodeIterator(root);
  iterator.nextNode();
  tracker.track("NodeIterator", iterator);
  w.getComputedStyle(root.querySelector("p")!).color;
  const sheet = (d.querySelector("style") as unknown as { sheet: { insertRule(r: string): void } }).sheet;
  sheet.insertRule(".x { color: blue }");
  tracker.track("sheet", sheet);
  (d.getElementById("i") as unknown as { focus(): void; labels: unknown }).focus();
  void (d.getElementById("i") as unknown as { labels: { length: number } }).labels.length;
  w.requestAnimationFrame(() => {});
  w.requestIdleCallback(() => {});
  w.postMessage("x", "*");
  const mql = w.matchMedia("(min-width: 500px)");
  mql.addEventListener("change", () => {});
  tracker.track("MediaQueryList", mql);
  root.addEventListener("click", () => {});
  w.addEventListener("resize", () => {});
  root.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
  const name = `x-leak-${ceCounter++}`;
  const XEl = class extends win.HTMLElement {
    connectedCallback() {}
    static observedAttributes = ["a"];
    attributeChangedCallback() {}
  };
  win.customElements.define(name, XEl);
  root.appendChild(d.createElement(name)).setAttribute("a", "1");
  tracker.track("custom element class", XEl);
  const host = d.createElement("div");
  root.append(host);
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = "<slot></slot><b>s</b>";
  host.append(d.createElement("i"));
  tracker.track("ShadowRoot", shadow);
  d.body!.insertAdjacentHTML("beforeend", "<p>more</p>");
  new win.DOMParser().parseFromString("<p>parsed</p>", "text/html");
  localStorageTouch(w);
  mo.takeRecords();
  if (close) w.close();
  uninstall?.();
  return w;
}

function localStorageTouch(w: Window): void {
  w.localStorage.setItem("k", "v");
  w.sessionStorage.setItem("k", "v");
  w.history.pushState({}, "", "/next");
  void w.navigator.userAgent;
}

test("a live window releases media queries when their last change listener goes away", async () => {
  const w = createWindow();
  const tracker = new Tracker();
  const listener = () => {};
  (() => {
    const query = () => tracker.track("media query", w.matchMedia("(max-width: 600px)"));
    const legacy = query();
    legacy.addListener(listener);
    legacy.removeListener(listener);
    const property = query();
    property.onchange = listener;
    property.onchange = null;
    const controller = new AbortController();
    query().addEventListener("change", listener, { signal: controller.signal });
    controller.abort();
    query().addEventListener("change", listener, { signal: controller.signal });
    query().addEventListener("change", listener, { once: true });
    w.innerWidth = 500;
  })();
  expect(await tracker.alive()).toEqual({});
  w.close();
});

test("discarded NodeList subclasses release the DOM captured by their prototype", async () => {
  const w = createWindow();
  const tracker = new Tracker();
  (() => {
    const input = tracker.track("input", w.document.createElement("input"));
    class InputList extends NodeList {
      override _snapshot() {
        return [input];
      }
    }
    tracker.track("NodeList subclass", InputList);
    const list = new InputList(null);
    expect(list[0]).toBe(input);
  })();
  expect(await tracker.alive()).toEqual({});
  w.close();
});

describe("window.close() — https://html.spec.whatwg.org/#dom-window-close", () => {
  test("closed windows, their documents, nodes, observers, ranges, iframes and custom element classes are collectable", async () => {
    const tracker = new Tracker();
    for (let i = 0; i < 5; i++) exercise(tracker);
    expect(currentWindowOrNull()).toBeNull();
    expect(await tracker.alive()).toEqual({});
  });

  test("installGlobals + uninstall + close: nothing retained by the host global or module state", async () => {
    const tracker = new Tracker();
    for (let i = 0; i < 5; i++) exercise(tracker, { install: true });
    expect((globalThis as { document?: unknown }).document).toBeUndefined();
    expect(await tracker.alive()).toEqual({});
  });

  test("an adopted dialog releases its closed window and the invoker of its undelivered toggle", async () => {
    const destination = createWindow();
    const tracker = new Tracker();
    (() => {
      const origin = tracker.track("old window", createWindow());
      origin.document.body!.innerHTML =
        '<button commandfor="panel" command="show-modal"></button><dialog id="panel"></dialog>';
      const opener = tracker.track("old invoker", origin.document.querySelector("button") as HTMLElement);
      opener.click();
      const panel = origin.document.querySelector("dialog")!;
      origin.close();
      destination.document.body!.append(panel);
    })();
    expect(await tracker.alive()).toEqual({});
    expect(destination.document.querySelector("dialog")?.id).toBe("panel");
    destination.close();
  });

  test("shared storage releases discarded tabs while live peers keep the stored data", async () => {
    const original = createWindow();
    const tracker = new Tracker();
    function openTab(i: number) {
      const tab = tracker.track("shared tab", createWindow({ shareStorageWith: original }));
      tracker.track("tab document", tab.document);
      tab.localStorage.setItem("step", String(i));
    }
    for (let i = 0; i < 12; i++) openTab(i);
    const peer = createWindow({ shareStorageWith: original });
    expect(peer.localStorage.getItem("step")).toBe("11");
    expect(await tracker.alive()).toEqual({});
    original.localStorage.setItem("step", "done");
    expect(peer.localStorage.getItem("step")).toBe("done");
    original.close();
    peer.close();
  });

  test("without close(), only the current window (the most recently created) stays reachable", async () => {
    const tracker = new Tracker();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (let i = 0; i < 4; i++) exercise(tracker, { close: false });
      const latest = new WeakRef(exercise(tracker, { close: false }));
      await vi.runAllTimersAsync();
      expect((await tracker.alive()).window).toBe(1);
      expect(currentWindowOrNull() === latest.deref(), "the most recently created window is current").toBe(true);
    } finally {
      currentWindowOrNull()?.close();
      vi.useRealTimers();
    }
    expect(await tracker.alive()).toEqual({});
  });
});

describe("remove — https://dom.spec.whatwg.org/#concept-node-remove", () => {
  test("the shared HTML parser releases its handles even if a children-changed hook throws", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    const root = w.document.createElement("section");
    const proto = Object.getPrototypeOf(w.document.createElement("textarea"));
    const original = proto._childrenChangedSteps;
    try {
      proto._childrenChangedSteps = function () {
        tracker.track("parsed textarea", this);
        throw new Error("failed children hook");
      };
      expect(() => {
        root.innerHTML = "<b>label</b><textarea>text</textarea>";
      }).toThrow("failed children hook");
    } finally {
      proto._childrenChangedSteps = original;
    }
    try {
      expect(tracker.size).toBe(1);
      expect(await tracker.alive()).toEqual({});
      root.innerHTML = "<textarea>next</textarea>";
      expect(root.textContent).toBe("next");
    } finally {
      w.close();
    }
  });

  test.each([
    { kind: "dialog", panelHtml: "<dialog id=panel></dialog>", show: "show-modal", hide: "close" },
    { kind: "popover", panelHtml: "<div id=panel popover=manual></div>", show: "show-popover", hide: "hide-popover" },
  ])("a superseded $kind toggle releases its original button before timers run", async ({ panelHtml, show, hide }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const w = createWindow();
    const d = w.document;
    const tracker = new Tracker();
    try {
      d.body!.innerHTML = panelHtml;
      const panel = d.getElementById("panel")!;
      const addButton = (command: string) => {
        const button = d.body!.appendChild(d.createElement("button")) as HTMLElement;
        button.setAttribute("commandfor", "panel");
        button.setAttribute("command", command);
        return button;
      };
      (() => {
        const opener = tracker.track("superseded button", addButton(show));
        opener.click();
        opener.remove();
      })();
      const closer = addButton(hide);
      closer.click();
      expect(await tracker.alive()).toEqual({});
      const delivered: unknown[] = [];
      panel.addEventListener("toggle", (e) => delivered.push((e as unknown as { source: Element }).source));
      vi.runAllTimers();
      expect(delivered).toEqual([closer]);
    } finally {
      w.close();
      vi.useRealTimers();
    }
  });

  test("named reassignment releases removed children, slots, and whole hosts while the document stays live", async () => {
    const w = createWindow();
    const d = w.document;
    const tracker = new Tracker();
    const makeHost = () => {
      const host = d.body!.appendChild(d.createElement("div"));
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = '<slot name="part"></slot><slot name="part"></slot><slot></slot>';
      return { host, root };
    };
    try {
      const { host, root } = makeHost();
      const survivor = root.lastChild as HTMLSlotElement;
      const cycle = () => {
        const nodes = makeHost();
        tracker.track("removed host", nodes.host);
        tracker.track("removed root", nodes.root);
        const first = tracker.track("removed slot", nodes.root.firstChild as HTMLSlotElement);
        const child = tracker.track("removed child", d.createElement("span"));
        child.slot = "part";
        nodes.host.append(child);
        first.setAttribute("name", "unused");
        expect(child.assignedSlot).toBe(nodes.root.childNodes[1]);
        nodes.host.remove();

        const removedChild = tracker.track("removed child of live host", d.createElement("b"));
        host.append(removedChild);
        const removedSlot = tracker.track("removed slot of live root", d.createElement("slot") as HTMLSlotElement);
        root.prepend(removedSlot);
        expect(removedChild.assignedSlot).toBe(removedSlot);
        removedSlot.remove();
        expect(removedChild.assignedSlot).toBe(survivor);
        removedChild.remove();
      };
      for (let i = 0; i < 48; i++) cycle();
      expect(survivor.assignedNodes()).toEqual([]);
      expect(tracker.size).toBe(288);
      expect(await tracker.alive()).toEqual({});
    } finally {
      w.close();
    }
  });

  test("manual assignment releases removed children and slots independently", async () => {
    const w = createWindow();
    const d = w.document;
    const host = d.body!.appendChild(d.createElement("div"));
    const root = host.attachShadow({ mode: "open", slotAssignment: "manual" });
    const slot = root.appendChild(d.createElement("slot")) as HTMLSlotElement;
    const survivor = host.appendChild(d.createTextNode("kept"));
    const tracker = new Tracker();
    (() => {
      const removed = tracker.track("removed child", host.appendChild(d.createElement("button")));
      slot.assign(removed, survivor);
      removed.remove();
      const other = tracker.track("removed slot", root.appendChild(d.createElement("slot")) as HTMLSlotElement);
      other.assign(survivor);
      other.remove();
    })();
    expect(await tracker.alive()).toEqual({});
    expect(slot.assignedNodes()).toEqual([]);
    expect(survivor.assignedSlot).toBeNull();
    slot.assign(survivor);
    survivor.remove();
    host.append(survivor);
    expect(survivor.assignedSlot).toBe(slot);
    w.close();
  });

  test.each([
    {
      kind: "dialog",
      open: (w: Window) => {
        const dialog = w.document.body!.appendChild(w.document.createElement("dialog")) as HTMLDialogElement;
        dialog.closedBy = "any";
        dialog.show();
        return dialog;
      },
      isOpen: (dialog: HTMLElement) => dialog.hasAttribute("open"),
    },
    {
      kind: "popover",
      open: (w: Window) => {
        const popover = w.document.body!.appendChild(w.document.createElement("div")) as HTMLElement;
        popover.setAttribute("popover", "auto");
        popover.showPopover();
        return popover;
      },
      isOpen: (popover: HTMLElement) => popover.matches(":popover-open"),
    },
  ])("a removed $kind releases its pressed subtree before pointerup", async ({ kind, open, isOpen }) => {
    const w = createWindow();
    const body = w.document.body!;
    const tracker = new Tracker();
    (() => {
      const overlay = tracker.track(kind, open(w));
      const child = overlay.appendChild(tracker.track("pressed button", w.document.createElement("button")));
      child.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      overlay.remove();
    })();
    const next = open(w);
    expect(await tracker.alive()).toEqual({});
    body.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    expect(isOpen(next)).toBe(true);
    body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    body.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    expect(isOpen(next)).toBe(false);
    w.close();
  });

  test("open overlays release discarded invokers and focus restoration targets", async () => {
    const w = createWindow();
    const body = w.document.body!;
    const tracker = new Tracker();
    const dialog = body.appendChild(w.document.createElement("dialog")) as HTMLDialogElement;
    const popover = body.appendChild(w.document.createElement("div")) as HTMLElement;
    popover.setAttribute("popover", "manual");
    (() => {
      const opener = tracker.track(
        "previously focused",
        body.appendChild(w.document.createElement("button")) as HTMLElement & { focus(): void },
      );
      opener.focus();
      dialog.show();
      opener.remove();
      const source = tracker.track(
        "popover source",
        body.appendChild(w.document.createElement("button")) as HTMLElement,
      );
      popover.showPopover({ source });
      source.remove();
    })();
    expect(await tracker.alive()).toEqual({});
    dialog.close();
    popover.hidePopover();
    w.close();
  });

  test("mounted controls release removed ARIA targets after their reflected arrays were read", async () => {
    const w = createWindow();
    const d = w.document;
    const tracker = new Tracker();
    type Relations = { ariaControlsElements: readonly Element[] | null };
    const field = d.body!.appendChild(d.createElement("input")) as Element & Relations;
    const button = d.body!.appendChild(d.createElement("button")) as Element & Relations;
    (w.customElements as CustomElementRegistry).define("x-aria-control", class extends HTMLElement {});
    const custom = d.body!.appendChild(d.createElement("x-aria-control")) as HTMLElement;
    const internals = custom.attachInternals() as unknown as Relations;
    const stable = d.body!.appendChild(d.createElement("span"));
    (() => {
      const addPopup = (label: string) => tracker.track(label, d.body!.appendChild(d.createElement("div")));
      const byId = addPopup("ID reference");
      byId.id = "popup";
      field.setAttribute("aria-controls", "popup");
      const explicit = addPopup("explicit reference");
      button.ariaControlsElements = [explicit];
      const internal = addPopup("internals reference");
      internals.ariaControlsElements = [stable, internal];
      expect(field.ariaControlsElements).toEqual([byId]);
      expect(button.ariaControlsElements).toEqual([explicit]);
      expect(internals.ariaControlsElements).toEqual([stable, internal]);
      byId.remove();
      explicit.remove();
      internal.remove();
    })();
    expect(await tracker.alive()).toEqual({});
    expect(field.ariaControlsElements).toEqual([]);
    expect(button.ariaControlsElements).toEqual([]);
    const snapshot = internals.ariaControlsElements;
    await collectGarbage();
    expect(internals.ariaControlsElements).toBe(snapshot);
    expect(snapshot).toEqual([stable]);
    w.close();
  });

  test("abandoned mutation observers release their callbacks and restore the idle mutation path", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    await collectGarbage();
    const counts = [getActiveObservers(), getSubtreeObservers()];
    (() => {
      const row = tracker.track("observed row", w.document.createElement("div"));
      const callback = tracker.track("callback", () => row.textContent);
      const observer = tracker.track("observer", new MutationObserver(callback));
      observer.observe(row, { subtree: true, attributes: true });
      observer.observe(w.document.createElement("input"), { childList: true });
      expect([getActiveObservers(), getSubtreeObservers()]).toEqual(counts.map((n) => n + 1));
    })();
    expect(await tracker.alive()).toEqual({});
    await collectGarbage();
    expect([getActiveObservers(), getSubtreeObservers()]).toEqual(counts);
    w.close();
  });

  test("a mutation observer releases discarded targets and keeps observing reachable detached targets", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    const observer = new MutationObserver(() => {});
    const live = w.document.createElement("div");
    observer.observe(live, { attributes: true });
    (() => {
      const row = tracker.track("observed row", w.document.body!.appendChild(w.document.createElement("div")));
      row.appendChild(tracker.track("row content", w.document.createElement("input")));
      observer.observe(row, { attributes: true, subtree: true });
      row.remove();
    })();
    expect(await tracker.alive()).toEqual({});
    live.id = "updated";
    expect(observer.takeRecords().map((r) => r.target)).toEqual([live]);
    observer.disconnect();
    w.close();
  });

  test("a live abort signal releases discarded click targets and their callbacks", async () => {
    const w = createWindow();
    const controller = new AbortController();
    const tracker = new Tracker();
    function addRow() {
      const row = tracker.track("button", w.document.createElement("button"));
      const click = tracker.track("click handler", () => row.classList.toggle("active"));
      w.document.body!.append(row);
      row.addEventListener("click", click, { signal: controller.signal });
      row.remove();
    }
    for (let i = 0; i < 20; i++) addRow();
    expect(await tracker.alive()).toEqual({});
    controller.abort();
    w.close();
  });

  test("removing the last abortable listener releases its signal and application abort handlers", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    const target = w.document.body!;
    (() => {
      const controller = new AbortController();
      const signal = tracker.track("signal", controller.signal);
      signal.addEventListener(
        "abort",
        tracker.track("abort handler", () => {}),
      );
      const click = () => {};
      target.addEventListener("click", click, { signal });
      target.removeEventListener("click", click);
    })();
    expect(await tracker.alive()).toEqual({});
    w.close();
  });

  test("aborting releases a live target's callbacks even if an earlier abort handler stops propagation", async () => {
    const w = createWindow();
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
    const tracker = new Tracker();
    (() => {
      const click = tracker.track("click handler", () => {});
      w.document.addEventListener("click", click, { signal: controller.signal });
    })();
    controller.abort();
    expect(await tracker.alive()).toEqual({});
    w.close();
  });

  test("an abort handler that captures its discarded target lets both sides be collected", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    (() => {
      const button = tracker.track("button", w.document.createElement("button"));
      const signal = tracker.track("signal", new AbortController().signal);
      signal.addEventListener("abort", () => button.remove());
      button.addEventListener("click", () => {}, { signal });
    })();
    expect(await tracker.alive()).toEqual({});
    w.close();
  });

  test("a composed click releases its detached shadow host after dispatch", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    (() => {
      const host = tracker.track("host", w.document.body!.appendChild(w.document.createElement("article")));
      const shadow = tracker.track("shadow root", host.attachShadow({ mode: "closed" }));
      const button = tracker.track("button", shadow.appendChild(w.document.createElement("button")));
      button.dispatchEvent(new MouseEvent("click", { composed: true, bubbles: true }));
      host.remove();
    })();
    expect(await tracker.alive()).toEqual({});
    w.close();
  });

  test("a checked radio releases the previous radio and its detached subtree", async () => {
    const w = createWindow({
      html: "<form><label><input type=radio name=g checked>Old</label><input id=current type=radio name=g></form>",
    });
    const tracker = new Tracker();
    const current = w.document.getElementById("current") as HTMLInputElement;
    (() => {
      const label = tracker.track("previous label", w.document.querySelector("label")!);
      tracker.track("previous radio", label.firstChild!);
      current.click();
      label.remove();
    })();
    expect(await tracker.alive()).toEqual({});
    expect(current.checked).toBe(true);
    w.close();
  });

  test("named field lookups release removed rows and discarded live lists while the form stays mounted", async () => {
    const w = createWindow({ html: "<form id=f></form>" });
    const form = w.document.getElementById("f") as HTMLFormElement & Record<string, any>;
    const tracker = new Tracker();
    (() => {
      for (let i = 0; i < 20; i++) {
        const name = `field-${i}`;
        const row = tracker.track("row", w.document.createElement("label"));
        const input = tracker.track("input", w.document.createElement("input") as HTMLInputElement);
        input.name = name;
        row.append(input);
        form.append(row);
        expect(form[name]).toBe(input);
        row.append(input.cloneNode());
        expect(tracker.track("list", form[name]).length).toBe(2);
        row.remove();
      }
    })();
    expect(await tracker.alive()).toEqual({});
    expect(form.length).toBe(0);
    w.close();
  });

  test("a mounted custom field releases its removed validation anchor and former form", async () => {
    const w = createWindow();
    const doc = w.document;
    const tracker = new Tracker();
    const owners: (string | null)[] = [];
    (w.customElements as CustomElementRegistry).define(
      "x-form-field",
      class extends HTMLElement {
        static formAssociated = true;
        formAssociatedCallback(owner: Element | null) {
          owners.push(owner?.id ?? null);
        }
      },
    );
    const field = doc.body!.appendChild(doc.createElement("x-form-field")) as HTMLElement;
    const internals = field.attachInternals();
    (() => {
      const form = tracker.track("former form", doc.body!.appendChild(doc.createElement("form")));
      form.id = "owner";
      field.setAttribute("form", "owner");
      expect(internals.form).toBe(form);
      const anchor = tracker.track("validation anchor", field.appendChild(doc.createElement("input")));
      internals.setValidity({ customError: true }, "Invalid value", anchor);
      anchor.remove();
      form.remove();
    })();
    expect(internals.form).toBeNull();
    expect(internals.validationMessage).toBe("Invalid value");
    expect(await tracker.alive()).toEqual({});
    field.removeAttribute("form");
    expect(owners).toEqual(["owner", null]);
    w.close();
  });

  test("tracking a form attribute in a detached tree releases both control and form", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    (() => {
      const form = tracker.track("form", w.document.createElement("form") as HTMLFormElement & { field?: unknown });
      const input = tracker.track("input", w.document.createElement("input") as HTMLInputElement);
      form.id = "example";
      input.name = "field";
      input.setAttribute("form", form.id);
      form.append(input);
      expect(form.field).toBe(input);
    })();
    expect(await tracker.alive()).toEqual({});
    w.close();
  });

  test("a parser-associated input releases its removed form without another owner lookup", async () => {
    const w = createWindow({ html: "<div><form id=f></div><input id=i>" });
    const tracker = new Tracker();
    const input = w.document.getElementById("i") as HTMLInputElement;
    (() => {
      const form = tracker.track("form", w.document.getElementById("f")!);
      expect(input.form).toBe(form);
      form.remove();
    })();
    expect(await tracker.alive()).toEqual({});
    expect(input.form).toBeNull();
    w.close();
  });

  test("ranges adjusted during removal are collectable while the document stays open", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    const child = w.document.createElement("button");
    w.document.body!.append(child);
    for (let i = 0; i < 20; i++) tracker.track("range", w.document.createRange()).selectNodeContents(child);
    child.remove();
    expect(await tracker.alive()).toEqual({});
    w.close();
  });

  test("a removed subtree is collectable although queries and label lookups on the document cached results that contained it", async () => {
    const w = createWindow({ html: HTML });
    const d = w.document;
    const tracker = new Tracker();
    (() => {
      const box = d.createElement("section");
      box.innerHTML =
        "<label>First <input class=f form=fid></label><label for=e>E</label><input id=e class=f form=fid><p class=f>p</p>" +
        '<label data-testid="item">Item<input></label>';
      d.body!.append(box);
      tracker.track("subtree", box);
      tracker.track("input", box.querySelector("input")!);
      // Cached per root: the document, body and the subtree itself.
      d.querySelectorAll(".f");
      d.body!.querySelector("p.f");
      void (d.getElementById("e") as unknown as { labels: { length: number } }).labels.length;
      // Read each query buffer on a root that survives cleanup.
      for (let i = 0; i < 3; i++) {
        queryAllByLabelText(d.body as any, "First");
        queryAllByText(d.body as any, "Item");
        queryAllByTestId(d.body as any, "item");
      }
      w.getComputedStyle(box.querySelector("p")!).color;
      // Live collections and form caches snapshot their members.
      void d.body!.children.length;
      void d.getElementsByClassName("f").length;
      void d.body!.getElementsByTagName("input").length;
      const form = d.createElement("form");
      d.body!.append(form);
      form.id = "fid";
      void (form as unknown as { elements: { length: number } }).elements.length;
      box.remove();
    })();
    expect(await tracker.alive()).toEqual({});
    w.close();
  });

  test("rebuilding :has() results releases old subjects, witnesses and detached query roots", async () => {
    const w = createWindow();
    const d = w.document;
    const root = d.body!;
    const tracker = new Tracker();
    const selector = ".panel:has(.marker)";
    try {
      (() => {
        const fixture = `<section class="panel"><div class="panel"><i class="marker"></i></div></section>`;
        for (let i = 0; i < 32; i++) {
          root.innerHTML = fixture;
          const matches = root.querySelectorAll(selector);
          expect(matches).toHaveLength(2);
          tracker.track("subject", matches[1]);
          const witness = tracker.track("witness", root.querySelector(".marker")!);
          witness.className = "";
          expect(root.querySelectorAll(selector)).toHaveLength(0);

          const detached = tracker.track("detached root", d.createDocumentFragment());
          const child = detached.appendChild(d.createElement("main"));
          child.innerHTML = fixture;
          expect(detached.querySelectorAll(selector)).toHaveLength(2);
        }
        root.replaceChildren();
        expect(root.querySelectorAll(selector)).toHaveLength(0);
      })();
      expect(await tracker.alive()).toEqual({});
    } finally {
      w.close();
    }
  });

  test("reading the base URL does not retain a removed base subtree while the document stays open", async () => {
    const w = createWindow({ url: "https://example.org/" });
    const d = w.document;
    const tracker = new Tracker();
    try {
      (() => {
        const box = tracker.track("subtree", d.body!.appendChild(d.createElement("div")));
        const base = tracker.track("base", box.appendChild(d.createElement("base")));
        base.setAttribute("href", "/assets/");
        expect(d.baseURI).toBe("https://example.org/assets/");
        box.remove();
      })();
      // No intervening base read: a stale entry must not pin the old subtree.
      expect(await tracker.alive()).toEqual({});
      expect(d.baseURI).toBe("https://example.org/");
    } finally {
      w.close();
    }
  });

  test("cached queries and live style rules release sibling position memos", async () => {
    const w = createWindow();
    const doc = w.document;
    const tracker = new Tracker();
    const style = doc.head!.appendChild(doc.createElement("style"));
    style.textContent = ".item:nth-last-child(odd) { display: none }";
    (() => {
      const parent = tracker.track("parent", doc.createElement("section"));
      parent.innerHTML = '<span></span><span class="item"></span>';
      doc.body!.append(parent);
      const item = tracker.track("item", parent.lastElementChild!);
      expect(item.matches(".item:nth-child(2):last-child")).toBe(true);
      expect(w.getComputedStyle(item).display).toBe("none");
      parent.remove();
    })();
    try {
      expect(await tracker.alive()).toEqual({});
    } finally {
      w.close();
    }
  });

  test("row and option positions release removed members while their collections are held", async () => {
    const w = createWindow();
    const root = w.document.body!;
    root.innerHTML =
      "<table><tbody>" +
      "<tr></tr>".repeat(40) +
      "</tbody></table><select>" +
      "<option></option>".repeat(40) +
      "</select>";
    const table = root.firstChild as HTMLTableElement;
    const select = root.lastChild as HTMLSelectElement;
    const rows = table.rows;
    const options = select.options;
    try {
      const readAndRemove = async (label: string, read: (i: number) => Element) => {
        const tracker = new Tracker();
        (() => {
          // Enough non-neighbor reads to index each 40-member snapshot.
          for (let i = 0; i < 40; i++) read(i % 2 === 0 ? 38 : 26);
          tracker.track(label, read(38)).remove();
        })();
        expect(await tracker.alive()).toEqual({});
      };
      await readAndRemove("row", (index) => {
        const row = rows.item(index) as HTMLTableRowElement;
        expect(row.rowIndex).toBe(index);
        expect(row.sectionRowIndex).toBe(index);
        return row;
      });
      await readAndRemove("option", (index) => {
        const option = options.item(index) as HTMLOptionElement;
        expect(option.index).toBe(index);
        return option;
      });
      expect(rows.length).toBe(39);
      expect(options.length).toBe(39);
    } finally {
      w.close();
    }
  });

  test("held child collections release removed nodes before the next read", async () => {
    const w = createWindow();
    const d = w.document;
    const root = d.body!;
    const children = root.children;
    const nodes = root.childNodes;
    const tracker = new Tracker();
    (() => {
      const rows = Array.from({ length: 5 }, () => tracker.track("row", d.createElement("div")));
      root.append(...rows);
      expect(children.length).toBe(5);
      rows[0].remove();
      rows[4].remove();
      rows[2].remove();
      expect(children.length).toBe(2);
      root.replaceChildren();
    })();
    expect(await tracker.alive()).toEqual({});
    expect(children.length).toBe(0);
    expect(nodes.length).toBe(0);
    w.close();
  });

  test("a large live children collection releases its removed first member without another read", async () => {
    const w = createWindow();
    onTestFinished(() => w.close());
    const root = w.document.body!;
    root.innerHTML = "<div></div> ".repeat(300);
    const children = root.children;
    const tracker = new Tracker();
    expect(children.length).toBe(300);
    tracker.track("first row", children[0]).remove();
    expect(await tracker.alive()).toEqual({});
    expect(children.length).toBe(299);
  });

  test("a mounted root releases discarded getElementsBy collections and keeps held collections live", async () => {
    const w = createWindow();
    const root = w.document.body!;
    const tracker = new Tracker();
    const held = root.getElementsByClassName("active row");
    for (let i = 0; i < 20; i++) {
      tracker.track("class collection", root.getElementsByClassName(`class-${i}`));
      tracker.track("tag collection", root.getElementsByTagName(`tag-${i}`));
      tracker.track("namespace collection", root.getElementsByTagNameNS("*", `tag-${i}`));
    }
    expect(await tracker.alive()).toEqual({});
    root.appendChild(w.document.createElement("div")).className = "row active";
    expect(root.getElementsByClassName("active row")).toBe(held);
    expect(held.item(0)).toBe(root.firstChild);
    w.close();
  });

  test("a detached tree whose live collections were read is collectable without any later removal", async () => {
    const w = createWindow({ html: HTML });
    const d = w.document;
    const tracker = new Tracker();
    (() => {
      const box = d.createElement("section");
      box.innerHTML = "<div><label for=d>D</label><input id=d></div><div><span>s</span></div>";
      const clone = box.cloneNode(true) as typeof box;
      tracker.track("detached tree", box);
      tracker.track("clone", clone);
      // The document keys snapshots weakly by their owner, including those read on detached trees.
      void box.children.length;
      void clone.children[0];
      void clone.getElementsByTagName("span").length;
      void (clone.querySelector("input") as unknown as { labels: { length: number } }).labels.length;
    })();
    expect(await tracker.alive()).toEqual({});
    w.close();
  });

  test.each([
    { scenario: "in its original document", move: () => {} },
    {
      scenario: "after adoption into a different document",
      move: (form: HTMLFormElement) => {
        const destination = createWindow();
        onTestFinished(() => destination.close());
        destination.document.adoptNode(form);
      },
    },
  ])("a live detached form releases removed collection members $scenario", async ({ move }) => {
    const w = createWindow();
    onTestFinished(() => w.close());
    const tracker = new Tracker();
    const form = w.document.createElement("form") as HTMLFormElement;
    const input = w.document.createElement("input") as HTMLInputElement;
    (() => {
      const label = tracker.track("label", w.document.createElement("label"));
      const button = tracker.track("button", w.document.createElement("button"));
      label.append(input, button);
      form.append(label);
      expect(form.children.length).toBe(1);
      expect(form.elements.length).toBe(2);
      expect(input.labels!.length).toBe(1);
      move(form);
      input.remove();
      label.remove();
    })();
    expect(await tracker.alive()).toEqual({});
    expect(form.elements.length).toBe(0);
    expect(input.labels!.length).toBe(0);
  });
});

describe("adoptedStyleSheets — https://drafts.csswg.org/cssom/#dom-documentorshadowroot-adoptedstylesheets", () => {
  test.each([
    {
      operation: "owner removal",
      change: (style: HTMLStyleElement, sheet: CSSStyleSheet, tracker: Tracker) => {
        tracker.track("sheet", sheet);
        style.remove();
      },
    },
    {
      operation: "rule deletion",
      change: (_style: HTMLStyleElement, sheet: CSSStyleSheet) => sheet.deleteRule(0),
    },
  ])("active trees release sheets and rules after $operation without another style read", async ({ change }) => {
    const w = createWindow();
    const doc = w.document;
    const tracker = new Tracker();
    const host = doc.body!.appendChild(doc.createElement("div"));
    const root = host.attachShadow({ mode: "open" });
    const target = root.appendChild(doc.createElement("div"));
    (() => {
      const style = doc.createElement("style") as HTMLStyleElement;
      style.textContent = "div { display: grid } div { color: red }";
      root.appendChild(style);
      const sheet = style.sheet as CSSStyleSheet;
      tracker.track("rule", sheet.cssRules[0]);
      expect(w.getComputedStyle(target).display).toBe("grid");
      change(style, sheet, tracker);
    })();
    expect(await tracker.alive()).toEqual({});
    expect(w.getComputedStyle(target).display).toBe("block");
    w.close();
  });

  type StyleScope = ShadowRoot & { adoptedStyleSheets: CSSStyleSheet[] };
  test.each([
    {
      operation: "adopted replacement",
      display: "block",
      change: (root: StyleScope, sheet: CSSStyleSheet, tracker: Tracker) => {
        tracker.track("sheet", sheet);
        root.adoptedStyleSheets = [];
      },
    },
    {
      operation: "adopted rule replacement",
      display: "flex",
      change: (_root: StyleScope, sheet: CSSStyleSheet) => sheet.replaceSync("div { display: flex }"),
    },
  ])(
    "active trees release sheets and rules after $operation without another style read",
    async ({ change, display }) => {
      const w = createWindow();
      const doc = w.document;
      const tracker = new Tracker();
      const host = doc.body!.appendChild(doc.createElement("div"));
      const root = host.attachShadow({ mode: "open" }) as StyleScope;
      const target = root.appendChild(doc.createElement("div"));
      const win = w as unknown as { CSSStyleSheet: typeof CSSStyleSheet };
      (() => {
        const sheet = new win.CSSStyleSheet();
        sheet.replaceSync("div { display: grid }");
        tracker.track("rule", sheet.cssRules[0]);
        root.adoptedStyleSheets = [sheet];
        expect(w.getComputedStyle(target).display).toBe("grid");
        change(root, sheet, tracker);
      })();
      expect(await tracker.alive()).toEqual({});
      expect(w.getComputedStyle(target).display).toBe(display);
      w.close();
    },
  );

  test("mutating the adopted sheet array releases its former sheets before another style read", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    const doc = w.document as typeof w.document & { adoptedStyleSheets: object[] };
    const sheets = doc.adoptedStyleSheets;
    (() => {
      const sheet = new (w as unknown as Record<string, any>).CSSStyleSheet();
      sheet.replaceSync("body { display: grid }");
      tracker.track("sheet", sheet);
      tracker.track("rule", sheet.cssRules[0]);
      sheets.push(sheet);
      expect(w.getComputedStyle(doc.body!).display).toBe("grid");
      sheets.pop();
    })();
    expect(await tracker.alive()).toEqual({});
    expect(w.getComputedStyle(doc.body!).display).toBe("block");
    w.close();
  });

  test("a rule deleted while its shadow host is in template contents is collectible before the next style read", async () => {
    const w = createWindow();
    const doc = w.document;
    const host = doc.body!.appendChild(doc.createElement("div"));
    const root = host.attachShadow({ mode: "open" }) as ShadowRoot & { adoptedStyleSheets: object[] };
    const target = root.appendChild(doc.createElement("button"));
    const sheet = new (w as unknown as Record<string, any>).CSSStyleSheet();
    sheet.replaceSync("button { display: grid }");
    root.adoptedStyleSheets.push(sheet);
    const template = doc.createElement("template") as HTMLTemplateElement;
    template.content.appendChild(host);
    expect(w.getComputedStyle(target).display).toBe("grid");
    const tracker = new Tracker();
    tracker.track("deleted rule", sheet.cssRules[0]);
    sheet.deleteRule(0);
    expect(await tracker.alive()).toEqual({});
    expect(w.getComputedStyle(target).display).not.toBe("grid");
    w.close();
  });

  test("moving a styled shadow host to another document releases its former window and constructed sheet", async () => {
    const tracker = new Tracker();
    const { destination, root, target } = (() => {
      const source = tracker.track("source window", createWindow());
      tracker.track("source document", source.document);
      const group = source.document.body!.appendChild(source.document.createElement("section"));
      const host = group.appendChild(source.document.createElement("div"));
      const root = host.attachShadow({ mode: "open" }) as ShadowRoot & { adoptedStyleSheets: object[] };
      const target = root.appendChild(source.document.createElement("button"));
      const sheet = new (source as unknown as Record<string, any>).CSSStyleSheet();
      sheet.replaceSync("[aria-pressed] { display: grid }");
      root.adoptedStyleSheets.push(tracker.track("constructed sheet", sheet));
      target.setAttribute("aria-pressed", "");
      expect(source.getComputedStyle(target).display).toBe("grid");
      source.document.adoptNode(group);
      expect(root.adoptedStyleSheets[0]).toBe(sheet);
      const destination = createWindow();
      destination.document.body!.appendChild(group);
      return { destination, root, target };
    })();
    expect(await tracker.alive()).toEqual({});
    expect(root.adoptedStyleSheets).toHaveLength(0);
    const sheet = new (destination as unknown as Record<string, any>).CSSStyleSheet();
    sheet.replaceSync("[aria-pressed] { display: flex }");
    root.adoptedStyleSheets.push(sheet);
    expect(destination.getComputedStyle(target).display).toBe("flex");
    target.removeAttribute("aria-pressed");
    expect(destination.getComputedStyle(target).display).not.toBe("flex");
    destination.close();
  });

  test("holding an empty adopted sheet array releases its detached shadow root", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    const held = (() => {
      const host = tracker.track("host", w.document.body!.appendChild(w.document.createElement("div")));
      const root = tracker.track("shadow root", host.attachShadow({ mode: "open" })) as ShadowRoot & {
        adoptedStyleSheets: object[];
      };
      const array = root.adoptedStyleSheets;
      host.remove();
      return array;
    })();
    expect(await tracker.alive()).toEqual({});
    expect(held).toHaveLength(0);
    w.close();
  });

  test.each([
    {
      method: "setting adoptedStyleSheets",
      adopt: (root: StyleScope, shared: CSSStyleSheet) => {
        root.adoptedStyleSheets = [shared];
      },
    },
    {
      method: "pushing into adoptedStyleSheets",
      adopt: (root: StyleScope, shared: CSSStyleSheet) => root.adoptedStyleSheets.push(shared),
    },
  ])(
    "shadow roots that adopted a shared sheet by $method are collectable once their hosts are removed",
    async ({ adopt }) => {
      const w = createWindow({ html: HTML });
      const d = w.document;
      const win = w as unknown as { CSSStyleSheet: typeof CSSStyleSheet };
      const tracker = new Tracker();
      // Lit's pattern: one constructed sheet per component class, adopted by every instance.
      const shared = new win.CSSStyleSheet();
      shared.replaceSync(":host { display: block } .x { color: red }");
      (() => {
        for (let i = 0; i < 10; i++) {
          const host = d.createElement("div");
          const root = host.attachShadow({ mode: "open" }) as StyleScope;
          adopt(root, shared);
          root.innerHTML = "<span class=x>x</span>";
          d.body!.append(host);
          expect(w.getComputedStyle(root.querySelector("span")!).color).toBe("red");
          tracker.track("host", host);
          tracker.track("shadow root", root);
          host.remove();
        }
      })();
      expect(await tracker.alive()).toEqual({});
      // The document still styles itself, and the dead entries are pruned on the way.
      expect(w.getComputedStyle(d.querySelector("p")!).color).toBe("red");
      w.close();
    },
  );

  test("the document's index of styled shadow roots stays bounded as they come and go", async () => {
    const w = createWindow({ html: HTML });
    const d = w.document;
    const shared = new (w as unknown as Record<string, any>).CSSStyleSheet();
    shared.replaceSync(".x { color: red }");
    const indexed = () =>
      (d as unknown as Record<symbol, { shadows: { refs: Set<unknown> } | null }>)[$css].shadows?.refs.size ?? 0;
    const batchSize = 200;
    const churn = () => {
      for (let i = 0; i < batchSize; i++) {
        const host = d.createElement("div");
        const root = host.attachShadow({ mode: "open" }) as unknown as { adoptedStyleSheets: object[] };
        root.adoptedStyleSheets = [shared];
        d.body!.append(host);
        host.remove();
      }
    };
    try {
      churn();
      expect(indexed()).toBe(batchSize);
      await collectGarbage();
      churn();
      // Adding prunes collected entries whenever the index doubles: well under 2 × 200 entries.
      expect(indexed()).toBeLessThanOrEqual(264);
    } finally {
      w.close();
    }
  });
});

// listeners.ts indexes a chain that grows past 64 listeners and drops the index once it is down to
// 16: LONG is comfortably past the first.
const LONG = 100;

describe("removeEventListener() and abort steps on an indexed chain — https://dom.spec.whatwg.org/#remove-an-event-listener", () => {
  test("a callback removed from the middle of an indexed chain is collectable with its closure while the chain stays indexed", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    const live = w.document.body!;
    const kept = Array.from({ length: LONG }, () => () => {});
    (() => {
      const removed = Array.from({ length: 10 }, (_, i) => {
        const state = tracker.track("removed closure state", { i });
        return tracker.track("removed callback", () => state);
      });
      for (const fn of kept.slice(0, LONG / 2)) live.addEventListener("mouseup", fn);
      for (const fn of removed) live.addEventListener("mouseup", fn);
      for (const fn of kept.slice(LONG / 2)) live.addEventListener("mouseup", fn);
      for (const fn of removed) live.removeEventListener("mouseup", fn);
    })();
    // Far above the 16 at which the index is dropped.
    expect(listenerCount(live)).toBe(LONG);
    expect(await tracker.alive()).toEqual({});
    for (const fn of kept) live.removeEventListener("mouseup", fn);
    w.close();
  });

  test("removing every listener of an indexed chain releases the callbacks and their closures", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    const live = w.document.body!;
    (() => {
      const fns = Array.from({ length: LONG }, (_, i) => {
        const state = tracker.track("removed closure state", { i });
        return tracker.track("removed callback", () => state);
      });
      for (const fn of fns) live.addEventListener("mouseup", fn);
      for (const fn of fns) live.removeEventListener("mouseup", fn);
    })();
    expect(listenerCount(live)).toBe(0);
    expect(await tracker.alive()).toEqual({});
    w.close();
  });

  test.each([
    { name: "one type", types: ["mouseup"] },
    { name: "two types", types: ["click", "mouseup"] },
  ])("a discarded target holding an indexed chain ($name) is collectable with its callbacks", async ({ types }) => {
    const w = createWindow();
    const tracker = new Tracker();
    (() => {
      const target = tracker.track("target", w.document.createElement("div"));
      for (const type of types) {
        for (let i = 0; i < LONG; i++) {
          const state = tracker.track("closure state", { i });
          target.addEventListener(type, () => state);
        }
      }
    })();
    expect(await tracker.alive()).toEqual({});
    w.close();
  });

  test("aborting a signal releases the listeners it registered on an indexed chain and their closures", async () => {
    const w = createWindow();
    const tracker = new Tracker();
    const live = w.document.body!;
    (() => {
      const controller = new AbortController();
      for (let i = 0; i < LONG; i++) {
        const state = tracker.track("aborted closure state", { i });
        live.addEventListener("mousemove", () => state, { signal: controller.signal });
      }
      controller.abort();
    })();
    expect(listenerCount(live)).toBe(0);
    expect(await tracker.alive()).toEqual({});
    w.close();
  });
});

describe("file lifetimes", () => {
  test("keeping drag items leaves their transfer and cached views collectible", async () => {
    const tracker = new Tracker();
    const items = (() => {
      const transfer = tracker.track("transfer", new DataTransfer());
      transfer.items.add(new File(["payload"], "kept.txt"));
      tracker.track("file list", transfer.files);
      tracker.track("types", transfer.types);
      return transfer.items;
    })();
    expect(await tracker.alive()).toEqual({});
    expect(items[0].getAsFile()?.name).toBe("kept.txt");
    items.clear();
    expect(items.length).toBe(0);
  });

  test.each([
    { method: "remove", discard: (items: DataTransferItemList) => items.remove(0) },
    { method: "clear", discard: (items: DataTransferItemList) => items.clear() },
  ])("a retained drag item releases its file after $method", async ({ discard }) => {
    const tracker = new Tracker();
    const transfer = new DataTransfer();
    const item = (() => {
      const file = tracker.track("dragged file", new File(["payload"], "drag.txt", { type: "text/plain" }));
      const item = transfer.items.add(file)!;
      expect(transfer.files.item(0)).toBe(file);
      discard(transfer.items);
      return item;
    })();
    expect(await tracker.alive()).toEqual({});
    expect(item.getAsFile()).toBeNull();
    expect(item.type).toBe("");
    expect(transfer.files.length).toBe(0);
  });

  test("an aborted file read releases the reader and blob before its bytes settle", async () => {
    const tracker = new Tracker();
    const bytes = Promise.withResolvers<ArrayBuffer>();
    const events: string[] = [];
    (() => {
      const blob = tracker.track("aborted blob", new Blob(["payload"]));
      blob.arrayBuffer = () => bytes.promise;
      const reader = tracker.track("aborted reader", new FileReader());
      for (const type of ["load", "abort", "loadend"]) reader.addEventListener(type, () => events.push(type));
      reader.readAsDataURL(blob);
      reader.abort();
    })();
    try {
      expect(await tracker.alive()).toEqual({});
    } finally {
      bytes.resolve(new ArrayBuffer(0));
      await bytes.promise;
    }
    expect(events).toEqual(["abort", "loadend"]);
  });
});

/** `new X()` from user code: X's local name, or the error it throws. */
function construct(X: new () => Element): string {
  try {
    return new X().localName;
  } catch (e) {
    return `${(e as Error).name}: ${(e as Error).message}`;
  }
}

describe("custom element definitions after window.close() — https://html.spec.whatwg.org/#html-element-constructors", () => {
  test("a long-lived custom element class does not retain a closed window, its document, registry or elements", async () => {
    const tracker = new Tracker();
    // Stays alive past every window (like an imported Web Component class at module scope).
    class SharedWidget extends HTMLElement {}
    (() => {
      const w = tracker.track("window", createWindow());
      const doc = tracker.track("document", w.document);
      const registry = tracker.track("registry", w.customElements as CustomElementRegistry);
      registry.define("x-shared-widget", SharedWidget);
      const el = tracker.track("element", doc.createElement("x-shared-widget"));
      doc.body!.append(el);
      w.close();
    })();
    expect(await tracker.alive()).toEqual({});
    expect(SharedWidget).toBeTypeOf("function");
  });

  // Window B (created last, so current) never defines X: `new X()` falls back to the definition
  // of an open window's registry. Interface objects are shared, so the class alone cannot say
  // which window it belongs to (docs/deviations.md); a closed window's definitions are dropped at
  // close(). The outcome must not depend on whether a collection ran in between.
  const keepOpen = (a: Window): Window[] => [a];
  const closeNow = (a: Window): Window[] => {
    a.close();
    return [];
  };
  const noCollection = async (): Promise<void> => {};
  test.each([
    { a: "open and referenced", gc: "before", settle: keepOpen, collect: noCollection, expected: "x-lifetime" },
    { a: "open and referenced", gc: "after", settle: keepOpen, collect: collectGarbage, expected: "x-lifetime" },
    { a: "closed", gc: "before", settle: closeNow, collect: noCollection, expected: "TypeError: Illegal constructor" },
    { a: "closed", gc: "after", settle: closeNow, collect: collectGarbage, expected: "TypeError: Illegal constructor" },
  ])(
    "steps 3–4: new X() from window B with X defined only in window A ($a), $gc a forced GC: $expected",
    async ({ settle, collect, expected }) => {
      class X extends HTMLElement {}
      const a = createWindow();
      (a.customElements as CustomElementRegistry).define("x-lifetime", X);
      const open = settle(a);
      const b = createWindow();
      try {
        await collect();
        expect(construct(X)).toBe(expected);
        expect(construct(X)).toBe(expected);
        await collectGarbage();
        expect(construct(X)).toBe(expected);
      } finally {
        b.close();
        for (const w of open) w.close();
      }
    },
  );

  test("a window dropped without close() stays reachable from its classes, so new X() keeps constructing in its document after GC", async () => {
    const tracker = new Tracker();
    class X extends HTMLElement {}
    (() => {
      const a = tracker.track("window", createWindow());
      (a.customElements as CustomElementRegistry).define("x-dropped", X);
    })();
    const b = createWindow();
    try {
      // As on the base commit and in jsdom: X → its definition → registry → window A.
      expect(await tracker.alive()).toEqual({ window: 1 });
      const created = (() => {
        const el = new X();
        return [el.localName, el.ownerDocument === b.document];
      })();
      expect(created).toEqual(["x-dropped", false]);
    } finally {
      // Closing it (through an element it creates) releases it.
      (() => new X().ownerDocument!.defaultView!.close())();
      b.close();
    }
    expect(await tracker.alive()).toEqual({});
  });
});

describe("event handler IDL attributes — https://html.spec.whatwg.org/#deactivate-an-event-handler", () => {
  // Pins closure release only: the base commit released the closures too (it kept an empty entry
  // per target and type, which is not observable from outside).
  test("deactivating IDL event handlers releases their closures while the target stays alive", async () => {
    const tracker = new Tracker();
    const w = createWindow();
    const el = w.document.body!.appendChild(w.document.createElement("div")) as unknown as {
      onclick: (() => unknown) | null;
      oninput: (() => unknown) | null;
    };
    (() => {
      const capturedA = tracker.track("capturedA", { big: new Array(1000).fill(1) });
      const capturedB = tracker.track("capturedB", { big: new Array(1000).fill(2) });
      el.onclick = () => capturedA;
      el.oninput = () => capturedB;
      el.onclick = null;
      el.oninput = null;
    })();
    try {
      expect(await tracker.alive()).toEqual({});
      expect(el.onclick).toBeNull();
      expect(el.oninput).toBeNull();
    } finally {
      w.close();
    }
  });
});

describe("CSS.registerProperty() — https://drafts.css-houdini.org/css-properties-values-api/#the-registerproperty-function", () => {
  // The registered-name set lives on the current window's document (docs/deviations.md): it ends
  // with the window, so a worker's next test file can register the same names.
  test("a registration lives as long as its window: the closed window is collectable and the next window registers the name again", async () => {
    type CssWithRegister = { CSS: { registerProperty(def: Record<string, unknown>): void } };
    const tracker = new Tracker();
    (() => {
      const w1 = tracker.track("window1", createWindow());
      const css1 = (w1 as unknown as CssWithRegister).CSS;
      css1.registerProperty({ name: "--scoped-prop", syntax: "<color>", inherits: false, initialValue: "red" });
      expect(() =>
        css1.registerProperty({ name: "--scoped-prop", syntax: "<color>", inherits: false, initialValue: "blue" }),
      ).toThrow();
      w1.close();
    })();
    expect(await tracker.alive()).toEqual({});
    const w2 = createWindow();
    try {
      const css2 = (w2 as unknown as CssWithRegister).CSS;
      expect(() =>
        css2.registerProperty({ name: "--scoped-prop", syntax: "<color>", inherits: false, initialValue: "green" }),
      ).not.toThrow();
    } finally {
      w2.close();
    }
  });
});

describe("type-index selector retention", () => {
  function exerciseTypeIndex(w: Window, method: "querySelector" | "querySelectorAll") {
    const d = w.document;
    const tracker = new Tracker();
    const root = tracker.track("parent", d.createElement("section"));
    root.innerHTML = "<span></span><i></i>".repeat(256);
    d.body!.append(root);
    const target = tracker.track("match", root.children[478]!);
    const selector = ":nth-of-type(240)";
    if (method === "querySelector") expect(root.querySelector(selector)).toBe(target);
    else expect(Array.from(root.querySelectorAll(selector))).toEqual([target, root.children[479]]);
    root.remove();
    return tracker;
  }

  test.each(["querySelector", "querySelectorAll"] as const)(
    "%s releases a wide list even while its compiled selector is cached",
    async (method) => {
      const w = createWindow();
      onTestFinished(() => w.close());
      const tracker = exerciseTypeIndex(w, method);
      expect(await tracker.alive()).toEqual({});
    },
  );
});

describe("cascade ancestor-filter survivors — https://drafts.csswg.org/selectors-4/#combinators", () => {
  // Lifetime only; the computed values (including after a rule is appended to the cached bucket)
  // are pinned in packages/dom/test/css/cascade-matching-caches.test.ts.
  test("a removed parent whose children were matched through the survivors cache is collectable while the window stays open", async () => {
    const tracker = new Tracker();
    const w = createWindow();
    const doc = w.document;
    const style = doc.head!.appendChild(doc.createElement("style")) as unknown as Element & {
      sheet: { cssRules: { length: number }; insertRule(rule: string, index: number): number };
    };
    style.textContent = Array.from({ length: 24 }, (_, i) => `.anc-${i} .leaf { color: rgb(${i}, 0, 0); }`).join("\n");
    (() => {
      const parent = tracker.track("parent", doc.createElement("div"));
      parent.className = "anc-3";
      const child = tracker.track("child", doc.createElement("span"));
      child.className = "leaf";
      parent.append(child);
      doc.body!.append(parent);
      void w.getComputedStyle(child).color;
      style.sheet.insertRule(".anc-3 .leaf { color: rgb(99, 0, 0); }", style.sheet.cssRules.length);
      void w.getComputedStyle(child).color;
      parent.remove();
    })();
    try {
      expect(await tracker.alive()).toEqual({});
    } finally {
      w.close();
    }
  });
});

describe("heap slope", () => {
  test("replaced stylesheets release generated attribute selector names in a live document", async () => {
    const w = createWindow();
    const doc = w.document;
    const style = doc.head!.appendChild(doc.createElement("style"));
    const { bytesPerCycle } = await heapSlope(
      (i) => {
        const selectors = Array.from({ length: 64 }, (_, j) => `[data-option-${i}-${j}]`);
        style.textContent = selectors.join("") + " { color: blue }";
        void w.getComputedStyle(doc.body!).color;
      },
      { warmup: 80, samples: 6, every: 60 },
    );
    w.close();
    expect(bytesPerCycle).toBeLessThan(1024);
  });

  test("short-lived custom event subscriptions release their generated type names", async () => {
    const w = createWindow();
    const target = w.document.body!;
    const listener = () => {};
    const { bytesPerCycle } = await heapSlope(
      (i) => {
        const row = w.document.createElement("button");
        for (let j = 0; j < 50; j++) {
          const type = `validation:${i}:${j}`;
          target.addEventListener(type, listener);
          target.removeEventListener(type, listener);
          row.addEventListener(type, listener);
        }
      },
      { warmup: 60, samples: 6, every: 60 },
    );
    w.close();
    expect(bytesPerCycle).toBeLessThan(512);
  });

  test("ranges and NodeIterators created without mutations do not accumulate registry entries", async () => {
    const w = createWindow({ html: HTML });
    const d = w.document;
    const root = d.getElementById("root")!;
    const { bytesPerCycle } = await heapSlope(
      () => {
        for (let k = 0; k < 50; k++) {
          d.createRange().selectNodeContents(root);
          d.createNodeIterator(root).nextNode();
        }
      },
      { warmup: 100, samples: 6, every: 100 },
    );
    w.close();
    // 100 registrations per cycle: a leaked WeakRef each would be several KB per cycle.
    expect(bytesPerCycle).toBeLessThan(512);
  });

  test("createWindow → exercise → close cycles keep heap-after-GC flat", async () => {
    // A tracker that keeps nothing (WeakRefs themselves would grow the heap).
    const untracked = { track: <T>(_label: string, target: T) => target } as unknown as Tracker;
    const { bytesPerCycle, points } = await heapSlope(
      () => {
        exercise(untracked);
      },
      { warmup: 400, samples: 6, every: 80 },
    );
    if (process.env.LEAK_DEBUG)
      console.log(points.map(([x, y]) => `${x}:${(y / 1024).toFixed(0)}K`).join(" "), bytesPerCycle);
    // One exercised window is ~100+ KB; anything retained per cycle shows up immediately. The
    // warmup absorbs JIT/feedback growth (the post-warmup slope is ~50 B/cycle).
    expect(bytesPerCycle).toBeLessThan(1024);
  });
});
