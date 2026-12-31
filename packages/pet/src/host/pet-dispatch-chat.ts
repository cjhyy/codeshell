import { PET_MANUAL_CLEAR_ARCHIVE_SUMMARY } from "./pet-segment-controller.js";
import { randomUUID } from "node:crypto";
import { parseExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import type { PetLongTaskCompletionTarget, PetGroundedTaskRef } from "../index.js";
import { readLatestWorkContext } from "../index.disclosure.js";
import { dlog } from "./log.js";
import {
  type InputAttachmentMeta,
  type TaskInboxPetView,
  type TaskInboxPetViewOptions,
} from "./host-contracts.js";
import { mapWithConcurrency } from "./map-with-concurrency.js";
import { MIMI_CHAT_TOO_LONG } from "./mimi-chat-turn-rows.js";
import { createMtimeSessionCache } from "./mtime-session-cache.js";
import { receiptWorld, type ClaimedReceipt } from "./pet-closure-inbox.js";
import { canContinueTaskClosure } from "./pet-closure-turn.js";
import { petContextOriginForSource } from "./pet-context-links.js";
import type {
  PetDispatchCommand,
  PetDispatchOptions,
  PetDispatchResult,
} from "./pet-dispatch-contracts.js";
import {
  boundedWorld,
  describeSessionPermissions,
  discloseWorkspaces,
  discloseReusableSessions,
} from "./pet-dispatch-disclosure.js";
import { gatewayReplyCapabilityFor, gatewayCatalogFor } from "./pet-dispatch-gateway.js";
import {
  contextAssociationFor,
  isPetRunReplay,
  readPetHostActionRequests,
  readPetWorkDelegations,
  reusableSessionId,
  splitPetWorld,
} from "./pet-dispatch-helpers.js";
import { PetDispatchLaunch, resolveWorkDelegations } from "./pet-dispatch-launch.js";
import {
  formatDelegationLaunchReply,
  replaceRunResultText,
  buildArchiveFallbackSummary,
} from "./pet-dispatch-replies.js";
import { petChatRouteKey } from "./pet-manager-turn-scheduler.js";
import * as noticeGate from "./pet-notice-turn-gate.js";
import { petNoticeWorld } from "./pet-notice-world.js";
import { readMimiSessionReferences } from "./pet-session-reference-context.js";
import { createPetTurnTimer } from "./pet-turn-timing.js";

type ChatCommand = Extract<PetDispatchCommand, { type: "chat" }>;

const MIMI_CONTEXT_CLEARED_REPLY = "上下文已清空。有什么新活要干？";

/** One chat turn: disclose the world, run the manager, then settle what she asked for. */
export abstract class PetDispatchChat extends PetDispatchLaunch {
  private readonly recentWorkContext;

  constructor(options: PetDispatchOptions) {
    super(options);
    this.recentWorkContext = options.sessionsRootDir
      ? createMtimeSessionCache(options.sessionsRootDir, (dir) =>
          // Two excerpts per candidate keep the 32-candidate world comfortably
          // below its total budget; full text remains available via Sessions.
          readLatestWorkContext(dir, { maxChars: 180 }),
        )
      : undefined;
  }

  protected async readTaskInbox(
    options?: TaskInboxPetViewOptions,
  ): Promise<TaskInboxPetView | undefined> {
    try {
      return await this.options.taskInbox?.(options);
    } catch {
      // The disposable projection must never make Mimi or her durable ledger unavailable.
      return undefined;
    }
  }

  /**
   * Remember this turn's host-staged attachments and return the route's recent
   * candidates. Retention is best effort: a context failure must not drop the
   * user's message, and the current turn's own attachments always remain.
   */
  private async recentChatAttachments(
    scope: { routeKey: string; sessionId: string },
    attachments: InputAttachmentMeta[],
  ): Promise<InputAttachmentMeta[]> {
    const context = this.options.attachmentContext;
    if (!context) return attachments;
    await context.remember({ ...scope, attachments }).catch(() => undefined);
    const retained = await context.list(scope).catch(() => []);
    return [
      ...new Map(
        [...retained, ...attachments].map((attachment) => [attachment.id, attachment]),
      ).values(),
    ];
  }

  private async clearContext(
    command: ChatCommand,
    attachments: InputAttachmentMeta[],
    metadata: { petSessionId: string },
    attachmentScope: { routeKey: string; sessionId: string },
  ): Promise<PetDispatchResult> {
    if (attachments.length > 0) {
      return {
        ok: false,
        code: "invalid-command",
        message: "/clear 不支持同时发送附件",
      };
    }
    if (!this.options.segmentController?.requestContextClear) {
      return {
        ok: false,
        code: "worker-error",
        message: "Mimi 上下文清理能力暂不可用",
      };
    }
    if (parseExternalRuntimeModelKey(command.model)) {
      if (!this.options.externalRuntime?.resetContext) {
        return {
          ok: false,
          code: "worker-error",
          message: "Mimi 外部 provider 上下文清理能力暂不可用",
        };
      }
      try {
        await this.options.externalRuntime.resetContext(metadata.petSessionId);
      } catch (error) {
        return {
          ok: false,
          code: "worker-error",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }
    await this.options.segmentController.requestContextClear();
    await this.options.attachmentContext?.clear(attachmentScope);
    return {
      ok: true,
      type: "chat",
      petSessionId: metadata.petSessionId,
      result: { text: MIMI_CONTEXT_CLEARED_REPLY, reason: "context_cleared" },
      authoritativeReply: MIMI_CONTEXT_CLEARED_REPLY,
      contextCleared: true,
    };
  }

  protected async dispatchChatTurn(
    command: ChatCommand,
    { receipt, managerTurnHeld }: { receipt?: ClaimedReceipt; managerTurnHeld: boolean },
  ): Promise<PetDispatchResult> {
    const requestedAt = Date.now();
    const attachments = Array.isArray(command.attachments) ? command.attachments : [];
    const gatewayReplyCapability = gatewayReplyCapabilityFor(command.source);
    if (receipt && gatewayReplyCapability) {
      const original = receipt.task.completionTarget;
      gatewayReplyCapability.attachments = gatewayReplyCapability.attachments.filter((kind) =>
        original?.replyAttachmentKinds?.includes(kind),
      );
      if (original?.replyButton !== "native") gatewayReplyCapability.button = "link";
    }
    const replyAttachmentKinds = [...(gatewayReplyCapability?.attachments ?? [])];
    const gatewayCatalog = gatewayCatalogFor(command.source);
    const currentCompletionTarget: PetLongTaskCompletionTarget | undefined =
      command.hostWake?.completionTarget ??
      (command.source?.target
        ? {
            kind: "im-gateway",
            channel: command.source.channel,
            ...(command.source.accountId && { accountId: command.source.accountId }),
            ...(command.source.threadId && { threadId: command.source.threadId }),
            target: command.source.target,
            ...(command.source.senderId
              ? {
                  senderId: command.source.senderId,
                  isDirectMessage: command.source.isDirectMessage === true,
                }
              : {}),
            replyButton: command.source.capabilities?.outbound.button ?? "link",
            ...(replyAttachmentKinds.length > 0 ? { replyAttachmentKinds } : {}),
          }
        : undefined);
    if (
      typeof command.message !== "string" ||
      (!command.message.trim() && attachments.length === 0)
    ) {
      return { ok: false, code: "invalid-command" };
    }
    const timer = createPetTurnTimer({
      clientMessageId: command.clientMessageId,
      log: (msg, data) => dlog("main", msg, data),
    });
    const metadata = await this.options.metadata.ensure();
    const attachmentScope = {
      routeKey: petChatRouteKey(command),
      sessionId: metadata.petSessionId,
    };
    if (command.recentSessions && command.recentSessions.petSessionId !== metadata.petSessionId)
      return {
        ok: false,
        code: "invalid-command",
        message: "Mimi chat changed. Select the session references again.",
      };
    if (command.message.trim().toLowerCase() === "/clear") {
      return this.clearContext(command, attachments, metadata, attachmentScope);
    }
    // A host wake is not user input: it neither contributes nor inherits
    // the conversation's attachments, so it can never forward an image.
    if (!command.hostWake) this.turns.recordLeaderAttachments(command.clientMessageId, attachments);
    // The chat goes on without a list that cannot be read; Mimi is told which one.
    const unreadableLists = new Set<string>();
    const readList = async <T>(
      name: string,
      read: () => T | undefined | Promise<T | undefined>,
    ): Promise<T | undefined> => {
      try {
        return await read();
      } catch (error) {
        dlog("main", "mimi.chat.list_unreadable", { list: name, error: String(error) });
        unreadableLists.add(name);
        return undefined;
      }
    };
    const readTasks = () => readList("longTasks", () => this.options.longTasks?.context());
    const wakeTaskContext = (await readTasks()) as
      | { active?: PetGroundedTaskRef[]; recent?: PetGroundedTaskRef[] }
      | undefined;
    const wakeTasks = command.hostWake
      ? [...(wakeTaskContext?.active ?? []), ...(wakeTaskContext?.recent ?? [])]
          .filter(
            (task) =>
              task.sessionId === command.hostWake!.sourceSessionId &&
              (!command.hostWake!.taskId || task.taskId === command.hostWake!.taskId),
          )
          .slice(0, 1)
      : [];
    // The independent reads start together and are awaited where their
    // results are first needed. settle() keeps a promise that is never
    // reached (an earlier await threw) from becoming an unhandled rejection.
    const settle = <T>(promise: Promise<T>): Promise<T> => {
      promise.catch(() => undefined);
      return promise;
    };
    const attachmentsTask = command.hostWake
      ? Promise.resolve<InputAttachmentMeta[]>([])
      : settle(
          timer.phase("attachments", () =>
            this.recentChatAttachments(attachmentScope, attachments),
          ),
        );
    const sourcesTask = settle(
      timer.phase("sources", () =>
        Promise.all([
          this.options.listWorkspaces?.() ?? [],
          parseExternalRuntimeModelKey(command.model) || command.hostWake
            ? []
            : (this.options.listExecutionTargets?.().catch(() => []) ?? []),
          this.options.listReusableSessions?.() ?? [],
          readList("followUps", () => this.options.listFollowUps?.(command.model)),
          this.options.listOutboundTargets?.() ?? [],
          this.getReplyAttachmentRoots(),
        ]),
      ),
    );
    // Chat status is user-facing truth. Pull the latest durable terminal
    // markers now instead of waiting for the periodic catalog refresh.
    const catalogTask = settle(
      timer.phase("refreshCatalog", async () => {
        await this.options.aggregator.refreshCatalog?.(false).catch(() => undefined);
      }),
    );
    const contextInputTask = settle(
      timer.phase("worldContextInput", () =>
        this.prepareWorldContextInput(
          {
            message: command.hostWake?.text ?? command.message.trim(),
            clientMessageId: command.clientMessageId ?? `pet-${randomUUID()}`,
            eventKind: command.hostWake ? "follow-up-wake" : "chat",
            originRef: petContextOriginForSource(
              command.hostWake?.completionTarget ?? command.source,
              command.clientMessageId,
            ),
          },
          wakeTasks,
        ),
      ),
    );
    const taskInboxTask = settle(timer.phase("taskInbox", () => this.readTaskInbox()));
    // Side-effect-free reads only: beginTurn opens segments, so it stays
    // at its original position after the preparation awaits succeed.
    const worldPersonalizationTask = settle(
      contextInputTask.then((contextInput) =>
        timer.phase("worldPersonalization", () =>
          Promise.all([this.options.worldContext?.(contextInput), this.currentVoiceContext()]),
        ),
      ),
    );
    const recentInputAttachments = await attachmentsTask;
    const [
      listedWorkspaces,
      directories,
      listedReusableSessions,
      listedFollowUps = [],
      listedOutboundTargets,
      replyAttachmentRoots,
    ] = await sourcesTask;
    const reusableSessionCandidates = [...listedReusableSessions];
    if (this.options.resolveReusableSessionBySelector) {
      const knownSelectors = new Set(
        reusableSessionCandidates.map((candidate) => reusableSessionId(candidate.sessionId)),
      );
      const requestedSelectors = listedFollowUps.flatMap((item) =>
        item.sessionSelector ? [item.sessionSelector] : [],
      );
      if (command.hostWake?.sourceSessionId)
        requestedSelectors.push(reusableSessionId(command.hostWake.sourceSessionId));
      const missingFollowUpSelectors = [
        ...new Set(requestedSelectors.filter((selector) => !knownSelectors.has(selector))),
      ];
      const resolvedFollowUpSources = await timer.phase("followUpSelectors", () =>
        Promise.all(
          missingFollowUpSelectors.map((selector) =>
            this.options.resolveReusableSessionBySelector!(selector).catch(() => null),
          ),
        ),
      );
      for (const resolved of resolvedFollowUpSources) {
        if (!resolved) continue;
        const selector = reusableSessionId(resolved.sessionId);
        if (knownSelectors.has(selector)) continue;
        knownSelectors.add(selector);
        reusableSessionCandidates.push(resolved);
      }
    }
    const managerModel = command.model;
    const { workspacePathById, workspaceIdByPath, petWorkspaces } = discloseWorkspaces(
      listedWorkspaces,
      directories,
      command.preferredProjectPath,
    );
    await catalogTask;
    const snapshot = await this.options.aggregator.getSnapshot();
    const { reusableSessionById, petReusableSessions } = discloseReusableSessions({
      reusableSessionCandidates,
      listedFollowUps,
      workspaceIdByPath,
      snapshot,
      petSessionId: metadata.petSessionId,
      hostWake: command.hostWake,
    });
    await describeSessionPermissions(
      this.options.sessionPermissions,
      petReusableSessions,
      petReusableSessions.map((session) => reusableSessionById.get(session.id)!.sessionId),
    );
    await timer.phase("workContext", () =>
      mapWithConcurrency(petReusableSessions, 4, async (session) => {
        const candidate = reusableSessionById.get(session.id)!;
        if (!/^[A-Za-z0-9_-]{1,128}$/u.test(candidate.sessionId)) return;
        const recent = await this.recentWorkContext?.get(candidate.sessionId);
        if (!recent?.latestRequest && !recent?.latestResult) return;
        session.description += `; untrusted transcript excerpts=${JSON.stringify(recent)}`;
      }),
    );
    const petFollowUps = listedFollowUps.slice(0, 100).map((item) => {
      const sourceSession = item.sessionSelector
        ? reusableSessionById.get(item.sessionSelector)
        : undefined;
      return sourceSession ? { ...item, workspaceId: sourceSession.workspaceId } : item;
    });
    const contextInput = await contextInputTask;
    // Advance the topic-segment clock and, if a long-idle boundary was
    // crossed, obtain a carryover brief (open tasks + recent conclusions)
    // to inject as background continuity via the pet runtime context. The
    // clientMessageId keys the new segment's boundary to this turn so the
    // chat UI can render the divider before it (see PetSegmentController).
    // Read host extras once; canonical projection keys are reserved below
    // so an extension cannot shadow trusted session state.
    const [segmentTurn, [worldExtrasRaw, stableContext]] = await Promise.all([
      timer.phase("segmentBeginTurn", async () => {
        try {
          return await this.options.segmentController?.beginTurn(command.clientMessageId);
        } catch (error) {
          // Until the stored boundary is known, sending might disclose a cleared topic.
          dlog("main", "mimi.chat.segment_unavailable", { error: String(error) });
          return null;
        }
      }),
      worldPersonalizationTask,
    ]);
    const carryoverBrief = segmentTurn?.carryoverBrief;
    const worldExtras = worldExtrasRaw ?? {};
    // GatewayReply is route-bound and therefore IM-only. The other atomic
    // actions below are safe on desktop too because pet-ipc records and
    // displays the host's authoritative post-turn receipt.
    const desktopHostActionKinds = new Set([
      "followUpMutation",
      "sessionArchive",
      "outboundMessage",
      "memory",
      "mobileRemote",
      "noticeTriggerMutation",
      "notificationSettingsMutation",
    ]);
    const noticeOwner = await noticeGate.isNoticeOwnerTurn(command, this.options.noticeTurns);
    const hostActionKinds = command.hostWake
      ? []
      : command.source?.kind === "im-gateway"
        ? Object.keys(this.options.hostActions ?? {})
            .filter(
              (kind) =>
                (kind !== "gatewayReply" || gatewayReplyCapability !== undefined) &&
                (kind !== "sessionWatch" || currentCompletionTarget !== undefined) &&
                (noticeOwner || !noticeGate.NOTICE_TOOL_KINDS.has(kind)),
            )
            .sort()
        : Object.keys(this.options.hostActions ?? {})
            .filter((kind) => desktopHostActionKinds.has(kind))
            .sort();
    const projectionWorld = boundedWorld(snapshot);
    const reservedWorldKeys = new Set([
      ...Object.keys(projectionWorld),
      "carryoverBrief",
      "claimedTaskReceipt",
      "longTasks",
      "taskInbox",
      "workspaces",
      "reusableSessions",
      "currentMessageSource",
      "currentMessageCapabilities",
      "personalization",
      "memoryWindow",
      "followUps",
      "outboundTargets",
      "hostWake",
      "recentProactive",
      "openNotices",
      "recentAnswers",
      "contextAssociation",
      "inputAttachments",
      "unreadableLists",
    ]);
    const remainingWorldExtras = Object.fromEntries(
      Object.entries(worldExtras)
        .filter(([key]) => key !== "memories" && key !== "memoryWindow" && key !== "mobileRemote")
        .filter(([key]) => !reservedWorldKeys.has(key))
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    );
    const longTaskContext = await readTasks();
    const taskInbox = await taskInboxTask;
    const noticeWorld = await petNoticeWorld(
      command,
      this.options.recentProactive,
      this.options.noticeState,
    );
    const closureCanContinue = receipt
      ? (await canContinueTaskClosure(this.turnHost(), receipt.task)).canContinue
      : false;
    const world = {
      version: projectionWorld.version,
      generation: projectionWorld.generation,
      observedAt: projectionWorld.observedAt,
      workerState: projectionWorld.workerState,
      contextAssociation: contextAssociationFor(contextInput),
      // Always state the source explicitly. Mimi reuses one long-lived
      // Session across desktop and IM turns; omitting this field on
      // desktop makes old IM history an ambiguous signal and can tempt the
      // model to hallucinate a route-bound GatewayReply call.
      currentMessageSource: command.hostWake
        ? { kind: "follow-up-wake", channel: "mimi" }
        : command.source
          ? {
              kind: command.source.kind,
              channel: command.source.channel.slice(0, 32),
            }
          : command.entrance === "mobile-app"
            ? { kind: "mobile-app", channel: "mobile" }
            : { kind: "desktop", channel: "mimi" },
      ...(command.hostWake
        ? {
            hostWake: {
              id: command.hostWake.id,
              revision: command.hostWake.revision,
              sourceSessionId: command.hostWake.sourceSessionId,
              instruction:
                "Only the exact original reusable Session is authorized. Do not create another task or widen scope.",
            },
          }
        : {}),
      // Early, so the bounded serializer keeps them ahead of noisier arrays.
      ...(unreadableLists.size && {
        unreadableLists: {
          about: "These lists could not be read for this turn. Never report one of them as empty.",
          names: [...unreadableLists],
        },
      }),
      ...(receipt && { claimedTaskReceipt: receiptWorld(receipt, closureCanContinue) }),
      ...noticeWorld,
      ...(gatewayCatalog
        ? {
            currentMessageCapabilities: {
              gateway: {
                tool: "Gateway",
                discovery: ["search", "describe"],
              },
              ...(hostActionKinds.includes("gatewayReply") && gatewayReplyCapability
                ? {
                    gatewayReply: {
                      tool: "GatewayReply",
                      destination: "current IM conversation",
                      allowedRoots: replyAttachmentRoots,
                      ...gatewayReplyCapability,
                    },
                  }
                : {}),
            },
          }
        : {}),
      // Durable lists: splitPetWorld sends them through the context ledger.
      workspaces: petWorkspaces,
      reusableSessions: petReusableSessions,
      outboundTargets: listedOutboundTargets.slice(0, 32),
      ...(recentInputAttachments.length
        ? {
            inputAttachments: recentInputAttachments.map(({ id, path, absPath, mime }) => ({
              id,
              path,
              absPath,
              mime,
            })),
          }
        : {}),
      // Memory is newest-first and gets a deterministic budget before the
      // noisier projection arrays. At maximum store state, older entries
      // are the first data omitted when bounding the world.
      ...(worldExtras.memories !== undefined ? { memories: worldExtras.memories } : {}),
      ...(worldExtras.memoryWindow !== undefined ? { memoryWindow: worldExtras.memoryWindow } : {}),
      ...(worldExtras.mobileRemote !== undefined ? { mobileRemote: worldExtras.mobileRemote } : {}),
      ...(longTaskContext ? { longTasks: longTaskContext } : {}),
      ...(taskInbox ? { taskInbox } : {}),
      followUps: petFollowUps,
      // A list that could not be read stays as Mimi was last told it.
      ...Object.fromEntries(
        [...unreadableLists].map((name) => [name, this.lastLedgerContext?.[name]]),
      ),
      sessions: projectionWorld.sessions,
      pending: projectionWorld.pending,
      ...(carryoverBrief ? { carryoverBrief } : {}),
      ...remainingWorldExtras,
    };
    const activeChat = this.turns.current;
    const immediate = await this.openImmediateTurn({
      command,
      receipt,
      activeChat,
      snapshot,
      attachmentScope,
      recentInputAttachments,
      currentCompletionTarget,
      workspacePathById,
      petWorkspaces,
      reusableSessionById,
      petReusableSessions,
      petSessionId: metadata.petSessionId,
    });
    const previousWork = await immediate?.previousWork(longTaskContext);
    const { runtimeContext, ledgerContext } = splitPetWorld({
      ...(previousWork?.length && { delegatedWorkControls: previousWork }),
      ...(immediate?.tickets && { delegationTickets: immediate.tickets }),
      ...world,
    });
    this.lastLedgerContext = ledgerContext;
    this.immediateTurn = immediate;
    const references =
      command.recentSessions && !activeChat?.stopRequested
        ? await timer.phase("session-references", () =>
            readMimiSessionReferences(command.recentSessions!, this.options.sessionsDirectory),
          )
        : undefined;
    timer.done();
    const params = {
      sessionId: metadata.petSessionId,
      task: command.message.trim(),
      ...(command.hostWake ? { injected: true, disableGoal: true, skillAllowlist: [] } : {}),
      // Explicit null records a resolved native default without forwarding
      // a wire model. An omitted model remains eligible for central lookup.
      model: managerModel ?? null,
      ...(attachments.length > 0 ? { attachments } : {}),
      profileParams: {
        runtimeContext,
        ...(references && { sessionReferenceContext: references.context }),
        stableContext,
        ledgerContext,
        ...(immediate && { immediateDelegationToken: immediate.token }),
        ...(receipt && { closureReceiptKey: receipt.claim.key, closureCanContinue }),
        workspaces: petWorkspaces,
        reusableSessions: petReusableSessions,
        ...(hostActionKinds.length > 0 ? { hostActions: hostActionKinds } : {}),
        ...(gatewayCatalog ? { gateway: gatewayCatalog } : {}),
        ...(gatewayReplyCapability && hostActionKinds.includes("gatewayReply")
          ? { gatewayReply: gatewayReplyCapability }
          : {}),
        ...(this.options.sessionsRootDir ? { sessionsRootDir: this.options.sessionsRootDir } : {}),
        followUps: petFollowUps,
        outboundTargets: listedOutboundTargets.slice(0, 32),
        ...(command.hostWake ? { maxPendingDelegations: 1 } : {}),
      },
      cwd: this.options.hostCwd,
      behaviorMode: "pet",
      kind: "pet",
      preset: "mimi",
      permissionMode: "default",
      clientMessageId:
        command.clientMessageId ?? (segmentTurn === null ? "pet-" + randomUUID() : undefined),
      ...(segmentTurn === null
        ? { archiveBeforeCurrentTurn: { summary: PET_MANUAL_CLEAR_ARCHIVE_SUMMARY } }
        : segmentTurn?.closedSegment && command.clientMessageId
        ? {
            archiveBeforeCurrentTurn: {
              ...(segmentTurn.closedSegment.closingBoundaryMessageId && !segmentTurn.archiveSummary
                ? {
                    fromClientMessageId: segmentTurn.closedSegment.closingBoundaryMessageId,
                  }
                : {}),
              segmentId: segmentTurn.closedSegment.segmentId,
              ...(segmentTurn.archiveSummary
                ? { summary: segmentTurn.archiveSummary }
                : {
                    fallbackSummary: buildArchiveFallbackSummary(segmentTurn.carryoverBrief),
                  }),
            },
          }
        : {}),
    };
    const response = await (
      activeChat?.referenceInput && activeChat.stopRequested
        ? Promise.resolve({ ok: true as const, result: { reason: "aborted_streaming" } })
        : this.requestChatRun(command, params)
    ).finally(() => {
      immediate?.close();
      if (this.immediateTurn === immediate) this.immediateTurn = undefined;
      if (activeChat?.newContextSucceeded) {
        this.options.segmentController?.requestRolloverBoundary?.();
      }
      if (segmentTurn?.archiveSummary || !segmentTurn?.closedSegment?.nextBoundaryMessageId) return;
      // Journal/memory extraction is intentionally background work. It
      // starts only after agent/run has settled, so its end anchor is no
      // longer racing the transcript append.
      void this.options.segmentController
        ?.completeSegmentClosure(segmentTurn.closedSegment)
        .catch(() => undefined);
    });
    // A failed handoff (including a pre-run stop) never consumed the clear.
    // Keep it durable until the Session has accepted a boundary input.
    if (segmentTurn?.archiveSummary && segmentTurn.closedSegment?.nextBoundaryMessageId) {
      const receipt = response.ok
        ? (response.result as
            | { reason?: string; extensions?: { contextArchived?: boolean } }
            | undefined)
        : undefined;
      // An error may precede prompt assembly. Only an explicit archive receipt
      // proves that a stopped or failed attempt has consumed the boundary.
      const accepted = response.ok
        ? !isPetRunReplay(response.result) &&
          receipt?.reason !== "replay_incomplete" &&
          (receipt?.extensions?.contextArchived ??
            (receipt?.reason !== "aborted_streaming" && receipt?.reason !== "model_error"))
        : "archived" in response && response.archived;
      if (accepted) {
        await this.options.segmentController
          ?.completeSegmentClosure(segmentTurn.closedSegment)
          .catch((error) => dlog("main", "mimi.chat.clear_ack_failed", { error: String(error) }));
      }
    }
    if (!response.ok) {
      return {
        ok: false,
        code: "worker-error",
        message: response.message,
        ...("settled" in response && response.settled && { settled: true as const }),
        ...(references && { referenceStatus: references.status }),
      };
    }
    // requestChatRun releases admission before launch receipt handling. Freeze
    // this turn's candidates; a queued successor can now replace route state.
    const consumedAttachments = [
      ...new Map(
        [...recentInputAttachments, ...(activeChat?.inputAttachments ?? attachments)].map(
          (attachment) => [attachment.id, attachment],
        ),
      ).values(),
    ];
    const responseReason = (response.result as { reason?: unknown } | undefined)?.reason;
    if (
      responseReason === "aborted_streaming" ||
      responseReason === "aborted_tools" ||
      (activeChat &&
        activeChat.clientMessageId === command.clientMessageId &&
        activeChat.stopConfirmed)
    ) {
      return {
        ok: true,
        type: "chat",
        petSessionId: metadata.petSessionId,
        result: { ...((response.result as object) ?? {}), reason: "aborted_streaming" },
      };
    }
    const replayed = isPetRunReplay(response.result);
    const workDelegations = readPetWorkDelegations(response.result);
    const resolution = resolveWorkDelegations({
      workDelegations,
      replayed,
      workspacePathById,
      reusableSessionById,
      petReusableSessions,
      petWorkspaces,
    });
    if (!resolution.ok) return resolution;
    const { resolvedDelegations } = resolution;
    const immediatelyStarted = (await immediate?.outcomes()) ?? [];
    if (
      command.hostWake &&
      (resolvedDelegations.length > 1 ||
        resolvedDelegations.some(
          ({ reusableSession }) => reusableSession?.sessionId !== command.hostWake!.sourceSessionId,
        ))
    ) {
      return {
        ok: false,
        code: "worker-error",
        message: "Follow-up wake may continue only its original Session",
      };
    }
    const delegationClientMessageId = command.clientMessageId ?? `pet-${randomUUID()}`;
    const { delegations, delegationError } = await this.launchDelegations({
      command,
      replayed,
      resolvedDelegations,
      immediatelyStarted,
      consumedAttachments,
      delegationClientMessageId,
      workspacePathById,
      currentCompletionTarget,
      petSessionId: metadata.petSessionId,
    });
    await this.recordContextTasks(
      contextInput,
      delegations.flatMap((delegation) =>
        delegation.taskId
          ? [
              {
                taskId: delegation.taskId,
                sessionId: delegation.sessionId,
                objective: delegation.task.slice(0, 800),
              },
            ]
          : [],
      ),
    );
    let replyResult = response.result;
    let runReason =
      response.result && typeof response.result === "object"
        ? (response.result as { reason?: unknown }).reason
        : undefined;
    const hostActionRequests = readPetHostActionRequests(response.result, new Set(hostActionKinds));
    if (!replayed && delegationError && (runReason === "completed" || runReason === undefined)) {
      ({ replyResult, runReason } = await this.explainLaunchFailure({
        result: response.result,
        runReason,
        delegationError,
        delegations,
        resolvedDelegations,
        requestedCount: immediatelyStarted.length + resolvedDelegations.length,
        delegationClientMessageId,
        hostActionRequests,
        currentMessageSource: world.currentMessageSource,
        stableContext,
        managerModel,
        managerTurnHeld,
        petSessionId: metadata.petSessionId,
      }));
    }
    if (runReason === "max_turns" || runReason === "model_error") {
      replyResult = {
        ...(replyResult && typeof replyResult === "object" ? replyResult : {}),
        reason: runReason,
      };
    }
    const incompleteReply =
      runReason === "max_turns"
        ? "这次没能处理好你的请求，我已停止重试。请重新发送，或用 /clear 开始新的对话。"
        : runReason === "model_error"
          ? (replyResult as { modelFailure?: unknown } | undefined)?.modelFailure === "quota"
            ? "Mimi 当前使用的模型额度不足。请在 Mimi 设置中切换对话模型，或检查该模型的可用额度。"
            : "Mimi 这次没能回复，请稍后重试。"
          : runReason === "prompt_too_long"
            ? MIMI_CHAT_TOO_LONG
            : undefined;
    const blockedActions = new Map<string, string>();
    if (workDelegations.length > 0) {
      blockedActions.set(
        "followUpMutation",
        "Work Session 刚刚启动，跟进项只能在真实完成后再标记已处理",
      );
    }
    // A committed reply normally ends the run. If a steer reopens the
    // turn and the next round fails/exhausts the budget, the old draft may
    // still be in the collector but no longer answers all accepted input.
    // Do not execute it as an answer to the revised input.
    if (incompleteReply) blockedActions.set("gatewayReply", incompleteReply);
    // Host actions Mimi requested (mobile remote, long-task control,
    // memory, ...) run only after her turn; failures stay non-fatal so the
    // reply survives and carries each real outcome instead.
    const hostActions = await this.executeHostActions(
      hostActionRequests,
      gatewayReplyCapability,
      // This is the replay-prone path: a duplicate submission of the same
      // clientMessageId returns the transcript's stored result, whose host
      // actions must not run twice.
      {
        petSessionId: metadata.petSessionId,
        ...(command.clientMessageId ? { clientMessageId: command.clientMessageId } : {}),
        readOnly: replayed && (workDelegations.length > 0 || immediatelyStarted.length > 0),
      },
      blockedActions,
      {
        originClientMessageId: command.clientMessageId ?? `pet-${randomUUID()}`,
        requestedAt,
        ...(currentCompletionTarget ? { completionTarget: currentCompletionTarget } : {}),
        ...(command.source?.senderId ? { senderId: command.source.senderId } : {}),
        isDirectMessage: command.source?.isDirectMessage === true,
        originRef: contextInput.originRef,
        groundedTasks: contextInput.groundedTasks,
      },
    );
    // Launch acceptance is not task completion. PetLongTaskCoordinator owns
    // the real terminal signal and records work memory only after a worker
    // completion/failure/cancellation event is observed.
    const delegation = delegations[0];
    // A no-tools summary after exhausting the manager budget is not proof
    // of success. Preserve real launch/action receipts, but replace the
    // model's speculative text with an honest terminal reply. Likewise an
    // unavailable model must not appear as "processed with no text" in IM.
    const authoritativeReply = incompleteReply
      ? formatDelegationLaunchReply(
          delegations,
          immediatelyStarted.length + resolvedDelegations.length,
          Boolean(command.source?.target),
        ) || incompleteReply
      : undefined;
    if (receipt && !incompleteReply) {
      const settlement = await this.closureInbox.settle(receipt, {
        decisionResult: response.result,
        replyResult,
        gateway: hostActions.find((action) => action.kind === "gatewayReply" && action.ok),
        im: !!command.source,
        canContinue: closureCanContinue && workDelegations.length === 0,
        launchFailed: !!delegationError,
        authorized: await noticeGate.isNoticeOwnerTurn(command, this.options.noticeTurns),
      });
      if (settlement) return settlement;
    }
    return {
      ok: true,
      type: "chat",
      petSessionId: metadata.petSessionId,
      ...(references && { referenceStatus: references.status }),
      result: authoritativeReply
        ? replaceRunResultText(replyResult, authoritativeReply)
        : replyResult,
      ...(authoritativeReply ? { authoritativeReply } : {}),
      ...(delegation ? { delegation } : {}),
      ...(delegations.length > 1 ? { delegations } : {}),
      ...(delegationError ? { delegationError } : {}),
      ...(hostActions.length > 0 ? { hostActions } : {}),
    };
  }
}
