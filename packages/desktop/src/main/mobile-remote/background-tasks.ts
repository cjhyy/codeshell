import { createHmac, randomBytes } from "node:crypto";
import type { ListSessions } from "../../shared/disk-session-query.js";
import {
  isBackgroundWork,
  taskInboxGroup,
  type TaskInboxGroup,
} from "../../shared/task-inbox-groups.js";
import type {
  TaskInboxRecordV1,
  TaskInboxSnapshot,
  TaskStatus,
} from "../task-inbox/task-inbox-types.js";

/**
 * The paired phone's read-only view of Desktop background work, plus the
 * generic "reminder" push when such work finishes. Both read the Task inbox
 * snapshot Main already keeps; neither adds a write, a poll or a new push kind.
 */
export const MOBILE_BACKGROUND_TASKS_PATH = "/api/v1/mobile-workbench/tasks";
export const MOBILE_BACKGROUND_TASK_LIMIT_DEFAULT = 30;
export const MOBILE_BACKGROUND_TASK_LIMIT_MAX = 100;
const OWNER_LOOKUP_CONCURRENCY = 8;
const SESSION_TITLE_MAX = 80;
const REMINDER_MEMORY = 2048;
/** Sessions checked per reminder batch; one verified finish is enough to remind. */
const REMINDER_OWNER_LOOKUPS = 32;

export type MobileBackgroundTaskKind =
  | "shell"
  | "job"
  | "subagent"
  | "delegation"
  | "automation"
  | "other";

export interface MobileBackgroundTask {
  /** Opaque, stable for this device while Desktop runs; never a task, run or source id. */
  id: string;
  kind: MobileBackgroundTaskKind;
  status: TaskStatus;
  group: TaskInboxGroup;
  /** The top-level Session that owns the work, as listed in the phone's session list. */
  sessionId: string;
  /** That Session's catalog title, cut to 80 characters. */
  sessionTitle?: string;
  sessionTitleTruncated?: true;
  /** 1-based position among this Session's visible tasks of the same kind, oldest first. */
  ordinal: number;
  /** Retry number, for work that records one (Mimi delegations). */
  attempt?: number;
  createdAt: number;
  updatedAt: number;
  terminalAt?: number;
  /** The source could not be re-read; the status may be outdated. */
  stale?: true;
}

export interface MobileBackgroundTaskPage {
  schemaVersion: 1;
  tasks: MobileBackgroundTask[];
  /** More background work may exist than this page shows. */
  truncated: boolean;
  /** A task source or an ownership check failed; some work may be missing. */
  partial: boolean;
  /** When Desktop received the Task inbox snapshot this page was built from (not the request time). */
  refreshedAt: number;
}

/** The part of the Task inbox service this module reads. */
export interface MobileTaskInboxSource {
  snapshot(): TaskInboxSnapshot;
  subscribe(listener: (snapshot: TaskInboxSnapshot) => void): () => void;
}

/** `?limit=` of the task list: absent → default; otherwise an integer 1–100. */
export function parseMobileBackgroundTaskLimit(params: URLSearchParams): number | undefined {
  const raw = params.get("limit");
  if (raw === null) return MOBILE_BACKGROUND_TASK_LIMIT_DEFAULT;
  if (!/^[1-9]\d{0,2}$/.test(raw)) return undefined;
  const limit = Number(raw);
  return limit <= MOBILE_BACKGROUND_TASK_LIMIT_MAX ? limit : undefined;
}

export type ReadMobileBackgroundTasks = (
  deviceId: string,
  limit: number,
) => Promise<MobileBackgroundTaskPage | "unavailable">;

/**
 * GET /api/v1/mobile-workbench/tasks. The workbench re-checks authorization
 * before it writes a 200; a revoked device never learns readiness either.
 */
export async function respondMobileBackgroundTasks(
  params: URLSearchParams,
  ctx: { deviceId: string; isAuthorized(): Promise<boolean> },
  read: ReadMobileBackgroundTasks | undefined,
): Promise<
  | { status: 200; body: MobileBackgroundTaskPage }
  | { status: 400 | 401 | 503; body: { error: string; code?: string } }
> {
  const limit = parseMobileBackgroundTaskLimit(params);
  if (limit === undefined) return { status: 400, body: { error: "无效的分页参数" } };
  if (!(await ctx.isAuthorized())) return { status: 401, body: { error: "连接已失效" } };
  let page: MobileBackgroundTaskPage | "unavailable" = "unavailable";
  try {
    page = (await read?.(ctx.deviceId, limit)) ?? "unavailable";
  } catch {
    // Reported as unavailable; the cause stays on this computer.
  }
  return page === "unavailable"
    ? { status: 503, body: { error: "后台任务暂不可用，请稍后重试", code: "tasks_unavailable" } }
    : { status: 200, body: page };
}

function kindOf(record: TaskInboxRecordV1): MobileBackgroundTaskKind {
  switch (record.source) {
    case "background-shell":
      return "shell";
    case "background-job":
      return "job";
    case "subagent":
      return "subagent";
    case "mimi-delegation":
      return "delegation";
    case "session":
      return record.automationId ? "automation" : record.parentSessionId ? "subagent" : "other";
    default:
      return "other";
  }
}

/**
 * The Session that owns the work, from the record's own verified fields only.
 * Callers still confirm it is a visible top-level Session; titles and cwd are
 * never used to guess.
 */
function ownerOf(record: TaskInboxRecordV1): string | undefined {
  return record.parentSessionId ?? record.sessionId;
}

const ACTIVE: ReadonlySet<TaskStatus> = new Set(["queued", "running"]);
const REMINDED: ReadonlySet<TaskStatus> = new Set(["done", "failed", "interrupted"]);
/**
 * Work whose finish the phone hears about. Automation runs already push their
 * own lifecycle reminder, and conversations are not background work.
 */
function remindable(record: TaskInboxRecordV1): boolean {
  if (record.hidden || record.stale || record.automationId) return false;
  if (["mimi-delegation", "subagent", "background-shell", "background-job"].includes(record.source))
    return true;
  return record.source === "session" && !!record.parentSessionId;
}

/** Code-unit order: deterministic regardless of the process locale. */
function byKey(a: TaskInboxRecordV1, b: TaskInboxRecordV1): number {
  return a.taskKey < b.taskKey ? -1 : a.taskKey > b.taskKey ? 1 : 0;
}

function rank(status: TaskStatus): number {
  const group = taskInboxGroup(status);
  return group === "waiting" ? 0 : group === "running" ? 1 : 2;
}

function displayTitle(title: string): { title: string; truncated: boolean } {
  const chars = [...title.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()];
  return chars.length > SESSION_TITLE_MAX
    ? { title: chars.slice(0, SESSION_TITLE_MAX - 1).join("") + "…", truncated: true }
    : { title: chars.join(""), truncated: false };
}

type Owner = { title: string } | null;

export function createMobileBackgroundTasks(options: {
  list: ListSessions;
  /** The existing generic phone reminder. `eventId` stays on this computer for de-duplication. */
  notify?: (eventId: string) => void;
  onError?: (error: unknown) => void;
  /** Test seam: the per-process secret behind ids and reminder event ids. */
  key?: Uint8Array;
  now?: () => number;
  /**
   * The Task inbox feature switch (Desktop: `taskInboxEnabled`). Off, or
   * unreadable, means unavailable: no list, no reminder, and no cached
   * snapshot from before the switch-off is served again.
   */
  enabled?: () => boolean;
}) {
  const key = options.key ?? randomBytes(32);
  const now = options.now ?? Date.now;
  const digest = (domain: string, value: string) =>
    createHmac("sha256", key)
      .update(domain)
      .update("\0")
      .update(value)
      .digest("base64url")
      .slice(0, 22);

  let inbox: MobileTaskInboxSource | undefined;
  let unsubscribe: (() => void) | undefined;
  let disposed = false;
  /** Bumped by every attach/detach: callbacks and detach handles of an older connection are inert. */
  let connection = 0;
  /**
   * Bumped by every connection change and every switch-off sighting. An owner
   * check that began in an older epoch never yields a page or a reminder.
   */
  let epoch = 0;
  /** When the current connection last received a snapshot while switched on; undefined = not ready. */
  let receivedAt: number | undefined;
  const pending = new Set<Promise<void>>();

  /** Read once per entry and per commit point, never per record. */
  function switchedOn(): boolean {
    let on: boolean;
    try {
      on = !disposed && (options.enabled?.() ?? true) === true;
    } catch {
      on = false;
    }
    if (!on) forget();
    return on;
  }
  /** Drop what this connection knew: a switch-off or a new connection starts from a new baseline. */
  function forget() {
    epoch++;
    receivedAt = undefined;
    lastStatus = new Map();
  }

  /** One catalog read per Session: the same visible top-level rows the phone's session list shows. */
  async function lookupOwners(ids: string[], into: Map<string, Owner>): Promise<boolean> {
    let failed = false;
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++]!;
        try {
          const { sessions } = await options.list({ sessionId: id, limit: 1 });
          const row = sessions.find(
            (s) =>
              s.id === id &&
              !s.parentSessionId &&
              s.origin !== "subagent" &&
              (s as { archivedAt?: number }).archivedAt === undefined,
          );
          into.set(id, row ? { title: typeof row.title === "string" ? row.title : "" } : null);
        } catch {
          failed = true;
          into.set(id, null);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(OWNER_LOOKUP_CONCURRENCY, ids.length) }, worker),
    );
    return !failed;
  }

  // ── Reminders ────────────────────────────────────────────────────────────
  let lastVersion = -1;
  let lastStatus = new Map<string, TaskStatus>();
  const reminded = new Set<string>();

  function remember(key: string) {
    reminded.add(key);
    if (reminded.size > REMINDER_MEMORY) reminded.delete(reminded.values().next().value!);
  }

  /** Only a change seen in this process counts: the first sighting of any task is its baseline. */
  function observe(snapshot: TaskInboxSnapshot) {
    if (disposed || snapshot.version < lastVersion) return;
    lastVersion = snapshot.version;
    const current = new Map<string, TaskStatus>();
    const finished: Array<{ record: TaskInboxRecordV1; key: string }> = [];
    for (const record of snapshot.records) {
      if (!remindable(record) || !isBackgroundWork(record)) continue;
      current.set(record.taskKey, record.status);
      const previous = lastStatus.get(record.taskKey);
      if (!previous || !ACTIVE.has(previous) || !REMINDED.has(record.status)) continue;
      // One reminder per execution and outcome: a replayed or re-ordered copy has the same end time.
      const key = [record.taskKey, record.status, record.terminalAt ?? record.updatedAt].join("\0");
      if (reminded.has(key)) continue;
      remember(key);
      finished.push({ record, key });
    }
    lastStatus = current;
    if (finished.length) track(remind(finished, epoch));
  }

  async function remind(
    finished: Array<{ record: TaskInboxRecordV1; key: string }>,
    started: number,
  ) {
    const owners = new Map<string, Owner>();
    const ids = [...new Set(finished.flatMap(({ record }) => ownerOf(record) ?? []))].slice(
      0,
      REMINDER_OWNER_LOOKUPS,
    );
    await lookupOwners(ids, owners);
    const visible = finished.filter(({ record }) => {
      const owner = ownerOf(record);
      return owner !== undefined && owners.get(owner);
    });
    // The connection, switch and process must all be unchanged since the finish was observed.
    if (started !== epoch || !visible.length || !options.notify || !switchedOn()) return;
    const eventId =
      "task-reminder:" +
      digest(
        "reminder",
        visible
          .map(({ key }) => key)
          .sort()
          .join("\n"),
      );
    options.notify(eventId);
  }

  function track(work: Promise<void>) {
    const settled = work.catch((error) => options.onError?.(error));
    pending.add(settled);
    void settled.finally(() => pending.delete(settled));
  }

  // ── Task list ────────────────────────────────────────────────────────────
  async function read(
    deviceId: string,
    limit: number,
  ): Promise<MobileBackgroundTaskPage | "unavailable"> {
    const source = inbox;
    if (!source || !switchedOn() || receivedAt === undefined) return "unavailable";
    const started = epoch;
    const observedAt = receivedAt;
    const snapshot = source.snapshot();
    const candidates = snapshot.records.filter(
      (record) => !record.hidden && isBackgroundWork(record) && ownerOf(record) !== undefined,
    );
    // Ordinals over every visible task of a Session, so they hold across pages and limits.
    const ordinals = new Map<string, number>();
    const byOwnerKind = new Map<string, TaskInboxRecordV1[]>();
    for (const record of candidates) {
      const group = `${ownerOf(record)}\0${kindOf(record)}`;
      const records = byOwnerKind.get(group);
      if (records) records.push(record);
      else byOwnerKind.set(group, [record]);
    }
    for (const records of byOwnerKind.values())
      records
        .sort((a, b) => a.createdAt - b.createdAt || byKey(a, b))
        .forEach((record, index) => ordinals.set(record.taskKey, index + 1));
    candidates.sort(
      (a, b) => rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt || byKey(a, b),
    );

    const owners = new Map<string, Owner>();
    let partial = snapshot.errors.length > 0;
    let lookups = 0;
    const budget = Math.min(MOBILE_BACKGROUND_TASK_LIMIT_MAX, limit * 2);
    const accepted: TaskInboxRecordV1[] = [];
    let index = 0;
    while (index < candidates.length && accepted.length < limit) {
      const need: string[] = [];
      for (
        let at = index;
        at < candidates.length && need.length < Math.min(limit - accepted.length, budget - lookups);
        at++
      ) {
        const owner = ownerOf(candidates[at]!)!;
        if (!owners.has(owner) && !need.includes(owner)) need.push(owner);
      }
      if (need.length) {
        lookups += need.length;
        if (!(await lookupOwners(need, owners))) partial = true;
        if (started !== epoch || !switchedOn()) return "unavailable";
      }
      const before = index;
      while (index < candidates.length && accepted.length < limit) {
        const owner = ownerOf(candidates[index]!)!;
        if (!owners.has(owner)) break;
        if (owners.get(owner)) accepted.push(candidates[index]!);
        index++;
      }
      if (index === before) break; // Lookup budget spent.
    }

    return {
      schemaVersion: 1,
      tasks: accepted.map((record) => {
        const sessionId = ownerOf(record)!;
        const title = displayTitle(owners.get(sessionId)!.title);
        return {
          id: "t_" + digest("task", `${deviceId}\0${record.taskKey}`),
          kind: kindOf(record),
          status: record.status,
          group: taskInboxGroup(record.status),
          sessionId,
          ...(title.title && { sessionTitle: title.title }),
          ...(title.truncated && { sessionTitleTruncated: true as const }),
          ordinal: ordinals.get(record.taskKey) ?? 1,
          ...(record.attempt !== undefined && { attempt: record.attempt }),
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          ...(record.terminalAt !== undefined && { terminalAt: record.terminalAt }),
          ...(record.stale && { stale: true as const }),
        };
      }),
      truncated: index < candidates.length,
      partial,
      // When Desktop received this snapshot; a cached read does not move it.
      refreshedAt: observedAt,
    };
  }

  function detach() {
    unsubscribe?.();
    unsubscribe = undefined;
    inbox = undefined;
    connection++;
    forget();
  }

  return {
    /**
     * Start reading `source`. Its current snapshot is the reminder baseline:
     * work already finished at start-up or before a reconnect never reminds.
     */
    attach(source: MobileTaskInboxSource): () => void {
      if (disposed) return () => {};
      if (inbox !== source || !unsubscribe) {
        detach();
        inbox = source;
        lastVersion = -1;
        const mine = connection;
        const initial = source.snapshot();
        if (initial.version > 0 && switchedOn()) {
          receivedAt = now();
          observe(initial);
        }
        const release = source.subscribe((snapshot) => {
          if (mine !== connection || !switchedOn()) return;
          receivedAt = now();
          observe(snapshot);
        });
        // A source that published synchronously into a detach above cannot leave a stray listener.
        if (mine === connection) unsubscribe = release;
        else release();
      }
      const owned = connection;
      return () => {
        if (owned === connection) detach();
      };
    },
    read,
    /** Resolves once in-flight ownership checks for reminders have settled. */
    async whenIdle() {
      while (pending.size) await Promise.all([...pending]);
    },
    dispose() {
      disposed = true;
      detach();
    },
  };
}
