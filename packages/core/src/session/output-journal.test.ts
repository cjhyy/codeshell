import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as fs from "node:fs";
import { join } from "node:path";
import { SessionManager } from "./session-manager.js";
import {
  readOutputJournal,
  readOutputJournalLegacyBase,
  SessionOutputJournal,
  verifyOutputJournalForRecovery,
} from "./output-journal.js";
import { buildWrappedOnStream } from "../engine/run-stream.js";
import type { StreamEvent } from "../types.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
} from "./item-fold/index.js";
import { OutputDeltaJournal } from "./output-delta-journal.js";
import { clearOutputRecoveryBarrier } from "./output-recovery-barrier.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function fixture(id = "journal-session") {
  const root = mkdtempSync(join(tmpdir(), "codeshell-output-test-"));
  directories.push(root);
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", id);
  const runId = session.transcript.appendMessage("user", "hello").id;
  manager.startSessionRun(session.state, runId);
  const file = join(root, id, "output-journal.jsonl");
  const writer = new SessionOutputJournal(root, id, runId, session.transcript.getEvents()[0].id);
  return { root, manager, session, runId, file, writer, id };
}

describe("Session output journal", () => {
  test("a bounded batch keeps distinct cursors and shares only durable flushes", () => {
    const f = fixture();
    const old = f.writer.append({ type: "text_delta", text: "old" });
    const real = fs.fsyncSync;
    let flushes = 0;
    const spy = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      flushes++;
      real(fd);
    });
    let cursors: string[];
    try {
      cursors = f.writer.appendBatch(
        [1, 2, 3].map((index) => ({ type: "text_delta" as const, text: String(index) })),
      );
    } finally {
      spy.mockRestore();
    }
    expect(flushes).toBe(2);
    expect(new Set(cursors!).size).toBe(3);
    expect(readOutputJournal(f.root, f.id, { through: old }).frames).toHaveLength(1);
    expect(
      readOutputJournal(f.root, f.id, { after: old }).frames.map((frame) => frame.cursor),
    ).toEqual(cursors!);
  });
  test("an open writer appends a batch within a fixed file-operation budget", () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "warm" });
    const names = [
      "openSync",
      "closeSync",
      "readSync",
      "writeSync",
      "fsyncSync",
      "fstatSync",
      "statSync",
      "lstatSync",
      "realpathSync",
      "readFileSync",
      "writeFileSync",
      "renameSync",
      "existsSync",
      "readdirSync",
      "unlinkSync",
      "fchmodSync",
    ] as const;
    const operations = (size: number) => {
      let count = 0;
      const counting = (real: (...args: unknown[]) => unknown) =>
        ((...args: unknown[]) => {
          count++;
          return real(...args);
        }) as any;
      const realpathNative = fs.realpathSync.native;
      const spies = names.map((name) => {
        const real = (fs as any)[name];
        return spyOn(fs, name as any).mockImplementation(counting(real));
      });
      (fs.realpathSync as any).native = counting(realpathNative as any);
      try {
        f.writer.appendBatch(
          Array.from({ length: size }, (_, index) => ({
            type: "text_delta" as const,
            text: String(index),
          })),
        );
      } finally {
        for (const spy of spies) spy.mockRestore();
        (fs.realpathSync as any).native = realpathNative;
      }
      return count;
    };
    // Ownership is proven once per writer; a batch only checks the file stamp,
    // writes and flushes. Per-event work or a full re-validation regresses this.
    const single = operations(1);
    expect(operations(16)).toBe(single);
    expect(single).toBeLessThanOrEqual(36);
  });
  for (const cut of [1, 2])
    test(`batch flush failure ${cut} publishes no cursors and preserves the old proof barrier`, () => {
      const f = fixture();
      f.writer.append({ type: "text_delta", text: "published" });
      const original = readFileSync(f.file),
        real = fs.fsyncSync;
      let flushes = 0;
      const spy = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        if (++flushes === cut) throw new Error("batch flush denied");
        real(fd);
      });
      try {
        expect(() =>
          f.writer.appendBatch([
            { type: "text_delta", text: "never published A" },
            { type: "text_delta", text: "never published B" },
          ]),
        ).toThrow("denied");
      } finally {
        spy.mockRestore();
      }
      expect(readFileSync(f.file).subarray(0, original.length)).toEqual(original);
      const page = readOutputJournal(f.root, f.id);
      if (cut === 1) {
        expect(page.status).toBe("ok");
        expect(page.frames.map((frame) => frame.event)).toEqual([
          { type: "text_delta", text: "published" },
        ]);
        expect(page.uncommittedTail).toBe(true);
      } else expect(page.complete).toBe(false);
    });
  test("deltas publish live without cursors; the journal commits them with the next durable event and at teardown", () => {
    const f = fixture(),
      events: StreamEvent[] = [];
    const wrapped = buildWrappedOnStream({
      getSession: () => f.session,
      setLatestTodos() {},
      outputJournal: {
        root: f.root,
        getRunId: () => f.runId,
        onFailure() {
          throw new Error("unexpected failure");
        },
      },
      userOnStream: (event) => {
        if (event.outputCursor) {
          const proof = readOutputJournal(f.root, f.id, {
            after: event.outputCursor,
            through: event.outputCursor,
          });
          expect(proof.status).toBe("ok");
        }
        events.push(event);
      },
    });
    const appends = spyOn(SessionOutputJournal.prototype, "appendBatch");
    try {
      wrapped({ type: "text_delta", text: "A" });
      wrapped({ type: "text_delta", text: "B" });
      wrapped({ type: "thinking_delta", text: "C" });
      // Live at once, uncursored, and nothing written yet.
      expect(events.map((event) => [event.type, event.outputCursor])).toEqual([
        ["text_delta", undefined],
        ["text_delta", undefined],
        ["thinking_delta", undefined],
      ]);
      // Only the run's synthetic user anchor has been written.
      expect(appends).toHaveBeenCalledTimes(1);
      wrapped({ type: "error", error: "control" });
      // Both merged runs and the control event share one append.
      expect(appends).toHaveBeenCalledTimes(2);
      expect(events.at(-1)).toMatchObject({ type: "error", outputCursor: expect.any(String) });
      wrapped({ type: "text_delta", text: "D" });
      wrapped.finish();
    } finally {
      appends.mockRestore();
    }
    expect(events.at(-1)).toMatchObject({
      type: "output_checkpoint",
      outputCursor: expect.any(String),
    });
    const replay = readOutputJournal(f.root, f.id)
      .frames.map((frame) => frame.event!)
      .filter((event) => event.type !== "session_user_message");
    expect(replay.map((event) => [event.type, "text" in event ? event.text : undefined])).toEqual([
      ["text_delta", "AB"],
      ["thinking_delta", "C"],
      ["error", undefined],
      ["text_delta", "D"],
    ]);
    expect(() => wrapped({ type: "text_delta", text: "too late" })).toThrow("closed");
  });
  test("buffered deltas retain source timestamps and replay uses the original user anchor time", () => {
    const f = fixture();
    const events: StreamEvent[] = [];
    const wrapped = buildWrappedOnStream({
      getSession: () => f.session,
      setLatestTodos() {},
      outputJournal: { root: f.root, getRunId: () => f.runId, onFailure() {} },
      userOnStream: (event) => {
        events.push(event);
      },
    });
    const clock = spyOn(Date, "now").mockReturnValue(1_000);
    try {
      wrapped({ type: "text_delta", text: "first" });
      clock.mockReturnValue(2_000);
      wrapped({ type: "thinking_delta", text: "second" });
      clock.mockReturnValue(3_000);
      wrapped({ type: "turn_complete", reason: "completed" });
    } finally {
      clock.mockRestore();
      wrapped.finish();
    }
    expect(events.map((event) => event.timestamp)).toEqual([1_000, 2_000, 3_000]);
    const replay = readOutputJournal(f.root, f.id).frames.map((frame) => frame.event);
    expect(replay[0]?.timestamp).toBe(
      f.session.transcript.getEvents().find((event) => event.id === f.runId)?.timestamp,
    );
    expect(replay.slice(1).map((event) => event?.timestamp)).toEqual([1_000, 2_000, 3_000]);
  });
  test("timer flush failure latches without unhandled errors and never publishes a checkpoint or success", async () => {
    const f = fixture(),
      events: StreamEvent[] = [];
    let failed = 0;
    const wrapped = buildWrappedOnStream({
      getSession: () => f.session,
      setLatestTodos() {},
      outputJournal: {
        root: f.root,
        getRunId: () => f.runId,
        onFailure() {
          failed++;
        },
        deltaFlushMs: 5,
      },
      userOnStream: (event) => {
        events.push(event);
      },
    });
    wrapped({ type: "text_delta", text: "not yet durable" });
    chmodSync(f.file, 0o400);
    // A storage refusal is tried again a bounded number of times first.
    for (let i = 0; !failed && i < 400; i++) await new Promise((done) => setTimeout(done, 5));
    expect(failed).toBeGreaterThan(0);
    // The live delta was shown; nothing claims it became durable.
    expect(events.map((event) => [event.type, event.outputCursor])).toEqual([
      ["text_delta", undefined],
    ]);
    expect(() => wrapped({ type: "turn_complete", reason: "completed" })).toThrow("incomplete");
    wrapped({ type: "error", error: "failed" });
    wrapped({ type: "turn_complete", reason: "model_error" });
    expect(events).toHaveLength(3);
    expect(
      events
        .slice(1)
        .every((event) => event.outputRecovery === "incomplete" && !event.outputCursor),
    ).toBe(true);
    wrapped.finish();
  });
  test("freezes contiguous bounded pages while subsequent appends advance another head", () => {
    const f = fixture();
    for (let index = 0; index < 12; index++)
      f.writer.append({ type: "text_delta", text: `片段-${index}-🙂` });
    const first = readOutputJournal(f.root, f.id, { maxFrames: 3 });
    expect(first.status).toBe("ok");
    expect(first.complete).toBe(false);
    expect(first.frames.map((frame) => frame.sequence)).toEqual([1, 2, 3]);
    f.writer.append({ type: "text_delta", text: "newer" });
    const sequences = first.frames.map((frame) => frame.sequence);
    let page = first;
    while (!page.complete) {
      page = readOutputJournal(f.root, f.id, {
        after: page.next,
        through: first.through,
        maxFrames: 3,
      });
      expect(page.status).toBe("ok");
      sequences.push(...page.frames.map((frame) => frame.sequence));
    }
    expect(sequences).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expect(readOutputJournal(f.root, f.id).through).not.toBe(first.through);
    expect(
      readOutputJournal(f.root, f.id, { after: first.through, through: first.through }).complete,
    ).toBe(true);
  });
  test("storage scope, file replacement, Session deletion/reuse and stale run owners invalidate cursors", () => {
    const f = fixture();
    const cursor = f.writer.append({ type: "text_delta", text: "before" });
    f.manager.startSessionRun(f.session.state, "next-run");
    expect(() => f.writer.append({ type: "text_delta", text: "late" })).toThrow("superseded");
    const other = fixture("other-session");
    expect(readOutputJournal(other.root, other.id, { after: cursor }).status).toBe(
      "cursor_invalid",
    );
    copyFileSync(f.file, f.file + ".replacement");
    renameSync(f.file + ".replacement", f.file);
    expect(readOutputJournal(f.root, f.id, { after: cursor }).status).toBe("cursor_invalid");
    expect(readOutputJournal(f.root, f.id).status).toBe("cursor_invalid");
    expect(() => new SessionOutputJournal(f.root, f.id, "next-run")).toThrow();
    rmSync(join(f.root, f.id), { recursive: true });
    expect(readOutputJournal(f.root, f.id).status).toBe("unavailable");
    const newSession = f.manager.create(f.root, "fixture", "fixture", f.id);
    f.manager.startSessionRun(newSession.state, "new-run");
    new SessionOutputJournal(f.root, f.id, "new-run").append({ type: "text_delta", text: "fresh" });
    expect(readOutputJournal(f.root, f.id, { after: cursor }).status).toBe("cursor_invalid");
    expect(() => f.writer.append({ type: "text_delta", text: "recreated-late" })).toThrow();
  });
  test("only an uncommitted final tail is isolated; committed interior corruption is never skipped", () => {
    const f = fixture();
    const cursor = f.writer.append({ type: "text_delta", text: "完整🙂" });
    const committed = readFileSync(f.file);
    const tail = Buffer.from([0x7b, 0xe4, 0xb8]);
    appendFileSync(f.file, tail);
    const torn = readOutputJournal(f.root, f.id);
    expect(torn.status).toBe("ok");
    expect(torn.through).toBe(cursor);
    expect(torn.uncommittedTail).toBe(true);
    const recovered = new SessionOutputJournal(f.root, f.id, f.runId);
    expect(readFileSync(f.file)).toEqual(committed);
    const directory = join(f.root, f.id);
    const receiptName = readdirSync(directory).find((name) =>
      /^\.output-repair-.*\.json$/.test(name),
    )!;
    const receipt = JSON.parse(readFileSync(join(directory, receiptName), "utf8"));
    expect(readFileSync(join(directory, receipt.evidence))).toEqual(tail);
    expect(receipt.sha256).toBe(createHash("sha256").update(tail).digest("hex"));
    expect(receipt.published.offset).toBe(committed.length);
    expect(readOutputJournal(f.root, f.id).through).toBe(cursor);
    recovered.append({ type: "text_delta", text: "after crash" });
    const raw = readFileSync(f.file, "utf8");
    writeFileSync(f.file, raw.replace("完整🙂", "changed"));
    expect(readOutputJournal(f.root, f.id).status).toBe("incomplete");
    expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow("continuity");
  });
  test("a committed identity pin fences missing/zero/replaced journals after a cold owner restart", () => {
    for (const mode of ["empty", "missing", "header"] as const) {
      const f = fixture();
      const published = f.writer.append({ type: "text_delta", text: "published-prefix" });
      expect(f.manager.saveState(f.session.state)).toBe(true);
      expect(f.manager.readSessionState(f.id)?.outputJournalIdentity).toEqual(expect.any(String));
      if (mode === "empty") truncateSync(f.file, 0);
      else if (mode === "missing") rmSync(f.file);
      else {
        const text = readFileSync(f.file, "utf8");
        writeFileSync(f.file, text.replace(/"journalId":"[^"]+"/, '"journalId":"replaced"'));
      }
      expect(["incomplete", "cursor_invalid"]).toContain(readOutputJournal(f.root, f.id).status);
      expect(readOutputJournal(f.root, f.id, { after: published }).complete).toBe(false);
      const restarted = new SessionManager(f.root);
      const state = restarted.readSessionState(f.id)!;
      restarted.startSessionRun(state, "new-owner");
      expect(() => new SessionOutputJournal(f.root, f.id, "new-owner")).toThrow();
      if (mode === "empty") expect(statSync(f.file).size).toBe(0);
      if (mode === "missing") expect(existsSync(f.file)).toBe(false);
    }
  });
  test("a live writer cannot ignore a removed/replaced identity pin", () => {
    for (const pin of [undefined, "a".repeat(64)]) {
      const f = fixture();
      f.writer.append({ type: "text_delta", text: "committed" });
      const state = JSON.parse(readFileSync(join(f.root, f.id, "state.json"), "utf8"));
      if (pin === undefined) delete state.outputJournalIdentity;
      else state.outputJournalIdentity = pin;
      writeFileSync(join(f.root, f.id, "state.json"), JSON.stringify(state));
      expect(() => f.writer.append({ type: "text_delta", text: "late" })).toThrow("pin");
      expect(readOutputJournal(f.root, f.id).complete).toBe(false);
    }
  });
  test("cached positions still detect same-size corruption before after, even with restored mtime", () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "before" });
    f.writer.append({ type: "text_delta", text: "second" });
    const first = readOutputJournal(f.root, f.id, { maxFrames: 1 });
    const stat = statSync(f.file);
    writeFileSync(f.file, readFileSync(f.file, "utf8").replace('"before"', '"broken"'));
    utimesSync(f.file, stat.atime, stat.mtime);
    expect(
      readOutputJournal(f.root, f.id, { after: first.next, through: first.through }).status,
    ).toBe("incomplete");
  });
  test("a live writer refuses same-length committed record/header rewrites before publishing another cursor", () => {
    for (const mode of ["record", "header"] as const) {
      const f = fixture();
      f.writer.append({ type: "text_delta", text: "before" });
      f.writer.append({ type: "text_delta", text: "second" });
      const stat = statSync(f.file);
      const raw = readFileSync(f.file, "utf8");
      const lines = raw.split("\n");
      if (mode === "record") lines[1] = lines[1].replace('"before"', '"broken"');
      else {
        const header = JSON.parse(lines[0]);
        header.journalId = `${header.journalId[0] === "a" ? "b" : "a"}${header.journalId.slice(1)}`;
        lines[0] = JSON.stringify(header);
      }
      const changed = lines.join("\n");
      expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(raw));
      writeFileSync(f.file, changed);
      utimesSync(f.file, stat.atime, stat.mtime);
      expect(() => f.writer.append({ type: "text_delta", text: "never published" })).toThrow();
      expect(readFileSync(f.file, "utf8")).toBe(changed);
    }
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "intact" });
    const stat = statSync(f.file);
    utimesSync(f.file, stat.atime, new Date(stat.mtimeMs + 1000));
    expect(f.writer.append({ type: "text_delta", text: "still intact" })).toEqual(
      expect.any(String),
    );
    expect(readOutputJournal(f.root, f.id).status).toBe("ok");
  });
  test("a mutation while assembling a page rechecks header, pin and sticky failure, while allowing a new run owner", () => {
    for (const mode of ["header", "pin", "failure", "run-owner"] as const) {
      const f = fixture();
      f.writer.append({ type: "text_delta", text: "mutation-boundary" });
      const first = readOutputJournal(f.root, f.id);
      expect(first.status).toBe("ok");
      let changed = false;
      const byteLength = Buffer.byteLength;
      // Schedule actual file/state mutations after the cached prefix/header
      // read and frame parse. Do not replace file I/O or its return values.
      const hook = spyOn(Buffer, "byteLength").mockImplementation((value, encoding) => {
        const length = byteLength(value, encoding);
        if (
          !changed &&
          typeof value === "string" &&
          value.includes('"cursor":') &&
          value.includes("mutation-boundary")
        ) {
          changed = true;
          if (mode === "header") {
            const lines = readFileSync(f.file, "utf8").split("\n");
            const header = JSON.parse(lines[0]);
            header.journalId = `${header.journalId[0] === "a" ? "b" : "a"}${header.journalId.slice(1)}`;
            lines[0] = JSON.stringify(header);
            writeFileSync(f.file, lines.join("\n"));
          } else {
            const file = join(f.root, f.id, "state.json");
            const state = JSON.parse(readFileSync(file, "utf8"));
            if (mode === "pin") delete state.outputJournalIdentity;
            else if (mode === "failure") state.outputRecoveryIncomplete = true;
            else state.runId = "new-owner";
            writeFileSync(file, JSON.stringify(state));
          }
        }
        return length;
      });
      try {
        const page = readOutputJournal(f.root, f.id, { through: first.through });
        expect(changed).toBe(true);
        if (mode === "run-owner") expect(page.status).toBe("ok");
        else {
          expect(["incomplete", "cursor_invalid"]).toContain(page.status);
          expect(page.complete).toBe(false);
          expect(page.frames).toEqual([]);
        }
      } finally {
        hook.mockRestore();
      }
    }
  });
  test("an append between the captured size and stamp cannot poison the current-head cache", () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "old prefix" });
    const inode = statSync(f.file).ino;
    const original = fs.fstatSync;
    let appended = false;
    let latest: string | undefined;
    const hook = spyOn(fs, "fstatSync").mockImplementation(((
      fd: number,
      options?: { bigint?: boolean },
    ) => {
      const stat = original(fd, options as never);
      if (!appended && options?.bigint && Number(stat.ino) === inode) {
        appended = true;
        latest = f.writer.append({ type: "text_delta", text: "last durable append" });
        return original(fd, options as never);
      }
      return stat;
    }) as typeof fs.fstatSync);
    try {
      // Appending at the first journal stamp happens after readOutputJournal
      // has captured its scan size. This request may freeze the older prefix.
      expect(readOutputJournal(f.root, f.id).status).toBe("ok");
      expect(appended).toBe(true);
    } finally {
      hook.mockRestore();
    }
    // No further append changes the stamp: a fresh read must see the last
    // published cursor rather than reuse an old head under that newer stamp.
    const current = readOutputJournal(f.root, f.id);
    expect(current.status).toBe("ok");
    expect(current.through).toBe(latest!);
    expect(current.frames.at(-1)?.event).toMatchObject({
      type: "text_delta",
      text: "last durable append",
    });
  });
  test("child forwarding retains origin while the parent commits its own distinct scope", () => {
    const parent = fixture(),
      child = fixture("child-session");
    const origin = child.writer.append({ type: "text_delta", text: "child output" });
    const output: StreamEvent[] = [];
    const wrapped = buildWrappedOnStream({
      getSession: () => parent.session,
      setLatestTodos: () => {},
      userOnStream: (event) => {
        output.push(event);
      },
      outputJournal: { root: parent.root, getRunId: () => parent.runId, onFailure: () => {} },
    });
    wrapped({ type: "text_delta", text: "child output", agentId: "child", outputCursor: origin });
    wrapped.finish();
    expect(output[0].outputOriginCursor).toBe(origin);
    expect(output[0].outputCursor).toBeUndefined();
    const checkpoint = output.at(-1)!;
    expect(checkpoint).toMatchObject({ type: "output_checkpoint", agentId: "child" });
    expect(checkpoint.outputCursor).not.toBe(origin);
    expect(readOutputJournal(parent.root, parent.id).through).toBe(checkpoint.outputCursor);
    expect(readOutputJournal(child.root, child.id).through).toBe(origin);
  });
  test("streamed child deltas merge into one record per run and keep order with parent output", () => {
    const f = fixture();
    const output: StreamEvent[] = [];
    const wrapped = buildWrappedOnStream({
      getSession: () => f.session,
      setLatestTodos: () => {},
      userOnStream: (event) => {
        if (event.outputCursor) {
          const proof = readOutputJournal(f.root, f.id, {
            after: event.outputCursor,
            through: event.outputCursor,
          });
          expect(proof.status).toBe("ok");
        }
        output.push(event);
      },
      outputJournal: { root: f.root, getRunId: () => f.runId, onFailure: () => {} },
    });
    const appends = spyOn(SessionOutputJournal.prototype, "appendBatch");
    try {
      for (let index = 0; index < 130; index++)
        wrapped({ type: "text_delta", text: `c${index}`, agentId: "child" });
      // Every delta is live; none has been written yet.
      expect(appends).toHaveBeenCalledTimes(0);
      expect(output).toHaveLength(130);
      // Switching to parent output commits the child run first (one append),
      // then the parent run writes its synthetic user anchor (another).
      wrapped({ type: "text_delta", text: "parent" });
      expect(appends).toHaveBeenCalledTimes(2);
      wrapped({
        type: "tool_use_start",
        toolCall: { id: "t", toolName: "Read", args: {} },
        agentId: "child",
      } as StreamEvent);
      wrapped.finish();
    } finally {
      appends.mockRestore();
    }
    const visible = output.filter((event) => event.type !== "output_checkpoint");
    expect(visible.map((event) => ("text" in event ? event.text : event.type))).toEqual([
      ...Array.from({ length: 130 }, (_, index) => `c${index}`),
      "parent",
      "tool_use_start",
    ]);
    const replay = readOutputJournal(f.root, f.id)
      .frames.map((frame) => frame.event!)
      .filter((event) => event.type !== "session_user_message");
    expect(replay.map((event) => ("text" in event ? event.text : event.type))).toEqual([
      Array.from({ length: 130 }, (_, index) => `c${index}`).join(""),
      "parent",
      "tool_use_start",
    ]);
  });
  test("a truncated frozen upper bound is invalid and malformed complete records are incomplete", () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "one" });
    const first = readOutputJournal(f.root, f.id);
    const second = f.writer.append({ type: "text_delta", text: "two" });
    truncateSync(
      f.file,
      readFileSync(f.file, "utf8").lastIndexOf("\n", statSync(f.file).size - 2) + 1,
    );
    expect(readOutputJournal(f.root, f.id, { through: second }).status).toBe("incomplete");
    expect(readOutputJournal(f.root, f.id, { through: first.through }).status).toBe("incomplete");
    appendFileSync(f.file, "{broken}\n");
    expect(readOutputJournal(f.root, f.id).status).toBe("incomplete");
  });
  test("large UTF-8 events are bounded fragments and pending final fragments never become coverage", () => {
    const f = fixture();
    const text = "汉🙂".repeat(40_000);
    const cursor = f.writer.append({
      type: "assistant_message",
      message: { role: "assistant", content: text },
    });
    const page = readOutputJournal(f.root, f.id);
    expect(page.status).toBe("ok");
    expect(page.through).toBe(cursor);
    expect(page.frames.length).toBeGreaterThan(2);
    expect(readOutputJournal(f.root, f.id, { through: page.frames[0].cursor }).status).toBe(
      "cursor_invalid",
    );
    expect(
      page.frames.every(
        (frame) => frame.fragment && Buffer.from(frame.fragment.data, "base64").length <= 64 * 1024,
      ),
    ).toBe(true);
    const values = readFileSync(f.file, "utf8").trimEnd().split("\n");
    writeFileSync(f.file, values.slice(0, -1).join("\n") + "\n");
    const damaged = readFileSync(f.file);
    const incompleteGroup = readOutputJournal(f.root, f.id);
    expect(incompleteGroup.status).toBe("incomplete");
    expect(incompleteGroup.frames).toEqual([]);
    expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow(
      "Published output prefix",
    );
    expect(readFileSync(f.file)).toEqual(damaged);
  });
  test("an unpublished partial event is cut only after a copy of it is durable", () => {
    const f = fixture();
    const published = f.writer.append({ type: "text_delta", text: "published" });
    const headFile = join(f.root, f.id, "output-journal-head.json");
    const beforeAttempt = readFileSync(headFile);
    const prefix = readFileSync(f.file);
    f.writer.append({ type: "text_delta", text: "汉🙂".repeat(40_000) });
    // Crash while writing fragments, before committing the publish watermark.
    writeFileSync(headFile, beforeAttempt);
    const lines = readFileSync(f.file, "utf8").trimEnd().split("\n");
    writeFileSync(f.file, lines.slice(0, -1).join("\n") + "\n");
    const tail = readFileSync(f.file).subarray(prefix.length);
    expect(readOutputJournal(f.root, f.id).through).toBe(published);
    expect(readOutputJournal(f.root, f.id).uncommittedTail).toBe(true);
    const restarted = new SessionOutputJournal(f.root, f.id, f.runId);
    expect(readFileSync(f.file)).toEqual(prefix);
    expect(readOutputJournal(f.root, f.id).through).toBe(published);
    const directory = join(f.root, f.id);
    const receiptName = readdirSync(directory).find((name) =>
      /^\.output-repair-.*\.json$/.test(name),
    )!;
    const receipt = JSON.parse(readFileSync(join(directory, receiptName), "utf8"));
    expect(readFileSync(join(directory, receipt.evidence))).toEqual(tail);
    expect(receipt.bytes).toBe(tail.length);
    expect(receipt.published.offset).toBe(prefix.length);
    restarted.append({ type: "text_delta", text: "resumed" });
    expect(readOutputJournal(f.root, f.id).frames.at(-1)?.event?.type).toBe("text_delta");
  });
  test("lost or malformed published watermarks fail closed and whole-state saves preserve the watermark", () => {
    for (const mode of ["missing", "identity", "hash", "position"] as const) {
      const f = fixture();
      const published = f.writer.append({ type: "text_delta", text: "durable" });
      const persisted = f.manager.readSessionState(f.id)!.outputJournalHead;
      expect(persisted?.version).toBe(3);
      expect(persisted?.sequence).toBe(0); // Immutable admission floor, not a per-frame state rewrite.
      expect(f.manager.saveState(f.session.state)).toBe(true);
      expect(f.manager.readSessionState(f.id)!.outputJournalHead).toEqual(persisted);
      const stateFile = join(f.root, f.id, "state.json");
      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      if (mode === "missing") delete state.outputJournalHead;
      else if (mode === "identity") state.outputJournalHead.identity = "a".repeat(64);
      else if (mode === "hash") state.outputJournalHead.hash = "b".repeat(64);
      else state.outputJournalHead.offset = 0;
      writeFileSync(stateFile, JSON.stringify(state));
      const original = readFileSync(f.file);
      expect(readOutputJournal(f.root, f.id).complete).toBe(false);
      expect(readOutputJournal(f.root, f.id, { through: published }).complete).toBe(false);
      expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow();
      expect(() => f.writer.append({ type: "text_delta", text: "late" })).toThrow();
      expect(readFileSync(f.file)).toEqual(original);
    }
  });
  test("repair receipt failure retains the original source and never truncates unpublished bytes", () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "durable" });
    appendFileSync(f.file, "{torn");
    const original = readFileSync(f.file);
    const real = fs.openSync;
    const denied = spyOn(fs, "openSync").mockImplementation(((path: any, ...args: any[]) => {
      if (/\.output-repair-.*\.json$/.test(String(path)))
        throw Object.assign(new Error("repair receipt denied"), { code: "EACCES" });
      return (real as any)(path, ...args);
    }) as any);
    try {
      expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow("receipt denied");
      expect(readFileSync(f.file)).toEqual(original);
    } finally {
      denied.mockRestore();
    }
  });
  test("a lost, replaced, truncated or damaged head never falls back to the admission floor", () => {
    for (const mode of ["missing", "replaced", "truncated", "checksum", "symlink"] as const) {
      const f = fixture();
      const published = f.writer.append({ type: "text_delta", text: "durable" });
      const headFile = join(f.root, f.id, "output-journal-head.json");
      const block = readFileSync(headFile);
      if (mode === "missing") rmSync(headFile);
      else if (mode === "replaced" || mode === "symlink") {
        renameSync(headFile, headFile + ".old");
        if (mode === "replaced") writeFileSync(headFile, block);
        else fs.symlinkSync(headFile + ".old", headFile);
      } else if (mode === "truncated") truncateSync(headFile, 100);
      else {
        block[30] = block[30] === 0x61 ? 0x62 : 0x61;
        writeFileSync(headFile, block);
      }
      const original = readFileSync(f.file);
      expect(readOutputJournal(f.root, f.id).complete).toBe(false);
      expect(readOutputJournal(f.root, f.id, { through: published }).complete).toBe(false);
      expect(() => f.writer.append({ type: "text_delta", text: "late" })).toThrow();
      expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow();
      expect(readFileSync(f.file)).toEqual(original);
    }
  });
  test("a torn head update retains the journal and blocks recovery instead of publishing", () => {
    const f = fixture();
    const published = f.writer.append({ type: "text_delta", text: "durable" });
    const head = statSync(join(f.root, f.id, "output-journal-head.json"));
    const real = fs.writeSync;
    let attempted = false;
    const torn = spyOn(fs, "writeSync").mockImplementation(((fd: number, ...args: any[]) => {
      const at = fs.fstatSync(fd);
      if (at.dev === head.dev && at.ino === head.ino) {
        if (attempted) throw new Error("head write interrupted");
        attempted = true;
        return (real as any)(fd, args[0], args[1], 200, args[3]);
      }
      return (real as any)(fd, ...args);
    }) as any);
    try {
      expect(() => f.writer.append({ type: "text_delta", text: "unpublished" })).toThrow(
        "head write interrupted",
      );
    } finally {
      torn.mockRestore();
    }
    const original = readFileSync(f.file);
    expect(readOutputJournal(f.root, f.id).complete).toBe(false);
    expect(readOutputJournal(f.root, f.id, { through: published }).complete).toBe(false);
    expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow();
    expect(readFileSync(f.file)).toEqual(original);
  });
  test("a whole event whose watermark was never committed is cut, not published or adopted", () => {
    const f = fixture();
    const published = f.writer.append({ type: "text_delta", text: "durable" });
    const prefix = readFileSync(f.file);
    const head = statSync(join(f.root, f.id, "output-journal-head.json"));
    const real = fs.writeSync;
    const denied = spyOn(fs, "writeSync").mockImplementation(((fd: number, ...args: any[]) => {
      const at = fs.fstatSync(fd);
      if (at.dev === head.dev && at.ino === head.ino) throw new Error("watermark commit denied");
      return (real as any)(fd, ...args);
    }) as any);
    try {
      expect(() => f.writer.append({ type: "text_delta", text: "unpublished" })).toThrow(
        "watermark commit denied",
      );
    } finally {
      denied.mockRestore();
    }
    const page = readOutputJournal(f.root, f.id);
    expect(page.through).toBe(published);
    expect(page.frames).toHaveLength(1);
    expect(page.uncommittedTail).toBe(true);
    // Only a moved watermark issues a cursor. This one never moved, so nobody was
    // given the event, and leaving it would refuse every later write.
    const restarted = new SessionOutputJournal(f.root, f.id, f.runId);
    expect(readFileSync(f.file)).toEqual(prefix);
    const next = restarted.append({ type: "text_delta", text: "next" });
    const last = f.writer.append({ type: "text_delta", text: "last" });
    const { frames } = readOutputJournal(f.root, f.id, { after: published });
    expect(frames.map((frame) => frame.cursor)).toEqual([next, last]);
  });
  test("inline watermarks migrate without changing cursors and frame publication does not replace state", () => {
    const f = fixture();
    const published = f.writer.append({ type: "text_delta", text: "inline format" });
    const directory = join(f.root, f.id);
    const headFile = join(directory, "output-journal-head.json");
    const stateFile = join(directory, "state.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    state.outputJournalHead = JSON.parse(readFileSync(headFile, "utf8")).head;
    writeFileSync(stateFile, JSON.stringify(state));
    rmSync(headFile);
    const migrated = new SessionOutputJournal(f.root, f.id, f.runId);
    expect(readOutputJournal(f.root, f.id).through).toBe(published);
    const saved = readFileSync(stateFile);
    const savedIdentity = statSync(stateFile).ino;
    const watermarkIdentity = statSync(headFile).ino;
    migrated.append({ type: "text_delta", text: "same files" });
    expect(readFileSync(stateFile)).toEqual(saved);
    expect(statSync(stateFile).ino).toBe(savedIdentity);
    expect(statSync(headFile).ino).toBe(watermarkIdentity);
    expect(readOutputJournal(f.root, f.id, { after: published }).frames).toHaveLength(1);
  });
  test("output that a newer watermark file covers is not cut on the word of an older inline one", () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "inline format" });
    const directory = join(f.root, f.id);
    const { head } = JSON.parse(readFileSync(join(directory, "output-journal-head.json"), "utf8"));
    f.writer.append({ type: "text_delta", text: "published since" });
    const stateFile = join(directory, "state.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    writeFileSync(stateFile, JSON.stringify({ ...state, outputJournalHead: head }));
    const original = readFileSync(f.file);
    expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow("newer than its Session");
    expect(readFileSync(f.file)).toEqual(original);
  });
  test("a head fsync failure blocks publication and does not silently reuse the old watermark", () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "durable" });
    const head = statSync(join(f.root, f.id, "output-journal-head.json"));
    const real = fs.fsyncSync;
    let failed = false;
    const denied = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      const at = fs.fstatSync(fd);
      if (!failed && at.dev === head.dev && at.ino === head.ino) {
        failed = true;
        throw new Error("head fsync denied");
      }
      return real(fd);
    });
    try {
      expect(() => f.writer.append({ type: "text_delta", text: "unpublished" })).toThrow(
        "head fsync denied",
      );
    } finally {
      denied.mockRestore();
    }
    const original = readFileSync(f.file);
    expect(readOutputJournal(f.root, f.id).complete).toBe(false);
    expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow();
    expect(readFileSync(f.file)).toEqual(original);
  });
  test("complete historical v1 data keeps its cursor during watermark migration; unknown old tails stay intact", () => {
    for (const torn of [false, true]) {
      const f = fixture();
      f.writer.append({ type: "text_delta", text: "historical" });
      const stored = readFileSync(f.file, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      delete stored[0].durableHead;
      const header = JSON.stringify(stored[0]) + "\n";
      const pin = createHash("sha256").update(header).digest("hex");
      const record = stored[1];
      delete record.version;
      record.runId = record.run.id;
      delete record.run;
      record.previousHash = pin;
      delete record.hash;
      record.hash = createHash("sha256").update(JSON.stringify(record)).digest("hex");
      writeFileSync(f.file, header + JSON.stringify(record) + "\n" + (torn ? "{old-torn" : ""));
      const stateFile = join(f.root, f.id, "state.json");
      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      state.outputJournalIdentity = pin;
      delete state.outputJournalHead;
      writeFileSync(stateFile, JSON.stringify(state));
      rmSync(join(f.root, f.id, "output-journal-head.json"));
      const previous = readOutputJournal(f.root, f.id);
      expect(previous.status).toBe("ok");
      expect(previous.frames[0].runId).toBe(f.runId);
      const original = readFileSync(f.file);
      if (torn) {
        expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow(
          "no published watermark",
        );
        expect(readFileSync(f.file)).toEqual(original);
      } else {
        const migrated = new SessionOutputJournal(f.root, f.id, f.runId);
        expect(readOutputJournal(f.root, f.id).through).toBe(previous.through);
        migrated.append({ type: "text_delta", text: "current" });
        const page = readOutputJournal(f.root, f.id, { after: previous.through });
        expect(page.status).toBe("ok");
        expect(page.frames).toHaveLength(1);
        expect(page.frames[0].runId).toBe(f.runId);
      }
    }
  });
  test("legacy cutover requires the exact bounded prefix and never reads a huge later reply", () => {
    const f = fixture();
    const anchor = f.session.transcript.getEvents()[0].id;
    f.session.transcript.appendMessage("assistant", "later".repeat(300_000));
    const base = readOutputJournalLegacyBase(f.root, f.id, anchor);
    expect(base.complete).toBe(true);
    expect(base.events.map((event) => event.id)).toEqual([anchor]);
    expect(readOutputJournalLegacyBase(f.root, f.id, "missing")).toEqual({
      complete: false,
      events: [],
    });
    expect(readOutputJournalLegacyBase(f.root, "../escape", anchor).complete).toBe(false);
  });
  test("whole-event rotation keeps previously published and frozen cursors in the same domain", () => {
    const f = fixture();
    const huge = { type: "text_delta" as const, text: "x".repeat(15 * 1024 * 1024) };
    const originalInode = statSync(f.file).ino;
    const first = f.writer.append(huge);
    for (let index = 0; index < 6; index++) f.writer.append(huge);
    expect(statSync(f.file).ino).toBe(originalInode);
    expect(statSync(f.file).size).toBeLessThan(16 * 1024 * 1024);
    const frozen = readOutputJournal(f.root, f.id, { after: first, through: first });
    expect(frozen.status).toBe("ok");
    expect(frozen.complete).toBe(true);
    expect(frozen.through).toBe(first);
    const restarted = new SessionOutputJournal(f.root, f.id, f.runId);
    const latest = restarted.append({ type: "text_delta", text: "after rotation" });
    expect(readOutputJournal(f.root, f.id, { after: latest, through: latest }).complete).toBe(true);
  });
  test("archive follows the existing read policy; ephemeral Sessions create no journal", () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "archived" });
    f.manager.setSessionArchived(f.id, Date.now());
    expect(readOutputJournal(f.root, f.id).status).toBe("ok");
    const local = f.manager.create(
      f.root,
      "fixture",
      "fixture",
      "ephemeral-output",
      null,
      undefined,
      "work",
      true,
    );
    const runId = local.transcript.appendMessage("user", "private").id;
    f.manager.startSessionRun(local.state, runId);
    const events: StreamEvent[] = [];
    buildWrappedOnStream({
      getSession: () => local,
      setLatestTodos: () => {},
      userOnStream: (event) => {
        events.push(event);
      },
      outputJournal: {
        root: f.root,
        getRunId: () => runId,
        onFailure: () => {
          throw new Error("must not happen");
        },
      },
    })({ type: "text_delta", text: "process-local" });
    expect(events[0].outputCursor).toBeUndefined();
    expect(existsSync(join(f.root, local.state.sessionId))).toBe(false);
    expect(readOutputJournal(f.root, local.state.sessionId).status).toBe("unavailable");
  });
  test("persistence/budget failure fences ordinary events and never publishes completed", () => {
    const f = fixture();
    const published: StreamEvent[] = [];
    const wrapped = buildWrappedOnStream({
      getSession: () => f.session,
      setLatestTodos: () => {},
      userOnStream: (event) => {
        published.push(event);
      },
      outputJournal: {
        root: f.root,
        getRunId: () => f.runId,
        onFailure: () => {
          f.manager.updateSessionState(f.id, { outputRecoveryIncomplete: true }, f.runId);
        },
      },
    });
    expect(() =>
      wrapped({
        type: "tool_result",
        result: { id: "big", result: "x".repeat(16 * 1024 * 1024 + 1) },
      } as StreamEvent),
    ).toThrow("16 MiB");
    expect(published).toEqual([]);
    expect(() => wrapped({ type: "turn_complete", reason: "completed" })).toThrow("incomplete");
    wrapped({ type: "error", error: "storage unavailable" });
    wrapped({ type: "turn_complete", reason: "model_error" });
    expect(published.map((event) => event.outputRecovery)).toEqual(["incomplete", "incomplete"]);
    expect(readOutputJournal(f.root, f.id).status).toBe("incomplete");
  });
  test("a physical write denial cannot publish a cursor or a completed event", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const f = fixture();
    chmodSync(f.file, 0o400);
    try {
      expect(() => f.writer.append({ type: "text_delta", text: "denied" })).toThrow();
    } finally {
      chmodSync(f.file, 0o600);
    }
    expect(readOutputJournal(f.root, f.id).frames).toEqual([]);
  });
  test("rejects malformed options and too-small byte pages without inventing empty completeness", () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "hello" });
    for (const options of [
      { maxFrames: 0 },
      { maxBytes: 1 },
      { maxBytes: 1024 * 1024 + 1 },
      { after: "invalid" },
      { through: null },
    ]) {
      const page = readOutputJournal(f.root, f.id, options as any);
      expect(page.status).toBe("cursor_invalid");
      expect(page.complete).toBe(false);
    }
  });
});

describe("OutputDeltaJournal", () => {
  function deltaHarness(flushMs = 60_000) {
    const committed: StreamEvent[][] = [];
    const live: StreamEvent[] = [];
    let next = 0;
    const journal = new OutputDeltaJournal({
      commit: (events) => {
        committed.push(events);
        return events.map(() => `c${++next}`);
      },
      publish: (event) => live.push(event),
      flushMs,
    });
    return { journal, committed, live };
  }

  for (const type of ["text_delta", "thinking_delta", "tool_use_args_delta"] as const) {
    test(`${type} keeps the CLI channel and item boundaries on commit and flush`, () => {
      const { journal, committed, live } = deltaHarness();
      const push = (channel: "roomAgent" | "fileTracker", itemId: string, text: string) => {
        const meta = { runId: "r", itemSource: { channel, itemId } };
        journal.push(
          type === "tool_use_args_delta"
            ? { type, toolCallId: "t", args: { text }, ...meta }
            : { type, text, ...meta },
        );
      };
      push("roomAgent", "one", "one");
      push("roomAgent", "two", "two");
      push("fileTracker", "two", "a");
      push("fileTracker", "two", "ab");
      expect(live.map((e) => e.outputCursor)).toEqual([undefined, undefined, undefined, undefined]);
      expect(committed).toHaveLength(0);
      journal.flush();
      expect(
        committed
          .flat()
          .map((e) => [
            e.itemSource?.channel,
            e.itemSource?.itemId,
            "args" in e ? e.args.text : "text" in e ? e.text : undefined,
          ]),
      ).toEqual([
        ["roomAgent", "one", "one"],
        ["roomAgent", "two", "two"],
        ["fileTracker", "two", type === "tool_use_args_delta" ? "ab" : "aab"],
      ]);
      expect(live.at(-1)).toEqual({ type: "output_checkpoint", outputCursor: "c3" });
      push("roomAgent", "one", "one");
      push("roomAgent", "two", "two");
      expect(journal.commitWith({ type: "turn_complete", reason: "completed" })).toBe("c6");
      expect(committed[1]!.map((e) => e.itemSource?.itemId)).toEqual(["one", "two", undefined]);
    });
  }

  test("folding committed CLI blocks agrees with live fragments across JSON checkpoints", () => {
    const { journal, committed, live } = deltaHarness();
    const source = { channel: "roomAgent", itemId: "m" } as const;
    const chunks = ["中".repeat(21844), "😀", "甲", "乙"];
    for (const [blockIndex, parts] of [chunks, ["x", "y"]].entries()) {
      for (const text of parts)
        journal.push({
          type: "text_delta",
          text,
          runId: "r",
          itemSource: { ...source, blockIndex },
        });
    }
    journal.flush();
    const project = (events: StreamEvent[]) => {
      const snapshot = createFoldSnapshot();
      let state = createFoldState("s");
      for (const event of events) {
        // One authoritative journal position per merged run, independent of chunk count.
        const ordinal = (event.itemSource?.blockIndex ?? 0) + 1;
        applyFoldOps(snapshot, foldEvent(state, { event, ordinal }));
        state = JSON.parse(JSON.stringify(state));
      }
      return listTurns(snapshot);
    };
    const durable = project(committed.flat());
    expect(durable[0]!.items).toMatchObject([
      { itemId: "m:block:0", text: { truncated: true, totalLength: 65542 } },
      { itemId: "m:block:1", text: { text: "xy" } },
    ]);
    expect(project(live)).toEqual(durable);
  });

  test("contiguous deltas of one slot merge; a slot change starts a new record", () => {
    const { journal, committed, live } = deltaHarness();
    journal.push({ type: "text_delta", text: "a", tokens: 1, timestamp: 10 });
    journal.push({ type: "text_delta", text: "b", tokens: 2, timestamp: 20 });
    journal.push({ type: "text_delta", text: "x", agentId: "child" });
    journal.push({ type: "thinking_delta", text: "t" });
    journal.push({ type: "text_delta", text: "c", runId: "other" });
    expect(live.map((event) => event.outputCursor)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    const cursor = journal.commitWith({ type: "turn_complete", reason: "completed" });
    expect(cursor).toBe("c5");
    expect(committed).toHaveLength(1);
    expect(committed[0]).toEqual([
      { type: "text_delta", text: "ab", tokens: 3, timestamp: 10, outputCursor: undefined },
      { type: "text_delta", text: "x", agentId: "child", outputCursor: undefined },
      { type: "thinking_delta", text: "t", outputCursor: undefined },
      { type: "text_delta", text: "c", runId: "other", outputCursor: undefined },
      { type: "turn_complete", reason: "completed" },
    ]);
  });

  test("tool argument snapshots keep only the newest per call", () => {
    const { journal, committed } = deltaHarness();
    journal.push({ type: "tool_use_args_delta", toolCallId: "t1", args: { a: 1 } });
    journal.push({ type: "tool_use_args_delta", toolCallId: "t1", args: { a: 1, b: 2 } });
    journal.push({ type: "tool_use_args_delta", toolCallId: "t2", args: { z: 1 } });
    journal.flush();
    expect(committed[0].map((event) => (event as { args: unknown }).args)).toEqual([
      { a: 1, b: 2 },
      { z: 1 },
    ]);
  });

  test("a long run splits at the record bound and flushes before the batch bound", () => {
    const { journal, committed, live } = deltaHarness();
    const chunk = "x".repeat(16 * 1024);
    for (let index = 0; index < 13; index++) journal.push({ type: "text_delta", text: chunk });
    // 13 x 16 KiB: records of at most 64 KiB, flushed once 192 KiB is pending.
    expect(committed).toHaveLength(1);
    expect(committed[0].map((event) => (event as { text: string }).text.length)).toEqual([
      65536, 65536, 65536,
    ]);
    // The checkpoint follows the twelfth delta, before the thirteenth goes live.
    expect(live[12]).toEqual({ type: "output_checkpoint", outputCursor: "c3" });
    expect(live[13]).toMatchObject({ type: "text_delta", outputCursor: undefined });
    journal.flush();
    expect(committed[1].map((event) => (event as { text: string }).text.length)).toEqual([16384]);
  });

  test("a large durable event commits after the pending runs instead of in their batch", () => {
    const { journal, committed } = deltaHarness();
    journal.push({ type: "text_delta", text: "before" });
    const big = { type: "tool_result", result: { id: "r", result: "y".repeat(300 * 1024) } };
    journal.commitWith(big as StreamEvent);
    expect(committed.map((batch) => batch.map((event) => event.type))).toEqual([
      ["text_delta"],
      ["tool_result"],
    ]);
  });

  test("the timer journals a quiet run and announces its cursor", async () => {
    const { journal, committed, live } = deltaHarness(5);
    journal.push({ type: "text_delta", text: "slow", agentId: "child" });
    await new Promise((done) => setTimeout(done, 30));
    expect(committed).toHaveLength(1);
    expect(live.at(-1)).toEqual({
      type: "output_checkpoint",
      agentId: "child",
      outputCursor: "c1",
    });
    expect(journal.hasPending).toBe(false);
  });
});

describe("output failure barrier recovery", () => {
  const fenced = () => {
    const f = fixture("barrier-session");
    f.writer.append({ type: "text_delta", text: "answer" });
    f.writer.append({ type: "turn_complete", reason: "completed" });
    f.manager.updateSessionState(
      f.id,
      { status: "model_error", outputRecoveryIncomplete: true },
      f.runId,
    );
    return f;
  };

  test("a complete journal proves itself past the barrier, and only the proof clears it", () => {
    const f = fenced();
    expect(readOutputJournal(f.root, f.id).status).toBe("incomplete");
    const proof = verifyOutputJournalForRecovery(f.root, f.id);
    expect(proof).toMatchObject({ ok: true, lastTerminal: "completed" });
    // An ordinary field write can never lift the sticky barrier.
    f.manager.updateSessionState(f.id, { outputRecoveryIncomplete: false });
    expect(f.manager.readSessionState(f.id)?.outputRecoveryIncomplete).toBe(true);
    const revision = f.manager.readSessionState(f.id)!.stateRevision!;
    expect(clearOutputRecoveryBarrier(f.root, f.id, () => ({ status: "completed" }))).toBe(true);
    const state = f.manager.readSessionState(f.id)!;
    expect(state.outputRecoveryIncomplete).toBeUndefined();
    expect(state.status).toBe("completed");
    expect(state.stateRevision).toBe(revision + 1);
    expect(readOutputJournal(f.root, f.id).status).toBe("ok");
    expect(clearOutputRecoveryBarrier(f.root, f.id, () => ({ status: "completed" }))).toBe(false);
  });

  test("a Session whose very first output could not be stored has nothing to prove", () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-output-test-"));
    directories.push(root);
    const manager = new SessionManager(root);
    const session = manager.create(root, "fixture", "fixture", "first");
    const runId = session.transcript.appendMessage("user", "hello").id;
    manager.startSessionRun(session.state, runId);
    writeFileSync(join(root, "first", "output-journal.jsonl"), '{"version":1,"cut');
    manager.updateSessionState("first", { status: "model_error", outputRecoveryIncomplete: true });
    const proof = verifyOutputJournalForRecovery(root, "first");
    expect(proof).toEqual({ ok: true, coverageIdentity: expect.any(String) });
    clearOutputRecoveryBarrier(root, "first", () => ({ status: "aborted_streaming" }));
    new SessionOutputJournal(root, "first", runId).append({ type: "text_delta", text: "answer" });
    const { status, coverageIdentity } = readOutputJournal(root, "first");
    expect({ ok: status === "ok", coverageIdentity }).toEqual(proof as never);
  });

  test("a run's end is found however much its background work recorded after it", () => {
    const f = fixture("background-session");
    f.writer.append({ type: "text_delta", text: "answer" });
    f.writer.append({ type: "turn_complete", reason: "completed" });
    const background = new SessionOutputJournal(f.root, f.id, { kind: "host", id: "background" });
    for (let batch = 0; batch < 9; batch++)
      background.appendBatch(
        Array.from({ length: 64 }, (_, index) => ({
          type: "text_delta" as const,
          text: `${batch}:${index}`,
          agentId: "child",
        })),
      );
    f.manager.updateSessionState(f.id, { outputRecoveryIncomplete: true });
    expect(verifyOutputJournalForRecovery(f.root, f.id)).toMatchObject({
      ok: true,
      lastTerminal: "completed",
    });
    // A later run that recorded no end did not end like the one before it.
    f.manager.updateSessionState(f.id, { runId: "later" });
    expect(verifyOutputJournalForRecovery(f.root, f.id)).toEqual({
      ok: true,
      coverageIdentity: expect.any(String),
    });
  });

  test("recovery scans a long unfinished run once, including after a cached terminal", () => {
    const f = fixture("long-recovery");
    f.writer.append({ type: "turn_complete", reason: "completed" });
    expect(readOutputJournal(f.root, f.id).status).toBe("ok");
    const next = f.session.transcript.appendMessage("user", "next").id;
    f.manager.startSessionRun(f.session.state, next);
    const writer = new SessionOutputJournal(f.root, f.id, next);
    for (let i = 0; i < 7; i++) writer.append({ type: "text_delta", text: "x".repeat(900_000) });
    f.manager.updateSessionState(f.id, { status: "model_error", outputRecoveryIncomplete: true });
    const read = fs.readSync;
    let bytes = 0;
    const spy = spyOn(fs, "readSync").mockImplementation(((...args: any[]) => {
      const n = (read as any)(...args);
      bytes += n;
      return n;
    }) as typeof fs.readSync);
    try {
      const prove = () => verifyOutputJournalForRecovery(f.root, f.id);
      expect(prove()).toEqual({ ok: true, coverageIdentity: expect.any(String) });
      // Force a cold scan and ensure it agrees with the incrementally extended proof.
      utimesSync(f.file, new Date(), new Date(Date.now() + 2_000));
      expect(prove()).toEqual({ ok: true, coverageIdentity: expect.any(String) });
    } finally {
      spy.mockRestore();
    }
    expect(bytes).toBeLessThan(statSync(f.file).size * 2);
  });

  test("a recovery whose state lease was replaced preserves the other writer's state and lock", () => {
    const f = fenced();
    const path = join(f.root, f.id, "state.json");
    const lock = path + ".lock";
    expect(() =>
      clearOutputRecoveryBarrier(f.root, f.id, () => {
        renameSync(lock, lock + ".old");
        fs.mkdirSync(lock);
        const state = JSON.parse(readFileSync(path, "utf8"));
        writeFileSync(path, JSON.stringify({ ...state, title: "new title" }));
        return { status: "completed" };
      }),
    ).toThrow(/lease|lock/i);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      outputRecoveryIncomplete: true,
      title: "new title",
    });
    expect(statSync(lock).isDirectory()).toBe(true);
  });

  test("a damaged tail, a refused proof or a live run keep the barrier", () => {
    const f = fenced();
    fs.appendFileSync(f.file, "invalid journal tail\n");
    expect(verifyOutputJournalForRecovery(f.root, f.id).ok).toBe(false);
    expect(() =>
      clearOutputRecoveryBarrier(f.root, f.id, () => {
        throw new Error("refused");
      }),
    ).toThrow("refused");
    expect(f.manager.readSessionState(f.id)).toMatchObject({
      status: "model_error",
      outputRecoveryIncomplete: true,
    });
    f.manager.updateSessionState(f.id, { status: "active" });
    expect(clearOutputRecoveryBarrier(f.root, f.id, () => ({ status: "completed" }))).toBe(false);
    expect(f.manager.readSessionState(f.id)?.outputRecoveryIncomplete).toBe(true);
  });
});
