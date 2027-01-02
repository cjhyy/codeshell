import { isRoomApprovalDecision, isValidRoomId } from "@cjhyy/code-shell-host/external-rooms";
import type { ApprovalDecision } from "../../main/cc-room/approval-bridge.js";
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

type Owner = Pick<ReturnType<typeof hostedRooms>, "workbench">;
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
    ...(["rooms/send", "rooms/checkInput"] as const).map((name) =>
      route(name, ["roomId", "text", "inputId"], (rooms, params, context) => {
        const { text, inputId } = params;
        if (typeof text !== "string" || !text.trim() || text.length > 512 * 1024)
          throw new InvalidParams("Invalid room message");
        if (typeof inputId !== "string" || !/^[\w:.-]{1,200}$/.test(inputId))
          throw new InvalidParams("Invalid room message id");
        return action(rooms, context, {
          op: name === "rooms/send" ? "send" : "checkInput",
          roomId: roomId(params),
          text,
          inputId,
        });
      }),
    ),
    route("rooms/queue", ["roomId"], (rooms, params, context) =>
      action(rooms, context, { op: "queue", roomId: roomId(params) }),
    ),
    route("rooms/queueAction", ["roomId", "action"], (rooms, params, context) => {
      const { kind, entryId } = businessArguments(params.action, ["kind", "entryId"]);
      if (kind !== "resume" && kind !== "cancel" && kind !== "retry")
        throw new InvalidParams("Invalid room queue action");
      return action(rooms, context, {
        op: "queueAction",
        roomId: roomId(params),
        action: kind === "resume" ? { kind } : { kind, entryId: textArgument(entryId) },
      });
    }),
    route("rooms/stopTurn", ["roomId"], (rooms, params, context) =>
      action(rooms, context, { op: "stopTurn", roomId: roomId(params) }),
    ),
    route("rooms/approval", ["roomId", "requestId", "turnId"], (rooms, params, context) =>
      action(rooms, context, {
        op: "approval",
        roomId: roomId(params),
        requestId: textArgument(params.requestId),
        turnId: textArgument(params.turnId),
      }),
    ),
    route(
      "rooms/respond",
      ["roomId", "turnId", "requestId", "decision"],
      (rooms, params, context) => {
        if (!isRoomApprovalDecision(params.decision))
          throw new InvalidParams("Invalid room approval choice");
        return action(rooms, context, {
          op: "respond",
          turnId: textArgument(params.turnId),
          roomId: roomId(params),
          requestId: textArgument(params.requestId),
          decision: params.decision as ApprovalDecision,
        });
      },
    ),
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
