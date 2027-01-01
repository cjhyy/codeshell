import { growAtOpen } from "../../../../tests/helpers/grow-open-file.js";
import { expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { lock } from "../utils/lockfile.js";
import * as locks from "../utils/lockfile.js";
import { SessionManager } from "./session-manager.js";
import { readOutputJournal, SessionOutputJournal } from "./output-journal.js";
import { buildWrappedOnStream, createRunOutputJournalPolicy } from "../engine/run-stream.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "journal-contention-"));
  const manager = new SessionManager(root);
  const id = "session";
  const session = manager.create(root, "fixture", "fixture", id);
  const run = session.transcript.appendMessage("user", "fixture").id;
  manager.startSessionRun(session.state, run);
  return { root, manager, session, run, id, state: join(root, id, "state.json") };
}

for (const persistent of [false, true])
  test(`journal admission preserves state across a ${persistent ? "lasting" : "temporary"} Windows sharing violation`, () => {
    const f = fixture();
    const original = fs.readFileSync(f.state);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const rename = fs.renameSync;
    let pin: fs.PathLike | undefined;
    let attempts = 0;
    const spy = spyOn(fs, "renameSync").mockImplementation((source, destination) => {
      if (basename(String(source)).startsWith(".output-pin-")) pin ??= source;
      if (source === pin) {
        attempts++;
        expect(fs.existsSync(f.state + ".lock")).toBe(true);
        expect(fs.readFileSync(f.state)).toEqual(original);
        if (persistent || attempts === 1) {
          Object.defineProperty(process, "platform", { ...platform, value: "win32" });
          throw Object.assign(new Error("Sharing violation"), { code: "EPERM" });
        }
        Object.defineProperty(process, "platform", platform);
      }
      rename(source, destination);
    });
    try {
      const admit = () => new SessionOutputJournal(f.root, f.id, f.run);
      if (persistent) {
        expect(admit).toThrow("Sharing violation");
        expect(fs.readFileSync(f.state)).toEqual(original);
        expect(attempts).toBeGreaterThan(1);
      } else {
        admit().append({ type: "text_delta", text: "published" });
        expect(attempts).toBe(2);
        expect(readOutputJournal(f.root, f.id).frames[0]?.event).toEqual({
          type: "text_delta",
          text: "published",
        });
      }
      expect(fs.existsSync(String(pin))).toBe(false);
      expect(fs.existsSync(f.state + ".lock")).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", platform);
      spy.mockRestore();
      rmSync(f.root, { recursive: true, force: true });
    }
  });

for (const [phase, holdMs] of [
  ["admission", 650],
  ["append", 200],
  ["title", 1_650],
] as const)
  test(`a slow state commit in another Node process allows ${phase} to finish`, async () => {
    const f = fixture();
    const events: unknown[] = [];
    const wrapped = buildWrappedOnStream({
      getSession: () => f.session,
      setLatestTodos() {},
      userOnStream: (event) => events.push(event),
      outputJournal: createRunOutputJournalPolicy(
        f.manager,
        () => f.session,
        () => f.run,
      ),
    });
    const started = { type: "session_started" as const, sessionId: f.id, promptTokens: 0 };
    if (phase === "append") wrapped(started);
    const module = createRequire(import.meta.url).resolve("proper-lockfile");
    const child = spawn(
      "node",
      [
        "-e",
        `
      const unlock = require(process.argv[1]).lockSync(process.argv[2], {realpath:false});
      const fs = require('node:fs');
      fs.writeSync(1, 'ready');
      while (!fs.existsSync(process.argv[3])) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${holdMs});
      unlock(); process.exit(0);
    `,
        module,
        f.state,
        join(f.root, "release"),
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.once("data", () => resolve());
        child.once("error", reject);
        child.once("exit", () => reject(new Error(stderr || "lock child exited before readiness")));
      });
      const acquire = locks.lockSync;
      let busyProbes = 0;
      const probe = spyOn(locks, "lockSync").mockImplementation((file, opts) => {
        if (file.endsWith("state.json") && fs.existsSync(file + ".lock")) busyProbes++;
        return acquire(file, opts);
      });
      try {
        writeFileSync(join(f.root, "release"), "release soon");
        if (phase === "title") {
          f.manager.updateSessionState(f.id, { title: "kept" }, f.run);
          expect(f.manager.readSessionState(f.id)?.title).toBe("kept");
        }
        wrapped(phase === "append" ? { type: "turn_complete", reason: "completed" } : started);
        wrapped.finish();
        // The first journal attempt can collide. Subsequent probes must
        // wait for the directory to disappear before another mkdir.
        expect(busyProbes).toBeLessThanOrEqual(phase === "title" ? 0 : 1);
      } finally {
        probe.mockRestore();
      }
      expect(f.manager.readSessionState(f.id)?.outputRecoveryIncomplete).not.toBe(true);
      expect(readOutputJournal(f.root, f.id).status).toBe("ok");
      expect(events).toHaveLength(phase === "append" ? 2 : 1);
      expect(await closed).toBe(0);
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null) child.kill("SIGKILL");
      await closed;
      rmSync(f.root, { recursive: true, force: true });
    }
  });

test("a local asynchronous state lease is never synchronously waited on", async () => {
  const f = fixture();
  const writer = new SessionOutputJournal(f.root, f.id, f.run);
  const release = await lock(f.state, { realpath: false });
  let released = false;
  const completion = new Promise<void>((resolve, reject) =>
    setImmediate(() => {
      release().then(() => {
        released = true;
        resolve();
      }, reject);
    }),
  );
  try {
    const start = performance.now();
    expect(() => writer.append({ type: "text_delta", text: "retry later" })).toThrow();
    // The output failure policy's state CAS must not wait on that same holder either.
    expect(() =>
      f.manager.updateSessionState(f.id, { outputRecoveryIncomplete: true }, f.run),
    ).toThrow();
    expect(performance.now() - start).toBeLessThan(30);
    expect(released).toBe(false);
    await completion;
    expect(() => writer.append({ type: "text_delta", text: "retry later" })).not.toThrow();
    expect(readOutputJournal(f.root, f.id).status).toBe("ok");
  } finally {
    await completion;
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("admission cannot remove a pin staging file it failed to create", () => {
  const f = fixture();
  const before = fs.readFileSync(f.state);
  const open = fs.openSync;
  let collision = "";
  const hook = spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...args: any[]) => {
    if (!collision && basename(String(path)).startsWith(".output-pin-")) {
      collision = String(path);
      writeFileSync(collision, "other", { flag: "wx" });
    }
    return (open as any)(path, ...args);
  }) as typeof fs.openSync);
  try {
    expect(() => new SessionOutputJournal(f.root, f.id, f.run)).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect(fs.readFileSync(f.state)).toEqual(before);
    expect(fs.readFileSync(collision, "utf8")).toBe("other");
  } finally {
    hook.mockRestore();
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const phase of ["flush failure", "publication", "sharing retry"])
  test(`admission leaves a displaced pin alone at ${phase}`, () => {
    const f = fixture();
    const before = fs.readFileSync(f.state);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const open = fs.openSync;
    const sync = fs.fsyncSync;
    const rename = fs.renameSync;
    let pin = "";
    let staged: number | undefined;
    let displaced = false;
    const displace = () => {
      rename(pin, pin + ".original");
      writeFileSync(pin, "other writer", { flag: "wx" });
      displaced = true;
    };
    const opened = spyOn(fs, "openSync").mockImplementation(((...args: any[]) => {
      const fd = (open as any)(...args);
      if (!pin && basename(String(args[0])).startsWith(".output-pin-")) {
        pin = String(args[0]);
        staged = fd;
      }
      return fd;
    }) as typeof fs.openSync);
    const flushed = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      sync(fd);
      if (fd === staged && phase !== "sharing retry" && !displaced) {
        displace();
        if (phase === "flush failure") throw Error("pin flush failed");
      }
    });
    const renamed = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (from === pin && phase === "sharing retry" && !displaced) {
        displace();
        Object.defineProperty(process, "platform", { ...platform, value: "win32" });
        throw Object.assign(Error("sharing violation"), { code: "EPERM" });
      }
      rename(from, to);
    });
    try {
      expect(() => new SessionOutputJournal(f.root, f.id, f.run)).toThrow(
        phase === "flush failure" ? "pin flush failed" : "staging file was replaced",
      );
      expect(displaced).toBe(true);
      expect(fs.readFileSync(f.state)).toEqual(before);
      expect(fs.readFileSync(pin, "utf8")).toBe("other writer");
      expect(fs.existsSync(f.state + ".lock")).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", platform);
      renamed.mockRestore();
      flushed.mockRestore();
      opened.mockRestore();
      rmSync(f.root, { recursive: true, force: true });
    }
  });

test("journal metadata cannot allocate or read a new length beyond the checked bound", () => {
  const f = fixture();
  const limit = 1024 * 1024;
  const before = fs.readFileSync(f.state);
  fs.appendFileSync(f.state, Buffer.alloc(limit - before.length, 32));
  const ino = fs.statSync(f.state).ino;
  const read = fs.readSync;
  let bytes = 0;
  const hook = spyOn(fs, "readSync").mockImplementation(((...args: any[]) => {
    const n = (read as any)(...args);
    if (fs.fstatSync(args[0]).ino === ino) bytes += n;
    return n;
  }) as typeof fs.readSync);
  try {
    // The first fstat checks regularity. The next checks the 1 MiB limit.
    const result = growAtOpen(f.state, () => readOutputJournal(f.root, f.id), " ".repeat(4096), 2);
    expect(result.complete).toBe(false);
    expect(bytes).toBeLessThanOrEqual(limit);
    expect(fs.statSync(f.state).size).toBe(limit + 4096);
  } finally {
    hook.mockRestore();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
