import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
  ExternalRuntimeAttachment,
  startExternalRuntimeSession,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import type {
  RoomMeta,
  RoomTurnContext,
  RoomTurnInput,
} from "@cjhyy/code-shell-host/external-rooms";
import type { RoomJournalTurn } from "./room-journal.js";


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
  const root = resolve(workspace, ".code-shell", "attachments", "room-" + room.id);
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

/** Observe lifecycle and title signals. All content belongs to the Session journal. */
export function observeRoomTurn(context: RoomTurnContext, journal?: RoomJournalTurn) {
  let answer = "";
  let failed = false;
  let reason: string | undefined;
  return {
    observe(event: StreamEvent) {
      if (reason || context.signal.aborted) return;
      journal?.observe(event);
      if ("agentId" in event && event.agentId) return;
      switch (event.type) {
        case "text_delta":
          answer = (answer + event.text).slice(0, 2000);
          context.trace?.(event);
          break;
        case "tool_use_start":
        case "tool_result":
          answer = "";
          context.trace?.(event);
          break;
        case "error":
          failed = true;
          context.emit({ type: "error", error: event.error.slice(0, 600) });
          break;
        case "turn_complete":
          reason = event.reason;
          if (!failed && reason === "completed" && !event.completionKind)
            context.titleAnswer?.(answer || event.text || "");
          break;
      }
    },
    finish(): boolean {
      journal?.finish("replay_incomplete");
      context.emit({ type: "turn_end", reason: reason ?? "replay_incomplete" });
      return !reason || reason === "replay_incomplete";
    },
  };
}
