import { readRunDelivery } from "./runDeliveryReconcile";
import { workbenchDirectory } from "../workbenchDirectory";
import { type SessionIndex } from "../transcripts";
import { sessionProfileRunFields } from "../sessionProfileChoice";
import { browserPartitionForBucket } from "./appUtils";
import { toCorePermissionMode, toExternalRuntimePermission, type PermissionMode } from "../chat/PermissionPill";
import type { TrackedProject } from "../projects";
import { externalRuntimeSessionInstructions } from "../../shared/external-runtime-session-instructions";
import { buildItemHandoff, runExternalRuntimeTurn } from "../externalRuntimeRun";
import type { SessionInput, SessionInputKey } from "@cjhyy/code-shell-core/session-v2";
import type { InputAttachmentMeta } from "../../preload/types";
import { captureWorkbenchPort } from "../session-connection";
import { decodeWireForDisplay, titleFromWire } from "../chat/attachments";
import { goalReplyKey } from "../../shared/goal-questions";
import { goalQuestionOf } from "../goalClock";
import type { ActiveGoal } from "../types";

export type WorkbenchPort = NonNullable<ReturnType<typeof captureWorkbenchPort>>;
export type WorkbenchPayload = {
  text: string;
  displayText: string;
  attachments?: InputAttachmentMeta[];
  goalReplyKey?: string;
  continueGoal?: boolean;
  suppressGoal?: boolean;
  goalEnabled: boolean;
};
function address(
  port: WorkbenchPort,
  projectId: string | null,
  sessionId: string,
  inputId: string,
): SessionInputKey {
  return {
    hostId: port.hostId,
    projectId: projectId ?? window.codeshell.sessionV3!.unassignedProject,
    sessionId,
    inputId,
    operationId: inputId,
  };
}

export function stageWorkbenchInput(
  port: WorkbenchPort,
  projectId: string | null,
  sessionId: string,
  inputId: string,
  external: boolean,
  payload: WorkbenchPayload,
) {
  const input: SessionInput["input"] = JSON.parse(
    JSON.stringify({
      ...payload,
      displayText: decodeWireForDisplay(payload.displayText).text,
    }),
  );
  return port.client.stageInput({
    ...address(port, projectId, sessionId, inputId),
    channel: external ? "external" : "native",
    input,
  });
}

/** Records what a run's reply says about its staged input. Throws if it was never sent. */
export function settleInput(
  staged: { unknown(): void; accepted(): void },
  reply: unknown,
  inputId: string,
) {
  const { reason, text } = (reply ?? {}) as { reason?: string; text?: string };
  if (reason === "external_runtime_error" && readRunDelivery(text, inputId) === "not_sent")
    throw Error(text);
  if (reason === "external_runtime_error" || reason === "replay_incomplete") staged.unknown();
  else staged.accepted();
}

export function readRetry(
  projectId: string | null,
  sessionId: string,
  inputId: string,
  goal: ActiveGoal | null,
) {
  const port = captureWorkbenchPort();
  if (!port) return;
  const original = port.client.retryInput(address(port, projectId, sessionId, inputId));
  if (!original) return;
  const payload = original.input as unknown as WorkbenchPayload;
  if (
    payload.goalReplyKey &&
    goalReplyKey(goal, goalQuestionOf(goal)?.text) !== payload.goalReplyKey
  )
    return;
  return payload;
}

function messageTargets(
  sessions: SessionIndex["sessions"],
  workspaceRoot: string,
  engineSessionId: string,
  summary: SessionIndex["sessions"][number] | undefined,
  displayText: string,
) {
  const sessionMessageTargets = sessions
    .filter((candidate) => !candidate.archived)
    .map((candidate) => ({
      sessionId: candidate.engineSessionId ?? candidate.id,
      title: candidate.title,
      workspaceRoot,
      ...(candidate.workspaceProfile ? { workspaceProfile: candidate.workspaceProfile } : {}),
    }));
  // A newly-solidified draft may not be present in the React snapshot yet.
  // Include it so a target Session can immediately message the source back.
  if (!sessionMessageTargets.some((candidate) => candidate.sessionId === engineSessionId)) {
    sessionMessageTargets.push({
      sessionId: engineSessionId,
      title: summary?.title || titleFromWire(displayText),
      workspaceRoot,
      ...(summary?.workspaceProfile ? { workspaceProfile: summary.workspaceProfile } : {}),
    });
  }
  return sessionMessageTargets;
}

export async function readHandoff(
  port: WorkbenchPort,
  project: string | null,
  sessionId: string,
  id: string,
) {
  const projectId = project ?? window.codeshell.sessionV3!.unassignedProject;
  const { client } = port;
  const reader =
    client.selectedSessionId === sessionId && !client.current?.state.hasNewer
      ? undefined
      : client.inspect(sessionId, projectId);
  try {
    if (reader) await reader.view.refresh();
    port.verify();
    const state = (reader?.view ?? client.current)?.state;
    const session = state?.session;
    if (
      !session ||
      session.sessionId !== sessionId ||
      session.hostId !== port.hostId ||
      session.projectId !== projectId ||
      session.kind !== "work" ||
      session.parentSessionId ||
      session.source.origin === "cli-room" ||
      (state.phase !== "ready" && state.phase !== "empty" && state.phase !== "unpublished") ||
      state.hasNewer
    )
      throw Error("Session handoff unavailable");
    return buildItemHandoff(state.items, id);
  } finally {
    reader?.close();
  }
}

/** The summary a source Session wrote for one handoff request. */
export type HandoffSummary =
  | { status: "ready"; summary: string }
  | { status: "pending" | "failed" };

// The send RPC can settle before the final push. Read the committed turn
// under the original authority, even if another tab is now selected.
export async function readSummary(
  client: WorkbenchPort["client"],
  hello: WorkbenchPort["client"]["hello"],
  project: string | null,
  sessionId: string,
  id: string,
): Promise<HandoffSummary> {
  if (!hello || hello !== client.hello) return { status: "failed" };
  const projectId = project ?? window.codeshell.sessionV3!.unassignedProject;
  const reader = client.inspect(sessionId, projectId);
  try {
    await reader.view.refresh();
    const { session, turns, items } = reader.view.state;
    if (
      client.hello !== hello ||
      session?.sessionId !== sessionId ||
      session.hostId !== hello.hostId ||
      session.projectId !== projectId ||
      session.kind !== "work" ||
      session.source.origin === "cli-room"
    )
      return { status: "failed" };
    const request = items.find(
      (item) => !item.parentItemId && item.type === "userMessage" && item.clientMessageId === id,
    );
    const turn = turns.find((row) => row.turnId === request?.turnId);
    if (turn?.status !== "completed") return { status: "failed" };
    for (const item of items.slice().reverse()) {
      if (
        item.turnId !== turn.turnId ||
        item.parentItemId ||
        item.type !== "agentMessage" ||
        !item.text.text.trim()
      )
        continue;
      if (item.text.truncated) return { status: "pending" };
      return { status: "ready", summary: item.text.text.trim() };
    }
    return { status: "pending" };
  } finally {
    reader.close();
  }
}

/** The v3 Host binds the launch to the same reservation as the message. */
export async function submitWorkbenchExternal({
  port, projectId, sessionId, clientMessageId, modelKey, text, opts, first, hasGoal, version,
  replyKey, verify, publish,
}: {
  port?: WorkbenchPort;
  projectId: string | null;
  sessionId: string;
  clientMessageId: string;
  modelKey: string;
  text: string;
  opts: ReturnType<typeof workbenchOptions>;
  first: boolean;
  hasGoal: boolean;
  version: ReturnType<typeof workbenchGoalVersion>;
  replyKey?: string;
  verify(): void;
  publish(): void;
}) {
  const turn = {
    sessionId, clientMessageId, text,
    ...(opts.attachments && { attachments: opts.attachments }),
    ...(opts.goal !== undefined && { goal: opts.goal }),
    ...(opts.disableGoal !== undefined && { disableGoal: opts.disableGoal }),
    ...(replyKey && { goalReplyKey: replyKey }),
  };
  const startup = {
    modelKey, hasGoal,
    ...toExternalRuntimePermission(opts.permissionMode),
    ...(opts.workspaceProfile && { workspaceProfile: opts.workspaceProfile }),
    ...(opts.profileChoice && { profileChoice: opts.profileChoice }),
    ...(first && opts.sessionBrief && { sessionBrief: opts.sessionBrief }),
    ...(port && !first && { initialContext: await readHandoff(port, projectId, sessionId, clientMessageId) }),
  };
  if (port && !replyKey) {
    verify();
    publish();
    return window.codeshell.externalRuntime.send({ ...turn, ...version, projectId, startup });
  }
  return runExternalRuntimeTurn({
    ...turn, ...startup, cwd: opts.cwd ?? "",
    sessionContextKey: externalRuntimeSessionInstructions(sessionId, opts.sessionBrief, opts.sessionMessageTargets),
    runtime: {
      start(payload) {
        verify();
        return window.codeshell.externalRuntime.start({
          ...payload, ...(startup.sessionBrief && { sessionBrief: startup.sessionBrief }),
        });
      },
      send(payload) {
        verify();
        publish();
        return window.codeshell.externalRuntime.send(port ? { ...payload, projectId } : payload);
      },
    },
  });
}

/** Bind an explicit operation to the version the user actually saw.
 * An ordinary follow-up must remain free to inherit the live Goal. */
export function workbenchGoalVersion(
  visible: ActiveGoal | null, start: boolean, resume: boolean,
) {
  const expected = visible?.goalId && visible.revision
    ? { goalId: visible.goalId, revision: visible.revision }
    : null;
  if (start) return { goalExpected: expected };
  if (resume) {
    if (!expected || visible?.paused) throw Error("请先刷新目标，再继续。");
    return { goalContinuation: expected };
  }
  return {};
}

export function workbenchOptions({
  engineSessionId,
  bucket,
  clientMessageId,
  summary,
  sendEffort,
  targetProject,
  sessions,
  noRepoCwd,
  text,
  displayText,
  sendPermissionMode,
  sendGoalEnabled,
  sendOpts,
}: {
  engineSessionId: string;
  bucket: string;
  clientMessageId: string;
  summary?: SessionIndex["sessions"][number];
  sendEffort?: string;
  targetProject: TrackedProject | null;
  sessions?: SessionIndex["sessions"];
  noRepoCwd: string | null;
  text: string;
  displayText: string;
  sendPermissionMode: PermissionMode | null;
  sendGoalEnabled: boolean;
  sendOpts: Pick<WorkbenchPayload, "attachments" | "suppressGoal">;
}) {
  const opts: NonNullable<Parameters<typeof window.codeshell.run>[1]> & {
    permissionMode?: ReturnType<typeof toCorePermissionMode>;
  } = {
    sessionId: engineSessionId,
    bucket,
    browserPartition: browserPartitionForBucket(bucket),
    clientMessageId,
    ...sessionProfileRunFields(summary),
    ...(sendEffort ? { effort: sendEffort } : {}),
    // Standing team brief travels with every run, exactly like the profile
    // binding: a planned Session has no engine state yet, and the brief must
    // still be in the prompt on the very first turn.
    ...(summary?.sessionBrief ? { sessionBrief: summary.sessionBrief } : {}),
  };
  if (targetProject) {
    opts.sessionMessageTargets = messageTargets(
      sessions ?? workbenchDirectory.project(targetProject.id).sessions,
      targetProject.path,
      engineSessionId,
      summary,
      displayText,
    );
  }
  window.codeshell.registerBrowserSessionBucket({
    sessionId: engineSessionId,
    bucket,
    partition: browserPartitionForBucket(bucket),
  });
  if (sendOpts.attachments && sendOpts.attachments.length > 0) {
    opts.attachments = sendOpts.attachments;
  }
  if (sendPermissionMode !== null) {
    opts.permissionMode = toCorePermissionMode(sendPermissionMode);
  }
  // Pass cwd explicitly in BOTH cases: a real project → its path; no-repo chat →
  // the no-repo sandbox. Never leave cwd undefined — the long-lived worker
  // would otherwise default to a stale project (see noRepoCwdRef). Falls back
  // to undefined only if the one-time fetch hasn't resolved yet, in which case
  // the core-side stdio worker still defaults to noRepoDir() (defense #2).
  if (targetProject) {
    opts.cwd = targetProject.path;
    opts.projectId = targetProject.id;
  } else if (noRepoCwd) opts.cwd = noRepoCwd;
  // Goal mode: this send's prompt IS the goal — the engine runs
  // loop-until-done. Goal text == prompt text (reuses the composer input).
  // Persistent goal (CC /goal): the toggle means "make THIS message a goal".
  // Once sent, core persists it on the session and later bare sends inherit it
  // — so we auto-disable the toggle after establishing the goal. Otherwise a
  // toggle left on would make every follow-up REPLACE the goal with its own
  // text (one active goal per session), which is never what the user wants.
  // The active goal stays visible in the TopBar popover; clear it there.
  if (!sendOpts.suppressGoal && sendGoalEnabled && text.trim()) {
    opts.goal = text;
  }
  if (sendOpts.suppressGoal) opts.disableGoal = true;

  return opts;
}
export function markSent(
  bucket: string,
  engineSessionId: string,
  opts: ReturnType<typeof workbenchOptions>,
) {
  if (opts.cwd && opts.attachments && opts.attachments.length > 0) {
    void window.codeshell
      .markAttachmentsSent({
        cwd: opts.cwd,
        sessionId: engineSessionId,
        attachments: opts.attachments,
      })
      .catch((err) => {
        window.codeshell.log("attachments.mark_sent_failed", {
          bucket,
          error: String((err as Error)?.message ?? err),
        });
      });
  }
}

// A live Goal may consume a reply before the parked-turn path runs.
// The same staged entry follows the explicit decline into the ordinary launch.
export async function answerGoal({
  sessionId,
  projectId,
  clientMessageId,
  external,
  answerRunningGoal,
  stillConfirmed,
  invalid,
  payload,
}: {
  sessionId: string;
  projectId: string | null;
  clientMessageId: string;
  external: boolean;
  answerRunningGoal: (id: string, key: string, text: string, inputId: string) => Promise<boolean>;
  stillConfirmed: () => boolean;
  invalid: () => unknown;
  payload: WorkbenchPayload & { goalReplyKey: string };
}) {
  const port = captureWorkbenchPort();
  const pending =
    port && stageWorkbenchInput(port, projectId, sessionId, clientMessageId, external, payload);
  pending?.posted(false);
  let accepted: boolean;
  try {
    accepted = await answerRunningGoal(
      sessionId,
      payload.goalReplyKey,
      payload.text,
      clientMessageId,
    );
  } catch (error) {
    pending?.unknown();
    throw error;
  }
  if (accepted) {
    pending?.accepted();
    return true as const;
  }
  try {
    port?.verify();
  } catch (error) {
    pending?.unsent();
    throw error;
  }
  if (!stillConfirmed()) {
    if (pending) pending.unsent();
    else invalid();
    return false as const;
  }
  pending?.declined();
  return { pending };
}
