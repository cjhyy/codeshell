import { randomUUID } from "node:crypto";
import { getProjectStore } from "../../packages/desktop/src/main/project-store.js";
import { ccRoomReads } from "../../packages/desktop/src/host/composition/cc-room-reads.js";
import { externalSessions } from "../../packages/desktop/src/host/composition/cc-room-history.js";
import { HostBusinessCalls } from "../../packages/desktop/src/host/composition/business-calls.js";
// Legacy CLI rooms: real authenticated transport, production Host room handlers,
// RoomManager, resident processes, approval bridge and disk transcript follower.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { encodeCwd } from "@cjhyy/code-shell-capability-coding/orchestration";
import {
  RemoteHostManager,
  TrustedDeviceStore,
  MobileUploadService,
} from "@cjhyy/code-shell-server/mobile-remote";
import { RoomManager, roomProcessTransport } from "@cjhyy/code-shell-host/external-rooms";
import {
  ResidentAgentProcess,
  CodexRoomAgent,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/legacy-rooms";
import { ApprovalBridge } from "../../packages/desktop/src/main/cc-room/approval-bridge.js";
import { roomLogs } from "../../packages/desktop/src/host/rooms/journal.fixture.js";
import { RoomTranscriptTracker } from "../../packages/desktop/src/main/cc-room/transcript-tracker.js";
import { resolveLinkedSessionFromDisk } from "../../packages/desktop/src/main/cc-room/linked-session-resolver.js";
import {
  requestRoomModeCard,
  RoomModeAuthority,
} from "../../packages/desktop/src/main/cc-room/room-mode-authority.js";
import { desktopRoomModeHostBoundary } from "../../packages/desktop/src/main/cc-room/room-mode-host-boundary.js";
import { publishRoomEnded } from "../../packages/desktop/src/host/rooms/lifecycle.js";
import {
  handleCcRoomEvent,
  type MobileCcRoomContext,
} from "../../packages/desktop/src/host/rooms/phone-cc-events.js";
import {
  handleRoomEvent,
  type MobileRoomContext,
} from "../../packages/desktop/src/host/rooms/phone-events.js";

const NativeWebSocket = globalThis.WebSocket;
type Kind = "claude-code" | "codex";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runLegacyLifecycle(root: string) {
  assert(globalThis[Symbol.for("codeshell.external-output.fixture-guard")]);
  process.env.CODESHELL_OUTPUT_LEGACY = "1";
  const cwd = join(root, "legacy-workspace");
  mkdirSync(cwd);
  const devices = new TrustedDeviceStore(join(root, "legacy-devices.json"));
  const device = devices.addDevice({
    name: "Legacy fixture phone",
    secretHash: "legacy-fixture-secret",
  });
  const uploads = new MobileUploadService({
    rootDir: join(root, "legacy-uploads"),
    cleanupIntervalMs: 0,
  });
  let context!: MobileRoomContext & MobileCcRoomContext;
  const routed: string[] = [];
  const remote = new RemoteHostManager({
    devices,
    uploads,
    async onClientEvent(event) {
      assert(remote.hasAuthenticatedViewer(event.viewerId!, event.deviceId!));
      routed.push(event.type);
      // The Host answers every room event (see host/rooms/phone.ts).
      if (event.type.startsWith("session-v2/rooms/cli/")) await handleCcRoomEvent(context, event);
      else if (event.type.startsWith("session-v2/rooms/")) await handleRoomEvent(context, event);
    },
  });
  const approvalBridge = new ApprovalBridge({
    onPush: (roomId, req) => remote.broadcast({ type: "session-v2/rooms/cli/approvalRequest", roomId, req }),
    onResolve: (roomId, requestId, decision) =>
      remote.broadcast({ type: "session-v2/rooms/cli/approvalResolved", roomId, requestId, decision }),
  });
  const roomManager = new RoomManager({
    rootDir: join(root, "legacy-rooms"),
    resolveLinkedSession: resolveLinkedSessionFromDisk,
    // Production Host start policy: a bypass process needs a live Host grant.
    authorizeStart: (room) => {
      roomModes.authorizeStart(room);
      transcripts.endRoom(room.id);
    },
    onRoomClosed: (roomId) => roomModes.revoke(roomId),
    createAgent: (room, onEvent) =>
      room.kind === "codex"
        ? new CodexRoomAgent({
            process: roomProcessTransport(),
            command: join(root, "bin/codex"),
            cwd: room.cwd,
            permissionMode: room.permissionMode,
            resumeThreadId: room.claudeSessionId,
            onEvent,
            onThreadId: (id) => roomManager.setRoomSessionId(room.id, id),
          })
        : new ResidentAgentProcess({
            process: roomProcessTransport(),
            command: join(root, "bin/claude"),
            cwd: room.cwd,
            permissionMode: room.permissionMode,
            resumeSessionId: room.claudeSessionId,
            onEvent,
          }),
    onApprovalRequest: (roomId, event) => {
      void approvalBridge
        .request(roomId, event.requestId, event)
        .then((decision) => roomManager.respondApproval(roomId, event.requestId, decision));
    },
    // Main's hook: every close/exit path reaches phones as room.closed.
    onRoomEnded: (roomId) =>
      publishRoomEnded({ approvals: approvalBridge, transcripts, remote }, roomId),
  });
  // Main's room permission-mode authority, wired as in Desktop Main except that
  // the fixture workspace is the only registered project and the phone card is
  // the only approval transport (no Desktop window exists here).
  const roomModes = new RoomModeAuthority({
    roomManager,
    ...desktopRoomModeHostBoundary({ paths: { registeredPaths: [cwd] } }),
    trustedClaudeWorkspaces: async () => [],
    requestApproval: (approval, _requester, signal) =>
      requestRoomModeCard(approvalBridge, approval, signal),
  });
  const logs = roomLogs(join(root, "sessions"));
  const transcripts = new RoomTranscriptTracker({
    checkpointDir: join(root, "room-checkpoints"),
    write: (id, events) => logs.journal(id).recordTranscript(events),
  });
  const turns: string[] = [];
  roomManager.setHostTurnHooks({
    onBoundary(id, reason) {
      if (reason !== "exit") turns.push(id);
    },
  });
  await getProjectStore().createFromPath(cwd);
  const reads = new HostBusinessCalls(
    ccRoomReads({
      externalSessions: async (input) => externalSessions(input),
    }).native,
  );
  context = {
    readCcRoom: (method: string, input: unknown) => reads.run(randomUUID(), method, input),
    remote,
    uploads,
    roomManager,
    approvalBridge,
    roomModes,
    broadcastRoomState: () =>
      remote.broadcast({
        type: "session-v2/rooms/list/ok",
        rooms: roomManager.listRooms().map((room: any) => context.roomToPublic(room)),
      }),
    opened: async (roomId: string, status: string) => {
      const room = roomManager.getRoom(roomId);
      if (room?.claudeSessionId && (status === "observing" || status === "idle"))
        transcripts.start({
          roomId,
          cwd: room.cwd,
          kind: room.kind,
          sessionId: room.claudeSessionId,
        });
    },
    roomToPublic: (room: any) => ({
      ...room,
      open: roomManager.isOpen(room.id),
      observing: room.linkedSessionMode === "observe-only",
    }),
    settleMobileUploadClaims: async (id: string, claims: any[], action: "release" | "finalize") => {
      for (const claim of claims) await uploads[action](id, claim.uploadId, claim.claimId);
    },
  } as unknown as MobileRoomContext & MobileCcRoomContext;
  const fileFor = (kind: Kind, id: string) =>
    kind === "claude-code"
      ? join(homedir(), ".claude/projects", encodeCwd(cwd), `${id}.jsonl`)
      : join(homedir(), ".codex/sessions/2026/10/29", `rollout-${id}.jsonl`);
  const transcriptLine = (kind: Kind, id: string, role: string, text: string) =>
    JSON.stringify(
      kind === "claude-code"
        ? {
            type: role,
            sessionId: id,
            cwd,
            message: { role, content: role === "assistant" ? [{ type: "text", text }] : text },
          }
        : {
            type: "response_item",
            payload: {
              type: "message",
              role,
              content: [{ type: role === "user" ? "input_text" : "output_text", text }],
            },
          },
    ) + "\n";
  for (const kind of ["claude-code", "codex"] as const) {
    for (let index = 0; index < 22; index++) {
      const id = `legacy-${kind}-${index}`;
      const file = fileFor(kind, id);
      mkdirSync(dirname(file), { recursive: true });
      let content =
        kind === "codex"
          ? JSON.stringify({ type: "session_meta", payload: { id, cwd } }) + "\n"
          : "";
      for (let turn = 0; turn < 12; turn++)
        content += transcriptLine(kind, id, turn % 2 ? "assistant" : "user", `saved-${turn}`);
      writeFileSync(file, content);
      const time = new Date(Date.now() - (index === 0 ? 30 * 24 * 60 * 60 * 1000 : index * 1000));
      utimesSync(file, time, time);
    }
  }
  let socket!: WebSocket;
  const events: any[] = [];
  const cases: string[] = [];
  let phase = "connect";
  const log = () => {
    try {
      return readFileSync(process.env.CODESHELL_OUTPUT_REQUEST_LOG!, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  const until = async (predicate: () => boolean) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await sleep(10);
    }
    throw new Error(
      "Legacy lifecycle deadline: " +
        JSON.stringify({
          phase,
          routed: routed.slice(-5),
          events: events
            .slice(-5)
            .map((event) => ({ type: event.type, message: event.message, status: event.status })),
        }),
    );
  };
  const send = (event: unknown) => socket.send(JSON.stringify(event));
  const ask = async (event: unknown, predicate: (event: any) => boolean) => {
    const offset = events.length;
    send(event);
    await until(() => events.slice(offset).some(predicate));
    return events.slice(offset).find(predicate);
  };
  const connect = async (port: number) => {
    socket = new NativeWebSocket(`ws://127.0.0.1:${port}/ws`);
    socket.addEventListener("message", (message) => events.push(JSON.parse(String(message.data))));
    await once(socket, "open");
    await ask(
      { type: "auth.device", deviceId: device.id, secretHash: "legacy-fixture-secret" },
      (event) => event.type === "auth.ok",
    );
  };
  let sequence = 0;
  const roomSend = async (roomId: string, text: string) => {
    const clientMessageId = `legacy-${++sequence}`;
    const reply = await ask(
      { type: "room.send", roomId, text, clientMessageId },
      (event) =>
        ["room.accepted", "room.error"].includes(event.type) &&
        event.clientMessageId === clientMessageId,
    );
    assert.equal(reply.type, "room.accepted", JSON.stringify(reply));
  };
  // Codex reports turn.completed before its exec child exits. A second send
  // must wait for both the observed boundary and the room's input slot.
  const waitTurn = async (roomId: string, offset: number) =>
    until(() => turns.slice(offset).includes(roomId) && !roomManager.isExecutionBusy(roomId));
  try {
    const started = await remote.start({ host: "127.0.0.1", port: 0 });
    await connect(started.port);
    for (const kind of ["claude-code", "codex"] as const) {
      phase = `${kind} older CLI discovery and history`;
      const recent = await ask(
        { type: "ccRoom.listSessions", cwd, kind },
        (event) => event.type === "ccRoom.listSessions.ok" && event.kind === kind,
      );
      assert.equal(recent.total, 22);
      assert.equal(recent.sessions.length, 20);
      const all = await ask(
        { type: "ccRoom.listSessions", cwd, kind, all: true },
        (event) => event.type === "ccRoom.listSessions.ok" && event.kind === kind && event.all,
      );
      assert.equal(all.sessions.length, 22);
      const observedId = `legacy-${kind}-0`;
      assert(all.sessions.some((entry: any) => entry.sessionId === observedId));
      cases.push(`${kind}: real CLI disk discovery retains older 22 sessions`);

      phase = `${kind} read-only linked transcript observation`;
      // A Desktop-created linked room stays read-only when the phone opens it.
      const observed = roomManager.openLinkedSession(observedId, cwd, kind);
      const countBefore = log().filter(
        (entry: any) => entry.event === "legacy-physical-turn",
      ).length;
      const opened = await ask(
        { type: "room.open", roomId: observed.roomId },
        (event) => event.type === "room.opened" && event.roomId === observed.roomId,
      );
      assert.equal(opened.status, "observing");
      const readonly = await ask(
        {
          type: "room.send",
          roomId: observed.roomId,
          text: "must not execute",
          clientMessageId: "readonly",
        },
        (event) => event.type === "room.error" && event.clientMessageId === "readonly",
      );
      assert(readonly.message);
      assert.equal(
        log().filter((entry: any) => entry.event === "legacy-physical-turn").length,
        countBefore,
      );
      const source = () =>
        logs
          .read(observed.roomId)
          .filter((e) => e.type === "text_delta" || e.type === "session_user_message");
      assert.equal(source().length, 12);
      appendFileSync(
        fileFor(kind, observedId),
        transcriptLine(kind, observedId, "assistant", "fresh external tail"),
      );
      const added = () => source().filter((e) => e.text === "fresh external tail");
      await until(() => added().length > 0);
      assert.equal(added().length, 1);
      await ask(
        { type: "room.close", roomId: observed.roomId },
        (event) => event.type === "room.closed" && event.roomId === observed.roomId,
      );
      cases.push(
        `${kind}: Host journals existing and appended CLI records once and refuses phone writes to an observed room`,
      );

      phase = `${kind} idle CLI via phone view`;
      const viewedId = `legacy-${kind}-2`;
      const view = () =>
        ask(
          {
            type: "ccRoom.openSession",
            sessionId: viewedId,
            cwd,
            kind,
            view: true,
            mode: "default",
          },
          (event) => event.type === "ccRoom.opened" && event.sessionId === viewedId,
        );
      const idle = await view();
      assert.equal(idle.status, "idle");
      assert.equal(roomManager.isOpen(idle.roomId), false);
      const idleMessages = () =>
        logs
          .read(idle.roomId)
          .filter((event) => event.type === "text_delta" || event.type === "session_user_message");
      assert.equal(idleMessages().length, 12);
      await ask(
        { type: "room.close", roomId: idle.roomId },
        (event) => event.type === "room.closed" && event.roomId === idle.roomId,
      );
      appendFileSync(
        fileFor(kind, viewedId),
        transcriptLine(kind, viewedId, "assistant", "written while closed"),
      );
      assert.equal(idleMessages().length, 12);
      const again = await view();
      assert.equal(again.roomId, idle.roomId);
      assert.equal(again.status, "idle");
      assert.equal(idleMessages().length, 13);
      assert.equal(
        log().filter((entry: any) => entry.event === "legacy-physical-turn").length,
        countBefore,
      );
      await ask(
        { type: "room.close", roomId: idle.roomId },
        (event) => event.type === "room.closed" && event.roomId === idle.roomId,
      );
      cases.push(
        `${kind}: phone view opens an idle room and resumes from its checkpoint without an agent`,
      );

      phase = `${kind} resume old CLI through Mobile room`;
      const id = `legacy-${kind}-1`;
      // A phone cannot start an untrusted CLI in bypass: Main asks with its own
      // high-risk card, and a denial leaves the session unopened (never a
      // silent downgrade).
      const turnsBeforeBypass = log().filter(
        (entry: any) => entry.event === "legacy-physical-turn",
      ).length;
      const bypassRequest = `legacy-bypass-${kind}`;
      const card = await ask(
        {
          type: "ccRoom.openSession",
          sessionId: id,
          cwd,
          kind,
          mode: "bypassPermissions",
          requestId: bypassRequest,
        },
        (event) =>
          event.type === "ccRoom.approvalRequest" &&
          event.req.purpose === "room-permission-mode" &&
          event.req.modeChange?.openRequestId === bypassRequest,
      );
      assert.equal(card.req.modeChange.sessionId, id);
      assert.equal(card.req.modeChange.toMode, "bypassPermissions");
      const denied = await ask(
        {
          type: "ccRoom.respondApproval",
          roomId: card.roomId,
          requestId: card.req.requestId,
          decision: { behavior: "deny", message: "fixture keeps the safe mode" },
        },
        (event) => event.type === "room.error" && event.requestId === bypassRequest,
      );
      assert(denied.message.includes("全放行未获批准"), denied.message);
      assert(!roomManager.isOpen(card.roomId));
      assert.equal(
        log().filter((entry: any) => entry.event === "legacy-physical-turn").length,
        turnsBeforeBypass,
      );
      const resumed = await ask(
        { type: "ccRoom.openSession", sessionId: id, cwd, kind, mode: "default" },
        (event) => event.type === "ccRoom.opened" && event.sessionId === id,
      );
      assert.equal(resumed.status, "running");
      assert.equal(resumed.permissionMode, "default");
      const roomId = resumed.roomId;
      const outputOffset = turns.length;
      await roomSend(roomId, "legacy continue");
      await waitTurn(roomId, outputOffset);
      assert(
        log().some(
          (entry: any) =>
            entry.event === "legacy-physical-turn" &&
            entry.kind === kind &&
            entry.resumed &&
            entry.mode === (kind === "codex" ? "read-only" : "default"),
        ),
      );
      cases.push(
        `${kind}: Main refuses an unapproved phone bypass via its own card, resumes the real synthetic legacy CLI in the safe mode and waits for its turn boundary`,
      );
      if (kind === "claude-code") {
        phase = "resident Claude approval reconnect";
        const offset = events.length;
        await roomSend(roomId, "legacy-approval");
        await until(() =>
          events
            .slice(offset)
            .some((event) => event.type === "ccRoom.approvalRequest" && event.roomId === roomId),
        );
        socket.close();
        await once(socket, "close");
        await connect(started.port);
        const replayOffset = events.length;
        await ask(
          { type: "ccRoom.openSession", sessionId: id, cwd, kind, mode: "default" },
          (event) => event.type === "ccRoom.opened" && event.sessionId === id,
        );
        await until(() =>
          events
            .slice(replayOffset)
            .some(
              (event) =>
                event.type === "ccRoom.approvalRequest" && event.req.requestId === "legacy-control",
            ),
        );
        const finishOffset = turns.length;
        send({
          type: "ccRoom.respondApproval",
          roomId,
          requestId: "legacy-control",
          decision: { behavior: "allow", answer: "accept" },
        });
        await waitTurn(roomId, finishOffset);
        assert.deepEqual(
          log().find((entry: any) => entry.event === "legacy-approval-answer").response.updatedInput
            .answers,
          { "Choose synthetic room target": "accept" },
        );
        cases.push(
          "resident Claude control approval is replayed after reconnect and actual stdin receives the chosen answer",
        );
      }
      phase = `${kind} stop physical legacy room process`;
      const heldBefore = log().filter(
        (entry: any) => entry.event === "legacy-held" && entry.kind === kind,
      ).length;
      await roomSend(roomId, "legacy-hold");
      await until(
        () =>
          log().filter((entry: any) => entry.event === "legacy-held" && entry.kind === kind)
            .length ===
          heldBefore + 1,
      );
      const held = log()
        .filter((entry: any) => entry.event === "legacy-held" && entry.kind === kind)
        .at(-1)!;
      await ask(
        { type: "room.close", roomId },
        (event) => event.type === "room.closed" && event.roomId === roomId,
      );
      await until(() => {
        try {
          process.kill(held.pid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "ESRCH";
        }
      });
      assert(!roomManager.isOpen(roomId));
      const created = await ask(
        { type: "room.create", name: `new ${kind}`, cwd, kind, permissionMode: "default" },
        (event) => event.type === "room.opened" && event.roomId !== roomId,
      );
      const createdOffset = turns.length;
      await roomSend(created.roomId, "legacy new room");
      await waitTurn(created.roomId, createdOffset);
      await ask(
        { type: "room.close", roomId: created.roomId },
        (event) => event.type === "room.closed" && event.roomId === created.roomId,
      );
      cases.push(
        `${kind}: Mobile closes the actual held process and creates/sends/closes a fresh room through Main`,
      );
    }
    console.log(
      JSON.stringify({
        mobileLegacyLifecycle: true,
        cases,
        actualNode: process.versions.node,
        syntheticOnly: true,
      }),
    );
  } finally {
    socket?.close();
    transcripts.closeAll();
    roomManager.closeAll();
    await remote.stop();
    delete process.env.CODESHELL_OUTPUT_LEGACY;
  }
}
