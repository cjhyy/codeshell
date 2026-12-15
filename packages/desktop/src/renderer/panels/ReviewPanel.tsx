import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  RefreshCw,
  ChevronDown,
  Check,
  ScanSearch,
  GitCompareArrows,
  LoaderCircle,
  Columns2,
  Rows2,
} from "lucide-react";
import { UnifiedDiffViewer } from "../diff/UnifiedDiffViewer";
import type { DiffStyle } from "../diff/DiffFileBody";
import { parseUnifiedDiff } from "../diff/parseUnifiedDiff";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { SimpleSelect } from "@/components/ui/simple-select";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from "@/components/ui/dropdown-menu";
import { REVIEW_SCOPES, type ReviewScope } from "../diff/reviewScope";
import type { ReviewGitCommit, ReviewGitDiffRequest } from "../../preload/types";
import { useT } from "../i18n/I18nProvider";
import { groupReviewSnapshot, selectReviewSnapshot } from "../diff/reviewSnapshot";
import type { IndependentFindingRecheck, IndependentReviewRecord } from "../../shared/review.js";
import { requestComposerSeed } from "../chat/composerSeed";
import { useIndependentReview } from "./useIndependentReview";
import { RecentTaskDelivery } from "../messages/TaskDeliveryReview";
import { useReviewPrompt } from "./useReviewPrompt";
import { TurnSnapshotOrigin } from "../diff/TurnSnapshotOrigin";
import type { TurnReviewCapture } from "../../shared/turn-diff-source";

const recheckLabels = {
  resolved: "panels.review.recheck-resolved",
  "still-present": "panels.review.recheck-still-present",
  "evidence-changed": "panels.review.recheck-evidence-changed",
} as const;
const ALL_FILES_VALUE = "all";
const DIFF_STYLE_KEY = "codeshell.review.diffStyle";

function loadDiffStyle(): DiffStyle {
  try {
    return localStorage.getItem(DIFF_STYLE_KEY) === "split" ? "split" : "unified";
  } catch {
    return "unified";
  }
}
const fileOptionValue = (path: string): string => `path:${path}`;

interface Props {
  /** Workspace root; null when no project is active. */
  cwd: string | null;
  /** Current engine Session; Main resolves all roots and repositories from it. */
  sessionId: string | null;
  /** Whether the current Session has repositories available for live Git review. */
  gitAvailable?: boolean;
  /**
   * Files the originating turn changed (from a chat "files changed" card).
   * When present we open in "本轮改动" scope showing exactly these — fixing the
   * old bug where 审查 dropped into the whole working tree (TODO 2.3a).
   */
  files?: string[];
  /**
   * The turn's diff SNAPSHOT (captured when the turn ran). In "本轮改动" scope
   * we show this instead of querying git, so a past turn's changes are still
   * viewable AFTER they're committed — git status would no longer surface them
   * (TODO 2.3a — "看不了之前 turn 的对比"修复).
   */
  turnDiff?: string;
  turnCapture?: TurnReviewCapture;
}

/** Latest-only recent-commit loader bound to one exact workspace root. */
export function useWorkspaceRecentCommits(
  sessionId: string | null,
  cwd: string | null,
): {
  commits: ReviewGitCommit[] | null;
  loadCommits: () => void;
} {
  const [commits, setCommits] = useState<ReviewGitCommit[] | null>(null);
  const requestSeq = useRef(0);
  const target = `${sessionId ?? ""}\0${cwd ?? ""}`;
  const currentTarget = useRef(target);
  // Invalidate during render, not only in the [cwd] effect: an old promise may
  // settle between the new-root render and that effect being flushed.
  if (currentTarget.current !== target) {
    currentTarget.current = target;
    requestSeq.current += 1;
  }

  useEffect(() => setCommits(null), [target]);

  const loadCommits = (): void => {
    if (commits !== null || !sessionId || !cwd) return;
    const requestTarget = target;
    const requestId = ++requestSeq.current;
    void window.codeshell
      .getReviewRecentCommits(sessionId, 20)
      .then((next) => {
        if (requestSeq.current === requestId && currentTarget.current === requestTarget) {
          setCommits(next);
        }
      })
      .catch(() => {
        if (requestSeq.current === requestId && currentTarget.current === requestTarget) {
          setCommits([]);
        }
      });
  };

  return { commits, loadCommits };
}

/**
 * Code-review panel (TODO 2.3a). Full-width diff (Codex/GitLab style — no left
 * file-list sidebar). Scope chips top-left switch what's shown — 本轮改动 /
 * 未暂存 / 已暂存 / 全部未提交 / 最近提交 / 分支 vs base — defaulting to the
 * turn's own files when opened from a card. All changed files stack; long lines
 * scroll horizontally (see diff.css). (A commit/push/PR action bar is a later
 * slice — see TODO 2.3a.)
 */
export function ReviewPanel(props: Props) {
  // A workspace change must drop the selected commit before a child effect can
  // issue a request against the new Session, even when both roots use the same ids.
  const key = JSON.stringify([props.sessionId, props.cwd, props.gitAvailable ?? true]);
  return <WorkspaceReview key={key} {...props} />;
}

function WorkspaceReview({
  cwd,
  sessionId,
  gitAvailable = true,
  files,
  turnDiff: rawTurnDiff,
  turnCapture,
}: Props) {
  const { t, lang } = useT();
  const turnDiff = useMemo(
    () => (rawTurnDiff === undefined ? undefined : groupReviewSnapshot(rawTurnDiff)),
    [rawTurnDiff],
  );
  const scopeLabel = (id: ReviewScope): string => t(`panels.review.scopes.${id}`);
  const hasTurnFiles = !!files && files.length > 0;
  // Never substitute a live working tree when a historical patch is missing.
  const hasTurnSnapshot = turnDiff !== undefined;
  const hasReviewableTurnDiff = Boolean(turnDiff?.trim());
  const hasTurnContext = hasTurnFiles || hasTurnSnapshot;
  const [scope, setScope] = useState<ReviewScope>(hasTurnContext ? "turn" : "all");
  // Apply availability during render so a previously selected Git scope cannot
  // issue a request before effects respond to the workspace change.
  const activeScope = gitAvailable ? scope : "turn";
  // Keep all-files state separate from every possible literal file path.
  const [turnFileSel, setTurnFileSel] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [diffStyle, setDiffStyle] = useState<DiffStyle>(loadDiffStyle);
  const toggleDiffStyle = (): void =>
    setDiffStyle((current) => {
      const next = current === "split" ? "unified" : "split";
      try {
        localStorage.setItem(DIFF_STYLE_KEY, next);
      } catch {
        // Storage is optional; the toggle still applies to this panel.
      }
      return next;
    });

  // File list parsed out of the turn snapshot, to populate the dropdown.
  const turnFilePaths = useMemo(() => {
    if (!turnDiff) return [];
    return [
      ...new Set(
        parseUnifiedDiff(turnDiff)
          .map((f) => f.newPath ?? f.oldPath)
          .filter((p): p is string => !!p),
      ),
    ];
  }, [turnDiff]);
  // A file selected in an earlier turn may not exist in the next snapshot.
  // Resolve that stale filter immediately, before the diff viewer renders.
  const activeTurnFileSel =
    turnFileSel !== null && turnFilePaths.includes(turnFileSel) ? turnFileSel : null;
  useEffect(() => {
    if (turnFileSel !== null && !turnFilePaths.includes(turnFileSel)) setTurnFileSel(null);
  }, [turnFileSel, turnFilePaths]);
  // The commit picked from the 提交 submenu (committed scope diffs <hash>^..<hash>).
  // null = no specific commit picked → default to the most recent (HEAD~1..HEAD).
  const [selectedCommit, setSelectedCommit] = useState<ReviewGitCommit | null>(null);
  // Recent commits for the 提交 submenu, loaded lazily when it opens.
  const { commits, loadCommits } = useWorkspaceRecentCommits(gitAvailable ? sessionId : null, cwd);

  // New cards can share every filename with the previous turn. Invalidate
  // the selection before rendering the next snapshot, including repeated paths.
  const [previousTurn, setPreviousTurn] = useState({ files, turnDiff });
  if (previousTurn.files !== files || previousTurn.turnDiff !== turnDiff) {
    setPreviousTurn({ files, turnDiff });
    setTurnFileSel(null);
    setSelectedCommit(null);
    setScope(hasTurnContext ? "turn" : "all");
  }

  // Label for the scope dropdown trigger. In committed scope, show the picked
  // commit's subject (or "最近提交" when none picked yet).
  const triggerLabel =
    activeScope === "committed"
      ? selectedCommit
        ? selectedCommit.subject
        : t("panels.review.recentCommit")
      : REVIEW_SCOPES.find((s) => s.id === activeScope)
        ? scopeLabel(activeScope)
        : t("panels.review.scopeFallback");

  const reviewRequest = useMemo<ReviewGitDiffRequest>(() => {
    if (activeScope === "branch") return { kind: "branch" };
    if (activeScope === "committed") {
      return selectedCommit
        ? {
            kind: "committed",
            rootId: selectedCommit.rootId,
            commitHash: selectedCommit.hash,
          }
        : { kind: "committed" };
    }
    return {
      kind: "working",
      mode: activeScope === "turn" ? "all" : (activeScope as "unstaged" | "staged" | "all"),
    };
  }, [activeScope, selectedCommit]);

  const [instructions, setInstructions] = useState("");
  const [showReviewOptions, setShowReviewOptions] = useState(false);
  const reviewContext = useMemo(
    () => ({}),
    [
      cwd,
      sessionId,
      reviewRequest,
      refreshKey,
      turnDiff,
      activeTurnFileSel,
      instructions,
      gitAvailable,
    ],
  );
  const aiReview = useReviewPrompt(sessionId, reviewContext);
  const independent = useIndependentReview(sessionId, reviewContext);
  const [reports, setReports] = useState<IndependentReviewRecord[]>([]);
  const [fixError, setFixError] = useState("");
  const [checking, setChecking] = useState<string>();
  const [rechecks, setRechecks] = useState<Record<string, IndependentFindingRecheck>>({});
  const currentReviewContext = useRef(reviewContext);
  currentReviewContext.current = reviewContext;
  const finishedReport = independent.state?.phase === "done" ? independent.state.result : undefined;
  const totalBatches = finishedReport
    ? (finishedReport.progress?.totalBatches ??
      finishedReport.completedBatches + finishedReport.failedBatches)
    : 0;
  const partialReview =
    finishedReport &&
    (finishedReport.completedBatches < totalBatches ||
      finishedReport.skippedHunks > 0 ||
      finishedReport.filesWithoutHunks > 0);
  useEffect(() => {
    if (!sessionId || !showReviewOptions || !window.codeshell.listIndependentReviews) return;
    let current = true;
    setReports([]);
    void window.codeshell.listIndependentReviews(sessionId).then(
      (saved) => {
        if (current) setReports(saved);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [sessionId, showReviewOptions, finishedReport?.id, finishedReport?.updatedAt]);
  const seedFix = async (reportId: string, finding: number) => {
    if (!sessionId) return;
    setFixError("");
    try {
      const { prompt } = await window.codeshell.prepareIndependentReviewFix(
        sessionId,
        reportId,
        finding,
      );
      if (currentReviewContext.current !== reviewContext) return;
      if (!requestComposerSeed({ text: prompt, source: "code-review", sessionId }))
        throw new Error(t("panels.review.independentFixUnavailable"));
    } catch (error) {
      if (currentReviewContext.current === reviewContext)
        setFixError(error instanceof Error ? error.message : String(error));
    }
  };
  const recheck = async (reportId: string, finding: number) => {
    if (!sessionId || checking) return;
    const key = reportId + ":" + finding;
    setChecking(key);
    setFixError("");
    try {
      const result = await window.codeshell.recheckIndependentFinding(sessionId, reportId, finding);
      if (currentReviewContext.current === reviewContext)
        setRechecks((previous) => ({ ...previous, [key]: result }));
    } catch (error) {
      if (currentReviewContext.current === reviewContext)
        setFixError(error instanceof Error ? error.message : String(error));
    } finally {
      setChecking((active) => (active === key ? undefined : active));
    }
  };
  const buildRequest = () => {
    if (activeScope === "turn") {
      if (!hasReviewableTurnDiff) return undefined;
      return {
        kind: "snapshot" as const,
        diff: selectReviewSnapshot(turnDiff!, activeTurnFileSel),
        label: activeTurnFileSel ?? undefined,
        instructions,
      };
    }
    return { kind: "git" as const, scope: reviewRequest, instructions };
  };
  const prepareReview = (): void => {
    const request = buildRequest();
    if (request) void aiReview.prepare(request);
  };
  const startIndependentReview = (): void => {
    const request = buildRequest();
    if (request) void independent.run(request);
  };

  if (!gitAvailable && !hasTurnSnapshot) return null;

  if (!cwd) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
        {t("panels.common.selectProjectFirst")}
      </div>
    );
  }
  if (!sessionId && !(activeScope === "turn" && hasTurnSnapshot)) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
        {t("panels.common.selectProjectFirst")}
      </div>
    );
  }

  return (
    // No left file-list sidebar — the diff gets the full width (Codex/GitLab
    // style). Scope chips live top-left; a file dropdown narrows the turn
    // snapshot. Other scopes stack all changed files top-to-bottom; each hunk
    // scrolls horizontally (see diff.css) so long lines aren't force-wrapped.
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      {/* Top bar: scope dropdown (top-left, with a 提交 submenu listing recent
          commits) + optional file dropdown + refresh. */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-border/70 px-3 py-2">
        {gitAvailable ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                aria-label={t("panels.review.selectScope")}
                className="h-8 min-w-0 max-w-full justify-start gap-1.5 px-1.5 text-[13px] font-semibold"
              >
                <GitCompareArrows className="text-muted-foreground" />
                <span className="max-w-40 truncate">
                  {activeScope === "committed" &&
                    (lang === "zh" ? "单个提交 · " : "Single commit · ")}
                  {triggerLabel}
                </span>
                <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-[160px]">
              {REVIEW_SCOPES.filter((s) =>
                s.id === "turn" ? hasTurnContext : s.id !== "committed",
              ).map((s) => (
                <DropdownMenuItem
                  key={s.id}
                  onSelect={() => {
                    setTurnFileSel(null);
                    setScope(s.id);
                    setSelectedCommit(null);
                  }}
                >
                  <span className="flex-1">{scopeLabel(s.id)}</span>
                  {activeScope === s.id && <Check className="h-3.5 w-3.5" />}
                </DropdownMenuItem>
              ))}
              {/* 提交 ›: hover to list recent commits (Codex style). */}
              <DropdownMenuSub onOpenChange={(open) => open && loadCommits()}>
                <DropdownMenuSubTrigger>
                  <span className="flex-1">{t("panels.review.commits")}</span>
                  {activeScope === "committed" && <Check className="mr-1 h-3.5 w-3.5" />}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-[60vh] max-w-[360px] overflow-auto">
                  {commits === null ? (
                    <DropdownMenuItem disabled>{t("panels.common.loading")}</DropdownMenuItem>
                  ) : commits.length === 0 ? (
                    <DropdownMenuItem disabled>{t("panels.review.noCommits")}</DropdownMenuItem>
                  ) : (
                    commits.map((c) => (
                      <DropdownMenuItem
                        key={`${c.rootId}:${c.repoRoot}:${c.hash}`}
                        onSelect={() => {
                          setTurnFileSel(null);
                          setSelectedCommit(c);
                          setScope("committed");
                        }}
                      >
                        <span className="min-w-0 flex-1 truncate">{c.subject}</span>
                        <span className="ml-2 shrink-0 text-[10px] text-muted-foreground">
                          {c.relativeDate}
                        </span>
                        <span
                          className="ml-2 max-w-[110px] shrink-0 truncate text-[10px] text-muted-foreground"
                          title={c.repoRoot}
                        >
                          {c.repoRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? c.repoRoot}
                        </span>
                        {selectedCommit?.hash === c.hash && selectedCommit.rootId === c.rootId && (
                          <Check className="ml-1 h-3.5 w-3.5" />
                        )}
                      </DropdownMenuItem>
                    ))
                  )}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span className="inline-flex items-center gap-2 text-[13px] font-semibold">
            <GitCompareArrows className="size-4 text-muted-foreground" />
            {scopeLabel("turn")}
          </span>
        )}
        {activeScope === "turn" && hasTurnSnapshot && turnFilePaths.length > 1 && (
          <SimpleSelect
            size="sm"
            ariaLabel={t("panels.review.selectFile")}
            value={
              activeTurnFileSel === null ? ALL_FILES_VALUE : fileOptionValue(activeTurnFileSel)
            }
            onChange={(value) =>
              setTurnFileSel(turnFilePaths.find((path) => fileOptionValue(path) === value) ?? null)
            }
            options={[
              {
                value: ALL_FILES_VALUE,
                label: t("panels.review.allFiles", { count: turnFilePaths.length }),
              },
              ...turnFilePaths.map((path) => ({ value: fileOptionValue(path), label: path })),
            ]}
          />
        )}
        {gitAvailable && sessionId && <RecentTaskDelivery sessionId={sessionId} />}
        {sessionId && (
          <Button
            variant="ghost"
            size="sm"
            type="button"
            aria-label={t("panels.review.aiReview")}
            disabled={
              aiReview.phase === "preparing" || (activeScope === "turn" && !hasReviewableTurnDiff)
            }
            className="ml-auto h-7 gap-1.5 rounded-lg bg-muted px-2 text-xs aria-expanded:bg-accent"
            onClick={() => setShowReviewOptions((value) => !value)}
            aria-expanded={showReviewOptions}
          >
            <ScanSearch className="h-3.5 w-3.5" />
            {t("panels.review.aiReview")}
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          type="button"
          title={t(diffStyle === "split" ? "panels.diff.unifiedView" : "panels.diff.splitView")}
          aria-label={t(
            diffStyle === "split" ? "panels.diff.unifiedView" : "panels.diff.splitView",
          )}
          className={`${sessionId ? "" : "ml-auto "}size-7 shrink-0 px-0 text-muted-foreground hover:text-foreground`}
          onClick={toggleDiffStyle}
          data-review-diff-style={diffStyle}
        >
          {diffStyle === "split" ? (
            <Rows2 className="h-3.5 w-3.5" />
          ) : (
            <Columns2 className="h-3.5 w-3.5" />
          )}
        </Button>
        {gitAvailable && (
          <Button
            variant="ghost"
            size="sm"
            type="button"
            title={t("panels.common.refresh")}
            aria-label={t("panels.common.refresh")}
            className="size-7 shrink-0 px-0 text-muted-foreground hover:text-foreground"
            onClick={() => setRefreshKey((k) => k + 1)}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>

      {showReviewOptions && sessionId && (
        <div className="max-h-[65%] shrink-0 space-y-3 overflow-y-auto border-b border-border px-3 py-3">
          <p className="break-all text-xs font-medium">
            {t("panels.review.reviewScopeSummary", {
              scope:
                activeScope === "turn" && activeTurnFileSel
                  ? triggerLabel + " · " + activeTurnFileSel
                  : triggerLabel,
            })}
          </p>
          <label className="flex flex-col gap-1 text-xs">
            {t("panels.review.reviewInstructions")}
            <Textarea
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
              maxLength={2000}
              disabled={independent.state?.phase === "running"}
              rows={2}
              placeholder={t("panels.review.reviewInstructionsPlaceholder")}
              className="resize-y rounded-md border border-border bg-background px-2 py-1.5 text-xs"
            />
          </label>
          <div className="flex flex-wrap gap-x-6 gap-y-3">
            <div className="min-w-40 flex-1 space-y-1">
              {independent.state?.phase === "running" ? (
                <Button size="sm" type="button" variant="outline" onClick={independent.cancel}>
                  {t("panels.review.cancelIndependent")}
                </Button>
              ) : (
                <Button
                  size="sm"
                  type="button"
                  onClick={startIndependentReview}
                  disabled={activeScope === "turn" && !hasReviewableTurnDiff}
                >
                  {t("panels.review.runIndependent")}
                </Button>
              )}
              <p className="text-xs text-muted-foreground">
                {t("panels.review.independentReviewHint")}
              </p>
            </div>
            <div className="min-w-40 flex-1 space-y-1">
              <Button
                variant="outline"
                size="sm"
                type="button"
                onClick={prepareReview}
                disabled={
                  aiReview.phase === "preparing" ||
                  (activeScope === "turn" && !hasReviewableTurnDiff)
                }
              >
                {aiReview.phase === "preparing" && (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                )}
                {t(
                  aiReview.phase === "preparing"
                    ? "panels.review.preparingReview"
                    : "panels.review.addReviewDraft",
                )}
              </Button>
              <p className="text-xs text-muted-foreground">
                {t("panels.review.prepareAiReviewHint")}
              </p>
            </div>
          </div>
          {independent.state?.phase === "running" && (
            <p role="status" className="text-xs text-muted-foreground">
              {t("panels.review.independentRunning")}
            </p>
          )}
          {reports.length > 0 && independent.state?.phase !== "running" && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">
                {t("panels.review.independentHistory")}
              </span>
              <SimpleSelect
                size="sm"
                ariaLabel={t("panels.review.independentHistory")}
                placeholder={t("panels.review.independentHistory")}
                value={finishedReport?.id ?? ""}
                options={reports.map((report) => ({
                  value: report.id,
                  label: new Date(report.createdAt).toLocaleString(),
                }))}
                onChange={(id) => {
                  const report = reports.find((item) => item.id === id);
                  if (report) independent.restore(report);
                }}
              />
            </div>
          )}
          {fixError && (
            <p role="alert" className="text-xs text-status-err">
              {fixError}
            </p>
          )}
          {independent.state?.phase === "error" && (
            <p role="alert" className="text-xs text-status-err">
              {independent.state.error}
            </p>
          )}
          {finishedReport && (
            <div aria-live="polite" className="space-y-1 border-t border-border pt-2 text-xs">
              <p className="font-medium">
                {finishedReport.findings.length > 0
                  ? t("panels.review.independentFindings", {
                      count: finishedReport.findings.length,
                    })
                  : t(
                      finishedReport.completedBatches > 0
                        ? "panels.review.independentNoFindings"
                        : totalBatches > 0
                          ? "panels.review.independentNoCompletedBatches"
                          : "panels.review.independentNoLines",
                    )}
              </p>
              <p className="text-muted-foreground">
                {t("panels.review.independentCoverage", {
                  completedBatches: finishedReport.completedBatches,
                  totalBatches,
                  failedBatches: finishedReport.failedBatches,
                  skippedHunks: finishedReport.skippedHunks,
                  filesWithoutHunks: finishedReport.filesWithoutHunks,
                })}
                {finishedReport.completedBatches > 0 &&
                  partialReview &&
                  " " + t("panels.review.independentPartial")}
              </p>
              {finishedReport?.progress &&
                finishedReport.completedBatches < finishedReport.progress.totalBatches && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      const request = finishedReport.scope
                        ? { kind: "git" as const, scope: finishedReport.scope }
                        : buildRequest();
                      if (request) void independent.run(request, finishedReport.id);
                    }}
                  >
                    {t("panels.review.resumeIndependent")}
                  </Button>
                )}
              {finishedReport.findingsLimited && (
                <p className="text-muted-foreground">{t("panels.review.findingsLimited")}</p>
              )}
              {finishedReport.findings.length > 0 && (
                <ul className="mt-2 space-y-2">
                  {finishedReport.findings.map((finding, index) => (
                    <li key={index} className="space-y-1 border-l border-border pl-2">
                      <p className="font-medium">
                        {finding.priority} {finding.title}
                      </p>
                      <p className="break-all font-mono text-muted-foreground" title={finding.path}>
                        {finding.rootId !== "turn" && finding.rootId + " / "}
                        {finding.path.startsWith(cwd + "/")
                          ? finding.path.slice(cwd.length + 1)
                          : finding.path}
                        :{finding.line} ·{" "}
                        {t(
                          finding.side === "before"
                            ? "panels.review.independentBefore"
                            : "panels.review.independentAfter",
                        )}
                      </p>
                      <p>{finding.scenario}</p>
                      <p>{finding.remedy}</p>
                      {finishedReport?.scope &&
                        reports.some(({ id }) => id === finishedReport.id) && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => void seedFix(finishedReport.id, index)}
                          >
                            {t("panels.review.independentFix")}
                          </Button>
                        )}
                      {finishedReport?.scope &&
                        reports.some(({ id }) => id === finishedReport.id) && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={!!checking}
                            onClick={() => void recheck(finishedReport.id, index)}
                          >
                            {t("panels.review.independentRecheck")}
                          </Button>
                        )}
                      {finishedReport && rechecks[finishedReport.id + ":" + index] && (
                        <p role="status">
                          {t(recheckLabels[rechecks[finishedReport.id + ":" + index]!.status])}{" "}
                          {rechecks[finishedReport.id + ":" + index]?.detail}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {aiReview.phase === "error" && (
            <p role="alert" className="text-xs text-status-err">
              {aiReview.error}
            </p>
          )}
          {(aiReview.phase === "ready" || aiReview.phase === "truncated") && (
            <p role="status" className="text-xs text-muted-foreground">
              {t(
                aiReview.phase === "truncated"
                  ? "panels.review.reviewDraftTruncated"
                  : "panels.review.reviewDraftReady",
              )}
            </p>
          )}
        </div>
      )}

      {activeScope === "turn" && (
        <div className="shrink-0 break-all border-b border-border/60 px-3 py-1 text-xs text-muted-foreground">
          {lang === "zh" ? "本轮快照 · 会话目录 " : "Turn snapshot · Session folder "}
          {cwd}
          {turnCapture &&
            !turnCapture.complete &&
            (lang === "zh" ? " · 覆盖不完整" : " · Incomplete")}
          {lang === "zh"
            ? " · 可能遗漏 Shell 或后台改动。"
            : " · Shell or background edits may be missing."}
          <TurnSnapshotOrigin capture={turnCapture} cwd={cwd} />
        </div>
      )}
      {/* Full-width diff. */}
      <div className="flex min-h-0 flex-1 flex-col">
        {activeScope === "turn" && !hasTurnSnapshot ? (
          <p className="p-3 text-sm text-muted-foreground">
            {lang === "zh" ? "没有可用的本轮快照" : "No snapshot available for this turn"}
          </p>
        ) : activeScope === "turn" ? (
          // Authoritative turn-time snapshot — viewable even after the edits
          // were committed (git would no longer show them). The dropdown above
          // narrows the flat snapshot to one file (#5 ②).
          <UnifiedDiffViewer
            cwd={cwd}
            diffText={turnDiff}
            onlyPath={activeTurnFileSel}
            diffStyle={diffStyle}
            scrollClassName="flex-1"
          />
        ) : (
          // Every Git-backed scope is resolved in Main from the current Session.
          // The renderer sends only the operation/range selector, never roots.
          <UnifiedDiffViewer
            key={JSON.stringify([reviewRequest, refreshKey])}
            cwd={cwd}
            reviewSessionId={sessionId ?? undefined}
            reviewRequest={reviewRequest}
            diffStyle={diffStyle}
            scrollClassName="flex-1"
          />
        )}
      </div>
    </div>
  );
}
