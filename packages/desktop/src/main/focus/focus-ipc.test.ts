import { describe, expect, test } from "bun:test";
import type { FocusLogCall, FocusOrganizeStatus } from "../../shared/focus-log.js";
import type { FocusWeekChoice, FocusWeekStatus } from "../../shared/focus-week.js";
import { createFocusActions } from "./focus-ipc.js";

const ITEM = "aaaaaaaa-0000-4000-8000-000000000001";

function setup(reply: unknown = { status: "saved" }) {
  const calls: FocusLogCall[] = [];
  const starts: string[] = [];
  const weeks: FocusWeekChoice[] = [];
  let changes = 0;
  let status: FocusOrganizeStatus = { state: "idle" };
  let week: FocusWeekStatus = { state: "idle" };
  const actions = createFocusActions({
    log: (async (call: FocusLogCall) => {
      calls.push(call);
      return reply;
    }) as never,
    organizer: {
      // A run that never ends: organize must answer without waiting for it.
      start: (trigger) => {
        starts.push(trigger);
        status = { state: "running", trigger, startedAt: 1, batch: 0, batches: 0 };
        return new Promise(() => {});
      },
      status: () => status,
    },
    weekly: {
      // A report that never ends, or one that fails: either way the window is answered at once.
      start: (choice) => {
        weeks.push(choice);
        week = { state: "running", week: "2026-12-07", startedAt: 1 };
        return choice === "last" ? Promise.reject(Error("lost")) : new Promise(() => {});
      },
      status: () => week,
    },
    changed: () => {
      changes += 1;
    },
  });
  return { actions, calls, starts, weeks, changes: () => changes };
}

describe("Focus requests from a window", () => {
  test("a read is checked and answered from the log without telling anyone", async () => {
    const f = setup({ items: [] });
    expect(await f.actions.read({ view: "item", item: null, limit: 30 })).toEqual({ items: [] });
    expect(f.calls).toEqual([{ type: "read", query: { view: "item", item: null, limit: 30 } }]);
    expect(f.changes()).toBe(0);
    await expect(f.actions.read({ view: "everything" })).rejects.toThrow("Invalid Focus");
    await expect(f.actions.read({ view: "days", limit: 500 })).rejects.toThrow("Invalid Focus");
    expect(f.calls).toHaveLength(1);
  });

  test("a stored change tells every window; a stale or invalid one does not", async () => {
    const saved = setup({ status: "saved" });
    await saved.actions.edit({ op: "create", title: " 0.12 发版 " });
    expect(saved.calls).toEqual([{ type: "edit", edit: { op: "create", title: "0.12 发版" } }]);
    expect(saved.changes()).toBe(1);

    const stale = setup({ status: "stale", item: { id: ITEM, revision: 3 } });
    expect(
      await stale.actions.edit({ op: "close", item: ITEM, expectedRevision: 2 }),
    ).toMatchObject({ status: "stale" });
    expect(stale.changes()).toBe(0);

    await expect(saved.actions.edit({ op: "close", item: ITEM })).rejects.toThrow("Invalid Focus");
    await expect(saved.actions.edit({ op: "run" })).rejects.toThrow("Invalid Focus");
    expect(saved.calls).toHaveLength(1);
  });

  test("organize answers with the status at once and never waits for the run", async () => {
    const f = setup();
    expect(await f.actions.organize("status")).toEqual({ state: "idle" });
    expect(f.starts).toEqual([]);
    expect(await f.actions.organize("start")).toMatchObject({
      state: "running",
      trigger: "manual",
    });
    expect(f.starts).toEqual(["manual"]);
    await expect(f.actions.organize({ action: "start" })).rejects.toThrow(
      "Invalid Focus organize request",
    );
    await expect(f.actions.organize("schedule")).rejects.toThrow("Invalid Focus organize request");
    expect(f.starts).toEqual(["manual"]);
  });

  test("a week report answers with the status at once; only this or last week can be asked for", async () => {
    const f = setup();
    expect(await f.actions.week("status")).toEqual({ state: "idle" });
    expect(f.weeks).toEqual([]);
    expect(await f.actions.week({ action: "start", week: "this" })).toEqual({
      state: "running",
      week: "2026-12-07",
      startedAt: 1,
    });
    // A start that fails later is not this request's failure; the status says how it ended.
    expect(await f.actions.week({ action: "start", week: "last" })).toMatchObject({
      state: "running",
    });
    expect(f.weeks).toEqual(["this", "last"]);
    for (const bad of ["start", { action: "start", week: "2026-11-30" }, { week: "this" }])
      await expect(f.actions.week(bad)).rejects.toThrow("Invalid Focus week request");
    expect(f.weeks).toEqual(["this", "last"]);
    // A report writes through the store, not the window's request.
    expect(f.calls).toEqual([]);
  });
});
