/**
 * The `style` content attribute after writes through `element.style`.
 *
 * A CSSOM write updates the style attribute ("update style attribute for"). @ctrl/dom defers
 * serializing the declaration block into the attribute record until something reads the
 * attribute's value (css/CSSStyleDeclaration.ts `_changed`, nodes/attributes.ts
 * `syncStyleAttribute`), except when a custom element could observe the change.
 * Every way of reading the attribute has to give the value an eager implementation would: each
 * test here reads it once after the first writes and again after a later write, when the record
 * holds an older serialization.
 *
 * Specs:
 *   CSSOM §6.6 update style attribute for — https://drafts.csswg.org/cssom/#update-style-attribute-for
 *   CSSOM §6.7.1 The ElementCSSInlineStyle mixin — https://drafts.csswg.org/cssom/#the-elementcssinlinestyle-mixin
 *   DOM §4.9 attributes — https://dom.spec.whatwg.org/#concept-element-attributes-get-value
 *   DOM §4.9.1 NamedNodeMap, §4.9.2 Attr — https://dom.spec.whatwg.org/#interface-namednodemap, https://dom.spec.whatwg.org/#interface-attr
 *   DOM §4.3.2 queue an attribute mutation record — https://dom.spec.whatwg.org/#queue-an-attribute-mutation-record
 *   DOM §4.4 clone a node, isEqualNode — https://dom.spec.whatwg.org/#concept-node-clone, https://dom.spec.whatwg.org/#concept-node-equals
 *   HTML §13.3 serializing HTML fragments — https://html.spec.whatwg.org/#serialising-html-fragments
 *   DOM Parsing: XML serialization — https://w3c.github.io/DOM-Parsing/#xml-serialization
 *   Selectors 4 §6 attribute selectors — https://drafts.csswg.org/selectors-4/#attribute-selectors
 *   HTML §4.13.5 upgrades, §4.13.6 custom element reactions — https://html.spec.whatwg.org/#concept-upgrade-an-element, https://html.spec.whatwg.org/#concept-custom-element-reaction
 *
 * The same reads run on jsdom (`onBoth`): it serializes eagerly, and suites were written against it.
 */
import { inspect } from "node:util";
import { beforeEach, describe, expect, test } from "vitest";
import { JSDOM } from "jsdom";
import { createWindow, type Element, type HTMLElement } from "../../src/index.ts";
import { activeObservers } from "../../src/observers/queue.ts";
import { $impl } from "../../src/keys.ts";
import { F_STYLE_DIRTY } from "../../src/nodes/constants.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** A fresh window of ours and of jsdom's. */
function windows(): Array<[name: string, window: any]> {
  return [
    ["ctrl-dom", createWindow()],
    ["jsdom", new JSDOM("<!doctype html><body></body>").window],
  ];
}

// Guard against leaked registrations between tests.
beforeEach(() => {
  expect(activeObservers, "MutationObservers still observing from an earlier test").toBe(0);
});

const FIRST = "color: red; margin-top: 4px;";
const SECOND = "color: blue; margin-top: 4px;";

function expectDirtyStyle(el: Element): void {
  expect(el[$impl].flags & F_STYLE_DIRTY).toBe(F_STYLE_DIRTY);
}

/**
 * Runs `read` on a connected `<div>` of each DOM twice: after the first inline style writes, and
 * after a later write (the attribute was read in between, so its record holds the older text).
 */
function onBoth<R>(read: (el: any, window: any) => R): { "ctrl-dom": [R, R]; jsdom: [R, R] } {
  const out: Record<string, [R, R]> = {};
  for (const [name, window] of windows()) {
    const el = window.document.body.appendChild(window.document.createElement("div"));
    el.style.color = "red";
    el.style.marginTop = "4px";
    const first = read(el, window);
    el.style.color = "blue";
    out[name] = [first, read(el, window)];
  }
  return out as { "ctrl-dom": [R, R]; jsdom: [R, R] };
}

/** `read` gives `expected` on both DOMs, for the first writes and the later one. */
function expectBoth<R>(read: (el: any, window: any) => R, expected: [R, R]): void {
  expect(onBoth(read)).toEqual({ "ctrl-dom": expected, jsdom: expected });
}

describe("update style attribute for — https://drafts.csswg.org/cssom/#update-style-attribute-for", () => {
  describe("attribute getters — https://dom.spec.whatwg.org/#concept-element-attributes-get-value", () => {
    test("getAttribute('style') is the serialized declaration block", () => {
      expectBoth((el) => el.getAttribute("style"), [FIRST, SECOND]);
    });

    test("getAttribute matches the name ASCII case-insensitively on an HTML element", () => {
      expectBoth((el) => el.getAttribute("STYLE"), [FIRST, SECOND]);
    });

    test("getAttributeNS(null, 'style') is the serialized declaration block", () => {
      expectBoth((el) => el.getAttributeNS(null, "style"), [FIRST, SECOND]);
    });

    test("a namespaced style attribute stays separate from deferred inline CSS", () => {
      const { document } = createWindow();
      const el = document.createElement("div") as HTMLElement;
      el.setAttributeNS("urn:test", "style", "other");
      el.style.color = "red";
      expect(el.getAttribute("STYLE")).toBe("other");
      expectDirtyStyle(el);
      el.removeAttribute("style");
      expectDirtyStyle(el);
      expect(el.getAttributeNS(null, "style")).toBe("color: red;");
      expect(el.getAttributeNS("urn:test", "style")).toBeNull();
    });

    test("hasAttribute, getAttributeNames and attributes.length see the attribute the first write created", () => {
      expectBoth(
        (el) => [el.hasAttribute("style"), el.getAttributeNames(), el.attributes.length],
        [
          [true, ["style"], 1],
          [true, ["style"], 1],
        ],
      );
    });

    test("style.cssText and the attribute agree", () => {
      expectBoth((el) => el.style.cssText === el.getAttribute("style"), [true, true]);
    });

    test("removing the last declaration leaves an empty attribute", () => {
      expectBoth(
        (el) => {
          const probe = el.ownerDocument.createElement("p");
          probe.style.color = "red";
          const before = probe.getAttribute("style");
          probe.style.color = "";
          return [before, probe.getAttribute("style"), probe.hasAttribute("style"), probe.outerHTML];
        },
        [
          ["color: red;", "", true, '<p style=""></p>'],
          ["color: red;", "", true, '<p style=""></p>'],
        ],
      );
    });
  });

  describe("Attr nodes — https://dom.spec.whatwg.org/#interface-attr", () => {
    test("attributes.style, attributes[0], item(0) and getNamedItem give an Attr with the current value", () => {
      expectBoth(
        (el) => [
          el.attributes.style.value,
          el.attributes[0].value,
          el.attributes.item(0).value,
          el.attributes.getNamedItem("style").value,
        ],
        [
          [FIRST, FIRST, FIRST, FIRST],
          [SECOND, SECOND, SECOND, SECOND],
        ],
      );
    });

    test("getAttributeNode('style'): value, nodeValue and textContent are the current value", () => {
      expectBoth(
        (el) => {
          const attr = el.getAttributeNode("style");
          return [attr.value, attr.nodeValue, attr.textContent];
        },
        [
          [FIRST, FIRST, FIRST],
          [SECOND, SECOND, SECOND],
        ],
      );
    });

    test("an Attr obtained before a write reads the value from after it", () => {
      for (const [name, window] of windows()) {
        const el = window.document.createElement("div");
        el.style.color = "red";
        const attr = el.getAttributeNode("style");
        el.style.color = "green";
        expect(attr.value, name).toBe("color: green;");
      }
    });

    test("removeAttributeNode(attr), with the Attr obtained before a write, detaches it with the value from after the write", () => {
      for (const [name, window] of windows()) {
        const el = window.document.createElement("div");
        el.style.color = "red";
        const attr = el.getAttributeNode("style");
        el.style.color = "green";
        expect(
          [el.removeAttributeNode(attr) === attr, attr.value, attr.ownerElement, el.hasAttribute("style")],
          name,
        ).toEqual([true, "color: green;", null, false]);
      }
    });

    test("removeAttribute('style') detaches an Attr obtained before a write with the value from after the write", () => {
      for (const [name, window] of windows()) {
        const el = window.document.createElement("div");
        el.style.color = "red";
        const attr = el.attributes[0];
        el.style.color = "green";
        el.removeAttribute("style");
        expect(attr.value, name).toBe("color: green;");
      }
    });

    test("iterating attributes yields the current value", () => {
      expectBoth(
        (el) => [...el.attributes].map((a: any) => `${a.name}=${a.value}`),
        [[`style=${FIRST}`], [`style=${SECOND}`]],
      );
    });

    test("removeAttributeNode returns the Attr detached with the value it had", () => {
      expectBoth(
        (el) => {
          const probe = el.cloneNode();
          probe.style.width = "1px";
          const attr = probe.removeAttributeNode(probe.getAttributeNode("style"));
          return [attr.value, probe.hasAttribute("style"), probe.style.length];
        },
        [
          ["color: red; margin-top: 4px; width: 1px;", false, 0],
          ["color: blue; margin-top: 4px; width: 1px;", false, 0],
        ],
      );
    });

    test("setAttributeNode replacing the attribute returns the old Attr with the value it had", () => {
      expectBoth(
        (el) => {
          const probe = el.cloneNode();
          probe.style.width = "1px";
          const replacement = el.ownerDocument.createAttribute("style");
          replacement.value = "top: 0px;";
          const old = probe.setAttributeNode(replacement);
          return [old.value, probe.getAttribute("style"), probe.style.top, probe.style.width];
        },
        [
          ["color: red; margin-top: 4px; width: 1px;", "top: 0px;", "0px", ""],
          ["color: blue; margin-top: 4px; width: 1px;", "top: 0px;", "0px", ""],
        ],
      );
    });
  });

  describe("attribute setters after a style write — https://dom.spec.whatwg.org/#concept-element-attributes-change", () => {
    test("setAttribute('style', text) replaces the declarations written through element.style", () => {
      expectBoth(
        (el) => {
          const probe = el.cloneNode();
          probe.style.width = "1px";
          probe.setAttribute("style", "top: 0px");
          return [probe.getAttribute("style"), probe.style.cssText, probe.style.width];
        },
        [
          ["top: 0px", "top: 0px;", ""],
          ["top: 0px", "top: 0px;", ""],
        ],
      );
    });

    test("removeAttribute('style') empties element.style, and a later write creates the attribute again", () => {
      expectBoth(
        (el) => {
          const probe = el.cloneNode();
          probe.style.width = "1px";
          probe.removeAttribute("style");
          const removed = [probe.getAttribute("style"), probe.style.length];
          probe.style.height = "2px";
          return [removed, probe.getAttribute("style")];
        },
        [
          [[null, 0], "height: 2px;"],
          [[null, 0], "height: 2px;"],
        ],
      );
    });

    test("toggleAttribute('style') removes the attribute and the declarations", () => {
      expectBoth(
        (el) => {
          const probe = el.cloneNode();
          probe.style.width = "1px";
          return [probe.toggleAttribute("style"), probe.getAttribute("style"), probe.style.length];
        },
        [
          [false, null, 0],
          [false, null, 0],
        ],
      );
    });
  });

  describe("serialization — https://html.spec.whatwg.org/#serialising-html-fragments, https://w3c.github.io/DOM-Parsing/#xml-serialization", () => {
    test("outerHTML and the parent's innerHTML write the current value", () => {
      expectBoth(
        (el) => {
          const wrapper = el.ownerDocument.createElement("section");
          wrapper.appendChild(el.cloneNode()).style.width = "1px";
          return [el.outerHTML, wrapper.innerHTML];
        },
        [
          [`<div style="${FIRST}"></div>`, `<div style="${FIRST} width: 1px;"></div>`],
          [`<div style="${SECOND}"></div>`, `<div style="${SECOND} width: 1px;"></div>`],
        ],
      );
    });

    test("XMLSerializer.serializeToString writes the current value", () => {
      expectBoth(
        (el, window) => new window.XMLSerializer().serializeToString(el),
        [
          `<div xmlns="http://www.w3.org/1999/xhtml" style="${FIRST}"></div>`,
          `<div xmlns="http://www.w3.org/1999/xhtml" style="${SECOND}"></div>`,
        ],
      );
    });

    test("an element of an XML document serializes the current value", () => {
      for (const [name, window] of windows()) {
        const doc = new window.DOMParser().parseFromString(
          '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
          "image/svg+xml",
        );
        const rect = doc.documentElement.firstChild;
        rect.style.fill = "red";
        const first = new window.XMLSerializer().serializeToString(rect);
        rect.style.fill = "blue";
        expect([first, new window.XMLSerializer().serializeToString(rect)], name).toEqual([
          '<rect xmlns="http://www.w3.org/2000/svg" style="fill: red;"/>',
          '<rect xmlns="http://www.w3.org/2000/svg" style="fill: blue;"/>',
        ]);
      }
    });

    test("util.inspect(element) shows the current value (ours: jsdom prints the wrapper's symbols)", () => {
      const el: any = createWindow().document.createElement("div");
      el.style.color = "red";
      expect(inspect(el)).toContain('style="color: red;"');
      el.style.color = "blue";
      expect(inspect(el)).toContain('style="color: blue;"');
    });
  });

  describe("attribute selectors — https://drafts.csswg.org/selectors-4/#attribute-selectors", () => {
    test("matches('[style=value]') compares the current value", () => {
      expectBoth(
        (el) => [el.matches(`[style="${FIRST}"]`), el.matches(`[style="${SECOND}"]`)],
        [
          [true, false],
          [false, true],
        ],
      );
    });

    test("closest('[style=value]') compares the current value", () => {
      expectBoth((el) => el.closest(`[style="${SECOND}"]`) === el, [false, true]);
    });

    test("querySelector('div[style=value]') compares the current value", () => {
      expectBoth((el) => el.parentNode.querySelector(`div[style="${SECOND}"]`) === el, [false, true]);
    });

    test("querySelectorAll('[style=value]') compares the current value", () => {
      expectBoth(
        (el) => Array.from(el.ownerDocument.querySelectorAll(`[style="${FIRST}"]`), (match) => match === el),
        [[true], []],
      );
    });

    test("[style*=], [style^=], [style$=], [style~=] and [style|=] compare the current value", () => {
      expectBoth(
        (el) => [
          el.matches('[style*="blue"]'),
          el.matches('[style^="color: blue"]'),
          el.matches('[style$="4px;"]'),
          el.matches('[style~="blue;"]'),
          el.matches('[style|="color: blue; margin"]'),
        ],
        [
          [false, false, true, false, false],
          [true, true, true, true, true],
        ],
      );
    });

    test("[style=value i] compares the current value ASCII case-insensitively", () => {
      expectBoth(
        (el) => [el.matches(`[style="${FIRST.toUpperCase()}" i]`), el.matches(`[style="${SECOND.toUpperCase()}" i]`)],
        [
          [true, false],
          [false, true],
        ],
      );
    });

    test("[style] matches from the first write without serializing it in ctrl-dom", () => {
      expect.assertions(6); // Includes the observer check in beforeEach.
      const { document } = createWindow();
      const el = document.body!.appendChild(document.createElement("div") as HTMLElement);
      el.style.color = "red";
      expectDirtyStyle(el);
      expect(el.matches("[style]")).toBe(true);
      expectDirtyStyle(el);
      expect(document.querySelector("[style]")).toBe(el);
      expectDirtyStyle(el);
    });

    test("[style] matches from the first write in jsdom", () => {
      expect.assertions(3); // Includes the observer check in beforeEach.
      const { document } = new JSDOM("<!doctype html><body></body>").window;
      const el = document.body.appendChild(document.createElement("div"));
      el.style.color = "red";
      expect(el.matches("[style]")).toBe(true);
      expect(document.querySelector("[style]")).toBe(el);
    });
  });

  describe("clone and compare — https://dom.spec.whatwg.org/#concept-node-clone, https://dom.spec.whatwg.org/#concept-node-equals", () => {
    test("cloneNode copies the current value, and the clone's style parses it", () => {
      expectBoth(
        (el) => {
          const clone = el.cloneNode();
          return [clone.getAttribute("style"), clone.style.color, clone.style.marginTop];
        },
        [
          [FIRST, "red", "4px"],
          [SECOND, "blue", "4px"],
        ],
      );
    });

    test("importNode into another document copies the current value", () => {
      expectBoth(
        (el, window) => window.document.implementation.createHTMLDocument("").importNode(el).getAttribute("style"),
        [FIRST, SECOND],
      );
    });

    test("isEqualNode compares the current value with an attribute set as text, in both directions", () => {
      expectBoth(
        (el) => {
          const twin = el.ownerDocument.createElement("div");
          twin.setAttribute("style", SECOND);
          return [el.isEqualNode(twin), twin.isEqualNode(el)];
        },
        [
          [false, false],
          [true, true],
        ],
      );
    });

    test.each([
      ["an HTML div", "http://www.w3.org/1999/xhtml", "div"],
      ["an SVG rect", "http://www.w3.org/2000/svg", "rect"],
    ])("cloning an Attr of %s obtained before a write copies the value from after it", (_, ns, tag) => {
      for (const [name, window] of windows()) {
        const el = window.document.createElementNS(ns, tag);
        el.style.color = "red";
        const attr = el.getAttributeNode("style");
        el.style.color = "blue";
        const clone = attr.cloneNode();
        expect([clone.value, clone.ownerElement], name).toEqual(["color: blue;", null]);
      }
    });

    test.each([
      ["an HTML div", "http://www.w3.org/1999/xhtml", "div"],
      ["an SVG rect", "http://www.w3.org/2000/svg", "rect"],
    ])(
      "isEqualNode compares the value from after a write for Attrs of %s obtained before it, either operand",
      (_, ns, tag) => {
        for (const [name, window] of windows()) {
          const doc = window.document;
          const red = doc.createElementNS(ns, tag);
          const green = doc.createElementNS(ns, tag);
          red.style.color = "red";
          green.style.color = "green";
          const a = red.getAttributeNode("style");
          const b = green.getAttributeNode("style");
          red.style.color = "blue";
          green.style.color = "blue";
          const text = doc.createAttribute("style");
          text.value = "color: blue;";
          expect([a.isEqualNode(text), text.isEqualNode(a), a.isEqualNode(b), b.isEqualNode(a)], name).toEqual([
            true,
            true,
            true,
            true,
          ]);
        }
      },
    );
  });

  describe("the cascade reads the declarations, not the attribute — https://drafts.csswg.org/cssom/#the-elementcssinlinestyle-mixin", () => {
    test("getComputedStyle sees the current margin in ctrl-dom and jsdom", () => {
      expect.assertions(2); // Includes the observer check in beforeEach.
      expectBoth((el, window) => window.getComputedStyle(el).marginTop, ["4px", "4px"]);
    });

    test("getComputedStyle sees display writes without serializing them in ctrl-dom", () => {
      expect.assertions(6); // Includes the observer check in beforeEach.
      const window = createWindow();
      const el = window.document.body!.appendChild(window.document.createElement("div") as HTMLElement);
      el.style.marginTop = "4px";
      el.style.display = "none";
      expectDirtyStyle(el);
      const hidden = window.getComputedStyle(el).display;
      expectDirtyStyle(el);
      el.style.display = "";
      expectDirtyStyle(el);
      const shown = window.getComputedStyle(el).display;
      expectDirtyStyle(el);
      expect([hidden, shown]).toEqual(["none", "block"]);
    });

    test("getComputedStyle sees display writes in jsdom", () => {
      expect.assertions(2); // Includes the observer check in beforeEach.
      const { window } = new JSDOM("<!doctype html><body></body>");
      const el = window.document.body.appendChild(window.document.createElement("div"));
      el.style.marginTop = "4px";
      el.style.display = "none";
      const hidden = window.getComputedStyle(el).display;
      el.style.display = "";
      const shown = window.getComputedStyle(el).display;
      expect([hidden, shown]).toEqual(["none", "block"]);
    });
  });
});

describe("observers of the attribute — https://dom.spec.whatwg.org/#queue-an-attribute-mutation-record", () => {
  test("unrelated observers leave styles lazy until a matching registration, even across removal", () => {
    const window: any = createWindow();
    const parent = window.document.body;
    const el = parent.appendChild(window.document.createElement("div"));
    const sibling = parent.appendChild(window.document.createElement("div"));
    const observer = new window.MutationObserver(() => {});
    try {
      observer.observe(sibling, { attributes: true, subtree: true });
      observer.observe(parent, { childList: true, subtree: true, attributeFilter: ["class"] });
      el.style.color = "red";
      el.style.marginTop = "4px";
      expectDirtyStyle(el);
      expect(observer.takeRecords()).toHaveLength(0);

      observer.observe(parent, { subtree: true, attributeFilter: ["style"], attributeOldValue: true });
      el.style.color = "blue";
      el.remove();
      // The transient registration still observes the detached element until delivery.
      el.style.removeProperty("margin-top");
      expect(observer.takeRecords().map((r: MutationRecord) => [r.attributeName, r.oldValue])).toEqual([
        ["style", FIRST],
        ["style", SECOND],
      ]);
    } finally {
      observer.disconnect();
      window.close();
    }
  });

  test("only observers requesting old values receive them, even with overlapping registrations", () => {
    const window: any = createWindow();
    const parent = window.document.body;
    const el = parent.appendChild(window.document.createElement("div"));
    const records = new window.MutationObserver(() => {});
    const history = new window.MutationObserver(() => {});
    try {
      records.observe(el, { attributes: true });
      el.style.color = "red";
      expectDirtyStyle(el);
      history.observe(el, { attributes: true });
      history.observe(parent, { subtree: true, attributeOldValue: true });
      el.style.marginTop = "4px";
      el.style.color = "blue";
      expectDirtyStyle(el);
      expect(records.takeRecords().map((r: MutationRecord) => r.oldValue)).toEqual([null, null, null]);
      expect(history.takeRecords().map((r: MutationRecord) => r.oldValue)).toEqual(["color: red;", FIRST]);
      expect(el.getAttribute("style")).toBe(SECOND);
    } finally {
      records.disconnect();
      history.disconnect();
      window.close();
    }
  });

  test("cssText conversion can start observing before the write", () => {
    const window: any = createWindow();
    const el = window.document.createElement("div");
    const observer = new window.MutationObserver(() => {});
    try {
      el.style.cssText = FIRST;
      el.style.cssText = {
        toString() {
          observer.observe(el, { attributeOldValue: true });
          return SECOND;
        },
      };
      expect(observer.takeRecords().map((r: MutationRecord) => r.oldValue)).toEqual([FIRST]);
    } finally {
      observer.disconnect();
      window.close();
    }
  });

  /** Records of an observer that starts observing `el` only after its first style writes. */
  function observeAfterWrites(
    change: (el: any) => void,
  ): Record<string, Array<[string, string | null, string | null]>> {
    const out: Record<string, Array<[string, string | null, string | null]>> = {};
    for (const [name, window] of windows()) {
      const el = window.document.body.appendChild(window.document.createElement("div"));
      el.style.color = "red";
      el.style.marginTop = "4px";
      const observer = new window.MutationObserver(() => {});
      observer.observe(el, { attributes: true, attributeOldValue: true });
      change(el);
      out[name] = observer
        .takeRecords()
        .map((r: any) => [r.attributeName, r.oldValue, r.target.getAttribute("style")] as [string, string, string]);
      observer.disconnect();
    }
    return out;
  }

  test("a style write's record has the value from before it as oldValue, though that value was never read", () => {
    const records = observeAfterWrites((el) => {
      el.style.color = "blue";
    });
    expect(records["ctrl-dom"]).toEqual([["style", FIRST, SECOND]]);
    expect(records.jsdom).toEqual(records["ctrl-dom"]);
  });

  test("every write queues its own record while observed (setProperty, removeProperty, cssText, a named property)", () => {
    const records = observeAfterWrites((el) => {
      el.style.setProperty("width", "1px");
      el.style.removeProperty("margin-top");
      el.style.cssText = "top: 0px";
      el.style.top = "";
    });
    expect(records["ctrl-dom"].map((r) => r[1])).toEqual([
      FIRST,
      "color: red; margin-top: 4px; width: 1px;",
      "color: red; width: 1px;",
      "top: 0px;",
    ]);
    expect(records.jsdom).toEqual(records["ctrl-dom"]);
  });

  test("setAttribute and removeAttribute records have the serialized declarations as oldValue", () => {
    const set = observeAfterWrites((el) => el.setAttribute("style", "top: 0px"));
    expect(set["ctrl-dom"]).toEqual([["style", FIRST, "top: 0px"]]);
    expect(set.jsdom).toEqual(set["ctrl-dom"]);
    const removed = observeAfterWrites((el) => el.removeAttribute("style"));
    expect(removed["ctrl-dom"]).toEqual([["style", FIRST, null]]);
    expect(removed.jsdom).toEqual(removed["ctrl-dom"]);
  });

  test("with an Attr node obtained before the writes: its value setter, setAttribute and removeAttributeNode report the serialized declarations as oldValue", () => {
    const changes: Array<[string, (el: any, attr: any) => void, string | null]> = [
      ["attr.value = text", (_el, attr) => (attr.value = "top: 0px"), "top: 0px"],
      ["attr.nodeValue = text", (_el, attr) => (attr.nodeValue = "top: 0px"), "top: 0px"],
      ["setAttribute", (el) => el.setAttribute("style", "top: 0px"), "top: 0px"],
      ["removeAttributeNode", (el, attr) => el.removeAttributeNode(attr), null],
      ["removeAttribute", (el) => el.removeAttribute("style"), null],
    ];
    for (const [change, run, after] of changes) {
      for (const [name, window] of windows()) {
        const el = window.document.body.appendChild(window.document.createElement("div"));
        el.style.color = "red";
        // The record now has an Attr node, and holds the text of the first write.
        const attr = el.getAttributeNode("style");
        expect(attr.value).toBe("color: red;");
        el.style.marginTop = "4px";
        const observer = new window.MutationObserver(() => {});
        observer.observe(el, { attributes: true, attributeOldValue: true });
        run(el, attr);
        const records = observer.takeRecords().map((r: any) => [r.oldValue, el.getAttribute("style")]);
        observer.disconnect();
        expect(records, `${change} on ${name}`).toEqual([[FIRST, after]]);
      }
    }
  });

  test("writes after the observer disconnects are still read back in full", () => {
    for (const [name, window] of windows()) {
      const el = window.document.body.appendChild(window.document.createElement("div"));
      const observer = new window.MutationObserver(() => {});
      observer.observe(el, { attributes: true });
      el.style.color = "red";
      observer.disconnect();
      el.style.marginTop = "4px";
      expect(el.getAttribute("style"), name).toBe(FIRST);
    }
  });
});

describe("custom elements — https://html.spec.whatwg.org/#concept-upgrade-an-element", () => {
  /** attributeChangedCallback calls of an element class observing `style`, defined as `name`. */
  function define(window: any, name: string): unknown[][] {
    const calls: unknown[][] = [];
    window.customElements.define(
      name,
      class extends window.HTMLElement {
        static observedAttributes = ["style"];
        attributeChangedCallback(attribute: string, oldValue: string | null, value: string | null): void {
          calls.push([attribute, oldValue, value]);
        }
      },
    );
    return calls;
  }

  test("upgrade (step 4): attributeChangedCallback gets the style written before the element was defined", () => {
    for (const [name, window] of windows()) {
      const el = window.document.body.appendChild(window.document.createElement("x-late"));
      el.style.color = "red";
      el.style.marginTop = "4px";
      expect(define(window, "x-late"), name).toEqual([["style", null, FIRST]]);
    }
  });

  test("the first style write after an upgrade reports the value from before it as oldValue", () => {
    for (const [name, window] of windows()) {
      // Not observed at upgrade time (disconnected, upgraded explicitly): nothing reads the attribute first.
      const el = window.document.createElement("x-old-value");
      el.style.color = "red";
      el.style.marginTop = "4px";
      const calls = define(window, "x-old-value");
      window.customElements.upgrade(el);
      calls.length = 0;
      el.style.color = "blue";
      expect(calls, name).toEqual([["style", FIRST, SECOND]]);
    }
  });

  test("a defined element's style writes each call attributeChangedCallback with old and new values", () => {
    for (const [name, window] of windows()) {
      const calls = define(window, "x-defined");
      const el = window.document.createElement("x-defined");
      el.style.color = "red";
      el.style.marginTop = "4px";
      el.style.color = "blue";
      expect(calls, name).toEqual([
        ["style", null, "color: red;"],
        ["style", "color: red;", FIRST],
        ["style", FIRST, SECOND],
      ]);
    }
  });
});
