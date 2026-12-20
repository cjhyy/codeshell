import { join } from "node:path";
import { CC_COST_GUARD_PROMPT } from "@cjhyy/code-shell-capability-coding/orchestration";
import {
  CodexRoomAgent,
  ResidentAgentProcess,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/legacy-rooms";
import {
  assertRoomProcessAvailable,
  roomProcessLauncher,
  roomProcessTransport,
  RoomManager,
  RoomStateChangedError,
  type CodexThreadWriter,
  type RoomMeta,
  type RoomProcessLauncher,
} from "@cjhyy/code-shell-host/external-rooms";
import type { MobileServerEvent, RoomPublic } from "@cjhyy/code-shell-core";
import { claudeProcessOwner } from "../composition/claude-session-writer.js";
import { publishRoomEnded } from "./lifecycle.js";
import { CodexSessionRoomAgent, type CodexRoomLaunch } from "./codex-session-agent.js";
import { ClaudeSessionRoomAgent, type ClaudeRoomLaunch } from "./claude-session-agent.js";
import type { RoomSessionJournal } from "./room-journal.js";
import { ApprovalBridge } from "../../main/cc-room/approval-bridge.js";
import { assertExternalSessionIdle } from "../../main/cc-room/background-work-ipc.js";
import { resolveLinkedSessionFromDisk } from "../../main/cc-room/linked-session-resolver.js";
import { RoomTranscriptTracker } from "../../main/cc-room/transcript-tracker.js";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models.js";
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
        type:
          | "room.message"
          | "room.list.ok"
          | "room.closed"
          | "ccRoom.approvalRequest"
          | "ccRoom.approvalResolved";
      }
    >
  | { type: "room.changed"; room: RoomPublic };

export function createOwnedRooms(
  options: ModeSources & {
    ready?(): Promise<void>;
    directory: string;
    sessions: string;
    emit(event: RoomRuntimeEvent): void;
    createAgent?: AgentFactory;
    beforeTurn?: ConstructorParameters<typeof RoomManager>[0]["beforeTurn"];
    onRoomCreated?: ConstructorParameters<typeof RoomManager>[0]["onRoomCreated"];
    onTurnAccepted?: ConstructorParameters<typeof RoomManager>[0]["onTurnAccepted"];
    codexRoomLaunch?: CodexRoomLaunch;
    /**
     * The production Claude Code room driver. Without it (tests and fixtures
     * only) a room keeps the previous resident stdio process.
     */
    claudeRoomLaunch?: ClaudeRoomLaunch;
    codexThreadWriter?: (room?: { directory: string; identities: string[] }) => CodexThreadWriter;
    launchRoomProcess?: (directory: string, owners: string[]) => RoomProcessLauncher;
    /** The room Session's output journal; without it only room messages are kept. */
    journal?: (roomId: string) => RoomSessionJournal;
  },
) {
  const { emit } = options;
  const approvals = new ApprovalBridge({
    onPush: (roomId, req) => emit({ type: "ccRoom.approvalRequest", roomId, req }),
    onResolve: (roomId, requestId, decision) =>
      emit({ type: "ccRoom.approvalResolved", roomId, requestId, decision }),
  });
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
        createWriter && (() => createWriter({
          directory: processDirectory, identities: [sharedRoomClaim],
        })),
        undefined,
        options.journal?.(room.id),
      );

    const currentRoom = (thread?: string) => {
      const target = manager.getRoom(room.id);
      if (
        !target || target.kind !== room.kind || target.cwd !== room.cwd ||
        (target.kind === "codex" && target.claudeSessionId !== thread)
      ) throw new RoomStateChangedError();
      return target;
    };
    const launch = options.launchRoomProcess ?? roomProcessLauncher;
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
    const process = roomProcessTransport((command, args, spawnOptions) => {
      const thread = args.at(-3) === "resume" ? args.at(-2) : undefined;
      return launch(processDirectory, ownerKeys(currentRoom(thread)))(command, args, spawnOptions);
    });
    const agentOptions = {
      process,
      cwd: room.cwd,
      permissionMode: room.permissionMode,
      model: parseExternalRuntimeModelKey(room.modelKey)?.model,
      onEvent,
    };
    return room.kind === "codex"
      ? new CodexRoomAgent({
          ...agentOptions,
          command: "codex",
          resumeThreadId: room.claudeSessionId,
          codexThreadWriter: createWriter && !options.launchRoomProcess ? () => {
            const writer = createWriter({
              directory: processDirectory,
              identities: ["room:" + room.id, sharedRoomClaim],
            });
            return {
              ...writer,
              launch(command, args, spawnOptions, thread) {
                assertRoomProcessAvailable(processDirectory, ownerKeys(currentRoom(thread)));
                return writer.launch(command, args, spawnOptions, thread);
              },
            };
          } : undefined,
          onThreadId: (id) => manager.setRoomSessionId(room.id, id),
        })
      : new ResidentAgentProcess({
          ...agentOptions,
          command: "claude",
          resumeSessionId: room.claudeSessionId,
          appendSystemPrompt: CC_COST_GUARD_PROMPT,
        });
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
    onRoomClosed: (roomId) => { transcripts.endRoom(roomId); modes.revoke(roomId); },
    onRoomStateChanged: (roomId) => changed(roomId),
    createAgent: options.createAgent ?? createAgent,
    onMessage: (roomId, msg) => emit({ type: "room.message", roomId, msg }),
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
    checkpointDir: join(options.directory,"session-transcript-checkpoints"),
    write: (id,events) => options.journal!(id).recordTranscript(events),
    onFailure: (id,reason) => console.warn("[Rooms] transcript stopped",id,reason),
  });
  async function opened(roomId:string,status:string) {
    const revision=manager.roomRevision(roomId);
    await options.ready?.();
    if (!options.journal || (status!=="idle" && status!=="observing"))return;
    const room=manager.getRoom(roomId);
    if (!room?.claudeSessionId || manager.isOpen(roomId) || revision!==manager.roomRevision(roomId))return;
    transcripts.start({roomId,cwd:room.cwd,kind:room.kind,sessionId:room.claudeSessionId});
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
    emit({ type: "room.list.ok", rooms: manager.listRooms().map(publicRoom) });
    const room = manager.getRoom(id);
    if (room) emit({ type: "room.changed", room: publicRoom(room) });
  }
  return { manager, modes, approvals, transcripts, publicRoom, changed, opened, checkWriter };
}
