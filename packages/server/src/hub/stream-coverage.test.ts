import { expect, test } from "bun:test";
import { HubStreamCoverage, type HubCoveragePersistence } from "./stream-coverage.js";

// Migrated from the former run-replay.test.ts. Each original scenario keeps its
// cursor, baseline and isolation assertions; where it asserted a Hub-held event
// overlay, it now asserts the durable-only answer with an explicit marker.

const marker = { events: [], truncated: true };

function cursor(sequence: number, identity = "a".repeat(64)) {
  const raw = JSON.stringify({ identity, hash: "b".repeat(64), sequence, offset: sequence * 10 });
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Pure-memory stand-in for SessionOutputCoverageStore. */
function memoryStore(initial: "ok" | "unavailable" = "ok") {
  const disk = { status: initial, unpaired: false, records: [] as unknown[], fail: false };
  const proof = () =>
    disk.status === "ok"
      ? {
          status: "ok" as const,
          incarnation: "incarnation",
          journalIdentity: "journal",
          unpaired: disk.unpaired,
          inputIds: [],
        }
      : { status: "unavailable" as const, unpaired: false, inputIds: [] };
  const store: HubCoveragePersistence = {
    record(_sessionId, delta) {
      disk.records.push(structuredClone(delta));
      if (disk.fail) throw new Error("disk write failed");
      if (disk.status === "ok") disk.unpaired ||= delta.unpaired;
      return proof();
    },
    read: () => proof(),
    forget() {},
  };
  return { disk, store };
}

test("refresh answers the full durable record with an explicit live marker and a race cursor", () => {
  const coverage = new HubStreamCoverage();
  const durable = [{ id: "old" }, { id: "accepted-user" }, { id: "persisted-step" }];
  coverage.begin("session", "request", false);
  coverage.append("session", { type: "session_user_message", text: "new turn" });
  const before = coverage.append("session", { type: "text_delta", text: "unfinished assistant" });
  const snapshot = coverage.snapshot("session", durable);
  // No prefix cut and no Hub copy of the stream: the durable record is whole.
  expect(snapshot.transcript).toEqual(durable);
  expect(snapshot.liveStream).toEqual(marker);
  expect(snapshot.streamCursor).toEqual(before);
  const after = coverage.append("session", { type: "text_delta", text: " tail" });
  expect(after.epoch).toBe(before.epoch);
  expect(after.sequence).toBeGreaterThan(snapshot.streamCursor.sequence);
  expect(snapshot.liveStream?.events).toHaveLength(0);
  coverage.finish("session", "request");
  expect(coverage.snapshot("session", durable).transcript).toEqual(durable);
  expect(coverage.snapshot("session", durable).liveStream).toBeUndefined();
});

test("overlapping requests keep the earliest baseline and the marker until both finish", () => {
  const coverage = new HubStreamCoverage();
  coverage.begin("session", "first", false);
  coverage.append("session", { type: "session_user_message", text: "first", clientMessageId: "first" });
  coverage.begin("session", "second", true);
  coverage.finish("session", "first");
  const snapshot = coverage.snapshot("session", [1, 2, 3]);
  expect(snapshot.transcript).toEqual([1, 2, 3]);
  expect(snapshot.liveStream).toEqual(marker);
  expect(coverage.hasEmptyBaseline("session")).toBe(false);
  coverage.finish("session", "second");
  expect(coverage.snapshot("session", [1, 2, 3]).transcript).toEqual([1, 2, 3]);
  expect(coverage.snapshot("session", [1, 2, 3]).liveStream).toBeUndefined();
});

test("missing-record recovery is limited to a tracked empty baseline", () => {
  const coverage = new HubStreamCoverage();
  expect(coverage.hasEmptyBaseline("new")).toBe(false);
  coverage.begin("new", "first", true);
  expect(coverage.hasEmptyBaseline("new")).toBe(true);
  coverage.begin("new", "second", false);
  coverage.finish("new", "first");
  expect(coverage.hasEmptyBaseline("new")).toBe(true);
  coverage.finish("new", "second");
  expect(coverage.hasEmptyBaseline("new")).toBe(false);
  coverage.begin("existing", "request", false);
  expect(coverage.hasEmptyBaseline("existing")).toBe(false);
});

test("no event of any size is retained; the durable record is answered with the incomplete marker", () => {
  const coverage = new HubStreamCoverage();
  coverage.begin("session", "request", false);
  coverage.append("session", { text: "x".repeat(61) });
  coverage.append("session", { text: "€".repeat(1024 * 1024) });
  const snapshot = coverage.snapshot("session", [1, 2]);
  expect(snapshot.transcript).toEqual([1, 2]);
  expect(snapshot.liveStream).toEqual({ events: [], truncated: true });
  expect(snapshot.streamCursor.sequence).toBe(2);
  expect(JSON.stringify(snapshot).length).toBeLessThan(1024);
});

test("worker exit releases tracked runs without recycling the stream cursor", () => {
  const coverage = new HubStreamCoverage();
  coverage.begin("session", "request", true);
  const first = coverage.append("session", { text: "before exit" });
  coverage.clear();
  expect(coverage.snapshot("session", []).liveStream).toBeUndefined();
  expect(coverage.hasEmptyBaseline("session")).toBe(false);
  const next = coverage.append("other-session", { text: "new worker" });
  expect(next.epoch).toBe(first.epoch);
  expect(next.sequence).toBeGreaterThan(first.sequence);
  expect(new HubStreamCoverage().snapshot("session", []).streamCursor.epoch).not.toBe(first.epoch);
});

test("concurrent sessions share the coverage memory budget and releasing one frees it", () => {
  const coverage = new HubStreamCoverage(undefined, 10);
  const input = (id: string) => ({ type: "session_user_message", clientMessageId: id });
  coverage.begin("first", "request-a", true);
  coverage.begin("second", "request-b", true);
  coverage.append("first", input("aaaaaaaa"));
  coverage.append("second", input("bbbbbbbb"));
  // The over-budget proof is discarded, never silently reported as complete.
  expect(coverage.outputCoverage("first")).toMatchObject({
    unpaired: false,
    inputIds: ["aaaaaaaa"],
  });
  expect(coverage.outputCoverage("second")).toMatchObject({ unpaired: true, inputIds: [] });
  coverage.forget("first");
  coverage.begin("third", "request-c", true);
  coverage.append("third", input("cccccccc"));
  expect(coverage.outputCoverage("third")).toMatchObject({
    unpaired: false,
    inputIds: ["cccccccc"],
  });
});

test("snapshot objects cannot mutate durable data or each other, and a finished run starts fresh", () => {
  const coverage = new HubStreamCoverage();
  const durable = ["old", "persisted"];
  coverage.begin("session", "first", false);
  coverage.append("session", { text: "original" });
  const snapshot = coverage.snapshot("session", durable);
  snapshot.transcript.push("changed by reader");
  (snapshot.liveStream!.events as unknown[]).push({ sequence: 1, event: {} });
  expect(durable).toEqual(["old", "persisted"]);
  expect(coverage.snapshot("session", durable).transcript).toEqual(["old", "persisted"]);
  expect(coverage.snapshot("session", durable).liveStream).toEqual(marker);
  coverage.finish("session", "first");
  expect(coverage.snapshot("session", durable).liveStream).toBeUndefined();
  coverage.begin("session", "second", false);
  expect(coverage.snapshot("session", ["old", "persisted", "current"]).transcript).toEqual([
    "old",
    "persisted",
    "current",
  ]);
  expect(coverage.snapshot("session", []).liveStream).toEqual(marker);
});

test("live deltas stay withheld until the new Session's storage exists, without advancing the cursor", () => {
  const { disk, store } = memoryStore("unavailable");
  const coverage = new HubStreamCoverage(store);
  coverage.begin("new", "request", true);
  const input = { type: "session_user_message", clientMessageId: "input-a", text: "hello" };
  expect(() => coverage.append("new", input)).toThrow("unavailable before publication");
  expect(() => coverage.append("new", { type: "text_delta", text: "early" })).toThrow();
  expect(coverage.outputCoverage("new").streamCursor.sequence).toBe(0);
  // Withheld-before-storage is not a publication failure.
  expect(coverage.outputCoverage("new").unpaired).toBe(false);
  disk.status = "ok";
  expect(coverage.append("new", input).sequence).toBe(1);
  expect(coverage.append("new", { type: "text_delta", text: "now" }).sequence).toBe(2);
  expect(disk.records).toEqual([
    { unpaired: false, inputIds: ["input-a"] },
    { unpaired: false, inputIds: ["input-a"] },
  ]);
  expect(coverage.outputCoverage("new")).toMatchObject({
    unpaired: false,
    inputIds: [],
    incarnation: "incarnation",
    journalIdentity: "journal",
  });
});

test("a failed proof write stays a visible gap and is never retired at run end", () => {
  const { disk, store } = memoryStore();
  const coverage = new HubStreamCoverage(store);
  coverage.begin("session", "request", false);
  disk.fail = true;
  expect(() =>
    coverage.append("session", { type: "session_user_message", clientMessageId: "lost" }),
  ).toThrow("disk write failed");
  expect(coverage.outputCoverage("session").unpaired).toBe(true);
  coverage.finish("session", "request");
  disk.fail = false;
  expect(coverage.outputCoverage("session").unpaired).toBe(true);
});

test("a durable cursor is reported while live and retired to disk-owned proof after the run", () => {
  const { store } = memoryStore();
  const coverage = new HubStreamCoverage(store);
  coverage.begin("session", "request", false);
  coverage.append("session", { type: "session_started", outputCursor: cursor(1) });
  coverage.append("session", { type: "text_delta", text: "live only" });
  expect(coverage.outputCoverage("session")).toMatchObject({
    unpaired: false,
    outputCursor: cursor(1),
  });
  // A reordered durable cursor breaks the proof instead of moving backwards.
  coverage.append("session", { type: "assistant_message", outputCursor: cursor(3) });
  coverage.append("session", { type: "assistant_message", outputCursor: cursor(2) });
  expect(coverage.outputCoverage("session").unpaired).toBe(true);
  coverage.finish("session", "request");
  // Disk proof recorded the break, so RAM can retire without losing it.
  expect(coverage.outputCoverage("session")).toMatchObject({ unpaired: true });
  expect(coverage.outputCoverage("session").outputCursor).toBeUndefined();
});
