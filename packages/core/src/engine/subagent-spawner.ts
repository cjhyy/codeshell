import type { LLMConfig, StreamCallback, StreamEvent } from "../types.js";
import type { AgentPresetName } from "../preset/index.js";
import type { ModelPool } from "../llm/model-pool.js";
import type { SubAgentSpawner, SubAgentSpawnResult } from "../tool-system/context.js";
import type { EngineConfig, EngineResult } from "./types.js";
import type { ChildEngineRunner } from "./run-types.js";
import type { ChildEngineRuntime, EngineRunOptions } from "./run-types.js";
import type {
  ChildWriterLease,
  LiveChildControl,
  LiveChildState,
} from "../tool-system/builtin/agent-registry.js";
import {
  buildAgentDirectionMessage,
  notificationQueue,
  type DirectionAck,
  type DirectionEnvelope,
  type DirectionEnvelopeDraft,
} from "../tool-system/builtin/agent-notifications.js";
import { nanoid } from "nanoid";
import {
  defaultSandboxConfig,
  defaultSandboxTempRoots,
  type SandboxConfig,
  type SandboxMode,
} from "../tool-system/sandbox/index.js";
import type { MCPServerConfig } from "../types.js";
import type { SessionWorkspaceCapability } from "../capabilities/index.js";
import { logger } from "../logging/logger.js";
import type { ChildProfileScope } from "./run-setup.js";
import { admittedWorktree, childWorkspaceContext, launchedFrom } from "./subagent-workspace.js";

export const NESTED_AGENT_TOOLS = ["Agent", "AgentStatus", "AgentCancel", "AgentSendInput"];
const WORKSPACE_SWITCH_TOOLS = ["EnterWorktree", "ExitWorktree", "SwitchSessionWorkspace"];

/**
 * A role selects its own model from the pool. Missing entries inherit the
 * parent model. The child receives client defaults separately via EngineConfig.
 */
export function resolveChildLlm(
  modelKey: string | undefined,
  pool: ModelPool | undefined,
  parentLlm: LLMConfig,
): LLMConfig {
  if (modelKey && pool?.has(modelKey)) {
    const resolved = pool.resolveLLMConfig(modelKey);
    if (resolved) return resolved;
  }
  return parentLlm;
}

/**
 * Honor a role's allowlist within the parent's restrictions, or inherit the
 * parent's tool selection. Child roles always exclude nested agent tools.
 */
export function resolveChildToolScope(
  allowlist: string[] | undefined,
  parentDisabled: string[] | undefined,
  parentEnabled: string[] | undefined,
): { enabled?: string[]; disabled: string[] } {
  if (allowlist) {
    const parentDenied = new Set(parentDisabled ?? []);
    return {
      enabled: allowlist.filter(
        (tool) => !NESTED_AGENT_TOOLS.includes(tool) && !parentDenied.has(tool),
      ),
      disabled: Array.from(new Set([...(parentDisabled ?? []), ...NESTED_AGENT_TOOLS])),
    };
  }
  return {
    enabled: parentEnabled?.filter((tool) => !NESTED_AGENT_TOOLS.includes(tool)),
    disabled: Array.from(new Set([...(parentDisabled ?? []), ...NESTED_AGENT_TOOLS])),
  };
}

export function resolveChildSandbox(
  mode: SandboxMode | undefined,
  parent: SandboxConfig,
): SandboxConfig {
  if (mode === undefined) return parent;
  // Role definitions are project/plugin-authored capability constraints, not
  // an authority to weaken the user's effective run sandbox. Explicit native
  // backends are already fail-closed; keep them unchanged. `auto` may resolve
  // to an isolated backend, so it likewise cannot be downgraded to off/auto.
  if (parent.mode === "seatbelt" || parent.mode === "bwrap") return parent;
  if (parent.mode === "auto" && (mode === "off" || mode === "auto")) return parent;
  return { ...defaultSandboxConfig(mode), ...parent, mode };
}

export function resolveChildMcpServers(
  allowlist: string[] | undefined,
  parent: Record<string, MCPServerConfig> | undefined,
): Record<string, MCPServerConfig> | undefined {
  if (allowlist === undefined) return parent;
  const allowed = new Set(allowlist);
  return Object.fromEntries(Object.entries(parent ?? {}).filter(([name]) => allowed.has(name)));
}

export function wrapChildStream(
  destination: StreamCallback | undefined,
  agentId: string,
): StreamCallback | undefined {
  if (!destination) return undefined;
  return (event) => {
    if (
      event.type === "usage_update" ||
      event.type === "session_started" ||
      event.type === "context_compact"
    ) {
      return;
    }
    destination({ ...event, agentId } as StreamEvent);
  };
}

function wrapChildRuntimeStream(
  destination: StreamCallback | undefined,
  agentId: string,
  onProgressEvent?: (event: StreamEvent) => void,
): StreamCallback | undefined {
  const uiStream = wrapChildStream(destination, agentId);
  if (!uiStream && !onProgressEvent) return undefined;
  return (event) => {
    onProgressEvent?.(event);
    return uiStream?.(event);
  };
}

export interface CreateSubAgentSpawnerDeps {
  getModelBudget?: () => EngineRunOptions["modelBudget"];
  parentConfig: EngineConfig;
  parentSessionId?: string;
  /** Tool context is assembled before the run session is initialized. */
  getParentSessionId?: () => string;
  getOperationAttempts?: () => EngineConfig["operationAttempts"];
  /** Fully resolved sandbox for this parent run, including settings layers. */
  parentSandbox: SandboxConfig;
  presetName: AgentPresetName;
  cwd: string;
  workspaceContext?: import("../workspace/workspace-context.js").WorkspaceContext;
  /** The parent run's context only when the Host supplied it; never a synthesized one. */
  projectWorkspaceContext?: import("../workspace/workspace-context.js").WorkspaceContext;
  permissionMode: NonNullable<EngineConfig["permissionMode"]>;
  modelPool?: ModelPool;
  appendParentSubagent: (agentId: string, description: string) => void;
  sessionExists: (sessionId: string) => boolean;
  getSessionParentId?: (sessionId: string) => string | null | undefined;
  getSessionContinuation?: SubAgentSpawner["getSessionContinuation"];
  childRunner: ChildEngineRunner;
  getChildProfileScope?: () => ChildProfileScope | undefined;
  parentStream?: StreamCallback;
  subAgentWorktree?: SessionWorkspaceCapability["subAgentWorktree"];
  recordDelivery?: import("../session/session-manager.js").SessionManager["recordSubAgentDelivery"];
}

class ChildRunSupervisor implements LiveChildControl {
  readonly childSessionId: string;
  readonly runtimeGeneration: number;
  private state: LiveChildState = "starting";
  private activeController: AbortController | undefined;
  private interruptPending = false;
  private running = false;
  private intakeClosed = false;
  private pendingDelivered = new Map<
    string,
    {
      receipt: Omit<Exclude<DirectionAck, { status: "rejected" }>, "status">;
      resolve: (ack: DirectionAck) => void;
    }
  >();
  private closeIntake?: () => boolean | void;

  constructor(
    private readonly runtime: ChildEngineRuntime,
    childSessionId: string,
    runtimeGeneration: number,
  ) {
    this.childSessionId = childSessionId;
    this.runtimeGeneration = runtimeGeneration;
    runtime.setAgentControlStateListener((state) => {
      this.state = state;
    });
    runtime.setAgentDirectionsDeliveredListener?.((envelopeIds) => {
      for (const id of envelopeIds) {
        const pending = this.pendingDelivered.get(id);
        if (!pending) continue;
        this.pendingDelivered.delete(id);
        pending.resolve({ status: "delivered", ...pending.receipt });
      }
    });
  }

  setCloseIntake(closeIntake: () => boolean | void): void {
    this.closeIntake = closeIntake;
  }

  getState(): LiveChildState {
    return this.state;
  }

  routeDirection(draft: DirectionEnvelopeDraft): DirectionAck | Promise<DirectionAck> {
    if (
      !this.running ||
      this.intakeClosed ||
      this.state === "closing" ||
      this.state === "terminal"
    ) {
      return { status: "rejected", reason: "intake-closed", rejectedAt: Date.now() };
    }
    const envelope = notificationQueue.enqueue(draft);
    if (!envelope || envelope.kind !== "direction") {
      return { status: "rejected", reason: "invalid-request", rejectedAt: Date.now() };
    }
    const receipt = {
      envelopeId: envelope.id,
      sequence: envelope.sequence,
      correlationId: envelope.correlationId,
      target: envelope.to,
      acceptedAt: envelope.createdAt,
    };
    if (this.state === "safe-point") {
      return new Promise<DirectionAck>((resolve) => {
        this.pendingDelivered.set(envelope.id, { receipt, resolve });
      });
    }
    if (
      draft.delivery === "interrupt-and-redrive" &&
      !this.interruptPending &&
      this.activeController &&
      !this.activeController.signal.aborted
    ) {
      this.interruptPending = true;
      this.state = "interrupting";
      this.activeController.abort();
      return { status: "interrupted", ...receipt };
    }
    return { status: "queued", ...receipt };
  }

  private closeDirectionIntake(): void {
    if (this.intakeClosed) return;
    this.intakeClosed = true;
    this.state = "closing";
    this.closeIntake?.();
  }

  private drainDirections(): DirectionEnvelope[] {
    return notificationQueue.drain(
      this.childSessionId,
      (envelope) =>
        envelope.kind === "direction" && envelope.runtimeGeneration === this.runtimeGeneration,
    ) as DirectionEnvelope[];
  }

  async run(
    task: string,
    options: Pick<
      EngineRunOptions,
      | "signal"
      | "onStream"
      | "sessionId"
      | "onAgentProgress"
      | "subAgentContinuation"
      | "modelBudget"
      | "toolAllowlist"
    >,
  ): Promise<Awaited<ReturnType<ChildEngineRuntime["run"]>>> {
    this.running = true;
    let nextTask = task;
    let agentDirection: EngineRunOptions["agentDirection"];
    try {
      for (;;) {
        const controller = new AbortController();
        this.activeController = controller;
        const lifecycleSignal = options.signal;
        const cascadeAbort = () => controller.abort();
        if (lifecycleSignal?.aborted) cascadeAbort();
        else lifecycleSignal?.addEventListener("abort", cascadeAbort, { once: true });
        this.state = agentDirection ? "redriving" : "starting";
        let result: Awaited<ReturnType<ChildEngineRuntime["run"]>>;
        try {
          result = await this.runtime.run(nextTask, {
            ...options,
            signal: controller.signal,
            runtimeGeneration: this.runtimeGeneration,
            ...(agentDirection ? { injected: true, agentDirection } : {}),
          });
        } finally {
          lifecycleSignal?.removeEventListener("abort", cascadeAbort);
          this.activeController = undefined;
        }
        if (lifecycleSignal?.aborted) {
          this.closeDirectionIntake();
          return result;
        }

        // Engine.run has fully settled here, including all accepted tool results.
        // For a normal completion, atomically close registry intake first. A
        // sender that won before this boundary is now in the fenced queue and
        // must be consumed/redriven; a sender after it is rejected.
        if (!this.interruptPending) this.closeDirectionIntake();
        const directions = this.drainDirections();
        this.interruptPending = false;
        if (directions.length === 0) {
          return result;
        }
        directions.sort((left, right) => left.sequence - right.sequence);
        nextTask = buildAgentDirectionMessage(directions);
        agentDirection = {
          envelopeIds: directions.map((item) => item.id),
          correlationIds: directions
            .map((item) => item.correlationId)
            .filter((value): value is string => value !== undefined),
        };
      }
    } finally {
      this.closeDirectionIntake();
      this.running = false;
      this.state = "terminal";
      for (const { receipt, resolve } of this.pendingDelivered.values()) {
        resolve({ status: "queued", ...receipt });
      }
      this.pendingDelivered.clear();
      this.runtime.setAgentControlStateListener(undefined);
      this.runtime.setAgentDirectionsDeliveredListener?.(undefined);
    }
  }
}

function worktreeCommitInstruction(worktree: { root: string; branch: string }): string {
  return (
    `You are working in an isolated Git worktree at ${worktree.root} on branch ${worktree.branch}. ` +
    "Commit your changes on this branch (git add, then git commit) before you finish: " +
    "only committed work is delivered to the parent for review."
  );
}

export function createSubAgentSpawner(deps: CreateSubAgentSpawnerDeps): SubAgentSpawner {
  const worktreeCapability = deps.subAgentWorktree;
  const canIsolate = worktreeCapability && deps.parentConfig.projectTrusted !== false;
  return {
    parentStream: deps.parentStream,
    describe: () => ({
      cwd: deps.cwd,
      preset: deps.presetName,
      permissionMode: deps.permissionMode,
    }),
    sessionExists: deps.sessionExists,
    getSessionParentId: deps.getSessionParentId,
    getSessionContinuation: deps.getSessionContinuation,
    prepareWorktree: canIsolate
      ? async (agentId, signal) =>
          admittedWorktree(await worktreeCapability.create(deps.cwd, agentId, signal), deps.cwd)
      : undefined,
    discardUnusedWorktree:
      canIsolate && worktreeCapability.discardUnused
        ? (worktree) => worktreeCapability.discardUnused!(deps.cwd, worktree)
        : undefined,
    spawn: async (request) => {
      const childProfileScope = deps.getChildProfileScope?.();
      const worktree = request.continuation?.worktree;
      if (
        worktree &&
        (!canIsolate ||
          !(await launchedFrom(worktree, deps.cwd)) ||
          !(await worktreeCapability.validate(deps.cwd, worktree, request.signal)))
      ) {
        throw new Error(`Sub-agent worktree is unavailable or no longer matches: ${worktree.root}`);
      }
      if (request.signal.aborted && worktree && !request.resumeSessionId) {
        // Stopped before the child existed: nothing will ever resume this checkout.
        await worktreeCapability?.discardUnused?.(deps.cwd, worktree).catch(() => false);
      }
      request.signal.throwIfAborted();
      if (!request.resumeSessionId) {
        try {
          deps.appendParentSubagent(request.agentId, request.description);
        } catch {
          // Parent anchors are best-effort and must never block a child run.
        }
      }

      const scope = resolveChildToolScope(
        intersectAllowlist(childProfileScope?.toolAllowlist, request.toolAllowlist),
        worktree
          ? [...(deps.parentConfig.disabledBuiltinTools ?? []), ...WORKSPACE_SWITCH_TOOLS]
          : deps.parentConfig.disabledBuiltinTools,
        worktree
          ? deps.parentConfig.enabledBuiltinTools?.filter(
              (tool) => !WORKSPACE_SWITCH_TOOLS.includes(tool),
            )
          : deps.parentConfig.enabledBuiltinTools,
      );
      const parentSessionId = deps.getParentSessionId?.() ?? deps.parentSessionId;
      const sandbox = resolveChildSandbox(request.sandboxMode, deps.parentSandbox);
      // A worktree child writes only its checkout, the Git metadata its own
      // commits need (kept in the main repository) and the temp roots.
      const worktreeWritableRoots = worktree
        ? [
            worktree.root,
            ...((await worktreeCapability?.commitPaths?.(worktree, request.signal)) ?? []),
            ...defaultSandboxTempRoots(),
          ]
        : undefined;
      const childConfig: EngineConfig = {
        llm: resolveChildLlm(request.model, deps.modelPool, deps.parentConfig.llm),
        clientDefaults: {
          ...(deps.parentConfig.clientDefaults ?? {}),
          retryMaxAttempts: 2,
        },
        cwd: worktree?.root ?? deps.cwd,
        workspaceContext: childWorkspaceContext({
          inherited: deps.workspaceContext ?? deps.parentConfig.workspaceContext,
          project: deps.projectWorkspaceContext,
          worktree,
        }),
        permissionMode: deps.permissionMode,
        preset: deps.presetName,
        enabledBuiltinTools: scope.enabled,
        disabledBuiltinTools: scope.disabled,
        composition: deps.parentConfig.composition,
        modules: deps.parentConfig.modules,
        builtinToolHost: deps.parentConfig.builtinToolHost,
        documentParserExecutable: deps.parentConfig.documentParserExecutable,
        customSystemPrompt: deps.parentConfig.customSystemPrompt,
        appendSystemPrompt:
          [
            deps.parentConfig.appendSystemPrompt,
            request.appendSystemPrompt,
            worktree && worktreeCommitInstruction(worktree),
          ]
            .filter(Boolean)
            .join("\n\n") || undefined,
        responseLanguage: deps.parentConfig.responseLanguage,
        userProfile: deps.parentConfig.userProfile,
        instructions: deps.parentConfig.instructions,
        maxTurns: request.maxTurns,
        maxContextTokens: deps.parentConfig.maxContextTokens ?? 200_000,
        sessionStorageDir: deps.parentConfig.sessionStorageDir,
        usageLedger: deps.parentConfig.usageLedger,
        operationLedger: deps.parentConfig.operationLedger,
        operationAttempts: deps.getOperationAttempts?.(),
        // The child borrows the same Host authority; Engine never disposes a
        // signer explicitly supplied in its config.
        modelRequestSigner: deps.parentConfig.modelRequestSigner,
        headless: deps.parentConfig.headless,
        readOnlySession: deps.parentConfig.readOnlySession || request.readOnlySession,
        projectTrusted: deps.parentConfig.projectTrusted,
        allowBackgroundShells: deps.parentConfig.allowBackgroundShells,
        approvalBackend: deps.parentConfig.approvalBackend,
        approvalRouter: deps.parentConfig.approvalRouter,
        skillAllowlist: intersectAllowlist(
          childProfileScope?.skillAllowlist,
          request.skillAllowlist,
        ),
        sandbox: worktreeWritableRoots
          ? { ...sandbox, writableRoots: worktreeWritableRoots }
          : sandbox,
        mcpServers: resolveChildMcpServers(request.mcpAllowlist, deps.parentConfig.mcpServers),
        settingsScope: deps.parentConfig.settingsScope ?? "project",
        isSubAgent: true,
        childProfileScope:
          worktree &&
          childProfileScope &&
          (!childProfileScope.choice || childProfileScope.choice.kind === "inherit")
            ? { ...childProfileScope, cwd: worktree.root }
            : childProfileScope,
        ...(parentSessionId ? { parentSessionId } : {}),
      };
      const destination = request.streamOverride ?? deps.parentStream;
      const childSessionId = request.resumeSessionId ?? request.agentId;
      let lastError: string | undefined;
      const childStream = wrapChildRuntimeStream(
        destination,
        request.agentId,
        request.onProgressEvent,
      );
      const onStream: StreamCallback = (event) => {
        if (event.type === "error") lastError = event.error;
        return childStream?.(event);
      };
      const withDelivery = async (
        ended: Pick<EngineResult, "text" | "sessionId" | "usage"> &
          Partial<Pick<EngineResult, "reason">>,
      ): Promise<SubAgentSpawnResult> => {
        const result = { ...ended, ...(lastError !== undefined ? { error: lastError } : {}) };
        if (
          // An unverified external write does not undo the files the child finished.
          (result.reason === "completed" || result.reason === "unverified_write") &&
          parentSessionId &&
          worktree &&
          worktreeCapability?.captureDelivery &&
          deps.recordDelivery &&
          !request.signal.aborted
        ) {
          try {
            const snapshot = await worktreeCapability.captureDelivery(
              deps.cwd,
              worktree,
              request.signal,
            );
            if (snapshot && !request.signal.aborted) {
              const id = nanoid();
              deps.recordDelivery(childSessionId, parentSessionId, worktree, { id, ...snapshot });
              return {
                ...result,
                deliveryId: id,
                ...(snapshot.hasUncommittedChanges ? { uncommittedChanges: true } : {}),
              };
            }
          } catch {
            logger.warn("agent.worktree_delivery_unavailable", { agentId: request.agentId });
          }
        }
        return result;
      };
      const host = parentSessionId
        ? deps.parentConfig.createChildHostBindings?.({
            parentSessionId,
            agentId: request.agentId,
            sessionId: childSessionId,
            signal: request.signal,
          })
        : undefined;
      if (host) {
        childConfig.browserBridge = host.browserBridge;
        childConfig.browserVisibility = deps.parentConfig.browserVisibility;
        childConfig.askUser = host.askUser;
        childConfig.askUserAsync = host.askUserAsync;
        childConfig.injectCredentialToBrowser = host.injectCredentialToBrowser;
        childConfig.approvalBackend = host.approvalBackend ?? childConfig.approvalBackend;
      }
      const settled = (result: Parameters<typeof withDelivery>[0]) => {
        const unanswered = request.signal.aborted ? undefined : host?.unanswered?.();
        return unanswered ? { ...result, unanswered } : withDelivery(result);
      };
      let runtime: ChildEngineRuntime | undefined;
      try {
        if (deps.childRunner.createChild && request.runtimeGeneration !== undefined) {
          runtime = deps.childRunner.createChild(childConfig);
          const supervisor = new ChildRunSupervisor(
            runtime,
            childSessionId,
            request.runtimeGeneration,
          );
          const ownerToken = nanoid();
          const bound = request.bindLiveControl?.(supervisor, ownerToken);
          supervisor.setCloseIntake(() =>
            request.closeLiveControl?.(
              supervisor,
              bound && bound !== true ? (bound as ChildWriterLease) : undefined,
            ),
          );
          if (bound === false) {
            throw new Error(`child session ${childSessionId} already has a live transcript writer`);
          }
          host?.activate?.();
          const result = await supervisor.run(request.prompt, {
            modelBudget: deps.getModelBudget?.(),
            signal: request.signal,
            onStream,
            sessionId: childSessionId,
            subAgentContinuation: request.continuation,
            toolAllowlist:
              request.toolAllowlist || childProfileScope?.toolAllowlist ? scope.enabled : undefined,
            onAgentProgress: request.onAgentProgress,
          });
          return await settled(result);
        }
        host?.activate?.();
        const result = await deps.childRunner.runChild(childConfig, request.prompt, {
          modelBudget: deps.getModelBudget?.(),
          signal: request.signal,
          onStream,
          sessionId: childSessionId,
          subAgentContinuation: request.continuation,
          toolAllowlist:
            request.toolAllowlist || childProfileScope?.toolAllowlist ? scope.enabled : undefined,
        });
        return await settled(result);
      } finally {
        try {
          host?.dispose();
        } finally {
          await runtime?.dispose?.();
        }
      }
    },
  };
}

function intersectAllowlist(parent: readonly string[] | undefined, child: string[] | undefined) {
  if (!parent) return child;
  return child ? child.filter((name) => parent.includes(name)) : [...parent];
}
