import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamEvent } from "../types.js";
import { buildWrappedOnStream } from "../engine/run-stream.js";
import { OutputDeltaJournal } from "./output-delta-journal.js";
import {
  discardUnpublishedOutputTail,
  readOutputJournal,
  SessionOutputJournal,
  verifyOutputJournalForRecovery,
} from "./output-journal.js";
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

test("a live writer goes on past what another writer of its Session left unpublished", () => {
  const f = fixture();
  f.writer.append(text("old"));
  const sibling = new SessionOutputJournal(f.root, "session", { kind: "host", id: "sibling" });
  const head = fs.statSync(join(f.root, "session", "output-journal-head.json"));
  const write = fs.writeSync;
  const hook = spyOn(fs, "writeSync").mockImplementation(((fd: number, ...rest: any[]) => {
    if (fs.fstatSync(fd).ino === head.ino) throw denied();
    return (write as any)(fd, ...rest);
  }) as typeof fs.writeSync);
  try {
    expect(() => sibling.append(text("LOST"))).toThrow("denied EIO");
  } finally {
    hook.mockRestore();
  }
  expect(readOutputJournal(f.root, "session").uncommittedTail).toBe(true);
  f.writer.append(text("next"));
  sibling.append(text("last"));
  expect(texts(f.root)).toEqual(["old", "next", "last"]);
});

test("an append that failed only after its watermark moved is reported, never repeated", () => {
  const f = fixture();
  f.writer.append(text("old"));
  const sibling = new SessionOutputJournal(f.root, "session", { kind: "host", id: "sibling" });
  const head = fs.statSync(join(f.root, "session", "output-journal-head.json"));
  const { fsyncSync, lstatSync } = { ...fs };
  let published = false;
  const hooks = [
    spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      fsyncSync(fd);
      if (fs.fstatSync(fd).ino === head.ino) published = true;
    }),
    spyOn(fs, "lstatSync").mockImplementation(((...args: [string]) => {
      if (published) {
        published = false;
        throw denied("EMFILE");
      }
      return lstatSync(...args);
    }) as typeof fs.lstatSync),
  ];
  try {
    expect(() => f.writer.append(text("KEEP"))).toThrow("may already be published");
  } finally {
    for (const hook of hooks) hook.mockRestore();
  }
  sibling.append(text("next"));
  f.writer.append(text("last"));
  expect(texts(f.root)).toEqual(["old", "KEEP", "next", "last"]);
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

test("a tail left by a full disk is cut behind the barrier and kept as evidence", () => {
  for (const whole of [false, true]) {
    const f = fixture();
    f.writer.append(text("old"));
    const write = fs.writeSync;
    let full = false;
    const hook = spyOn(fs, "writeSync").mockImplementation(((
      fd: number,
      data: Buffer,
      ...r: any[]
    ) => {
      if (full || !data.includes("LOST")) throw denied("ENOSPC");
      full = true;
      (write as any)(fd, data, 0, whole ? data.length : 40, r[2]);
      throw denied("ENOSPC");
    }) as typeof fs.writeSync);
    try {
      expect(() => f.writer.append(text("LOST"))).toThrow("denied ENOSPC");
    } finally {
      hook.mockRestore();
    }
    expect(() => discardUnpublishedOutputTail(f.root, "session")).toThrow("recovery barrier");
    const manager = new SessionManager(f.root);
    manager.updateSessionState("session", {
      status: "model_error",
      outputRecoveryIncomplete: true,
    });
    const proof = () => verifyOutputJournalForRecovery(f.root, "session");
    expect(proof()).toEqual({ ok: false, reason: "uncommitted_tail" });
    const file = join(f.root, "session", "output-journal.jsonl");
    const original = fs.readFileSync(file, "utf8");
    discardUnpublishedOutputTail(f.root, "session");
    expect(proof()).toMatchObject({ ok: true, tailCut: true });
    const kept = fs.readFileSync(file, "utf8");
    expect(kept).not.toContain("LOST");
    const evidence = fs
      .readdirSync(join(f.root, "session"))
      .filter((name) => name.endsWith(".evidence.jsonl"));
    expect(evidence.map((name) => fs.readFileSync(join(f.root, "session", name), "utf8"))).toEqual([
      original.slice(kept.length),
    ]);
  }
});

test("behind the barrier a full disk may drop the evidence of a repair, never its receipt", () => {
  const f = fixture();
  f.writer.append(text("old"));
  const directory = join(f.root, "session");
  const file = join(directory, "output-journal.jsonl");
  const published = fs.readFileSync(file, "utf8");
  fs.appendFileSync(file, '{"version":2,"cut');
  new SessionManager(f.root).updateSessionState("session", {
    status: "model_error",
    outputRecoveryIncomplete: true,
  });
  const original = fs.readFileSync(file, "utf8");
  const files = fs.readdirSync(directory).sort();
  const write = fs.writeSync;
  const repairRefusing = (...refused: string[]) => {
    const hook = spyOn(fs, "writeSync").mockImplementation(((
      fd: number,
      data: Buffer,
      ...r: any[]
    ) => {
      if (!refused.some((part) => data.includes(part))) return (write as any)(fd, data, ...r);
      (write as any)(fd, data, 0, 10, r[2]);
      throw denied("ENOSPC");
    }) as typeof fs.writeSync);
    try {
      discardUnpublishedOutputTail(f.root, "session");
    } finally {
      hook.mockRestore();
    }
  };
  expect(() => repairRefusing('"cut', '"unpublished-final-tail"')).toThrow("ENOSPC");
  expect(fs.readFileSync(file, "utf8")).toBe(original);
  // Nothing of the attempt stays to fill the disk further.
  expect(fs.readdirSync(directory).sort()).toEqual(files);

  repairRefusing('"cut');
  expect(fs.readFileSync(file, "utf8")).toBe(published);
  expect(verifyOutputJournalForRecovery(f.root, "session")).toMatchObject({
    ok: true,
    tailCut: true,
  });
  expect(fs.readdirSync(directory).filter((name) => name.includes(".evidence."))).toEqual([]);
});

test("damage before or after the published head is never cut away", () => {
  for (const damage of [
    (file: string) => fs.appendFileSync(file, "foreign bytes\n"),
    (file: string) =>
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"old"', '"odd"')),
  ]) {
    const f = fixture();
    f.writer.append(text("old"));
    const file = join(f.root, "session", "output-journal.jsonl");
    damage(file);
    new SessionManager(f.root).updateSessionState("session", { outputRecoveryIncomplete: true });
    const before = fs.readFileSync(file, "utf8");
    expect(verifyOutputJournalForRecovery(f.root, "session").ok).toBe(false);
    expect(() => discardUnpublishedOutputTail(f.root, "session")).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  }
});

test("a run stopped by a full disk says so instead of naming the recovery barrier", () => {
  const f = fixture();
  const shown: StreamEvent[] = [];
  const stream = buildWrappedOnStream({
    getSession: () => f.session,
    setLatestTodos() {},
    userOnStream: (event: StreamEvent) => shown.push(event),
    outputJournal: { root: f.root, getRunId: () => f.run, onFailure() {} },
  } as never) as (event: StreamEvent) => void;
  const hook = spyOn(SessionOutputJournal.prototype, "appendBatch").mockImplementation(() => {
    throw denied("ENOSPC");
  });
  try {
    expect(() => stream({ type: "turn_start" } as never)).toThrow("ENOSPC");
  } finally {
    hook.mockRestore();
  }
  stream({ type: "error", error: "Session output recovery is incomplete" });
  expect(shown).toHaveLength(1);
  expect(shown[0]).toMatchObject({ type: "error", outputRecovery: "incomplete" });
  const { error } = shown[0] as { error: string };
  expect(error).toContain("磁盘空间已满");
  expect(error).toContain("disk is full");
});

for (const race of ["title", "unlinked", "unconfirmed", "successor", "corrupt"] as const) {
  test("a state replacement while opening the first run output: " + race, () => {
    const f = fixture();
    const other = new SessionManager(f.root);
    const file = fs.realpathSync(join(f.root, "session", "state.json"));
    const journal = join(f.root, "session", "output-journal.jsonl");
    const before = fs.readFileSync(journal);
    let fenced = 0;
    const stream = buildWrappedOnStream({
      getSession: () => f.session,
      setLatestTodos() {},
      userOnStream() {},
      outputJournal: { root: f.root, getRunId: () => f.run, onFailure: () => fenced++ },
    } as never) as (event: StreamEvent) => void;
    const stat = fs.lstatSync;
    let replaced = false;
    const hook = spyOn(fs, "lstatSync").mockImplementation(((...args: [string]) => {
      if (!replaced && args[0] === file) {
        replaced = true;
        if (race === "unlinked" || race === "unconfirmed") {
          const old = stat(file, { bigint: true });
          if (race === "unlinked") other.updateSessionState("session", { title: "new" }, f.run);
          // A lookup can resolve the old name just before rename, then
          // sample its metadata after the old file loses its last link.
          return Object.assign(old, { nlink: 0n, ctimeNs: old.ctimeNs + 1n });
        }
        if (race === "title") other.updateSessionState("session", { title: "new" }, f.run);
        if (race === "successor") other.startSessionRun(other.readSessionState("session")!, "next");
        if (race === "corrupt") {
          fs.writeFileSync(file + ".new", "{");
          fs.renameSync(file + ".new", file);
        }
      }
      return stat(...args);
    }) as typeof fs.lstatSync);
    try {
      const first = () => stream({ type: "turn_start" } as never);
      if (race === "title" || race === "unlinked") first();
      else expect(first).toThrow();
    } finally {
      hook.mockRestore();
    }
    expect(replaced).toBe(true);
    if (race !== "title" && race !== "unlinked") {
      expect(fenced).toBe(1);
      expect(fs.readFileSync(journal)).toEqual(before);
      return;
    }
    expect(fenced).toBe(0);
    expect(other.readSessionState("session")?.title).toBe("new");
    const page = readOutputJournal(f.root, "session");
    expect(page.frames.map(({ event }) => event.type)).toEqual(["session_user_message", "turn_start"]);
  });
}
