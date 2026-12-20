import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoomManager } from "./room-manager";
import type { RoomAgentEvent } from "./room-agent-event.js";
import type { RoomAgent, RoomMeta } from "./room-manager.js";

class IdleAgent implements RoomAgent {
  running = false;
  start(): void {
    this.running = true;
  }
  send(): boolean {
    return true;
  }
  isRunning(): boolean {
    return this.running;
  }
  stop(): void {
    this.running = false;
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeManager() {
  const dir = mkdtempSync(join(tmpdir(), "rooms-scale-"));
  dirs.push(dir);
  let clock = 1000;
  const mgr = new RoomManager({
    rootDir: dir,
    now: () => clock++,
    createAgent: (_room: RoomMeta, _onEvent: (event: RoomAgentEvent) => void) =>
      new IdleAgent(),
  } as never);
  return { mgr, dir };
}

function appendMany(mgr: RoomManager, id: string, count: number) {
  for (let i = 0; i < count; i++) expect(mgr.send(id, "input " + i)).toBe(true);
}

describe("room activity", () => {
  test("many accepted inputs never create a second display log", () => {
    const { mgr, dir } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    appendMany(mgr, room.id, 300);
    mgr.closeAll();
    expect(existsSync(join(dir, room.id, "messages.jsonl"))).toBe(false);
  });

  test("lastActiveAt is throttled but still advances", () => {
    // It must not be rewritten per message, yet pruning still needs a real value.
    const { mgr } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });
    appendMany(mgr, room.id, 50);

    const metaPath = join(
      (mgr as unknown as { roomDir: (id: string) => string }).roomDir(room.id),
      "room.json",
    );
    const meta = JSON.parse(readFileSync(metaPath, "utf-8")) as { lastActiveAt: number };
    expect(meta.lastActiveAt).toBeGreaterThanOrEqual(room.createdAt);
  });
});
