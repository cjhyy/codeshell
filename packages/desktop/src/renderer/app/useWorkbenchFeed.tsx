import { acceptedTurn } from "./acceptedTurns";
import { useT } from "../i18n/I18nProvider";
import { goalActivity, type GoalActivity } from "../messages/session/background";
import { reviewSessionChange } from "../messages/session/review";
import type { AskUserMessage } from "../types";
import { isPanelTaskSessionId } from "../../shared/panel-apps";
import { useWorkbenchOverview } from "./useWorkbenchOverview";

import React, { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { openAfterRecoveryStatus } from "./workbenchRecoveryStatus";
import type { SessionState } from "@cjhyy/code-shell-session-client";

export type WorkbenchContext = NonNullable<NonNullable<SessionState["status"]>["context"]>;
import { openChild, type SubagentSelection } from "../subagents/SubagentNavigation";
import { workbenchClient } from "../session-connection";
import {
  SessionLoading,
  SessionMessages,
  type SessionMessageActions,
} from "../messages/session/SessionMessages";
import { desktopBrowserActions } from "../messages/session/browserActions";
import { removeQueuedInputById, type QueuedInputState } from "../queuedInput";
import { playThemeSound } from "../theme-audio";
import {
  adoptPersistedGoalPause,
  adoptPersistedGoalProgress,
  adoptPersistedGoalQuestion,
} from "../goalClock";
import type { MainChatAction } from "./mainChatLocal";

type Controls = {
  search?: string;
  review?: boolean;
  bucket: string;
  sessionId: string | null;
  projectId: string | null;
  pending: boolean;
  setBusyForKey(bucket: string, busy: boolean): void;
  queuedInputs: QueuedInputState;
  setQueuedInputs: React.Dispatch<React.SetStateAction<QueuedInputState>>;
  steeredIdsRef: React.RefObject<Set<string>>;
  injectedSteerIdsRef: React.RefObject<Set<string>>;
  dispatchMain: React.Dispatch<MainChatAction>;
  /** Quitting the app cut off an active Goal's last turn, or the background work it waits on. */
  onInterruptedGoal?(sessionId: string, goal: { goalId: string; revision: number }): void;
};

/** Goals this window already asked to continue: one attempt each, never a loop. */
const continued = new Set<string>();

function interruptedGoal(state: SessionState) {
  const goal = state.status?.activeGoal;
  const runState = state.status?.runState;
  if (
    !goal ||
    goal.paused ||
    goal.waitingForUser ||
    goal.progress?.runningSinceMs !== undefined ||
    runState === "running" ||
    runState === "waiting" ||
    state.session?.archivedAt !== undefined ||
    (state.turns.at(-1)?.status !== "interrupted" && !goal.interrupted) ||
    continued.has(goal.goalId)
  )
    return;
  continued.add(goal.goalId);
  return { goalId: goal.goalId, revision: goal.revision };
}

export function goalFromStatus(r: NonNullable<SessionState["status"]>["activeGoal"]) {
  return r
    ? adoptPersistedGoalPause(
        adoptPersistedGoalProgress(
          adoptPersistedGoalQuestion(
            {
              objective: r.objective,
              goalId: r.goalId,
              revision: r.revision,
              paused: r.paused,
              round: 0,
              setAtMs: r.setAtMs,
            },
            r.waitingForUser,
            r.waitingForUserDetail,
            r.openQuestion,
            r.openQuestionDetail,
          ),
          r.progress,
        ),
        r.pauseReason,
      )
    : null;
}

function acknowledgeSteers(c: Controls, state: SessionState) {
  const { bucket, queuedInputs, setQueuedInputs, steeredIdsRef, injectedSteerIdsRef } = c;
  const queue = queuedInputs[bucket];
  if (!queue?.length) return;
  for (const item of state.items) {
    if (item.type !== "userMessage" || !item.steer || !item.clientMessageId) continue;
    const queued = queue.find((row) => row.clientMessageId === item.clientMessageId);
    if (!queued || injectedSteerIdsRef.current.has(queued.id)) continue;
    injectedSteerIdsRef.current.add(queued.id);
    steeredIdsRef.current.delete(queued.id);
    setQueuedInputs((previous) => removeQueuedInputById(previous, bucket, queued.id));
  }
}

// Only the selected workbench owns client.current. The history page may
// inspect a different conversation without changing this selection.
export function useWorkbenchFeed(controls: Controls) {
  const latest = useRef(controls);
  latest.current = controls;
  const client = workbenchClient();
  const { sessionId, bucket, pending } = controls;
  const projectId = controls.projectId ?? window.codeshell.sessionV3?.unassignedProject;
  const overview = useWorkbenchOverview(client, sessionId, projectId, controls.search ?? "");
  const observe = React.useCallback(
    (notify: () => void) => client?.observe(notify) ?? (() => {}),
    [client],
  );
  const hello = useSyncExternalStore(observe, () => client?.hello);
  // The Session whose first open waits for its recovery status read.
  const [awaiting, setAwaiting] = useState<{ hello: object; sessionId: string }>();
  const occupied = useSyncExternalStore(observe, () => {
    const row = client?.occupiedSession(sessionId ?? undefined);
    return !pending && row?.projectId === projectId ? row : undefined;
  });
  const phase = useSyncExternalStore(observe, () => {
    if (!client || !sessionId || !projectId) return;
    if (pending) return client.localInputs(sessionId, projectId).length ? "draft" : undefined;
    if (client.selectedSessionId !== sessionId) return "loading";
    const state = client.current?.state;
    if (!state?.session) return state?.phase === "failed" ? "failed" : "loading";
    return state.session.projectId === projectId ? state.phase : "failed";
  });
  // A Session with no turn and no local input yet shows the welcome page,
  // including one registered without any published output yet.
  const empty = useSyncExternalStore(observe, () => {
    if (!client || !sessionId || !projectId || (phase !== "ready" && phase !== "unpublished"))
      return false;
    const state = client.current?.state;
    return !state?.turns.length && !client.localInputs(sessionId, projectId).length;
  });
  // The Host's latest in-memory usage reading for this Session (never history).
  // Absent after reopening until the next request reports one.
  const contextJson = useSyncExternalStore(observe, () => {
    if (!client || !sessionId || pending || client.selectedSessionId !== sessionId) return "";
    const state = client.current?.state;
    if (state?.session?.sessionId !== sessionId || state.session.projectId !== projectId) return "";
    return state.status?.context ? JSON.stringify(state.status.context) : "";
  });
  const context = useMemo(
    () => (contextJson ? (JSON.parse(contextJson) as WorkbenchContext) : undefined),
    [contextJson],
  );
  // Whether something still drives the Goal: the Session's own turns and work.
  const { t } = useT();
  const goalActivityJson = useSyncExternalStore(observe, () => {
    if (!client || !sessionId || pending || client.selectedSessionId !== sessionId) return "";
    const state = client.current?.state;
    if (state?.session?.sessionId !== sessionId || state.session.projectId !== projectId) return "";
    return state.hasNewer ? "" : JSON.stringify(goalActivity(state));
  });
  // Bind interactive controls to the same live waiters as the item cards.
  // The separate approval channel owns the command payload, never history.
  function liveActions() {
    const view = client?.current;
    if (
      !view ||
      !hello ||
      client.hello !== hello ||
      client.selectedSessionId !== sessionId ||
      phase !== "ready" ||
      latest.current.bucket !== bucket
    )
      return [];
    const state = view.state;
    if (
      state.session?.projectId !== projectId ||
      state.session?.sessionId !== sessionId ||
      !state.pending ||
      (!state.pending.questions.length && !state.pending.approvals.length)
    )
      return [];
    const actions = state.items.flatMap((item) => {
      if (item.type !== "question" && item.type !== "approval") return [];
      const request = view.action(item);
      return request
        ? [
            {
              kind: item.type,
              requestId: request.requestId,
              toolCallId: item.toolCallId,
              itemId: item.itemId,
            },
          ]
        : [];
    });
    // Background work asks in the turn that started it, which can be older than
    // the loaded page. The Host still says the request can be answered.
    for (const { requestId, itemId } of state.pending.approvals)
      if (!state.items.some((item) => item.type === "approval" && item.requestId === requestId))
        actions.push({ kind: "approval", requestId, toolCallId: undefined, itemId });
    return actions;
  }
  // An item can arrive after its waiter or disappear before the next status.
  useSyncExternalStore(observe, () => JSON.stringify(liveActions()));
  // A Panel's own AI task has no items here; Main withdraws what it asked.
  function actionable(kind: "question" | "approval", id: string, from?: string) {
    return (
      isPanelTaskSessionId(from) || liveActions().some((a) => a.kind === kind && a.requestId === id)
    );
  }
  function questions(cards: readonly AskUserMessage[]) {
    const fromTasks = cards.filter(
      (c) => isPanelTaskSessionId(c.engineSessionId) && c.answer === undefined,
    );
    const own = liveActions().flatMap((action) => {
      if (action.kind !== "question") return [];
      const card = cards.find(
        (c) =>
          c.requestId === action.requestId &&
          c.engineSessionId === sessionId &&
          (!c.toolCallId || !action.toolCallId || c.toolCallId === action.toolCallId) &&
          c.answer === undefined,
      );
      return card ? [card] : [];
    });
    return [...fromTasks, ...own];
  }
  const failure = useSyncExternalStore(observe, () => {
    const view = phase === "failed" ? client?.current : undefined;
    const error = view?.state.error;
    if (error === undefined) return "";
    const { code } = error as { code?: unknown };
    return JSON.stringify([code ?? null, error instanceof Error ? error.message : String(error)]);
  });
  useLayoutEffect(() => {
    if (!failure || !sessionId) return;
    const [code, message] = JSON.parse(failure) as [unknown, string];
    window.codeshell.log?.("session.read_failed", { sessionId, code, message });
  }, [failure, sessionId]);
  useLayoutEffect(() => {
    if (!client || !sessionId || pending || !projectId) return;
    let alive = true;
    let previous = "";
    let goalKey: string | undefined;
    let goalConnection: object | undefined;
    let running: string | undefined;

    const update = () => {
      if (!alive || latest.current.bucket !== bucket || client.selectedSessionId !== sessionId)
        return;
      const view = client.current,
        connection = client.hello;
      const state = view?.state;
      if (
        !connection ||
        !state?.session ||
        state.session.sessionId !== sessionId ||
        state.session.hostId !== connection.hostId ||
        state.session.kind !== "work" ||
        state.session.projectId !== projectId ||
        state.session.parentSessionId ||
        state.session.source.origin === "cli-room"
      )
        return;
      const c = latest.current;
      acknowledgeSteers(c, state);
      const turn = state.turns.at(-1);
      if (state.syncing || state.phase === "failed" || state.hasNewer) return;
      const activeGoal = state.status?.activeGoal;
      if (activeGoal !== undefined) {
        const current = JSON.stringify([state.incarnation, activeGoal]);
        if (goalKey !== current || goalConnection !== connection) {
          goalKey = current;
          goalConnection = connection;
          c.dispatchMain({ type: "goal_status", bucket, goal: goalFromStatus(activeGoal) });
        }
      }
      const cut = c.onInterruptedGoal && interruptedGoal(state);
      if (cut) c.onInterruptedGoal!(sessionId, cut);
      const key = JSON.stringify([
        state.incarnation,
        turn?.turnId,
        turn?.status,
        state.status?.runState,
        // A turn can close here before its send learns that it was accepted.
        acceptedTurn(bucket),
      ]);
      if (previous === key) return;
      previous = key;
      const runState = state.status?.runState ?? state.session.runState;
      if (
        turn?.status === "inProgress" ||
        (!turn && (runState === "waiting" || runState === "running"))
      ) {
        running = turn?.turnId ?? "";
        c.setBusyForKey(bucket, true);
      } else if (
        turn &&
        (running === turn.turnId ||
          running === "" ||
          state.turns.some((row) => row.turnId === acceptedTurn(bucket)))
      ) {
        running = undefined;
        c.setBusyForKey(bucket, false);
        if (turn.status !== "interrupted")
          playThemeSound(
            turn.status === "failed" ? "error" : "complete",
            sessionId + ":" + turn.turnId,
          );
        window.dispatchEvent(new CustomEvent("codeshell:files-changed"));
      }
    };
    const stop = client.observe(update);

    update();
    return () => {
      alive = false;
      stop();
    };
  }, [client, sessionId, projectId, bucket, pending]);
  useLayoutEffect(() => {
    if (!client || !sessionId || !projectId || pending) return;
    return () => {
      if (client.selectedSessionId === sessionId) client.close(sessionId);
    };
  }, [client, sessionId, projectId, pending]);
  useLayoutEffect(() => {
    if (
      !client ||
      !hello ||
      pending ||
      !sessionId ||
      !projectId ||
      client.selectedSessionId === sessionId
    )
      return;
    let alive = true;
    const current = () =>
      alive &&
      client.hello === hello &&
      latest.current.sessionId === sessionId &&
      client.selectedSessionId !== sessionId;
    const open = () => {
      void client.open(sessionId).catch(() => {});
    };
    // Main may first finish a recovery the user already confirmed; the
    // previous registration identity must never be opened (and revoked).
    const waits = openAfterRecoveryStatus(hello, sessionId, current, () => {
      setAwaiting((value) =>
        value?.hello === hello && value.sessionId === sessionId ? undefined : value,
      );
      open();
    });
    if (waits) setAwaiting({ hello, sessionId });
    return () => {
      alive = false;
      setAwaiting((value) =>
        value?.hello === hello && value.sessionId === sessionId ? undefined : value,
      );
    };
  }, [client, sessionId, projectId, pending, hello]);
  // Before the first open of a Session on a connection, the same status read
  // the recovery controls make is still running: show the same loading view.
  const waiting =
    !!client &&
    !!sessionId &&
    !!projectId &&
    awaiting?.hello === hello &&
    awaiting?.sessionId === sessionId &&
    client.selectedSessionId !== sessionId &&
    !client.localInputs(sessionId, projectId).length;
  const render =
    client && sessionId && projectId && phase && !empty
      ? (
          onRetry?: (id: string) => void,
          onViewSubagent?: (target: SubagentSelection) => void,
          team?: SessionMessageActions["team"],
        ) =>
          (sendEpoch: number, trailing: React.ReactNode, interaction: SessionMessageActions) =>
            waiting ? (
              <SessionLoading key={bucket} />
            ) : (
              <SessionMessages
                client={client}
                key={bucket}
                target={{ projectId, sessionId }}
                sendEpoch={sendEpoch}
                actions={{
                  ...interaction,
                  team,
                  onChild: onViewSubagent && openChild(onViewSubagent),
                  browser: hello && desktopBrowserActions(hello.hostId),
                  onReview: controls.review
                    ? ({ item, path }) => {
                        if (
                          latest.current.bucket !== bucket ||
                          client.selectedSessionId !== sessionId ||
                          client.hello !== hello
                        )
                          return;
                        reviewSessionChange(item, path);
                      }
                    : undefined,
                }}
                trailing={
                  overview?.showActivity ? (
                    <>
                      <div
                        data-session-activity=""
                        className="px-4 py-1 text-sm font-medium text-muted-foreground motion-safe:animate-pulse"
                      >
                        {t(
                          overview.activity.lastTool
                            ? "misc.activity.working"
                            : "misc.activity.thinking",
                        )}
                      </div>
                      {trailing}
                    </>
                  ) : (
                    trailing
                  )
                }
                onRetry={onRetry}
              />
            )
      : undefined;
  return {
    render,
    occupied,
    overview,
    phase,
    actionable,
    questions,
    context,
    goalActivity: goalActivityJson ? (JSON.parse(goalActivityJson) as GoalActivity) : undefined,
    offline: !!window.codeshell.sessionV3 && !hello,
  };
}
