import React from "react";
import { stripSystemReminders } from "../src/lib/toolOutput.js";
import { browserHandoff, removesHistory } from "@cjhyy/code-shell-core/session-v2";
import type { LargeText, SessionItem, SessionItemOf } from "@cjhyy/code-shell-core/session-v2";
import { getApiProject } from "./api-context.js";
import {
  HubAttachmentError,
  readSessionAttachment,
  saveAttachment,
  sessionAttachmentUrl,
} from "./hub-session/attachment.js";
import { readHubField } from "./hub-session/range.js";
import type { HubSessionText } from "./hub-session/text.js";
import type { HubItemRange, HubSessionFeed } from "./hub-session/types.js";
import { MessageContent } from "./MessageContent.js";

type ToolItem = SessionItemOf<
  | "commandExecution"
  | "fileChange"
  | "fileRead"
  | "search"
  | "webSearch"
  | "mcpToolCall"
  | "toolCall"
>;
export interface HubItemContext {
  feed: HubSessionFeed;
  t: HubSessionText;
  web: boolean;
  onOpenFile?: (path: string) => void;
}

/** Mounted per Session generation: an unmounted reader drops its late reply. */
function useAlive() {
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return alive;
}

/** A field cut to the index limit; the full text is read by its item address only. */
function LargeTextView({
  value,
  item,
  field,
  path,
  expandable = !!value.truncated,
  context: { feed, t },
  children,
}: {
  value: LargeText;
  item: SessionItem;
  field: HubItemRange["field"];
  path?: string;
  expandable?: boolean;
  context: HubItemContext;
  children: (text: string, complete: boolean) => React.ReactNode;
}) {
  const alive = useAlive();
  const [state, setState] = React.useState<
    | { status: "idle" | "loading" | "failed" | "archived" | "withheld" | "missing" }
    | {
        status: "ok";
        text: string;
      }
  >({ status: "idle" });
  const read = feed.readRange;
  const load = () => {
    if (!read) return;
    setState({ status: "loading" });
    readHubField(read, item, field, path).then(
      (result) => alive.current && setState(result),
      () => alive.current && setState({ status: "failed" }),
    );
  };
  return (
    <>
      {children(
        state.status === "ok" ? state.text : value.text,
        state.status === "ok" || !value.truncated,
      )}
      {expandable && read && state.status !== "ok" && (
        <button
          type="button"
          className="library-button hub-item-full"
          disabled={state.status === "loading"}
          onClick={load}
        >
          {state.status === "loading" ? t("loadingFull") : t("showFull")}
        </button>
      )}
      {state.status === "failed" && <p role="alert">{t("readFailed")}</p>}
      {(state.status === "archived" ||
        state.status === "withheld" ||
        state.status === "missing") && <p className="hub-item-note">{t(state.status)}</p>}
    </>
  );
}

function AttachmentButton({
  feed,
  item,
  attachment,
  t,
}: {
  feed: HubSessionFeed;
  item: SessionItemOf<"userMessage">;
  attachment: NonNullable<SessionItemOf<"userMessage">["attachments"]>[number];
  t: HubSessionText;
}) {
  const [error, setError] = React.useState<string>();
  const [busy, setBusy] = React.useState(false);
  const flight = React.useRef<AbortController | undefined>(undefined);
  React.useEffect(() => () => flight.current?.abort(), []);
  const url = sessionAttachmentUrl(
    {
      hostId: feed.hostId,
      sessionId: feed.sessionId,
      turnId: item.turnId,
      itemId: item.itemId,
      attachmentId: attachment.attachmentId,
    },
    getApiProject(),
  );
  if (!url) return <span className="attachment">📎 {attachment.name}</span>;
  const open = async () => {
    flight.current?.abort();
    const controller = new AbortController();
    flight.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const blob = await readSessionAttachment(url, controller.signal);
      if (!controller.signal.aborted) saveAttachment(blob, attachment.name);
    } catch (cause) {
      if (controller.signal.aborted) return;
      const status = cause instanceof HubAttachmentError ? cause.status : 0;
      setError(
        status === 401 || status === 403
          ? t("attachmentDenied")
          : status === 404 || status === 410
            ? t("attachmentUnavailable")
            : status
              ? t("attachmentFailed", { status })
              : t("readFailed"),
      );
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return (
    <>
      <button
        type="button"
        className="attachment attachment-open"
        aria-busy={busy || undefined}
        onClick={() => void open()}
      >
        📎 {attachment.name}
      </button>
      {error && (
        <span role="alert" className="attachment-error">
          {error}
        </span>
      )}
    </>
  );
}

function UserMessage({
  item,
  context,
}: {
  item: SessionItemOf<"userMessage">;
  context: HubItemContext;
}) {
  return (
    <div className="msg user" data-turn={item.turnId}>
      {item.steer && <span className="hub-item-label">{context.t("steer")}</span>}
      <LargeTextView
        key={item.text.truncated ? item.updatedOrdinal : undefined}
        value={item.text}
        item={item}
        field="text"
        context={context}
      >
        {(text) => <span>{text}</span>}
      </LargeTextView>
      {item.attachments?.map((attachment) => (
        <AttachmentButton
          key={attachment.attachmentId}
          feed={context.feed}
          item={item}
          attachment={attachment}
          t={context.t}
        />
      ))}
    </div>
  );
}

function AgentMessage({
  item,
  context,
}: {
  item: SessionItemOf<"agentMessage">;
  context: HubItemContext;
}) {
  const streaming = item.status === "inProgress";
  return (
    <div
      className="msg assistant"
      role="group"
      aria-label={context.t("assistantReply")}
      data-turn={item.turnId}
    >
      <LargeTextView
        key={item.text.truncated ? item.updatedOrdinal : undefined}
        value={item.text}
        item={item}
        field="text"
        context={context}
      >
        {(text, complete) => (
          <MessageContent
            text={text}
            streaming={streaming}
            showCopy={!streaming && complete}
            onOpenFile={context.onOpenFile}
          />
        )}
      </LargeTextView>
    </div>
  );
}

const pre = (text: string) => <pre className="hub-item-pre">{text}</pre>;

function toolTitle(item: ToolItem): string {
  if (item.type === "commandExecution" && item.command) return item.command.text.split("\n")[0]!;
  if (item.type === "mcpToolCall" && item.server)
    return `${item.server} · ${item.toolName ?? item.type}`;
  return item.toolName ?? item.type;
}

function ToolBody({ item, context }: { item: ToolItem; context: HubItemContext }) {
  const { t } = context;
  return (
    <div className="hub-item-body">
      {item.type === "commandExecution" && item.command && (
        <LargeTextView value={item.command} item={item} field="command" context={context}>
          {pre}
        </LargeTextView>
      )}
      {item.type === "commandExecution" && item.exitCode !== undefined && (
        <p className="hub-item-meta">{t("exitCode", { code: item.exitCode })}</p>
      )}
      {item.type === "commandExecution" && item.signal && (
        <p className="hub-item-meta">{item.signal}</p>
      )}
      {item.type === "fileChange" &&
        item.files?.map((file) => (
          <div className="hub-item-file" key={file.path}>
            <span>{file.path}</span>
            {file.status && <span className="hub-item-meta">{file.status}</span>}
            {file.added !== undefined && <span className="hub-item-added">+{file.added}</span>}
            {file.removed !== undefined && (
              <span className="hub-item-removed">-{file.removed}</span>
            )}
            {(file.diff || file.diffDeferred) && (
              <LargeTextView
                value={file.diff ?? { text: "" }}
                expandable={!!file.diff?.truncated || !!file.diffDeferred}
                item={item}
                field="diff"
                path={file.path}
                context={context}
              >
                {(text) => (text ? pre(text) : null)}
              </LargeTextView>
            )}
          </div>
        ))}
      {item.args &&
        ("value" in item.args ? (
          pre(JSON.stringify(item.args.value, null, 2))
        ) : (
          <LargeTextView
            value={{ text: item.args.preview, truncated: true, totalLength: item.args.totalLength }}
            item={item}
            field="args"
            context={context}
          >
            {pre}
          </LargeTextView>
        ))}
      {item.summary && <p className="hub-item-meta">{item.summary}</p>}
      {item.result && (
        <LargeTextView value={item.result} item={item} field="result" context={context}>
          {(text) => pre(stripSystemReminders(text))}
        </LargeTextView>
      )}
      {item.error && (
        <LargeTextView value={item.error} item={item} field="error" context={context}>
          {(text) => <pre className="hub-item-pre hub-item-error">{text}</pre>}
        </LargeTextView>
      )}
      {item.withheld && <p className="hub-item-note">{t("withheld")}</p>}
    </div>
  );
}

function ToolCard({ item, context }: { item: ToolItem; context: HubItemContext }) {
  const alive = useAlive();
  const { feed, t } = context;
  const [detail, setDetail] = React.useState<{
    item?: ToolItem;
    status?: "loading" | "failed" | "missing";
  }>({});
  const shown = detail.item ?? item;
  const failed = shown.status === "failed" || shown.isError === true;
  const handoff = browserHandoff(item);
  const read = feed.readItems;
  const loadDetail = () => {
    if (!read) return;
    setDetail({ status: "loading" });
    read({ turnId: item.turnId, itemIds: [item.itemId] }).then(
      ({ data, missing }) => {
        if (!alive.current) return;
        const found = data.find(
          (value) => value.turnId === item.turnId && value.itemId === item.itemId,
        );
        if (found && found.type === item.type) setDetail({ item: found as ToolItem });
        else setDetail({ status: missing.includes(item.itemId) ? "missing" : "failed" });
      },
      () => alive.current && setDetail({ status: "failed" }),
    );
  };
  // Only the computer shows the page, so this is where it stands and nothing to press.
  if (handoff)
    return (
      <section
        className="msg tool message-tool-card"
        aria-label={t("handoff")}
        data-browser-handoff={handoff.state}
        data-turn={item.turnId}
      >
        <strong>{t(`handoff-${handoff.reason}`)}</strong> · {t(`handoff-${handoff.state}`)}
      </section>
    );
  return (
    <div className={`msg tool${failed ? " tool-error" : ""}`} data-turn={item.turnId}>
      <details
        className="message-tool-card hub-item-tool"
        data-type={item.type}
        open={failed || undefined}
      >
        <summary>
          <span className="message-tool-indicator" aria-hidden="true">
            {shown.status === "inProgress" ? "…" : failed ? "!" : "✓"}
          </span>
          <span className="message-tool-name">{toolTitle(shown)}</span>
        </summary>
        <ToolBody key={detail.item ? "detail" : "preview"} item={shown} context={context} />
        {read && !detail.item && (
          <button
            type="button"
            className="library-button hub-item-detail"
            disabled={detail.status === "loading"}
            onClick={loadDetail}
          >
            {detail.status === "loading" ? t("loadingFull") : t("details")}
          </button>
        )}
        {detail.status === "failed" && <p role="alert">{t("readFailed")}</p>}
        {detail.status === "missing" && <p className="hub-item-note">{t("missing")}</p>}
      </details>
    </div>
  );
}

function SubAgent({ item, context }: { item: SessionItemOf<"subAgent">; context: HubItemContext }) {
  const preview = (item.error?.text || item.result?.text || item.lastActivity || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  const body = (
    <>
      <span className="subagent-row-title">
        ↳ {item.name ?? item.agentType ?? item.description}
      </span>
      <span className="subagent-row-meta">
        {[item.status, item.cli, item.childCount ? String(item.childCount) : ""]
          .filter(Boolean)
          .join(" · ")}
      </span>
      <span className="subagent-row-preview">{item.description}</span>
      {preview ? <span className="subagent-row-preview">{preview}</span> : null}
    </>
  );
  const [children, setChildren] = React.useState<SessionItem[]>();
  const [next, setNext] = React.useState<string>();
  const [busy, setBusy] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const list = context.feed.listChildren;
  async function load(cursor?: string) {
    if (busy || !list) return;
    setBusy(true);
    setFailed(false);
    try {
      const page = await list(item.itemId, cursor);
      setChildren((prev) => (cursor ? [...(prev ?? []), ...page.data] : page.data));
      setNext(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  if (!context.feed.openSubAgent && list)
    return (
      <div>
        <button
          className="subagent-row"
          type="button"
          aria-expanded={!!children}
          disabled={busy}
          onClick={() => (children ? setChildren(undefined) : void load())}
        >
          {body}
        </button>
        {children?.map((child) => (
          <HubItemView key={child.itemId} item={child} context={context} />
        ))}
        {busy && <p>{context.t("loadingFull")}</p>}
        {failed && <p role="alert">{context.t("failedUnknown")}</p>}
        {children && next && (
          <button type="button" disabled={busy} onClick={() => void load(next)}>
            {context.t("loadMore")}
          </button>
        )}
      </div>
    );
  const open = context.feed.openSubAgent;
  return open ? (
    <button
      type="button"
      className="subagent-row"
      aria-label={`${context.t("openSubAgent")} ${item.name ?? item.description}`}
      onClick={() => open(item)}
    >
      {body}
    </button>
  ) : (
    <div className="subagent-row">{body}</div>
  );
}

export function HubItemView({ item, context }: { item: SessionItem; context: HubItemContext }) {
  const { t } = context;
  switch (item.type) {
    case "userMessage":
      return <UserMessage item={item} context={context} />;
    case "agentMessage":
      return <AgentMessage item={item} context={context} />;
    case "reasoning":
      return (
        <div className="msg assistant" data-turn={item.turnId}>
          <details className="message-reasoning">
            <summary>{t("reasoning")}</summary>
            <LargeTextView value={item.text} item={item} field="text" context={context}>
              {(text) => <div className="message-reasoning-body">{text}</div>}
            </LargeTextView>
          </details>
        </div>
      );
    case "commandExecution":
    case "fileChange":
    case "fileRead":
    case "search":
    case "webSearch":
    case "mcpToolCall":
    case "toolCall":
      return <ToolCard item={item} context={context} />;
    case "subAgent":
      return <SubAgent item={item} context={context} />;
    case "todoList":
      return (
        <div className="msg tool" data-turn={item.turnId}>
          <ul className="hub-item-todo">
            {item.tasks.map((task) => (
              <li key={task.id} data-status={task.status}>
                {task.status === "completed" ? "✓" : task.status === "in_progress" ? "…" : "○"}{" "}
                {task.subject}
              </li>
            ))}
          </ul>
        </div>
      );
    case "question":
      return (
        <div className="msg tool" data-turn={item.turnId}>
          <div className="hub-item-body">
            <p className="hub-item-meta">
              {[item.toolName, item.outcome ?? item.status].filter(Boolean).join(" · ")}
            </p>
            {item.args && "value" in item.args && pre(JSON.stringify(item.args.value, null, 2))}
            {item.answer && (
              <LargeTextView
                value={item.answer}
                expandable={false}
                item={item}
                field="text"
                context={context}
              >
                {(text) => <p>{`${t("answered")}: ${text}`}</p>}
              </LargeTextView>
            )}
          </div>
        </div>
      );
    case "approval":
      return (
        <div className="msg tool" data-turn={item.turnId}>
          <div className="hub-item-body">
            <p className="hub-item-meta">
              {[
                item.toolName,
                item.risk,
                item.decision ? t(item.decision) : item.status,
                item.decidedBy?.kind === "user" && t(item.decidedBy.surface),
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            <LargeTextView value={item.action} item={item} field="action" context={context}>
              {pre}
            </LargeTextView>
          </div>
        </div>
      );
    case "goal":
      return (
        <div className="msg info" data-turn={item.turnId}>
          {t("goal")} · {item.event}
          {item.objective ? `: ${item.objective.text}` : ""}
        </div>
      );
    case "contextCompaction":
      return (
        <div className="msg info" data-turn={item.turnId}>
          {item.boundary === "transfer"
            ? t("transfer")
            : t(removesHistory(item.strategy) ? "removed" : "compaction")}
        </div>
      );
    case "notice":
      return (
        <div className={`msg ${item.level === "error" ? "error" : "info"}`} data-turn={item.turnId}>
          <LargeTextView value={item.text} item={item} field="text" context={context}>
            {(text) => <span>{text}</span>}
          </LargeTextView>
        </div>
      );
  }
}
