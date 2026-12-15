import { afterEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager } from "./session-manager.js";
import { Transcript } from "./transcript.js";
import { TranscriptRunCache } from "./transcript-run-cache.js";
import { stampOutputFileStats } from "./output-journal-file-stamp.js";
import { readArchiveAuditPrefix, transcriptAuditStamp } from "./transcript-archive-audit.js";
import { admissionReplayStamp } from "./committed-replay.js";

const roots: string[] = [];
function root(): string {
  const path = mkdtempSync(join(tmpdir(), "session-run-cache-"));
  roots.push(path);
  return path;
}
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
function line(id: string, content = id) {
  return JSON.stringify({
    id,
    type: "message",
    timestamp: 1,
    turnNumber: 0,
    data: { role: "user", content },
  });
}
function childAppend(path: string, text: string) {
  const result = spawnSync(
    process.execPath,
    ["-e", 'require("node:fs").appendFileSync(process.argv[1], process.argv[2])', path, text],
    { encoding: "utf8" },
  );
  expect(result.status).toBe(0);
}
test("peer appends reuse only byte-identical complete records; in-place rewrites and replacements replay disk", () => {
  const dir = root(),
    path = join(dir, "transcript.jsonl");
  const cache = new TranscriptRunCache();
  writeFileSync(path, line("first") + "\n");
  const original = cache.read(path)!;
  childAppend(path, line("second") + "\n");
  const appended = cache.read(path)!;
  expect(appended.map((e) => e.id)).toEqual(["first", "second"]);
  expect(appended[0]).toBe(original[0]);
  const oldTime = statSync(path);
  writeFileSync(path, line("third") + "\n" + line("second") + "\n");
  utimesSync(path, oldTime.atime, oldTime.mtime);
  expect(cache.read(path)!.map((e) => e.id)).toEqual(["third", "second"]);
  writeFileSync(path + ".new", line("other") + "\n");
  renameSync(path + ".new", path);
  expect(cache.read(path)!.map((e) => e.id)).toEqual(["other"]);
  writeFileSync(path, "");
  expect(cache.read(path)).toEqual([]);
});
test("a peer completing a partial UTF-8 line recovers it with the full loader's malformed-line behavior", () => {
  const path = join(root(), "transcript.jsonl"),
    cache = new TranscriptRunCache();
  const data = Buffer.from(line("end", "世界"));
  const split = data.indexOf(Buffer.from("世")) + 1;
  writeFileSync(
    path,
    Buffer.concat([Buffer.from(line("start") + "\n{bad\n"), data.subarray(0, split)]),
  );
  expect(cache.read(path)!.map((e) => e.id)).toEqual(["start"]);
  const append = spawnSync(process.execPath, [
    "-e",
    'require("node:fs").appendFileSync(process.argv[1], Buffer.from(process.argv[2],"hex"))',
    path,
    data.subarray(split).toString("hex"),
  ]);
  expect(append.status).toBe(0);
  expect(cache.read(path)).toEqual(Transcript.readEvents(path).events);
  expect(cache.read(path)![1]!.data.content).toBe("世界");
});
test("native resume detaches cached template data and uses the exact storage root for identical session IDs", () => {
  const a = new SessionManager(root()),
    b = new SessionManager(root());
  const id = "shared-cache-name";
  for (const [manager, body] of [
    [a, "one"],
    [b, "two"],
  ] as const) {
    manager.create("/project", "demo", "test", id).transcript.appendMessage("user", body);
  }
  const first = a.resumeForRun(id).transcript;
  const source = first.getFilePath();
  first.getEvents("message")[0]!.data.content = "mutated";
  expect(a.resumeForRun(id).transcript.getEvents("message")[0]!.data.content).toBe("one");
  expect(b.resumeForRun(id).transcript.getEvents("message")[0]!.data.content).toBe("two");
  const prior = readFileSync(source);
  childAppend(source, line("peer") + "\n");
  const current = a.resumeForRun(id).transcript;
  expect(current.getEvents()).toEqual(a.resume(id).transcript.getEvents());
  expect(readFileSync(source).subarray(0, prior.length)).toEqual(prior);
});

test("a warm replay cannot prove a lost boundary or leak history into a recreated session", async () => {
  const dir = root();
  const id = "reopen";
  const reader = new SessionManager(dir);
  const original = reader.create(dir, "old", "fixture", id);
  original.transcript.appendMessage("user", "old input", { clientMessageId: "old-key" });
  const boundary = original.transcript.appendTurnBoundary();
  reader.updateSessionState(id, { completedThroughEventId: boundary.id });
  const warm = reader.resumeForRun(id);
  reader.prepareNextRun(id);
  const path = warm.transcript.getFilePath();
  const evidence = readFileSync(path);
  const state = join(dir, id, "state.json");
  const before = readFileSync(state);
  const peer = (script: string) => {
    const result = spawnSync(process.execPath, [
      "-e",
      'const fs = require("node:fs"); const [path, directory] = process.argv.slice(1);' + script,
      path,
      join(dir, id),
    ]);
    expect(result.status).toBe(0);
  };
  peer("fs.truncateSync(path, 0)");
  expect(reader.resumeForRun(id).transcript.getEvents()).toEqual([]);
  const event = warm.transcript.prepareMessage("user", "must not publish");
  await expect(
    reader.startSessionRunWhenAvailable(
      warm.state,
      event.id,
      undefined,
      {
        model: "old",
        provider: "fixture",
      },
      {
        admission: {
          transcript: warm.transcript,
          event,
          replay: {
            refresh() {
              throw new Error("Cannot refresh a missing boundary");
            },
          },
        },
      },
    ),
  ).rejects.toMatchObject({ details: { retryable: true } });
  expect(readFileSync(state)).toEqual(before);
  expect(readFileSync(path).length).toBe(0);

  writeFileSync(path + ".restore", evidence);
  peer('fs.renameSync(path + ".restore", path)');
  const restored = reader.resumeForRun(id);
  expect(restored.transcript.hasClientMessageId("old-key")).toBe(true);
  expect(restored.transcript.getEvents()).toEqual(reader.resume(id).transcript.getEvents());
  reader.prepareNextRun(id);
  peer('fs.renameSync(directory, directory + "-retained")');
  expect(() => reader.resumeForRun(id)).toThrow(/not found/);
  const fresh = new SessionManager(dir).create(dir, "new", "fixture", id);
  fresh.transcript.appendMessage("user", "new input", { clientMessageId: "new-key" });
  const reopened = reader.resumeForRun(id);
  expect(reopened.state.model).toBe("new");
  expect(reopened.transcript.hasClientMessageId("old-key")).toBe(false);
  expect(reopened.transcript.hasClientMessageId("new-key")).toBe(true);
  expect(reopened.transcript.getEvents()).toEqual(
    new SessionManager(dir).resume(id).transcript.getEvents(),
  );
  expect(readFileSync(join(dir, id + "-retained", "transcript.jsonl"))).toEqual(evidence);
});

test("process-local kinds remain pinned and legacy states without a usable kind resume as work", () => {
  const store = root();
  const manager = new SessionManager(store);
  const local = manager.create(
    store,
    "model",
    "fixture",
    "qchat-custom",
    null,
    undefined,
    "extension.chat",
  );
  expect(manager.resumeForRun(local.state.sessionId).state.kind).toBe("extension.chat");
  expect(() => manager.updateSessionState(local.state.sessionId, { kind: "other" })).toThrow(
    /immutable/,
  );

  const { state } = manager.create(store, "model", "fixture", "old-state");
  const path = join(store, "old-state", "state.json");
  for (const kind of [undefined, null, "", 42]) {
    writeFileSync(path, JSON.stringify({ ...state, kind }));
    expect(manager.readSessionKind("old-state")).toBe("work");
    expect(manager.resume("old-state").state.kind).toBe("work");
  }
});

test("archive admission and warm replay use the historic six fields, separate from journal receipts", () => {
  const path = join(root(), "transcript.jsonl");
  const cache = new TranscriptRunCache();
  writeFileSync(path, line("old") + "\n" + line("tail") + "\n", { mode: 0o600 });
  const first = statSync(path, { bigint: true });
  const six = [first.dev, first.ino, first.mode, first.size, first.mtimeNs, first.ctimeNs].join(
    ":",
  );
  expect(stampOutputFileStats(first)).toBe(
    [first.dev, first.ino, first.size, first.mtimeNs, first.ctimeNs].join(":"),
  );
  expect(transcriptAuditStamp(first)).toBe(six);
  expect(admissionReplayStamp(path)).toBe(six);
  const end = Buffer.byteLength(line("old") + "\n");
  const query = { boundary: "old" };
  expect(readArchiveAuditPrefix(path, end, six, query).containsBoundary).toBe(true);
  expect(readArchiveAuditPrefix(path, end, six, { boundary: "tail" }).containsBoundary).toBe(false);
  // Observe a settled entry without sleeping or changing the filesystem's clock.
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  try {
    const original = cache.read(path)!;
    expect(cache.read(path)).toBe(original);
    if (process.platform !== "win32") {
      chmodSync(path, 0o640);
      expect(admissionReplayStamp(path)).not.toBe(six);
      expect(cache.read(path)).not.toBe(original);
      expect(() => readArchiveAuditPrefix(path, end, six, query)).toThrow(/changed/);
    }
    const previous = admissionReplayStamp(path)!;
    writeFileSync(path, line("new") + "\n" + line("tail") + "\n");
    utimesSync(path, first.atime, new Date(first.mtime.getTime() - 60_000));
    expect(statSync(path, { bigint: true }).size).toBe(first.size);
    expect(cache.read(path)?.map((e) => e.id)).toEqual(["new", "tail"]);
    expect(() => readArchiveAuditPrefix(path, end, previous, query)).toThrow(/changed/);
    expect(
      readArchiveAuditPrefix(path, end, admissionReplayStamp(path)!, query).containsBoundary,
    ).toBe(false);
  } finally {
    clock.mockRestore();
  }
});
