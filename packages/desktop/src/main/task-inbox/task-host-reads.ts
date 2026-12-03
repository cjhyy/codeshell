import type { TaskSnapshotRead } from "./task-reads.js";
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
  // Committed snapshots per opened database and visibility. The read thread
  // compares headers, so an unchanged header copies nothing back. A reopened
  // database starts a new cache.
  const committed = new WeakMap<
    object,
    Map<string, { key: string; snapshot: TaskInboxSnapshot }>
  >();
  const pages = createTaskInboxPages(async (visibility) => {
    const db = await ready();
    let cache = committed.get(db);
    if (!cache) committed.set(db, (cache = new Map()));
    const cached = cache.get(visibility);
    const indexed = await db.query<TaskSnapshotRead>("tasks/snapshot", {
      visibility,
      known: cached?.key,
    });
    if (indexed?.snapshot) {
      cache.set(visibility, { key: indexed.key, snapshot: indexed.snapshot });
      return indexed.snapshot;
    }
    if (indexed && cached?.key === indexed.key) return cached.snapshot;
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
          const indexed = await db.query<{ record: TaskInboxRecordV1 | null }>("tasks/get", {
            taskKey,
          });
          const result = indexed
            ? indexed.record
            : await db.request<TaskInboxRecordV1>("tasks/get", { taskKey });
          ctx.assertCurrent();
          checkEnabled();
          return result;
        },
      },
    ],
  ];
}
