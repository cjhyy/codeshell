import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import type { PhoneTranslate } from "./phone-messages";
import { itemText, itemTitle } from "./work-turns";

export const searchKinds = ["all", "searchRequests", "searchReplies", "searchActions"] as const;
export type SearchKind = (typeof searchKinds)[number];

// Use the visible projection only. Finding text must not expand a turn, read a
// deferred result, or include reasoning and nested agent transcripts.
export function searchEntries(items: readonly SessionItem[], t: PhoneTranslate) {
  const rows = [];
  for (const item of items) {
    if (item.parentItemId) continue;
    let kind: SearchKind;
    switch (item.type) {
      case "userMessage":
        kind = "searchRequests";
        break;
      case "agentMessage":
        kind = "searchReplies";
        break;
      case "commandExecution":
      case "fileChange":
      case "fileRead":
      case "search":
      case "webSearch":
      case "toolCall":
      case "mcpToolCall":
        kind = "searchActions";
        break;
      default:
        continue;
    }
    const title = itemTitle(item, t);
    const text = itemText(item)?.trim() || ("toolName" in item ? item.toolName : undefined);
    if (!text) continue;
    rows.push({ id: item.itemId, title, text, kind });
  }
  return rows.reverse();
}

export function searchResults(
  rows: ReturnType<typeof searchEntries>,
  filter: SearchKind,
  query: string,
) {
  const needle = query.trim().toLowerCase();
  return rows.flatMap((row) => {
    if (filter !== "all" && row.kind !== filter) return [];
    const index = row.text.toLowerCase().indexOf(needle);
    if (index < 0 && !row.title.toLowerCase().includes(needle)) return [];
    return [{ ...row, index, length: needle.length }];
  });
}
