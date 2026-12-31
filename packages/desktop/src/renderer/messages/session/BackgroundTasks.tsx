import React, { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { SessionState } from "@cjhyy/code-shell-session-client";
import { useAnchoredLayoutChange } from "../../chat/TranscriptScrollContext";
import { useT } from "../../i18n/I18nProvider";
import { backgroundTasks, unlistedTasks } from "./background";
import { teamExchange } from "./teamReceipts";
import { duration } from "./Fields";
import { BackgroundDetail, hasBackgroundDetail } from "./BackgroundDetail";
import { Disclosure, itemKey, useScope } from "./scope";
import { exitedNonzero, OpenAgent, Work, WorkLabel } from "./Tools";

/** A finished row states its own duration; a running one counts here. */
function Running({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const time = duration(now - since);
  return <>{time ?? "0s"}</>;
}

// One choice for every Session: a folded list keeps its counts in view.
const FOLDED = "codeshell.backgroundTasks.folded";
function useFolded(): [boolean, () => void] {
  const [folded, set] = useState(() => {
    try {
      return localStorage.getItem(FOLDED) === "1";
    } catch {
      return false;
    }
  });
  return [
    folded,
    () => {
      set(!folded);
      try {
        localStorage.setItem(FOLDED, folded ? "0" : "1");
      } catch {
        // The choice still holds while this list is shown.
      }
    },
  ];
}

/** The background work of the latest request, always the last rows of the Session. */
export function BackgroundTasks({ state }: { state: SessionState }) {
  const { t } = useT();
  const { active, actions, identity } = useScope();
  const [folded, toggle] = useFolded();
  const anchor = useAnchoredLayoutChange();
  // A completed team reply has its own expandable row on the lead's turn.
  // Keep live work, unrecognized receipts and all other background tasks.
  const team = actions.team?.leadSessionId === identity.sessionId ? actions.team : undefined;
  const items = backgroundTasks(state).filter((item) => !team || !teamExchange(item, team)?.report);
  const unlisted = active() ? unlistedTasks(state, items) : [];
  if (!items.length && !unlisted.length) return null;
  const extra = unlisted.reduce((sum, { count }) => sum + count, 0);
  const running = items.filter((item) => item.status === "inProgress").length + extra;
  const cancelled = items.filter((item) => item.cancelled).length;
  const exited = items.filter(exitedNonzero).length;
  const failed =
    items.filter((item) => item.status === "failed" && !item.cancelled).length - exited;
  const done = items.length + extra - running - exited - failed - cancelled;
  return (
    <section
      aria-label={t("sessionItems.tasks.title")}
      data-background-tasks=""
      className="min-w-0 px-4 text-xs text-muted-foreground"
    >
      <div className="rounded-lg border border-border/60 bg-card p-1">
        <p role="status">
          <button
            type="button"
            aria-expanded={!folded}
            data-background-toggle=""
            className="flex min-h-8 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/60"
            onClick={(event) => anchor(event.currentTarget, toggle)}
          >
            <ChevronRight
              aria-hidden
              size={12}
              className={"shrink-0" + (folded ? "" : " rotate-90")}
            />
            <span className="min-w-0">
              <span className="font-medium text-foreground">{t("sessionItems.tasks.title")}</span>
              {running > 0 && " · " + t("sessionItems.tasks.running", { count: running })}
              {done > 0 && " · " + t("sessionItems.tasks.done", { count: done })}
              {exited > 0 && " · " + t("sessionItems.tasks.exited", { count: exited })}
              {failed > 0 && " · " + t("sessionItems.tasks.failed", { count: failed })}
              {cancelled > 0 && " · " + t("sessionItems.tasks.cancelled", { count: cancelled })}
            </span>
          </button>
        </p>
        {!folded &&
          items.map((item) => (
            <Disclosure
              key={itemKey(item)}
              kind="backgroundTask"
              tone="row"
              empty={!hasBackgroundDetail(item)}
              action={item.type === "subAgent" && <OpenAgent item={item} />}
              foot={<Work item={item} listed />}
              label={
                <WorkLabel
                  item={item}
                  elapsed={
                    item.status === "inProgress" && !!item.startedAt ? (
                      <Running since={item.startedAt} />
                    ) : undefined
                  }
                />
              }
            >
              <BackgroundDetail item={item} />
            </Disclosure>
          ))}
        {!folded && unlisted.length > 0 && (
          <p className="flex gap-2 px-2 py-1">
            {unlisted.map(({ kind, count }) => (
              <span key={kind}>{t(`sessionItems.tasks.${kind}`, { count })}</span>
            ))}
          </p>
        )}
      </div>
    </section>
  );
}
