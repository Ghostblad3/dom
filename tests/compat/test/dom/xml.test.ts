// https://html.spec.whatwg.org/#parsing-xhtml-documents
import { differential } from "../../src/harness.ts";

for (const publicId of [
  "-//W3C//DTD XHTML 1.0 Strict//EN",
  "-//W3C//DTD MathML 2.0//EN",
  "-//WAPFORUM//DTD XHTML Mobile 1.2//EN",
  "-//example//DTD Unknown//EN",
]) {
  differential(`XML named character references with ${publicId}`, (w) => {
    const parser = new w.DOMParser();
    const doctype = `<!DOCTYPE root PUBLIC "${publicId}" "example.dtd">`;
    const parse = (body: string) => parser.parseFromString(doctype + body, "application/xml").documentElement;
    const root = parse('<root title="&ouml;">&NotEqualTilde;</root>');
    return [
      root.localName,
      root.getAttribute("title"),
      root.localName === "root" ? root.textContent : null,
      parse("<root>&oumlExtra;</root>").localName,
      parse("<root>&constructor;</root>").localName,
    ];
  });
}
