import {
  useWorkbenchLanguage,
  type WorkbenchText,
  type WorkbenchMessage,
} from "./workbench-i18n.js";
import React from "react";
import type { MobileTurnQueueEntry } from "@cjhyy/code-shell-core";
import type { WorkbenchTurnQueue } from "./workbench-types.js";
import "./turn-queue.css";

const PERMISSION_LABELS: Record<string, WorkbenchMessage> = {
  default: "permissionDefault",
  acceptEdits: "permissionAllowEdits",
  bypassPermissions: "permissionSkip",
};
const COLLAPSED_LIMIT = 1;

function statusLabel(
  entry: MobileTurnQueueEntry,
  index: number,
  paused: boolean,
  translate: WorkbenchText,
): string {
  if (entry.wait) return translate(entry.wait === "insert" ? "queueInserting" : "queueNeedsWindow");
  switch (entry.status) {
    case "dispatching":
      return translate("submitting");
    case "waiting":
      return translate("queuedWaiting");
    case "failed":
      return translate("queuedNotRun");
    case "draft":
      return translate("retryDraft");
    case "uncertain":
      return translate(entry.removable ? "queueOrphaned" : "queueVerifying");
    default:
      return paused
        ? translate("queuePaused")
        : index === 0
          ? translate("queueNext")
          : translate("queuePosition", { number: index + 1 });
  }
}

function pausedNote(
  paused: NonNullable<WorkbenchTurnQueue["state"]>["paused"],
  translate: WorkbenchText,
): string {
  switch (paused) {
    case "stopped":
      return translate("queueStoppedNotice");
    case "failed":
      return translate("queueFailedNotice");
    case "uncertain":
      return translate("queueUncertainNotice");
    default:
      return translate("queueDefaultNotice");
  }
}

/**
 * Host-authoritative pending turns above the composer. Each row can be
 * withdrawn until the Host starts submitting it; stopping the current turn is
 * a separate control in the composer.
 */
export function TurnQueueList({ queue }: { queue: WorkbenchTurnQueue }) {
  const { translate } = useWorkbenchLanguage();
  const entries = queue.state?.entries ?? [];
  const paused = queue.state?.paused;
  // A confirmation belongs to one conversation in one Host lifetime: switching
  // conversations or a Host restart always needs a fresh confirmation.
  const scope = queue.state ? JSON.stringify([queue.state.target, queue.state.epoch]) : "";
  const [expandedScope, setExpandedScope] = React.useState<string>();
  const [confirmScope, setConfirmScope] = React.useState<string>();
  const expanded = expandedScope === scope && entries.length > COLLAPSED_LIMIT;
  const confirmClear = confirmScope === scope;
  React.useEffect(() => {
    if (!confirmScope) return;
    const timer = setTimeout(() => setConfirmScope(undefined), 4000);
    return () => clearTimeout(timer);
  }, [confirmScope]);
  if (!entries.length) return null;
  const visible = expanded ? entries : entries.slice(0, COLLAPSED_LIMIT);
  const hidden = entries.length - visible.length;
  const removable = entries.filter((entry) => entry.status !== "dispatching").length;
  const resumable = paused === "stopped" || paused === "failed";
  return (
    <section
      className={`turn-queue${paused ? " is-paused" : ""}`}
      aria-label={translate("queueCountAria", { count: entries.length })}
    >
      <header className="turn-queue-head">
        <span className="turn-queue-title">
          {translate("queueHeading")} <span className="turn-queue-count">{entries.length}</span>
        </span>
        <span className="turn-queue-note" role="status">
          {pausedNote(paused, translate)}
        </span>
        <span className="turn-queue-actions">
          {queue.guideQueued && !paused && (
            <button type="button" className="turn-queue-action primary" disabled={!queue.online}
              title={translate(entries.length > 1 ? "guideAllHelp" : "guideHelp")}
              onClick={queue.guideQueued}>
              {translate(entries.length > 1 ? "guideAll" : "guideTurn")}
            </button>
          )}
          {resumable ? (
            <button
              type="button"
              className="turn-queue-action primary"
              disabled={!queue.online}
              onClick={queue.resume}
            >
              {paused === "failed" ? translate("retryAndResume") : translate("resumeQueue")}
            </button>
          ) : null}
          {removable > 1 ? (
            <button
              type="button"
              className={`turn-queue-action${confirmClear ? " danger" : ""}`}
              disabled={!queue.online}
              onClick={() => {
                if (!confirmClear) {
                  setConfirmScope(scope);
                  return;
                }
                setConfirmScope(undefined);
                queue.clear();
              }}
            >
              {confirmClear
                ? translate("confirmClearQueue", { count: removable })
                : translate("cancelAll")}
            </button>
          ) : null}
        </span>
      </header>
      <ol className="turn-queue-list">
        {visible.map((entry, index) => {
          const permission =
            entry.permissionMode &&
            queue.currentPermissionMode &&
            entry.permissionMode !== queue.currentPermissionMode
              ? PERMISSION_LABELS[entry.permissionMode]
              : undefined;
          const meta = [
            statusLabel(entry, index, Boolean(paused), translate),
            entry.attachments.length
              ? translate("queuedImages", { count: entry.attachments.length })
              : "",
            entry.ownDevice ? "" : translate("fromAnotherDevice"),
            permission ? translate("queuedPermission", { permission: translate(permission) }) : "",
          ].filter(Boolean);
          return (
            <li key={entry.id} className={`turn-queue-item status-${entry.status}`}>
              <span className="turn-queue-index" aria-hidden="true">
                {index + 1}
              </span>
              <div className="turn-queue-body">
                <p className="turn-queue-text" title={entry.text}>
                  {entry.text || translate("onlyImages")}
                </p>
                <span className="turn-queue-meta">{meta.join(" · ")}</span>
                {entry.message ? (
                  <span
                    className="turn-queue-message"
                    role={
                      entry.status === "failed" || entry.status === "uncertain"
                        ? "alert"
                        : undefined
                    }
                  >
                    {entry.message}
                  </span>
                ) : null}
              </div>
              <span className="turn-queue-item-actions">
                {queue.move && index > 0 && entry.status === "queued" && entries[index - 1]?.status === "queued" && (
                  <button type="button" className="turn-queue-action" disabled={!queue.online}
                    aria-label={translate("queueMoveUp", { number: index + 1 })}
                    onClick={() => queue.move?.(entry.id, index - 1)}>↑</button>
                )}
                {entry.retryable || (!queue.move && entry.status === "failed") ||
                  (entry.status === "draft" && entry.ownDevice) ? (
                  <button
                    type="button"
                    className="turn-queue-action"
                    disabled={!queue.online}
                    onClick={() => queue.retry(entry.id)}
                  >
                    {entry.status === "draft" ? translate("resend") : translate("retry")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="turn-queue-remove"
                  aria-label={translate("cancelQueuedMessage", { number: index + 1 })}
                  title={
                    entry.status === "dispatching"
                      ? translate("queueSubmitting")
                      : translate("cancelMessage")
                  }
                  disabled={entry.status === "dispatching" || !queue.online ||
                    (entry.status === "uncertain" && (queue.move ? !entry.removable : !entry.ownDevice))}
                  onClick={() => queue.cancel(entry.id)}
                >
                  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                    <path
                      d="M6 6l12 12M18 6 6 18"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                    />
                  </svg>
                </button>
              </span>
            </li>
          );
        })}
      </ol>
      {hidden > 0 || expanded ? (
        <button
          type="button"
          className="turn-queue-more"
          aria-expanded={expanded}
          onClick={() => setExpandedScope(expanded ? undefined : scope)}
        >
          {expanded ? translate("collapse") : translate("expandQueue", { count: hidden })}
        </button>
      ) : null}
    </section>
  );
}
