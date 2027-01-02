import { randomUUID } from "node:crypto";
import { nanoid } from "nanoid";
import { nativeProfileModel } from "../engine/configured-text-model.js";
import type {
  RouteSessionMessageInput,
  SessionMessageReceipt,
} from "../session/session-message.js";
import type { ApprovalRouter } from "../tool-system/permission.js";
import type { StreamEvent } from "../types.js";
import type { ChatSession } from "./chat-session.js";
import type { ChatSessionManager, EngineConfigSlice } from "./chat-session-manager.js";
import {
  type AdmitBackgroundRun,
  admittedTurnOpts,
  heldRunPermission,
  lastRunPermission,
} from "./background-result-wakeup.js";
import {
  createNativePluginWakeOptions,
  publishRoutedSessionMessage,
  recordNativePluginSessionMessage,
} from "./native-plugin-session-message.js";
import { trackSessionMessage } from "./session-message-result.js";

export type TeamSessionCreation = {
  model?: string;
  effort?: string;
  sessionId: string;
  teamId: string;
  projectId: string;
  rootId: string;
  cwd: string;
  proofId: string;
  createdAt: number;
};

interface Delivery {
  input: RouteSessionMessageInput;
  manager: ChatSessionManager;
  sourceSession: ChatSession | undefined;
  targetSession: ChatSession;
  targetSlice: EngineConfigSlice;
  targetAlreadyExists: boolean;
  assertStillAuthorized(): void;
  approvalRouter: ApprovalRouter;
  workspaceBridgeEnabled: boolean;
  admitBackground?: AdmitBackgroundRun;
  onTeamSessionCreated?(creation: TeamSessionCreation): void;
  observeRunBoundary(phase: "start" | "end"): void;
  observeStream(event: StreamEvent): void;
  notify(event: StreamEvent): void;
  enqueueResult: Parameters<typeof trackSessionMessage>[2]["enqueueResult"];
  wake(): void;
}

/** The server has resolved and wired this pair. Recheck after Host admission,
 * before publishing or starting work. Only the worker sees creation proofs. */
export async function deliverSessionMessage(host: Delivery): Promise<SessionMessageReceipt> {
  const {
    input,
    manager,
    sourceSession,
    targetSession,
    targetSlice,
    targetAlreadyExists,
    assertStillAuthorized,
  } = host;
  const targetId = input.target.sessionId;
  const plugin = input.nativePlugin;
  const { workOrder } = input;
  const messageId = workOrder?.order.messageId ?? `session-message-${nanoid(12)}`;
  const publishMessage = () =>
    publishRoutedSessionMessage(input, messageId, (event) => {
      host.observeStream(event);
      host.notify(event);
    });
  if (plugin && !plugin.wake) {
    const recorded = targetSession.atRunBoundary(() => {
      if (manager.isUnavailable(targetId)) throw new Error("SESSION_UNAVAILABLE");
      plugin.assertTarget();
      recordNativePluginSessionMessage(targetSession.engine, input, messageId);
      publishMessage();
    });
    return { messageId, status: recorded ? "completed" : "queued" };
  }
  // Neither the sending run's permission nor the target's own may be exceeded.
  const sent = sourceSession ? lastRunPermission(sourceSession, sourceSession.id) : "default";
  workOrder?.admitting();
  const admitted = (await host.admitBackground?.(targetSession, sent)) ?? {
    permissionMode: heldRunPermission(targetSession, sent),
  };
  workOrder?.admitted();
  assertStillAuthorized();
  // The background decision for an unregistered team member only has
  // defaults. Bind that member’s own approved model once, before publishing
  // the assignment. A registered peer keeps its Host-admitted settings.
  const profileModel =
    !targetAlreadyExists && input.teamId && input.target.workspaceProfile && targetSlice.cwd
      ? nativeProfileModel(
          targetSlice.cwd,
          input.target.workspaceProfile,
          targetSlice.projectTrusted,
        )
      : undefined;
  const wake =
    plugin &&
    createNativePluginWakeOptions(
      plugin,
      messageId,
      () => !manager.isUnavailable(targetId) && !targetSession.wasCancelledSinceLastTurn(),
    );
  wake?.assertCanStart();
  const teamPort = sourceSession && input.teamId && !plugin ? input.teamPort : undefined;
  // The lead can still edit or withdraw an assignment that waits. Like a user's
  // own queued message, it joins the conversation once its run starts, in the
  // words it runs with. One that is withdrawn never appears there.
  let waiting = !!teamPort && (targetSession.isBusy() || targetSession.queueDepth() > 0);
  const showWaiting = () => {
    if (!waiting) return;
    waiting = false;
    publishMessage();
  };
  const tracker = trackSessionMessage(input, messageId, {
    start: () => {
      if (plugin) publishMessage();
      host.observeRunBoundary("start");
    },
    end: () => host.observeRunBoundary("end"),
    notify: (event) => {
      // It failed before its run. The error needs the assignment it is about.
      showWaiting();
      host.notify(event);
    },
    enqueueResult: host.enqueueResult,
    wake: host.wake,
  });
  if (!plugin && !waiting) publishMessage();
  // A draft dispatched by the coordinator has no renderer request id. Mint
  // its private proof only after the Host resolves the target's workspace
  // and admits its run. A conflicting or resumed run cannot emit a creation.
  const context = targetSlice.workspaceContext;
  const creation =
    !targetAlreadyExists && input.teamId && targetSlice.cwd && context && host.onTeamSessionCreated
      ? {
          sessionId: targetId,
          teamId: input.teamId,
          ...profileModel,
          projectId: context.projectId,
          rootId: context.sessionMainRootId,
          cwd: targetSlice.cwd,
          proofId: randomUUID(),
        }
      : undefined;
  const epoch = sourceSession?.cancellationEpoch;
  let line: ReturnType<NonNullable<typeof input.teamPort>> | undefined;
  if (sourceSession && teamPort) {
    line = teamPort({
      messageId,
      queue: targetSession.teamQueueHandle(() => line?.contact, message => { input.message = message; }),
      current: () =>
        manager.get(input.sourceSessionId) === sourceSession &&
        sourceSession.cancellationEpoch === epoch &&
        manager.get(targetId) === targetSession && !manager.isUnavailable(targetId) &&
        !manager.isUnavailable(input.sourceSessionId),
      publish: host.enqueueResult,
    });
  }
  const run = targetSession.enqueueTurn(input.message, {
    cwd: targetSlice.cwd,
    workspaceContext: targetSlice.workspaceContext,
    // A planned Session needs its renderer-selected initial profile. Once a
    // Session exists, omitting this field makes Engine use the target's own
    // persisted binding, so a stale source catalog cannot switch it back.
    workspaceProfile: targetAlreadyExists ? undefined : input.target.workspaceProfile,
    // Only a newly materialized peer can acquire the launch's display group.
    sessionMessageTeamId: targetAlreadyExists ? undefined : input.teamId,
    teamAssignment: tracker.decisions,
    teamContact: line?.contact,
    captureSessionV2Creation: creation?.proofId,
    sessionMessageOrigin: creation && !host.workspaceBridgeEnabled ? "hub" : undefined,
    sessionMessageTargets: input.catalog,
    trigger: "host_message",
    ...admittedTurnOpts(profileModel ? { ...admitted, ...profileModel } : admitted),
    ...wake,
    onStream: (event: StreamEvent) => {
      showWaiting();
      if (
        creation &&
        event.type === "session_started" &&
        !("agentId" in event) &&
        event.sessionId === targetId &&
        event.createdSessionAt !== undefined
      ) {
        host.onTeamSessionCreated?.({ ...creation, createdAt: event.createdSessionAt });
      }
      tracker.observe(event);
      host.observeStream(event);
      host.notify(event);
    },
    approvalRouter: host.approvalRouter,
  });
  if (line) void run.then(line.close, line.close);
  workOrder?.queued();
  const receipt = tracker.acknowledge(run);
  // A queued/started acknowledgement can precede the report by hours.
  // Release this exact lead only after the tracker has processed the turn.
  if (input.teamId && !plugin) sourceSession?.trackMemberTurn(run);
  return receipt;
}
