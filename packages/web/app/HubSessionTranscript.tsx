import React from "react";
import { BotBubble } from "./BotWorkspace.js";
import type { BotChat } from "../src/lib/botChats.js";
import { HubItemView, type HubItemContext } from "./HubItemView.js";
import type { HubSessionRow } from "./hub-session/rows.js";
import { useHubSessionText } from "./hub-session/text.js";
import type { HubSessionFeed } from "./hub-session/types.js";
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
          : t("missingReplies", { count })}
    </button>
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
  bot?: BotChat;
  /** The windowed rows of `hubSessionRows(feed)`. */
  rows: readonly HubSessionRow[];
  /** Workspace and conversation; any change remounts every row and drops late replies. */
  scope: string;
  web: boolean;
  onOpenFile?: (path: string) => void;
}) {
  const t = useHubSessionText();
  const context: HubItemContext = { feed, t, web, onOpenFile };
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
            if (bot)
              return (
                <BotBubble key={key} item={row.item} chat={bot}>
                  <HubItemView item={row.item} context={context} />
                </BotBubble>
              );
            return <HubItemView key={key} item={row.item} context={context} />;
          case "missing":
            return (
              <MissingReplies
                key={key}
                count={row.count}
                load={() => feed.expandTurn!(row.turnId)}
              />
            );
          case "turn":
            return (
              <div key={key} className={`msg ${row.turn.status === "failed" ? "error" : "info"}`}>
                {row.turn.status === "failed"
                  ? (row.turn.error?.text ?? t("turnFailed"))
                  : t("interrupted")}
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
