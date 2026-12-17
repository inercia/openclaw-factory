import { marked, Renderer, type Token } from "marked";

const allowedTags = new Set([
  "P", "BR", "HR", "H1", "H2", "H3", "H4", "H5", "H6",
  "UL", "OL", "LI", "STRONG", "EM", "DEL", "BLOCKQUOTE", "PRE", "CODE",
  "A", "TABLE", "THEAD", "TBODY", "TR", "TH", "TD",
]);

/** Parse once for detection; prose-only descriptions retain their exact whitespace. */
export function descriptionHasMarkdown(source: string): boolean {
  const visit = (tokens: Token[]): boolean =>
    tokens.some((token) => {
      if (!["space", "paragraph", "text", "escape"].includes(token.type)) return true;
      return "tokens" in token && Array.isArray(token.tokens) && visit(token.tokens);
    });
  return visit(marked.lexer(source));
}

/** Copy only semantic Markdown elements and explicitly safe link attributes. */
export function renderDescription(container: HTMLElement, source: string): void {
  const markdown = descriptionHasMarkdown(source);
  container.classList.toggle("factory-description--markdown", markdown);
  if (!markdown) {
    container.textContent = source;
    return;
  }
  const template = document.createElement("template");
  const renderer = new Renderer();
  renderer.html = ({ text }) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  template.innerHTML = marked.parse(source, { async: false, renderer });
  const copy = (node: Node): Node => {
    if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.textContent ?? "");
    const result = document.createDocumentFragment();
    if (!(node instanceof HTMLElement) || !allowedTags.has(node.tagName)) {
      result.textContent = node.textContent;
      return result;
    }
    const element = document.createElement(node.tagName.toLowerCase());
    if (node.tagName === "A") {
      const href = node.getAttribute("href") ?? "";
      // Absolute web/mail links and relative URLs only; reject controls and obfuscated schemes.
      if (!/[\u0000-\u0020\u007f]/.test(href) &&
          (/^(https?:|mailto:)/i.test(href) || !/^[^/?#]*:/.test(href))) {
        element.setAttribute("href", href);
        element.setAttribute("rel", "noopener noreferrer");
      }
    }
    for (const child of node.childNodes) element.append(copy(child));
    return element;
  };
  container.replaceChildren(...Array.from(template.content.childNodes, copy));
}
