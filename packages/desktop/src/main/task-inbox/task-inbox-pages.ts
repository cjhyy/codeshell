import { randomUUID } from "node:crypto";
import {
  compareTaskInboxRecords,
  deduplicateTaskInboxRecords,
  isTaskInboxDefaultVisible,
  staleInterruptedExpiry,
} from "./task-inbox-mappers.js";
import {
  isBackgroundWork,
  taskInboxGroup,
  taskInboxProject,
} from "../../shared/task-inbox-groups.js";
import type {
  TaskInboxGroupCounts,
  TaskInboxListQuery,
  TaskInboxListResult,
  TaskInboxSnapshot,
  TaskInboxVisibility,
} from "./task-inbox-types.js";

/**
 * Cursor snapshots belong to one committed document. A new port or frame
 * cannot reuse a cursor, but every window and refresh of the same committed
 * version and filter shares one immutable deduplicated, sorted view.
 */
function recordsFingerprint(snapshot: TaskInboxSnapshot): number {
  let hash = 0x811c9dc5 ^ snapshot.records.length;
  const mix = (text: string) => {
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  };
  for (const record of snapshot.records) {
    mix(record.taskKey);
    mix(record.sourceRevision);
    mix(`${record.status}:${record.updatedAt}:${record.hidden ? 1 : 0}`);
  }
  mix(JSON.stringify(snapshot.errors));
  return hash >>> 0;
}

export function createTaskInboxPages(
  read: (visibility: TaskInboxVisibility) => Promise<TaskInboxSnapshot>,
  now: () => number = Date.now,
) {
  type View = {
    version: number;
    fingerprint: number;
    snapshot: TaskInboxSnapshot;
    bytes: number;
    /** First moment a record still shown here becomes a stale interrupted one. */
    expiresAt: number;
  };
  const pages = new Map<
    string,
    { owner: object; expires: number; query: string; snapshot: TaskInboxSnapshot; bytes: number }
  >();
  // One shared view per filter; a newer committed version replaces it.
  const views = new Map<string, View>();
  const queryKey = (query: TaskInboxListQuery) =>
    JSON.stringify([
      query.source,
      query.status,
      query.projectId,
      query.search,
      query.visibility ?? "visible",
    ]);
  const prune = () => {
    for (const [id, page] of pages) if (page.expires < Date.now()) pages.delete(id);
    let bytes = [...pages.values()].reduce((total, page) => total + page.bytes, 0);
    while (pages.size > 8 || bytes > 96 * 1024 * 1024) {
      const oldest = pages.keys().next().value!;
      bytes -= pages.get(oldest)!.bytes;
      pages.delete(oldest);
    }
  };
  function sharedView(key: string, current: TaskInboxSnapshot, query: TaskInboxListQuery): View {
    // A restored Host database can reuse a version number for other rows.
    const fingerprint = recordsFingerprint(current);
    const cached = views.get(key);
    if (
      cached &&
      cached.version === current.version &&
      cached.fingerprint === fingerprint &&
      now() < cached.expiresAt
    )
      return cached;
    const search = query.search?.trim().toLocaleLowerCase();
    const cutoff = (query.visibility ?? "visible") === "visible" ? now() : undefined;
    const snapshot: TaskInboxSnapshot = Object.freeze({
      ...current,
      records: deduplicateTaskInboxRecords(current.records)
        .filter(
          (record) =>
            (cutoff === undefined || isTaskInboxDefaultVisible(record, cutoff)) &&
            (!query.source || record.source === query.source) &&
            (!query.status || record.status === query.status) &&
            (!query.projectId || record.projectId === query.projectId) &&
            (!search || record.title.toLocaleLowerCase().includes(search)),
        )
        .sort(compareTaskInboxRecords),
    });
    let expiresAt = Infinity;
    if (cutoff !== undefined)
      for (const record of snapshot.records)
        expiresAt = Math.min(expiresAt, staleInterruptedExpiry(record) ?? Infinity);
    const view: View = {
      version: current.version,
      fingerprint,
      snapshot,
      expiresAt,
      bytes: Buffer.byteLength(JSON.stringify(snapshot)),
    };
    views.delete(key);
    views.set(key, view);
    while (views.size > 8) views.delete(views.keys().next().value!);
    return view;
  }
  function groupHead(snapshot: TaskInboxSnapshot, size: number): TaskInboxListResult {
    const groupCounts: TaskInboxGroupCounts = {
      waiting: 0,
      running: 0,
      failed: 0,
      interrupted: 0,
      done: 0,
    };
    const records: TaskInboxSnapshot["records"] = [];
    const projects = new Set<string>();
    // The view is already in group order, newest first within each group.
    for (const record of snapshot.records) {
      if (!isBackgroundWork(record)) continue;
      const project = taskInboxProject(record);
      if (project) projects.add(project);
      const group = taskInboxGroup(record.status);
      if (groupCounts[group]++ < size) records.push(record);
    }
    return { ...snapshot, records, groupCounts, projects: [...projects].sort() };
  }
  async function list(
    owner: object,
    query: TaskInboxListQuery,
    assertCurrent: () => void,
  ): Promise<TaskInboxListResult> {
    prune();
    let offset = 0;
    let token: string;
    let snapshot: TaskInboxSnapshot;
    if (query.cursor) {
      const match = /^page:([a-f0-9-]{36}):(\d+)$/u.exec(query.cursor);
      const cached = match ? pages.get(match[1]) : undefined;
      if (
        !match ||
        !cached ||
        cached.owner !== owner ||
        cached.query !== queryKey(query) ||
        !Number.isSafeInteger(Number(match[2]))
      ) {
        throw new Error("Task page expired; refresh the task list");
      }
      token = match[1];
      offset = Number(match[2]);
      snapshot = cached.snapshot;
    } else {
      const current = await read(query.visibility ?? "visible");
      assertCurrent();
      // One immutable authority snapshot for the whole read. A cursor never
      // scans sources again or mixes records from a later streaming update.
      const view = sharedView(queryKey(query), current, query);
      snapshot = view.snapshot;
      if (query.groupHead) return groupHead(snapshot, query.groupHead);
      token = randomUUID();
      pages.set(token, {
        owner: owner,
        expires: Date.now() + 60_000,
        query: queryKey(query),
        snapshot,
        bytes: view.bytes,
      });
      prune();
    }
    assertCurrent();
    const limit = query.limit ?? 200;
    const more = offset + limit < snapshot.records.length;
    if (!more) pages.delete(token);
    return {
      ...snapshot,
      records: snapshot.records.slice(offset, offset + limit),
      ...(more ? { nextCursor: `page:${token}:${offset + limit}` } : {}),
    };
  }
  return {
    list,
    clear: () => {
      pages.clear();
      views.clear();
    },
  };
}
