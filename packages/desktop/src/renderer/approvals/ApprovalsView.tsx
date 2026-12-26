import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { CheckCircle2, History, Loader2, RotateCw, Search, ShieldCheck, X } from "lucide-react";
import type { ApprovalRequestEnvelope } from "../../preload/types";
import type { ApprovalLogResult, ApprovalLogVia } from "../../shared/approval-log";
import type { SessionIndex } from "../../shared/workbench-session";
import type { TrackedProject } from "../projects";
import { ApprovalCard } from "./ApprovalCard";
import {
  ApprovalLogRow,
  SessionLine,
  approvalLogSessionText,
  approvalLogSource,
  approvalLogTool,
} from "./ApprovalLogRow";
import { approvalLogMatches, approvalLogSession } from "./approvalLogView";
import {
  actionableApprovals,
  approvalExpired,
  approvalKey,
  approvalMatches,
  waitingForYouCount,
} from "./approvalRecords";
import { readComputerUseApprovalPresentation } from "../../shared/computer-use-approval";
import type { PendingQuestion } from "../app/questionCards";
import { panelConfirmationKey, takeoverKey } from "../app/usePendingNotices";
import type {
  PendingBrowserTakeover,
  PendingPanelConfirmation,
} from "../../shared/pending-notices";
import { formatRemaining } from "../messages/countdown";
import { PendingNoticeRow } from "./PendingNoticeRow";
import { useNowAtDeadlines } from "./useNowAtDeadlines";
import type { ApproveChoice, ApprovePathScope } from "./approvalDecision";
import { useApprovalLog } from "./useApprovalLog";
import { importLegacyApprovalHistoryOnce } from "./legacyApprovalImport";
import { useT } from "../i18n/I18nProvider";
import { Button } from "@/components/ui/button";

interface Props {
  queue: ApprovalRequestEnvelope[];
  /** The window's session catalog, to name the session a decision belongs to. */
  sessionIndices: Record<string, SessionIndex>;
  projects: readonly TrackedProject[];
  onDecide: (
    env: ApprovalRequestEnvelope,
    decision: "approve" | "deny",
    reason?: string,
    scope?: ApproveChoice,
    pathScope?: ApprovePathScope,
  ) => void | Promise<void>;
  /** Runs before the page's first read; by default the window's one import of its former history. */
  importLegacyHistory?: () => Promise<unknown>;
  /** Live questions waiting for an answer; answered on their own cards, never here. */
  questions?: readonly PendingQuestion[];
  /** Browser handoffs waiting in sessions this window may present; handled on their cards. */
  takeovers?: readonly PendingBrowserTakeover[];
  /** Panel confirmations waiting in this window; decided only in CodeShell's own dialog. */
  panelConfirmations?: readonly PendingPanelConfirmation[];
  /** Opens that confirmation's own dialog in this window. */
  onRevealPanelConfirmation?: (id: string) => void;
}

const NO_QUESTIONS: readonly PendingQuestion[] = [];
const NO_TAKEOVERS: readonly PendingBrowserTakeover[] = [];
const NO_PANELS: readonly PendingPanelConfirmation[] = [];
const PANEL_REQUEST = {
  "saved-login": "activityApprovals.panelSavedLogin",
  "restore-login": "activityApprovals.panelRestoreLogin",
  "open-link": "activityApprovals.panelOpenLink",
  "open-file": "activityApprovals.panelOpenFile",
} as const;
const TAKEOVER_REASON = {
  login: "activityApprovals.takeoverLogin",
  verification: "activityApprovals.takeoverVerification",
  "user-request": "activityApprovals.takeoverUserRequest",
  other: "activityApprovals.takeoverOther",
} as const;

const PAGE_SIZE = 50;
const SELECT =
  "h-9 max-w-full rounded-lg border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function ApprovalsView({
  queue,
  sessionIndices,
  projects,
  onDecide,
  importLegacyHistory = importLegacyApprovalHistoryOnce,
  questions = NO_QUESTIONS,
  takeovers = NO_TAKEOVERS,
  panelConfirmations = NO_PANELS,
  onRevealPanelConfirmation,
}: Props) {
  const { t } = useT();
  const pendingHeadingId = useId();
  const historyHeadingId = useId();
  const searchId = useId();
  const [search, setSearch] = useState("");
  const [via, setVia] = useState<ApprovalLogVia["kind"] | "all">("all");
  const [result, setResult] = useState<ApprovalLogResult | "all">("all");
  const [pendingLimit, setPendingLimit] = useState(PAGE_SIZE);
  const log = useApprovalLog(
    {
      ...(via !== "all" ? { via } : {}),
      ...(result !== "all" ? { result } : {}),
    },
    { prepare: importLegacyHistory },
  );
  const { settle } = log;

  // A request leaving the queue was decided somewhere: here, on a remote device or in IM.
  const queued = useRef(new Set(queue.map(approvalKey)));
  useEffect(() => {
    const keys = new Set(queue.map(approvalKey));
    const decided = [...queued.current].some((key) => !keys.has(key));
    queued.current = keys;
    if (decided) settle();
  }, [queue, settle]);

  const query = search.trim().toLocaleLowerCase();
  const pending = useMemo(
    () =>
      actionableApprovals(queue).map((envelope) => ({
        envelope,
        session: envelope.sessionId
          ? approvalLogSession({ sessionId: envelope.sessionId }, sessionIndices, projects)
          : undefined,
      })),
    [queue, sessionIndices, projects],
  );
  const filteredQueue = useMemo(
    () =>
      pending.filter(
        ({ envelope, session }) =>
          approvalMatches(envelope, query) ||
          approvalLogSessionText(session, t).some((text) =>
            text.toLocaleLowerCase().includes(query),
          ),
      ),
    [pending, query, t],
  );
  // Re-render when the next shown request reaches its deadline.
  const now = useNowAtDeadlines(queue, questions);
  const asked = useMemo(
    () =>
      questions
        .filter((question) => question.expiresAt === undefined || question.expiresAt > now)
        .map((question) => ({
          question,
          session: question.sessionId
            ? approvalLogSession({ sessionId: question.sessionId }, sessionIndices, projects)
            : undefined,
        })),
    [questions, now, sessionIndices, projects],
  );
  const filteredAsked = useMemo(
    () =>
      query
        ? asked.filter(({ question, session }) =>
            [
              question.question,
              question.header,
              question.requestId,
              question.sessionId,
              ...approvalLogSessionText(session, t),
            ].some((text) => text?.toLocaleLowerCase().includes(query)),
          )
        : asked,
    [asked, query, t],
  );
  const handedOver = useMemo(
    () =>
      takeovers.map((takeover) => ({
        takeover,
        session: approvalLogSession({ sessionId: takeover.sessionId }, sessionIndices, projects),
      })),
    [takeovers, sessionIndices, projects],
  );
  const filteredHandedOver = useMemo(
    () =>
      query
        ? handedOver.filter(({ takeover, session }) =>
            [
              t("activityApprovals.kindTakeover"),
              t(TAKEOVER_REASON[takeover.reason]),
              takeover.sessionId,
              ...approvalLogSessionText(session, t),
            ].some((text) => text?.toLocaleLowerCase().includes(query)),
          )
        : handedOver,
    [handedOver, query, t],
  );
  const confirming = useMemo(
    () =>
      panelConfirmations.map((confirmation) => ({
        confirmation,
        session: confirmation.sessionId
          ? approvalLogSession({ sessionId: confirmation.sessionId }, sessionIndices, projects)
          : undefined,
      })),
    [panelConfirmations, sessionIndices, projects],
  );
  const filteredConfirming = useMemo(
    () =>
      query
        ? confirming.filter(({ confirmation, session }) =>
            [
              t("activityApprovals.kindPanel"),
              t(PANEL_REQUEST[confirmation.kind], { app: confirmation.appTitle }),
              ...approvalLogSessionText(session, t),
            ].some((text) => text?.toLocaleLowerCase().includes(query)),
          )
        : confirming,
    [confirming, query, t],
  );
  const noticeCount = handedOver.length + confirming.length;
  const filteredNoticeCount = filteredHandedOver.length + filteredConfirming.length;
  // Shown: every listed request, expired ones included so they stay readable.
  const shown = asked.length + noticeCount + pending.length;
  // Counted: only what can still be handled, the same number as the badge.
  const waiting = waitingForYouCount(queue, questions, now, [
    ...takeovers.map(takeoverKey),
    ...panelConfirmations.map(panelConfirmationKey),
  ]);
  const rows = useMemo(
    () =>
      log.records.map((record) => {
        const session = approvalLogSession(record, sessionIndices, projects);
        return { record, session };
      }),
    [log.records, sessionIndices, projects],
  );
  const visibleRows = useMemo(
    () =>
      query
        ? rows.filter(({ record, session }) =>
            approvalLogMatches(record, query, [
              approvalLogTool(record, t),
              approvalLogSource(record, t),
              ...approvalLogSessionText(session, t),
            ]),
          )
        : rows,
    [rows, query, t],
  );
  const visibleQueue = filteredQueue.slice(0, pendingLimit);
  const loadingFirst = log.status === "loading" && rows.length === 0;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-background" data-approvals-page>
      <header className="flex shrink-0 items-start gap-3 px-4 py-5 sm:px-6">
        <span className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary">
          <ShieldCheck size={22} aria-hidden />
        </span>
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">{t("auto.approvals.title")}</h1>
          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
            {t("auto.approvals.subtitle")}
          </p>
        </div>
      </header>

      <div className="shrink-0 px-4 pb-4 sm:px-6">
        <div className="relative mx-auto max-w-5xl">
          <label htmlFor={searchId} className="sr-only">
            {t("activityApprovals.search")}
          </label>
          <Search
            size={16}
            aria-hidden
            className="pointer-events-none absolute left-3 top-3 text-muted-foreground"
          />
          <input
            id={searchId}
            type="search"
            value={search}
            placeholder={t("activityApprovals.search")}
            onChange={(event) => {
              setSearch(event.target.value);
              setPendingLimit(PAGE_SIZE);
            }}
            className="h-10 w-full min-w-0 rounded-xl border border-input bg-background pl-9 pr-10 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          {search && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="absolute right-1 top-1 size-8"
              aria-label={t("activityApprovals.clearSearch")}
              onClick={() => {
                setSearch("");
                setPendingLimit(PAGE_SIZE);
              }}
            >
              <X size={14} aria-hidden />
            </Button>
          )}
        </div>
      </div>

      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 pb-6 sm:px-6">
        <div className="mx-auto min-w-0 max-w-5xl space-y-6">
          <section aria-labelledby={pendingHeadingId}>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2
                id={pendingHeadingId}
                className="flex flex-wrap items-center gap-2 text-sm font-semibold"
              >
                {t("auto.approvals.pending")}
                <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs tabular-nums text-primary">
                  {waiting}
                </span>
              </h2>
              {query && (
                <p className="text-xs text-muted-foreground" role="status">
                  {t("activityApprovals.matching", {
                    count: filteredAsked.length + filteredNoticeCount + filteredQueue.length,
                    total: shown,
                  })}
                </p>
              )}
            </div>
            {visibleQueue.length + filteredAsked.length + filteredNoticeCount === 0 ? (
              <div className="flex items-center gap-3 rounded-2xl border border-border/70 bg-card/70 p-5 text-sm text-muted-foreground">
                {shown === 0 ? (
                  <CheckCircle2 size={20} className="shrink-0 text-status-ok" aria-hidden />
                ) : (
                  <Search size={20} className="shrink-0" aria-hidden />
                )}
                {t(shown === 0 ? "auto.approvals.noPending" : "activityApprovals.noMatches")}
              </div>
            ) : (
              <ul className="min-w-0 space-y-3">
                {filteredAsked.map(({ question, session }) => (
                  <li key={question.key} className="min-w-0" data-pending-request="question">
                    <PendingNoticeRow
                      kind={t("activityApprovals.kindQuestion")}
                      session={session}
                      title={question.question}
                      detail={question.header}
                      note={t("activityApprovals.answerInSession")}
                      status={
                        question.expiresAt === undefined
                          ? undefined
                          : t("activityApprovals.expiresIn", {
                              time: formatRemaining(question.expiresAt - now),
                            })
                      }
                    />
                  </li>
                ))}
                {filteredHandedOver.map(({ takeover, session }) => (
                  <li
                    key={takeoverKey(takeover)}
                    className="min-w-0"
                    data-pending-request="browser-takeover"
                  >
                    <PendingNoticeRow
                      kind={t("activityApprovals.kindTakeover")}
                      session={session}
                      title={t(TAKEOVER_REASON[takeover.reason])}
                      note={t("activityApprovals.takeoverNote")}
                    />
                  </li>
                ))}
                {filteredConfirming.map(({ confirmation, session }) => (
                  <li
                    key={panelConfirmationKey(confirmation)}
                    className="min-w-0"
                    data-pending-request="panel-confirmation"
                  >
                    <PendingNoticeRow
                      kind={t("activityApprovals.kindPanel")}
                      session={session}
                      title={t(PANEL_REQUEST[confirmation.kind], { app: confirmation.appTitle })}
                      note={t("activityApprovals.panelNote")}
                      status={
                        confirmation.presented ? t("activityApprovals.panelPresented") : undefined
                      }
                      action={
                        !confirmation.presented && onRevealPanelConfirmation ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => onRevealPanelConfirmation(confirmation.id)}
                          >
                            {t("activityApprovals.panelOpen")}
                          </Button>
                        ) : undefined
                      }
                    />
                  </li>
                ))}
                {visibleQueue.map(({ envelope: env, session }) => (
                  <li key={approvalKey(env)} className="min-w-0 space-y-1.5" data-pending-request>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 font-medium text-foreground">
                        {t(
                          readComputerUseApprovalPresentation(
                            (env.request as { computerUse?: unknown }).computerUse,
                          )
                            ? "activityApprovals.kindComputer"
                            : "activityApprovals.kindTool",
                        )}
                      </span>
                      {session && <SessionLine session={session} pending />}
                    </div>
                    <ApprovalCard
                      envelope={env}
                      expired={approvalExpired(env, now)}
                      onDecide={async (d, r, s, ps) => {
                        await onDecide(env, d, r, s, ps);
                        // Accepted: the Host records it a moment after it answers.
                        settle();
                      }}
                    />
                  </li>
                ))}
              </ul>
            )}
            {filteredQueue.length > visibleQueue.length && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">
                  {t("activityApprovals.showing", {
                    count: visibleQueue.length,
                    total: filteredQueue.length,
                  })}
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setPendingLimit((limit) => limit + PAGE_SIZE)}
                >
                  {t("activityApprovals.loadMore")}
                </Button>
              </div>
            )}
          </section>

          <section aria-labelledby={historyHeadingId}>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h2 id={historyHeadingId} className="flex items-center gap-2 text-sm font-semibold">
                {t("auto.approvals.history")}
              </h2>
              <div className="flex max-w-full flex-wrap items-center gap-2">
                <select
                  aria-label={t("activityApprovals.sourceFilter")}
                  value={via}
                  onChange={(event) => setVia(event.target.value as typeof via)}
                  className={SELECT}
                >
                  <option value="all">{t("activityApprovals.allSources")}</option>
                  <option value="desktop">{t("activityApprovals.viaDesktop")}</option>
                  <option value="phone">{t("activityApprovals.viaPhone")}</option>
                  <option value="im">{t("activityApprovals.viaIm")}</option>
                </select>
                <select
                  aria-label={t("activityApprovals.decisionFilter")}
                  value={result}
                  onChange={(event) => setResult(event.target.value as typeof result)}
                  className={SELECT}
                >
                  <option value="all">{t("activityApprovals.allDecisions")}</option>
                  <option value="approved">{t("activityApprovals.filterApproved")}</option>
                  <option value="denied">{t("activityApprovals.filterDenied")}</option>
                  <option value="answered">{t("activityApprovals.filterAnswered")}</option>
                  <option value="skipped">{t("activityApprovals.filterSkipped")}</option>
                </select>
              </div>
            </div>
            <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
              {t("activityApprovals.scopeNote")}
            </p>
            {log.unreadable > 0 && (
              <p className="mb-3 text-xs text-muted-foreground">
                {t("activityApprovals.unreadable", { count: log.unreadable })}
              </p>
            )}
            {query && rows.length > 0 && (
              <p className="mb-3 text-xs text-muted-foreground" role="status">
                {t("activityApprovals.matching", {
                  count: visibleRows.length,
                  total: rows.length,
                })}
              </p>
            )}
            {log.status === "failed" && (
              <div
                role="alert"
                className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-status-err/30 bg-status-err/5 p-4 text-sm"
              >
                <p className="min-w-0 [overflow-wrap:anywhere]">
                  <span className="font-medium">{t("activityApprovals.loadFailed")}</span>
                  {log.error && <span className="text-muted-foreground"> · {log.error}</span>}
                </p>
                <Button type="button" size="sm" variant="outline" onClick={log.refresh}>
                  <RotateCw size={14} aria-hidden />
                  {t("activityApprovals.retry")}
                </Button>
              </div>
            )}
            {loadingFirst ? (
              <div
                role="status"
                className="flex items-center gap-3 rounded-2xl border border-dashed border-border/70 bg-muted/20 p-5 text-sm text-muted-foreground"
              >
                <Loader2 size={20} className="shrink-0 animate-spin" aria-hidden />
                {t("activityApprovals.loading")}
              </div>
            ) : visibleRows.length === 0 ? (
              log.status !== "failed" && (
                <div className="flex items-center gap-3 rounded-2xl border border-dashed border-border/70 bg-muted/20 p-5 text-sm text-muted-foreground">
                  <History size={20} className="shrink-0" aria-hidden />
                  {t(
                    rows.length === 0 ? "auto.approvals.noHistory" : "activityApprovals.noMatches",
                  )}
                </div>
              )
            ) : (
              <ul className="min-w-0 space-y-3">
                {visibleRows.map(({ record, session }) => (
                  <ApprovalLogRow key={record.id} record={record} session={session} />
                ))}
              </ul>
            )}
            {log.more && log.status === "ready" && (
              <div className="mt-3 flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={log.loadingMore}
                  onClick={log.loadMore}
                >
                  {t("activityApprovals.loadMore")}
                </Button>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
