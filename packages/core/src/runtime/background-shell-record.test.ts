import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentNotificationBus,
  notificationQueue,
} from "../tool-system/builtin/agent-notifications.js";
import { BackgroundShellManager } from "./background-shell.js";
import { endedShell, readShellTail, shellIdTaken } from "./background-shell-record.js";

let home: string;
const previous = process.env.CODE_SHELL_HOME;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bg-record-"));
  process.env.CODE_SHELL_HOME = home;
});
afterEach(() => {
  notificationQueue.reset();
  if (previous === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previous;
  rmSync(home, { recursive: true, force: true });
});

function file(id: string, kind: "json" | "log", text: string) {
  mkdirSync(join(home, "bg-shells", "s1"), { recursive: true });
  writeFileSync(join(home, "bg-shells", "s1", `${id}.${kind}`), text);
}
function start(manager: BackgroundShellManager, command = "echo ready; sleep 100") {
  const result = manager.spawnBackground({ command, cwd: home, sessionId: "s1" });
  if (!result.ok) throw new Error(result.error);
  return result.shellId;
}

describe("a stopped shell", () => {
  test("records its end once and never wakes the model", async () => {
    const seen: string[] = [];
    const off = agentNotificationBus.subscribe((sessionId, event) => {
      if (event.type === "background_agent_completed")
        seen.push(`${sessionId}:${event.agentId}:${event.status}`);
    });
    try {
      const manager = new BackgroundShellManager();
      const id = start(manager);
      await manager.kill(id, "s1");
      await manager.kill(id, "s1");
      await Bun.sleep(50);
      expect(seen).toEqual([`s1:${id}:cancelled`]);
      expect(notificationQueue.hasWakeableResults("s1")).toBe(false);
      expect(notificationQueue.hasPendingDelivery("s1")).toBe(false);
    } finally {
      off();
    }
  });

  test("stays silent when its Session is being deleted", async () => {
    const seen: unknown[] = [];
    const off = agentNotificationBus.subscribe((envelope) => void seen.push(envelope));
    try {
      const manager = new BackgroundShellManager();
      start(manager);
      await manager.killSession("s1");
      await Bun.sleep(50);
      expect(seen).toEqual([]);
    } finally {
      off();
    }
  });

  test("records the end of a shell adopted from a crashed process", async () => {
    const owner = new BackgroundShellManager();
    const id = start(owner);
    // The owner is gone in reality; drop its half of the story.
    const record = JSON.parse(readFileSync(join(home, "bg-shells", "s1", `${id}.json`), "utf8"));
    file(id, "json", JSON.stringify({ ...record, owner: { pid: 2 ** 30, at: Date.now() } }));
    owner._clear();
    const adopter = new BackgroundShellManager();
    expect(adopter.reapOrphansFromPidfiles().map((o) => o.shellId)).toContain(id);
    const seen: string[] = [];
    const off = agentNotificationBus.subscribe((_sessionId, event) => {
      if (event.type === "background_agent_completed") seen.push(event.agentId);
    });
    try {
      await adopter.kill(id, "s1");
      expect(seen).toContain(id);
    } finally {
      off();
    }
  });
});

test("an id is taken while its log or its record is there", () => {
  file("bg_a", "log", "earlier");
  file("bg_b", "json", "{}");
  expect(["bg_a", "bg_b", "bg_c"].map((id) => shellIdTaken("s1", id))).toEqual([true, true, false]);
  expect(shellIdTaken("s2", "bg_a")).toBe(false);
});

test("a Session id that is no directory name reaches no other file", async () => {
  writeFileSync(join(home, "settings.json"), "{}");
  const manager = new BackgroundShellManager();
  await manager.killSession("..");
  expect((await manager.kill("settings", "..")).ok).toBe(false);
  expect(existsSync(join(home, "settings.json"))).toBe(true);
});

describe("endedShell", () => {
  const later = () => Date.now() + 60_000;
  test("a log without a pidfile is an ended command", () => {
    file("bg_a", "log", "x");
    expect(endedShell("s1", "bg_a", later())?.lastOutputAt).toBeGreaterThan(0);
  });
  test("a dead group is ended, a live one is not", () => {
    file("bg_a", "log", "x");
    file("bg_a", "json", JSON.stringify({ pgid: 2 ** 30 }));
    expect(endedShell("s1", "bg_a", later())).toBeDefined();
    const manager = new BackgroundShellManager();
    const id = start(manager);
    expect(endedShell("s1", id, later())).toBeUndefined();
    return manager.killAll();
  });
  test("anything uncertain counts as running", () => {
    expect(endedShell("s1", "bg_none", later())).toBeUndefined();
    file("bg_new", "log", "x");
    expect(endedShell("s1", "bg_new", Date.now() - 60_000)).toBeUndefined();
    file("bg_bad", "log", "x");
    file("bg_bad", "json", "{");
    expect(endedShell("s1", "bg_bad", later())).toBeUndefined();
    expect(endedShell("..", "bg_new", later())).toBeUndefined();
  });
});

describe("readShellTail", () => {
  test("returns the newest whole lines, without terminal codes", async () => {
    file("bg_a", "log", "旧".repeat(20_000) + "\n\u001b[31mred\u001b[0m\n10%\r90%\n");
    expect(await readShellTail("s1", "bg_a")).toEqual({ text: "red\n90%\n", truncated: true });
  });
  test("reads a running command and tells an empty log from none", async () => {
    const manager = new BackgroundShellManager();
    const id = start(manager);
    for (let i = 0; i < 100 && !(await readShellTail("s1", id))?.text; i++) await Bun.sleep(20);
    expect((await readShellTail("s1", id))?.text).toBe("ready\n");
    await manager.killAll();
    file("bg_empty", "log", "");
    expect(await readShellTail("s1", "bg_empty")).toEqual({ text: "", truncated: false });
    expect(await readShellTail("s1", "bg_none")).toBeUndefined();
    expect(await readShellTail("s1", "../s1/bg_empty")).toBeUndefined();
  });
});
