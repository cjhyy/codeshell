import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  ArrowUpRight,
  Files,
  FileText,
  LoaderCircle,
  RotateCcw,
  RotateCw,
  X,
} from "lucide-react";
import type { FilesChangedSummaryMessage } from "../types";
import type { TurnUndoResult } from "../../preload/types";
import { basename } from "../tool-cards/utils";
import { UnifiedDiffViewer } from "../diff/UnifiedDiffViewer";
import { openFileTarget } from "../chat/openWith";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useT } from "../i18n/I18nProvider";
import { useLocalRuntimeActions } from "../runtime/RuntimeCapabilities";
import { groupReviewSnapshot } from "../diff/reviewSnapshot";

interface Props {
  message: FilesChangedSummaryMessage;
  /** Working directory of the owning chat. Required for review. */
  cwd: string | null;
  /** Engine session id — keys the turn-level undo/redo (FileHistory snapshots). */
  sessionId: string | null;
  /**
   * Whether this is the most recent turn's card. Only the latest turn is
   * interactive: snapshot undo peels newest-first, so an older card can't be
   * undone without first undoing the newer ones. Older cards show a disabled
   * undo with a tooltip explaining why.
   */
  isLatest: boolean;
}

const INITIAL_VISIBLE = 3;

function ChangeCounts({ added, removed }: { added: number; removed: number }) {
  if (!added && !removed) return null;
  return (
    <span className="inline-flex shrink-0 items-baseline gap-2 font-mono text-xs tabular-nums">
      {added > 0 && <span className="text-status-ok">+{added}</span>}
      {removed > 0 && <span className="text-status-err">-{removed}</span>}
    </span>
  );
}

/**
 * Codex-style per-turn summary: "已编辑 N 个文件 +X -Y" folded by
 * default; expanding shows each file path with its +/- counts.
 *
 * Header actions:
 *   - 审核 (Review) → opens a modal showing the working-tree diff scoped to
 *     this card's files.
 *   - 撤销 / 重新应用 (Undo / Redo) → turn-level, via core FileHistory snapshots
 *     (NOT git): undo reverts this turn's edits to their pre-turn state (and
 *     deletes files the turn created); redo re-applies them. Only the LATEST
 *     turn's card is interactive (snapshots peel newest-first). After undo the
 *     button flips to 重新应用; redo stays available until a new user turn.
 */
function FilesChangedCardImpl({ message, cwd, sessionId, isLatest }: Props) {
  const { t } = useT();
  const localActions = useLocalRuntimeActions();
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [undoStatus, setUndoStatus] = useState<string | null>(null);
  // null = unknown / not yet queried. Reflects core's snapshot state: can this
  // turn be undone, or was it undone and can be redone?
  const [undone, setUndone] = useState(false);
  const clearStatusTimer = useRef<number | undefined>(undefined);
  // Clear the auto-dismiss timer on unmount so setUndoStatus doesn't fire on
  // an unmounted component.
  useEffect(() => () => window.clearTimeout(clearStatusTimer.current), []);

  // Seed undo/redo state from disk for the latest card (and re-seed if it
  // becomes latest). Only the latest card queries — older cards are inert.
  // This restores the correct button after a refresh/replay, where the disk
  // (FileHistory index) is the source of truth, not the ephemeral React state.
  useEffect(() => {
    if (!localActions || !isLatest || !sessionId) return;
    let cancelled = false;
    void window.codeshell
      .turnUndoState(sessionId)
      .then((s) => {
        if (!cancelled) setUndone(s.redoable && !s.undoable);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isLatest, sessionId, localActions]);

  const { files, totalAdded, totalRemoved } = message;
  const visible = showAll ? files : files.slice(0, INITIAL_VISIBLE);
  const remaining = files.length - visible.length;

  const sessionDiffText = useMemo(
    () =>
      message.sessionDiffs === undefined
        ? undefined
        : groupReviewSnapshot(message.sessionDiffs.map((d) => d.diff).join("\n")),
    [message.sessionDiffs],
  );
  const canReview = files.length > 0 && ((localActions && !!cwd) || !!sessionDiffText);
  // Undo/redo needs the session's FileHistory; only the latest turn is peelable.
  const canUndo = localActions && !!sessionId && files.length > 0 && isLatest;

  const historyAction = !canUndo ? "undoDisabled" : undone ? "redo" : "undo";
  const HistoryIcon = undoing ? LoaderCircle : canUndo && undone ? RotateCw : RotateCcw;

  const summarize = (kind: "undo" | "redo", results: TurnUndoResult[]): string => {
    const failures = results.filter((r) => !r.ok);
    if (failures.length > 0) {
      return t("msg.files.partialFailure", {
        failed: failures.length,
        total: results.length,
        name: basename(failures[0]!.filePath),
      });
    }
    return kind === "undo"
      ? t("msg.files.undoneFiles", { count: results.length })
      : t("msg.files.redoneFiles", { count: results.length });
  };

  const onUndoConfirmed = async (): Promise<void> => {
    if (!localActions || !sessionId) return;
    setConfirmUndo(false);
    setUndoing(true);
    setUndoStatus(null);
    try {
      const results = await window.codeshell.undoTurn(sessionId);
      setUndone(true);
      setUndoStatus(summarize("undo", results));
    } catch (e: unknown) {
      setUndoStatus(
        t("msg.files.undoFailed", { error: String(e instanceof Error ? e.message : e) }),
      );
    } finally {
      setUndoing(false);
      window.clearTimeout(clearStatusTimer.current);
      clearStatusTimer.current = window.setTimeout(() => setUndoStatus(null), 4000);
    }
  };

  const onRedo = async (): Promise<void> => {
    if (!localActions || !sessionId) return;
    setUndoing(true);
    setUndoStatus(null);
    try {
      const results = await window.codeshell.redoTurn(sessionId);
      setUndone(false);
      setUndoStatus(summarize("redo", results));
    } catch (e: unknown) {
      setUndoStatus(
        t("msg.files.redoFailed", { error: String(e instanceof Error ? e.message : e) }),
      );
    } finally {
      setUndoing(false);
      window.clearTimeout(clearStatusTimer.current);
      clearStatusTimer.current = window.setTimeout(() => setUndoStatus(null), 4000);
    }
  };

  return (
    <>
      <div className="px-3 py-2">
        <div className="min-w-0 rounded-xl border border-border/60 bg-card text-card-foreground">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
            <button
              type="button"
              className="group inline-flex min-h-7 max-w-full items-center gap-2 rounded text-left text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
            >
              <Files size={15} aria-hidden="true" className="shrink-0 text-muted-foreground" />
              <span>{t("msg.files.editedCount", { count: files.length })}</span>
              <ChevronRight
                size={12}
                aria-hidden="true"
                className={`shrink-0 text-muted-foreground group-hover:text-foreground ${open ? "rotate-90" : ""}`}
              />
            </button>
            {(!open || files.length > 1) && (
              <ChangeCounts added={totalAdded} removed={totalRemoved} />
            )}
            {(canReview || (localActions && !!sessionId && files.length > 0)) && (
              <div className="ml-auto flex shrink-0 items-center gap-1">
                {canReview && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="h-7 gap-1 border-transparent bg-muted px-2.5 text-xs hover:border-border [&_svg]:size-3"
                    onClick={() => {
                      // Open the docked review panel focused on this card's files
                      // (App listens for this). Fall back to the inline modal if
                      // there's no repo cwd (panel can't run git diff then).
                      if (localActions && cwd) {
                        window.dispatchEvent(
                          new CustomEvent("codeshell:review-files", {
                            // Carry the turn's own diff SNAPSHOT (sessionDiffText)
                            // so the panel can show what THIS turn changed even
                            // after the edits are later committed — git status
                            // alone would lose them (TODO 2.3a).
                            detail: { files: files.map((f) => f.path), diff: sessionDiffText },
                          }),
                        );
                      } else {
                        setReviewOpen(true);
                      }
                    }}
                    aria-label={t("msg.files.reviewAria")}
                    title={t("msg.files.reviewTitle")}
                  >
                    <span>{t("msg.files.review")}</span>
                    <ArrowUpRight aria-hidden="true" />
                  </Button>
                )}
                {localActions && !!sessionId && files.length > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                    disabled={!canUndo || undoing}
                    aria-busy={undoing}
                    aria-label={t(`msg.files.${historyAction}Aria`)}
                    title={t(`msg.files.${historyAction}Title`)}
                    onClick={undone ? () => void onRedo() : () => setConfirmUndo(true)}
                  >
                    <HistoryIcon
                      aria-hidden="true"
                      className={undoing ? "motion-safe:animate-spin" : undefined}
                    />
                  </Button>
                )}
              </div>
            )}
          </div>
          {undoStatus && (
            <div
              role="status"
              className="border-t border-border/50 px-3 py-2 text-xs text-muted-foreground"
            >
              {undoStatus}
            </div>
          )}
          {open && (
            <ul className="m-0 list-none divide-y divide-border/40 rounded-b-xl border-t border-border/50 bg-muted/20 p-0">
              {visible.map((f) => (
                <li
                  key={f.path}
                  className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 px-3 py-2 text-xs"
                >
                  <FileText size={14} aria-hidden="true" className="text-muted-foreground" />
                  {localActions ? (
                    <a
                      href="#"
                      className="truncate font-mono hover:underline underline-offset-2 focus-visible:outline-ring"
                      title={f.path}
                      onClick={(e) => openFileTarget(e, { path: f.path, cwd, reference: f.origin })}
                    >
                      {basename(f.path)}
                    </a>
                  ) : (
                    <span className="truncate font-mono" title={f.path}>
                      {basename(f.path)}
                    </span>
                  )}
                  <ChangeCounts added={f.added} removed={f.removed} />
                  {f.origin && (
                    <span
                      className="col-span-2 col-start-2 text-[11px] text-muted-foreground empty:hidden"
                      data-file-origin
                    >
                      {[
                        f.origin.ref?.presence === "missing" ? t("externalFiles.missing") : null,
                        f.origin.ref?.contentRef?.linkedWorktree ? t("externalFiles.linked") : null,
                        cwd &&
                        !f.path
                          .replace(/\\/g, "/")
                          .startsWith(cwd.replace(/\\/g, "/").replace(/\/$/, "") + "/") &&
                        /^(?:\/|[A-Za-z]:)/.test(f.path.replace(/\\/g, "/"))
                          ? f.origin.taskCwd
                            ? t("externalFiles.outsideWithTask", { cwd: f.origin.taskCwd })
                            : t("externalFiles.outside")
                          : null,
                        f.origin.observedAt === undefined ? t("externalFiles.legacy") : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  )}
                </li>
              ))}
              {remaining > 0 && (
                <li>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-8 pl-9 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => setShowAll(true)}
                  >
                    {t("msg.files.showMore", { count: remaining })}
                  </Button>
                </li>
              )}
            </ul>
          )}
        </div>
      </div>

      {localActions && confirmUndo && (
        <ConfirmUndoModal
          fileCount={files.length}
          onCancel={() => setConfirmUndo(false)}
          onConfirm={onUndoConfirmed}
        />
      )}
      {reviewOpen && canReview && (
        <ReviewModal
          cwd={cwd ?? ""}
          files={files.map((f) => f.path)}
          diffText={sessionDiffText}
          onClose={() => setReviewOpen(false)}
        />
      )}
    </>
  );
}

export const FilesChangedCard = memo(FilesChangedCardImpl);

function ConfirmUndoModal({
  fileCount,
  onCancel,
  onConfirm,
}: {
  fileCount: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useT();
  const openerRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent
        className="max-w-md gap-0 p-0"
        showClose={false}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          openerRef.current?.focus();
        }}
      >
        <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
          <DialogTitle className="text-base">
            {t("msg.files.confirmTitle", { count: fileCount })}
          </DialogTitle>
        </div>
        <DialogDescription className="p-4 text-foreground">
          {t("msg.files.confirmBody")}
        </DialogDescription>
        <div className="flex justify-end gap-2 border-t px-4 py-3">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {t("msg.files.cancel")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-status-err hover:text-status-err"
            onClick={onConfirm}
          >
            {t("msg.files.confirmUndo")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ReviewModal({
  cwd,
  files,
  diffText,
  onClose,
}: {
  cwd: string;
  files: string[];
  diffText?: string;
  onClose: () => void;
}) {
  const { t } = useT();
  const openerRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  // When the card carries session-scoped diffs, render those directly
  // instead of asking Git for the whole worktree. The scopedFile fallback
  // keeps older persisted messages working.
  const scopedFile = files.length === 1 ? files[0]! : undefined;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="flex max-w-5xl flex-col gap-0 overflow-hidden p-0"
        showClose={false}
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          openerRef.current?.focus();
        }}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-3">
          <DialogTitle className="text-base">
            {t("msg.files.reviewModalTitle", { count: files.length })}
          </DialogTitle>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-muted-foreground hover:text-foreground"
            onClick={onClose}
            aria-label={t("msg.files.close")}
          >
            <X size={14} />
          </Button>
        </div>
        <div className="flex min-h-0 flex-col p-4">
          <UnifiedDiffViewer
            cwd={cwd}
            file={scopedFile}
            diffText={diffText}
            scrollClassName="max-h-[70dvh]"
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
