import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roomLogs } from "../../host/rooms/journal.fixture.js";
import { createOwnedRooms } from "../../host/rooms/runtime.js";

test("idle external room follows only on open and releases the file before starting a writer, on close and on shutdown", async () => {
  const directory = mkdtempSync(join(tmpdir(), "room-host-"));
  const events: string[] = [];
  const owned = createOwnedRooms({
    directory,
    emit() {},
    sessions: directory,
    externalRuntimeModels: async () => [],
    confirm: async () => false as never,
    journal: roomLogs(directory).journal,
    createAgent: () => ({
      start() {
        events.push("agent");
      },
      stop() {},
      send: () => true,
      isRunning: () => true,
    }),
  });
  const { manager, transcripts } = owned;
  const following = new Set<string>();
  transcripts.start = ({ roomId }) => {
    events.push("start");
    following.add(roomId);
  };
  transcripts.endRoom = (id) => {
    if (following.delete(id)) events.push("stop");
  };
  try {
    const room = manager.createRoom({
      cwd: directory,
      kind: "codex",
      permissionMode: "default",
      claudeSessionId: "thread",
    });
    manager.listRooms();
    expect(events).toEqual([]);
    await owned.opened(room.id, "idle");
    manager.close(room.id);
    expect(events).toEqual(["start", "stop"]);
    await owned.opened(room.id, "observing");
    manager.open(room.id);
    await owned.opened(room.id, "running");
    expect(events).toEqual(["start", "stop", "start", "stop", "agent"]);
  } finally {
    transcripts.closeAll();
    manager.closeAll();
    rmSync(directory, { force: true, recursive: true });
  }
});
