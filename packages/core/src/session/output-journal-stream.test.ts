import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journalEvents } from "../../../../tests/helpers/session-v2/replay-journal.js";
import type { StreamEvent } from "../types.js";
import { outputCoverageIncarnation } from "./output-coverage-state.js";
import { readOutputJournal, SessionOutputJournal } from "./output-journal.js";
import {
  readPublishedOutputStream,
  type OutputStreamEvent,
  type OutputStreamOptions,
} from "./output-journal-stream.js";
import { SessionManager } from "./session-manager.js";

// Synthetic placeholder data only: no real paths, prompts or usage figures.
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(id = "stream-session", root?: string) {
  if (!root) {
    root = fs.mkdtempSync(join(tmpdir(), "codeshell-stream-test-"));
    directories.push(root);
  }
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", id);
  const runId = session.transcript.appendMessage("user", "fixture").id;
  manager.startSessionRun(session.state, runId);
  const directory = join(root, id);
  const f = {
    root,
    id,
    runId,
    directory,
    writer: new SessionOutputJournal(root, id, runId),
    append: (event: Record<string, unknown>) => f.writer.append(event as StreamEvent),
    /** A second owner of the same file, as another worker process would be. */
    sibling: () => new SessionOutputJournal(root!, id, { kind: "host", id: "sibling" }),
    read(options: OutputStreamOptions = {}) {
      const events: OutputStreamEvent[] = [];
      const result = readPublishedOutputStream(root!, id, options, (event) => events.push(event));
      return { result, events };
    },
    ok(options: OutputStreamOptions = {}) {
      const { result, events } = f.read(options);
      if (result.status !== "ok") throw new Error(`${result.status}: ${result.reason}`);
      return { result, events };
    },
    payloadFiles: () =>
      fs
        .readdirSync(directory)
        .filter((name) => name === "output-journal.jsonl" || name.startsWith("output-segment-"))
        .map((name) => join(directory, name)),
  };
  return f;
}
type Fixture = ReturnType<typeof fixture>;

/** Bytes actually read from the journal payload files, by offset. */
function measure<T>(f: Fixture, run: () => T): { value: T; bytes: number; lowest: number } {
  const inodes = new Set(f.payloadFiles().map((path) => fs.statSync(path).ino));
  const read = fs.readSync;
  let bytes = 0;
  let lowest = Infinity;
  const spy = spyOn(fs, "readSync").mockImplementation(((...args: any[]) => {
    const n = (read as any)(...args);
    if (inodes.has(fs.fstatSync(args[0]).ino)) {
      bytes += n;
      if (n) lowest = Math.min(lowest, Number(args[4]));
    }
    return n;
  }) as typeof fs.readSync);
  try {
    return { value: run(), bytes, lowest };
  } finally {
    spy.mockRestore();
  }
}

function seed(f: Fixture): void {
  const runId = f.runId;
  f.append({ type: "session_started", sessionId: f.id, promptTokens: 0, runId, timestamp: 1000 });
  f.append({ type: "session_user_message", text: "placeholder", runId, clientMessageId: "c-1" });
  f.append({ type: "text_delta", text: "Partial ", runId });
  // One event of several physical frames, split inside multi-byte characters.
  f.append({ type: "text_delta", text: "é中😀".repeat(30_000), runId });
  f.append({ type: "usage_update", runId } as Record<string, unknown>);
  f.append({ type: "text_delta", text: "tail", runId });
}

test("streams whole events up to the frozen published head with exact physical positions", () => {
  const f = fixture();
  seed(f);
  const expected = [...journalEvents(f.root, f.id)];
  const { result, events } = f.ok();
  expect(events.map((entry) => entry.event)).toEqual(expected.map((entry) => entry.event));
  // The ordinal is the last physical frame; a fragmented event stays one event.
  expect(events.map((entry) => entry.through.sequence)).toEqual(
    expected.map((entry) => entry.sequence),
  );
  const large = events[3]!;
  expect(large.through.sequence - large.from.sequence).toBeGreaterThan(2);
  expect(events.every((entry) => entry.runId === f.runId && !entry.producer)).toBe(true);
  for (const [index, entry] of events.entries()) {
    expect(entry.from).toEqual(index ? events[index - 1]!.through : result.floor);
    expect(entry.through.offset).toBeGreaterThan(entry.from.offset);
  }
  expect(result.floor.sequence).toBe(0);
  expect(result.archivedThrough).toBe(0);
  expect(result.next).toEqual(result.published);
  expect(result.next).toEqual(events.at(-1)!.through);
  expect(result.complete).toBe(true);
  expect(result.events).toBe(events.length);
  expect(result.incarnation).toMatch(/^[a-f0-9]{64}$/);
  expect(result.coverageIdentity).not.toBe(result.journalIdentity);
  expect(result.bytesRead).toBe(result.next.offset - result.floor.offset);

  // A host producer keeps its own structured identity instead of a run id.
  f.sibling().append({ type: "error", error: "synthetic" } as StreamEvent);
  const more = f.ok({ after: { incarnation: result.incarnation, position: result.next } });
  expect(more.events).toHaveLength(1);
  expect(more.events[0]).toMatchObject({ producer: { kind: "host", id: "sibling" } });
  expect(more.events[0]!.runId).toBeUndefined();
});

test("continuing reads only the records another writer added", () => {
  const f = fixture();
  seed(f);
  const first = f.ok().result;
  const resume = { after: { incarnation: first.incarnation, position: first.next } };

  // The same watermark again costs no record bytes.
  const idle = measure(f, () => f.ok(resume));
  expect(idle.value.events).toEqual([]);
  expect(idle.value.result).toMatchObject({ complete: true, bytesRead: 0, next: first.next });
  expect(idle.lowest).toBeLessThan(first.floor.offset);
  expect(idle.bytes).toBeLessThanOrEqual(4096);

  const other = f.sibling();
  other.append({ type: "text_delta", text: "from sibling", runId: f.runId } as StreamEvent);
  other.append({ type: "text_delta", text: "x".repeat(200_000), runId: f.runId } as StreamEvent);
  const added = fs.statSync(join(f.directory, "output-journal.jsonl")).size - first.next.offset;
  const grown = measure(f, () => f.ok(resume));
  expect(grown.value.events.map((entry) => entry.event.type)).toEqual(["text_delta", "text_delta"]);
  expect(grown.value.result.bytesRead).toBe(added);
  // Header proof plus exactly the appended records: nothing before the old position.
  expect(grown.bytes).toBeLessThanOrEqual(added + 4096);
  expect(grown.bytes).toBeGreaterThanOrEqual(added);
  expect(grown.value.result.next.offset).toBe(first.next.offset + added);

  // A fresh reader (as after a restart) with the stored position pays the same.
  const restarted = measure(f, () => f.ok(resume));
  expect(restarted.bytes).toBe(grown.bytes);
  // A byte budget stops on a whole event and continues from there.
  const part = f.ok({ ...resume, maxBytes: 1 });
  expect(part.events).toHaveLength(1);
  expect(part.result.complete).toBe(false);
  const rest = f.ok({ after: { incarnation: first.incarnation, position: part.result.next } });
  expect(rest.events).toHaveLength(1);
  expect(rest.result.next).toEqual(grown.value.result.next);
});

test("an append in progress or an unpublished tail leaves the watermark where it was", () => {
  const f = fixture();
  seed(f);
  const first = f.ok().result;
  const path = join(f.directory, "output-journal.jsonl");
  const before = fs.readFileSync(path);
  const resume = { after: { incarnation: first.incarnation, position: first.next } };
  const record = (sequence: number, previousHash: string) =>
    JSON.stringify({ version: 2, sequence, run: { id: f.runId }, event: {}, previousHash });
  for (const tail of [
    '{"version":2,"sequence":',
    record(first.next.sequence + 1, first.next.hash) + "\n",
  ]) {
    fs.appendFileSync(path, tail);
    const { result, events } = f.ok(resume);
    expect(events).toEqual([]);
    expect(result.next).toEqual(first.next);
    expect(result.published).toEqual(first.published);
    expect(f.ok().result.next).toEqual(first.next);
    fs.writeFileSync(path, before);
  }
  // Reading never writes: bytes, sizes and times of every Session file are unchanged.
  const stamp = () =>
    fs.readdirSync(f.directory).map((name) => {
      const at = fs.statSync(join(f.directory, name), { bigint: true });
      return [name, at.size, at.mtimeNs, at.ctimeNs, at.ino].join(":");
    });
  const untouched = stamp();
  f.ok();
  f.ok(resume);
  expect(stamp()).toEqual(untouched);
});

test("a broken chain, a rollback, a replaced file or another Session's records are refused", () => {
  const f = fixture();
  seed(f);
  const first = f.ok().result;
  const resume = { after: { incarnation: first.incarnation, position: first.next } };
  const path = join(f.directory, "output-journal.jsonl");
  f.append({ type: "text_delta", text: "second batch", runId: f.runId });
  f.append({ type: "text_delta", text: "third batch", runId: f.runId });
  const intact = fs.readFileSync(path);
  const refused = (options: OutputStreamOptions, status = "damaged") => {
    const { result, events } = f.read(options);
    expect(result.status).toBe(status);
    return events;
  };

  // A same-length edit inside the new suffix breaks its record hash.
  const edited = Buffer.from(intact);
  const at = edited.indexOf("second batch");
  edited[at] ^= 1;
  fs.writeFileSync(path, edited);
  refused(resume);
  refused({});
  fs.writeFileSync(path, intact);
  expect(f.ok(resume).events).toHaveLength(2);

  // The stored position must be on this chain, and never ahead of the watermark.
  refused({ after: { ...resume.after, position: { ...first.next, hash: "0".repeat(64) } } });
  const ahead = f.ok().result.next;
  refused({
    after: {
      incarnation: first.incarnation,
      position: { ...ahead, sequence: ahead.sequence + 1, offset: ahead.offset + 10 },
    },
  });
  // A position between two frames of one event is not an event boundary.
  const whole = f.ok().events[3]!;
  const frames = [...fs.readFileSync(path, "utf8").split("\n")];
  const inner = JSON.parse(frames[whole.from.sequence + 1]!);
  const innerOffset = Buffer.byteLength(frames.slice(0, whole.from.sequence + 2).join("\n")) + 1;
  refused({
    after: {
      incarnation: first.incarnation,
      position: { sequence: inner.sequence, offset: innerOffset, hash: inner.hash },
    },
    through: whole.through,
  });

  // Another incarnation is reported only once this Session's own proofs hold.
  const stale = f.read({ after: { incarnation: "f".repeat(64), position: first.next } });
  expect(stale.result).toMatchObject({ status: "restart", reason: "identity" });
  expect(stale.events).toEqual([]);

  // Records of another Session cannot be spliced in, even with a valid chain of their own.
  const other = fixture("other-session", f.root);
  seed(other);
  fs.writeFileSync(path, fs.readFileSync(join(other.directory, "output-journal.jsonl")));
  refused(resume);
  refused({});
  fs.writeFileSync(path, intact);
  expect(f.ok(resume).events).toHaveLength(2);

  // The same bytes under a new inode are a replaced file, not this journal.
  fs.writeFileSync(path + ".copy", intact);
  fs.renameSync(path + ".copy", path);
  for (const options of [resume, {}]) {
    const { result, events } = f.read(options);
    expect(["damaged", "unavailable"]).toContain(result.status);
    expect(events).toEqual([]);
  }
});

test("mutating state in place during a read is not an atomic replacement", () => {
  const f = fixture();
  seed(f);
  const file = fs.realpathSync(join(f.directory, "state.json"));
  const stat = fs.lstatSync;
  let changed = false;
  const hook = spyOn(fs, "lstatSync").mockImplementation(((...args: [string]) => {
    if (!changed && args[0] === file) {
      changed = true;
      fs.truncateSync(file, 0);
    }
    return stat(...args);
  }) as typeof fs.lstatSync);
  try {
    expect(f.read().result.status).toBe("damaged");
    expect(changed).toBe(true);
  } finally {
    hook.mockRestore();
  }
});

for (const file of ["output-journal.jsonl", "output-journal-head.json", "state.json"]) {
  test(`source damage in ${file} is a read result and restoring its bytes recovers`, () => {
    const f = fixture();
    seed(f);
    const before = f.ok().result;
    const after = { incarnation: before.incarnation, position: before.next };
    f.append({ type: "text_delta", text: "published tail", runId: f.runId });
    const path = join(f.directory, file);
    const intact = fs.readFileSync(path);
    const damaged = file === "state.json" ? Buffer.from("null") : Buffer.from(intact);
    if (file !== "state.json") damaged[damaged.length - 2] = 0xff;
    fs.writeFileSync(path, damaged);
    for (const options of [{ after }, {}]) {
      const { result, events } = f.read(options);
      expect(result.status).toBe("damaged");
      expect(events.some(({ through }) => through.sequence > before.next.sequence)).toBe(false);
    }
    fs.writeFileSync(path, intact);
    expect(f.ok({ after }).result).toMatchObject({ complete: true, events: 1 });
  });
}

test("a Session without published output is absent under the identity its own state proves", () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "codeshell-stream-test-")));
  directories.push(root);
  const id = "quiet-session";
  const directory = join(root, id);
  const manager = new SessionManager(root);
  const read = () => {
    const events: OutputStreamEvent[] = [];
    const result = readPublishedOutputStream(root, id, {}, (event) => events.push(event));
    expect(result.status === "ok" ? events.length : 0).toBe(events.length);
    return result as Record<string, unknown>;
  };
  const stamp = () =>
    fs.readdirSync(directory).map((name) => {
      const at = fs.statSync(join(directory, name), { bigint: true });
      return [name, at.size, at.mtimeNs, at.ctimeNs, at.ino].join(":");
    });

  const a = manager.create(root, "fixture", "fixture", id);
  // The independent three-argument form reads the Session state itself.
  const identityA = outputCoverageIncarnation(root, id, a.state.startedAt);
  const untouched = stamp();
  expect(read()).toEqual({
    status: "absent",
    reason: "This Session has not published output",
    coverageIdentity: identityA,
  });
  // A stored position changes nothing: there is still no output to compare it with.
  const position = { sequence: 0, offset: 0, hash: "0".repeat(64) };
  const after = { incarnation: "f".repeat(64), position };
  expect(readPublishedOutputStream(root, id, { after }, () => undefined)).toEqual(read() as never);
  expect(stamp()).toEqual(untouched);

  // Another valid Session of the same name proves another identity, never the asked-for one.
  fs.renameSync(directory, join(root, "parked-a"));
  const b = manager.create(root, "fixture", "fixture", id);
  const identityB = outputCoverageIncarnation(root, id, b.state.startedAt);
  expect(identityB).not.toBe(identityA);
  expect(read()).toMatchObject({ status: "absent", coverageIdentity: identityB });

  // What cannot be verified is refused, and carries no identity at all.
  const statePath = join(directory, "state.json");
  const intact = fs.readFileSync(statePath);
  const journalPath = join(directory, "output-journal.jsonl");
  const refusals: [string, () => void, () => void][] = [
    [
      "damaged",
      () => fs.writeFileSync(statePath, "null"),
      () => fs.writeFileSync(statePath, intact),
    ],
    ["damaged", () => fs.writeFileSync(journalPath, "{}\n{}\n"), () => fs.rmSync(journalPath)],
    [
      "damaged",
      () =>
        fs.writeFileSync(
          statePath,
          JSON.stringify({
            ...JSON.parse(intact.toString("utf8")),
            outputRecoveryIncomplete: true,
          }),
        ),
      () => fs.writeFileSync(statePath, intact),
    ],
    [
      "unavailable",
      () => fs.renameSync(directory, join(root, "parked-b")),
      () => fs.renameSync(join(root, "parked-b"), directory),
    ],
  ];
  for (const [status, breakIt, restoreIt] of refusals) {
    breakIt();
    const result = read();
    expect(result.status).toBe(status);
    expect(result).not.toHaveProperty("coverageIdentity");
    restoreIt();
    expect(read()).toMatchObject({ status: "absent", coverageIdentity: identityB });
  }

  // A journal whose creation stopped before its header was whole holds no output either.
  for (const started of ["", '{"version":1,"durab']) {
    fs.writeFileSync(journalPath, started);
    expect(read()).toMatchObject({ status: "absent", coverageIdentity: identityB });
    expect(readOutputJournal(root, id).status).toBe("unavailable");
  }
  fs.rmSync(journalPath);

  // The same Session keeps its identity across its first published output.
  fs.renameSync(directory, join(root, "parked-b"));
  fs.renameSync(join(root, "parked-a"), directory);
  expect(read()).toMatchObject({ status: "absent", coverageIdentity: identityA });
  const runId = a.transcript.appendMessage("user", "fixture").id;
  manager.startSessionRun(manager.readSessionState(id)!, runId);
  new SessionOutputJournal(root, id, runId).append({
    type: "text_delta",
    text: "first output",
    runId,
  } as StreamEvent);
  expect(read()).toMatchObject({ status: "ok", events: 1, coverageIdentity: identityA });
});

test("an ordinary atomic state save during a read invalidates the sample, not the journal", () => {
  const f = fixture();
  seed(f);
  const state = join(f.directory, "state.json");
  const original = fs.readFileSync(state);
  const read = fs.readSync;
  const race = (replace: () => void) => {
    let fired = false;
    const ino = fs.lstatSync(state).ino;
    const spy = spyOn(fs, "readSync").mockImplementation(((...args: any[]) => {
      const n = (read as any)(...args);
      if (!fired && fs.fstatSync(args[0]).ino === ino) {
        fired = true;
        replace();
      }
      return n;
    }) as typeof fs.readSync);
    try {
      const page = f.read();
      expect(fired).toBe(true);
      expect(page.events).toEqual([]);
      return page.result.status;
    } finally {
      spy.mockRestore();
    }
  };
  const commit = (bytes: Buffer | string) => {
    fs.writeFileSync(state + ".new", bytes);
    fs.renameSync(state + ".new", state);
  };
  const before = f.ok().result;
  expect(race(() => commit(original))).toBe("changed");
  expect(f.ok().result).toEqual(before);
  // Even a replacement that looks ordinary must be proved on a new read.
  expect(race(() => commit("{"))).toBe("changed");
  expect(f.read().result.status).toBe("damaged");
  commit(original);
  expect(race(() => fs.appendFileSync(state, " "))).toBe("damaged");
  expect(race(() => fs.unlinkSync(state))).toBe("damaged");
});

test("invalid options and consumer exceptions stay outside source error classification", () => {
  const f = fixture();
  for (const options of [{ maxBytes: 0 }, { maxBytes: 1.5 }, { maxBytes: Infinity }]) {
    expect(() => f.read(options)).toThrow(TypeError);
    expect(() => f.read(options)).toThrow("Invalid output stream options");
  }
  seed(f);
  for (const error of [new TypeError("consumer"), Object.assign(new Error(), { code: "ENOENT" })]) {
    let caught: unknown;
    try {
      readPublishedOutputStream(f.root, f.id, {}, () => {
        throw error;
      });
    } catch (cause) {
      caught = cause;
    }
    expect(caught).toBe(error);
  }
});

test("a bounded range is verified from its first record to its last", () => {
  const f = fixture();
  seed(f);
  const all = f.ok();
  const { incarnation } = all.result;
  const [, user, , large] = all.events;
  const one = f.ok({ after: { incarnation, position: large!.from }, through: large!.through });
  expect(one.events).toEqual([large!]);
  expect(one.result.bytesRead).toBe(large!.through.offset - large!.from.offset);
  const span = f.ok({ after: { incarnation, position: user!.from }, through: large!.from });
  expect(span.events.map((entry) => entry.event.type)).toEqual([
    "session_user_message",
    "text_delta",
  ]);
  for (const through of [
    { ...large!.through, hash: "1".repeat(64) },
    { ...large!.through, offset: large!.through.offset - 1 },
    { ...all.result.published, sequence: all.result.published.sequence + 1 },
  ])
    expect(f.read({ after: { incarnation, position: large!.from }, through }).result.status).toBe(
      "damaged",
    );
});

test("a position survives segmentation and continues across segment boundaries", () => {
  const f = fixture();
  seed(f);
  const first = f.ok().result;
  const resume = { after: { incarnation: first.incarnation, position: first.next } };
  const bulk = () => ({ type: "text_delta", text: "é".repeat(5_500_000), runId: f.runId });
  // Each bulk seals the range before it: the anchor, then the first segment.
  for (let index = 0; index < 3; index++) f.append(bulk());
  f.append({ type: "text_delta", text: "after rotation", runId: f.runId });
  expect(f.payloadFiles().length).toBeGreaterThan(2);
  const expected = [...journalEvents(f.root, f.id, undefined)].slice(-4);
  const grown = measure(f, () => f.ok(resume));
  expect(grown.value.result.incarnation).toBe(first.incarnation);
  expect(grown.value.events.map((entry) => entry.through.sequence)).toEqual(
    expected.map((entry) => entry.sequence),
  );
  expect(grown.value.events.at(-1)!.event).toEqual(expected.at(-1)!.event);
  expect(grown.value.result.floor.sequence).toBe(0);
  // The old anchor prefix is not read again once its position is proved.
  // Beyond the new records: the header proof and the storage format marker.
  expect(grown.bytes).toBeLessThanOrEqual(grown.value.result.bytesRead + 8192);
  expect(grown.value.result.bytesRead).toBe(grown.value.result.next.offset - first.next.offset);

  // A sealed boundary recorded in the manifest must be on the chain that is read.
  const manifestPath = join(f.directory, "output-journal-segments.json");
  const stored = fs.readFileSync(manifestPath);
  const { manifest } = JSON.parse(stored.toString("utf8"));
  const sealed = manifest.segments.find((segment: { end?: unknown }) => segment.end);
  const file = join(f.directory, sealed.name);
  const bytes = fs.readFileSync(file);
  const fd = fs.openSync(file, "r+");
  try {
    fs.writeSync(fd, Buffer.from([bytes[bytes.length - 20]! ^ 1]), 0, 1, bytes.length - 20);
  } finally {
    fs.closeSync(fd);
  }
  expect(f.read(resume).result.status).toBe("damaged");
});
