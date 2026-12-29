import type { DesktopExternalRuntimeTurnInput } from "./external-runtime-turn.js";
import { join } from "node:path";
import { CodexWriterOccupied } from "../codex/runtime.js";
import { codexWriterConflict } from "./writer-recovery.js";
import { randomUUID } from "node:crypto";
import { type ExternalRuntimeAuthority } from "./external-runtime-authority.js";
import {
  type ExternalRuntimeOperationRun,
  EXTERNAL_UNVERIFIED_WRITE_NOTICE,
} from "./external-runtime-operations.js";
import {
  bindExternalRuntimeProfileWithBasis,
  externalRuntimeProfileInstructions,
  liveExternalRuntimeProfileCurrent,
  externalRuntimeProfileTarget,
  persistedExternalRuntimeProfile,
  readExternalRuntimeProfileOverrides,
  requestedExternalRuntimeProfile,
} from "./external-runtime-profile.js";
import { ceilingPermissionMode } from "./external-runtime-permission-ceiling.js";
import { requestedProfileChoice } from "./external-runtime-profile-choice.js";
import { ExternalRunEnvelope } from "./external-runtime-run-envelope.js";
import { dlog } from "./log.js";
import { captureExternalRuntimeToolTurn } from "./external-runtime-tool-turn.js";
import {
  assertClientSessionId,
  externalRuntimeModelKeyFromProvider,
  localExternalRuntimeModelKey,
} from "@cjhyy/code-shell-core/browser/session";
import { externalApprovalCapture } from "./external-runtime-approval-turn.js";
import { observedLifecycle } from "./external-runtime-views.js";
import {
  createExternalRuntimeToolSurface,
  externalConfiguredMcpOptions,
  externalToolHostContext,
  externalRuntimePermissionPolicy,
} from "./external-runtime-tool-profile.js";
import {
  externalAskUser,
  externalRuntimeApprovalOptions,
  prepareExternalRuntimeApprovals,
} from "./external-runtime-native-approvals.js";
import {
  runtimeUsageAccounting,
  startExternalRuntimeSession,
  type ExternalRuntimeSession,
} from "../index.js";
import {
  SessionManager,
  type StreamEvent,
  type TerminalReason,
  type ToolVisibilityInputs,
} from "@cjhyy/code-shell-core/extension";
import { sessionsRoot, canonicalKey } from "@cjhyy/code-shell-core/extension/host";
import {
  assertLocalRuntimeSelection,
  connectExternalRuntimeProvider,
  needsRuntimeLaunchRenewal,
  prepareExternalRuntimeProvider,
} from "./external-runtime-launch.js";
import {
  bindExternalRuntimeOutput,
  ExternalRuntimeSessionRecorder,
  type ExternalRuntimeTurnOutcome,
} from "./external-runtime-state.js";
import { assertCurrentAcpBinding, establishAcpBinding } from "./external-runtime-binding-commit.js";
import { readExternalRuntimeBinding } from "./external-runtime-binding.js";
import {
  bindingTarget,
  bindingUnavailable,
  resolveRuntimeBinding,
} from "./external-runtime-binding-identity.js";
import { resolveExternalRuntimeContinuation } from "./external-runtime-continuation.js";
import {
  normalizeExternalSubmission,
  readRuntimeSubmission,
} from "./external-runtime-submission.js";
import { EXTERNAL_GOAL_TOOL_CATALOG, runExternalGoalTool } from "./external-runtime-goal-tools.js";
import { composeExternalRuntimeInstructions } from "./external-runtime-instructions.js";
import { newConversationContext, replacedThreadNotice } from "./external-runtime-catch-up.js";
import type { ExternalRuntimeStartRequest } from "./external-runtime-start-request.js";
import { ExternalRuntimeSessionOwner } from "./external-runtime-session-owner.js";

/**
 * `code` of the refusal to change a runtime's model/permission/instructions
 * while its run is open. Callers branch on this, never on the message text.
 */
export const EXTERNAL_RUNTIME_CONFIGURATION_LOCKED = "EXTERNAL_RUNTIME_CONFIGURATION_LOCKED";

/** Starts, reuses or replaces a Session's physical runtime. */
export abstract class ExternalRuntimeStartup extends ExternalRuntimeSessionOwner {
  /**
   * Start (or restart) an external-runtime session.
   *
   * Refuses when the feature flag is off rather than silently falling back to the
   * native Engine: a caller that asked for Codex and got the native engine without
   * being told would be debugging the wrong thing.
   */
  start(request: ExternalRuntimeStartRequest): Promise<ExternalRuntimeSession> {
    return this.enqueueRuntimeStart(request.sessionId, () => this.startExclusive(request));
  }

  /**
   * Reuse an already-compatible runtime, otherwise replace it.
   *
   * Main-originated Panel submissions and renderer-originated chat sends do not
   * share an in-memory start cache. This method makes their common boundary
   * idempotent so the second caller cannot accidentally restart a live Codex
   * thread before sending its turn.
   */
  ensure(request: ExternalRuntimeStartRequest): Promise<ExternalRuntimeSession> {
    return this.enqueueRuntimeStart(request.sessionId, () => this.ensureExclusive(request));
  }

  /** A remote continuation cannot discard policy/instructions owned by the live Desktop runtime. */
  ensureContinuation(request: ExternalRuntimeStartRequest): Promise<ExternalRuntimeSession> {
    return this.enqueueRuntimeStart(request.sessionId, () =>
      this.ensureContinuationExclusive(request),
    );
  }

  protected ensureContinuationExclusive(request: ExternalRuntimeStartRequest) {
    const entry = this.sessions.get(request.sessionId);
    const continuation = this.continuationRequest(request);
    if (
      entry?.recorder.hasOpenRun &&
      (entry.configurationKey !== this.configurationKey(continuation) ||
        entry.profileKey !== requestedExternalRuntimeProfile(continuation))
    )
      throw Object.assign(
        new Error("Stop the running task before changing its runtime configuration"),
        { code: EXTERNAL_RUNTIME_CONFIGURATION_LOCKED },
      );
    return this.ensureExclusive(continuation, true);
  }

  protected continuationRequest(
    request: ExternalRuntimeStartRequest,
    receipt = false,
  ): ExternalRuntimeStartRequest {
    return resolveExternalRuntimeContinuation(
      request,
      this.sessions.get(request.sessionId)?.continuationConfiguration,
      this.recoveryContinuations.get(request.sessionId),
      receipt,
    );
  }

  /** Main's idempotent delivery can be acknowledged without starting a provider. */
  async lookupSubmission(
    request: ExternalRuntimeStartRequest,
    input: DesktopExternalRuntimeTurnInput,
    expectedGoal?: { goalId: string; revision: number },
  ): Promise<ExternalRuntimeTurnOutcome | undefined> {
    const { sessionId, ownerWebContentsId } = request;
    assertClientSessionId(sessionId);
    const { turnInput } = normalizeExternalSubmission(input);
    if (!turnInput.clientMessageId) return undefined;
    await this.authorizeStart(request.startAuthority);
    this.assertWindow(ownerWebContentsId);
    this.workspaceMutations.assertAvailable(sessionId);
    if (!this.isEnabled() || this.ownerClosed(request))
      throw new Error("External runtime authority is unavailable");
    const continuation = this.continuationRequest(request, true);
    const authority = this.authorities.capture(continuation, this.areHostToolsEnabled());
    let admissionRevision: string | undefined;
    if (continuation.runtimeId && continuation.runtimeId !== continuation.kind) {
      if (
        !authority.projectTrusted ||
        !this.hasLocalStartAuthority(request) ||
        !this.deps.runtimeDirectory
      ) {
        throw new Error("Local runtime receipt requires an authorized local Host workspace");
      }
      const approved = this.deps.runtimeDirectory.approvedRuntime(continuation.runtimeId);
      assertLocalRuntimeSelection(continuation, approved.descriptor);
      admissionRevision = approved.revision;
    }
    const root = sessionsRoot();
    const state = SessionManager.readSessionState(sessionId, root);
    if (!state) return undefined;
    if (
      state.sessionId !== sessionId ||
      canonicalKey(state.cwd) !== authority.mainRootKey ||
      (state.project &&
        (state.project.projectId !== authority.projectBinding?.projectId ||
          state.project.mainRootId !== authority.projectBinding?.mainRootId))
    )
      throw new Error("External runtime Session project authority changed");
    const profile = continuation.workspaceProfile ?? state.workspaceProfile;
    const configuration = this.submissionConfiguration(
      continuation,
      authority,
      profile,
      admissionRevision,
    );
    const prior = readRuntimeSubmission(
      join(root, sessionId, "transcript.jsonl"),
      sessionId,
      turnInput,
      configuration,
      expectedGoal,
    );
    const proof = state.sessionV2Creation;
    if (
      request.creation?.origin === "automation" &&
      proof?.origin === "automation" &&
      !proof.ready &&
      proof.runtime === request.kind &&
      prior?.receipt &&
      prior.reason !== "replay_incomplete" &&
      proof.occurrence === prior.receipt.operationId &&
      request.creation.occurrence === proof.occurrence &&
      state.runId === prior.receipt.turnId
    ) {
      await this.deps.creation
        ?.external({
          sessionId,
          createdAt: state.startedAt,
          proofId: proof.id,
          runtime: request.kind,
          settings: request.creation.settings,
          occurrence: proof.occurrence,
        })
        .catch(this.deps.creation.failed);
    }
    return prior;
  }

  /** Recheck the cold receipt under admission before any provider continuation. */
  async prepareSubmission(
    request: ExternalRuntimeStartRequest,
    input: DesktopExternalRuntimeTurnInput,
    expectedGoal: { goalId: string; revision: number } | undefined,
    requireContinuation: boolean,
  ): Promise<{ receipt: ExternalRuntimeTurnOutcome } | { session: ExternalRuntimeSession }> {
    const release = await this.acquireSubmission(request.sessionId);
    try {
      return await this.enqueueLifecycle(request.sessionId, async () => {
        const receipt = await this.lookupSubmission(request, input, expectedGoal);
        if (receipt) return { receipt };
        if (
          this.isSessionRunning(request.sessionId) &&
          !(await this.releaseIdle(request.sessionId))
        )
          throw new Error("当前外部会话仍在运行，请等待本轮结束后重试；未切换到 API 模型。");
        return {
          session: await (requireContinuation
            ? this.ensureContinuationExclusive(request)
            : this.ensureExclusive(request)),
        };
      });
    } finally {
      release();
    }
  }

  protected async ensureExclusive(
    request: ExternalRuntimeStartRequest,
    requireContinuation = false,
  ): Promise<ExternalRuntimeSession> {
    await this.authorizeStart(request.startAuthority);
    if (
      request.runtimeId &&
      request.runtimeId !== request.kind &&
      !this.hasLocalStartAuthority(request)
    )
      throw new Error("Locally described runtimes require an authorized local Host owner");
    this.toolPresets.beginRun(request.sessionId, request.toolProfile);
    if (!this.isEnabled()) {
      throw new Error(
        "External Agent Runtimes are disabled. Enable the `external_agent_runtime` " +
          "feature flag to run a session on an external runtime.",
      );
    }
    if (this.ownerClosed(request)) {
      throw new Error(`external runtime owner window is closed: ${request.sessionId}`);
    }
    const ownerId = request.ownerWebContentsId;
    this.assertWindow(ownerId);
    const entry = this.sessions.get(request.sessionId);
    // A faulted runtime is never reused: the caller has already been told its
    // turn failed and dropped its own binding expecting the next start to
    // replace the provider, not to hand back the one that just broke.
    if (
      entry &&
      !entry.lifecycle.faulted &&
      this.runtimeAdmissionCurrent(entry) &&
      this.authorityStillCurrent(entry.cwd, entry.authority) &&
      entry.configurationKey === this.configurationKey(request) &&
      liveExternalRuntimeProfileCurrent(entry, request)
    ) {
      await this.authorizeStart(request.startAuthority);
      if (entry.session.launchOutdated || needsRuntimeLaunchRenewal(entry.admission)) {
        if (this.isSessionRunning(request.sessionId))
          throw new Error(
            "Wait for the current external runtime turn to finish before starting another",
          );
        return this.startExclusive(request, requireContinuation, entry.session.runtimeSessionId);
      }
      if (entry.kind === "acp") {
        try {
          assertCurrentAcpBinding(
            request.sessionId,
            bindingTarget(entry.kind, entry.cwd, entry.model, entry.admission),
            entry.session.runtimeSessionId,
          );
        } catch (error) {
          await this.stopExclusive(request.sessionId).catch((cause) =>
            dlog("external-runtime", "binding.cleanup_failed", {
              sessionId: request.sessionId,
              error: String(cause),
            }),
          );
          throw error;
        }
      }
      if (request.creation?.origin === "desktop")
        await entry.recorder.registerReady(this.deps.creation);
      return entry.session;
    }
    return this.startExclusive(request, requireContinuation);
  }

  protected async startExclusive(
    request: ExternalRuntimeStartRequest,
    requireContinuation = false,
    renewalSessionId?: string,
    /** The bound thread is gone: open another with the Session's history. */
    replaceThread = false,
  ): Promise<ExternalRuntimeSession> {
    const assertHistoryCurrent = this.deps.captureHistoryWrite(request.sessionId);
    const localStart =
      request.runtimeId !== undefined &&
      request.runtimeId !== request.kind &&
      this.hasLocalStartAuthority(request);
    // Do not retain a paired socket's startup grant in the long-lived runtime
    // hooks. A disconnect after successful startup must not revoke its work.
    const { startAuthority, ...runtimeRequest } = request;
    request = runtimeRequest;
    const toolProfile = this.toolPresets.profile(request.sessionId, request.toolProfile);
    await this.authorizeStart(startAuthority);
    if (!this.isEnabled()) {
      throw new Error(
        "External Agent Runtimes are disabled. Enable the `external_agent_runtime` " +
          "feature flag to run a session on an external runtime.",
      );
    }

    const ownerId = request.ownerWebContentsId;
    this.assertWindow(ownerId);

    let authority: ExternalRuntimeAuthority;
    try {
      authority = this.authorities.capture(request, this.areHostToolsEnabled());
    } catch (error) {
      await this.stopExclusive(request.sessionId);
      throw error;
    }
    const previous =
      this.sessions.get(request.sessionId) ?? this.retainedBackgroundOwners.get(request.sessionId);
    // A new permission/root/trust scope is not a physical restart of the old grant.
    // Revoke before awaiting preflight: even a failed new start cannot keep the
    // old CLI running with authority the user has just withdrawn.
    if (previous && (!authority.projectTrusted || previous.authority.key !== authority.key)) {
      await this.stopExclusive(request.sessionId);
      await this.authorizeStart(startAuthority);
    }

    // Do not tear down a usable runtime or reserve its replacement until the
    // replacement's program and working directory have passed preflight.
    const live = this.sessions.get(request.sessionId);
    if (live && !this.runtimeAdmissionCurrent(live)) await this.stopExclusive(request.sessionId);
    const launch = await prepareExternalRuntimeProvider(
      request,
      this.prepareRuntimeLaunch,
      this.deps.admitRuntime,
      authority.projectTrusted,
      localStart,
      this.deps.runtimeDirectory,
    );
    const { descriptor, options: launchOptions } = launch;
    const admission = "admission" in launchOptions ? launchOptions.admission : undefined;
    const acpAdmission = request.kind === "acp" ? admission : undefined;
    const target = {
      ...bindingTarget(request.kind, request.cwd, request.model, admission),
      ...externalRuntimeProfileTarget(request, authority.mainRoot, !!admission),
    };
    const resumeRuntimeSessionId = replaceThread
      ? undefined
      : resolveRuntimeBinding(
          request.sessionId,
          target,
          descriptor.options.includes("resume"),
          requireContinuation || renewalSessionId !== undefined,
        );
    if (renewalSessionId !== undefined && resumeRuntimeSessionId !== renewalSessionId)
      throw bindingUnavailable();
    const currentAuthority = () =>
      this.authorityStillCurrent(request.cwd, authority) &&
      this.runtimeAdmissionCurrent({ admission });
    if (admission && requestedExternalRuntimeProfile(request).startsWith("profile:"))
      throw new Error("The locally described runtime cannot honor the pinned profile");
    await this.authorizeStart(startAuthority);

    // Environment recovery can wait for a shell. Recheck the caller's authority
    // after that wait, before closing a live runtime or spawning its replacement.
    if (!this.isEnabled()) {
      throw new Error("External Agent Runtimes were disabled while preparing the session.");
    }
    if (this.ownerClosed(request)) {
      throw new Error(`external runtime owner window closed while preparing: ${request.sessionId}`);
    }

    if (this.authorities.wasRevoked(authority)) {
      await this.stopExclusive(request.sessionId);
      throw new Error("Project trust was revoked while preparing the external runtime");
    }
    try {
      authority = this.authorities.capture(request, this.areHostToolsEnabled());
    } catch (error) {
      await this.stopExclusive(request.sessionId);
      throw error;
    }
    const current =
      this.sessions.get(request.sessionId) ?? this.retainedBackgroundOwners.get(request.sessionId);
    const preserveBackgroundWork =
      authority.projectTrusted && current?.authority.key === authority.key;

    // Close the old runtime first to prevent interleaved turns on the same business session.
    const replaced = preserveBackgroundWork ? this.sessions.get(request.sessionId) : undefined;
    const blockedLaunch = replaced && needsRuntimeLaunchRenewal(replaced.admission);
    const routingKey = this.routingKey(request);
    const sameTarget =
      replaced &&
      !blockedLaunch &&
      replaced.routingKey === routingKey &&
      replaced.profileKey === requestedExternalRuntimeProfile(request) &&
      replaced.admission?.revision === admission?.revision
        ? replaced
        : undefined;
    if (sameTarget) sameTarget.lifecycle.carryOver = sameTarget.lifecycle.interruptGeneration;
    // A newly measured print process cannot inherit input admitted under a rejected launch.
    if (blockedLaunch) this.cancelQueuedTurns(request.sessionId, replaced);
    await this.stopExclusive(request.sessionId, preserveBackgroundWork);
    await this.authorizeStart(startAuthority);
    if (!currentAuthority()) {
      await this.stopExclusive(request.sessionId);
      throw new Error("External runtime authority changed while replacing its provider");
    }

    // Main supplies the trust decision for this project root. An untrusted
    // project cannot supply permission rules to the runtime.
    const projectTrusted = authority.projectTrusted;
    const planMode = request.planMode === true || request.permissionMode === "plan";
    const configuredMcp =
      projectTrusted && !admission && this.areHostToolsEnabled() && !planMode && !toolProfile;

    const { registry, exposure, mimiTools, managerReadNotice, goalToolsAvailable, presetRules } =
      createExternalRuntimeToolSurface({
        toolProfile: toolProfile,
        codexThreadWriter: this.deps.codexThreadWriter,
        configuredMcp,
        localDescription: !!admission,
        hostToolsEnabled: this.areHostToolsEnabled(),
        planMode,
        sessionId: request.sessionId,
        createMainToolDispatch: this.deps.createMainToolDispatch,
        mainToolBindings: () => ({
          cwd: request.cwd,
          sessionId: request.sessionId,
          settingsScope: "full",
          projectTrusted,
          panels: contextOverrides.panels,
          browser: contextOverrides.browser,
          injectCredentialToBrowser: contextOverrides.injectCredentialToBrowser,
          askUser: contextOverrides.askUser,
        }),
        captureMainToolAuthority: () => {
          const entry = this.sessions.get(request.sessionId);
          const turn = entry?.providerTurn;
          return () =>
            !!turn &&
            entry?.lifecycle === lifecycle &&
            entry.providerTurn === turn &&
            lifecycle.active &&
            lifecycle.turnActive &&
            currentAuthority();
        },
        mimi: this.deps.mimi?.work,
        mimiHost: () => this.deps.mimiTools?.(),
        readGoal: () => this.goals.read(request.sessionId),
        assertActive: () => {
          if (!lifecycle.active) throw new Error("This external runtime has been replaced");
        },
      });
    const { fullAccess, hostPermissionMode, sandbox, approvalPolicy } =
      externalRuntimePermissionPolicy({ ...request, toolProfile });
    const toolFree = toolProfile?.catalog.length === 0;
    const { toolApprovalBackend, nativeOffer } = await prepareExternalRuntimeApprovals({
      request,
      fullAccess: fullAccess && !toolFree,
      restricted: !!admission || toolProfile !== undefined,
      requestApproval: toolFree ? undefined : this.deps.requestApproval,
      policy: this.nativePolicy,
      featureFlags: this.deps.featureFlags,
    });
    const recorder = new ExternalRuntimeSessionRecorder(
      request.sessionId,
      authority.mainRoot,
      admission
        ? (request.modelKey ??
            (request.kind === "acp"
              ? localExternalRuntimeModelKey(admission.descriptor.protocol, admission.descriptor.id)
              : `${admission.descriptor.id}/${request.model ?? "default"}`))
        : externalRuntimeModelKeyFromProvider(
            request.kind,
            request.modelKey ?? request.model ?? "default",
          )!,
      request.kind,
      authority.projectBinding,
      toolProfile?.sessionKind,
      runtimeUsageAccounting(descriptor),
      request.creation,
    );
    // The owner of a tool profile alone decides what its provider sees of the Session.
    const addsHistory = !toolProfile && descriptor.options.includes("instructions");
    if (resumeRuntimeSessionId === undefined && addsHistory)
      request.initialContext = newConversationContext(
        recorder.transcript.getEvents(),
        recorder.persistedRunId,
        request.initialContext,
        replaceThread,
      );
    recorder.envelope = new ExternalRunEnvelope(
      (name) => registry.getTool(name)?.bookkeeping === true,
      () => this.awaitsBackground(request.sessionId),
    );
    // The recorder materializes the canonical Session, so the Profile pin can
    // be bound and resolved before instructions, tools or source access use it.
    const { profile, basis: profileBasis } = bindExternalRuntimeProfileWithBasis({
      sessionId: request.sessionId,
      cwd: authority.mainRoot,
      requested: requestedProfileChoice(request),
      expectedBasis: target.profileBasis,
      permissionMode: ceilingPermissionMode(request),
    });
    const memoryIndex =
      projectTrusted &&
      !admission &&
      !toolProfile?.disableMemory &&
      this.areHostToolsEnabled() &&
      exposure.toolNames.has("MemoryRead")
        ? await this.deps
            .readMemoryIndex?.({
              projectDir: authority.mainRoot,
              profileDir: profile.profileMemoryDir,
            })
            .catch(() => null)
        : null;
    const developerInstructions = composeExternalRuntimeInstructions({
      fullAccess,
      runtime: descriptor,
      tools: exposure.toolNames,
      mimiInstructions: this.deps.mimi?.work.instructions(mimiTools),
      nativeInstructions: nativeOffer?.instructions,
      profileInstructions: externalRuntimeProfileInstructions(profile),
      memoryIndex,
      developerInstructions: request.developerInstructions,
      taskInstructions: toolProfile?.instructions,
    });
    const lifecycle = observedLifecycle(
      {
        active: true,
        turnActive: false,
        faulted: false,
        goalRunActive: false,
        interruptGeneration: 0,
        delegatedStopGeneration: 0,
      },
      () => this.views.publish(request.sessionId),
    );
    const operations: { current?: ExternalRuntimeOperationRun } = {};
    let operationNoticeRunId: string | undefined;
    const finalizeOperations = (reason: TerminalReason): TerminalReason => {
      const current = operations.current;
      if (!current) return reason;
      const terminal = current.terminalReason(reason);
      if (current.finish() && operationNoticeRunId !== recorder.outputRunId) {
        operationNoticeRunId = recorder.outputRunId;
        for (const event of [
          { type: "error", error: EXTERNAL_UNVERIFIED_WRITE_NOTICE },
          { type: "text_delta", text: `\n\n${EXTERNAL_UNVERIFIED_WRITE_NOTICE}` },
        ] as StreamEvent[]) {
          const published = recorder.onEvent(event);
          if (published) this.emitSafely(request.sessionId, published);
        }
      }
      return terminal;
    };
    for (const { definition, exposure: toolExposure } of EXTERNAL_GOAL_TOOL_CATALOG) {
      const name = definition.name;
      // Replace static Goal guards with this provider's live, version-checked controller.
      registry.unregisterTool(name);
      registry.registerTool(
        definition,
        async (args, context) => {
          if (!lifecycle.active) throw new Error("This external runtime has been replaced");
          if (name === "complete_goal" && operations.current?.hasUnverifiedWrites())
            return JSON.stringify({ ok: false, error: EXTERNAL_UNVERIFIED_WRITE_NOTICE });
          const entry = this.sessions.get(request.sessionId);
          const live =
            entry?.lifecycle === lifecycle &&
            lifecycle.turnActive &&
            entry.toolTurnAbort?.signal.aborted === false
              ? entry
              : undefined;
          const operation = () =>
            runExternalGoalTool(
              this.goals,
              request.sessionId,
              name,
              args,
              () => this.awaitsBackground(request.sessionId),
              live?.pausedGoalForTurn,
              live?.session,
            );
          return context?.streamCallback
            ? this.withGoalOutput(
                request.sessionId,
                (event) => {
                  void context.streamCallback?.(event);
                },
                operation,
              )
            : operation();
        },
        toolExposure,
      );
    }
    const { forwardEvent, outputFailure } = bindExternalRuntimeOutput({
      runtimeLabel: descriptor.displayName,
      sessionId: request.sessionId,
      recorder,
      lifecycle,
      currentEntry: () => this.sessions.get(request.sessionId),
      emit: (event) => this.emitSafely(request.sessionId, event),
      finishOperations: () => {
        operations.current?.finish();
      },
      needsOperationFinalization: () => operations.current?.hasUnverifiedWrites() === true,
      finalizeOperations,
      observeUsage: () => {
        const run = this.goals.running(request.sessionId);
        if (
          run?.tokenBudget !== undefined &&
          this.goals.isCurrent(run) &&
          run.tokensUsed + recorder.turnTokensUsed >= run.tokenBudget
        ) {
          this.withGoalOutput(
            request.sessionId,
            (event) => this.emitSafely(request.sessionId, recorder.recordControlOutput(event)),
            () => this.goals.pause(run, "token_budget"),
          );
          void this.interruptGoalTurn(request.sessionId, run).catch((error) => {
            lifecycle.faulted = true;
            dlog("external-runtime", "goal.interrupt_failed", {
              sessionId: request.sessionId,
              error: String(error),
            });
          });
        }
      },
    });
    const capture = externalApprovalCapture(
      request.sessionId,
      () => this.sessions.get(request.sessionId),
      lifecycle,
      () => this.isEnabled() && currentAuthority(),
      this.deps.runProofAutoApproves,
      profile.name,
    );
    const contextOverrides = {
      ...(this.deps.toolContextOverrides?.(request.sessionId) ?? {}),
      ...(profile.profileMemoryDir ? { profileMemoryDir: profile.profileMemoryDir } : {}),
      ...toolProfile?.context,
      streamCallback: (event: StreamEvent) => {
        forwardEvent(event);
      },
      externalRuntimeBackgroundDelivery: this.deps.backgroundWork !== undefined,
      ...(this.deps.requestApproval
        ? {
            askUser: externalAskUser(
              request.sessionId,
              this.deps.requestApproval,
              capture,
              forwardEvent,
            ),
          }
        : {}),
    };

    const getVisibility = (): ToolVisibilityInputs => {
      const hostContext = this.deps.toolContextOverrides?.(request.sessionId) ?? {};
      const primaryRoot = hostContext.workspace?.roots.find((root) => root.role === "primary");
      if (primaryRoot && canonicalKey(primaryRoot.path) !== canonicalKey(request.cwd)) {
        throw new Error("External runtime workspace changed; start a newly authorized runtime");
      }
      return {
        ...hostContext.toolVisibility,
        ...toolProfile?.visibility(),
        cwd: request.cwd,
        workspace: hostContext.workspace,
        hasGoal: this.goals.read(request.sessionId) !== undefined,
        host: "desktop",
        isSubAgent: false,
        sessionId: request.sessionId,
        settingsScope: "full",
      };
    };

    let session: ExternalRuntimeSession;
    const revokeAdmission = () => {
      const entry = this.sessions.get(request.sessionId);
      if (entry?.lifecycle === lifecycle) {
        entry.lifecycle.interruptGeneration++;
        entry.queuedTurns.clear();
        entry.toolTurnAbort?.abort(admission?.signal?.reason);
        try {
          entry.finalizeOperations("aborted_streaming");
          this.deps.cancelApprovals?.(request.sessionId);
        } catch (error) {
          entry.outputFailure("admission_revoked", error);
        }
        this.abortRecordedRun(request.sessionId, true);
        void this.enqueueLifecycle(request.sessionId, async () => {
          if (this.sessions.get(request.sessionId) === entry)
            await this.stopExclusive(request.sessionId);
        }).catch((error) =>
          dlog("external-runtime", "admission.revocation_cleanup_failed", { error: String(error) }),
        );
      }
      lifecycle.active = false;
    };
    const unsubscribeAdmission = () =>
      admission?.signal?.removeEventListener("abort", revokeAdmission);
    // Register immediately before the runtime starts: a host tool call on the
    // first turn needs its bucket, while all fallible preparation above should
    // happen before this externally visible reservation is made.
    await this.authorizeStart(startAuthority);
    assertHistoryCurrent();
    admission?.signal?.throwIfAborted();
    await this.deps.registerSession(request.sessionId, request.cwd, ownerId);
    try {
      admission?.signal?.addEventListener("abort", revokeAdmission, { once: true });
      admission?.signal?.throwIfAborted();
      await this.authorizeStart(startAuthority);
      assertHistoryCurrent();
      if (this.ownerClosed(request) || !currentAuthority())
        throw new Error("External runtime authority changed while registering the session");
      session = await connectExternalRuntimeProvider(
        this.deps.startSession ?? startExternalRuntimeSession,
        request,
        {
          ...launchOptions,
          resumeRuntimeSessionId,
          providerFactories: this.deps.providerFactories,
          codexThreadWriter: this.deps.codexThreadWriter,
          getRuntimeAuthorization: () =>
            currentAuthority()
              ? { steer: true, releaseIdle: true, toolResultImages: true }
              : { steer: false, releaseIdle: false, toolResultImages: false },
          getRuntimeToolAuthorization: () => this.areHostToolsEnabled() && currentAuthority(),
          onProviderDisconnect: () => {
            lifecycle.faulted = true;
            const entry = this.sessions.get(request.sessionId);
            if (entry?.lifecycle !== lifecycle) return;
            entry.toolTurnAbort?.abort("External provider disconnected");
            this.deps.cancelApprovals?.(request.sessionId);
            void this.enqueueLifecycle(request.sessionId, async () => {
              // Work the Session started in the background did not end with its provider.
              if (this.sessions.get(request.sessionId) === entry)
                await this.stopExclusive(request.sessionId, true);
            }).catch((err) =>
              dlog("external-runtime", "provider_disconnect_cleanup_failed", {
                error: String(err),
              }),
            );
          },
          registry,
          permissionMode: hostPermissionMode,
          pathAccess: fullAccess ? "full" : "default",
          presetRules,
          projectTrusted,
          mainRoot: authority.mainRoot,
          ...externalConfiguredMcpOptions(configuredMcp),
          planMode,
          // This is the same trusted Desktop scope used by its native stdio
          // Engine. projectTrusted still filters executable project permission rules.
          settingsScope: "full",
          getProfileOverrides: () =>
            readExternalRuntimeProfileOverrides({
              sessionId: request.sessionId,
              cwd: authority.mainRoot,
              settingsScope: "full",
              projectTrusted,
            }),
          visibility: getVisibility(),
          getVisibility,
          goalController: goalToolsAvailable,
          mimiHost: mimiTools.length > 0 || toolProfile?.mimiHost === true,
          ...(exposure ? { exposure } : {}),
          developerInstructions:
            admission && !admission.descriptor.options.includes("instructions")
              ? request.developerInstructions
              : developerInstructions,
          sandbox,
          ...(toolProfile?.readOnly ? { disableNativeTools: true } : {}),
          approvalPolicy,
          nativePermissionMode: request.permissionMode,
          ...(nativeOffer ? { hostMcpServers: nativeOffer.servers } : {}),
          ...externalRuntimeApprovalOptions({
            sessionId: request.sessionId,
            policy: this.nativePolicy,
            offer: nativeOffer,
            readOnly: !!admission || sandbox === "read-only",
            capture,
            current: () => lifecycle.active && currentAuthority(),
            approval: toolApprovalBackend,
            onDeferredUserInput: (text) => {
              // The recorded question already contains the user's answer.
              // Serialize delivery through the owning Session without a second bubble.
              const sessionId = request.sessionId;
              const entry = this.sessions.get(sessionId);
              if (
                entry?.lifecycle !== lifecycle ||
                !lifecycle.active ||
                !currentAuthority() ||
                entry.toolTurnAbort?.signal.aborted
              )
                return;
              const generation = lifecycle.interruptGeneration;
              void this.submit(sessionId, () =>
                this.sessions.get(sessionId) === entry &&
                lifecycle.active &&
                lifecycle.interruptGeneration === generation &&
                currentAuthority()
                  ? { text, injected: true }
                  : undefined,
              ).catch(() =>
                dlog("external-runtime", "question.continuation_failed", { sessionId }),
              );
            },
            ask:
              !toolFree && this.deps.requestApproval
                ? (approval, options) =>
                    this.deps.requestApproval!(request.sessionId, approval, options)
                : undefined,
            onEvent: forwardEvent,
          }),
          contextOverrides: toolProfile
            ? contextOverrides
            : externalToolHostContext(contextOverrides),
          captureRunContext: () =>
            captureExternalRuntimeToolTurn({
              entry: this.sessions.get(request.sessionId),
              operations,
              toolProfile,
              managerReadNotice,
              sessionId: request.sessionId,
              current: currentAuthority,
            }),
          log: (event, data) => dlog("external-runtime", event, data),
        },
      );
    } catch (error) {
      unsubscribeAdmission();
      lifecycle.active = false;
      // Startup failure does not revoke work owned by this business Session.
      // A later replacement can receive its result; explicit Stop still cancels it.
      const cleanupError = await this.releaseHostSession(
        request.sessionId,
        admission?.signal?.aborted !== true,
      );
      if (cleanupError) {
        dlog("external-runtime", "session.start_cleanup_failed", {
          sessionId: request.sessionId,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }
      if (error instanceof CodexWriterOccupied && resumeRuntimeSessionId && !admission &&
          !toolProfile && this.deps.writerChanged && this.deps.codexThreadWriter &&
          "providerLaunch" in launchOptions && launchOptions.providerLaunch) {
        assertHistoryCurrent();
        recorder.assertBindingOwner();
        this.deps.writerChanged(request.sessionId, codexWriterConflict(
          request.sessionId, target, resumeRuntimeSessionId, launchOptions.providerLaunch,
          this.deps.codexThreadWriter, () => this.isEnabled() && currentAuthority(),
        ));
      }
      if (
        resumeRuntimeSessionId !== undefined &&
        !admission &&
        (error as { threadMissing?: boolean } | undefined)?.threadMissing
      )
        return this.startExclusive({ ...request, startAuthority }, false, undefined, true);
      throw admission?.signal?.reason ?? error;
    }

    try {
      await this.authorizeStart(startAuthority);
      assertHistoryCurrent();
      admission?.signal?.throwIfAborted();
      if (lifecycle.faulted || !currentAuthority()) {
        throw new Error("External runtime authority changed while starting");
      }
      if (this.ownerClosed(request)) {
        throw new Error(
          `external runtime owner window closed while starting: ${request.sessionId}`,
        );
      }
      const assertBindingAuthority = () => {
        assertHistoryCurrent();
        admission?.assertCurrent();
        recorder.assertBindingOwner();
        if (!currentAuthority() || this.ownerClosed(request))
          throw new Error("External runtime authority changed before binding confirmation");
      };
      if (acpAdmission) {
        establishAcpBinding(
          request.sessionId,
          target,
          session,
          resumeRuntimeSessionId,
          recorder,
          this.deps.writeBinding,
          assertBindingAuthority,
        );
      }
    } catch (error) {
      unsubscribeAdmission();
      lifecycle.active = false;
      try {
        await session.close();
      } catch (closeError) {
        if (request.kind !== "acp") throw closeError;
        dlog("external-runtime", "session.start_cleanup_failed", {
          sessionId: request.sessionId,
          error: String(closeError),
        });
      } finally {
        await this.releaseHostSession(request.sessionId);
      }
      throw error;
    }

    // The persisted pin can change while stopping the old process or awaiting startup authority.
    const profileKey = persistedExternalRuntimeProfile(request.sessionId);
    const submissionTarget =
      sameTarget?.profileKey === profileKey ? sameTarget.submissionTarget : randomUUID();
    this.submissionTargets.set(session, submissionTarget);
    this.sessions.set(request.sessionId, {
      session,
      recorder,
      kind: request.kind,
      cwd: request.cwd,
      developerInstructions,
      initialContext: request.initialContext,
      addsHistory,
      seenRunId:
        resumeRuntimeSessionId === undefined
          ? recorder.persistedRunId
          : readExternalRuntimeBinding(request.sessionId)?.seenRunId,
      ...(replaceThread && addsHistory
        ? { notice: replacedThreadNotice(descriptor.displayName) }
        : {}),
      profileKey,
      profileBasis,
      routingKey,
      submissionTarget,
      configurationKey: this.configurationKey(request),
      submissionConfiguration: this.submissionConfiguration(
        request,
        authority,
        profile.pinned,
        admission?.revision,
      ),
      modelKey: request.modelKey,
      continuationConfiguration: {
        runtimeId: request.runtimeId,
        planMode: request.planMode,
        hasGoal: request.hasGoal,
        developerInstructions: request.developerInstructions,
        workspaceProfile: request.workspaceProfile,
        permissionMode: request.permissionMode,
        toolProfile: request.toolProfile,
      },
      authority,
      admission,
      unsubscribeAdmission,
      turnTail: Promise.resolve(),
      queuedTurns: new Set(),
      pendingSubmissions: 0,
      queuedAtTerminal: 0,
      lifecycle,
      goalToolsAvailable,
      runtimeEpoch: ++this.runtimeEpochs,
      forwardEvent,
      flushOutput: () => recorder.flushDeltas(),
      outputFailure,
      operations,
      finalizeOperations,
      ...(ownerId !== undefined ? { ownerWebContentsId: ownerId } : {}),
      ...(request.model ? { model: request.model } : {}),
    });
    this.retainedBackgroundOwners.delete(request.sessionId);
    this.recoveryContinuations.delete(request.sessionId);
    try {
      await recorder.registerReady(this.deps.creation);
    } catch (error) {
      // Only a lost reply can be retried against this same live instance.
      if (this.deps.creation?.isConflict(error)) await this.stopExclusive(request.sessionId);
      throw error;
    }
    this.deps.writerChanged?.(request.sessionId);
    this.views.refreshGoal(request.sessionId, () => this.goals.get(request.sessionId));
    this.notifySessionStateSafely(request.sessionId, true, ownerId);
    dlog("external-runtime", "session.started", {
      kind: request.kind,
      sessionId: request.sessionId,
      projectTrusted,
      hostToolsEnabled: this.areHostToolsEnabled(),
      exposedToolCount: session.listTools().length,
      hasOwnerWindow: ownerId !== undefined,
    });
    // A completion may have arrived while the previous runtime was closing,
    // when there was no physical receiver. The queue belongs to the Session.
    if (this.deps.backgroundWork?.hasPending(request.sessionId)) {
      this.maybeWakeForBackgroundWork(request.sessionId);
    }
    return session;
  }

  // Implemented by the layers above.
  abstract releaseIdle(sessionId: string, sticky?: boolean): Promise<boolean>;
  protected abstract stopExclusive(
    sessionId: string,
    preserveBackgroundWork?: boolean,
  ): Promise<void>;
}
