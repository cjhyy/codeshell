import { afterEach, describe, expect, test } from "bun:test";
import {
  FOCUS_LIMITS,
  focusCwd,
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
    const many = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ ...row, session: `claude:s${i}` }));
    expect(
      focusRunBody({ ...run, records: many(FOCUS_LIMITS.recordsPerRun) }).records,
    ).toHaveLength(FOCUS_LIMITS.recordsPerRun);
    expect(bad({ records: many(FOCUS_LIMITS.recordsPerRun + 1) })).toThrow("Invalid Focus run");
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

  test("a digest request is counted before its keys are checked, and never reaches back further than a run", () => {
    const now = Date.UTC(2026, 11, 8, 4);
    const marks = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, n) => [`claude:s${n}`, now]));
    const request = (patch: Record<string, unknown>) =>
      focusDigestRequest({ now, since: now - 1000, seen: {}, ignored: [], limit: 60, ...patch });
    expect(Object.keys(request({ seen: marks(FOCUS_LIMITS.planSessions) }).seen)).toHaveLength(
      FOCUS_LIMITS.planSessions,
    );
    for (const seen of [marks(FOCUS_LIMITS.planSessions + 1), [], null, "claude:s1"])
      expect(() => request({ seen })).toThrow("Invalid Focus digest request");
    const ignored = Array.from({ length: FOCUS_LIMITS.planSessions + 1 }, (_, n) => `claude:s${n}`);
    expect(() => request({ ignored })).toThrow("Invalid Focus digest request");
    expect(request({ since: 0 }).since).toBe(now - FOCUS_LIMITS.lookbackMs - 60_000);
    expect(request({}).since).toBe(now - 1000);
  });

  test("a digest request may name the pinned CodeShell sessions, counted and checked", () => {
    const now = Date.UTC(2026, 11, 8, 4);
    const request = (patch: Record<string, unknown>) =>
      focusDigestRequest({ now, since: now - 1000, seen: {}, ignored: [], limit: 60, ...patch });
    expect(request({})).not.toHaveProperty("pinned");
    expect(request({ pinned: ["codeshell:cron-1"] }).pinned).toEqual(["codeshell:cron-1"]);
    const many = Array.from({ length: FOCUS_LIMITS.planSessions + 1 }, (_, n) => `codeshell:s${n}`);
    expect(request({ pinned: many.slice(1) }).pinned).toHaveLength(FOCUS_LIMITS.planSessions);
    // Only CodeShell sessions are listed by the Host; the others are read whatever started them.
    for (const pinned of [many, "codeshell:a", [1], ["claude:abc"], ["codeshell:../x"]])
      expect(() => request({ pinned })).toThrow("Invalid Focus");
  });

  test("unknown fields are rejected at every level", () => {
    const row = {
      session: "claude:abc",
      day: "2026-12-08",
      item: ITEM,
      text: "x",
      title: "t",
      source: "claude",
      at: 1,
    };
    const run = {
      trigger: "manual",
      by: "api",
      newItems: [{ id: ITEM, title: "a" }],
      records: [row],
      days: [{ day: "2026-12-08", text: "x" }],
      seen: [{ session: "claude:abc", at: 1 }],
      left: 0,
    };
    expect(focusRunBody(run).left).toBe(0);
    const extra = { extra: 1 };
    for (const bad of [
      { ...run, ...extra },
      { ...run, records: [{ ...row, ...extra }] },
      { ...run, newItems: [{ ...run.newItems[0], ...extra }] },
      { ...run, days: [{ ...run.days[0], ...extra }] },
      { ...run, seen: [{ ...run.seen[0], ...extra }] },
    ])
      expect(() => focusRunBody(bad)).toThrow("Invalid Focus");
    expect(() =>
      focusLogCall({ type: "plan", now: 5, claim: { owner: ITEM, ttlMs: 5_000, ...extra } }),
    ).toThrow("Invalid Focus call");
    for (const query of [
      { view: "overview", ...extra },
      { view: "item", item: null, ...extra },
      { view: "days", ...extra },
    ])
      expect(() => focusViewQuery(query)).toThrow("Invalid Focus view");
    expect(() => focusEditInput({ op: "move", session: "claude:a", item: null, ...extra })).toThrow(
      "Invalid Focus edit",
    );
    expect(() =>
      focusDigestRequest({ now: 1, since: 1, seen: {}, ignored: [], limit: 1, ...extra }),
    ).toThrow("Invalid Focus digest request");
  });

  test("a revision starts at 1 and a lease lasts at most an hour", () => {
    const edit = { op: "close", item: ITEM };
    expect(focusEditInput({ ...edit, expectedRevision: 1 }).op).toBe("close");
    for (const expectedRevision of [0, -1, 1.5, "1"])
      expect(() => focusEditInput({ ...edit, expectedRevision })).toThrow("Invalid Focus");
    const plan = (ttlMs: number) => () =>
      focusLogCall({ type: "plan", now: 5, claim: { owner: ITEM, ttlMs } });
    expect(plan(60 * 60_000)()).toBeTruthy();
    expect(plan(1_000)()).toBeTruthy();
    expect(plan(60 * 60_000 + 1)).toThrow("Invalid Focus call");
    expect(plan(999)).toThrow("Invalid Focus call");
  });

  test("a note keeps newlines and turns other control characters into spaces", () => {
    const note = (text: string) =>
      (
        focusEditInput({ op: "note", item: ITEM, expectedRevision: 1, note: text }) as {
          note: string;
        }
      ).note;
    expect(note("a\tb\u0007c\u2028d\ne\r\nf\rg")).toBe("a b c d\ne\nf\ng");
  });

  test("session ids that look like paths are rejected, real ids pass", () => {
    const move = (session: string) => () => focusEditInput({ op: "move", session, item: null });
    for (const session of ["claude:..", "codeshell:.", "claude:a..b", "codex:..x", "claude:x/y"])
      expect(move(session)).toThrow("Invalid Focus session");
    for (const session of [
      "claude:7f3c2d1e-9a4b-4c5d-8e6f-0a1b2c3d4e5f",
      "codex:rollout-2026-12-08T10-00-00-7f3c2d1e",
      "codeshell:a.b",
      "claude:.hidden",
      "claude:abc.",
    ])
      expect(move(session)()).toBeTruthy();
  });

  test("a lone surrogate becomes U+FFFD and the largest run still fits a line", () => {
    expect(focusLine("a\ud800b", 10)).toBe("a\ufffdb");
    expect(focusLine("a\udc00", 10)).toBe("a\ufffd");
    const lone = "\ud800";
    const run = focusRunBody({
      trigger: "schedule",
      by: "api",
      newItems: Array.from({ length: FOCUS_LIMITS.newItemsPerRun }, (_, i) => ({
        id: `00000000-0000-4000-8000-00000000000${i}`,
        title: lone.repeat(FOCUS_LIMITS.title),
      })),
      records: Array.from({ length: FOCUS_LIMITS.recordsPerRun }, (_, i) => ({
        session: `claude:${String(i).padStart(3, "0")}${"x".repeat(125)}`,
        day: "2026-12-08",
        item: ITEM,
        text: lone.repeat(FOCUS_LIMITS.record),
        title: lone.repeat(FOCUS_LIMITS.sessionTitle),
        project: lone.repeat(FOCUS_LIMITS.project),
        // The widest folder: every unit takes three bytes in UTF-8.
        cwd: "/" + "中".repeat(FOCUS_LIMITS.cwd - 1),
        source: "claude",
        at: Number.MAX_SAFE_INTEGER,
      })),
      days: Array.from({ length: FOCUS_LIMITS.daysPerRun }, (_, i) => ({
        day: `2026-12-0${i + 1}`,
        text: lone.repeat(FOCUS_LIMITS.day),
      })),
      seen: Array.from({ length: FOCUS_LIMITS.recordsPerRun }, (_, i) => ({
        session: `claude:${String(i).padStart(3, "0")}${"x".repeat(125)}`,
        at: Number.MAX_SAFE_INTEGER,
      })),
      left: Number.MAX_SAFE_INTEGER,
    });
    expect(run.records[0]!.text).toBe("\ufffd".repeat(FOCUS_LIMITS.record));
    expect(run.records[0]!.cwd).toHaveLength(FOCUS_LIMITS.cwd);
    const line = JSON.stringify({
      v: 1,
      id: ITEM,
      at: Number.MAX_SAFE_INTEGER,
      kind: "run",
      ...run,
    });
    expect(Buffer.byteLength(line + "\n")).toBeLessThanOrEqual(FOCUS_LIMITS.lineBytes);
  });

  test("a sparse array cannot slip a hole past the row checks", () => {
    const row = {
      session: "claude:abc",
      day: "2026-12-08",
      item: null,
      text: "x",
      title: "t",
      source: "claude",
      at: 1,
    };
    const base = {
      trigger: "manual",
      by: "api",
      newItems: [],
      records: [],
      days: [],
      seen: [],
      left: 0,
    };
    // eslint-disable-next-line no-sparse-arrays
    const hole = [, row];
    expect(() => focusRunBody(structuredClone({ ...base, records: hole }))).toThrow(
      "Invalid Focus",
    );
    // eslint-disable-next-line no-sparse-arrays
    expect(() => focusRunBody(structuredClone({ ...base, newItems: [,] }))).toThrow(
      "Invalid Focus",
    );
    // eslint-disable-next-line no-sparse-arrays
    expect(() => focusRunBody(structuredClone({ ...base, days: [,] }))).toThrow("Invalid Focus");
  });

  test("a seen entry needs a well-formed session ref", () => {
    const base = { trigger: "manual", by: "api", newItems: [], records: [], days: [], left: 0 };
    const seen = (session: string) => () => focusRunBody({ ...base, seen: [{ session, at: 1 }] });
    expect(seen("claude:abc")().seen).toEqual([{ session: "claude:abc", at: 1 }]);
    expect(seen("slack:x")).toThrow("Invalid Focus session");
    expect(seen("claude:..")).toThrow("Invalid Focus session");
  });

  test("a note repairs a lone surrogate", () => {
    const edit = { op: "note", item: ITEM, expectedRevision: 1, note: "a\ud800" };
    expect((focusEditInput(edit) as { note: string }).note).toBe("a\ufffd");
  });

  test("a line limit below 1 yields nothing", () => {
    expect(focusLine("abcdef", 0)).toBe("");
    expect(focusLine("abcdef", -3)).toBe("");
    expect(focusLine("abcdef", 1)).toBe("…");
  });

  test("a day must be a real calendar day", () => {
    const drop = (day: string) => () => focusEditInput({ op: "drop", session: "claude:s1", day });
    for (const bad of ["2026-02-31", "2026-02-29", "2026-04-31", "2026-13-01", "2026-12-00"])
      expect(drop(bad)).toThrow("Invalid Focus day");
    for (const good of ["2024-02-29", "2026-12-31", "2026-01-01"])
      expect(drop(good)()).toEqual({ op: "drop", session: "claude:s1", day: good });
  });

  test("only a CLI session's record keeps a folder: absolute, one line, bounded", () => {
    const body = (patch: Record<string, unknown>) => ({
      trigger: "manual",
      by: "api",
      newItems: [],
      records: [
        {
          session: "codex:s1",
          day: "2026-12-08",
          item: null,
          text: "做了事",
          title: "会话",
          source: "codex",
          at: 1,
          ...patch,
        },
      ],
      days: [],
      seen: [],
      left: 0,
    });
    expect(focusRunBody(body({ cwd: "/work/app" })).records[0]!.cwd).toBe("/work/app");
    expect(focusRunBody(body({ cwd: "C:\\work\\app" })).records[0]!.cwd).toBe("C:\\work\\app");
    expect(focusRunBody(body({})).records[0]).not.toHaveProperty("cwd");
    for (const cwd of [
      "work/app",
      "",
      "/a\nb",
      "/a\u0000b",
      "/\ud800",
      "/" + "x".repeat(FOCUS_LIMITS.cwd),
      42,
    ])
      expect(() => focusRunBody(body({ cwd }))).toThrow("Invalid Focus record");
    // A CodeShell session opens by its id alone.
    expect(() =>
      focusRunBody(body({ session: "codeshell:s1", source: "codeshell", cwd: "/work/app" })),
    ).toThrow("Invalid Focus record");
    expect(focusCwd("/" + "x".repeat(FOCUS_LIMITS.cwd - 1))).toHaveLength(FOCUS_LIMITS.cwd);
    expect(focusCwd("relative")).toBeUndefined();
  });
});
