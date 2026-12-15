import { createHash } from "node:crypto";
import type { SessionState } from "@cjhyy/code-shell-core";
import type { MobileActivity, SessionOutputPage } from "@cjhyy/code-shell-core/session-v2";
import {
  parseHistoryAttachmentInput,
  type OutputJournalPage,
} from "@cjhyy/code-shell-core/internal";
import { previewKind } from "./session-attachment.js";
import { itemId, sessionState } from "./session-v2-output.js";

type Row = NonNullable<MobileActivity["sessions"]>[number];
function statusOf(status: SessionOutputPage["state"]["status"]): Row["status"] {
  if (status.kind !== "terminal") return status.kind;
  switch (status.reason) {
    case "completed":
      return status.completionKind ? "stopped" : "completed";
    case "model_error":
    case "image_error":
    case "prompt_too_long":
    case "unverified_write":
    case "batch_incomplete":
      return "failed";
    case "aborted_streaming":
    case "aborted_tools":
    case "max_turns":
    case "goal_budget_exhausted":
    case "hook_stopped":
    case "stop_hook_prevented":
      return "stopped";
    default:
      return "unknown";
  }
}

/** Called only for the authorized incarnation returned by the directory. */
export function mobileActivityRow(state: SessionState): Row {
  const { sessionId, origin, provider } = state;
  const row: Row = { sessionId, status: statusOf(sessionState(state).status) };
  if (origin === "automation") row.origin = "automation";
  if (origin === "desktop") row.origin = "desktop";
  if (provider === "codex" || provider === "claude-code" || provider === "acp")
    row.runtime = provider;
  if (state.runActivityAt && Number.isSafeInteger(state.runActivityAt) && state.runActivityAt > 0)
    row.updatedAt = state.runActivityAt;
  return row;
}

export function mobileSteps(page: OutputJournalPage) {
  const steps: NonNullable<MobileActivity["steps"]> = [];
  if (page.status !== "ok") return steps;
  for (const frame of page.frames) {
    const e = frame.event;
    if (
      !frame.runId ||
      frame.fragment ||
      !e ||
      (e.type !== "tool_use_start" && e.type !== "tool_result")
    )
      continue;
    const call = e.type === "tool_use_start" ? e.toolCall : e.result;
    if (
      !call ||
      call.uiVisibility === "hidden" ||
      typeof call.id !== "string" ||
      !call.id ||
      typeof call.toolName !== "string" ||
      !call.toolName ||
      call.toolName.length > 128
    )
      continue;
    const stepId = createHash("sha256")
      .update(JSON.stringify([frame.runId, e.agentId, call.id]))
      .digest("hex");
    steps.push({
      itemId: itemId(frame),
      stepId,
      name: call.toolName,
      status:
        e.type === "tool_use_start"
          ? "started"
          : e.result.isError || e.result.error
            ? "failed"
            : "succeeded",
    });
  }
  return steps;
}

/** Do not touch the filesystem while listing messages. Availability is rechecked on read. */
export function mobileMedia(page: OutputJournalPage) {
  const media: NonNullable<MobileActivity["media"]> = [];
  if (page.status !== "ok") return media;
  for (const frame of page.frames) {
    const event = frame.event;
    if (event?.type !== "session_user_message" || event.injected || frame.fragment) continue;
    const input = parseHistoryAttachmentInput(event.historyAttachments);
    if (input) {
      for (const file of input.files) {
        const { attachmentId, width, height } = file;
        media.push({
          itemId: itemId(frame),
          attachmentId,
          preview: previewKind(file),
          ...(width && height && { width, height }),
        });
      }
    } else if (Array.isArray(event.attachments)) {
      for (const file of event.attachments.slice(0, 12)) {
        const name =
          typeof file?.name === "string" && file.name.split(/[\\/]/).pop()?.slice(0, 512);
        if (name) media.push({ itemId: itemId(frame), name, preview: "unavailable" });
      }
    }
  }
  return media;
}
