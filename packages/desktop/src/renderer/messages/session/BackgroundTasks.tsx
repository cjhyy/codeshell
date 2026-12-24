import React, { useEffect, useState } from "react";
import type { SessionState } from "@cjhyy/code-shell-session-client";
import { useT } from "../../i18n/I18nProvider";
import { backgroundTasks, unlistedTasks } from "./background";
import { duration, Output } from "./Fields";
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

/** The background work of the latest request, always the last rows of the Session. */
export function BackgroundTasks({ state }: { state: SessionState }) {
  const { t } = useT();
  const { active } = useScope();
  const items = backgroundTasks(state);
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
        <p role="status" className="px-2 py-1.5">
          <span className="font-medium text-foreground">{t("sessionItems.tasks.title")}</span>
          {running > 0 && " · " + t("sessionItems.tasks.running", { count: running })}
          {done > 0 && " · " + t("sessionItems.tasks.done", { count: done })}
          {exited > 0 && " · " + t("sessionItems.tasks.exited", { count: exited })}
          {failed > 0 && " · " + t("sessionItems.tasks.failed", { count: failed })}
          {cancelled > 0 && " · " + t("sessionItems.tasks.cancelled", { count: cancelled })}
        </p>
        {items.map((item) => (
          <Disclosure
            key={itemKey(item)}
            kind="backgroundTask"
            tone="row"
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
            <Output item={item} field="result" value={item.result} />
            <Output item={item} field="error" value={item.error} />
          </Disclosure>
        ))}
        {unlisted.length > 0 && (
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
