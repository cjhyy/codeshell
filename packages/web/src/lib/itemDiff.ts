export type RoomDiffLine = { kind: "add" | "del" | "hunk" | "meta" | "ctx"; text: string };

/**
 * Classify a loaded diff body for display. `content` bodies (a whole added or
 * deleted file) are entirely additions or deletions. Line endings are kept out
 * of the text; a trailing break does not produce an empty extra line.
 */
export function roomDiffLines(
  text: string,
  file: { kind: "add" | "delete" | "update"; diffFormat?: "content" | "unified" },
): RoomDiffLine[] {
  const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.at(-1) === "") lines.pop();
  if (file.diffFormat !== "unified")
    return lines.map((line) => ({ kind: file.kind === "delete" ? "del" : "add", text: line }));
  let header = true;
  return lines.map((line) => {
    if (line.startsWith("@@")) {
      header = false;
      return { kind: "hunk", text: line };
    }
    if (header && (line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff ")))
      return { kind: "meta", text: line };
    if (line.startsWith("+")) return { kind: "add", text: line };
    if (line.startsWith("-")) return { kind: "del", text: line };
    return { kind: "ctx", text: line };
  });
}
