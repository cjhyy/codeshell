import React from "react";
import { BotBubble } from "./BotWorkspace.js";
import type { BotTranscript } from "../src/lib/botChats.js";
import { HubItemView, type HubItemContext } from "./HubItemView.js";
import { stepsLine, turnLine } from "../src/session/client.js";
import type { HubSessionRow } from "./hub-session/rows.js";
import { useHubSessionText } from "./hub-session/text.js";
import type { HubSessionFeed } from "./hub-session/types.js";
import { HubSources } from "./HubSources.js";
import { SessionLoadingState } from "./SessionLoadingState.js";

function MissingReplies({ count, load }: { count: number; load: () => Promise<void> }) {
  const t = useHubSessionText();
  const [state, setState] = React.useState<"idle" | "loading" | "failed">("idle");
  return (
    <button
      type="button"
      className="library-button"
      disabled={state === "loading"}
      onClick={() => {
        setState("loading");
        // Success replaces this row with the replies themselves.
        load().then(
          () => setState("idle"),
          () => setState("failed"),
        );
      }}
    >
      {state === "loading"
        ? t("loadingFull")
        : state === "failed"
          ? t("readFailed")
          : count
            ? t("missingReplies", { count })
            : t("wholeTurn")}
    </button>
  );
}

/**
 * One folded group. Opening it changes nothing but itself; steps that were
 * never read are asked for then, and closing it keeps what has been read.
 */
function Steps({
  row,
  open,
  toggle,
  context,
}: {
  row: Extract<HubSessionRow, { kind: "steps" }>;
  open: boolean;
  toggle: () => void;
  context: HubItemContext;
}) {
  const { t, feed } = context;
  const { part, turnId } = row;
  const id = React.useId();
  const [state, setState] = React.useState<"idle" | "loading" | "failed">("idle");
  const load = () => {
    if (!part.partial || !feed.expandTurn || state === "loading") return;
    setState("loading");
    feed.expandTurn(turnId).then(
      () => setState("idle"),
      () => setState("failed"),
    );
  };
  return (
    <div className="msg tool hub-steps" data-turn={turnId} data-steps={part.count}>
      <button
        type="button"
        className="hub-steps-line"
        aria-expanded={open}
        aria-controls={id}
        data-failed={part.failed || undefined}
        onClick={() => {
          if (!open) load();
          toggle();
        }}
      >
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span>{stepsLine(part, t)}</span>
      </button>
      <div id={id} hidden={!open} className="hub-steps-items">
        {open &&
          part.items.map((item) => <HubItemView key={item.itemId} item={item} context={context} />)}
        {open && state === "loading" && <p>{t("loadingFull")}</p>}
        {open && state !== "loading" && part.partial && feed.expandTurn && (
          <button type="button" className="library-button" onClick={load}>
            {t(state === "failed" ? "readFailed" : "wholeTurn")}
          </button>
        )}
      </div>
    </div>
  );
}

function Changes({
  row: { turn, item },
  open,
  toggle,
  context,
}: {
  row: Extract<HubSessionRow, { kind: "changes" }>;
  open: boolean;
  toggle: () => void;
  context: HubItemContext;
}) {
  const { t, feed } = context;
  const id = React.useId();
  const { count, added, removed, names } = turn.stats.changedFiles!;
  const [failed, setFailed] = React.useState(false);
  return (
    <div className="msg tool hub-steps" data-turn={turn.turnId}>
      <button
        type="button"
        className="hub-steps-line"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setFailed(false);
          if (!open && !item) feed.expandTurn?.(turn.turnId).catch(() => setFailed(true));
          toggle();
        }}
      >
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span>
          {t("changedFiles", { count })}
          {(added !== undefined || removed !== undefined) && ` · +${added ?? 0} −${removed ?? 0}`}
        </span>
      </button>
      <div id={id} hidden={!open} className="hub-steps-items">
        {open && !item && names.map((name) => <p key={name}>{name}</p>)}
        {open && item && <HubItemView item={item} context={context} />}
        {open && failed && <p role="alert">{t("readFailed")}</p>}
      </div>
    </div>
  );
}

/** Renders the controlled v3 feed as given; it keeps no history of its own. */
export function HubSessionTranscript({
  feed,
  bot,
  rows,
  scope,
  web,
  onOpenFile,
}: {
  feed: HubSessionFeed;
  bot?: BotTranscript;
  /** The windowed rows of `hubSessionRows(feed)`. */
  rows: readonly HubSessionRow[];
  /** Workspace and conversation; any change remounts every row and drops late replies. */
  scope: string;
  web: boolean;
  onOpenFile?: (path: string) => void;
}) {
  const t = useHubSessionText();
  const context: HubItemContext = { feed, t, web, onOpenFile };
  // Opened groups by row id: a row that scrolls out of the window stays open.
  const [opened, setOpened] = React.useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string, turnId: string) => {
    const next = new Set(opened);
    if (!next.delete(id)) next.add(id);
    setOpened(next);
    const inTurn = rows.filter(
      (row) =>
        (row.kind === "steps" && row.turnId === turnId) ||
        (row.kind === "changes" && row.turn.turnId === turnId),
    );
    if (!inTurn.some((row) => next.has(`${generation}:${row.id}`)))
      void feed.collapseTurn?.(turnId).catch(() => {});
  };
  const generation = JSON.stringify([scope, feed.hostId, feed.sessionId, feed.generation]);
  return (
    <>
      {feed.phase === "loading" && (
        <SessionLoadingState label={t("loading")} retained={!!rows.length} />
      )}
      {feed.phase === "failed" && (
        <div className="msg error" role="alert" key={`${generation}:failed`}>
          <span>{feed.error ? t("failed", { error: feed.error }) : t("failedUnknown")}</span>
          {feed.retry && (
            <button type="button" className="library-button" onClick={feed.retry}>
              {t("retry")}
            </button>
          )}
        </div>
      )}
      {feed.phase === "unpublished" && (
        <div className="msg info" key={`${generation}:unpublished`}>
          {t("unpublished")}
        </div>
      )}
      {rows.map((row) => {
        const key = `${generation}:${row.id}`;
        switch (row.kind) {
          case "item":
            if (row.incoming)
              return (
                <React.Fragment key={key}>
                  <small className="incoming-task">{t("incomingTask")}</small>
                  <HubItemView item={row.item} context={context} />
                </React.Fragment>
              );
            if (bot)
              return (
                <BotBubble key={key} item={row.item} entry={row.team} chat={bot}>
                  <HubItemView item={row.item} context={context} />
                </BotBubble>
              );
            return <HubItemView key={key} item={row.item} context={context} />;
          case "steps":
          case "changes": {
            if (bot?.activityHidden) return null;
            const View = row.kind === "steps" ? Steps : Changes;
            return (
              <View
                key={key}
                row={row as never}
                open={opened.has(key)}
                toggle={() => toggle(key, row.kind === "steps" ? row.turnId : row.turn.turnId)}
                context={context}
              />
            );
          }
          case "missing":
            return (
              <MissingReplies
                key={key}
                count={row.count}
                load={() => feed.expandTurn!(row.turnId)}
              />
            );
          case "sources":
            return <HubSources key={key} turnId={row.turnId} sources={row.sources} t={t} />;
          case "turn":
            return (
              <div key={key} className={`msg ${row.turn.status === "failed" ? "error" : "info"}`}>
                {row.turn.status === "failed"
                  ? (row.turn.error?.text ?? t("turnFailed"))
                  : t("interrupted")}
              </div>
            );
          case "status":
            if (bot)
              return row.state === "interrupted" ? (
                <div key={key} className="msg info">
                  {t("interrupted")}
                </div>
              ) : null;
            return (
              <div key={key} className="msg info turn-line" data-turn-model={row.turn.model?.id}>
                {turnLine(row.turn, row.state, t)}
              </div>
            );
          case "input":
            return (
              <div
                key={key}
                className="msg user pending"
                data-client-message-id={row.input.clientMessageId}
              >
                <span>{row.input.text}</span>
                {row.input.attachmentNames?.map((name, index) => (
                  <span className="attachment" key={index}>
                    📎 {name}
                  </span>
                ))}
                {row.input.status !== "accepted" && (
                  <small className="hub-item-note">
                    {row.input.status === "sending"
                      ? t("sending")
                      : row.input.status === "unsent"
                        ? t("unsent")
                        : t("unconfirmed")}
                  </small>
                )}
              </div>
            );
        }
      })}
    </>
  );
}
