import { GoalProgressView } from "../GoalProgressView";
import { BrowserActivity } from "./BrowserActivity";
import { browserStep, browserGroups } from "./browserGroups";
import React from "react";
import {
  ListTodo,
  ShieldCheck,
  ShieldQuestion,
  MessageCircleQuestion,
  Target,
  Archive,
  ChevronRight,
  CirclePause,
  CirclePlay,
} from "lucide-react";
import { removesHistory } from "@cjhyy/code-shell-core/browser/session";
import type { SessionItem, SessionItemOf, ToolArguments } from "@cjhyy/code-shell-core/session-v2";
import type { OptimisticInput } from "@cjhyy/code-shell-session-client";
import { AssistantMessageView } from "../AssistantMessageView";
import { ThinkingMessageView } from "../ThinkingMessageView";
import { CollapsibleContent } from "../CollapsibleContent";
import { StreamingMarkdown } from "../StreamingMarkdown";
import { useT } from "../../i18n/I18nProvider";
import { Arguments, Field } from "./Fields";
import { UserAttachmentView } from "./UserAttachment";
import { ToolCard, SubAgent } from "./Tools";
import { Disclosure, ItemPages, itemKey, useScope } from "./scope";
import { BotChatContext } from "../../digital-humans/botChatContext";
import { TeamAvatar } from "../../digital-humans/TeamAvatar";
import { TeamActor } from "./TeamExchange";

type Question = SessionItemOf<"question">;
type User = SessionItemOf<"userMessage">;
export type Children = ReadonlyMap<string, SessionItem[]>;

function Bubble({ children, label }: { children: React.ReactNode; label?: string }) {
  const { t } = useT();
  return (
    <div
      data-chat-input-bubble={t("digitalHumans.bot.me")}
      className="flex min-w-0 flex-col items-end px-4 py-1.5"
    >
      {label && <span className="mb-1 px-1 text-xs text-muted-foreground">{label}</span>}
      <div className="min-w-0 max-w-[80%] whitespace-pre-wrap rounded-2xl rounded-br-md border border-primary/5 bg-primary/[0.07] px-4 py-2.5 text-sm [overflow-wrap:anywhere]">
        {children}
      </div>
    </div>
  );
}
export function Optimistic({
  entry,
  onRetry,
}: {
  entry: OptimisticInput;
  onRetry?: (id: string) => void;
}) {
  const { t } = useT();
  const { task, text, attachments } = entry.input;
  const body =
    typeof entry.input.displayText === "string"
      ? entry.input.displayText
      : typeof task === "string"
        ? task
        : typeof text === "string"
          ? text
          : "";
  const status =
    entry.status === "accepted" ? "accepted" : entry.status === "sending" ? "sending" : "unknown";
  return (
    <div data-optimistic={entry.status} data-input-id={entry.clientMessageId}>
      <Bubble label={entry.status === "unsent" ? undefined : t(`sessionItems.${status}`)}>
        {body}
        {Array.isArray(attachments) &&
          attachments.map((file, i) =>
            file &&
            typeof file === "object" &&
            !Array.isArray(file) &&
            (typeof file.name === "string" || typeof file.originalName === "string") ? (
              <p key={i}>{String(file.name ?? file.originalName)}</p>
            ) : null,
          )}
      </Bubble>
      {entry.status === "unsent" && (
        <div
          className="flex items-center justify-end gap-2 px-4 text-xs text-destructive"
          role="status"
        >
          <span
            aria-hidden
            className="rounded-full bg-destructive px-1.5 font-bold text-destructive-foreground"
          >
            !
          </span>
          {t("sessionItems.unsent")}
          <button
            type="button"
            disabled={!onRetry}
            className="rounded px-2 py-1 underline focus-visible:ring-2 disabled:opacity-60"
            onClick={() => onRetry?.(entry.clientMessageId)}
          >
            {t("sessionItems.resend")}
          </button>
        </div>
      )}
    </div>
  );
}
function UserBody({ item }: { item: User }) {
  const { t } = useT();
  if (
    !item.text.text &&
    !item.text.truncated &&
    !item.attachments?.length &&
    !item.attachmentsUnavailable
  )
    return null;
  return (
    <Bubble
      label={
        item.steer
          ? t("sessionItems.steer")
          : item.withinRun
            ? t("sessionItems.withinRun")
            : undefined
      }
    >
      <Field item={item} field="text" value={item.text}>
        {(text) => <CollapsibleContent>{text}</CollapsibleContent>}
      </Field>
      {!!item.attachments?.length && (
        <div className="mt-1 flex flex-wrap items-start gap-2">
          {item.attachments.map((attachment) => (
            <UserAttachmentView key={attachment.attachmentId} item={item} attachment={attachment} />
          ))}
        </div>
      )}
      {item.attachmentsUnavailable && <p className="text-xs">{t("sessionItems.noAttachment")}</p>}
    </Bubble>
  );
}

function Prompt({ item, args }: { item: Question; args?: ToolArguments }) {
  if (!args || !("value" in args)) return <Arguments item={item} args={args} />;
  const { value } = args;
  const prompts = Array.isArray(value.questions) ? value.questions : [value];
  if (
    !prompts.length ||
    !prompts.every(
      (p) => p && typeof p === "object" && !Array.isArray(p) && typeof p.question === "string",
    )
  )
    return <Arguments item={item} args={args} />;
  return (
    <>
      {prompts.map((p, index) => {
        if (!p || typeof p !== "object" || Array.isArray(p) || typeof p.question !== "string")
          return null;
        return (
          <div key={index}>
            {typeof p.header === "string" && <strong>{p.header}</strong>}
            <p>{p.question}</p>
            {Array.isArray(p.options) && (
              <ul className="list-disc pl-5 text-xs">
                {p.options.map((o, k) => {
                  if (typeof o === "string") return <li key={k}>{o}</li>;
                  if (
                    !o ||
                    typeof o !== "object" ||
                    Array.isArray(o) ||
                    typeof o.label !== "string"
                  )
                    return null;
                  return (
                    <li key={k}>
                      {o.label}
                      {typeof o.description === "string" && o.description && " · " + o.description}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </>
  );
}

function Decision({ item }: { item: Question | SessionItemOf<"approval"> }) {
  const { view, active, identity, actions, replies } = useScope(),
    { t } = useT();
  const approval = item.type === "approval";
  const answered =
    !approval && item.answeredBy && replies.has(JSON.stringify([item.itemId, item.answeredBy]));
  const action = approval ? actions.onApproval : actions.onQuestion;
  const waiter = active() && view.action(item);
  function review() {
    const request = active() && view.action(item);
    if (!request || request !== waiter) return;
    if (item.type === "approval") actions.onApproval?.({ ...identity, item, request });
    else actions.onQuestion?.({ ...identity, item, request });
  }
  const decision = approval ? item.decision : item.outcome;
  const Icon = approval ? ShieldQuestion : MessageCircleQuestion;
  return (
    <section className="mx-4 space-y-2 whitespace-pre-wrap rounded-xl border bg-card p-3 text-sm [overflow-wrap:anywhere]">
      <header className="flex flex-wrap items-center gap-2 font-medium">
        <Icon size={16} />
        {t(approval ? "sessionItems.approval" : "sessionItems.question")}
        {approval && item.toolName && <span>{item.toolName}</span>}
        {approval && item.risk && <span className="text-xs">{t(`sessionItems.${item.risk}`)}</span>}
        <span className="ml-auto text-xs text-muted-foreground">
          {decision
            ? t(`sessionItems.${decision}`)
            : waiter
              ? t("sessionItems.waiting")
              : t("sessionItems.record")}
        </span>
      </header>
      {approval ? (
        <>
          <Field item={item} field="action" value={item.action}>
            {(text) => <p>{text}</p>}
          </Field>
          {item.decidedBy && (
            <small>
              {item.decidedBy.kind === "user" ? item.decidedBy.surface : item.decidedBy.kind}
            </small>
          )}
        </>
      ) : (
        <>
          <Prompt item={item} args={item.args} />
          {item.answer && (!answered || (item.answer.truncated && !item.answerMatchesText)) && (
            <Field item={item} field="answer" value={item.answer}>
              {(text) => <p className="rounded-lg bg-muted p-2">{text}</p>}
            </Field>
          )}
        </>
      )}
      {waiter && action && (
        <button
          type="button"
          data-approval={approval ? item.itemId : undefined}
          data-question={!approval ? item.itemId : undefined}
          className="rounded-lg bg-primary px-3 py-1 text-primary-foreground focus-visible:ring-2"
          onClick={review}
        >
          {t(approval ? "sessionItems.decide" : "sessionItems.answer")}
        </button>
      )}
    </section>
  );
}

type GoalItem = SessionItemOf<"goal">;
/** One more round without a question or a wait: routine progress of the run. */
export function goalRound(item: SessionItem): item is GoalItem {
  return (
    item.type === "goal" &&
    item.progress === "not_met" &&
    !item.waitingForUser &&
    !item.openQuestion &&
    !item.waitingOnBackground
  );
}
/**
 * What a recorded goal change did. The record only says "updated", so compare
 * it with the goal's previous record. When that one is not loaded, name the
 * resulting state instead of claiming that the text was edited.
 */
function goalChange(item: GoalItem, items: readonly SessionItem[]) {
  if (item.event !== "updated") return item.event;
  const state = item.paused ? "goalPaused" : "goalResumed";
  for (let i = items.indexOf(item) - 1; i >= 0; i--) {
    const before = items[i]!;
    if (before.type !== "goal" || before.goalId !== item.goalId || !before.objective) continue;
    return before.objective.text === item.objective?.text &&
      before.objective.totalLength === item.objective?.totalLength
      ? state
      : "updated";
  }
  return item.paused ? state : "goalActive";
}

const goalFrame =
  "w-fit max-w-full rounded-lg border border-border/60 bg-card px-2.5 py-1 text-xs text-muted-foreground [overflow-wrap:anywhere]";

/** One line per goal change; the objective stays one click away. */
function GoalChange({ item, items }: { item: GoalItem; items: readonly SessionItem[] }) {
  const { t } = useT();
  const change = goalChange(item, items);
  const Icon =
    change === "goalPaused" ? CirclePause : change === "goalResumed" ? CirclePlay : Target;
  // Pausing or resuming changes nothing in the text, so it is not repeated.
  const objective =
    change === "goalPaused" || change === "goalResumed" ? undefined : item.objective;
  const heading = (
    <>
      <Icon size={12} className="shrink-0" />
      <span className="shrink-0" data-goal-change="">
        {t(`sessionItems.${change}`)}
        {item.paused && change !== "goalPaused" && " · " + t("sessionItems.paused")}
      </span>
    </>
  );
  if (!objective)
    return (
      <div className="px-4 py-1">
        <div className={goalFrame + " flex items-center gap-1.5"}>{heading}</div>
      </div>
    );
  return (
    <div className="px-4 py-1">
      <details className={goalFrame + " group/goal"}>
        <summary className="flex min-w-0 cursor-pointer list-none items-center gap-1.5 rounded-sm hover:text-foreground">
          {heading}
          <span className="min-w-0 truncate group-open/goal:hidden">— {objective.text}</span>
          <ChevronRight
            size={12}
            className="shrink-0 transition-transform group-open/goal:rotate-90"
          />
        </summary>
        <div className="mt-1 pl-[18px]">
          <Field item={item} field="objective" value={objective}>
            {(text) => <p className="whitespace-pre-wrap text-foreground/80">{text}</p>}
          </Field>
        </div>
      </details>
    </div>
  );
}

function Goal({ item }: { item: GoalItem }) {
  const { t } = useT();
  const { actions, active, view, identity } = useScope();
  function canExtend() {
    if (!active() || item.parentItemId || !item.goalId || item.revision === undefined) return false;
    const state = view.state;
    const goal = state.status?.activeGoal;
    return (
      !!goal &&
      !goal.paused &&
      goal.goalId === item.goalId &&
      goal.revision === item.revision &&
      state.status?.runState === "running" &&
      state.turns.at(-1)?.turnId === item.turnId &&
      state.items.some((i) => i.itemId === item.itemId)
    );
  }
  const { visibleItems, turns } = view.state;
  const asked = item.waitingForUser ?? item.openQuestion;
  const { progress } = item;
  if (progress && !asked) {
    // A wait lasts until the next turn starts.
    const next = turns[turns.findIndex((turn) => turn.turnId === item.turnId) + 1];
    const row = (gaps?: string) => (
      <GoalProgressView
        sessionId={identity.sessionId}
        message={{
          kind: "goal_progress",
          id: item.itemId,
          goalId: item.goalId,
          status: progress,
          round: item.round ?? 0,
          gaps,
          waiting: item.waitingOnBackground,
          waitEndedAtMs: next?.startedAt,
          turnsRemaining: item.turnsRemaining,
          stopBlocksRemaining: item.stopBlocksRemaining,
          nearest: item.nearest,
        }}
        onExtend={
          actions.onExtendGoal && canExtend()
            ? (opts) => {
                if (!canExtend()) return Promise.reject(Error("Goal changed"));
                return actions.onExtendGoal?.(opts);
              }
            : undefined
        }
      />
    );
    return item.gaps ? (
      <Field item={item} field="gaps" value={item.gaps}>
        {row}
      </Field>
    ) : (
      row()
    );
  }
  if (!asked) return <GoalChange item={item} items={visibleItems} />;
  const details = item.waitingForUserDetail ?? item.openQuestionDetail;
  // An answered question leaves one line in the transcript; its text and
  // options stay one click away.
  const later = visibleItems.slice(visibleItems.indexOf(item) + 1);
  const closed = later.some((i) => i.type === "userMessage" || i.type === "goal");
  const Shell = closed ? "details" : "div";
  const Heading = closed ? "summary" : "div";
  return (
    <Shell className="px-4 py-1 text-xs text-muted-foreground [overflow-wrap:anywhere] [&>:not(:first-child)]:mt-1 [&>:not(:first-child)]:pl-[18px]">
      <Heading
        className={
          "flex min-w-0 items-center gap-1.5" +
          (closed ? " cursor-pointer list-none rounded-sm hover:text-foreground" : "")
        }
      >
        <MessageCircleQuestion size={12} className="shrink-0" />
        <span className="shrink-0" data-goal-round="">
          {t(closed ? "msg.goal.askedUser" : "msg.goal.waitingUser", { count: item.round ?? 0 })}
          {item.paused && " · " + t("sessionItems.paused")}
        </span>
        {closed && <span className="min-w-0 truncate">— {asked.text}</span>}
      </Heading>
      {(["objective", "gaps", "waitingForUser", "openQuestion"] as const).map((field) => {
        const value = item[field];
        return (
          value && (
            <Field key={field} item={item} field={field} value={value}>
              {(text) => (
                <CollapsibleContent maxHeight={96}>
                  <p className="whitespace-pre-wrap text-foreground/80">{text}</p>
                </CollapsibleContent>
              )}
            </Field>
          )
        );
      })}
      {details?.questions?.map((q) => (
        <div key={q.id}>
          {q.header} {q.question}
          <ul className="list-disc pl-4 text-xs">
            {q.options.map((o, i) => (
              <li key={i}>
                {o.label} {o.description}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </Shell>
  );
}

// Each live notification refreshes the view. Keep settled Markdown out of
// that hot path, including when another row in this turn is streaming.
const Prose = React.memo(function Prose({
  kind,
  actor,
  id,
  sessionId,
  text,
  done,
  doneAt,
}: {
  kind: "agentMessage" | "reasoning" | "narration";
  actor?: import("../../../shared/digital-human-team-briefing").TeamMemberSlot;
  id: string;
  sessionId: string;
  text: string;
  done: boolean;
  doneAt?: number;
}) {
  const bot = React.useContext(BotChatContext);
  return kind === "reasoning" ? (
    <ThinkingMessageView message={{ kind: "thinking", id, text, done }} />
  ) : kind === "narration" ? (
    <div
      className="cs-process-narration text-sm"
      data-message-kind="assistant"
      data-message-state={done ? "done" : "streaming"}
    >
      <StreamingMarkdown text={text} done={done} sessionId={sessionId} />
    </div>
  ) : (
    <AssistantMessageView
      author={
        actor ? (
          <TeamActor actor={actor} />
        ) : bot && bot.sessionId === sessionId ? (
          <>
            <TeamAvatar
              tone={bot.tone}
              {...bot.portrait}
              id={bot.id}
              label={bot.label}
              className="size-7 rounded-[9px] text-[11px] shadow-none"
            />
            <strong className="min-w-0 truncate text-[13px] font-medium">{bot.label}</strong>
          </>
        ) : undefined
      }
      sessionId={sessionId}
      message={{ kind: "assistant", id, text, done, doneAt }}
    />
  );
});

export function ChildItems({ rows, childRows }: { rows: SessionItem[]; childRows: Children }) {
  return browserGroups(rows).map((group) => {
    const child = group[0]!;
    return browserStep(child) ? (
      <BrowserActivity key={itemKey(child)} items={group}>
        {(row) => <Item nested item={row} childRows={childRows} />}
      </BrowserActivity>
    ) : (
      <Item nested key={itemKey(child)} item={child} childRows={childRows} />
    );
  });
}

type RowProps = {
  item: SessionItem;
  childRows: Children;
  nested?: boolean;
  /** The turn is still running. */
  live?: boolean;
};
function Body({ item, childRows, nested, live }: RowProps) {
  const { t } = useT(),
    { identity, actions } = useScope();
  const id = itemKey(item),
    done = item.status !== "inProgress";
  switch (item.type) {
    case "userMessage":
      return <UserBody item={item} />;
    case "agentMessage":
    case "reasoning":
      return (
        <Field item={item} field="text" value={item.text}>
          {(text) => (
            <Prose
              actor={actions.team?.roster.find((member) => member.sessionId === identity.sessionId)}
              kind={nested && item.type === "agentMessage" ? "narration" : item.type}
              id={id}
              sessionId={identity.sessionId}
              text={text}
              done={done}
              doneAt={item.completedAt}
            />
          )}
        </Field>
      );
    case "commandExecution":
    case "fileRead":
    case "search":
    case "webSearch":
    case "fileChange":
    case "mcpToolCall":
    case "toolCall":
      return <ToolCard item={item} nested={nested} />;
    case "subAgent": {
      const children = childRows.get(JSON.stringify([item.turnId, item.itemId])) ?? [];
      return (
        <SubAgent item={item}>
          <ChildItems rows={children} childRows={childRows} />
          {item.childCount > children.length && (
            <ItemPages turnId={item.turnId} parentItemId={item.itemId} />
          )}
        </SubAgent>
      );
    }
    case "todoList": {
      const done = item.tasks.filter((task) => task.status === "completed").length;
      return (
        <Disclosure
          kind="todoList"
          // Inside an agent's card the reader already opened it.
          initial={live || nested}
          label={
            <>
              <ListTodo size={14} className="shrink-0 text-muted-foreground" />
              <span className="font-medium">{t("sessionItems.todo")}</span>
              <span className="tabular-nums text-muted-foreground">
                {done}/{item.tasks.length}
              </span>
            </>
          }
        >
          <ul className="space-y-1">
            {item.tasks.map((task) => (
              <li key={task.id} className="flex gap-2">
                <span className="shrink-0 text-muted-foreground">
                  {t(`sessionItems.${task.status}`)}
                </span>
                <span className={task.status === "completed" ? "line-through" : ""}>
                  {task.status === "in_progress" ? (task.activeForm ?? task.subject) : task.subject}
                </span>
              </li>
            ))}
          </ul>
          {item.tasksTruncated && t("sessionItems.partial")}
        </Disclosure>
      );
    }
    case "approval":
      if (nested && item.decision === "approved")
        return (
          <p
            data-approval-granted={item.itemId}
            className="flex min-h-7 items-center gap-2 px-3 text-xs text-muted-foreground"
          >
            <ShieldCheck size={12} className="shrink-0" />
            <span className="min-w-0 truncate">
              {[t("sessionItems.approved"), item.toolName, item.action?.text]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </p>
        );
      return <Decision item={item} />;
    case "question":
      return <Decision item={item} />;
    case "goal":
      return <Goal item={item} />;
    case "contextCompaction":
      return (
        <aside className="mx-4 my-2 border-y py-2 text-xs text-muted-foreground">
          <div className="flex items-center gap-2">
            <Archive size={14} />
            {t(`sessionItems.${removesHistory(item.strategy) ? "removed" : item.boundary}`)}{" "}
            {item.strategy}{" "}
            {item.before !== undefined &&
              item.after !== undefined &&
              `${item.before} → ${item.after}`}
          </div>
          {item.transferSummary && (
            <Field item={item} field="transferSummary" value={item.transferSummary}>
              {(text) => <StreamingMarkdown text={text} done />}
            </Field>
          )}
        </aside>
      );
    case "notice":
      return (
        <div
          role={item.level === "error" ? "alert" : "note"}
          className={
            "mx-4 whitespace-pre-wrap rounded-md border p-2 text-sm [overflow-wrap:anywhere] " +
            (item.level === "error" ? "text-destructive" : "text-muted-foreground")
          }
        >
          <Field item={item} field="text" value={item.text}>
            {(text) => text}
          </Field>
        </div>
      );
  }
}
/** An item with nothing to draw. It must not leave an empty frame behind. */
export function blank(item: SessionItem): boolean {
  // The MemoryRead row beside it already names the memory.
  if (item.type === "notice" && item.notice === "memoryRecalled") return true;
  if (item.type === "todoList") return !item.tasks.length;
  if (item.type === "fileChange")
    return (
      item.scope === "turn" &&
      item.complete === true &&
      !item.files?.length &&
      !item.filesTruncated &&
      !item.omitted
    );
  return (
    (item.type === "agentMessage" || item.type === "reasoning" || item.type === "notice") &&
    !item.text.text.trim() &&
    !item.text.truncated
  );
}
// Cards without a margin of their own line up with the surrounding messages.
const cards = new Set<SessionItem["type"]>([
  "commandExecution",
  "fileRead",
  "search",
  "webSearch",
  "fileChange",
  "mcpToolCall",
  "toolCall",
  "subAgent",
  "todoList",
]);
/** `nested` rows sit inside a process card, a subagent or a browser task. */
export function Item({ item, childRows, nested, live }: RowProps) {
  if (blank(item)) return null;
  return (
    <div
      data-item-type={item.type}
      data-item-id={item.itemId}
      data-parent-id={item.parentItemId}
      data-state={item.status}
      className={
        "min-w-0" +
        (nested ? (item.type === "goal" ? " -mx-4" : "") : cards.has(item.type) ? " px-4" : "")
      }
    >
      <Body item={item} childRows={childRows} nested={nested} live={live} />
    </div>
  );
}
