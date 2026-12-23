import { externalSessions } from "../../host/composition/cc-room-history.js";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import {
  handleClientEvent,
  type MobileDeviceState,
  type OrchestratorCtx,
} from "./handle-client-event.js";
import { handleCcRoomEvent } from "../../host/rooms/phone-cc-events.js";

test("mobile CLI discovery exposes its total and can load sessions beyond both default limits", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "mobile-cli-pages-"));
  const directory = join(homedir(), ".claude", "projects", workspace.replace(/[^A-Za-z0-9]/g, "-"));
  const replies: any[] = [];
  mkdirSync(directory, { recursive: true });
  try {
    for (let index = 0; index < 22; index++) {
      const sessionId = `mobile-cli-${index}`;
      const file = join(directory, `${sessionId}.jsonl`);
      writeFileSync(
        file,
        JSON.stringify({
          type: "user",
          sessionId,
          cwd: workspace,
          message: { role: "user", content: `history ${index}` },
        }) + "\n",
      );
      const modified = Date.now() - (index === 0 ? 30 * 24 * 60 * 60 * 1000 : index * 1000);
      utimesSync(file, new Date(modified), new Date(modified));
    }
    const ctx = {
      readCcRoom: (_method: string, input: Parameters<typeof externalSessions>[0]) =>
        externalSessions(input),
      remote: { sendToViewer: (_viewer: string, event: unknown) => replies.push(event) },
    } as unknown as OrchestratorCtx;
    await handleCcRoomEvent(ctx, {
      type: "session-v2/rooms/cli/listSessions",
      cwd: workspace,
      kind: "claude-code",
      viewerId: "viewer",
    });
    expect(replies[0]).toMatchObject({ type: "session-v2/rooms/cli/listSessions/ok", total: 22, all: false });
    expect(replies[0].sessions).toHaveLength(20);
    await handleCcRoomEvent(ctx, {
      type: "session-v2/rooms/cli/listSessions",
      cwd: workspace,
      kind: "claude-code",
      all: true,
      viewerId: "viewer",
    });
    expect(replies[1]).toMatchObject({ type: "session-v2/rooms/cli/listSessions/ok", total: 22, all: true });
    expect(replies[1].sessions).toHaveLength(22);
    expect(replies[1].sessions.some((session) => session.sessionId === "mobile-cli-0")).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("implicit mobile selection rejects hidden or missing last runs and first send creates a fresh session", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "mobile-default-selection-"));
  const root = sessionsRoot();
  const prefix = `mobile-default-${Date.now()}-`;
  const owned: string[] = [];
  const replies: any[] = [];
  const submitted: any[] = [];
  const outbound = new Set<(line: string) => void>();
  let state: MobileDeviceState = {};
  let lastSessionId: string | undefined;
  const seed = (name: string, extra: Record<string, unknown> = {}) => {
    const id = `${prefix}${name}`;
    const directory = join(root, id);
    mkdirSync(directory, { recursive: true });
    owned.push(directory);
    writeFileSync(
      join(directory, "state.json"),
      JSON.stringify({
        sessionId: id,
        origin: "desktop",
        cwd: workspace,
        parentSessionId: null,
        ...extra,
      }),
    );
    return id;
  };
  const freshSessionId = `${prefix}fresh`;
  const ctx = {
    remote: {
      sendToViewer: (_viewer: string, event: unknown) => replies.push(event),
      sendToDevice: (_device: string, event: unknown) => replies.push(event),
      broadcast: (event: unknown) => replies.push(event),
    },
    uploads: {
      claim: () => {
        throw new Error("unexpected upload");
      },
      release: async () => undefined,
      finalize: async () => undefined,
    },
    getBridge: () => ({
      getLastRunContext: () => ({ sessionId: lastSessionId }),
      subscribeOutbound: (listener: (line: string) => void) => {
        outbound.add(listener);
        return () => outbound.delete(listener);
      },
      injectWorkerMessage: (line: string) => {
        const message = JSON.parse(line);
        submitted.push(message);
        queueMicrotask(() => {
          const response = JSON.stringify({
            method: "agent/runAccepted",
            params: { requestId: message.id },
          });
          for (const listener of outbound) listener(response);
        });
      },
    }),
    deviceState: () => state,
    ensureMobileSessionId: (selected: MobileDeviceState) => (selected.sessionId ??= freshSessionId),
    effectiveMobileRunCwd: () => workspace,
    resolveSessionWorkspaceRoot: async () => workspace,
    mobileSessionCwds: new Map(),
    mobilePermissionModes: new Map(),
    sendMobilePermissionMode: () => undefined,
    broadcastDesktopSessionSettings: () => undefined,
    broadcastMobileSession: () => undefined,
    settleMobileUploadClaims: async () => undefined,
  } as unknown as OrchestratorCtx;
  try {
    const normal = seed("normal");
    const invalid = [
      `${prefix}deleted`,
      "../invalid-session",
      "x".repeat(129),
      seed("ephemeral", { ephemeral: true }),
      seed("pet", { kind: "pet" }),
      seed("child", { parentSessionId: normal }),
      seed("archived", { archivedAt: 1 }),
      seed("legacy", { parentSessionId: undefined }),
      seed("missing-project", { cwd: join(workspace, "deleted") }),
    ];
    for (const candidate of [...invalid, normal]) {
      lastSessionId = candidate;
      state = {};
      submitted.length = 0;
      replies.length = 0;
      await handleClientEvent(ctx, {
        type: "chat.send",
        deviceId: "device",
        viewerId: "viewer",
        text: "fresh message",
        clientMessageId: "fresh-" + invalid.indexOf(candidate),
      });
      const sessionId = candidate === normal ? normal : freshSessionId;
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatchObject({ method: "agent/run", params: { sessionId } });
      expect(replies.findLast((event) => event.type === "chat.accepted")).toMatchObject({
        sessionId,
      });
    }
    state = {};
    lastSessionId = normal;
    submitted.length = 0;
    replies.length = 0;
    const pendingSend = handleClientEvent(ctx, {
      type: "chat.send",
      deviceId: "device",
      viewerId: "viewer",
      text: "old default",
      clientMessageId: "selection-changed",
    });
    // Change every selected workspace field while the implicit disk lookup awaits.
    Object.assign(state, {
      selectedSessionId: `${prefix}new-selection`,
      selectedCwd: join(workspace, "other-project"),
      selectedProjectId: "other-project",
      selectedRootId: "other-root",
    });
    await pendingSend;
    expect(submitted).toHaveLength(0);
    expect(replies.findLast((event) => event.type === "error")).toMatchObject({
      clientMessageId: "selection-changed",
      message: "会话选择已改变，请确认当前会话后重试。",
    });
  } finally {
    for (const directory of owned) rmSync(directory, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});
