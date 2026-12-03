import { SqlTaskReadRows } from "./task-projection-rows.js";
import { displayTask, taskSnapshot } from "./task-projection.js";
import { join } from "node:path";
import { SettingsManager, userHome } from "@cjhyy/code-shell-core";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type { DesktopHostMethod } from "../desktop-host/server.js";
import { createTaskInboxPages } from "./task-inbox-pages.js";
import {
  checkedTaskObject,
  checkedTaskText,
  parseTaskInboxListQuery,
  type TaskInboxSnapshot,
  type TaskInboxRecordV1,
} from "./task-inbox-types.js";

let flagSettings: { home: string; manager: SettingsManager } | undefined;
/**
 * Checked on every task refresh and list request. One manager per user home
 * keeps its stamped scope view, so an unchanged settings file is not reparsed.
 */
export function taskInboxEnabled(): boolean {
  const home = userHome();
  if (flagSettings?.home !== home)
    flagSettings = {
      home,
      manager: new SettingsManager(join(home, ".code-shell", "no-repo"), "full"),
    };
  return flagSettings.manager.getForScope("user").featureFlags?.taskInboxV1 !== false;
}

/** The public port exposes only task reads. Lifecycle and executor commands use the private parent pipe. */
export function taskHostReads(
  storage: Promise<StateStorage>,
  enabled = taskInboxEnabled,
): [string, DesktopHostMethod][] {
  let readiness: Promise<StateStorage> | undefined;
  function ready() {
    return (readiness ??= storage
      .then(async (db) => {
        if (!(await db.request("tasks/ready"))) throw new Error("Task storage is unavailable");
        return db;
      })
      .catch((error) => {
        readiness = undefined;
        throw error;
      }));
  }
  // Committed snapshots per opened database and visibility; an unchanged
  // header skips the row read. A reopened database starts a new cache.
  const committed = new WeakMap<
    object,
    Map<string, { key: string; snapshot: TaskInboxSnapshot }>
  >();
  const pages = createTaskInboxPages(async (visibility) => {
    const db = await ready();
    let cache = committed.get(db);
    if (!cache) committed.set(db, (cache = new Map()));
    const indexed = db.readSnapshot((view) => {
      const rows = new SqlTaskReadRows(view);
      const header = rows.header();
      const key = `${header.version}:${header.intentVersion}`;
      const cached = cache.get(visibility);
      if (cached?.key === key) return cached.snapshot;
      const snapshot = taskSnapshot(rows, visibility);
      cache.set(visibility, { key, snapshot });
      return snapshot;
    });
    if (indexed) return indexed;
    const result = await db.request<TaskInboxSnapshot>("tasks/snapshot", { visibility });
    if (!result) throw new Error("Task storage is unavailable");
    return result;
  });
  const checkEnabled = () => {
    if (!enabled()) throw new Error("Task inbox is disabled");
  };
  return [
    [
      "tasks/list",
      {
        run(ctx, params) {
          checkEnabled();
          return pages.list(ctx.identity, parseTaskInboxListQuery(params), () => {
            ctx.assertCurrent();
            checkEnabled();
          });
        },
      },
    ],
    [
      "tasks/get",
      {
        async run(ctx, params) {
          checkEnabled();
          const input = checkedTaskObject(params, new Set(["taskKey"]));
          const taskKey = checkedTaskText(input.taskKey, "key", 1100);
          const db = await ready();
          const indexed = db.readSnapshot((view) =>
            new SqlTaskReadRows(view).rows({ key: taskKey }),
          );
          const result = indexed
            ? indexed[0]
              ? displayTask(indexed[0])
              : null
            : await db.request<TaskInboxRecordV1>("tasks/get", { taskKey });
          ctx.assertCurrent();
          checkEnabled();
          return result;
        },
      },
    ],
  ];
}
