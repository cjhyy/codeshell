import {
  parseCodexFileChanges,
  type CodexFileChangeDetail,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { RoomAgentEvent } from "@cjhyy/code-shell-host/external-rooms";

/** Room list previews stay short; the full body is kept as the item's detail. */
export const ROOM_TOOL_SUMMARY_CHARS = 400;

type ToolResult = Extract<StreamEvent, { type: "tool_result" }>["result"];
type RoomToolResult = Extract<RoomAgentEvent, { type: "tool_result" }>;

/** Cut to `max` UTF-16 units without leaving half of a surrogate pair. */
export function previewText(text: string, max = ROOM_TOOL_SUMMARY_CHARS): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

function fileSummary(files: CodexFileChangeDetail[]): string {
  const label = { add: "新增", delete: "删除", update: "修改" } as const;
  const names = files.map((file) => {
    const path = file.movePath ? `${file.path} → ${file.movePath}` : file.path;
    return `${label[file.kind]} ${path} (+${file.added} −${file.removed})`;
  });
  return `改动 ${files.length} 个文件：${names.join("，")}`;
}

/**
 * Project one Codex tool result for a room. The public body (display text,
 * else the raw result or error) and, for a `fileChange` item, each file's
 * actual diff go into `detail` before the summary is shortened. Hidden results
 * are dropped by the caller; sensitive ones without a public display field
 * keep only a placeholder.
 */
export function codexRoomToolResult(result: ToolResult): RoomToolResult {
  return roomToolResult(result, true);
}

/**
 * Project one Claude Code tool result for a room by the same public/hidden
 * rules. Claude reports no structured file changes, so its body is the text.
 */
export function claudeRoomToolResult(result: ToolResult): RoomToolResult {
  return roomToolResult(result, false);
}

function roomToolResult(result: ToolResult, codexFiles: boolean): RoomToolResult {
  const isError = result.isError === true;
  const override = result.displayResult ?? result.transcriptResult;
  // A sensitive body is shown only through its public display fields.
  if (result.sensitive && override === undefined)
    return {
      type: "tool_result",
      id: result.id,
      summary: "结果已隐藏",
      isError,
      detail: { withheld: true },
    };
  const text = override ?? result.result ?? result.error ?? "";
  // A tool-provided display override is what may be shown; never look past it.
  const files =
    codexFiles && override === undefined && result.toolName === "fileChange"
      ? parseCodexFileChanges(result.result)
      : undefined;
  if (files?.length) {
    const prefix = isError && result.error ? `${result.error} · ` : "";
    return {
      type: "tool_result",
      id: result.id,
      summary: previewText(prefix + fileSummary(files)),
      isError,
      detail: {
        ...(isError && result.error ? { text: result.error } : {}),
        files: files.map(({ path, kind, movePath, diff, diffFormat, added, removed }) => ({
          path,
          kind,
          ...(movePath ? { movePath } : {}),
          ...(diff !== undefined ? { diff } : {}),
          ...(diffFormat ? { diffFormat } : {}),
          added,
          removed,
        })),
      },
    };
  }
  return {
    type: "tool_result",
    id: result.id,
    summary: previewText(text),
    isError,
    detail: { text },
  };
}
