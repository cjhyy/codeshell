import { join } from "node:path";
import { CC_COST_GUARD_PROMPT } from "@cjhyy/code-shell-capability-coding/orchestration";
import {
  assertRoomProcessAvailable,
  roomProcessLauncher,
  RoomManager,
  RoomStateChangedError,
  type CodexThreadWriter,
  type RoomMeta,
} from "@cjhyy/code-shell-host/external-rooms";
import type { MobileServerEvent, RoomPublic } from "@cjhyy/code-shell-core";
import { claudeProcessOwner } from "../composition/claude-session-writer.js";
import { publishRoomEnded } from "./lifecycle.js";
import { CodexSessionRoomAgent, type CodexRoomLaunch } from "./codex-session-agent.js";
import { ClaudeSessionRoomAgent, type ClaudeRoomLaunch } from "./claude-session-agent.js";
import type { RoomSessionJournal } from "./room-journal.js";
import { roomApprovalBridge } from "./room-approvals.js";
import { assertExternalSessionIdle } from "../../main/cc-room/background-work-ipc.js";
import { resolveLinkedSessionFromDisk } from "../../main/cc-room/linked-session-resolver.js";
import { RoomTranscriptTracker } from "../../main/cc-room/transcript-tracker.js";
import { createRoomModeAuthority } from "./mode.js";

type AgentFactory = ConstructorParameters<typeof RoomManager>[0]["createAgent"];
type ModeSources = Pick<
  Parameters<typeof createRoomModeAuthority>[0],
  "confirm" | "externalRuntimeModels"
>;
export type RoomRuntimeEvent =
  | Extract<
      MobileServerEvent,
      {
        type: "session-v2/rooms/list/ok" | "session-v2/rooms/closed" | "session-v2/rooms/cli/approvalRequest" | "session-v2/rooms/cli/approvalResolved";
      }
    >
  | { type: "room.changed"; room: RoomPublic };

export function createOwnedRooms(
  options: ModeSources & {
    ready?(): Promise<void>;
    directory: string;
    sessions: string;
    emit(event: RoomRuntimeEvent): void;
    createAgent?: (
      room: RoomMeta,
      emit: Parameters<AgentFactory>[1],
      confirmThread: (id: string) => void,
      journal: RoomSessionJournal | undefined,
    ) => ReturnType<AgentFactory>;
    beforeTurn?: ConstructorParameters<typeof RoomManager>[0]["beforeTurn"];
    onRoomCreated?: ConstructorParameters<typeof RoomManager>[0]["onRoomCreated"];
    onTurnAccepted?: ConstructorParameters<typeof RoomManager>[0]["onTurnAccepted"];
    codexRoomLaunch?: CodexRoomLaunch;
    claudeRoomLaunch?: ClaudeRoomLaunch;
    codexThreadWriter?: (room?: { directory: string; identities: string[] }) => CodexThreadWriter;
    decisions?: import("@cjhyy/code-shell-host/session-v2").SessionLiveDecisions;
    /** The room Session writer. */
    journal?: (roomId: string) => RoomSessionJournal;
  },
) {
  const { emit } = options;
  const { approvals, pendingApproval } = roomApprovalBridge(options);
  const processDirectory = join(options.directory, "room-processes");
  const ownerKeys = (room: Readonly<RoomMeta>) => [
    "room:" + room.id,
    ...(room.claudeSessionId ? [JSON.stringify([room.kind, room.claudeSessionId])] : []),
  ];
  // Probe managed owners only. A clear result never reserves or starts a writer.
  function checkWriter(room: Readonly<RoomMeta>) {
    const thread = room.claudeSessionId;
    if (thread) assertExternalSessionIdle(thread, room.kind);
    if (thread && room.kind === "codex" && options.codexRoomLaunch) {
      if (manager.hasConnectedThread(room.id, thread)) return;
    } else if (manager.isOpen(room.id)) return;
    assertRoomProcessAvailable(processDirectory, ownerKeys(room));
    if (thread && room.kind === "codex")
      options.codexThreadWriter?.().assertAvailable?.(thread, { cwd: room.cwd });
  }
  const createAgent: AgentFactory = (room, onEvent) => {
    const createWriter = options.codexThreadWriter;
    const sharedRoomClaim = "codex-room:" + room.id;
    if (room.kind === "codex" && options.codexRoomLaunch)
      return new CodexSessionRoomAgent(
        room,
        options.codexRoomLaunch,
        approvals,
        onEvent,
        createWriter &&
          (() =>
            createWriter({
              directory: processDirectory,
              identities: [sharedRoomClaim],
            })),
        undefined,
        options.journal?.(room.id),
      );

    const currentRoom = (thread?: string) => {
      const target = manager.getRoom(room.id);
      if (
        !target ||
        target.kind !== room.kind ||
        target.cwd !== room.cwd ||
        (target.kind === "codex" && target.claudeSessionId !== thread)
      )
        throw new RoomStateChangedError();
      return target;
    };
    const launch = roomProcessLauncher;
    if (room.kind === "claude-code" && options.claudeRoomLaunch)
      return new ClaudeSessionRoomAgent(
        room,
        options.claudeRoomLaunch,
        // A first confirmed session id is saved by the room with its accepted input.
        claudeProcessOwner(
          processDirectory,
          {
            id: room.id,
            currentId: () => currentRoom().claudeSessionId,
          },
          { launch },
        ),
        approvals,
        onEvent,
        undefined,
        options.journal?.(room.id),
      );
    throw Error("Room runtime unavailable");
  };
  const manager: RoomManager = new RoomManager({
    rootDir: join(options.directory, "rooms"),
    beforeTurn: options.beforeTurn,
    onRoomCreated: options.onRoomCreated,
    onTurnAccepted: options.onTurnAccepted,
    modelTracing: {
      storageDir: join(options.sessions, ".model-traces"),
      parameters: (room) =>
        room.kind === "codex" ? {} : { appendSystemPrompt: CC_COST_GUARD_PROMPT },
    },
    resolveLinkedSession: resolveLinkedSessionFromDisk,
    assertExternalSessionAvailable: assertExternalSessionIdle,
    assertRoomWriterAvailable: (room) =>
      assertRoomProcessAvailable(processDirectory, ownerKeys(room)),
    authorizeStart: (room) => {
      modes.authorizeStart(room);
      transcripts.endRoom(room.id);
    },
    onRoomClosed: (roomId) => {
      transcripts.endRoom(roomId);
      modes.revoke(roomId);
    },
    onRoomStateChanged: (roomId) => changed(roomId),
    createAgent: options.createAgent
      ? (room, emit) =>
          options.createAgent!(
            room,
            emit,
            (id) => manager.setRoomSessionId(room.id, id),
            options.journal?.(room.id),
          )
      : createAgent,
    onApprovalRequest: (roomId, event) => {
      const { toolName, displayName, input, description, askUser } = event;
      void approvals
        .request(roomId, event.requestId, { toolName, displayName, input, description, askUser })
        .then((decision) => manager.respondApproval(roomId, event.requestId, decision));
    },
    onRoomEnded: (roomId) =>
      publishRoomEnded({ approvals, transcripts, remote: { broadcast: emit } }, roomId),
  });
  const modes = createRoomModeAuthority({
    ...options,
    roomManager: manager,
    approvalBridge: approvals,
  });
  const transcripts = new RoomTranscriptTracker({
    checkpointDir: join(options.directory, "session-transcript-checkpoints"),
    write: (id, events) => options.journal!(id).recordTranscript(events),
    onFailure: (id, reason) => console.warn("[Rooms] transcript stopped", id, reason),
  });
  async function opened(roomId: string, status: string) {
    const revision = manager.roomRevision(roomId);
    await options.ready?.();
    if (!options.journal || (status !== "idle" && status !== "observing")) return;
    const room = manager.getRoom(roomId);
    if (
      !room?.claudeSessionId ||
      manager.isOpen(roomId) ||
      revision !== manager.roomRevision(roomId)
    )
      return;
    transcripts.start({ roomId, cwd: room.cwd, kind: room.kind, sessionId: room.claudeSessionId });
  }
  function publicRoom(room: RoomMeta): RoomPublic {
    return {
      ...room,
      modelKey: room.modelKey ?? null,
      open: manager.isOpen(room.id),
      observing: room.linkedSessionMode === "observe-only",
      ...(room.claudeSessionId ? { sessionId: room.claudeSessionId } : {}),
    };
  }
  function changed(id: string) {
    emit({ type: "session-v2/rooms/list/ok", rooms: manager.listRooms().map(publicRoom) });
    const room = manager.getRoom(id);
    if (room) emit({ type: "room.changed", room: publicRoom(room) });
  }
  return {
    manager,
    modes,
    approvals,
    pendingApproval,
    transcripts,
    publicRoom,
    changed,
    opened,
    checkWriter,
  };
}
