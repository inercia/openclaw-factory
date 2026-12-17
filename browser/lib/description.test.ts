import { describe, expect, it } from "vitest";
import { descriptionHasMarkdown, renderDescription } from "./description.ts";

describe("ticket description presentation", () => {
  it("renders headings, lists, emphasis, links and code", () => {
    const source = "# Heading\n\n- **Bold** and *italic* with [link](https://example.com) and `inline`\n\n1. Ordered\n\n```js\nconst n = 1;\n```";
    const node = document.createElement("div");
    renderDescription(node, source);
    for (const selector of ["h1", "ul li", "ol li", "strong", "em", "a[href]", "code", "pre code"]) {
      expect(node.querySelector(selector), selector).not.toBeNull();
    }
    expect(node.querySelector("pre code")?.textContent).toBe("const n = 1;\n");
  });

  it("preserves plain text whitespace and replaces stale Markdown on updates", () => {
    const node = document.createElement("div");
    renderDescription(node, "# Old");
    const source = "First line\n  indented line\n\nLast line";
    expect(descriptionHasMarkdown(source)).toBe(false);
    renderDescription(node, source);
    expect(node.textContent).toBe(source);
    expect(node.childElementCount).toBe(0);
    expect(node.classList.contains("factory-description--markdown")).toBe(false);
  });

  it("never creates executable HTML or unsafe links", () => {
    const node = document.createElement("div");
    renderDescription(node, '# Safe\n\n<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n\n[bad](javascript:alert%281%29) [data](data:text/html,bad) [encoded](jav&#x61;script:alert) [good](/docs)');
    expect(node.querySelector("script,img,iframe,svg,[onerror]")).toBeNull();
    expect(Array.from(node.querySelectorAll("a[href]")).map((a) => a.getAttribute("href"))).toEqual(["/docs"]);
    expect(node.textContent).toContain("<script>");
  });
});
