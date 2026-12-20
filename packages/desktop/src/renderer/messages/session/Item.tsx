import { GoalProgressView } from "../GoalProgressView";
import { BrowserActivity } from "./BrowserActivity";
import { browserStep, browserGroups } from "./browserGroups";
import React from "react";
import { Paperclip, ShieldQuestion, MessageCircleQuestion, Target, Archive } from "lucide-react";
import type { SessionItem, SessionItemOf, ToolArguments } from "@cjhyy/code-shell-core/session-v2";
import type { OptimisticInput } from "@cjhyy/code-shell-session-client";
import { AssistantMessageView } from "../AssistantMessageView";
import { ThinkingMessageView } from "../ThinkingMessageView";
import { CollapsibleContent } from "../CollapsibleContent";
import { StreamingMarkdown } from "../StreamingMarkdown";
import { useT } from "../../i18n/I18nProvider";
import { Arguments, Field } from "./Fields";
import { ToolCard, SubAgent } from "./Tools";
import { ItemPages, itemKey, useScope } from "./scope";

type Question = SessionItemOf<"question">;
type User = SessionItemOf<"userMessage">;
export type Children = ReadonlyMap<string, SessionItem[]>;

function Bubble({ children, label }: { children: React.ReactNode; label?: string }) {
  return (
    <div className="flex min-w-0 flex-col items-end px-4 py-1.5">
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
  const { t } = useT(),
    { identity, active, actions } = useScope();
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
      {item.attachments?.map((attachment) => {
        const { attachmentId, name, mime, size, width, height } = attachment;
        const label = (
          <span className="mt-1 flex flex-wrap items-center gap-2 rounded-md border bg-card px-2 py-1 text-xs">
            <Paperclip size={14} />
            {name}
            <span className="text-muted-foreground">
              {mime} · {size} B{width && height ? ` · ${width} × ${height}` : ""}
            </span>
          </span>
        );
        return actions.onAttachment && active() ? (
          <button
            type="button"
            key={attachmentId}
            onClick={() => {
              if (active()) actions.onAttachment?.({ ...identity, item, attachment });
            }}
          >
            {label}
          </button>
        ) : (
          <span key={attachmentId}>{label}</span>
        );
      })}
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
                      {typeof o.description === "string" && " · " + o.description}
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
        {approval && item.toolName}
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

function Goal({ item }: { item: SessionItemOf<"goal"> }) {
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
  if (item.progress === "approaching_limit" && actions.onExtendGoal && canExtend()) {
    return (
      <GoalProgressView
        sessionId={identity.sessionId}
        message={{
          kind: "goal_progress",
          id: item.itemId,
          goalId: item.goalId,
          status: item.progress,
          round: item.round ?? 0,
          turnsRemaining: item.turnsRemaining,
          stopBlocksRemaining: item.stopBlocksRemaining,
          nearest: item.nearest,
        }}
        onExtend={(opts) => {
          if (canExtend()) actions.onExtendGoal?.(opts);
        }}
      />
    );
  }
  const label = item.progress ?? item.event;
  const details = item.waitingForUserDetail ?? item.openQuestionDetail;
  return (
    <div className="mx-4 space-y-1 border-l-2 border-primary/40 py-1 pl-3 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-2 font-medium">
        <Target size={14} />
        {t(`sessionItems.${label}`)}
        {item.round !== undefined && " · " + item.round}
        {item.paused && t("sessionItems.paused")}
      </div>
      {(["objective", "gaps", "waitingForUser", "openQuestion"] as const).map((field) => {
        const value = item[field];
        return (
          value && (
            <Field key={field} item={item} field={field} value={value}>
              {(text) => <p className="whitespace-pre-wrap">{text}</p>}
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
      {item.turnsRemaining !== undefined && (
        <p>
          {t("sessionItems.remaining")} {item.turnsRemaining}
        </p>
      )}
      {item.stopBlocksRemaining !== undefined && (
        <p>
          {t("sessionItems.blocks")} {item.stopBlocksRemaining}
        </p>
      )}
      {item.waitingOnBackground && (
        <p>
          {t("sessionItems.activeWork")}{" "}
          {item.waitingOnBackground.tasks?.map((task) => task.label).join(" · ")}
        </p>
      )}
    </div>
  );
}

// Each live notification refreshes the view. Keep settled Markdown out of
// that hot path, including when another row in this turn is streaming.
const Prose = React.memo(function Prose({
  kind,
  id,
  sessionId,
  text,
  done,
  doneAt,
}: {
  kind: "agentMessage" | "reasoning";
  id: string;
  sessionId: string;
  text: string;
  done: boolean;
  doneAt?: number;
}) {
  return kind === "reasoning" ? (
    <ThinkingMessageView message={{ kind: "thinking", id, text, done }} />
  ) : (
    <AssistantMessageView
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
        {(row) => <Item item={row} childRows={childRows} />}
      </BrowserActivity>
    ) : (
      <Item key={itemKey(child)} item={child} childRows={childRows} />
    );
  });
}

function Body({ item, childRows }: { item: SessionItem; childRows: Children }) {
  const { t } = useT(),
    { identity } = useScope();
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
              kind={item.type}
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
      return <ToolCard item={item} />;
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
    case "todoList":
      return (
        <section className="rounded-lg border bg-card p-3 text-sm">
          <strong>{t("sessionItems.todo")}</strong>
          <ul>
            {item.tasks.map((task) => (
              <li key={task.id} className="flex gap-2">
                <span className="text-muted-foreground">{t(`sessionItems.${task.status}`)}</span>
                <span className={task.status === "completed" ? "line-through" : ""}>
                  {task.status === "in_progress" ? (task.activeForm ?? task.subject) : task.subject}
                </span>
              </li>
            ))}
          </ul>
          {item.tasksTruncated && t("sessionItems.partial")}
        </section>
      );
    case "approval":
    case "question":
      return <Decision item={item} />;
    case "goal":
      return <Goal item={item} />;
    case "contextCompaction":
      return (
        <aside className="mx-4 my-2 border-y py-2 text-xs text-muted-foreground">
          <div className="flex items-center gap-2">
            <Archive size={14} />
            {t(`sessionItems.${item.boundary}`)} {item.strategy}{" "}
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
          {item.notice === "memoryRecalled" && t("sessionItems.memoryRecalled") + " · "}
          <Field item={item} field="text" value={item.text}>
            {(text) => text}
          </Field>
        </div>
      );
  }
}
export function Item({ item, childRows }: { item: SessionItem; childRows: Children }) {
  if (
    item.type === "fileChange" &&
    item.scope === "turn" &&
    item.complete &&
    !item.files?.length &&
    !item.filesTruncated &&
    !item.omitted
  )
    return null;
  if (
    (item.type === "agentMessage" || item.type === "reasoning" || item.type === "notice") &&
    !item.text.text &&
    !item.text.truncated
  )
    return null;
  return (
    <div
      data-item-type={item.type}
      data-item-id={item.itemId}
      data-parent-id={item.parentItemId}
      data-state={item.status}
      className="min-w-0"
    >
      <Body item={item} childRows={childRows} />
    </div>
  );
}
