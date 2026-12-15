import { type PhoneMessageKey, phoneText, type PhoneTranslate } from "./phone-messages";
import type { MobileActivity, SessionOutputPage } from "@cjhyy/code-shell-core/session-v2";

type Step = NonNullable<MobileActivity["steps"]>[number];
type Item = SessionOutputPage["items"][number];
type Activity = NonNullable<MobileActivity["sessions"]>[number];

export function activityLabel(
  row?: Pick<Activity, "live" | "status">,
  t: PhoneTranslate = phoneText,
) {
  if (row?.live) return t("running");
  switch (row?.status) {
    case "paused":
      return t("agentPaused");
    case "completed":
      return t("workEnded");
    case "failed":
      return t("failed");
    case "stopped":
      return t("stopped");
  }
}

export function activityCaption(activity?: Activity, t: PhoneTranslate = phoneText) {
  if (!activity) return "";
  const source =
    activity.runtime === "codex"
      ? "Codex"
      : activity.runtime === "claude-code"
        ? "Claude Code"
        : activity.runtime === "acp"
          ? "ACP"
          : activity.origin === "automation"
            ? t("workAutomation")
            : activity.origin === "desktop"
              ? t("workDesktop")
              : "";
  return [source, activityLabel(activity, t)].filter(Boolean).join(" · ");
}

export interface WorkRow {
  item: Item;
  step?: Step;
  start?: Item;
}
export function workSteps(items: readonly Item[], metadata: MobileActivity["steps"]) {
  const steps = new Map(metadata?.map((step) => [step.itemId, step]));
  const rows: WorkRow[] = [];
  const calls = new Map<string, WorkRow>();
  const seen = new Set<string>();
  let previousReply: Item | undefined;
  for (const item of items) {
    if (seen.has(item.itemId)) continue;
    seen.add(item.itemId);
    if (
      item.kind === "turn_complete" &&
      item.turnId &&
      !item.source.agentId &&
      item.preview &&
      previousReply?.turnId === item.turnId &&
      previousReply.preview === item.preview &&
      !item.attachments?.length &&
      !item.attachmentsUnavailable
    )
      continue;
    if (!item.source.agentId && item.kind === "assistant_message") previousReply = item;
    const step = steps.get(item.itemId);
    if (!step || !item.turnId || (item.kind !== "tool_use_start" && item.kind !== "tool_result")) {
      rows.push({ item });
      continue;
    }
    const id = JSON.stringify([item.turnId, item.source.agentId, step.stepId]);
    const existing = calls.get(id);
    if (!existing) {
      const row = { item, step };
      rows.push(row);
      calls.set(id, row);
    } else if (step.status !== "started") {
      if (existing.step?.status === "started") existing.start = existing.item;
      existing.step = step;
      existing.item = item;
    } else if (existing.step?.status !== "started" && !existing.start) {
      existing.start = item;
    }
  }
  return rows;
}

export function summarizeSteps(rows: WorkRow[], running: boolean, t: PhoneTranslate = phoneText) {
  const counts = new Map<PhoneMessageKey, number>();
  let failures = 0;
  let pending = 0;
  for (const { step } of rows) {
    if (!step) continue;
    if (step.status === "failed") failures++;
    if (step.status === "started") pending++;
    const name = step.name.toLowerCase();
    const category = ["read", "read_file"].includes(name)
      ? "workReadCount"
      : ["grep", "glob", "search", "websearch", "list_files"].includes(name)
        ? "workSearchCount"
        : ["bash", "shell", "exec_command", "shell_command"].includes(name)
          ? "workCommandCount"
          : ["edit", "write", "apply_patch", "write_file"].includes(name)
            ? "workEditCount"
            : "workOtherCount";
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const text = [...counts].map(([label, n]) => t(label, { count: n }));
  if (failures) text.push(t("workFailureCount", { count: failures }));
  if (pending) text.push(t(running ? "workPendingCount" : "workUnknownCount", { count: pending }));
  return text.join(" · ");
}
