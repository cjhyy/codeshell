// A rejected send must leave no trace.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoomManager, type RoomAgent, type RoomMeta } from "./room-manager";
import type { RoomAgentEvent } from "./room-agent-event.js";
import { RoomWriterOccupiedError } from "./room-process-owner.js";
import { roomInputReceipt } from "./room-input-receipts.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Agent that accepts the first turn and rejects while that turn is "running". */
class BusyAfterFirstAgent implements RoomAgent {
  running = false;
  sent: string[] = [];
  private turnRunning = false;

  constructor(private readonly emit: (event: RoomAgentEvent) => void) {}

  start(): void {
    this.running = true;
  }
  send(text: string): boolean {
    if (this.turnRunning) return false; // one turn at a time — the real behaviour
    this.turnRunning = true;
    this.sent.push(text);
    // Emit synchronously to prove ordering does not depend on async timing.
    this.emit({ type: "text", text: "reply to: " + text } as RoomAgentEvent);
    return true;
  }
  isRunning(): boolean {
    return this.running;
  }
  stop(): void {
    this.running = false;
  }
}

function makeManager() {
  const agents: BusyAfterFirstAgent[] = [];
  const dir = mkdtempSync(join(tmpdir(), "rooms-reject-"));
  dirs.push(dir);
  let clock = 1000;
  const mgr = new RoomManager({
    rootDir: dir,
    now: () => clock++,
    createAgent: (_room: RoomMeta, onEvent: (event: RoomAgentEvent) => void) => {
      const agent = new BusyAfterFirstAgent(onEvent);
      agents.push(agent);
      return agent;
    },
  } as never);
  return { mgr, agents };
}

describe("RoomManager rejected send", () => {
  test("a send the agent refuses is not persisted or broadcast", () => {
    const { mgr, agents } = makeManager();
    const room = mgr.createRoom({ cwd: "/repo" });

    const accepted = roomInputReceipt({ text: "first" }, "first", "phone");
    const rejected = roomInputReceipt({ text: "second" }, "second", "phone");
    expect(mgr.send(room.id, "first", [], accepted)).toBe(true);
    expect(mgr.send(room.id, "second", [], rejected)).toBe(false);
    expect(mgr.hasAcceptedInput(room.id, accepted)).toBe(true);
    expect(mgr.hasAcceptedInput(room.id, rejected)).toBe(false);
    expect(agents[0]!.sent).toEqual(["first"]);
  });
});

test("a writer winning at the launch gate releases the unhanded input reservation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rooms-lease-rejected-"));
  dirs.push(dir);
  let leased = true;
  const sent: string[] = [];
  const mgr = new RoomManager({
    rootDir: dir,
    createAgent: () => ({
      start() {},
      stop() {},
      isRunning: () => true,
      send(text) {
        if (leased) throw new RoomWriterOccupiedError();
        sent.push(text);
        return true;
      },
    }),
  });
  const room = mgr.createRoom({ cwd: "/repo", kind: "codex", claudeSessionId: "thread" });
  const receipt = roomInputReceipt({ text: "hello" }, "once", "phone");
  await mgr.prepareInputReceipts(room.id);
  expect(() => mgr.send(room.id, "hello", [], receipt)).toThrow(RoomWriterOccupiedError);
  expect(mgr.hasAcceptedInput(room.id, receipt)).toBe(false);
  expect(sent).toEqual([]);
  leased = false;
  expect(mgr.send(room.id, "hello", [], receipt)).toBe(true);
  expect(mgr.send(room.id, "hello", [], receipt)).toBe(true);
  expect(sent).toEqual(["hello"]);
});
