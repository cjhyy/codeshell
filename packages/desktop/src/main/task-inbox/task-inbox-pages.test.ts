import { describe, expect, test } from "bun:test";
import { createTaskInboxPages } from "./task-inbox-pages.js";
import { STALE_INTERRUPTED_MS, mapTaskInboxRecord } from "./task-inbox-mappers.js";
import type {
  TaskInboxListQuery,
  TaskInboxRecordV1,
  TaskInboxSnapshot,
  TaskStatus,
} from "./task-inbox-types.js";

const NOW = 1_900_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const row = (
  id: string,
  status: TaskStatus,
  ageMs: number,
  patch: Partial<TaskInboxRecordV1> = {},
) =>
  mapTaskInboxRecord({
    source: "background-job",
    sourceId: id,
    title: id,
    status,
    sourceRevision: "1",
    createdAt: NOW - ageMs,
    updatedAt: NOW - ageMs,
    ...patch,
  });

function setup(records: TaskInboxRecordV1[]) {
  const snapshot: TaskInboxSnapshot = { version: 1, records, errors: [] };
  const pages = createTaskInboxPages(
    async (visibility) => ({
      ...snapshot,
      records: records.filter(
        (r) => visibility === "all" || Boolean(r.hidden) === (visibility === "hidden"),
      ),
    }),
    () => NOW,
  );
  const list = (query: TaskInboxListQuery) => pages.list({}, query, () => undefined);
  return { list };
}

describe("task inbox pages", () => {
  const records = [
    row("fresh-interrupted", "interrupted", 6 * DAY),
    row("old-interrupted", "interrupted", 8 * DAY),
    row("old-done", "done", 30 * DAY),
    row("old-failed", "failed", 30 * DAY),
    row("old-waiting", "waiting", 30 * DAY),
    row("old-hidden-interrupted", "interrupted", 30 * DAY, { hidden: true }),
    row("waiting", "waiting", DAY),
    row("paused", "paused", DAY),
  ];
  const ids = (result: { records: TaskInboxRecordV1[] }) => result.records.map((r) => r.sourceId);

  test("the default view hides interrupted work older than seven days but nothing else", async () => {
    expect(STALE_INTERRUPTED_MS).toBe(7 * DAY);
    const { list } = setup(records.filter((r) => !r.hidden));
    const result = await list({ visibility: "visible" });
    expect(ids(result)).not.toContain("old-interrupted");
    expect(ids(result)).toContain("fresh-interrupted");
    for (const keep of ["old-done", "old-failed", "old-waiting", "waiting", "paused"])
      expect(ids(result)).toContain(keep);
  });
  test("the all view still shows the stale interrupted records", async () => {
    const { list } = setup(records);
    expect(ids(await list({ visibility: "all" }))).toContain("old-interrupted");
  });
  test("the hidden view is unchanged and group counts follow the visible set", async () => {
    const { list } = setup(records);
    expect(ids(await list({ visibility: "hidden" }))).toEqual(["old-hidden-interrupted"]);
    const head = await list({ visibility: "visible", groupHead: 50 });
    expect(head.groupCounts).toEqual({
      waiting: 3,
      running: 0,
      failed: 1,
      interrupted: 1,
      done: 1,
    });
  });
  test("exactly seven days old is still visible; one millisecond older is not", async () => {
    const { list } = setup([
      row("edge", "interrupted", STALE_INTERRUPTED_MS),
      row("past-edge", "interrupted", STALE_INTERRUPTED_MS + 1),
    ]);
    expect(ids(await list({ visibility: "visible" }))).toEqual(["edge"]);
  });
  test("a cached view drops a record when the clock passes its seven-day mark", async () => {
    let clock = NOW;
    const snapshot: TaskInboxSnapshot = {
      version: 1,
      records: [
        row("aging", "interrupted", 7 * DAY - 60_000),
        row("fresh", "interrupted", DAY),
        row("waiting", "waiting", DAY),
      ],
      errors: [],
    };
    const pages = createTaskInboxPages(
      async () => snapshot,
      () => clock,
    );
    const head = () => pages.list({}, { visibility: "visible", groupHead: 50 }, () => undefined);
    expect((await head()).groupCounts?.interrupted).toBe(2);
    clock += 2 * 60_000;
    const later = await head();
    expect(later.groupCounts?.interrupted).toBe(1);
    expect(later.records.map((r) => r.sourceId)).not.toContain("aging");
  });
});
