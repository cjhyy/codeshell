/** Only for short, plain-text surfaces. Keep code, identifiers and drafts
 * literal. Full replies always use the original, complete Markdown. */
function plainReply(text: string): string {
  if (text.includes("```") || text.includes("~~~")) return text;
  return text
    .split("\n")
    .map((line) => {
      if (line.includes("`")) return line;
      return line
        .replace(/^#{1,6}[ \t]+/, "")
        .replace(/^(\s*)[-*+][ \t]+/, "$1• ")
        .replace(/\*\*([^*]+)\*\*/g, "$1");
    })
    .join("\n");
}

export function chatReplyExcerpt(text: string) {
  const head = text.slice(0, 160).replace(/[\ud800-\udbff]$/, "");
  return plainReply(head).replace(/\s+/g, " ").trim() || undefined;
}

/** Shorten only the chat preview. Split on code points so a boundary
 * cannot leave half an emoji. The original field remains the copy source. */
export function teamMessagePreview(text: string, report: boolean): string | undefined {
  const limit = report ? 420 : 200;
  const head = Array.from(text.slice(0, 2 * limit))
    .slice(0, limit)
    .join("")
    .split("\n")
    .slice(0, report ? 6 : 3)
    .join("\n");
  if (head.length === text.length) return;
  return (report ? plainReply(head) : head).trimEnd() + "…";
}

/** No status inference from translated text. These actions already have native receipts. */
export function teamCoordinationLabel(
  kind: NonNullable<import("@cjhyy/code-shell-core/session-v2").Exchange["coordination"]>,
  translate: (zh: string, en: string) => string,
) {
  const labels = {
    ask: ["内部求助", "Internal question"], report: ["进展", "Progress"],
    answer: ["团长答复", "Lead reply"], edit: ["更新派单", "Task updated"],
    withdraw: ["撤回派单", "Task withdrawn"], invite: ["邀请并派单", "Invited and assigned"],
  } as const;
  const [zh, en] = labels[kind];
  return translate(zh, en);
}
