import { afterEach, describe, expect, test } from "bun:test";
import {
  FOCUS_LIMITS,
  focusDay,
  focusDigestRequest,
  focusEditInput,
  focusLine,
  focusLogCall,
  focusRunBody,
  focusViewQuery,
} from "./focus-log.js";

const ITEM = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER = "11111111-2222-4333-8444-555555555555";
const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

describe("Focus log input", () => {
  test("a day is the owner's local calendar day", () => {
    const lateEvening = Date.UTC(2026, 11, 7, 16, 30); // 2026-12-08 00:30 in Shanghai
    process.env.TZ = "Asia/Shanghai";
    expect(focusDay(lateEvening)).toBe("2026-12-08");
    process.env.TZ = "America/Los_Angeles";
    expect(focusDay(lateEvening)).toBe("2026-12-07");
  });

  test("a line is trimmed, single-spaced and cut without splitting a character", () => {
    expect(focusLine("  修好了\n\t登录  ", 20)).toBe("修好了 登录");
    expect(focusLine("abcdef", 4)).toBe("abc…");
    expect(focusLine("ab😀cd", 4)).toBe("ab…");
    expect(focusLine(42, 4)).toBe("");
  });

  test("every edit is checked and stripped to its own fields", () => {
    expect(focusEditInput({ op: "create", title: "  0.12 发版 " })).toEqual({
      op: "create",
      title: "0.12 发版",
    });
    expect(
      focusEditInput({ op: "note", item: ITEM, expectedRevision: 2, note: "第一行\r\n第二行" }),
    ).toEqual({ op: "note", item: ITEM, expectedRevision: 2, note: "第一行\n第二行" });
    expect(focusEditInput({ op: "move", session: "claude:abc", item: null })).toEqual({
      op: "move",
      session: "claude:abc",
      item: null,
    });
    expect(focusEditInput({ op: "drop", session: "codex:t1", day: "2026-12-08" })).toEqual({
      op: "drop",
      session: "codex:t1",
      day: "2026-12-08",
    });
    for (const bad of [
      { op: "create", title: "" },
      { op: "create", title: "x".repeat(FOCUS_LIMITS.title + 1) },
      { op: "create", title: "ok", extra: 1 },
      { op: "rename", item: ITEM, title: "ok" },
      { op: "rename", item: "not-an-id", expectedRevision: 1, title: "ok" },
      { op: "note", item: ITEM, expectedRevision: 1, note: "x".repeat(FOCUS_LIMITS.note + 1) },
      { op: "merge", item: ITEM, expectedRevision: 1, into: ITEM },
      { op: "move", session: "slack:abc", item: null },
      { op: "move", session: "claude:../etc", item: null },
      { op: "drop", session: "codex:t1", day: "12-08" },
      { op: "unknown" },
      null,
    ])
      expect(() => focusEditInput(bad)).toThrow("Invalid Focus");
  });

  test("a run keeps only bounded, well-formed rows", () => {
    const run = focusRunBody({
      trigger: "manual",
      by: "external",
      newItems: [{ id: ITEM, title: "手机 App" }],
      records: [
        {
          session: "claude:abc",
          day: "2026-12-08",
          item: ITEM,
          text: "排查了\n审批记录",
          title: "审批记录看不到记录",
          project: "codeshell",
          source: "claude",
          at: 1_765_201_800_000,
        },
      ],
      days: [{ day: "2026-12-08", text: "主要在收尾 0.12 发版。" }],
      seen: [{ session: "claude:abc", at: 1_765_201_800_000 }],
      left: 0,
    });
    expect(run.records[0]!.text).toBe("排查了 审批记录");
    const row = run.records[0]!;
    const bad = (patch: object) => () => focusRunBody({ ...run, ...patch });
    expect(bad({ trigger: "cron" })).toThrow("Invalid Focus run");
    expect(bad({ records: [row, row] })).toThrow("Invalid Focus run");
    expect(bad({ records: [{ ...row, source: "codex" }] })).toThrow("Invalid Focus record");
    expect(bad({ records: [{ ...row, text: "  " }] })).toThrow("Invalid Focus record");
    expect(bad({ records: Array(FOCUS_LIMITS.recordsPerRun + 1).fill(row) })).toThrow(
      "Invalid Focus run",
    );
    expect(
      bad({
        newItems: [
          { id: ITEM, title: "a" },
          { id: ITEM, title: "b" },
        ],
      }),
    ).toThrow("Invalid Focus run");
    expect(bad({ left: -1 })).toThrow("Invalid Focus run");
    expect(
      bad({ days: Array(FOCUS_LIMITS.daysPerRun + 1).fill({ day: "2026-12-08", text: "x" }) }),
    ).toThrow("Invalid Focus run");
  });

  test("calls, views and digest requests reject unknown shapes", () => {
    expect(focusLogCall({ type: "plan", now: 5 })).toEqual({ type: "plan", now: 5 });
    const claim = { owner: ITEM, ttlMs: 480_000 };
    expect(focusLogCall({ type: "plan", now: 5, claim })).toEqual({ type: "plan", now: 5, claim });
    expect(focusLogCall({ type: "release", owner: ITEM })).toEqual({
      type: "release",
      owner: ITEM,
    });
    expect(() => focusLogCall({ type: "plan", now: 5, claim: { owner: ITEM, ttlMs: 5 } })).toThrow(
      "Invalid Focus call",
    );
    expect(() => focusLogCall({ type: "release", owner: "me" })).toThrow("Invalid Focus call");
    expect(focusLogCall({ type: "read", query: { view: "overview" } })).toEqual({
      type: "read",
      query: { view: "overview" },
    });
    expect(focusViewQuery({ view: "item", item: null, before: "2026-12-08", limit: 30 })).toEqual({
      view: "item",
      item: null,
      before: "2026-12-08",
      limit: 30,
    });
    expect(focusViewQuery({ view: "days" })).toEqual({ view: "days" });
    expect(() => focusViewQuery({ view: "item", item: OTHER, limit: 91 })).toThrow("Invalid Focus");
    expect(() => focusLogCall({ type: "read", query: { view: "overview" }, more: 1 })).toThrow(
      "Invalid Focus call",
    );
    expect(() => focusLogCall({ type: "delete" })).toThrow("Invalid Focus call");
    expect(
      focusDigestRequest({
        now: 10,
        since: 1,
        seen: { "codex:t1": 4 },
        ignored: ["claude:abc"],
        limit: 60,
      }),
    ).toEqual({ now: 10, since: 1, seen: { "codex:t1": 4 }, ignored: ["claude:abc"], limit: 60 });
    expect(() =>
      focusDigestRequest({ now: 10, since: 1, seen: { "x:1": 4 }, ignored: [], limit: 60 }),
    ).toThrow("Invalid Focus session");
    expect(() =>
      focusDigestRequest({ now: 10, since: 1, seen: {}, ignored: [], limit: 0 }),
    ).toThrow("Invalid Focus digest request");
  });
});
