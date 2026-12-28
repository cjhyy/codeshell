// Skip a rejected label in one step. Starting a fresh search from every
// opening bracket repeatedly scans the same unfinished model output.
function copyLinks(text: string, images: boolean): string {
  const marker = images ? "![" : "[";
  const parts: string[] = [];
  let start = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf(marker, cursor);
    if (open < 0) break;
    const labelStart = open + marker.length;
    const close = text.indexOf("]", labelStart);
    if (close < 0) break;
    cursor = close + 1;
    if (text[cursor] !== "(" || (!images && close === labelStart)) continue;
    const end = text.indexOf(")", cursor + 1);
    if (end < 0) break;
    if (!images && end === cursor + 1) continue;
    const label = text.slice(labelStart, close);
    const url = text.slice(cursor + 1, end);
    parts.push(text.slice(start, open), label);
    if (!images && url !== label) parts.push(" (", url, ")");
    cursor = start = end + 1;
  }
  parts.push(text.slice(start));
  return parts.join("");
}

/**
 * Best-effort markdown-to-plain text conversion for the message copy
 * button. Not a full parser — just strips the markers users don't
 * want to paste into Slack / docs / commit messages.
 *
 * Order matters: fenced code blocks and inline code first (we keep
 * their content verbatim, only drop the backticks), then links / images,
 * then inline emphasis / headings / lists / blockquotes.
 */
export function stripMarkdownToPlain(input: string): string {
  // Reserve a pair of NULs for a literal NUL. Indexed placeholders always
  // contain at least one digit, even when the user copied the marker itself.
  let s = input.replaceAll("\0", "\0\0");

  // Code is copied verbatim: park fenced bodies and inline code behind
  // placeholders so the prose passes below never see them, and restore last.
  const code: string[] = [];
  const park = (text: string): string =>
    `\u0000${code.push(text.replaceAll("\0\0", "\0")) - 1}\u0000`;

  // Fenced code blocks ```lang\n...\n``` — keep body, drop fences.
  s = s.replace(/```([\s\S]*?)```/g, (_, body: string) =>
    park(body.replace(/^[\w-]*\n?/, "").replace(/\n$/, "")),
  );

  // Inline code: `x` → x.
  s = s.replace(/`([^`]+)`/g, (_, text: string) => park(text));

  s = copyLinks(s, true);
  s = copyLinks(s, false);
  s = s.replace(/<((?:https?|file):[^>\s]+)>/g, "$1");

  // Headings: leading "# " up to 6.
  s = s.replace(/^#{1,6}\s+/gm, "");

  // Blockquotes: leading "> ".
  s = s.replace(/^>\s?/gm, "");

  // Unordered list markers ("- ", "* ", "+ ").
  s = s.replace(/^([ \t]*)[-*+][ \t]+/gm, "$1• ");

  // Ordered list markers ("1. ") kept as-is.

  // Bold/italic/strike — drop the markers, keep the content.
  // Order: longest run first so __x__ doesn't get eaten by _x_.
  s = s.replace(/(\*\*|__)(.+?)\1/g, "$2");
  s = s.replace(/(\*|_)(.+?)\1/g, "$2");
  s = s.replace(/~~(.+?)~~/g, "$1");

  // Horizontal rules.
  s = s.replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, "");

  // Collapse 3+ blank lines down to 2.
  s = s.replace(/\n{3,}/g, "\n\n");

  s = s.replace(/\u0000(\d*)\u0000/g, (_, index: string) =>
    index ? (code[Number(index)] ?? "") : "\0",
  );

  return s.trim();
}
