import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { recordRun, skipFlushes } from "../../../../tests/fixtures/output-journal-crash.js";
import { logger } from "../logging/logger.js";
import { readPublishedOutputStream } from "./output-journal-stream.js";
import { readOutputJournal, readOutputJournalLegacyBase } from "./output-journal.js";

const crash = fileURLToPath(
  new URL("../../../../tests/fixtures/output-journal-crash.ts", import.meta.url),
);
const roots: string[] = [];
beforeEach(() => void skipFlushes());
afterEach(() => {
  mock.restore();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function temporary(): string {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "journal-crash-")));
  roots.push(root);
  return root;
}

/** Everything published so far, exactly as stored. */
function published(directory: string): Buffer {
  const read = (name: string) => fs.readFileSync(join(directory, name));
  const state = JSON.parse(String(read("state.json")));
  if (!state.outputJournalHead) return Buffer.alloc(0);
  const { offset } = JSON.parse(String(read("output-journal-head.json"))).head;
  const anchor = read("output-journal.jsonl");
  if (!state.outputJournalStorage) return anchor.subarray(0, offset);
  const { manifest } = JSON.parse(String(read("output-journal-segments.json")));
  return Buffer.concat([
    anchor.subarray(0, manifest.anchor.end.offset),
    ...manifest.segments.map((segment: { name: string }) => read(segment.name)),
  ]).subarray(0, offset);
}
const lastEvent = (sessions: string) =>
  readOutputJournal(sessions, "session", { backward: {}, maxFrames: 1 }).frames[0]?.event;

/** A process recording a Session's first run dies at `step`, unless the run has fewer. */
async function killedAt(step: number, from: "run" | "reply", size: number) {
  const root = temporary();
  const sessions = join(root, "sessions");
  const log = join(root, "delivered");
  fs.writeFileSync(log, "");
  const child = Bun.spawn([process.execPath, crash, sessions, log, `${size}`, from, `${step}`], {
    env: process.env,
    stdout: "ignore",
    stderr: "pipe",
  });
  const stderr = await new Response(child.stderr).text();
  await child.exited;
  if (child.exitCode === 0) return;
  if (child.signalCode !== "SIGKILL") throw new Error(stderr);
  const directory = join(sessions, "session");
  // Nobody waits out the dead process's lease here.
  const lease = join(directory, "state.json.lock");
  if (fs.existsSync(lease)) fs.utimesSync(lease, 1, 1);
  const delivered = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
  const read = (name: string) => fs.readFileSync(join(directory, name), "utf8");
  const events = read("transcript.jsonl").trimEnd().split("\n");
  const { outputJournalIdentity } = JSON.parse(read("state.json"));
  // A journal that no state names yet is started over, behind the interrupted question.
  const base = JSON.parse(events.at(outputJournalIdentity ? -2 : -1)!).id;
  return { root, sessions, directory, delivered, before: published(directory), base };
}

for (const [name, from, size] of [
  ["a Session's first output", "run", 200_000],
  ["the first output segment", "reply", 13 * 1024 * 1024],
] as const)
  test(`a process killed at any step of ${name} never stops the next run`, async () => {
    const outcomes: string[] = [];
    // Once the reply itself is published, no new kind of step follows.
    for (let step = 1, finished = false; !finished; step += 4) {
      const crashes = await Promise.all([0, 1, 2, 3].map((i) => killedAt(step + i, from, size)));
      for (const crashed of crashes) {
        if (!crashed || crashed.before.length > size) finished = true;
        if (!crashed) continue;
        const { root, sessions, directory, delivered, before, base } = crashed;
        try {
          // What was published stays readable, before anyone writes again.
          const statuses = before.length ? ["ok", "ok"] : ["unavailable", "absent"];
          expect([
            readOutputJournal(sessions, "session").status,
            readPublishedOutputStream(sessions, "session", {}, () => {}).status,
          ]).toEqual(statuses);
          recordRun(sessions, "session", "next question", "y".repeat(size));
          expect(lastEvent(sessions)).toMatchObject({ type: "turn_complete" });
          // Whatever a subscriber was given a cursor for is still there, untouched.
          for (const cursor of delivered)
            expect(
              readOutputJournal(sessions, "session", { after: cursor, through: cursor }),
            ).toMatchObject({ status: "ok", complete: true });
          expect(published(directory).subarray(0, before.length).equals(before)).toBe(true);
          expect(readOutputJournal(sessions, "session").legacyBaseThroughEventId).toBe(base);
          expect(readOutputJournalLegacyBase(sessions, "session", base).complete).toBe(true);
          outcomes.push("continued");
        } catch (error) {
          outcomes.push(`${error}`);
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
    expect(outcomes).toEqual(outcomes.map(() => "continued"));
    expect(outcomes.length).toBeGreaterThan(12);
  }, 120_000);

test("a reply cut short by a full disk that cannot even keep the piece does not stop the next run", () => {
  const sessions = temporary();
  const directory = join(sessions, "session");
  recordRun(sessions, "session", "first question", "first reply");
  const before = published(directory);
  const full = () => Object.assign(new Error("no space left"), { code: "ENOSPC" });

  // The process runs out of space in the middle of its reply, also for the
  // state.json that would say so, and exits.
  const { writeSync, writeFileSync } = { ...fs };
  let room = Infinity;
  const limited = [
    spyOn(fs, "writeSync").mockImplementation(((
      fd: number,
      data: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => {
      const fits = Math.min(length, room);
      if (fits) writeSync(fd, data, offset, fits, position);
      room -= fits;
      if (fits < length) throw full();
      return length;
    }) as typeof fs.writeSync),
    spyOn(fs, "writeFileSync").mockImplementation(((...args: [string, string]) => {
      if (room !== Infinity) throw full();
      writeFileSync(...args);
    }) as typeof fs.writeFileSync),
  ];
  expect(() =>
    recordRun(sessions, "session", "second question", "z".repeat(10_000), {
      beforeReply: () => (room = 4_000),
    }),
  ).toThrow("no space left");
  for (const hook of limited) hook.mockRestore();
  const journal = join(directory, "output-journal.jsonl");
  expect(fs.statSync(journal).size).toBeGreaterThan(published(directory).length);

  // There is still no room for a copy of that piece, nor for a note about it.
  const { openSync } = { ...fs };
  const warned = spyOn(logger, "warn").mockImplementation(() => {});
  spyOn(fs, "openSync").mockImplementation(((path: string, ...rest: [number]) => {
    if (String(path).includes(".output-repair-")) throw full();
    return openSync(path, ...rest);
  }) as typeof fs.openSync);
  recordRun(sessions, "session", "third question", "third reply");
  expect(warned.mock.calls.map(([event, data]) => [event, data?.part])).toEqual([
    ["output_journal.repair_evidence_dropped", "evidence"],
    ["output_journal.repair_evidence_dropped", "receipt"],
  ]);
  expect(lastEvent(sessions)).toMatchObject({ type: "turn_complete" });
  expect(published(directory).subarray(0, before.length).equals(before)).toBe(true);
  expect(fs.readFileSync(journal, "utf8")).not.toContain("zzz");
});

test("one changed byte of what was published still refuses the next run and touches no file", () => {
  for (const [name, needle] of [
    ["output-journal.jsonl", "first reply"],
    ["output-journal.jsonl", '"journalId":"'],
    ["output-journal-head.json", '"hash":"'],
  ] as const) {
    const sessions = temporary();
    const directory = join(sessions, "session");
    recordRun(sessions, "session", "first question", "first reply");
    fs.appendFileSync(join(directory, "output-journal.jsonl"), '{"version":2,"cut');
    const file = join(directory, name);
    const damaged = fs.readFileSync(file);
    const at = damaged.indexOf(needle) + needle.length;
    damaged[at] = damaged[at] === 0x61 ? 0x62 : 0x61;
    fs.writeFileSync(file, damaged);
    const output = () =>
      fs
        .readdirSync(directory)
        .filter((entry) => /^\.?output-/.test(entry))
        .sort()
        .map((entry) => [entry, fs.readFileSync(join(directory, entry), "utf8")]);
    const before = output();
    expect(() => recordRun(sessions, "session", "next question", "next reply")).toThrow();
    expect(output()).toEqual(before);
  }
});

test("interrupted runs keep only the last few pieces that were cut off", () => {
  const sessions = temporary();
  const directory = join(sessions, "session");
  recordRun(sessions, "session", "first question", "first reply");
  for (let run = 1; run <= 7; run++) {
    fs.appendFileSync(join(directory, "output-journal.jsonl"), `{"piece":${run}`);
    recordRun(sessions, "session", "next question", "next reply");
  }
  const repairs = fs.readdirSync(directory).filter((name) => name.startsWith(".output-repair-"));
  const pieces = repairs
    .filter((name) => name.endsWith(".evidence.jsonl"))
    .map((name) => fs.readFileSync(join(directory, name), "utf8"));
  expect(pieces.sort()).toEqual([4, 5, 6, 7].map((run) => `{"piece":${run}`));
  expect(repairs).toHaveLength(2 * pieces.length);
});
