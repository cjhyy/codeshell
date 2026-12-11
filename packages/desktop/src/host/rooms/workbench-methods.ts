import { isRoomApprovalDecision, isValidRoomId } from "@cjhyy/code-shell-server/mobile-remote";
import type { ApprovalDecision } from "../../main/cc-room/approval-bridge.js";
import { parseHistoryRequest } from "../../main/cc-room/linked-session-ipc.js";
import { businessArguments, textArgument } from "../../main/desktop-host/business-read.js";
import type { HostRequestContext } from "../../main/desktop-host/authority.js";
import {
  InvalidParams,
  WorkerCommandError,
  type DesktopHostMethod,
} from "../../main/desktop-host/server.js";
import {
  roomWorkbenchKey,
  type RoomTranscriptTarget,
  type WorkbenchRoomCreate,
  type WorkbenchRoomEdits,
  type WorkbenchRoomReads,
} from "../../shared/workbench-rooms.js";
import type { hostedRooms } from "./service.js";

type Owner = Pick<ReturnType<typeof hostedRooms>, "workbench" | "history">;
type Params = Record<string, unknown>;
function roomId(params: Params): string {
  if (!isValidRoomId(params.roomId)) throw new InvalidParams("Invalid room id");
  return params.roomId;
}
function transcriptTarget(params: Params): RoomTranscriptTarget {
  const kind = params.kind;
  if (kind !== "claude-code" && kind !== "codex")
    throw new InvalidParams("Invalid linked session kind");
  return { sessionId: textArgument(params.sessionId), cwd: textArgument(params.cwd), kind };
}
function transcriptSource(value: unknown) {
  if (value === undefined) return undefined;
  const { jobId, sourceSessionId } = businessArguments(value, ["jobId", "sourceSessionId"]);
  return { jobId: textArgument(jobId), sourceSessionId: textArgument(sourceSessionId) };
}

export function workbenchRoomMethods(owner: () => Owner): [string, DesktopHostMethod][] {
  function route(
    name: keyof WorkbenchRoomReads | keyof WorkbenchRoomEdits,
    fields: string[],
    run: (rooms: Owner, params: Params, ctx: HostRequestContext) => Promise<unknown>,
  ): [string, DesktopHostMethod] {
    return [
      name,
      {
        async run(ctx, raw) {
          const params = businessArguments(raw ?? {}, fields);
          try {
            ctx.assertCurrent();
            const rooms = owner();
            const value = await run(rooms, params, ctx);
            ctx.assertCurrent();
            if (rooms !== owner()) throw Error("Room Host changed");
            return value;
          } catch (error) {
            ctx.assertCurrent();
            if (error instanceof InvalidParams) throw error;
            throw new WorkerCommandError({
              code: -32603,
              message: error instanceof Error ? error.message : "Room operation failed",
            });
          }
        },
      },
    ];
  }
  function action(rooms: Owner, ctx: HostRequestContext, call: Parameters<Owner["workbench"]>[0]) {
    return rooms.workbench(
      call,
      {
        id: ctx.identity.webContentsId,
        key: roomWorkbenchKey(ctx.identity),
        identity: ctx.identity,
        assertCurrent: ctx.assertCurrent,
      },
      ctx.documentSignal,
    );
  }
  return [
    route("rooms/list", [], (rooms, _params, context) => action(rooms, context, { op: "list" })),
    route("rooms/settings", ["roomId"], (rooms, params, context) =>
      action(rooms, context, { op: "settings", roomId: roomId(params) }),
    ),
    route("rooms/messages", ["roomId", "sinceSeq"], (rooms, params) => {
      if (params.sinceSeq !== undefined && typeof params.sinceSeq !== "number")
        throw new InvalidParams("Invalid room sequence");
      return rooms.history.getMessages(roomId(params), params.sinceSeq);
    }),
    route("rooms/historyPage", ["roomId", "request"], (rooms, params) => {
      const id = roomId(params);
      let request;
      try {
        request = parseHistoryRequest(params.request);
      } catch {
        throw new InvalidParams("Invalid room history request");
      }
      return rooms.history.getHistoryPage(id, request);
    }),
    route("rooms/create", ["cwd", "name", "kind", "permissionMode"], (rooms, params, context) =>
      action(rooms, context, {
        op: "create",
        input: { ...params, cwd: textArgument(params.cwd) } as WorkbenchRoomCreate,
      }),
    ),
    route("rooms/open", ["roomId"], (rooms, params, context) =>
      action(rooms, context, { op: "open", roomId: roomId(params) }),
    ),
    route("rooms/close", ["roomId"], (rooms, params, context) =>
      action(rooms, context, { op: "close", roomId: roomId(params) }),
    ),
    route("rooms/end", ["roomId"], (rooms, params, context) =>
      action(rooms, context, { op: "end", roomId: roomId(params) }),
    ),
    route("rooms/send", ["roomId", "text"], (rooms, params, context) => {
      if (typeof params.text !== "string" || params.text.length > 512 * 1024)
        throw new InvalidParams("Invalid room message");
      return action(rooms, context, { op: "send", roomId: roomId(params), text: params.text });
    }),
    route("rooms/respond", ["roomId", "requestId", "decision"], (rooms, params, context) => {
      if (!isRoomApprovalDecision(params.decision))
        throw new InvalidParams("Invalid room approval choice");
      return action(rooms, context, {
        op: "respond",
        roomId: roomId(params),
        requestId: textArgument(params.requestId),
        decision: params.decision as ApprovalDecision,
      });
    }),
    route(
      "rooms/openSession",
      ["sessionId", "cwd", "mode", "kind", "settings"],
      (rooms, params, context) => {
        const { kind, mode, settings } = params;
        if (kind !== undefined && kind !== "claude-code" && kind !== "codex")
          throw new InvalidParams("Invalid CLI kind");
        if (
          mode !== undefined &&
          mode !== "default" &&
          mode !== "acceptEdits" &&
          mode !== "bypassPermissions"
        )
          throw new InvalidParams("Invalid permission mode");
        return action(rooms, context, {
          op: "openSession",
          sessionId: textArgument(params.sessionId),
          cwd: textArgument(params.cwd),
          ...(mode ? { mode } : {}),
          kind,
          settings: settings as WorkbenchRoomEdits["rooms/openSession"]["input"]["settings"],
        });
      },
    ),
    route(
      "rooms/openLinkedSession",
      ["sessionId", "cwd", "kind", "source"],
      (rooms, params, context) =>
        action(rooms, context, {
          op: "linked",
          ...transcriptTarget(params),
          source: transcriptSource(params.source),
        }),
    ),
    route(
      "rooms/subscribeTranscript",
      ["roomId", "sessionId", "cwd", "kind", "limit", "recoverySource"],
      (rooms, params, context) => {
        const limit = params.limit;
        if (
          limit !== undefined &&
          (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
        )
          throw new InvalidParams("Invalid transcript history limit");
        return action(rooms, context, {
          op: "subscribe",
          roomId: roomId(params),
          ...transcriptTarget(params),
          limit,
          recoverySource: transcriptSource(params.recoverySource),
        });
      },
    ),
    route("rooms/unsubscribeTranscript", ["roomId"], (rooms, params, context) =>
      action(rooms, context, { op: "unsubscribe", roomId: roomId(params) }),
    ),
    route(
      "rooms/takeOverLinkedSession",
      ["roomId", "sessionId", "cwd", "kind"],
      (rooms, params, context) =>
        action(rooms, context, {
          op: "takeOver",
          roomId: roomId(params),
          ...transcriptTarget(params),
        }),
    ),
  ];
}
