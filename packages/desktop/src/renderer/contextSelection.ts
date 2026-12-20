import type { SessionItem, SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import type { SelectionForkSessionResult, SummaryForkSessionResult } from "../preload/types";
import type { PermissionMode } from "./chat/PermissionPill";

export interface ContextPackageCreatedOptions {
  shouldActivate: () => boolean;
}
export type ContextPackageCreatedHandler = (
  result: SelectionForkSessionResult | SummaryForkSessionResult,
  options?: ContextPackageCreatedOptions,
) => void | Promise<void>;
export interface ContextSelectionActions {
  request?: number;
  busy?: boolean;
  onCreated: ContextPackageCreatedHandler;
  onChange: (open: boolean) => void;
  onSummarize?: () => void;
  handoffCharLimit?: number;
}

// Use the same per-line limit as the external runtime handoff. This is an
// estimate from visible items, never a reason to fetch raw or hidden data.
function chars(item: SessionItem) {
  const limit = 12000;
  if (item.type === "userMessage") return Math.min(limit, 6 + item.text.text.length);
  if (item.type === "agentMessage") return Math.min(limit, 11 + item.text.text.length);
  if (item.type === "notice") return Math.min(limit, 13 + item.text.text.length);
  if ("toolName" in item && item.toolName && "result" in item && item.result?.text)
    return Math.min(limit, 7 + item.toolName.length + item.result.text.length);
  return 0;
}

export function contextTurns(turns: readonly SessionTurn[], items: readonly SessionItem[]) {
  const rows = new Map<string, SessionItem[]>();
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.parentItemId) continue;
    const group = rows.get(item.turnId) ?? [];
    group.push(item);
    rows.set(item.turnId, group);
    if (item.type === "userMessage" && item.clientMessageId && !item.steer && !item.withinRun)
      counts.set(item.clientMessageId, (counts.get(item.clientMessageId) ?? 0) + 1);
  }
  const seen = new Set<string>();
  const result: {
    turnId: string;
    preview: string;
    conversationChars: number;
    handoffChars: number;
  }[] = [];
  for (const [index, turn] of turns.entries()) {
    if (seen.has(turn.turnId) || (index > 0 && turn.ordinal <= turns[index - 1]!.ordinal))
      return [];
    seen.add(turn.turnId);
    if (turn.status === "inProgress" || turn.trigger === "backgroundWake" || !turn.firstUserItemId)
      continue;
    const group = rows.get(turn.turnId) ?? [];
    const first = group.find((item) => item.itemId === turn.firstUserItemId);
    if (
      first?.type !== "userMessage" ||
      first.steer ||
      first.withinRun ||
      !first.clientMessageId ||
      counts.get(first.clientMessageId) !== 1
    )
      continue;
    let conversationChars = 0,
      handoffChars = 0;
    for (const item of group) {
      const size = chars(item);
      handoffChars += size;
      if (!("toolName" in item)) conversationChars += size;
    }
    result.push({ turnId: turn.turnId, preview: first.text.text, conversationChars, handoffChars });
  }
  return result;
}
export function isSystemReminderText(value: unknown): boolean {
  return (
    typeof value === "string" && /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(value)
  );
}

export function copyContextPackageOverrides(options: {
  sourceBucket: string;
  targetBucket: string;
  modelOverrides: Record<string, string>;
  permissionOverrides: Record<string, PermissionMode>;
  goalOverrides: Record<string, boolean>;
  defaultModel: string | null;
  defaultPermission: PermissionMode | null;
}): {
  modelOverrides: Record<string, string>;
  permissionOverrides: Record<string, PermissionMode>;
  goalOverrides: Record<string, boolean>;
} {
  const sourceModel = options.modelOverrides[options.sourceBucket] ?? options.defaultModel;
  const sourcePermission =
    options.permissionOverrides[options.sourceBucket] ?? options.defaultPermission;
  return {
    modelOverrides: sourceModel
      ? { ...options.modelOverrides, [options.targetBucket]: sourceModel }
      : options.modelOverrides,
    permissionOverrides: sourcePermission
      ? { ...options.permissionOverrides, [options.targetBucket]: sourcePermission }
      : options.permissionOverrides,
    goalOverrides: { ...options.goalOverrides, [options.targetBucket]: false },
  };
}
