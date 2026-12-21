import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteDriver } from "../packages/core/src/storage/driver.js";
import {
  multiBlockCase,
  recordedCases,
  recordedPool,
  withSupplements,
} from "./helpers/session-v2/replay-cases.js";
import { ReplayIndex } from "./helpers/session-v2/replay-index.js";
import { carried, readJournal, writeJournal } from "./helpers/session-v2/replay-journal.js";
import { replayScenarios, type ScenarioId } from "./helpers/session-v2/scenarios.js";
import { verifyScenario, type Scenario } from "./helpers/session-v2/scenario-source.js";
import { physicalRotation } from "./helpers/session-v2/scenario-rotation.js";
import { recordedChecks, workChecks } from "./helpers/session-v2/scenario-expectations.js";
import { faultChecks } from "./helpers/session-v2/scenario-faults.js";
import { roomChecks } from "./helpers/session-v2/scenario-rooms.js";

const scenarios = replayScenarios();

function isolated(check: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "session-scenario-"));
  try {
    check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("§4.1 turns and item indexes use the revised columns", () =>
  isolated((dir) => {
    const path = join(dir, "history.sqlite");
    ReplayIndex.open(path).close();
    const db = sqliteDriver()!(path);
    try {
      const columns = (query: string) => db.all<{ name: string }>(query).map((row) => row.name);
      expect(columns("PRAGMA table_info(turns)")).toEqual([
        "sessionId",
        "turnId",
        "ordinal",
        "endOrdinal",
        "updatedOrdinal",
        "status",
        "reason",
        "completionKind",
        "error",
        "startedAt",
        "completedAt",
        "durationMs",
        "trigger",
        "wakeWorkIds",
        "firstUserItemId",
        "finalAgentItemId",
        "usage",
        "stats",
      ]);
      expect(columns("PRAGMA index_info(items_changes)")).toEqual([
        "sessionId",
        "updatedOrdinal",
        "turnId",
        "itemId",
      ]);
      expect(columns("PRAGMA index_info(items_session_page)")).toEqual([
        "sessionId",
        "parentItemId",
        "ordinal",
        "ordinalInFrame",
        "itemId",
      ]);
    } finally {
      db.close();
    }
  }));

test("§4.1 wake and termination fields survive a close and reopen by column", () =>
  isolated((dir) => {
    const { sessionId, frames } = scenarios["drive-worktree"].sample;
    const path = join(dir, "turns.sqlite");
    const writer = ReplayIndex.open(path);
    try {
      writer.project(sessionId, frames);
    } finally {
      writer.close();
    }
    const db = sqliteDriver()!(path);
    try {
      expect(
        db.get<Record<string, string | number>>(
          "SELECT trigger, wakeWorkIds, reason, completionKind, durationMs, usage FROM turns",
        ),
      ).toEqual({
        trigger: "backgroundWake",
        wakeWorkIds: '["prior-work"]',
        reason: "completed",
        completionKind: "background_wait",
        durationMs: 25,
        usage: '{"totalTokens":0}',
      });
    } finally {
      db.close();
    }
    const reader = ReplayIndex.open(path);
    try {
      expect(reader.turns(sessionId)[0]).toMatchObject({
        trigger: "backgroundWake",
        wakeWorkIds: ["prior-work"],
        reason: "completed",
        completionKind: "background_wait",
        startedAt: 10,
        completedAt: 35,
        durationMs: 25,
        usage: { totalTokens: 0 },
      });
      expect(reader.turns(sessionId)[0]!.firstUserItemId).toBeUndefined();
    } finally {
      reader.close();
    }
  }));

test("items/list resumes inside both a cross-turn page and an agent's multi-block message", () =>
  isolated((dir) => {
    const message = multiBlockCase().frames[1]!.event;
    if (message.type !== "assistant_message") throw new Error("Expected multi-block fixture");
    const sample = withSupplements(scenarios["agent-cross-turn"].sample, [
      {
        after: 11,
        event: { ...message, runId: "id7" },
        note: "§4.1 twelve top-level blocks after a turn boundary",
      },
      {
        after: 11,
        event: { ...message, runId: "id7", agentId: "id4" },
        note: "§4.1 same CLI id inside an agent owned by the previous turn",
      },
    ]);
    const { sessionId, frames } = sample;
    const index = ReplayIndex.open(join(dir, "pages.sqlite"));
    try {
      index.project(sessionId, frames);
      for (const [turnId, parent] of [
        [undefined, undefined],
        ["id2", "id4"],
        [undefined, "id4"],
      ] as const) {
        const first = index.itemsPage(sessionId, turnId, parent, 6);
        expect(first.nextCursor).toBeDefined();
        const second = index.itemsPage(sessionId, turnId, parent, 20, first.nextCursor);
        expect(second.nextCursor).toBeUndefined();
        expect(first.data.at(-1)!.ordinal).toBe(second.data[0]!.ordinal);
        expect(first.data.at(-1)!.ordinalInFrame + 1).toBe(second.data[0]!.ordinalInFrame);
        const joined = [...first.data, ...second.data];
        expect([...new Set(joined.map((i) => i.turnId))]).toEqual(
          parent ? ["id2"] : ["id2", "id7"],
        );
        expect(joined.every((i) => i.parentItemId === parent)).toBe(true);
        const blocks = joined.filter((i) => i.ordinal === (parent ? 13 : 12));
        expect(blocks.map((i) => i.itemId)).toEqual(
          Array.from({ length: 12 }, (_, n) => `${parent ? "id4:" : ""}m:block:${n}`),
        );
      }
    } finally {
      index.close();
    }
  }));

test("§9.1 recorded frames retain their scene and original one-based position", () => {
  const pool = recordedPool();
  for (const [sampleIndex, sample] of recordedCases().entries())
    for (const frame of sample.frames)
      expect(frame.source).toMatchObject({
        sampleIndex,
        frame: frame.ordinal,
        scene: pool[sampleIndex]!.scenes[0],
      });
});

test("a labelled StreamEvent supplement is carried by the physical journal", () =>
  isolated((dir) => {
    const { sample } = scenarios["drive-restart"];
    writeJournal(dir, sample);
    const journal = readJournal(dir, sample.sessionId);
    expect(journal.map((f) => f.event.type)).not.toContain("background_work_started");
    expect(journal.at(-1)!.event).toMatchObject({
      type: "background_agent_completed",
      agentId: "lost-work",
      status: "failed",
    });
    expect(carried(sample, journal)).toEqual(
      sample.frames.map(({ ordinal, event }) => ({ ordinal, event })),
    );
  }));

test("§9.1 every scene has a traceable input, explicit trigger and no unmarked edits", () => {
  expect(Object.keys(scenarios).sort()).toEqual(
    [
      "native",
      "codex",
      "claude-code",
      "agent",
      "question",
      "compact",
      "retry",
      "parallel",
      "agent-cross-turn",
      "async-answer",
      "async-close",
      "approval-restart",
      "open-gap",
      "rotation",
      "room-long",
      "room-diff",
      "room-withheld",
      "input-retry",
      "takeover-codex",
      "takeover-claude",
      "text-reconnect",
      "changes-update",
      "drive-next-turn",
      "drive-worktree",
      "drive-foreground",
      "drive-cancel",
      "drive-restart",
      "shell-exit",
    ].sort(),
  );
  expect(Object.keys(checks).sort()).toEqual(Object.keys(scenarios).sort());
  for (const entry of Object.values(scenarios)) verifyScenario(entry);
  const changed = structuredClone(scenarios["async-answer"]);
  changed.sample.frames[5]!.event.runId = "unmarked";
  expect(() => verifyScenario(changed)).toThrow("Unmarked change");
  const wrong = structuredClone(scenarios.retry);
  wrong.sample.frames[0]!.source!.scene = "parallel";
  expect(() => verifyScenario(wrong)).toThrow("Unknown recorded source");
});

const checks: Record<ScenarioId, (entry: Scenario, dir: string) => void> = {
  ...recordedChecks,
  ...workChecks,
  ...faultChecks,
  ...roomChecks,
  rotation: (entry, dir) => physicalRotation(dir, entry),
};
for (const id of Object.keys(scenarios) as ScenarioId[])
  test(`§9.1 ${id} — ${scenarios[id].trigger.action}`, () =>
    isolated((dir) => checks[id](scenarios[id], dir)));
