import { BrowserActivity } from "./BrowserActivity";
import { browserStep, browserGroups } from "./browserGroups";
import React, { useId, useState } from "react";
import { ChevronRight, CornerDownLeft, LoaderCircle } from "lucide-react";
import type { SessionItem, SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import { formatTok } from "../../chat/ContextRing";
import { useAnchoredLayoutChange } from "../../chat/TranscriptScrollContext";
import { useT } from "../../i18n/I18nProvider";
import { blank, goalRound, Item, type Children } from "./Item";
import { duration, span } from "./Fields";
import { Disclosure, ItemPages, itemKey, TurnPages, useScope, type PageRoute } from "./scope";
import { TeamExchange } from "./TeamExchange";
import { teamExchange } from "./teamReceipts";
import { toolTitle } from "./Tools";

function background(item: SessionItem) {
  return (
    ("background" in item && item.background) ||
    (item.type === "fileChange" && item.scope === "work")
  );
}
function operation(item: SessionItem) {
  if (background(item) || browserStep(item)) return;
  switch (item.type) {
    case "commandExecution":
    case "fileRead":
    case "search":
    case "webSearch":
    case "toolCall":
    case "mcpToolCall":
      return item;
    case "fileChange":
      return item.scope === "tool" ? item : undefined;
  }
}
// Finished side records a collapsed process absorbs: notices and completed
// background work. Errors and still-running work stay in the stream.
function aside(item: SessionItem) {
  if (item.type === "notice") return item.level !== "error";
  return item.type !== "fileChange" && item.type !== "subAgent" && background(item)
    ? item.status !== "inProgress"
    : false;
}
/** An approval the user gave. The call it allowed tells the rest of the story. */
function granted(item: SessionItem) {
  return item.type === "approval" && item.decision === "approved";
}
function tool(item: SessionItem) {
  return !!operation(item) || (aside(item) && item.type !== "notice");
}
function elapsed(turn: SessionTurn, items: SessionItem[]) {
  if (turn.durationMs !== undefined) return duration(turn.durationMs);
  let start = Infinity,
    end = 0;
  // Execution can refresh an earlier turn after a later run has started.
  const timed = items.filter(
    (i) => !background(i) && !(i.type === "fileChange" && i.scope === "turn"),
  );
  for (const row of [turn, ...timed]) {
    if (row.startedAt && row.startedAt > 0) start = Math.min(start, row.startedAt);
    if (row.completedAt && row.completedAt > 0) end = Math.max(end, row.completedAt);
  }
  return duration(span({ startedAt: start, completedAt: end }));
}

// A round can be recorded twice, first bare and then with what is missing.
function withoutRepeatedRounds(items: SessionItem[]) {
  const rows: SessionItem[] = [];
  for (const item of items) {
    const last = rows[rows.length - 1];
    if (
      last &&
      goalRound(item) &&
      goalRound(last) &&
      last.goalId === item.goalId &&
      last.round === item.round
    ) {
      if (item.gaps || !last.gaps) rows[rows.length - 1] = item;
    } else rows.push(item);
  }
  return rows;
}

export function Turn({
  turn,
  items: all,
  childRows,
}: {
  turn: SessionTurn;
  items: SessionItem[];
  childRows: Children;
}) {
  const { t } = useT(),
    anchor = useAnchoredLayoutChange(),
    id = useId();
  const [routes] = useState(() => new Map<string | undefined, PageRoute>());
  // The to-do list has its own place below the process, wherever it was written.
  const todo = all.find((item) => item.type === "todoList" && !blank(item));
  const items = withoutRepeatedRounds(
    all.filter((item) => item.type !== "todoList" && !blank(item)),
  );
  const live = turn.status === "inProgress",
    stopped = turn.status === "interrupted";
  const collapse = !live && !turn.modelStop;
  const [choice, setChoice] = useState<{ collapse: boolean; open: boolean }>();
  const open = choice?.collapse === collapse ? choice.open : !collapse;
  const reversed = items.slice().reverse();
  const { identity, actions } = useScope();
  const exchanges = new Map<SessionItem, ReturnType<typeof teamExchange>>();
  const inGroup = actions.team?.leadSessionId === identity.sessionId;
  if (inGroup && actions.team) {
    for (const item of items) {
      const entry = teamExchange(item, actions.team);
      if (entry) exchanges.set(item, entry);
    }
  }
  const latest = reversed.find((i) => !exchanges.has(i) && operation(i));
  const last = latest && operation(latest);
  const time = live ? undefined : elapsed(turn, all);
  const final =
    turn.finalAgentItemId ??
    (!live ? reversed.find((i) => i.type === "agentMessage" && i.text.text)?.itemId : undefined);
  // The process fallback can keep a trailing reply visible, but only the
  // actual final item may break an otherwise continuous browser task.
  const tasks = browserGroups(items, turn.finalAgentItemId);
  const process = (i: SessionItem) =>
    !exchanges.has(i) && (!!operation(i) ||
    i.type === "reasoning" ||
    goalRound(i) ||
    (i.type === "agentMessage" && i.itemId !== final) ||
    (i.type === "subAgent" && !i.background && i.status === "completed") ||
    granted(i) ||
    aside(i));
  // However a turn ended, its process folds the same way; the header names the
  // outcome. Partial prose, errors and decisions stay outside the process.
  const show = !!(last || items.some((i) => i.type === "subAgent" && process(i)));
  const ended = stopped || turn.status === "failed";
  const outcome = t(
    turn.status === "failed" ? "sessionItems.error" : `sessionItems.${turn.status}`,
  );
  const errorText =
    turn.error && !items.some((i) => i.type === "notice" && i.level === "error")
      ? turn.error.text
      : undefined;
  // Only group neighbouring operations. An injected user message or a
  // decision stays in its original position even when the process is closed.
  const parts: SessionItem[][] = [];
  for (const task of tasks) {
    const item = task[0]!;
    if (browserStep(item)) {
      parts.push(task);
      continue;
    }
    const lastPart = parts[parts.length - 1];
    if (show && process(item) && lastPart && process(lastPart[0]!)) lastPart.push(item);
    else parts.push([item]);
  }
  if (todo) {
    // Under the process and above the answer; without a process, before the answer.
    const after = parts.findIndex((p) =>
      p.some((i) => i.type === "agentMessage" && i.itemId === final),
    );
    const worked = parts.reduce((at, p, i) => (show && process(p[0]!) ? i + 1 : at), 0);
    parts.splice(worked || (after < 0 ? parts.length : after), 0, [todo]);
  }
  const region = (index: number) => id + "-" + index;
  const controlled = parts.flatMap((p, i) => (show && process(p[0]!) ? [region(i)] : []));
  const label = live
    ? t("msg.process.processRunning")
    : ended
      ? [outcome, time].filter(Boolean).join(" ")
      : time
        ? t("msg.process.elapsedLong", { time })
        : t("msg.process.elapsedUnknown");
  const folded = parts.filter((p) => show && process(p[0]!)).flat();
  const commands = folded.filter(tool);
  // Collapsed, the header summarizes what it hides. A command that failed on
  // the way says nothing about the outcome, so only its own row reports it.
  // A long turn loads in pages: until all are here, count from its record.
  const whole = turn.itemsView !== "summary" && turn.itemsView !== "notLoaded";
  const commandCount = whole ? commands.length : Math.max(commands.length, turn.stats.operations);
  const summary =
    !live && !open && commandCount
      ? t("sessionItems.processSummary.commands", { count: commandCount })
      : "";
  const usage = turn.usage;
  // History states how long this turn ran. What the Session waits for now is
  // said once, by its task list and Goal bar.
  const waits = turn.completionKind === "background_wait";
  const cache = [
    usage?.cacheReadTokens &&
      t("sessionItems.turnCached", { count: formatTok(usage.cacheReadTokens) }),
    usage?.cacheCreationTokens &&
      t("sessionItems.turnCacheWrite", { count: formatTok(usage.cacheCreationTokens) }),
  ].filter(Boolean);
  const spent =
    !!usage?.promptTokens &&
    t("sessionItems.turnUsage", { count: formatTok(usage.promptTokens) }) +
      (cache.length ? t("sessionItems.turnCache", { detail: cache.join(" · ") }) : "");
  const totals =
    !live && (waits || spent)
      ? [time && t("sessionItems.turnTime", { time }), spent].filter(Boolean).join(" · ")
      : "";
  const compact = inGroup && show && !live && !ended && !open;
  return (
    <TurnPages.Provider value={routes}>
      <article
        data-turn-id={turn.turnId}
        data-turn-status={turn.status}
        className="min-w-0 space-y-1"
      >
        {turn.trigger === "backgroundWake" && (
          <p className="px-4 text-xs text-muted-foreground">{t("sessionItems.backgroundWake")}</p>
        )}
        {turn.trigger === "hostMessage" && (
          <p
            data-host-message=""
            title={t("sessionItems.hostMessageDetail")}
            className="flex items-center justify-end gap-1 px-5 pt-2 text-xs text-muted-foreground"
          >
            <CornerDownLeft size={13} aria-hidden />
            {t("sessionItems.hostMessage")}
          </p>
        )}
        {parts.map((part, index) => {
          const item = part[0]!;
          const entry = exchanges.get(item);
          if (entry) return (
            <TeamExchange key={itemKey(item)} entry={entry}>
              <Item item={item} childRows={childRows} live={live} />
            </TeamExchange>
          );
          if (browserStep(item))
            return (
              <BrowserActivity key={itemKey(item)} items={part}>
                {(row) => <Item nested item={row} childRows={childRows} />}
              </BrowserActivity>
            );
          if (!show || !process(item))
            return <Item key={itemKey(item)} item={item} childRows={childRows} live={live} />;
          const header = controlled[0] === region(index);
          // Collapsed, the single header stands for the whole process: later
          // segments keep only their (hidden) region, never an empty frame.
          if (!header && !open) return <div key={itemKey(item)} hidden id={region(index)} />;
          return (
            <div key={header ? "process" : itemKey(item)} className="cs-process min-w-0 px-4">
              <div className="cs-process-surface" data-team-process={compact || undefined}>
                {header && (
                  <button
                    className="cs-process-heading"
                    type="button"
                    data-process={turn.turnId}
                    data-terminal={ended ? turn.status : undefined}
                    aria-expanded={open}
                    aria-controls={controlled.join(" ")}
                    onClick={(event) =>
                      anchor(event.currentTarget, () => setChoice({ collapse, open: !open }))
                    }
                  >
                    <span
                      className={"cs-process-label" + (live && !open && last ? " flex-none" : "")}
                    >
                      {live && <LoaderCircle size={13} className="motion-safe:animate-spin" />}
                      <span className="shrink-0 whitespace-nowrap" data-process-time="">
                        {label}
                      </span>
                      {summary && (
                        <span className="min-w-0 truncate font-normal" data-process-summary="">
                          {"· " + summary}
                        </span>
                      )}
                    </span>
                    {compact && spent && (
                      <span
                        className="max-w-[42%] truncate tabular-nums"
                        data-message-kind="turn-usage"
                        data-turn-totals=""
                        title={totals}
                      >
                        {spent}
                      </span>
                    )}
                    {/* Open, the rows below already name the current step. */}
                    {live && !open && last && !last.withheld && (
                      <span className="min-w-0 flex-1 truncate">
                        {t(`sessionItems.${last.type}`)} {toolTitle(last)}
                      </span>
                    )}
                    <ChevronRight size={14} className={open ? "rotate-90" : ""} />
                  </button>
                )}
                <div className="cs-process-content" hidden={!open} id={region(index)}>
                  {open && (
                    <Activity
                      items={part}
                      childRows={childRows}
                      latest={!!last && part.includes(last)}
                    />
                  )}
                </div>
              </div>
            </div>
          );
        })}
        {(turn.itemsView === "summary" || turn.itemsView === "notLoaded") && (
          <ItemPages turnId={turn.turnId} />
        )}
        {turn.modelStop && (
          <p
            role="status"
            data-model-stop={turn.modelStop}
            className="px-4 py-1 text-sm text-muted-foreground"
          >
            {t(`sessionItems.${turn.modelStop}`)}
          </p>
        )}
        {((ended && !show) ||
          errorText ||
          (turn.completionKind && !waits) ||
          (!live && !show && time && !totals)) && (
          <footer
            className="px-4 py-1 text-xs text-muted-foreground"
            data-terminal={ended && show ? undefined : turn.status}
          >
            {turn.completionKind && turn.completionKind !== "background_wait"
              ? t(`sessionItems.${turn.completionKind}`) + " "
              : !(ended && show) && outcome + " "}
            {!(ended && show) && !totals && time}
            {errorText && <p role="alert">{errorText}</p>}
          </footer>
        )}
        {!compact && totals && (
          <p
            className="px-4 py-1 text-xs tabular-nums text-muted-foreground"
            data-message-kind={spent ? "turn-usage" : undefined}
            data-turn-totals=""
          >
            {totals}
          </p>
        )}
      </article>
    </TurnPages.Provider>
  );
}

/** `latest`: this part holds the turn's newest operation. */
function Activity({
  items,
  childRows,
  latest: newest,
}: {
  items: SessionItem[];
  childRows: Children;
  latest: boolean;
}) {
  const { t } = useT();
  const groups: SessionItem[][] = [];
  for (const item of items) {
    const group = groups[groups.length - 1];
    if (
      group &&
      operation(group[0]!) &&
      (operation(item) || item.type === "reasoning" || granted(item))
    )
      group.push(item);
    else groups.push([item]);
  }
  const current = newest ? groups.filter((group) => operation(group[0]!)).pop() : undefined;
  return (
    <>
      {groups.map((group) => {
        const count = group.filter(operation).length;
        const key = itemKey(group[0]!);
        const draw = (row: SessionItem) => (
          <Item nested key={itemKey(row)} item={row} childRows={childRows} />
        );
        // Several granted approvals share one quiet row after the commands.
        const approvals = group.filter(granted);
        const several = approvals.length > 1;
        const rows = (several ? group.filter((row) => !granted(row)) : group).map(draw);
        if (several)
          rows.push(
            <Disclosure
              key="approvals"
              kind="approvals"
              tone="row"
              label={
                <span className="text-muted-foreground">
                  {t("sessionItems.approvedCount", { count: approvals.length })}
                </span>
              }
            >
              {approvals.map(draw)}
            </Disclosure>,
          );
        const latest = group
          .slice()
          .reverse()
          .find((i) => operation(i));
        const last = latest && operation(latest);
        if (!last) return <React.Fragment key={key}>{rows}</React.Fragment>;
        return (
          <Disclosure
            key={key}
            kind="operations"
            // One open group at most: earlier ones fold when the next begins.
            initial={group === current}
            tone="group"
            plain={count < 2}
            label={(open) => (
              <>
                <span
                  className="shrink-0 whitespace-nowrap font-medium text-muted-foreground"
                  data-operations-count=""
                >
                  {t("msg.process.toolGroupCommands", { count })}
                </span>
                {!open && !last.withheld && (
                  <span className="min-w-0 truncate text-muted-foreground">{toolTitle(last)}</span>
                )}
              </>
            )}
          >
            {rows}
          </Disclosure>
        );
      })}
    </>
  );
}
