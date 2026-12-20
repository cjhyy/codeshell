import { useWorkbenchOverview } from "./useWorkbenchOverview";
import { loadSessionIndex, renameSessionLocal } from "../transcripts";
import React, { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useT } from "../i18n/I18nProvider";
import { openAfterRecoveryStatus } from "./workbenchRecoveryStatus";
import type { SessionState } from "@cjhyy/code-shell-session-client";

export type WorkbenchContext = NonNullable<NonNullable<SessionState["status"]>["context"]>;
import { openChild, type SubagentSelection } from "../subagents/SubagentNavigation";
import { workbenchClient } from "../session-connection";
import { SessionMessages, type SessionMessageActions } from "../messages/session/SessionMessages";
import { desktopBrowserActions } from "../messages/session/browserActions";
import { removeQueuedInputById, type QueuedInputState } from "../queuedInput";
import { playThemeSound } from "../theme-audio";
import {
  adoptPersistedGoalPause,
  adoptPersistedGoalProgress,
  adoptPersistedGoalQuestion,
} from "../goalClock";
import type { MainChatAction, MainChatLocalMap } from "./mainChatLocal";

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
  mainChatRef: React.RefObject<MainChatLocalMap>;
  dispatchMain: React.Dispatch<MainChatAction>;
};

function reconcileGoal(c: Controls, current: () => boolean) {
  const { bucket, sessionId } = c;
  if (!sessionId || !window.codeshell.goalGet) return;
  const shown = () => c.mainChatRef.current[bucket]?.activeGoal ?? null;
  const expected = shown();
  void window.codeshell
    .goalGet(sessionId)
    .then((r) => {
      if (!current() || r.ok === false || shown() !== expected) return;
      const goal = r.goal
        ? adoptPersistedGoalPause(
            adoptPersistedGoalProgress(
              adoptPersistedGoalQuestion(
                {
                  objective: r.goal,
                  goalId: r.goalId,
                  revision: r.revision,
                  paused: r.paused ?? false,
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
      if (goal || expected) c.dispatchMain({ type: "goal_read", bucket, expected, goal });
    })
    .catch(() => {});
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

// Before the first open of a Session on a connection, the same status read
// the recovery controls make is still running. It has no messages to show yet.
function AwaitingRecoveryStatus() {
  const { t } = useT();
  return (
    <div
      className="p-5 text-center text-sm text-muted-foreground"
      data-phase="loading"
      role="status"
    >
      {t("sessionItems.loading")}
    </div>
  );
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
  const phase = useSyncExternalStore(observe, () => {
    if (!client || !sessionId || !projectId) return;
    if (pending) return client.localInputs(sessionId, projectId).length ? "draft" : undefined;
    if (client.selectedSessionId !== sessionId) return "loading";
    const state = client.current?.state;
    if (!state?.session) return state?.phase === "failed" ? "failed" : "loading";
    return state.session.projectId === projectId ? state.phase : "failed";
  });
  // A Session with no turn and no local input yet shows the welcome page.
  const empty = useSyncExternalStore(observe, () => {
    if (!client || !sessionId || !projectId || phase !== "ready") return false;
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
  // Bind interactive controls to the same live waiters as the item cards.
  // The separate approval channel owns the command payload, never history.
  const actions = useSyncExternalStore(observe, () => {
    const view = client?.current;
    if (
      !view ||
      !hello ||
      client?.hello !== hello ||
      client.selectedSessionId !== sessionId ||
      phase !== "ready"
    )
      return "";
    const state = view.state;
    return JSON.stringify(state.pending);
  });
  function actionable(kind: "question" | "approval", id: string) {
    if (!client) return !window.codeshell.sessionV3;
    const view = client.current;
    if (!actions || !view || client.hello !== hello || client.selectedSessionId !== sessionId)
      return false;
    const state = view.state;
    return (
      state.session?.projectId === projectId &&
      state.items.some((item) => item.type === kind && view.action(item)?.requestId === id)
    );
  }
  useLayoutEffect(() => {
    if (!client || !sessionId || pending || !projectId) return;
    let alive = true;
    let goalRead = 0;
    let previous = "";
    // The Goal read is merged per connection and view: a new connection that
    // resumed this Session rereads once even if no turn or status changed.
    let read: { connection: object; view: object; key: string } | undefined;
    let running: string | undefined;
    let title: string | undefined;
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
      if (
        !state.syncing &&
        state.session.titleSource === "generated" &&
        title !== state.session.title
      ) {
        title = state.session.title;
        const alias = loadSessionIndex(c.projectId).sessions.find(
          (row) => (row.engineSessionId ?? row.id) === sessionId,
        );
        if (alias && !alias.titleManual && alias.title !== state.session.title)
          renameSessionLocal(c.projectId, alias.id, state.session.title);
      }
      acknowledgeSteers(c, state);
      const turn = state.turns.at(-1);
      if (state.syncing || state.phase === "failed" || state.hasNewer) return;
      const goal = state.items
        .slice()
        .reverse()
        .find((item) => item.type === "goal" && !item.parentItemId);
      const key = JSON.stringify([
        state.incarnation,
        turn?.turnId,
        turn?.status,
        goal?.updatedOrdinal,
        state.status?.runState,
      ]);
      if (read?.connection !== connection || read.view !== view || read.key !== key) {
        read = { connection, view: view!, key };
        const check = ++goalRead;
        reconcileGoal(
          c,
          () =>
            alive && check === goalRead && client.hello === connection && client.current === view,
        );
      }
      if (previous === key) return;
      previous = key;
      const runState = state.status?.runState ?? state.session.runState;
      if (
        turn?.status === "inProgress" ||
        (!turn && (runState === "waiting" || runState === "running"))
      ) {
        running = turn?.turnId ?? "";
        c.setBusyForKey(bucket, true);
      } else if (turn && (running === turn.turnId || running === "")) {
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
      const opening = client.open(sessionId);
      const view = client.current;
      // A commit makes the id addressable. A simultaneous append can still
      // invalidate the Host's two snapshots of the first page (-32012).
      void opening
        .catch(async (error) => {
          if (error?.code === -32012 && view && client.hello === hello && client.current === view)
            await view.refresh();
        })
        .catch(() => {});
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
        ) =>
          (sendEpoch: number, trailing: React.ReactNode, interaction: SessionMessageActions) =>
            waiting ? (
              <AwaitingRecoveryStatus key={bucket} />
            ) : (
              <SessionMessages
                client={client}
                key={bucket}
                target={{ projectId, sessionId }}
                sendEpoch={sendEpoch}
                actions={{
                  ...interaction,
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
                        const diff = item.files?.find((file) => file.path === path)?.diff;
                        const capture =
                          item.scope === "turn" && diff && !diff.truncated
                            ? {
                                diff: diff.text,
                                capture: {
                                  cwd: item.cwd,
                                  complete: item.complete,
                                  capturedAt: item.capturedAt,
                                  captureSource: item.captureSource,
                                },
                              }
                            : {};
                        window.dispatchEvent(
                          new CustomEvent("codeshell:review-files", {
                            detail: { files: [path], ...capture },
                          }),
                        );
                      }
                    : undefined,
                }}
                trailing={trailing}
                onRetry={onRetry}
              />
            )
      : undefined;
  return {
    render,
    overview,
    phase,
    actionable,
    context,
    offline: !!window.codeshell.sessionV3 && !hello,
  };
}
