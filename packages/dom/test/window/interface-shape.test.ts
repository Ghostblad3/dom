/**
 * Interface object shape: class strings, constants, absent members, hidden internals.
 *
 * Specs:
 *   WebIDL class string — https://webidl.spec.whatwg.org/#dfn-class-string
 *   WebIDL constants — https://webidl.spec.whatwg.org/#es-constants
 *   HTML media element — https://html.spec.whatwg.org/#htmlmediaelement
 *   HTML track element — https://html.spec.whatwg.org/#htmltrackelement
 *   HTML MediaError — https://html.spec.whatwg.org/#mediaerror
 *
 * Feature detection reads these: `Object.prototype.toString` type checks, `video.readyState >=
 * video.HAVE_CURRENT_DATA`, `"captureStream" in canvas`. A member that exists only to throw or
 * never call back is worse than an absent one, since code written for jsdom falls back on absence.
 * Internals stay non-enumerable so spreads, Jest's equality and its diff printer skip them.
 */
import { describe, expect, test } from "vitest";
import * as dom from "@ctrl/dom";
import { createWindow } from "@ctrl/dom";

const tag = (x: unknown): string => Object.prototype.toString.call(x).slice(8, -1);

test("the minified DOM preserves public function and constructor names", () => {
  // Check names before filtering by C.name below, or a renamed constructor silently drops out.
  const aliases: Record<string, string> = {
    HTMLDocument: "Document",
    SVGRect: "DOMRect",
    WebKitCSSMatrix: "DOMMatrix",
  };
  for (const [key, value] of Object.entries(dom)) {
    if (typeof value === "function") expect(value.name, key).toBe(aliases[key] ?? key);
  }
  for (const [key, value] of Object.entries(dom.CSS)) expect(value.name).toBe(key);
  // Operations installed through property descriptors don't automatically get the property name.
  for (const [C, key] of [
    [dom.HTMLElement, "focus"],
    [dom.HTMLElement, "blur"],
    [dom.Element, "getBoundingClientRect"],
    [dom.Element, "getClientRects"],
    [dom.Element, "scrollIntoView"],
    [dom.Document, "hasFocus"],
    [dom.HTMLAnchorElement, "toString"],
  ] as const) {
    expect(Object.getOwnPropertyDescriptor(C.prototype, key)?.value.name).toBe(key);
  }
});

describe("class strings — https://webidl.spec.whatwg.org/#dfn-class-string", () => {
  // Aliases (SVGRect, WebKitCSSMatrix) and legacy factories (Audio, Image) name another interface.
  const interfaces = Object.entries(dom).filter(
    ([name, C]) => typeof C === "function" && /^[A-Z]/.test(name) && C.name === name && C.prototype?.constructor === C,
  );
  test.each(interfaces)("%s's prototype has its own name as class string", (name, C) => {
    const { prototype } = C as { prototype: object };
    expect(tag(Object.create(prototype))).toBe(name);
  });

  test("instances that used to inherit EventTarget's or Object's tag", () => {
    const window = createWindow();
    const d = window.document;
    const objects = [
      [d, "Document"],
      [d.createTextNode("x"), "Text"],
      [d.createComment(""), "Comment"],
      [d.createDocumentFragment(), "DocumentFragment"],
      [d.doctype, "DocumentType"],
      [d.createAttribute("a"), "Attr"],
      [d.createElementNS("urn:x", "y"), "Element"],
      [new dom.XMLHttpRequest(), "XMLHttpRequest"],
      [new dom.XMLHttpRequest().upload, "XMLHttpRequestUpload"],
      [new dom.DOMParser(), "DOMParser"],
      [d.implementation, "DOMImplementation"],
      [window.customElements, "CustomElementRegistry"],
      [(d.createElement("select") as unknown as { options: unknown }).options, "HTMLOptionsCollection"],
    ] as const;
    expect(objects.map(([o]) => tag(o))).toEqual(objects.map(([, name]) => name));
    window.close();
  });
});

describe("constants on the prototype — https://webidl.spec.whatwg.org/#es-constants", () => {
  test("CSSRule, FileReader and XMLHttpRequest mirror their static constants on the prototype", () => {
    for (const C of [dom.CSSRule, dom.FileReader, dom.XMLHttpRequest]) {
      const constants = Object.entries(C);
      expect(constants.length).toBeGreaterThan(0);
      for (const [key, value] of constants) {
        expect(Object.getOwnPropertyDescriptor(C.prototype, key)).toEqual({
          value,
          writable: false,
          enumerable: true,
          configurable: false,
        });
      }
    }
  });

  test("media, track and MediaError constants are on instances, read-only and non-configurable", ({
    onTestFinished,
  }) => {
    const window = createWindow();
    onTestFinished(() => window.close());
    const video = window.document.createElement("video") as unknown as Record<string, number>;
    expect(video.HAVE_ENOUGH_DATA).toBe(4);
    expect(video.NETWORK_NO_SOURCE).toBe(3);
    expect(video.HAVE_CURRENT_DATA).toBe(2);
    expect(video.readyState >= video.HAVE_CURRENT_DATA).toBe(false);
    expect((window.document.createElement("track") as unknown as Record<string, number>).ERROR).toBe(3);
    for (const [C, name] of [
      [dom.HTMLMediaElement, "HAVE_NOTHING"],
      [dom.HTMLMediaElement, "HAVE_CURRENT_DATA"],
      [dom.HTMLTrackElement, "LOADED"],
      [dom.MediaError, "MEDIA_ERR_DECODE"],
    ] as const) {
      for (const target of [C, C.prototype]) {
        expect(Object.getOwnPropertyDescriptor(target, name)).toMatchObject({
          writable: false,
          enumerable: true,
          configurable: false,
        });
      }
    }
  });
});

describe("no members that only throw or never call back", () => {
  test("canvas has no captureStream/transferControlToOffscreen and video no requestVideoFrameCallback, as in jsdom", () => {
    const window = createWindow();
    const canvas = window.document.createElement("canvas");
    expect("captureStream" in canvas).toBe(false);
    expect("transferControlToOffscreen" in canvas).toBe(false);
    const video = window.document.createElement("video");
    expect("requestVideoFrameCallback" in video).toBe(false);
    expect("cancelVideoFrameCallback" in video).toBe(false);
    window.close();
  });
});

describe("hidden internals", () => {
  const symbolsHidden = (o: object): boolean =>
    Reflect.ownKeys(o)
      .filter((k) => typeof k === "symbol")
      .every((k) => !Object.prototype.propertyIsEnumerable.call(o, k));

  test("Window, Document, DataTransfer and ValidityState keep internals as non-enumerable own symbols", () => {
    const window = createWindow();
    const doc = window.document.implementation.createHTMLDocument("x");
    const dt = new dom.DataTransfer();
    dt.setData("text/plain", "a");
    const validity = (window.document.createElement("input") as unknown as { validity: object }).validity;
    for (const o of [window, window.document, doc, dt, dt.items, dt.items[0], validity]) {
      expect(Reflect.ownKeys(o).some((k) => typeof k === "symbol")).toBe(true);
      expect(symbolsHidden(o)).toBe(true);
      // Internal fields are writable and configurable (environments reset and patch them).
      for (const k of Reflect.ownKeys(o).filter((k) => typeof k === "symbol")) {
        expect(Object.getOwnPropertyDescriptor(o, k)).toMatchObject({ writable: true, configurable: true });
      }
    }
    expect({ ...dt }).toEqual({});
    expect(Object.keys(validity)).toEqual([]);
    window.close();
  });
});
