// Chat formatting: numbered lists keep counting, and points under a number stay under it.
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../apps/desktop/src/components/Markdown";

const html = (text: string) => renderToStaticMarkup(createElement(Markdown as any, { text, children: text, source: text }));

describe("chat lists", () => {
  it("numbers go on after a blank line, and bullets nest under their number", () => {
    const h = html("1. One\n   - a\n   - b\n\n2. Two\n\n3. Three");
    expect(h.match(/<ol/g)).toHaveLength(1);
    expect(h).toContain("<li>One<ul><li>a</li><li>b</li></ul></li><li>Two</li><li>Three</li>");
  });
  it("starts at the number written, and unindented points belong to the number above", () => {
    expect(html("3. Three\n4. Four")).toContain('<ol start="3">');
    const h = html("1. One\n- a\n2. Two");
    expect(h).toContain("<li>One<ul><li>a</li></ul></li><li>Two</li>");
  });
  it("text after a list isn't swallowed, and wrapped lines and code stay in the item", () => {
    const h = html("- one\n  more\n  ```\n  x = 1\n  ```\n- two\n\nAfter");
    expect(h).toContain("one more");
    expect(h).toContain("<code>x = 1</code>");
    expect(h).toMatch(/<\/ul>.*After/s);
  });
  it("never hangs on odd input", () => {
    for (const t of ["-", "- ", "1.", "  - x\n- y\n    - z\n1. q\n   ```\nopen", "- a\n\n\n", "* a\n  1. b\n * c"]) expect(typeof html(t)).toBe("string");
  });
});
