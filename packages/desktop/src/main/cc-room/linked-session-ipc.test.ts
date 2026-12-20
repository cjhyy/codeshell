import { describe, expect, test } from "bun:test";
import type { RoomManager } from "@cjhyy/code-shell-host/external-rooms";
import { workbenchRoomMethods } from "../../host/rooms/workbench-methods.js";
import { openLinkedSessionFromIpc, takeOverLinkedSessionFromIpc } from "./linked-session-ipc.js";
import { openRoomSettings, roomSettingsState } from "./room-settings-ipc.js";


test("workbench room settings preserve exact identity, validate input, and return Host-applied settings", async () => {
  const calls: any[] = [];
  const broadcasts: string[] = [];
  const meta = {
    id: "room_native",
    cwd: "/private/tmp/project",
    kind: "codex",
    permissionMode: "default",
    claudeSessionId: "thread-native",
    modelKey: "codex/old",
  };
  let busy: string | undefined = "queued";
  const deps: Parameters<typeof openRoomSettings>[0] = {
    roomManager: {
      getRoom: (id) => (id === meta.id ? (meta as any) : undefined),
      roomBusyReason: () => busy as any,
      effectiveMode: () => "acceptEdits",
      isExecutionBusy: () => true,
    },
    roomModes: {
      openSession: async (input) => {
        calls.push(input);
        return {
          roomId: meta.id,
          status: "running",
          mode: "acceptEdits",
          modelKey: input.modelKey ?? undefined,
          changed: true,
          requestedMode: input.mode,
          approved: false,
        };
      },
    },
    broadcastRoomState: (id) => broadcasts.push(id),
  };
  const state = roomSettingsState(deps.roomManager, meta.id);
  expect(state).toEqual({
    roomId: meta.id,
    sessionId: "thread-native",
    cwd: meta.cwd,
    kind: "codex",
    permissionMode: "acceptEdits",
    modelKey: "codex/old",
    observing: false,
    busyReason: "queued",
  });
  busy = undefined;
  expect(roomSettingsState(deps.roomManager, meta.id).busyReason).toBe("retiring");
  const invoke = (settings: unknown) =>
    openRoomSettings(
      deps,
      {
        sessionId: "thread-native",
        cwd: "/tmp/project",
        mode: "default",
        kind: "codex",
        settings: settings as Parameters<typeof openRoomSettings>[1]["settings"],
      },
      {
        key: "desktop:7",
        channel: "desktop",
        ownerWebContentsId: 7,
        assertCurrent() {},
      },
    );
  for (const invalid of [
    null,
    [],
    {},
    { roomId: "" },
    { roomId: meta.id, modelKey: 3 },
    { roomId: meta.id, modelKey: "native/model" },
    { roomId: meta.id, modelKey: "codex/bad\nmodel" },
  ])
    await expect(invoke(invalid)).rejects.toThrow("invalid CLI settings request");
  expect(calls).toHaveLength(0);
  expect(await invoke({ roomId: meta.id, modelKey: "codex/new" })).toEqual({
    roomId: meta.id,
    cwd: meta.cwd,
    status: "running",
    permissionMode: "acceptEdits",
    modelKey: "codex/new",
  });
  expect(calls[0]).toMatchObject({
    sessionId: "thread-native",
    cwd: "/tmp/project",
    kind: "codex",
    roomId: meta.id,
    mode: "default",
    modelKey: "codex/new",
    requester: { key: "desktop:7" },
  });
  expect((await invoke({ roomId: meta.id, modelKey: null })).modelKey).toBeNull();
  expect(broadcasts).toEqual([meta.id, meta.id]);
});
test("workbench exposes only room control and discovery", () => {
  const routes = workbenchRoomMethods((() => {
    throw Error("not called");
  }) as never);
  const names = routes.map(([name]) => name);
  expect(names).toContain("rooms/openLinkedSession");
  for (const retired of [
    "rooms/messages",
    "rooms/historyPage",
    "rooms/subscribeTranscript",
    "rooms/unsubscribeTranscript",
  ])
    expect(names).not.toContain(retired);
});

function managerDouble(): {
  manager: Pick<RoomManager, "openLinkedSession" | "takeOverLinkedSession">;
  calls: unknown[][];
} {
  const calls: unknown[][] = [];
  return {
    calls,
    manager: {
      openLinkedSession: (externalSessionId, cwd, kind) => {
        calls.push(["open", externalSessionId, cwd, kind]);
        return {
          roomId: "room_one_two",
          status: "observing",
          mode: "default",
          cwd: "/canonical/project",
        };
      },
      takeOverLinkedSession: async (roomId, externalSessionId, cwd, kind) => {
        calls.push(["takeover", roomId, externalSessionId, cwd, kind]);
        return {
          roomId,
          status: "running",
          mode: "default",
          cwd: "/canonical/project",
        };
      },
    },
  };
}

describe("linked-session IPC handlers", () => {
  test("open returns the RoomManager canonical observe-only result", () => {
    const { manager, calls } = managerDouble();
    expect(openLinkedSessionFromIpc(manager, "thread-1", "/project", "codex")).toEqual({
      roomId: "room_one_two",
      status: "observing",
      mode: "default",
      cwd: "/canonical/project",
    });
    expect(calls).toEqual([["open", "thread-1", "/project", "codex"]]);
  });

  test("takeover is a separate explicit operation", async () => {
    const { manager, calls } = managerDouble();
    await expect(
      takeOverLinkedSessionFromIpc(manager, "room_one_two", "claude-1", "/project", "claude-code"),
    ).resolves.toEqual({
      roomId: "room_one_two",
      status: "running",
      mode: "default",
      cwd: "/canonical/project",
    });
    expect(calls).toEqual([["takeover", "room_one_two", "claude-1", "/project", "claude-code"]]);
  });

  test("invalid tuples fail before RoomManager is called", () => {
    const { manager, calls } = managerDouble();
    expect(() => openLinkedSessionFromIpc(manager, "", "/project", "codex")).toThrow(/session id/i);
    expect(() => openLinkedSessionFromIpc(manager, "thread", "", "codex")).toThrow(/cwd/i);
    expect(() => openLinkedSessionFromIpc(manager, "thread", "/project", "other")).toThrow(/kind/i);
    expect(() => takeOverLinkedSessionFromIpc(manager, "", "thread", "/project", "codex")).toThrow(
      /room id/i,
    );
    expect(calls).toEqual([]);
  });
});
