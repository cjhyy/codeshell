/**
 * The durable part of Mimi's world, sent through the context ledger.
 *
 * The host passes structured lists in profileParams.ledgerContext.
 * Each list becomes its own ledger section keyed `capability-mimi-<list>`, so
 * a turn sends only the entries that were added, replaced or removed instead
 * of the whole world. Source status has its own provider. Wake events and
 * receipts stay in the per-turn runtime context.
 */
import type {
  CapabilityDynamicContextProvider,
  CapabilityDynamicContextSection,
} from "@cjhyy/code-shell-core/extension";
import { readPetWorldContext, serializePetWorldJson } from "./world-json.js";

type CapabilityDynamicContext = Parameters<CapabilityDynamicContextProvider>[0];

/** List keys the host moves out of the per-turn world, in section order. */
export const MIMI_LEDGER_LISTS = [
  "workspaces",
  "reusableSessions",
  "outboundTargets",
  "sessions",
  "pending",
  "followUps",
  "longTasks",
  "taskInbox",
] as const;

export type MimiLedgerList = (typeof MIMI_LEDGER_LISTS)[number];

/** Bound on the JSON the host may pass; the per-turn world has its own cap. */
export const MAX_MIMI_LEDGER_CONTEXT_LENGTH = 131_072;

const TITLES: Record<MimiLedgerList, string> = {
  workspaces: "Workspaces you may delegate work to (copy workspace_id exactly)",
  reusableSessions:
    "Reusable Work Sessions, each with its Workspace (candidates only; being listed is not a reason to reuse)",
  outboundTargets: "Owner destinations for SendMessage (copy target_id exactly)",
  sessions: "Recent Work Sessions",
  pending: "Decisions waiting for the owner",
  followUps: "Follow-ups",
  longTasks: "Long-running tasks",
  taskInbox: "Task inbox",
};

const ID_FIELDS = ["id", "sessionId", "taskId", "ruleId", "ref"] as const;

function entryId(entry: unknown, row: string): string {
  if (entry && typeof entry === "object") {
    for (const field of ID_FIELDS) {
      const value = (entry as Record<string, unknown>)[field];
      if (typeof value === "string" && value) return value;
    }
  }
  // An entry without an id is identified by its content; a change replaces it.
  return `row:${row}`;
}

function sectionKey(list: MimiLedgerList): string {
  return `mimi-${list.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

function objectRow(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** A changed count, stale source or task should not resend every other task. */
function inboxItems(value: unknown) {
  if (!objectRow(value) || !Array.isArray(value.tasks)) return;
  const { tasks, ...metadata } = value;
  if (tasks.length > 511) return; // Reserve one ledger row for the inbox status.
  const items = [{ id: "inbox", text: serializePetWorldJson({ inbox: metadata })! }];
  const seen = new Set<string>();
  for (const task of tasks) {
    if (
      !objectRow(task) ||
      typeof task.taskKey !== "string" ||
      !task.taskKey ||
      task.taskKey === "inbox" ||
      seen.has(task.taskKey)
    )
      return;
    seen.add(task.taskKey);
    items.push({ id: task.taskKey, text: serializePetWorldJson(task)! });
  }
  return items;
}

/** A host scan often timestamped every disk row at once. Share that value
 * without concealing live rows whose last observation was a different time. */
function sessionItems(value: unknown[]) {
  const times = new Map<number, number>();
  const seen = new Set<string>();
  for (const row of value) {
    if (
      !objectRow(row) ||
      typeof row.agentSessionId !== "string" ||
      !row.agentSessionId ||
      seen.has(row.agentSessionId) ||
      typeof row.observedAt !== "number" ||
      !Number.isFinite(row.observedAt)
    )
      return;
    seen.add(row.agentSessionId);
    times.set(row.observedAt, (times.get(row.observedAt) ?? 0) + 1);
  }
  const common = [...times].find(([, count]) => count >= 3 && count > value.length / 2)?.[0];
  const items = value.map((row) => {
    const { observedAt, ...session } = row as Record<string, unknown>;
    const id = session.agentSessionId as string;
    return { id, text: serializePetWorldJson(observedAt === common ? session : row)! };
  });
  if (common !== undefined && items.length < 512 && !seen.has("defaultObservedAt")) {
    items.unshift({
      id: "defaultObservedAt",
      text: serializePetWorldJson({ defaultObservedAt: common })!,
    });
  } else if (common !== undefined) return;
  return items;
}

function sectionFor(list: MimiLedgerList, value: unknown): CapabilityDynamicContextSection {
  const key = sectionKey(list);
  const title = `${TITLES[list]} [${list}]`;
  if (list === "taskInbox") {
    const items = inboxItems(value);
    if (items) return { key, header: `${title} (inbox status, then tasks by taskKey):\n`, items };
  }
  if (list === "sessions" && Array.isArray(value) && value.length) {
    const items = sessionItems(value);
    if (items)
      return {
        key,
        header: `${title} (defaultObservedAt applies to rows without observedAt):\n`,
        items,
      };
  }
  if (!Array.isArray(value)) {
    return { key, text: `${title}:\n${serializePetWorldJson(value)}` };
  }
  const seen = new Set<string>();
  const items: { id: string; text: string }[] = [];
  for (const entry of value) {
    // Same escaping as the per-turn world: host text never opens a tag.
    const row = serializePetWorldJson(entry)!;
    const id = entryId(entry, row);
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({ id, text: row });
  }
  return {
    key,
    header: `${title}:\n`,
    items,
    footer: items.length === 0 ? "(none)" : "",
  };
}

function isMimiTurn(context: CapabilityDynamicContext): boolean {
  return context.session?.profileId === "pet" && context.session.isSubAgent !== true;
}

/**
 * One provider per list, so each list is its own ledger section. A turn
 * without the lists (an internal turn before any chat turn since the host
 * started) leaves every list as Mimi was last told; a list missing from lists
 * the host did send is gone.
 */
export function mimiWorldLedgerProviders(): CapabilityDynamicContextProvider[] {
  // All list providers share the run's parameter object. Decode and bound it once.
  const perRun = new WeakMap<
    Readonly<Record<string, unknown>>,
    Readonly<Record<string, unknown>> | undefined
  >();
  return MIMI_LEDGER_LISTS.map((list) => (context: CapabilityDynamicContext) => {
    if (!isMimiTurn(context)) return undefined;
    const params = context.runParams;
    if (params && !perRun.has(params)) {
      perRun.set(params, readPetWorldContext(params.ledgerContext, MAX_MIMI_LEDGER_CONTEXT_LENGTH));
    }
    const world = params && perRun.get(params);
    if (!world) return { key: sectionKey(list), unchanged: true };
    if (!Object.prototype.hasOwnProperty.call(world, list)) return undefined;
    return sectionFor(list, world[list]);
  });
}
