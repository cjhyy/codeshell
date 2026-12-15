import React, { useId, useState } from "react";
import {
  CheckCircle2,
  CircleSlash,
  FolderOpen,
  MessageCircleQuestion,
  XCircle,
} from "lucide-react";
import type { ApprovalLogRecord, ApprovalLogResult } from "../../shared/approval-log";
import type { TFunction } from "../i18n/I18nProvider";
import type { TranslationKey } from "../i18n/dict";
import { useT } from "../i18n/I18nProvider";
import { OPEN_NOTIFICATION_SESSION_EVENT } from "../app/notificationSessionNavigation";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { imChannelName, type ApprovalLogSessionView } from "./approvalLogView";

const RESULT: Record<
  ApprovalLogResult,
  { label: TranslationKey; icon: typeof CheckCircle2; tone: string }
> = {
  approved: {
    label: "auto.approvals.approved",
    icon: CheckCircle2,
    tone: "bg-status-ok/10 text-status-ok",
  },
  denied: {
    label: "auto.approvals.denied",
    icon: XCircle,
    tone: "bg-status-err/10 text-status-err",
  },
  answered: {
    label: "activityApprovals.answered",
    icon: MessageCircleQuestion,
    tone: "bg-primary/10 text-primary",
  },
  skipped: {
    label: "activityApprovals.skipped",
    icon: CircleSlash,
    tone: "bg-muted text-muted-foreground",
  },
};
const RUNTIME = { claude: "Claude Code", codex: "Codex" } as const;
const SCOPE: Record<NonNullable<ApprovalLogRecord["scope"]>, TranslationKey> = {
  session: "activityApprovals.scopeSession",
  project: "activityApprovals.scopeProject",
};
const PATH_SCOPE: Record<NonNullable<ApprovalLogRecord["pathScope"]>, TranslationKey> = {
  file: "activityApprovals.pathFile",
  dir: "activityApprovals.pathDir",
  tool: "activityApprovals.pathTool",
};
/** The Host's marker for a question the model asked; never a tool a person would recognise. */
const QUESTION_TOOL = "__ask_user__";
const LONG_SUMMARY = 200;

/** Where the person decided, as the row names it. */
export function approvalLogSource(record: ApprovalLogRecord, t: TFunction): string {
  const { via } = record;
  if (via.kind === "phone")
    return via.device
      ? t("activityApprovals.viaPhoneNamed", { device: via.device })
      : t("activityApprovals.viaPhone");
  if (via.kind === "im") {
    const channel = imChannelName(via.channel);
    return channel ? t("activityApprovals.viaImNamed", { channel }) : t("activityApprovals.viaIm");
  }
  return t("activityApprovals.viaDesktop");
}

/** The tool as the row names it; empty when the Host never saw the request's details. */
export function approvalLogTool(record: ApprovalLogRecord, t: TFunction): string {
  if (record.toolName === QUESTION_TOOL) return t("activityApprovals.modelQuestion");
  return record.toolName;
}

/** The session line's own words, also searched by the page. */
export function approvalLogSessionText(
  session: ApprovalLogSessionView | undefined,
  t: TFunction,
): string[] {
  if (!session) return [];
  if (session.kind === "found")
    return [
      session.title || t("activityApprovals.untitledSession"),
      session.projectLabel ?? (session.projectId ? "" : t("activityApprovals.noProject")),
    ].filter(Boolean);
  if (session.kind === "folder") return [session.name];
  return [t("activityApprovals.sessionMissing")];
}

export function ApprovalLogRow({
  record,
  session,
}: {
  record: ApprovalLogRecord;
  session: ApprovalLogSessionView | undefined;
}) {
  const { t, lang } = useT();
  const summaryId = useId();
  const [expanded, setExpanded] = useState(false);
  const result = RESULT[record.result];
  const ResultIcon = result.icon;
  const tool = approvalLogTool(record, t);
  // A summary falls back to the tool's name; it says nothing the tool name does not.
  const summary = record.summary && record.summary !== record.toolName ? record.summary : "";
  const long = summary.length > LONG_SUMMARY || summary.split("\n").length > 3;
  const date = new Date(record.at);
  const hasTime = Number.isFinite(date.getTime());
  const scope = record.scope
    ? [t(SCOPE[record.scope]), ...(record.pathScope ? [t(PATH_SCOPE[record.pathScope])] : [])].join(
        " · ",
      )
    : undefined;
  const words = record.result === "answered" ? record.answer : record.reason;
  const wordsLabel = t(
    record.result === "answered" ? "activityApprovals.answer" : "auto.approvals.reason",
  );

  return (
    <li
      data-approval-record={record.id}
      className="min-w-0 space-y-3 rounded-2xl border border-border/70 bg-card p-4"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 basis-52 flex-wrap items-center gap-2">
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-1 text-xs font-medium",
              result.tone,
            )}
          >
            <ResultIcon size={13} aria-hidden />
            {t(result.label)}
          </span>
          {tool ? (
            <span className="min-w-0 break-words font-mono text-xs font-medium [overflow-wrap:anywhere]">
              {tool}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">
              {t("activityApprovals.unknownDetails")}
            </span>
          )}
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {approvalLogSource(record, t)}
          </span>
          {record.runtime && (
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
              {RUNTIME[record.runtime]}
            </span>
          )}
          {record.legacy && (
            <span className="rounded-full border border-dashed border-border px-2 py-0.5 text-xs text-muted-foreground">
              {t("activityApprovals.legacy")}
            </span>
          )}
        </div>
        <time
          dateTime={hasTime ? date.toISOString() : undefined}
          className="text-xs tabular-nums text-muted-foreground"
        >
          {hasTime
            ? date.toLocaleString(lang === "zh" ? "zh-CN" : "en-US", {
                dateStyle: "medium",
                timeStyle: "short",
              })
            : t("activityApprovals.unknownTime")}
        </time>
      </div>

      {summary && (
        <div className="min-w-0">
          <pre
            id={summaryId}
            tabIndex={0}
            aria-label={t("auto.approvals.request")}
            className={cn(
              "m-0 whitespace-pre-wrap break-words rounded-xl bg-muted/40 p-3 font-mono text-xs leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [overflow-wrap:anywhere]",
              long && !expanded && "line-clamp-3",
            )}
          >
            {summary}
          </pre>
          {long && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="mt-1 h-7 px-2 text-xs"
              aria-expanded={expanded}
              aria-controls={summaryId}
              onClick={() => setExpanded((value) => !value)}
            >
              {t(expanded ? "activityApprovals.collapse" : "activityApprovals.expand")}
            </Button>
          )}
        </div>
      )}

      {words && (
        <div>
          <p className="mb-1 text-xs font-medium text-muted-foreground">{wordsLabel}</p>
          {/* Scrolls when long: focusable, as the summary is, so a keyboard reaches the rest. */}
          <p
            tabIndex={0}
            aria-label={wordsLabel}
            className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md text-sm leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [overflow-wrap:anywhere]"
          >
            {words}
          </p>
        </div>
      )}

      {(scope || session) && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
          {scope && (
            <span>
              {t("activityApprovals.remembered")}
              <span className="text-foreground">{scope}</span>
            </span>
          )}
          {session && <SessionLine session={session} />}
        </div>
      )}
    </li>
  );
}

export function SessionLine({
  session,
  pending = false,
}: {
  session: ApprovalLogSessionView;
  /** A live request: its session exists, this window just does not list it. */
  pending?: boolean;
}) {
  const { t } = useT();
  if (session.kind === "missing")
    return (
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {t(pending ? "activityApprovals.sessionUnlisted" : "activityApprovals.sessionMissing")}{" "}
        <span className="font-mono" title={session.sessionId}>
          {session.shortId}
        </span>
      </span>
    );
  if (session.kind === "folder")
    return (
      <span
        className="inline-flex min-w-0 items-center gap-1 [overflow-wrap:anywhere]"
        title={session.path}
      >
        <FolderOpen size={13} aria-label={t("activityApprovals.workingFolder")} />
        <span className="text-foreground">{session.name}</span>
        <span className="font-mono" title={session.sessionId}>
          {session.shortId}
        </span>
      </span>
    );
  const project = session.projectId ? session.projectLabel : t("activityApprovals.noProject");
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {t("activityApprovals.session")}
        <span className="text-foreground">
          {session.title || t("activityApprovals.untitledSession")}
        </span>
        {project && <> · {project}</>}
      </span>
      {session.archived ? (
        <span>{t("activityApprovals.archivedSession")}</span>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="link"
          className="h-auto p-0 text-xs"
          onClick={() =>
            window.dispatchEvent(
              new CustomEvent(OPEN_NOTIFICATION_SESSION_EVENT, {
                detail: { sessionId: session.sessionId },
              }),
            )
          }
        >
          {t("activityApprovals.openSession")}
        </Button>
      )}
    </span>
  );
}
