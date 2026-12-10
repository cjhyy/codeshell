/**
 * Markdown for text the owner or a model wrote, so it renders as itself. A
 * report is also pasted as plain text, so only what Markdown would read as
 * syntax is escaped: `_` inside a word (a file or variable name), `#` and `>`
 * inside a line, `|`, `!` and `&` stay as they are. The day report and the
 * week report are both written with these.
 */

/** Characters Markdown reads as syntax anywhere in a line: code, emphasis, links, HTML, strikethrough. */
const MARKDOWN_INLINE = new Set(["\\", "`", "*", "[", "]", "<", "~"]);

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** Text inside a line. `_` inside a word, as in a file or variable name, never opens emphasis. */
export function focusMarkdownText(value: string): string {
  const chars = [...value];
  return chars
    .map((char, at) => {
      if (MARKDOWN_INLINE.has(char)) return `\\${char}`;
      const inWord =
        WORD_CHARACTER.test(chars[at - 1] ?? "") && WORD_CHARACTER.test(chars[at + 1] ?? "");
      return char === "_" && !inWord ? "\\_" : char;
    })
    .join("");
}

/** A heading's text. A heading drops a closing run of `#`, so a title ending in one keeps it as text. */
export function focusMarkdownHeading(value: string): string {
  const text = focusMarkdownText(value).trimEnd();
  let at = text.length;
  while (at > 0 && text.charAt(at - 1) === "#") at -= 1;
  const run = text.length - at;
  if (run === 0 || (at > 0 && text.charAt(at - 1) !== " ")) return text;
  return `${text.slice(0, at)}${"\\#".repeat(run)}`;
}

/** A paragraph's or a list item's text; one that would open a list, quote or heading keeps its marker as text. */
export function focusMarkdownParagraph(value: string): string {
  const text = focusMarkdownText(value);
  const first = text.charAt(0);
  if (first === "-" || first === "+" || first === "#" || first === ">") return `\\${text}`;
  const blank = (at: number) => at >= text.length || text.charAt(at) === " ";
  let digits = 0;
  while (text.charAt(digits) >= "0" && text.charAt(digits) <= "9") digits += 1;
  const marker = text.charAt(digits);
  return digits > 0 && (marker === "." || marker === ")") && blank(digits + 1)
    ? `${text.slice(0, digits)}\\${text.slice(digits)}`
    : text;
}
