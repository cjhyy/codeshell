import type { StorageReadHandlers } from "@cjhyy/code-shell-core/internal/storage";
import { SqlTaskReadRows } from "./task-projection-rows.js";
import { displayTask, taskSnapshot } from "./task-projection.js";
import type { TaskInboxRecordV1, TaskInboxSnapshot } from "./task-inbox-types.js";

export interface TaskSnapshotRead {
  /** `version:intentVersion` of the committed header the snapshot belongs to. */
  key: string;
  /** Omitted when the caller already holds `key`. */
  snapshot?: TaskInboxSnapshot;
}

/** Task reads served by the storage read thread, one WAL snapshot each. */
export const taskReads: StorageReadHandlers = {
  "tasks/snapshot": ({ db }, payload): TaskSnapshotRead => {
    const { visibility, known } = payload as {
      visibility: "visible" | "hidden" | "all";
      known?: string;
    };
    const rows = new SqlTaskReadRows(db);
    const header = rows.header();
    const key = `${header.version}:${header.intentVersion}`;
    // An unchanged header skips both the row read and the copy back to the Host.
    if (key === known) return { key };
    return { key, snapshot: taskSnapshot(rows, visibility) };
  },
  "tasks/get": ({ db }, payload): { record: TaskInboxRecordV1 | null } => {
    const [row] = new SqlTaskReadRows(db).rows({ key: (payload as { taskKey: string }).taskKey });
    return { record: row ? displayTask(row) : null };
  },
};
