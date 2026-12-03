import { describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { PetLongTask } from "../../preload/types";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { PetPage } from "./PetPage";
import type { ProgressRow } from "./petProgress";
import {
  PROGRESS_STALE_AFTER_MS,
  cleanupAbandonsWork,
  groupProgressRowsByProject,
  progressRowCleanup,
  staleProgressCleanup,
} from "./petProgressCleanup";
import { PetProgressCountsContext, countProgressRows } from "./petProgressCounts";
import type { PetWorkItem } from "./petWorkMap";

const NOW = 10 * PROGRESS_STALE_AFTER_MS;

function propsOf(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

function findByProp(node: unknown, prop: string): any {
  const current = node as { childNodes?: unknown[] };
  if (propsOf(current)[prop] !== undefined) return current;
  for (const child of current.childNodes ?? []) {
    const found = findByProp(child, prop);
    if (found) return found;
  }
  return undefined;
}

function textOf(node: unknown): string {
  const current = node as { data?: string; textContent?: string; childNodes?: unknown[] };
  if (current.data !== undefined) return current.data;
  const children = (current.childNodes ?? []).map(textOf).join("");
  return children || current.textContent || "";
}

function sessionRow(
  id: string,
  state: ProgressRow["state"],
  workState: PetWorkItem["state"],
  workspace: string,
  updatedAt = NOW,
): ProgressRow {
  return {
    id,
    state,
    title: id,
    updatedAt,
    entry: {
      kind: "session",
      item: {
        id,
        group: workState === "needs-action" ? "pending" : "other",
        state: workState,
        workspace,
        title: id,
        lastActivityAt: updatedAt,
        navigation: { agentSessionId: id },
      },
    },
  };
}

/** A quiet session Mimi dispatched, carrying Mimi's records of it. */
function mimiRow(
  id: string,
  statuses: PetLongTask["status"][],
  updatedAt = NOW,
  extra: { stale?: boolean; orphan?: boolean } = {},
): ProgressRow {
  const row = sessionRow(id, "next", "idle", "relay", updatedAt);
  const tasks = statuses.map(
    (status, index) =>
      ({
        id: `${id}-${index}`,
        status,
        workspacePath: "/work/relay",
        objective: id,
      }) as PetLongTask,
  );
  if (row.entry.kind === "session") {
    row.entry.mimi = {
      tasks,
      current: tasks[tasks.length - 1]!,
      stale: extra.stale ?? false,
      origins: [],
      siblings: [],
      orphan: extra.orphan ?? false,
    };
  }
  return row;
}

describe("progress cleanup", () => {
  test("only settled rows can be cleaned; live and user-registered ones keep their controls", () => {
    expect(progressRowCleanup(sessionRow("failed", "next", "failed", "app"))).toEqual({
      dismissIds: ["failed"],
      tasks: [],
    });
    expect(progressRowCleanup(sessionRow("running", "running", "running", "app"))).toBeNull();
    expect(progressRowCleanup(sessionRow("decision", "pending", "needs-action", "app"))).toBeNull();
    // Work Mimi is still running keeps its row; a quiet one is cleaned together with Mimi's records.
    expect(progressRowCleanup(mimiRow("live", ["interrupted", "running"]))).toBeNull();
    const stopped = progressRowCleanup(mimiRow("stopped", ["completed", "interrupted"]))!;
    expect(stopped.dismissIds).toEqual(["stopped"]);
    expect(stopped.tasks.map((t) => t.id)).toEqual(["stopped-0", "stopped-1"]);
    expect(cleanupAbandonsWork(stopped)).toBe(true);
    expect(cleanupAbandonsWork(progressRowCleanup(mimiRow("ended", ["failed"]))!)).toBe(false);
    // The session ran again since: a record that looks live no longer protects the row.
    expect(
      progressRowCleanup(mimiRow("moved-on", ["running"], NOW, { stale: true }))?.dismissIds,
    ).toEqual(["moved-on"]);
    // A stand-in row has no session row to hide; only Mimi's record is closed.
    expect(
      progressRowCleanup(mimiRow("unlisted", ["paused"], NOW, { orphan: true }))?.dismissIds,
    ).toEqual([]);
    const registered: ProgressRow = {
      id: "follow-up:r",
      state: "next",
      title: "r",
      updatedAt: NOW,
      entry: {
        kind: "follow-up",
        row: { followUpId: "r", kind: "registered", title: "r", text: "x" },
      },
    };
    expect(progressRowCleanup(registered)).toBeNull();
  });

  test("bulk cleanup takes only 待推进 rows older than seven days", () => {
    const old = NOW - PROGRESS_STALE_AFTER_MS - 1;
    const rows = [
      sessionRow("old-failed", "next", "failed", "app", old),
      sessionRow("new-failed", "next", "failed", "app", NOW - 1),
      sessionRow("old-done", "completed", "completed", "app", old),
      mimiRow("old-task", ["interrupted"], old),
    ];
    const stale = staleProgressCleanup(rows, NOW);
    expect(stale.count).toBe(2);
    expect(stale.cleanup.dismissIds).toEqual(["old-failed", "old-task"]);
    expect(stale.cleanup.tasks.map((task) => task.id)).toEqual(["old-task-0"]);
  });

  test("rows group by project, newest project first", () => {
    const groups = groupProgressRowsByProject([
      sessionRow("a1", "next", "failed", "app"),
      mimiRow("r1", ["failed"]),
      sessionRow("a2", "next", "failed", "app"),
      sessionRow("none", "next", "failed", ""),
    ]);
    expect(groups.map((group) => [group.project, group.rows.map((row) => row.id)])).toEqual([
      ["app", ["a1", "a2"]],
      ["relay", ["r1"]],
      ["", ["none"]],
    ]);
  });

  test("the page summary shows the counts the overview reports", async () => {
    ensureMiniDom();
    (window as unknown as Record<string, any>).codeshell = {};
    function Reporter() {
      const report = React.useContext(PetProgressCountsContext);
      React.useEffect(() => {
        report?.(
          countProgressRows([
            sessionRow("p", "pending", "needs-action", "app"),
            sessionRow("r1", "running", "running", "app"),
            sessionRow("r2", "running", "running", "app"),
          ]),
        );
      }, [report]);
      return null;
    }
    const container = document.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    // The projection alone would say 5 running and 4 pending; the overview's rows win.
    await act(async () => {
      root.render(
        <PetPage runningCount={5} pendingCount={4}>
          <Reporter />
          <div />
        </PetPage>,
      );
      await flushMicrotasks();
    });
    const toggle = findByProp(container, "data-pet-work-toggle");
    expect(textOf(toggle)).toContain("1");
    expect(textOf(toggle)).toContain("2");
    expect(textOf(toggle)).not.toContain("5");
    await act(async () => root.unmount());
  });
});
