import React, { useState } from "react";
import {
  ArrowDownRight,
  ArrowRight,
  ArrowUpLeft,
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ListTree,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useT } from "../../i18n";
import { useAnchoredLayoutChange } from "../../chat/TranscriptScrollContext";
import { useCopyFeedback } from "../../ui/useCopyFeedback";
import { useToast } from "../../ui/ToastProvider";
import { Markdown } from "../../Markdown";
import { TeamAvatar } from "../../digital-humans/TeamAvatar";
import { useTeamChat } from "../../digital-humans/teamChat";
import { Field } from "./Fields";
import {
  teamMessagePreview,
  type TeamActor as Actor,
  type TeamDispatch,
  type TeamEntry,
} from "@cjhyy/code-shell-session-client";

const icon =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

export function TeamActor({ actor }: { actor: Actor }) {
  const chat = useTeamChat();
  const { t } = useT();
  const lead = chat?.lead.sessionId === actor.sessionId;
  return (
    <>
      <TeamAvatar
        id={actor.profileName}
        label={actor.label}
        className="size-7 rounded-[10px] text-[11px] shadow-none"
      />
      <strong className="min-w-0 truncate text-[13px] font-semibold" title={actor.label}>
        {actor.label}
      </strong>
      {lead && (
        <span className="shrink-0 rounded-md bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
          {t("digitalHumans.chat.coordinator")}
        </span>
      )}
    </>
  );
}

function MemberLink({ actor }: { actor: Actor }) {
  const chat = useTeamChat();
  const { t } = useT();
  const title = t("digitalHumans.chat.preview", { name: actor.label });
  const content = <TeamActor actor={actor} />;
  const { sessionId } = actor;
  if (!sessionId || !chat?.active.lead || !chat.members.some((m) => m.sessionId === sessionId))
    return content;
  const selected = typeof chat.page === "object" && chat.page.sessionId === sessionId;
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-expanded={selected}
      data-team-preview={sessionId}
      onClick={() => chat.show({ sessionId })}
      className={cn(
        "inline-flex min-w-0 items-center gap-2 rounded-lg text-left hover:text-primary focus-visible:ring-2 focus-visible:ring-ring",
        selected && "text-primary",
      )}
    >
      {content}
      <ChevronRight size={12} className="-ml-1 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}

/** Give long assignments and reports a readable first paragraph. Expanding
 * uses the chat's scroll anchor. Huge fields keep the existing range reader. */
function MessageText({ text, report = false }: { text: string; report?: boolean }) {
  const { t } = useT();
  const anchor = useAnchoredLayoutChange();
  const [full, setFull] = useState(false);
  const head = teamMessagePreview(text, report);
  const preview = !full && head;
  return (
    <>
      {report && !preview ? (
        <div className="[&_p:first-child]:mt-0 [&_p:last-child]:mb-0">
          <Markdown text={text} />
        </div>
      ) : (
        <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{preview || text}</div>
      )}
      {head && (
        <button
          type="button"
          data-team-expand=""
          aria-expanded={full}
          className="mt-1 inline-flex items-center gap-1 rounded text-xs font-medium text-primary hover:underline"
          onClick={(e) => anchor(e.currentTarget, () => setFull(!full))}
        >
          {t(full ? "digitalHumans.chat.collapse" : "digitalHumans.chat.expand")}
          <ChevronDown size={12} className={full ? "rotate-180" : ""} aria-hidden />
        </button>
      )}
    </>
  );
}

function ReportActions({ actor, text }: { actor: Actor; text?: string }) {
  const chat = useTeamChat();
  const { t } = useT();
  const toast = useToast();
  const { copy, copied } = useCopyFeedback(text);
  const mention = t("digitalHumans.chat.mention", { name: actor.label });
  const { sessionId } = actor;
  const label = t(copied ? "msg.assistant.copied" : "digitalHumans.chat.copyReport");
  return (
    <>
      {chat?.canMention && sessionId && (
        <button
          type="button"
          aria-label={mention}
          title={mention}
          className={icon}
          onClick={() => chat.mention(sessionId)}
        >
          <AtSign size={14} aria-hidden />
        </button>
      )}
      {text && (
        <button
          type="button"
          aria-label={label}
          title={label}
          className={icon}
          onClick={async () => {
            if (!(await copy(text))) toast({ message: t("msg.copyFailed"), variant: "error" });
          }}
        >
          {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
        </button>
      )}
    </>
  );
}

function ExchangeStatus({ entry }: { entry: TeamEntry }) {
  const { t } = useT();
  const { paired, status, messageId } = entry;
  const target = entry.kind === "dispatch" ? entry.target : undefined;
  if (!status) return null;
  const name = target?.label ?? entry.sender.label;
  const label = t(`digitalHumans.chat.${status}`);
  const color = cn(
    "shrink-0 text-[11px] text-muted-foreground",
    status === "failed" && "font-medium text-destructive",
    (status === "queued" ||
      status === "awaitingLead" ||
      status === "denied" ||
      status === "cancelled") &&
      "text-status-warn",
    status === "responded" && "text-status-ok",
  );
  if (!paired || !messageId) return <span className={color}>{label}</span>;
  const title = t(target ? "digitalHumans.chat.jumpReport" : "digitalHumans.chat.jumpTask", {
    name,
  });
  const Icon = target ? ArrowDownRight : ArrowUpLeft;
  return (
    <button
      type="button"
      title={title}
      aria-label={label + " · " + title}
      data-team-jump={target ? "report" : "task"}
      className={cn(
        color,
        "inline-flex h-6 items-center gap-0.5 rounded-md px-1 hover:bg-muted hover:text-primary focus-visible:ring-2 focus-visible:ring-ring",
      )}
      onClick={(e) => {
        const feed = e.currentTarget.closest("[data-session-feed]");
        // Scope the lookup to this transcript, independent of other watches/windows.
        const anchor = `${messageId}-${target ? "report" : "task"}`;
        const row = Array.from(
          feed?.querySelectorAll<HTMLElement>("[data-team-anchor]") ?? [],
        ).find((one) => one.getAttribute("data-team-anchor") === anchor);
        row?.focus({ preventScroll: true });
        row?.scrollIntoView({ block: "center", inline: "nearest" });
      }}
    >
      {label}
      <Icon aria-hidden size={12} />
    </button>
  );
}

export function TeamExchange({ entry, children }: { entry: TeamEntry; children: React.ReactNode }) {
  const { t } = useT();
  const [expanded, setExpanded] = useState(false);
  const anchor = useAnchoredLayoutChange();
  if (useTeamChat()?.activityHidden) return null;
  const { sender, status, body } = entry;
  const report = entry.kind === "report" ? entry.item : undefined;
  const failed = status === "failed";
  const cancelled = status === "cancelled";
  const label = t("digitalHumans.chat.details");
  const field = report?.error && !cancelled ? "error" : "result";
  const value = report?.[field];
  const reportField = value?.text || value?.truncated ? value : undefined;
  return (
    <section
      className="min-w-0 rounded-xl px-4 py-1.5 outline-none focus:bg-primary/5 focus:ring-1 focus:ring-inset focus:ring-primary/40"
      data-team-exchange={status ?? "plain"}
      data-team-anchor={entry.paired && `${entry.messageId}-${report ? "report" : "task"}`}
      tabIndex={entry.paired ? -1 : undefined}
    >
      <div className="flex min-w-0 items-center gap-1.5 text-xs">
        {entry.kind === "dispatch" ? (
          <>
            <span
              className="max-w-[27%] truncate font-medium text-muted-foreground"
              title={sender.label}
            >
              {sender.label}
            </span>
            <ArrowRight size={13} className="shrink-0 text-muted-foreground" aria-hidden />
            <span className="sr-only">{t("digitalHumans.chat.assignment")}</span>
            {entry.target && <MemberLink actor={entry.target} />}
          </>
        ) : (
          <MemberLink actor={sender} />
        )}
        <ExchangeStatus entry={entry} />
        <div className="ml-auto inline-flex shrink-0 items-center">
          {report && !cancelled && (
            <ReportActions actor={sender} text={reportField?.truncated ? undefined : body} />
          )}
          <button
            type="button"
            title={label}
            aria-label={label}
            aria-expanded={expanded}
            onClick={(e) => anchor(e.currentTarget, () => setExpanded(!expanded))}
            className={cn(icon, expanded && "bg-muted text-primary")}
          >
            <ListTree size={14} aria-hidden />
          </button>
        </div>
      </div>
      {entry.kind === "dispatch" ? (
        <Assignment entry={entry} />
      ) : (
        <div
          data-team-bubble=""
          className={cn(
            "ml-9 mt-1 w-fit max-w-[calc(100%-2.25rem)] rounded-xl rounded-tl-sm bg-muted/60 px-3 py-2 text-sm leading-6",
            failed && "bg-destructive/5 text-destructive",
            cancelled && "text-muted-foreground",
          )}
        >
          {cancelled && reportField && (
            <p data-team-interrupted="" className="mb-1 text-xs font-medium text-status-warn">
              {t("digitalHumans.chat.beforeStop")}
            </p>
          )}
          {reportField ? (
            <Field item={entry.item} field={field} value={reportField}>
              {(text) => (
                <MessageText key={text.slice(0, 64)} text={text} report={!failed && !cancelled} />
              )}
            </Field>
          ) : (
            t(
              cancelled
                ? "digitalHumans.chat.cancelledReport"
                : failed
                  ? "digitalHumans.chat.runFailed"
                  : "digitalHumans.chat.emptyReport",
            )
          )}
        </div>
      )}
      {expanded && <div className="mt-2">{children}</div>}
    </section>
  );
}

function Assignment({ entry }: { entry: TeamDispatch }) {
  const { t } = useT();
  const { body, handoff, detail, outcome, item, status } = entry;
  const failed = status === "failed";
  return (
    <div className="mt-1 border-l-2 border-border/80 pl-3 text-[13px] leading-[1.65] text-muted-foreground">
      <MessageText text={body} />
      {handoff && (
        <details data-team-handoff="" className="mt-1 min-w-0 break-words">
          <summary className="cursor-pointer text-xs font-medium text-primary">
            {t("digitalHumans.chat.handoff")}
          </summary>
          <MessageText text={handoff} />
        </details>
      )}
      {detail && (
        <p
          data-team-detail={detail}
          className={cn("mt-1 text-xs", failed ? "text-destructive" : "text-status-warn")}
        >
          {t(`digitalHumans.chat.${detail}`)}
        </p>
      )}
      {outcome && item[outcome] && (
        <div data-team-outcome="" className="mt-1">
          <Field item={item} field={outcome} value={item[outcome]}>
            {(text) => <MessageText key={text.slice(0, 64)} text={text} />}
          </Field>
        </div>
      )}
    </div>
  );
}
