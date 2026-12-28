/**
 * Integration test for the #7 fix (background-shell card stuck running / 无输出).
 *
 * Scenario: a worker spawns a long-lived background shell that prints output,
 * then the worker process RECYCLES (between sessions / app reopen). A fresh
 * worker — modeled here by a SECOND BackgroundShellManager over the same
 * CODE_SHELL_HOME, and a record whose owner is gone — recovers the shell from
 * its pidfile. The bug was that the recovered (orphan) entry opened a brand-new
 * EMPTY `.orphan` ring, so the card always showed "(无输出)". The fix points the
 * orphan ring at the existing `.log` (read-only), so the already-captured output
 * is surfaced.
 *
 * This exercises the REAL runtime path (real bash, real pidfile, real .log on
 * disk, real reapOrphansFromPidfiles) — not a unit mock.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundShellManager } from "./background-shell.js";
import { groupAlive } from "./spawn-common.js";

let home: string;
let mgrA: BackgroundShellManager;
let mgrB: BackgroundShellManager | null;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bg-orphan-"));
  process.env.CODE_SHELL_HOME = home;
  mgrA = new BackgroundShellManager();
  mgrB = null;
});
afterEach(async () => {
  await mgrA.killAll().catch(() => {});
  await mgrB?.killAll().catch(() => {});
  rmSync(home, { recursive: true, force: true });
  delete process.env.CODE_SHELL_HOME;
});

const recordFile = (sessionId: string, shellId: string) =>
  join(home, "bg-shells", sessionId, `${shellId}.json`);

/** Make the record say what it would once the process that wrote it is gone. */
function ownerDied(sessionId: string, shellId: string): void {
  const file = recordFile(sessionId, shellId);
  const record = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...record, owner: { pid: 2 ** 30, at: Date.now() } }));
}

/** Poll until `fn()` is truthy or the deadline passes. */
async function waitFor(fn: () => boolean, ms = 4000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return fn();
}

describe("background shell orphan recovery surfaces real .log output (#7)", () => {
  test("a recovered orphan shell reads its captured output, not an empty ring", async () => {
    const sid = "sessOrphan";
    // Long-lived so its process group is still alive when the second manager
    // recovers it (reapOrphansFromPidfiles only re-registers live groups).
    const spawn = mgrA.spawnBackground({
      command: "echo HELLO_FROM_BG; sleep 1000",
      cwd: home,
      sessionId: sid,
    });
    expect(spawn.ok).toBe(true);
    if (!spawn.ok) return;

    // Wait until the echo line has been captured into the live ring.
    const sawOutput = await waitFor(() => {
      const r = mgrA.readOutput(spawn.shellId, "all", sid);
      return r.ok && r.text.includes("HELLO_FROM_BG");
    });
    expect(sawOutput).toBe(true);

    // --- worker recycles: a brand-new manager has an EMPTY in-memory registry.
    ownerDied(sid, spawn.shellId);
    mgrB = new BackgroundShellManager();
    expect(mgrB.listForSession(sid)).toHaveLength(0);

    // Recover from pidfiles (the live process group is still alive).
    const orphans = mgrB.reapOrphansFromPidfiles();
    expect(orphans.some((o) => o.shellId === spawn.shellId)).toBe(true);

    // The recovered shell now lists, AND its output is the REAL captured text
    // (pre-fix this was "" → "(无输出)").
    const listed = mgrB.listForSession(sid);
    expect(listed.some((s) => s.shellId === spawn.shellId)).toBe(true);

    const out = mgrB.readOutput(spawn.shellId, "all", sid);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.text).toContain("HELLO_FROM_BG");
    }
  });

  test.each(["killSession", "killAll"] as const)(
    "%s terminates a recovered orphan instead of skipping it",
    async (method) => {
      const sid = "sessOrphanKill";
      const spawn = mgrA.spawnBackground({ command: "sleep 1000", cwd: home, sessionId: sid });
      expect(spawn.ok).toBe(true);
      if (!spawn.ok) return;
      const pgid = mgrA.get(spawn.shellId)!.pgid;
      const alive = () => {
        try {
          process.kill(-pgid, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect(await waitFor(alive)).toBe(true);

      ownerDied(sid, spawn.shellId);
      mgrB = new BackgroundShellManager();
      mgrB.reapOrphansFromPidfiles();
      expect(mgrB.get(spawn.shellId)?.status).toBe("orphaned");

      if (method === "killSession") await mgrB.killSession(sid);
      else await mgrB.killAll();

      expect(await waitFor(() => !alive())).toBe(true);
      expect(mgrB.get(spawn.shellId)?.status).toBe("killed");
    },
  );
});

describe("a record whose owner is gone", () => {
  let child: ChildProcess;
  const running = () => groupAlive(child.pid!);

  function start(command = "sleep 600"): void {
    child = spawnProcess("/bin/sh", ["-c", command], { detached: true, stdio: "ignore" });
  }
  /** Gives the number of that process to a command recorded `ago` milliseconds back. */
  function record(ago = 0): string {
    const at = Date.now() - ago;
    mkdirSync(join(home, "bg-shells", "s1"), { recursive: true });
    writeFileSync(
      recordFile("s1", "bg_left"),
      JSON.stringify({ pgid: child.pid, startedAt: at, owner: { pid: 2 ** 30, at } }),
    );
    return recordFile("s1", "bg_left");
  }
  beforeEach(() => {
    mgrB = new BackgroundShellManager();
  });
  afterEach(() => {
    if (running()) process.kill(-child.pid!, "SIGKILL");
  });

  test("never ends a later process that was given the same number", async () => {
    start();
    expect(existsSync(record(60_000))).toBe(true);
    expect(mgrB!.reapOrphansFromPidfiles()).toEqual([]);
    expect(existsSync(recordFile("s1", "bg_left"))).toBe(false);

    const file = record(60_000);
    expect((await mgrB!.kill("bg_left", "s1")).ok).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(running()).toBe(true);
  });

  test("is taken over when only a child of the command still runs", async () => {
    start("sleep 600 & exit 0");
    expect(await waitFor(() => child.exitCode === 0)).toBe(true);
    record();
    expect(mgrB!.reapOrphansFromPidfiles("s1").map((o) => o.shellId)).toEqual(["bg_left"]);
    await mgrB!.killAll();
    expect(running()).toBe(false);
  });

  test("is listed but not taken over while another process holds it", async () => {
    start();
    mkdirSync(`${record()}.lock`);
    expect(mgrB!.reapOrphansFromPidfiles().map((o) => o.shellId)).toEqual(["bg_left"]);
    await mgrB!.killAll();
    expect(running()).toBe(true);
  });
});
