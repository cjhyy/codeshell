import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  renameSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoomTranscriptTracker } from "./transcript-tracker.js";
import { TranscriptCheckpointStore } from "./transcript-checkpoints.js";

const files: string[] = [];
afterEach(() => {
  for (const path of files.splice(0)) rmSync(path, { force: true, recursive: true });
});
const target = { roomId: "r", kind: "claude-code" as const, sessionId: "cli", cwd: "/project" };
const line = (text: string) =>
  JSON.stringify({ type: "assistant", message: { id: text, content: [{ type: "text", text }] } }) +
  "\n";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "room-recovery-"));
  files.push(root);
  const file = join(root, "transcript.jsonl");
  const checkpointDir = join(root, "state");
  const store = new TranscriptCheckpointStore(checkpointDir);
  const seen: string[] = [];
  writeFileSync(file, line("one"));
  const tracker = (fail = false) =>
    new RoomTranscriptTracker({
      resolveFile: () => file,
      checkpointDir,
      write(_, batch) {
        if (fail) throw Error("journal failed");
        for (const event of batch) if (event.type === "text_delta") seen.push(event.text);
      },
    });
  return { store, seen, tracker, file, checkpointDir };
}

test("drain before close and cold restart include only complete uncommitted records", () => {
  const { tracker, seen, file, store } = fixture();
  const first = tracker();
  first.start(target);
  appendFileSync(file, line("two") + line("three").trimEnd());
  first.endRoom("r");
  expect(seen).toEqual(["one", "two"]);
  expect(store.load("r")?.offset).toBe(Buffer.byteLength(line("one") + line("two")));
  appendFileSync(file, "\n");
  const next = tracker();
  next.start(target);
  next.start(target);
  next.closeAll();
  expect(seen).toEqual(["one", "two", "three"]);
});

test("a temporarily missing transcript resumes from the committed prefix on reopen", () => {
  const { tracker, file, seen } = fixture();
  const first = tracker();
  first.start(target);
  renameSync(file, file + ".moved");
  expect(() => first.start(target)).toThrow();
  renameSync(file + ".moved", file);
  appendFileSync(file, line("two"));
  const next = tracker();
  next.start(target);
  next.closeAll();
  expect(seen).toEqual(["one", "two"]);
});

test("an uncommitted write restarts at the durable boundary", () => {
  const { tracker, seen, store } = fixture();
  expect(() => tracker(true).start(target)).toThrow("journal failed");
  expect(store.load("r")).toMatchObject({ offset: 0, status: "pending" });
  const next = tracker();
  next.start(target);
  next.closeAll();
  expect(seen).toEqual(["one"]);
  expect(store.load("r")?.status).toBe("committed");
});

test("a device renumbering verifies the consumed bytes and resumes at the checkpoint", () => {
  const { tracker, file, seen, store } = fixture();
  const first = tracker();
  first.start(target);
  first.closeAll();
  const original = store.load("r")!;
  const [device, ...rest] = original.identity.split(":");
  store.save({ ...original, identity: [Number(device) + 1, ...rest].join(":") });
  appendFileSync(file, line("two"));
  const resumed = tracker();
  resumed.start(target);
  resumed.closeAll();
  expect(seen).toEqual(["one", "two"]);
  expect(store.load("r")?.identity).toBe(original.identity);
});

test("a changed device number cannot hide a rewritten prefix", () => {
  const { tracker, file, seen, store } = fixture();
  const first = tracker();
  first.start(target);
  first.closeAll();
  const original = store.load("r")!;
  const [device, ...rest] = original.identity.split(":");
  const saved = { ...original, identity: [Number(device) + 1, ...rest].join(":") };
  store.save(saved);
  writeFileSync(file, line("two"));
  expect(() => tracker().start(target)).toThrow("rewritten");
  expect(seen).toEqual(["one"]);
  expect(store.load("r")).toEqual(saved);
});

for (const tamper of [
  "rewrite",
  "replace",
  "truncate",
  "malformed",
  "corrupt checkpoint",
  "wrong session",
]) {
  test(tamper + " cannot silently establish a new baseline", () => {
    const { tracker, file, seen, checkpointDir } = fixture();
    const first = tracker();
    first.start(target);
    first.closeAll();
    if (tamper === "rewrite") writeFileSync(file, line("xyz"));
    if (tamper === "replace") {
      renameSync(file, file + ".old");
      writeFileSync(file, line("one"));
    }
    if (tamper === "truncate") writeFileSync(file, "");
    if (tamper === "malformed") appendFileSync(file, "bad\n");
    if (tamper === "corrupt checkpoint")
      writeFileSync(join(checkpointDir, readdirSync(checkpointDir)[0]!), "{}");
    const next = tracker();
    expect(() =>
      next.start(tamper === "wrong session" ? { ...target, sessionId: "other" } : target),
    ).toThrow();
    next.closeAll();
    expect(seen).toEqual(["one"]);
  });
}
