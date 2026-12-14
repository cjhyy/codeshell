/**
 * Codex app-server `fileChange` items → displayable per-file changes.
 *
 * `item/completed` for a `fileChange` item carries `changes: FileUpdateChange[]`
 * (`{ path, kind: { type: "add" | "delete" | "update", move_path? }, diff }`).
 * The event translator serializes that array verbatim as the tool result; this
 * parser recovers it without guessing. For `add` / `delete` the app-server's
 * `diff` is the file content, for `update` a unified diff. A change without a
 * string `diff` is listed with its path and kind only — never reconstructed
 * from the current working tree.
 */

export type CodexFileChangeKind = "add" | "delete" | "update";

export interface CodexFileChangeDetail {
  path: string;
  kind: CodexFileChangeKind;
  movePath?: string;
  /** Exactly as the app-server sent it; absent when it sent none. */
  diff?: string;
  /** `content` for add/delete (whole file body), `unified` for update. */
  diffFormat?: "content" | "unified";
  added: number;
  removed: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function kindOf(value: unknown): { kind: CodexFileChangeKind; movePath?: string } | undefined {
  // Generated bindings use a tagged object; older builds sent the bare tag.
  const tagged = record(value);
  const type = typeof value === "string" ? value : tagged?.type;
  if (type !== "add" && type !== "delete" && type !== "update") return undefined;
  const move = tagged?.move_path ?? tagged?.movePath;
  return { kind: type, ...(typeof move === "string" && move ? { movePath: move } : {}) };
}

function contentLines(text: string): number {
  if (!text) return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

/** Count changed lines of a unified diff, excluding its `---` / `+++` file headers. */
export function countUnifiedDiff(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  let header = true;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) {
      header = false;
      continue;
    }
    if (header && (line.startsWith("+++") || line.startsWith("---"))) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

/**
 * Parse a `fileChange` tool result. Returns undefined when the value is not a
 * well-formed change list, so callers keep the result as plain text instead.
 */
export function parseCodexFileChanges(result: unknown): CodexFileChangeDetail[] | undefined {
  let value = result;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(value)) return undefined;
  const changes: CodexFileChangeDetail[] = [];
  for (const entry of value) {
    const change = record(entry);
    const kind = kindOf(change?.kind);
    if (!change || !kind || typeof change.path !== "string" || !change.path) return undefined;
    const diff = typeof change.diff === "string" ? change.diff : undefined;
    const counts =
      diff === undefined
        ? { added: 0, removed: 0 }
        : kind.kind === "update"
          ? countUnifiedDiff(diff)
          : kind.kind === "add"
            ? { added: contentLines(diff), removed: 0 }
            : { added: 0, removed: contentLines(diff) };
    changes.push({
      path: change.path,
      ...kind,
      ...(diff !== undefined
        ? { diff, diffFormat: kind.kind === "update" ? "unified" : "content" }
        : {}),
      ...counts,
    });
  }
  return changes;
}
