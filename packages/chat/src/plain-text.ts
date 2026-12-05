import { Lexer, marked, type MarkedToken, type Token } from "marked";

/** Render GFM as message text. Code and literal punctuation never pass through a second parser. */
export function markdownToPlainText(source: string): string {
  try {
    const tokens = Lexer.lex(source, { gfm: true });
    // References can reuse a long destination many times. Keep the original document
    // (including its link definitions) if expansion would dwarf the delivered input.
    let linkLength = 0;
    marked.walkTokens(tokens, (token) => {
      if (token.type === "link" || token.type === "image") linkLength += token.href.length;
    });
    if (linkLength > Math.max(16_000, 4 * source.length)) return source;
    const rendered = renderTokens(tokens);
    return rendered.trim() ? rendered : source;
  } catch (error) {
    if (error instanceof RangeError) return source;
    throw error;
  }
}

function renderTokens(tokens: readonly Token[]): string {
  // This lexer has no custom extensions, so all tokens belong to the built-in union.
  return (tokens as readonly MarkedToken[]).map(renderToken).join("");
}

function renderToken(token: MarkedToken): string {
  const ending = token.raw.match(/\n+$/u)?.[0].slice(0, 3) ?? "";
  switch (token.type) {
    case "paragraph":
    case "heading":
    case "blockquote":
      return renderTokens(token.tokens).replace(/\n$/u, "") + ending;
    case "strong":
    case "em":
    case "del":
      return token.raw.includes("\n") ? token.raw : renderTokens(token.tokens);
    case "code":
      return token.text + ending;
    case "codespan":
    case "escape":
      return token.text;
    case "html":
      return token.raw;
    case "text":
      return token.tokens ? renderTokens(token.tokens) + ending : token.raw;
    case "image":
    case "link": {
      const label = renderTokens(token.tokens);
      if (!label || label === token.href || token.href === "mailto:" + label)
        return label || token.href;
      return label + " " + token.href;
    }
    case "list":
      return (
        token.items
          .map((item) => {
            const marker = token.ordered ? (item.raw.match(/^\s*(\d+[.)])/u)?.[1] ?? "1.") : "·";
            const content = renderTokens(item.tokens).replace(/\n$/u, "").replace(/\n/g, "\n  ");
            return marker + " " + content;
          })
          .join("\n") + ending
      );
    case "table":
      return (
        [token.header, ...token.rows]
          .map((row) => row.map((cell) => renderTokens(cell.tokens)).join("  "))
          .join("\n") + ending
      );
    case "space":
      return token.raw.replace(/\n{4,}/gu, "\n\n\n");
    case "br":
      return "\n";
    case "hr":
    case "def":
      return "";
    case "checkbox":
      return token.checked ? "[x] " : "[ ] ";
    case "list_item":
      return renderTokens(token.tokens);
  }
}
