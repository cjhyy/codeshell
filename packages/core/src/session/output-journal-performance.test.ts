import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager } from "./session-manager.js";
import { readOutputJournal, SessionOutputJournal } from "./output-journal.js";
import type { StreamEvent } from "../types.js";

test("token-heavy history keeps bounded page reads and preserves every frame", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "journal-page-performance-"));
  try {
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "history");
    manager.startSessionRun(session.state, "run");
    const writer = new SessionOutputJournal(root, "history", "run");
    let batch: StreamEvent[] = [];
    let emitted = 0;
    const append = (event: StreamEvent) => {
      batch.push(event);
      emitted++;
      if (batch.length === 64) {
        writer.appendBatch(batch);
        batch = [];
      }
    };
    let tool = 0;
    for (let turn = 0; turn < 64; turn++) {
      append({ type: "stream_request_start", turnNumber: turn + 1 });
      for (let delta = 0; delta < 192; delta++)
        append({ type: "text_delta", text: "synthetic token " });
      for (let count = 0; count < (turn < 47 ? 9 : 8); count++) {
        const id = `tool-${++tool}`;
        append({ type: "tool_use_start", toolCall: { id, toolName: "Read", args: {} } });
        append({ type: "tool_result", result: { id, result: "x".repeat(8 * 1024) } });
      }
      append({ type: "turn_complete", reason: "completed" });
    }
    if (batch.length) writer.appendBatch(batch);
    const file = join(root, "history", "output-journal.jsonl");
    const metadata = fs.statSync(file);
    expect(tool).toBe(559);
    const read = fs.readSync;
    let readBytes = 0;
    const spy = spyOn(fs, "readSync").mockImplementation((...args: any[]) => {
      const size = (read as any)(...args);
      if (fs.fstatSync(args[0]).ino === metadata.ino) readBytes += size;
      return size;
    });
    const measure = (maxFrames?: number) => {
      // Change only metadata to force the existing file proof cache to rebuild,
      // so both measurements include the complete cold hash-chain validation.
      const stamp = new Date(fs.statSync(file).mtimeMs + 1000);
      fs.utimesSync(file, stamp, stamp);
      readBytes = 0;
      const started = performance.now();
      const digest = createHash("sha256");
      let pages = 0,
        frames = 0;
      let after: string | undefined, through: string | undefined;
      for (;;) {
        const page = readOutputJournal(root, "history", { after, through, maxFrames });
        expect(page.status).toBe("ok");
        expect(page.frames.length).toBeLessThanOrEqual(maxFrames ?? 512);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
          1024 * 1024 + 16 * 1024,
        );
        pages++;
        frames += page.frames.length;
        for (const frame of page.frames) digest.update(JSON.stringify(frame));
        after = page.next;
        through ??= page.through;
        if (page.complete) break;
        if (pages > 200) throw new Error("history did not converge");
      }
      expect(frames).toBe(emitted);
      return {
        pages,
        frames,
        readBytes,
        ms: performance.now() - started,
        digest: digest.digest("hex"),
      };
    };
    try {
      const standard = measure();
      const dense = measure(2048);
      expect(dense.digest).toBe(standard.digest);
      expect(dense.pages).toBeLessThan(standard.pages * 0.6);
      // Includes full cold validation plus bounded cursor/page reads, not an
      // unchecked shortcut or a growing prefix rescan for every page.
      expect(dense.readBytes).toBeLessThan(metadata.size * 3.5);
      const backward = [];
      let before: string | undefined;
      for (let index = 0; index < 8; index++) {
        readBytes = 0;
        const page = readOutputJournal(root, "history", { backward: { before }, maxFrames: 64 });
        expect(page).toMatchObject({ status: "ok", earlier: true, complete: true });
        expect(page.frames).toHaveLength(64);
        if (before) expect(page.through).toBe(before);
        expect(readBytes).toBeLessThan(metadata.size / 2);
        before = page.from;
        backward.push(readBytes);
      }
      console.log(JSON.stringify({ journalBytes: metadata.size, standard, dense, backward }));
    } finally {
      spy.mockRestore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an owned writer appends without re-reading unchanged Session metadata", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "journal-append-cost-"));
  try {
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "appends");
    manager.startSessionRun(session.state, "run");
    const writer = new SessionOutputJournal(root, "appends", "run");
    writer.append({ type: "text_delta", text: "warm" });
    const opened: string[] = [];
    const open = fs.openSync;
    const spy = spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...rest: any[]) => {
      opened.push(String(path));
      return (open as any)(path, ...rest);
    }) as any);
    try {
      for (let index = 0; index < 50; index++)
        writer.append({ type: "tool_result", result: { id: `t${index}`, result: "ok" } });
    } finally {
      spy.mockRestore();
    }
    const metadataReads = opened.filter((path) => path.endsWith("state.json")).length;
    // Owner verification is proved once; unchanged metadata is never reopened.
    expect(metadataReads).toBe(0);
    // One journal open plus one watermark write per append.
    expect(opened.length).toBeLessThanOrEqual(50 * 2);
    expect(readOutputJournal(root, "appends").status).toBe("ok");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sibling writers of one journal never rescan each other's committed appends", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "journal-sibling-cost-"));
  try {
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "siblings");
    manager.startSessionRun(session.state, "run");
    const run = new SessionOutputJournal(root, "siblings", "run");
    for (let batch = 0; batch < 40; batch++)
      run.appendBatch(
        Array.from({ length: 64 }, () => ({ type: "text_delta" as const, text: "x".repeat(512) })),
      );
    const host = new SessionOutputJournal(root, "siblings", { kind: "host", id: "host-1" });
    const file = join(root, "siblings", "output-journal.jsonl");
    const ino = fs.statSync(file).ino;
    const read = fs.readSync;
    let readBytes = 0;
    const spy = spyOn(fs, "readSync").mockImplementation((...args: any[]) => {
      const size = (read as any)(...args);
      if (fs.fstatSync(args[0]).ino === ino) readBytes += size;
      return size;
    });
    try {
      for (let index = 0; index < 20; index++) {
        run.append({ type: "text_delta", text: "y" });
        host.append({ type: "task_update", task: { id: `n${index}` } } as any);
      }
    } finally {
      spy.mockRestore();
    }
    // A full prefix scan would read the whole ~1.6 MiB journal on every
    // switch; only the small header proof may be re-read.
    expect(readBytes).toBeLessThanOrEqual(40 * 8192);
    expect(fs.statSync(file).size).toBeGreaterThan(1024 * 1024);
    expect(readOutputJournal(root, "siblings").status).toBe("ok");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a synchronous append burst rechecks custody and releases its descriptor at the next yield", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "journal-burst-")));
  try {
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "burst");
    manager.startSessionRun(session.state, "run");
    const writer = new SessionOutputJournal(root, "burst", "run");
    const path = join(root, "burst", "output-journal.jsonl");
    const open = fs.openSync;
    const sync = fs.fsyncSync;
    const descriptors: number[] = [];
    let syncs = 0;
    const opened = spyOn(fs, "openSync").mockImplementation(((...args: any[]) => {
      const fd = (open as any)(...args);
      if (args[0] === path) descriptors.push(fd);
      return fd;
    }) as typeof fs.openSync);
    const flushed = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      syncs++;
      sync(fd);
    });
    const append = () => writer.append({ type: "text_delta", text: "x" });
    try {
      for (let i = 0; i < 12; i++) append();
      expect(syncs).toBe(24);
      expect(descriptors.length).toBe(process.platform === "win32" ? 12 : 1);
      await Promise.resolve();
      expect(() => fs.fstatSync(descriptors.at(-1)!)).toThrow();
      append();
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        fs.chmodSync(path, 0o400);
        expect(append).toThrow();
        fs.chmodSync(path, 0o600);
      }
      append();
      const prior = fs.readFileSync(path);
      fs.renameSync(path, path + ".old");
      fs.writeFileSync(path, prior);
      expect(append).toThrow();
      expect(fs.readFileSync(path + ".old")).toEqual(prior);
      expect(fs.readFileSync(path)).toEqual(prior);
    } finally {
      opened.mockRestore();
      flushed.mockRestore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a warm append rejects a changed admission hash even without a reader or restart", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "journal-admission-"));
  try {
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "owner");
    manager.startSessionRun(session.state, "run");
    const writer = new SessionOutputJournal(root, "owner", "run");
    writer.append({ type: "text_delta", text: "ok" });
    const file = join(root, "owner", "output-journal.jsonl");
    const state = join(root, "owner", "state.json");
    const before = fs.readFileSync(file);
    const metadata = JSON.parse(fs.readFileSync(state, "utf8"));
    metadata.outputJournalHead.hash = "a".repeat(64);
    fs.writeFileSync(state, JSON.stringify(metadata));
    expect(() => writer.append({ type: "text_delta", text: "late" })).toThrow();
    expect(fs.readFileSync(file)).toEqual(before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
