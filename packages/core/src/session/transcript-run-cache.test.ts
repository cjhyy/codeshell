import { afterEach, expect, test } from "bun:test";
import {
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

test("process-local kinds remain pinned and legacy states without a usable kind resume as work", () => {
  const store = root();
  const manager = new SessionManager(store);
  const local = manager.create(store, "model", "fixture", "qchat-custom", null, undefined, "extension.chat");
  expect(manager.resumeForRun(local.state.sessionId).state.kind).toBe("extension.chat");
  expect(() => manager.updateSessionState(local.state.sessionId, { kind: "other" })).toThrow(/immutable/);

  const { state } = manager.create(store, "model", "fixture", "old-state");
  const path = join(store, "old-state", "state.json");
  for (const kind of [undefined, null, "", 42]) {
    writeFileSync(path, JSON.stringify({ ...state, kind }));
    expect(manager.readSessionKind("old-state")).toBe("work");
    expect(manager.resume("old-state").state.kind).toBe("work");
  }
});
