/** Events a Host room can accept from an injected agent. This contract carries
 * the room projection without depending on a native CLI protocol. */
export type RoomAgentEvent =
  | { type: "text"; text: string }
  /** Host observation only. Neither model output nor a turn boundary. */
  | { type: "status"; text: string }
  // `id` is claude's tool_use block id — threaded through so tool_result can be
  // paired back to its start by id (not the fragile "seal the last open tool"
  // heuristic, which breaks when a turn runs tools in parallel). Optional: old
  // transcripts and malformed lines may lack it.
  // `input` is the FULL tool_use args (e.g. a sub-agent's multi-paragraph
  // `prompt`). `summary` is a lossy one-field preview for compact lists; `input`
  // is what the tool card expands to so the real parameters are visible.
  | { type: "tool"; id?: string; tool: string; summary: string; input?: Record<string, unknown> }
  // `detail` is the full public result, kept before `summary` was shortened.
  | {
      type: "tool_result";
      id?: string;
      summary: string;
      isError: boolean;
      detail?: import("./room-item-detail.js").RoomToolDetailInput;
    }
  | { type: "turn_end"; reason: string }
  | { type: "error"; error: string }
  | { type: "error"; error: string; reason: "thread_occupied"; diagnostic: string }
  | { type: "exit"; code: number | null; signal: string | null }
  | {
      type: "approval_request";
      requestId: string;
      toolName: string;
      displayName?: string;
      input: unknown;
      description?: string;
    };
