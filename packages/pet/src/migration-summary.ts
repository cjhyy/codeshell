const MAX_MIGRATION_SUMMARY_CHARS = 4_000;
const header = "以下是此前各段对话的归档小结（旧 → 新）：";
const omission = "完整小结保存在咪咪日志中。此处仅列最近的内容。";

/** Build one bounded, chronological prompt excerpt from an oldest-first journal. */
export function buildMigrationSummary(
  entries: readonly { title: string; summary: string }[],
): string {
  if (!entries.length) return "";
  let length = header.length;
  for (const entry of entries) {
    length += 4 + entry.title.length + entry.summary.length; // Two newlines and 【】.
    if (length > MAX_MIGRATION_SUMMARY_CHARS) break;
  }
  const intro = length > MAX_MIGRATION_SUMMARY_CHARS ? header + "\n\n" + omission : header;
  let remaining = MAX_MIGRATION_SUMMARY_CHARS - intro.length;
  const lines: string[] = [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const { title, summary } = entries[index]!;
    const line = `【${title}】${summary}`;
    if (line.length + 2 > remaining) {
      // Even one legacy entry may exceed the entire budget. Keep a readable prefix.
      if (!lines.length)
        lines.push(line.slice(0, remaining - 3).replace(/[\uD800-\uDBFF]$/u, "") + "…");
      break;
    }
    lines.push(line);
    remaining -= line.length + 2;
  }
  return [intro, ...lines.reverse()].join("\n\n");
}
