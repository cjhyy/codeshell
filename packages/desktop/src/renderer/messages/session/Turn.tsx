import { BrowserActivity } from "./BrowserActivity";
import { browserStep, browserGroups } from "./browserGroups";
import React, { useId, useState } from "react";
import { ChevronRight, CornerDownLeft, LoaderCircle } from "lucide-react";
import type { SessionItem, SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import {
  missingReplies,
  stepsLine,
  turnModelLabel,
  turnParts,
  turnState,
  type StepsPart,
} from "@cjhyy/code-shell-session-client";
import { useTeamChat } from "../../digital-humans/teamChat";
import { formatTok } from "../../chat/ContextRing";
import { useAnchoredLayoutChange } from "../../chat/TranscriptScrollContext";
import { useT } from "../../i18n/I18nProvider";
import { blank, goalRound, Item, type Children } from "./Item";
import { duration, span } from "./Fields";
import {
  Disclosure,
  itemKey,
  linkClass,
  TurnPages,
  useRead,
  useScope,
  type PageRoute,
} from "./scope";
import { TeamExchange } from "./TeamExchange";
import { Sources } from "./Sources";
import { toolTitle } from "./Tools";

function background(item: SessionItem) {
  return (
    ("background" in item && item.background) ||
    (item.type === "fileChange" && item.scope === "work")
  );
}
/** What a line can name by what it works on. */
function operation(item: SessionItem | undefined) {
  switch (item?.type) {
    case "commandExecution":
    case "fileRead":
    case "search":
    case "webSearch":
    case "toolCall":
    case "mcpToolCall":
    case "fileChange":
      return item;
  }
}
/** An approval the user gave. The call it allowed tells the rest of the story. */
function granted(item: SessionItem) {
  return item.type === "approval" && item.decision === "approved";
}
/** Where this client places an item otherwise than the shared rule. */
function role(item: SessionItem) {
  // A browser task has a card of its own, and work that outlives the turn stays in sight.
  if (browserStep(item)) return "entry";
  if (item.status === "inProgress" && background(item)) return "entry";
  // Routine progress of a Goal belongs to the steps of its round.
  return goalRound(item) ? "quiet" : undefined;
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
    { view, teamEntries } = useScope(),
    { read: load, phase } = useRead();
  const [routes] = useState(() => new Map<string, PageRoute>());
  const items = withoutRepeatedRounds(all.filter((item) => !blank(item)));
  const hideActivity = useTeamChat()?.activityHidden && !!teamEntries;
  const live = turn.status === "inProgress";
  const time = live ? undefined : elapsed(turn, all);
  // Only the actual final item may break an otherwise continuous browser task.
  const tasks = new Map(
    browserGroups(items, turn.finalAgentItemId).map((task) => [task[0]!, task]),
  );
  // Each text stays in its place; the steps between two of them fold by themselves.
  const parts = turnParts(turn, [...tasks.keys()], (item) =>
    teamEntries?.has(item) ? "entry" : role(item),
  );
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const ended = turn.status === "interrupted" || turn.status === "failed";
  const outcome = t(
    turn.status === "failed" ? "sessionItems.error" : `sessionItems.${turn.status}`,
  );
  const errorText =
    turn.error && !items.some((i) => i.type === "notice" && i.level === "error")
      ? turn.error.text
      : undefined;
  const whole = () =>
    load(
      () => view.expand(turn.turnId),
      () => {},
    );
  const toggle = (part: StepsPart, button: HTMLElement) => {
    const next = new Set(opened);
    if (!next.delete(part.id)) {
      next.add(part.id);
      if (part.partial) void whole();
    }
    anchor(button, () => setOpened(next));
  };
  const summary = turn.itemsView === "summary" || turn.itemsView === "notLoaded";
  const lacking =
    summary &&
    (turn.itemsView === "notLoaded" ||
      !turn.steps ||
      !!turn.steps.earlier ||
      missingReplies(turn, items) > 0);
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
  // The turn's own line: which model answered, its state now, time and tokens.
  const model = turnModelLabel(turn.model);
  const state = turnState(turn, all);
  const totals = model
    ? [
        model,
        t(state === "failed" ? "sessionItems.error" : `sessionItems.${state}`),
        time,
        !live && spent,
      ]
        .filter(Boolean)
        .join(" · ")
    : !live && (waits || spent)
      ? [time && t("sessionItems.turnTime", { time }), spent].filter(Boolean).join(" · ")
      : "";
  return (
    <TurnPages.Provider value={routes}>
      <article
        data-turn-id={turn.turnId}
        data-turn-status={turn.status}
        className="min-w-0 space-y-1"
      >
        {!hideActivity && turn.trigger === "backgroundWake" && (
          <p
            className={
              teamEntries && !live && !ended ? "sr-only" : "px-4 text-xs text-muted-foreground"
            }
          >
            {t("sessionItems.backgroundWake")}
          </p>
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
        {parts.map((part) => {
          if (part.kind === "item") {
            const entry = teamEntries?.get(part.item);
            if (entry)
              return (
                <TeamExchange key={itemKey(part.item)} entry={entry}>
                  <Item item={part.item} childRows={childRows} live={live} />
                </TeamExchange>
              );
            const task = tasks.get(part.item)!;
            return browserStep(part.item) ? (
              <BrowserActivity key={itemKey(part.item)} items={task}>
                {(row) => <Item nested item={row} childRows={childRows} />}
              </BrowserActivity>
            ) : (
              <Item key={itemKey(part.item)} item={part.item} childRows={childRows} live={live} />
            );
          }
          if (hideActivity && !ended) return null;
          // Reasoning alone folds behind its own line.
          if (!part.count && !part.partial)
            return part.items.map((item) => (
              <Item key={itemKey(item)} item={item} childRows={childRows} live={live} />
            ));
          return (
            <Steps
              key={"steps:" + part.id}
              turn={turn}
              part={part}
              open={opened.has(part.id)}
              phase={phase}
              toggle={(button) => toggle(part, button)}
              whole={whole}
              childRows={childRows}
            />
          );
        })}
        {lacking && (
          <button
            type="button"
            className={linkClass}
            data-load-items={turn.turnId}
            disabled={phase === "loading"}
            onClick={whole}
          >
            {t(
              phase === "loading"
                ? "sessionItems.loading"
                : phase === "error"
                  ? "sessionItems.retry"
                  : "sessionItems.load",
            )}
          </button>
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
        {turn.sources && <Sources sources={turn.sources} />}
        {((ended && !model) ||
          errorText ||
          (turn.completionKind && !waits) ||
          (!live && time && !totals)) && (
          <footer
            className="px-4 py-1 text-xs text-muted-foreground"
            data-terminal={ended ? turn.status : undefined}
          >
            {turn.completionKind && turn.completionKind !== "background_wait"
              ? t(`sessionItems.${turn.completionKind}`) + " "
              : ended && !model && outcome + " "}
            {!totals && time && (ended ? time : t("sessionItems.turnTime", { time }))}
            {errorText && <p role="alert">{errorText}</p>}
          </footer>
        )}
        {totals && (
          <p
            className="px-4 py-1 text-xs tabular-nums text-muted-foreground"
            data-message-kind={spent ? "turn-usage" : undefined}
            data-turn-totals=""
            data-turn-model={turn.model?.id}
          >
            {totals}
          </p>
        )}
      </article>
    </TurnPages.Provider>
  );
}

/** Neighbouring steps of a turn behind one line. Opening it leaves every other group alone. */
function Steps({
  turn,
  part,
  open,
  phase,
  toggle,
  whole,
  childRows,
}: {
  turn: SessionTurn;
  part: StepsPart;
  open: boolean;
  phase: ReturnType<typeof useRead>["phase"];
  toggle: (button: HTMLElement) => void;
  whole: () => void;
  childRows: Children;
}) {
  const { t } = useT(),
    id = useId();
  const { teamEntries } = useScope();
  const draw = (row: SessionItem) => (
    <Item nested key={itemKey(row)} item={row} childRows={childRows} />
  );
  // Several granted approvals share one quiet row after the steps.
  const approvals = part.items.filter(granted);
  const several = approvals.length > 1;
  const step = operation(part.items.filter((item) => item.status === "inProgress").at(-1));
  return (
    <div
      className="cs-process min-w-0 px-4"
      data-team-process={(!!teamEntries && !part.running && !open) || undefined}
    >
      <button
        className="cs-process-heading"
        type="button"
        data-process={turn.turnId}
        aria-expanded={open}
        aria-controls={id}
        onClick={(event) => toggle(event.currentTarget)}
      >
        <ChevronRight size={14} className={open ? "rotate-90" : ""} />
        {part.running && <LoaderCircle size={13} className="motion-safe:animate-spin" />}
        <span className="cs-process-label" data-process-summary="">
          {stepsLine(part, (text, params) => t(`sessionItems.steps.${text}`, params))}
        </span>
        {/* Open, the rows below already name the current step. */}
        {!open && step && !step.withheld && (
          <span className="min-w-0 flex-1 truncate" data-process-current="">
            {toolTitle(step)}
          </span>
        )}
      </button>
      <div className="cs-process-content" hidden={!open} id={id}>
        {open && (several ? part.items.filter((row) => !granted(row)) : part.items).map(draw)}
        {open && several && (
          <Disclosure
            kind="approvals"
            tone="row"
            label={
              <span className="text-muted-foreground">
                {t("sessionItems.approvedCount", { count: approvals.length })}
              </span>
            }
          >
            {approvals.map(draw)}
          </Disclosure>
        )}
        {open && part.partial && (
          <button
            type="button"
            className={linkClass}
            data-steps-more=""
            disabled={phase === "loading"}
            onClick={whole}
          >
            {t(phase === "loading" ? "sessionItems.loading" : "sessionItems.retry")}
          </button>
        )}
      </div>
    </div>
  );
}
