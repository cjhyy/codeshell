import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
  ExternalRuntimeAttachment,
  startExternalRuntimeSession,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import type {
  RoomAgentEvent,
  RoomMeta,
  RoomTurnContext,
  RoomTurnInput,
} from "@cjhyy/code-shell-host/external-rooms";
import type { RoomJournalTurn } from "./room-journal.js";

type ToolResult = Extract<StreamEvent, { type: "tool_result" }>["result"];

/**
 * A Host lease on one room's provider connection: launch options resolved by
 * the Host, a currency check for every input and approval, and its release.
 * Both built-in room runtimes share this shape.
 */
export type ExternalRoomLaunch<Options, Extra = object> = (
  room: Readonly<RoomMeta>,
  signal: AbortSignal,
) => Promise<
  {
    options: Options;
    assertCurrent(): void;
    release(): void | Promise<void>;
  } & Extra
>;

/** Injected in tests; production uses `startExternalRuntimeSession`. */
export type StartRoomSession = typeof startExternalRuntimeSession;

/** Only files staged for this room inside its workspace may reach the provider. */
export async function roomInputAttachments(
  room: RoomMeta,
  input: RoomTurnInput,
): Promise<ExternalRuntimeAttachment[]> {
  if (!input.attachments.length) return [];
  const workspace = await realpath(room.cwd);
  const root = resolve(workspace, ".code-shell", "attachments", room.id);
  return Promise.all(
    input.attachments.map(async (file) => {
      const destination = resolve(workspace, file.relPath ?? file.path);
      const offset = relative(root, destination);
      if (
        !offset ||
        isAbsolute(offset) ||
        offset === ".." ||
        offset.startsWith(".." + sep) ||
        (await realpath(destination)) !== destination ||
        !(await lstat(destination)).isFile()
      ) {
        throw new Error("房间附件不属于当前工作区和输入。");
      }
      return { path: destination, kind: file.kind, mime: file.mime };
    }),
  );
}

/**
 * Project one provider turn's stream into room events, in order, through the
 * attempt's scoped sink. Sub-agent events and hidden tool items stay out.
 */
export function sessionRoomOutput(
  context: RoomTurnContext,
  toolResult: (result: ToolResult) => Extract<RoomAgentEvent, { type: "tool_result" }>,
  journal?: RoomJournalTurn,
) {
  let text = "";
  let answer = "";
  let failed = false;
  let reason: string | undefined;
  const flush = () => {
    if (text) context.emit({ type: "text", text });
    text = "";
  };
  return {
    observe(event: StreamEvent) {
      // The Session journal first, with everything: the room view lowers below.
      journal?.observe(event);
      if (reason || ("agentId" in event && event.agentId)) return;
      switch (event.type) {
        case "text_delta":
          answer = (answer + event.text).slice(0, 2000);
          text = (text + event.text).slice(0, 128 * 1024);
          break;
        case "tool_use_start":
          answer = "";
          if (event.toolCall.uiVisibility === "hidden") break;
          flush();
          context.emit({
            type: "tool",
            id: event.toolCall.id,
            tool: event.toolCall.toolName,
            summary: event.toolCall.toolName,
            input: event.toolCall.args,
          });
          break;
        case "tool_result": {
          answer = "";
          if (event.result.uiVisibility === "hidden") break;
          flush();
          context.emit(toolResult(event.result));
          break;
        }
        case "error":
          failed = true;
          flush();
          context.emit({ type: "error", error: event.error.slice(0, 600) });
          break;
        case "turn_complete":
          flush();
          reason = event.reason;
          if (!failed && reason === "completed" && !event.completionKind)
            context.titleAnswer?.(answer || event.text || "");
          break;
      }
    },
    /** Publish the reply before the Host's observation, leaving the turn open. */
    notice(message: string) {
      if (reason !== undefined) return;
      flush();
      context.emit({ type: "status", text: message });
    },
    /** The provider has reported its terminal for this turn. */
    get terminal(): boolean {
      return reason !== undefined;
    },
    finish(): boolean {
      flush();
      journal?.finish("replay_incomplete");
      context.emit({ type: "turn_end", reason: reason ?? "replay_incomplete" });
      return !reason || reason === "replay_incomplete";
    },
  };
}
