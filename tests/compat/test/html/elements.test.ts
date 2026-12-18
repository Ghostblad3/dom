/**
 * Element interfaces with observable IDL behavior beyond plain reflection: hyperlinks and areas,
 * base, image maps, tables, img/Image, title/script/style/link, iframe/object/canvas, media and
 * TimeRanges, unknown elements, slots and document.fgColor — differential against jsdom.
 *
 * Spec: HTML Standard
 *   - hyperlinks:     https://html.spec.whatwg.org/#htmlanchorelement, https://html.spec.whatwg.org/#dom-a-text,
 *                     https://html.spec.whatwg.org/#dom-hyperlink-href, https://html.spec.whatwg.org/#update-href,
 *                     https://html.spec.whatwg.org/#concept-hyperlink-url-set, https://html.spec.whatwg.org/#htmlareaelement,
 *                     https://html.spec.whatwg.org/#the-area-element
 *   - base:           https://html.spec.whatwg.org/#dom-base-href
 *   - image maps:     https://html.spec.whatwg.org/#dom-map-areas
 *   - tables:         https://html.spec.whatwg.org/#dom-table-rows, https://html.spec.whatwg.org/#dom-table-insertrow,
 *                     https://html.spec.whatwg.org/#dom-tr-rowindex, https://html.spec.whatwg.org/#dom-tr-sectionrowindex,
 *                     https://html.spec.whatwg.org/#dom-table-thead, https://html.spec.whatwg.org/#dom-table-tfoot,
 *                     https://html.spec.whatwg.org/#dom-table-caption
 *   - images:         https://html.spec.whatwg.org/#htmlimageelement, https://html.spec.whatwg.org/#dom-img-width,
 *                     https://html.spec.whatwg.org/#dom-image
 *   - metadata:       https://html.spec.whatwg.org/#the-title-element-2, https://html.spec.whatwg.org/#dom-title-text,
 *                     https://html.spec.whatwg.org/#the-style-element, https://html.spec.whatwg.org/#dom-style-disabled,
 *                     https://html.spec.whatwg.org/#the-link-element
 *   - scripting:      https://html.spec.whatwg.org/#htmlscriptelement, https://html.spec.whatwg.org/#dom-script-text,
 *                     https://html.spec.whatwg.org/#dom-script-async,
 *                     https://html.spec.whatwg.org/#child-text-content
 *   - embedded:       https://html.spec.whatwg.org/#htmliframeelement, https://html.spec.whatwg.org/#dom-iframe-contentdocument,
 *                     https://html.spec.whatwg.org/#htmlobjectelement, https://html.spec.whatwg.org/#htmlcanvaselement
 *   - media:          https://html.spec.whatwg.org/#htmlmediaelement, https://html.spec.whatwg.org/#dom-media-load,
 *                     https://html.spec.whatwg.org/#dom-media-pause, https://html.spec.whatwg.org/#dom-media-muted,
 *                     https://html.spec.whatwg.org/#dom-navigator-canplaytype, https://html.spec.whatwg.org/#dom-audio,
 *                     https://html.spec.whatwg.org/#timeranges, https://html.spec.whatwg.org/#dom-media-texttracks
 *   - other:          https://html.spec.whatwg.org/#htmlunknownelement, https://html.spec.whatwg.org/#element-interface,
 *                     https://html.spec.whatwg.org/#dom-document-fgcolor, https://html.spec.whatwg.org/#semantics
 *   - slots:          https://html.spec.whatwg.org/#dom-slot-assignednodes, https://html.spec.whatwg.org/#dom-slot-assignedelements
 */
import { describe, expect, onTestFinished, test } from "vitest";
import { describeNode, differential, makeCtrlDomWindow, makeJsdomWindow, type AnyWindow } from "../../src/harness.ts";

const names = (list: ArrayLike<AnyWindow>) => Array.from(list, describeNode);

describe("hyperlinks — https://html.spec.whatwg.org/#htmlanchorelement", () => {
  differential(
    "text is the descendant text content and its setter replaces children (https://html.spec.whatwg.org/#dom-a-text)",
    (w) => {
      w.document.body.innerHTML = `<a id=a href=x>one <b>two</b></a>`;
      const a = w.document.getElementById("a");
      const before = a.text;
      a.text = "three";
      return [before, a.innerHTML];
    },
  );

  differential(
    "component setters update the href attribute; an unparsable href is returned as is (https://html.spec.whatwg.org/#update-href, https://html.spec.whatwg.org/#dom-hyperlink-href)",
    (w) => {
      w.document.body.innerHTML = `<a id=a href="/p?q#h">a</a><a id=bad href="http://[bad">b</a>`;
      const a = w.document.getElementById("a");
      a.pathname = "/new path";
      a.search = "x=1";
      a.hash = "";
      const bad = w.document.getElementById("bad");
      return { href: a.href, attr: a.getAttribute("href"), bad: [bad.href, bad.host, bad.protocol] };
    },
  );

  differential(
    "the URL is re-parsed when the href attribute or the base URL changes (https://html.spec.whatwg.org/#concept-hyperlink-url-set)",
    (w) => {
      w.document.body.innerHTML = `<a id=a href="rel">a</a>`;
      const a = w.document.getElementById("a");
      const before = a.href;
      const base = w.document.createElement("base");
      base.href = "http://other.test/dir/";
      w.document.head.appendChild(base);
      const withBase = a.href;
      a.setAttribute("href", "x");
      return [before, withBase, a.href];
    },
  );

  differential(
    "area elements expose the same URL decomposition (https://html.spec.whatwg.org/#htmlareaelement, https://html.spec.whatwg.org/#the-area-element)",
    (w) => {
      w.document.body.innerHTML = `<map name=m><area id=ar href="https://u:p@ex.test:8080/a?b#c" alt=x></map>`;
      const ar = w.document.getElementById("ar");
      return [
        ar.protocol,
        ar.username,
        ar.password,
        ar.host,
        ar.hostname,
        ar.port,
        ar.pathname,
        ar.search,
        ar.hash,
        ar.origin,
        String(ar),
      ];
    },
  );
});

describe("base — https://html.spec.whatwg.org/#dom-base-href", () => {
  differential("href resolves against the fallback base URL; without the attribute it is the document URL", (w) => {
    const b = w.document.createElement("base");
    const none = b.href;
    b.setAttribute("href", "sub/");
    const rel = b.href;
    b.setAttribute("href", "http://[");
    return [none, rel, b.href];
  });
});

describe("image maps — https://html.spec.whatwg.org/#dom-map-areas", () => {
  differential("areas is a live collection of area descendants", (w) => {
    w.document.body.innerHTML = `<map id=m><area id=a1><div><area id=a2></div></map>`;
    const m = w.document.getElementById("m");
    const areas = m.areas;
    m.appendChild(w.document.createElement("area"));
    return [areas.length, areas === m.areas, names(areas)];
  });
});

describe("tables — https://html.spec.whatwg.org/#dom-table-rows", () => {
  differential(
    "rows orders thead rows, then tbody / direct rows, then tfoot rows; rowIndex follows it (https://html.spec.whatwg.org/#dom-tr-rowindex)",
    (w) => {
      w.document.body.innerHTML = `<table id=t><tfoot><tr id=f></tr></tfoot><tbody><tr id=b1></tr></tbody><thead><tr id=h></tr></thead><tbody><tr id=b2></tr></tbody></table>`;
      const t = w.document.getElementById("t");
      const loose = w.document.createElement("tr");
      return [
        names(t.rows),
        t.rows.namedItem("b2")?.id,
        ["f", "b1", "h", "b2"].map((id) => w.document.getElementById(id).rowIndex),
        loose.rowIndex,
      ];
    },
  );

  differential("shuffled row positions follow section edits, replacement and document adoption", (w) => {
    const doc = w.document;
    const table = doc.body.appendChild(doc.createElement("table"));
    const foot = table.createTFoot();
    const a = table.createTBody();
    const head = table.createTHead();
    const b = table.createTBody();
    const fill = (parent: AnyWindow, prefix: string, count: number) => {
      for (let i = 0; i < count; i++) parent.insertRow().id = `${prefix}${i}`;
    };
    fill(foot, "f", 2);
    fill(a, "a", 64);
    fill(head, "h", 3);
    fill(b, "b", 64);
    const all = table.rows;
    const section = a.rows;
    const direct = doc.createElement("tr");
    direct.id = "direct";
    table.insertBefore(direct, b);
    const order = Array.from({ length: 64 }, (_, i) => (i * 17 + 27) % 64);
    const aRows = order.map((i) => section.item(i));
    const bRows = order.map((i) => b.rows.item(i));
    const probe = (row: AnyWindow) => [row.id, row.rowIndex, row.sectionRowIndex];
    const read = () => [
      all === table.rows,
      section === a.rows,
      all.length,
      section.length,
      ...aRows.map(probe),
      ...bRows.map(probe),
      probe(direct),
    ];
    const initial = read();
    b.prepend(aRows[0]);
    a.append(bRows[0]);
    const moved = read();
    bRows[3].remove();
    a.replaceChild(doc.createElement("tr"), aRows[4]);
    const edited = read();
    const other = doc.implementation.createHTMLDocument();
    other.body.append(table);
    a.prepend(aRows[0]);
    return [initial, moved, edited, read()];
  });

  describe.each([
    ["ctrl-dom", makeCtrlDomWindow],
    ["jsdom", makeJsdomWindow],
  ] as const)("insertRow() in %s — https://html.spec.whatwg.org/#dom-table-insertrow", (_name, makeWindow) => {
    test("creates a tbody in an empty table and inserts before the first row at index 0", () => {
      const w = makeWindow();
      onTestFinished(() => w.close());
      const table = w.document.createElement("table");
      const first = table.insertRow();
      expect(first.localName).toBe("tr");
      expect(table.firstElementChild.localName).toBe("tbody");
      table.insertRow(0).id = "zero";
      expect(table.outerHTML).toBe('<table><tbody><tr id="zero"></tr><tr></tr></tbody></table>');
    });

    test("throws IndexSizeError and leaves the table intact for an out-of-range index", () => {
      const w = makeWindow();
      onTestFinished(() => w.close());
      const table = w.document.createElement("table");
      table.insertRow();
      table.insertRow(0).id = "zero";
      expect(() => table.insertRow(5)).toThrow(expect.objectContaining({ name: "IndexSizeError" }));
      expect(table.outerHTML).toBe('<table><tbody><tr id="zero"></tr><tr></tr></tbody></table>');
    });
  });
});

describe("images — https://html.spec.whatwg.org/#htmlimageelement", () => {
  differential(
    "width/height return the attribute value or 0 without layout; naturalWidth is 0 (https://html.spec.whatwg.org/#dom-img-width)",
    (w) => {
      w.document.body.innerHTML = `<img id=a width=40 height=bogus><img id=b>`;
      const a = w.document.getElementById("a");
      const b = w.document.getElementById("b");
      a.width = 12;
      return [a.width, a.height, a.getAttribute("width"), b.width, b.naturalWidth];
    },
  );

  differential(
    "width/height read the leading integer and fall back to the natural size (0) when negative or out of range (https://html.spec.whatwg.org/#determine-dimensions)",
    (w) =>
      [
        "10px",
        "4.7",
        "-3",
        "-0",
        "+7",
        " \t10",
        "\u00a010",
        "\ufeff10",
        "abc",
        "2147483647",
        "2147483648",
        "4294967295",
        "4294967296",
        "99999999999",
      ].map((v) => {
        const img = w.document.createElement("img");
        img.setAttribute("width", v);
        img.setAttribute("height", v);
        return [img.width, img.height];
      }),
  );

  differential(
    "new Image(w, h) creates an img in the current document with width/height set (https://html.spec.whatwg.org/#dom-image)",
    (w) => {
      const i = new w.Image(5, 6);
      const j = new w.Image();
      return [
        i.localName,
        i.getAttribute("width"),
        i.getAttribute("height"),
        j.hasAttribute("width"),
        i.ownerDocument === w.document,
      ];
    },
  );
});

describe("metadata elements — https://html.spec.whatwg.org/#the-title-element-2", () => {
  differential(
    "title.text is the child text content (not descendants) and its setter replaces children (https://html.spec.whatwg.org/#dom-title-text, https://html.spec.whatwg.org/#child-text-content)",
    (w) => {
      const t = w.document.createElement("title");
      t.appendChild(w.document.createTextNode("a"));
      t.appendChild(w.document.createElement("b")).textContent = "nested";
      t.appendChild(w.document.createTextNode("c"));
      const before = t.text;
      t.text = "new";
      return [before, t.childNodes.length, t.text];
    },
  );

  differential(
    "style.disabled is false without a sheet and toggles the sheet's disabled flag (https://html.spec.whatwg.org/#dom-style-disabled, https://html.spec.whatwg.org/#the-style-element)",
    (w) => {
      const s = w.document.createElement("style");
      const detached = [s.disabled, s.sheet];
      s.disabled = true;
      const afterSet = s.disabled;
      s.textContent = "p { color: red }";
      w.document.head.appendChild(s);
      s.disabled = true;
      return [detached, afterSet, s.disabled, s.sheet.disabled];
    },
  );

  differential(
    "link elements: relList, sheet null without a stylesheet (https://html.spec.whatwg.org/#the-link-element)",
    (w) => {
      const l = w.document.createElement("link");
      l.rel = "preload stylesheet";
      w.document.head.appendChild(l);
      return [l.relList.length, l.relList.contains("stylesheet"), l.relList.supports("preload"), l.sheet];
    },
    {
      jsdomDeviation: {
        expected: [2, true, true, null],
        spec: "https://html.spec.whatwg.org/#linkTypes (preload is a link type with a processing model, so a supported token of link's relList; https://html.spec.whatwg.org/#the-link-element)",
        reason: "jsdom's link relList supports only stylesheet",
      },
    },
  );
});

describe("scripting — https://html.spec.whatwg.org/#htmlscriptelement", () => {
  differential(
    "text is the child text content; setting it replaces children (https://html.spec.whatwg.org/#dom-script-text)",
    (w) => {
      const s = w.document.createElement("script");
      s.appendChild(w.document.createTextNode("a"));
      s.appendChild(w.document.createComment("c"));
      s.appendChild(w.document.createElement("span")).textContent = "descendant";
      s.appendChild(w.document.createTextNode("b"));
      const before = s.text;
      s.text = "x";
      return { before, children: names(s.childNodes) };
    },
  );

  differential(
    "async: true for a script element created by script (non-blocking) until async is set (https://html.spec.whatwg.org/#dom-script-async)",
    (w) => {
      w.document.body.innerHTML = `<script id=parsed type=text/plain></script>`;
      const s = w.document.createElement("script");
      const before = s.async;
      s.async = false;
      return [before, s.async, s.hasAttribute("async"), w.document.getElementById("parsed").async];
    },
    {
      jsdomDeviation: {
        expected: [true, false, false, true],
        spec: "https://html.spec.whatwg.org/#dom-script-async (script-created elements start non-blocking)",
        reason:
          "jsdom 30 has no async IDL attribute (window/compat.ts). Parser-inserted scripts also report true here (docs/deviations.md)",
      },
    },
  );
});

describe("embedded content — https://html.spec.whatwg.org/#htmliframeelement", () => {
  differential(
    "iframe.contentDocument is null while disconnected and an about:blank document when connected (https://html.spec.whatwg.org/#dom-iframe-contentdocument)",
    (w) => {
      const f = w.document.createElement("iframe");
      const before = f.contentDocument;
      w.document.body.appendChild(f);
      const doc = f.contentDocument;
      return [before, doc?.URL, doc?.body?.localName, f.contentWindow?.document === doc];
    },
  );

  differential("closing a top-level window preserves its self references", (w) => {
    w.close();
    return [w.parent === w, w.top === w, w.frameElement === null];
  });

  for (const closeFirst of [false, true]) {
    const action = closeFirst ? "closing then removing" : "removing";
    differential(`${action} an iframe disconnects its subtree and preserves each origin`, (w) => {
      const frame = w.document.createElement("iframe");
      w.document.body.append(frame);
      const child = frame.contentWindow;
      const nested = child.document.createElement("iframe");
      child.document.body.append(nested);
      const grandchild = nested.contentWindow;
      if (closeFirst) child.close();
      const connected = [child.parent === w, child.top === w, child.frameElement === frame];
      frame.remove();
      return {
        connected,
        detached: [frame.contentDocument === null, frame.contentWindow === null, nested.contentWindow === null],
        windows: [child, grandchild].map((win) => ({
          parent: win.parent === null,
          top: win.top === null,
          frame: win.frameElement === null,
          origin: win.origin,
        })),
      };
    });
  }

  // https://html.spec.whatwg.org/#matches-about:blank
  for (const src of ["about:blank", "about:blank?query#fragment", "about:blank#fragment"]) {
    differential(`${src} inherits the parent origin and snapshots the base URL at insertion`, (w) => {
      const base = w.document.createElement("base");
      base.href = "https://example.org/initial/";
      w.document.head.append(base);
      const frame = w.document.createElement("iframe");
      frame.src = src;
      w.document.body.append(frame);
      base.href = "https://example.org/changed/";
      return [frame.contentWindow.origin, frame.contentDocument.baseURI];
    });
  }

  differential(
    "object: no nested document, listed and form-associated (https://html.spec.whatwg.org/#htmlobjectelement)",
    (w) => {
      w.document.body.innerHTML = `<form id=f><object id=o name=o data="x.svg"></object></form>`;
      const o = w.document.getElementById("o");
      return [o.contentDocument, describeNode(o.form), o.willValidate, w.document.getElementById("f").elements.length];
    },
  );

  differential(
    "canvas: 300×150 by default; width/height reflect as unsigned longs (https://html.spec.whatwg.org/#htmlcanvaselement)",
    (w) => {
      const c = w.document.createElement("canvas");
      const d = [c.width, c.height];
      c.width = 10;
      c.setAttribute("height", "-5");
      return [d, c.width, c.height, c.getAttribute("width")];
    },
  );
});

describe("media — https://html.spec.whatwg.org/#htmlmediaelement", () => {
  // jsdom's empty TimeRanges returns a value for start(0).
  test("ctrl-dom has empty initial media state and buffered.start(0) throws IndexSizeError (https://html.spec.whatwg.org/#dom-navigator-canplaytype, https://html.spec.whatwg.org/#timeranges, https://html.spec.whatwg.org/#dom-timeranges-start)", () => {
    const w = makeCtrlDomWindow();
    onTestFinished(() => w.close());
    const v = w.document.createElement("video");
    expect(() => v.buffered.start(0)).toThrow(expect.objectContaining({ name: "IndexSizeError" }));
    expect({
      paused: v.paused,
      readyState: v.readyState,
      networkState: v.networkState,
      can: v.canPlayType(""),
      buffered: v.buffered.length,
      duration: v.duration,
    }).toEqual({ paused: true, readyState: 0, networkState: 0, can: "", buffered: 0, duration: Number.NaN });
  });

  differential(
    "muted IDL defaults from the muted content attribute and does not write it back (https://html.spec.whatwg.org/#dom-media-muted)",
    (w) => {
      w.document.body.innerHTML = `<video id=v muted></video>`;
      const v = w.document.getElementById("v");
      const before = v.muted;
      v.muted = false;
      return [before, v.muted, v.hasAttribute("muted"), v.defaultMuted];
    },
    {
      jsdomDeviation: {
        expected: [true, false, true, true],
        spec: "https://html.spec.whatwg.org/#dom-media-muted (when a media element is created with a muted content attribute, muted is set to true)",
        reason: "jsdom initializes muted to false regardless of the attribute",
      },
    },
  );

  differential(
    "new Audio(src) is a preload=auto audio element with src set (https://html.spec.whatwg.org/#dom-audio)",
    (w) => {
      const a = new w.Audio("song.mp3");
      return [a.localName, a.getAttribute("src"), a.getAttribute("preload"), new w.Audio().hasAttribute("src")];
    },
  );
});

describe("unknown elements — https://html.spec.whatwg.org/#htmlunknownelement", () => {
  differential(
    "the element interface for a local name: unknown names are HTMLUnknownElement, valid custom element names HTMLElement (https://html.spec.whatwg.org/#element-interface)",
    (w) =>
      ["foo", "x-y", "applet", "blink", "isindex", "menuitem", "image", "rb", "listing", "xmp"].map(
        (n) => w.document.createElement(n).constructor.name,
      ),
  );
});

describe("document.fgColor — https://html.spec.whatwg.org/#dom-document-fgcolor", () => {
  differential(
    "reflects body's text attribute; fgColor/bgColor/linkColor are '' without a body",
    (w) => {
      w.document.body.setAttribute("text", "red");
      const out: unknown[] = [w.document.fgColor];
      w.document.fgColor = "blue";
      out.push(w.document.body.getAttribute("text"));
      w.document.body.remove();
      out.push(w.document.fgColor, w.document.bgColor);
      return out;
    },
    {
      jsdomDeviation: {
        expected: ["red", "blue", "", ""],
        spec: "https://html.spec.whatwg.org/#dom-document-fgcolor (reflects body's text attribute; '' without a body)",
        reason: "jsdom 30 has no fgColor/bgColor (window/compat.ts lists them)",
      },
    },
  );
});

describe("slots — https://html.spec.whatwg.org/#dom-slot-assignednodes", () => {
  differential(
    "assignedNodes/assignedElements with and without flatten (https://html.spec.whatwg.org/#dom-slot-assignedelements)",
    (w) => {
      w.document.body.innerHTML = `<div id=host><span slot=a id=s1>1</span>text<b id=b>b</b></div>`;
      const root = w.document.getElementById("host").attachShadow({ mode: "open" });
      root.innerHTML = `<slot name=a id=sa></slot><slot id=def><i id=fallback>f</i></slot><slot name=none id=empty><em id=fb2>x</em></slot>`;
      const $ = (id: string) => root.getElementById(id);
      return {
        a: names($("sa").assignedNodes()),
        def: names($("def").assignedNodes()),
        defElements: names($("def").assignedElements()),
        emptyFlat: names($("empty").assignedNodes({ flatten: true })),
        empty: names($("empty").assignedNodes()),
      };
    },
  );
});

describe("table sections — https://html.spec.whatwg.org/#dom-table-thead", () => {
  const SETTERS: [string, string, string][] = [
    ["caption", "div", "a non-caption element is a TypeError"],
    ["tHead", "div", "a non-section element is a TypeError"],
    ["tHead", "tbody", "a section of the wrong kind is a HierarchyRequestError"],
    ["tFoot", "span", "a non-section element is a TypeError"],
    ["tFoot", "thead", "a section of the wrong kind is a HierarchyRequestError"],
  ];
  for (const [property, tag, behavior] of SETTERS) {
    differential(`table.${property} = <${tag}>: ${behavior}`, (w) => {
      const table = w.document.createElement("table");
      table[property] = w.document.createElement(tag);
      return table.outerHTML;
    });
  }

  differential(
    "sectionRowIndex is -1 unless the parent is a table, thead, tbody, or tfoot (https://html.spec.whatwg.org/#dom-tr-sectionrowindex)",
    (w) => {
      w.document.body.innerHTML = "<table><tbody><tr id=a></tr><tr id=b></tr></tbody></table>";
      const orphan = w.document.createElement("tr");
      const div = w.document.createElement("div");
      const inDiv = div.appendChild(w.document.createElement("tr"));
      return {
        inBody: ["a", "b"].map((id) => w.document.getElementById(id).sectionRowIndex),
        orphan: orphan.sectionRowIndex,
        inDiv: inDiv.sectionRowIndex,
      };
    },
  );
});

describe("media track lists — https://html.spec.whatwg.org/#dom-media-texttracks", () => {
  differential("textTracks, audioTracks and videoTracks are [SameObject] and empty", (w) => {
    const v = w.document.createElement("video");
    return ["textTracks", "audioTracks", "videoTracks"].map((k) => [v[k] === v[k], v[k].length]);
  });
});
