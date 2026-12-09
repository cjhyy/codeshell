export interface FocusItem {
  id: string;
  title: string;
  revision: number;
  completed: boolean;
  taskKeys: string[];
  excludedTaskKeys: string[];
  checklist: Array<{ id: string; title: string; completed: boolean }>;
  updatedAt: number;
}

export type FocusCommand =
  | { type: "list" }
  | { type: "create"; title: string; taskKeys: string[] }
  | {
      type: "edit";
      id: string;
      expectedRevision: number;
      title?: string;
      completed?: boolean;
      attach?: string[];
      detach?: string[];
      checklist?: FocusItem["checklist"];
    };

export type FocusReply = { items: FocusItem[] } | { status: "saved" | "stale"; item: FocusItem };

export interface FocusTaskInboxRequest {
  type: "focus";
  operation:
    | "view"
    | "summary"
    | "usage"
    | "source"
    | "sources"
    | "items"
    // The Mimi workbench's Focus (shared/focus-log.ts); these work with the task inbox off.
    | "read"
    | "edit"
    | "organize";
  input?: unknown;
}

export function focusCommand(input: unknown): FocusCommand {
  const value = input as Record<string, unknown> | undefined;
  const title = (text: unknown) => {
    if (typeof text !== "string" || text.length > 200 || !text.trim())
      throw Error("Invalid Focus title");
    return text.trim();
  };
  const keys = (list: unknown): string[] => {
    if (
      !Array.isArray(list) ||
      list.length > 64 ||
      list.some((key) => typeof key !== "string" || !key || key.length > 1100 || key.includes("\0"))
    )
      throw Error("Invalid Focus association");
    return [...new Set(list)];
  };
  if (value?.type === "list") return { type: "list" };
  if (value?.type === "create")
    return { type: "create", title: title(value.title), taskKeys: keys(value.taskKeys) };
  if (
    value?.type !== "edit" ||
    typeof value.id !== "string" ||
    !/^[a-f0-9-]{36}$/.test(value.id) ||
    !Number.isSafeInteger(value.expectedRevision) ||
    Number(value.expectedRevision) < 1 ||
    (value.completed !== undefined && typeof value.completed !== "boolean")
  )
    throw Error("Invalid Focus edit");
  let checklist: FocusItem["checklist"] | undefined;
  if (value.checklist !== undefined) {
    if (!Array.isArray(value.checklist) || value.checklist.length > 64)
      throw Error("Invalid Focus checklist");
    checklist = value.checklist.map((entry) => {
      if (
        !entry ||
        typeof entry.id !== "string" ||
        !/^[A-Za-z0-9_-]{1,80}$/.test(entry.id) ||
        typeof entry.completed !== "boolean"
      )
        throw Error("Invalid Focus checklist entry");
      return { id: entry.id, title: title(entry.title), completed: entry.completed };
    });
    if (new Set(checklist.map((row) => row.id)).size !== checklist.length)
      throw Error("Duplicate Focus checklist item");
  }
  return {
    type: "edit",
    id: value.id,
    expectedRevision: Number(value.expectedRevision),
    ...(value.title !== undefined && { title: title(value.title) }),
    ...(typeof value.completed === "boolean" && { completed: value.completed }),
    ...(value.attach !== undefined && { attach: keys(value.attach) }),
    ...(value.detach !== undefined && { detach: keys(value.detach) }),
    ...(checklist && { checklist }),
  };
}

export interface FocusUsageCount {
  providerRequests: number;
  externalRounds: number;
  totalTokens: number;
  estimatedUsd: number;
  unknownUsage: number;
  unknownCost: number;
}
export interface FocusUsageQuery {
  since: number;
  until: number;
  incomplete: boolean;
  allowedSessionIds: string[];
  associations: Array<{ itemId: string; sessionId: string; runId?: string }>;
}
export interface FocusUsage {
  byItem: Record<string, FocusUsageCount>;
  shared: FocusUsageCount;
  summary: FocusUsageCount;
  total: FocusUsageCount;
  incomplete: boolean;
}

export interface FocusSourceFact {
  key: string;
  title: string;
  status: string;
  revision: string;
  summary?: string;
}
export interface FocusSummaryInput {
  items: Array<{
    id: string;
    title: string;
    revision: number;
    checklist: FocusItem["checklist"];
    sources: FocusSourceFact[];
  }>;
  candidates: FocusSourceFact[];
}
export interface FocusSummaryReply {
  summaries: Array<{
    itemId: string;
    revision: number;
    sourceVersions: Record<string, string>;
    text: string;
    evidence: string[];
  }>;
  suggestions: Array<{ title: string; taskKeys: string[] }>;
}
