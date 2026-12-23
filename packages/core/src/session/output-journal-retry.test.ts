import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamEvent } from "../types.js";
import { buildWrappedOnStream } from "../engine/run-stream.js";
import { OutputDeltaJournal } from "./output-delta-journal.js";
import { readOutputJournal, SessionOutputJournal } from "./output-journal.js";
import { SessionManager } from "./session-manager.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), "journal-retry-"));
  roots.push(root);
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", "session");
  const run = session.transcript.appendMessage("user", "fixture").id;
  manager.startSessionRun(session.state, run);
  return { root, session, run, writer: new SessionOutputJournal(root, "session", run) };
}
const text = (value: string): StreamEvent => ({ type: "text_delta", text: value });
const denied = (code = "EIO") => Object.assign(new Error("denied " + code), { code });
function texts(root: string) {
  const page = readOutputJournal(root, "session");
  expect(page).toMatchObject({ status: "ok", complete: true });
  return page.frames.map((frame) => (frame.event as { text?: string }).text);
}

test("a write cut short once is finished without losing or repeating the event", () => {
  const f = fixture();
  f.writer.append(text("old"));
  const write = fs.writeSync;
  let failed = false;
  const hook = spyOn(fs, "writeSync").mockImplementation(((
    fd: number,
    data: Buffer,
    ...r: any[]
  ) => {
    if (!failed && data.includes("KEEP")) {
      failed = true;
      (write as any)(fd, data, 0, 40, r[2]);
      throw denied("ENOSPC");
    }
    return (write as any)(fd, data, ...r);
  }) as typeof fs.writeSync);
  try {
    f.writer.append(text("KEEP"));
  } finally {
    hook.mockRestore();
  }
  expect(failed).toBe(true);
  f.writer.append(text("next"));
  expect(texts(f.root)).toEqual(["old", "KEEP", "next"]);
});

test("a flush failure at any step records the event exactly once or reports it", () => {
  let recovered = 0;
  for (let step = 1; step <= 6; step++) {
    const f = fixture();
    f.writer.append(text("old"));
    const sync = fs.fsyncSync;
    let calls = 0;
    const hook = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (++calls === step) throw denied();
      return sync(fd);
    });
    let cursor: string | undefined;
    try {
      cursor = f.writer.append(text("KEEP"));
    } catch {
      /* Reported: the caller fences the run. */
    } finally {
      hook.mockRestore();
    }
    if (cursor) {
      if (calls > step) recovered++;
      expect(texts(f.root)).toEqual(["old", "KEEP"]);
      f.writer.append(text("next"));
      expect(texts(f.root)).toEqual(["old", "KEEP", "next"]);
    } else {
      const { frames } = readOutputJournal(f.root, "session");
      expect(
        frames.filter(({ event }) => (event as { text?: string }).text === "KEEP").length,
      ).toBeLessThan(2);
    }
  }
  expect(recovered).toBeGreaterThan(0);
});

test("a second failure, a damaged prefix and a replaced owner are still reported", () => {
  const twice = fixture();
  twice.writer.append(text("old"));
  const hook = spyOn(fs, "fsyncSync").mockImplementation(() => {
    throw denied();
  });
  try {
    expect(() => twice.writer.append(text("lost"))).toThrow("denied EIO");
  } finally {
    hook.mockRestore();
  }
  // The writer still holds its own place: the next append is clean.
  twice.writer.append(text("after"));
  expect(texts(twice.root)).toEqual(["old", "after"]);

  const damaged = fixture();
  damaged.writer.append(text("old"));
  const file = join(damaged.root, "session", "output-journal.jsonl");
  fs.appendFileSync(file, "foreign bytes\n");
  expect(() => damaged.writer.append(text("new"))).toThrow();
  expect(fs.readFileSync(file, "utf8")).toContain("foreign bytes");

  const replaced = fixture();
  replaced.writer.append(text("old"));
  const manager = new SessionManager(replaced.root);
  manager.startSessionRun(manager.readSessionState("session")!, "another-run");
  expect(() => replaced.writer.append(text("new"))).toThrow("superseded");
});

test("text whose timed flush failed is kept and committed with the next record", async () => {
  const committed: string[][] = [];
  const failures: unknown[] = [];
  let deny = 1;
  const journal = new OutputDeltaJournal({
    commit(events) {
      if (deny-- > 0) throw denied();
      committed.push(events.map((event) => (event as { text: string }).text));
      return events.map((_, i) => "cursor" + i);
    },
    publish() {},
    failed: (error) => failures.push(error),
    flushMs: 5,
  });
  journal.push(text("one ") as never);
  while (deny > 0) await new Promise((resolve) => setTimeout(resolve, 2));
  journal.push(text("two") as never);
  while (!committed.length) await new Promise((resolve) => setTimeout(resolve, 2));
  expect(committed).toEqual([["one two"]]);
  expect(failures).toEqual([]);

  // A disk that stays unwritable is reported after a bounded number of tries.
  deny = Infinity;
  journal.push(text("never") as never);
  while (!failures.length) await new Promise((resolve) => setTimeout(resolve, 2));
  expect(failures).toHaveLength(1);
});

test("a run keeps going after a timed flush that failed twice in a row", async () => {
  const f = fixture();
  let fenced = 0;
  const stream = buildWrappedOnStream({
    getSession: () => f.session,
    setLatestTodos() {},
    userOnStream() {},
    outputJournal: {
      root: f.root,
      getRunId: () => f.run,
      onFailure: () => fenced++,
      deltaFlushMs: 5,
    },
  } as never) as (event: StreamEvent) => void;
  stream({ type: "turn_start" } as never);
  const append = SessionOutputJournal.prototype.appendBatch;
  let calls = 0;
  const hook = spyOn(SessionOutputJournal.prototype, "appendBatch").mockImplementation(function (
    this: SessionOutputJournal,
    events,
  ) {
    if (++calls === 1) throw denied("ELOCKED");
    return append.call(this, events);
  });
  try {
    stream(text("kept"));
    while (calls < 2) await new Promise((resolve) => setTimeout(resolve, 2));
  } finally {
    hook.mockRestore();
  }
  expect(fenced).toBe(0);
  expect(texts(f.root)).toContain("kept");
});
