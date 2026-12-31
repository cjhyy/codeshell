import { canonicalJson } from "./bounded-json-store.js";
import type { PetExecutionDirectory } from "./pet-execution-directory.js";
import type { PetExternalReceipt } from "./pet-external-output.js";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { InjectMobileRun, MobileRunBridge, WorkerFrameMeta } from "./host-contracts.js";
import {
  isExternalRuntimeModelKey,
  normalizeExternalRuntimeModelKey,
  isSessionModelKey,
} from "@cjhyy/code-shell-core/browser/session";
import type { PetDelegatedEnginePermissionMode } from "../browser/pet-settings.js";
import {
  preparePetDelegationAttachments,
  type PetAttachmentStore,
} from "./pet-delegation-attachments.js";
import { delegatedRunText } from "./pet-delegation-brief.js";
import type { PetAutoDelegation } from "./pet-dispatch-service.js";

export interface PetWorkDelegationLaunch {
  /** The input was submitted but its original acceptance could not be confirmed. */
  uncertain?: true;
  receipt?: PetExternalReceipt;
  sessionStartedAt?: number;
  sessionId: string;
  cwd: string;
}

/** The settings the Host decided for one native run. */
export interface PetAdmittedRun {
  /** This run creates its Session, with these initial choices. */
  creates?: WorkerFrameMeta["creates"];
  /** The `agent/run` fields; throws when the Session no longer uses the pinned model. */
  runFields(pinnedModel?: string): Record<string, unknown>;
  /** Repeat the check right before dispatch. */
  assertCurrent(): Promise<void>;
}

/** Asks the Host, which owns the Session directory, for a native run's settings. */
export type AdmitPetRun = (request: {
  sessionId: string;
  version: 3;
  requested: { model: string | null };
  hostMode: PetDelegatedEnginePermissionMode | "dontAsk";
  /** Work in an existing Session: `hostMode` is held to that Session's own permission. */
  continues?: true;
  created?: { mainRoot: string };
}) => Promise<PetAdmittedRun>;

interface PetWorkDelegationBridge extends MobileRunBridge {
  hasKnownSession(sessionId: string): boolean;
  reserveHostSession(sessionId: string, cwd: string): void;
  forgetSession(sessionId: string): void;
  broadcastPetDelegationSession(meta: {
    sessionId: string;
    cwd: string;
    title: string;
    prompt: string;
    clientMessageId: string;
  }): void;
}

function delegationKey(clientMessageId: string): string {
  return createHash("sha256").update(clientMessageId).digest("hex").slice(0, 24);
}

export function petDelegationTaskId(clientMessageId: string): string {
  return `pet-task-${delegationKey(clientMessageId)}`;
}

export function petDelegationSessionId(clientMessageId: string): string {
  return `pet-work-${delegationKey(clientMessageId)}`;
}

export function petDelegationClientMessageId(clientMessageId: string): string {
  return `pet-delegation:${delegationKey(clientMessageId)}`;
}

/** Only an original, validated external receipt may be replayed. A later
 * resume, retry or background run can replace task.runId. */
export function originalSubmission(task: {
  launchTurnId?: string;
  sessionId: string;
  originClientMessageId: string;
}): { receipt?: PetExternalReceipt } {
  return task.launchTurnId
    ? {
        receipt: {
          operationId: petDelegationClientMessageId(task.originClientMessageId),
          sessionId: task.sessionId,
          turnId: task.launchTurnId,
        },
      }
    : {};
}

function delegationTitle(task: string): string {
  return task.replace(/\s+/g, " ").trim().slice(0, 60) || "Mimi delegated work";
}

/**
 * Main-process execution boundary for Mimi's DelegateWork tool. A validated
 * decision becomes a normal Work Session here; renderer availability only
 * affects whether the new Session is visible immediately, never whether it runs.
 */
export class PetWorkDelegationHost {
  private readonly launches = new Map<
    string,
    { digest: string; result: Promise<PetWorkDelegationLaunch> }
  >();

  constructor(
    private readonly options: {
      admitRun?: AdmitPetRun;
      /** The Host's run submission, which waits for the worker's acceptance. */
      injectRun: InjectMobileRun;
      attachments: PetAttachmentStore;
      bridge: PetWorkDelegationBridge;
      directory?: PetExecutionDirectory;
      noWorkspaceCwd: string;
      /** Persisted effective workspace of an existing Session, supplied by the Host. */
      resolveSessionCwd?: (
        sessionId: string,
        workspacePath: string | null,
      ) => Promise<string | undefined>;
      /**
       * Permission mode from the owner's `pet.delegatedPermissionMode` setting,
       * read per launch so a change applies to the next delegation. Absent: ask.
       */
      permissionMode?: (input: { cwd: string }) => Promise<PetDelegatedEnginePermissionMode>;
      /** Display name of an IM channel id for the delegation brief (微信, 飞书, …). */
      channelLabel?: (channel: string) => string | undefined;
      /** Host model routing preserves reused Sessions and resolves defaults only for new ones. */
      external?: {
        modelKey: (input: {
          sessionId: string;
          cwd: string;
          reused: boolean;
        }) => Promise<string | null>;
        run?: (
          params: Record<string, unknown>,
          check?: (prepared: boolean) => Promise<void>,
        ) => Promise<{
          ok: boolean;
          message?: string;
          uncertain?: true;
          receipt?: PetExternalReceipt;
        }>;
      };
    },
  ) {}

  async resolveTarget(delegation: PetAutoDelegation) {
    if (!this.options.directory) throw Error("派活目标目录不可用。");
    const sessionId =
      delegation.targetSessionId ?? petDelegationSessionId(delegation.clientMessageId);
    return (await this.options.directory.resolve(delegation, sessionId)).binding;
  }

  start(delegation: PetAutoDelegation): Promise<PetWorkDelegationLaunch> {
    const existing = this.launches.get(delegation.clientMessageId);
    const digest = createHash("sha256").update(canonicalJson(delegation)).digest("hex");
    if (existing)
      return existing.digest === digest
        ? existing.result
        : Promise.reject(Error("Delegation id belongs to a different request"));
    const launch = this.startOnce(delegation).catch((error) => {
      this.launches.delete(delegation.clientMessageId);
      throw error;
    });
    this.launches.set(delegation.clientMessageId, { digest, result: launch });
    if (this.launches.size > 500) {
      const oldest = this.launches.keys().next().value;
      if (oldest && oldest !== delegation.clientMessageId) this.launches.delete(oldest);
    }
    return launch;
  }

  private async startOnce(delegation: PetAutoDelegation): Promise<PetWorkDelegationLaunch> {
    if (delegation.executionBackend !== undefined && delegation.executionBackend !== "codeshell") {
      throw new Error(
        "Legacy executionBackend is not a launch grant. CodeShell substitution was refused",
      );
    }
    const sessionId =
      delegation.targetSessionId ?? petDelegationSessionId(delegation.clientMessageId);
    if (delegation.executionBinding !== undefined && !delegation.executionTarget)
      throw Error("派活目标身份缺失。");
    const directory = this.options.directory;
    // Keep the journal's original session id while using the ordinary creation
    // checks. A previous attempt may have created the Session before rejecting.
    if (
      delegation.retryCreationOf &&
      delegation.requireNoGoal &&
      sessionId === petDelegationSessionId(delegation.retryCreationOf) &&
      directory &&
      !directory.hasSession(sessionId) &&
      !this.options.bridge.hasKnownSession(sessionId)
    )
      delegation = { ...delegation, targetSessionId: undefined };
    if (delegation.executionTarget !== undefined && !directory) throw Error("派活目标目录不可用。");
    const target =
      delegation.executionTarget !== undefined
        ? await directory!.resolve(delegation, sessionId)
        : undefined;
    const pinned = target && { ...delegation, executionBinding: target.binding };
    let sessionStartedAt = target?.binding.sessionStartedAt;
    const validate = async (prepared: boolean) => {
      const current = await directory!.resolve(
        prepared ? { ...pinned!, targetSessionId: sessionId } : pinned!,
        sessionId,
      );
      if (
        target?.configuredModel?.expectedFingerprint !==
        current.configuredModel?.expectedFingerprint
      )
        throw Error("模型或数字人已改变，未提交派活。");
      sessionStartedAt = current.binding.sessionStartedAt;
    };
    let cwd = target?.cwd ?? delegation.workspacePath ?? this.options.noWorkspaceCwd;
    if (
      !target &&
      delegation.targetSessionId &&
      (delegation.inputAttachments || this.options.resolveSessionCwd)
    ) {
      // Core resumes an existing Session in its persisted workspace. A main
      // project selector is insufficient when that Session uses a worktree.
      const existingCwd = await this.options.resolveSessionCwd?.(
        sessionId,
        delegation.workspacePath,
      );
      if (!existingCwd || !isAbsolute(existingCwd)) {
        throw new Error(
          "Mimi image handoff failed: the existing Work Session directory is unavailable",
        );
      }
      cwd = existingCwd;
    }
    const runId = `pet-delegation-run-${delegationKey(delegation.clientMessageId)}`;
    const workClientMessageId = petDelegationClientMessageId(delegation.clientMessageId);
    const wasKnownToHost = this.options.bridge.hasKnownSession(sessionId);
    // Only a brand-new Session needs a host cwd reservation. A reused Session
    // already has its own real cwd registered; overwriting it with this
    // delegation's workspace-derived cwd would corrupt later cwd lookups
    // (credentials, browser partition) — especially if the reuse run is then
    // rejected and the entry is intentionally kept.
    if (!wasKnownToHost) this.options.bridge.reserveHostSession(sessionId, cwd);
    // The first message of a delegation tells the model who started it; every
    // display surface shows the owner's objective (displayText) instead.
    const runText = delegatedRunText(delegation, this.options.channelLabel);
    const prefix = runText.task.slice(0, runText.task.length - delegation.task.length);
    let receipt: PetExternalReceipt | undefined;
    let prepared: Awaited<ReturnType<typeof preparePetDelegationAttachments>>;
    try {
      prepared = await preparePetDelegationAttachments({
        task: delegation.task,
        cwd,
        sessionId,
        inputAttachments: delegation.inputAttachments,
        store: this.options.attachments,
      });
      const selectedModel =
        target?.binding.modelKey ??
        (await this.options.external?.modelKey({
          sessionId,
          cwd,
          reused: Boolean(delegation.targetSessionId),
        }));
      if (selectedModel != null && !isSessionModelKey(selectedModel)) {
        throw new Error("The delegated Work Session model is invalid");
      }
      const model = selectedModel ? normalizeExternalRuntimeModelKey(selectedModel) : null;
      const external = isExternalRuntimeModelKey(model);
      const configuredMode =
        target?.permissionMode ?? (await this.options.permissionMode?.({ cwd })) ?? "default";
      if (target) await validate(false);
      const params: Record<string, unknown> = {
        task: prefix + prepared.task,
        ...(!external &&
          !delegation.redrive &&
          delegation.clientMessageId.startsWith("mimi-launch-v1:") && {
            editableQueuedInput: {
              start: prefix.length,
              end: prefix.length + (prepared.objectiveLength ?? prepared.task.length),
            },
          }),
        sessionId,
        cwd,
        clientMessageId: workClientMessageId,
        ...(target?.configuredModel
          ? { configuredModel: target.configuredModel }
          : model
            ? { model }
            : {}),
        ...(target && !delegation.targetSessionId && { profileChoice: target.choice }),
        ...(!external && delegation.targetSessionId && { requireUnarchived: true }),
        ...(runText.displayText ? { displayText: runText.displayText } : {}),
        ...(prepared.attachments.length > 0 ? { attachments: prepared.attachments } : {}),
        // Delegation never grants Mimi more than the owner configured: the
        // setting inherits their own default mode, or picks auto/ask. External
        // runtimes have no auto mode; their nearest is dontAsk (never prompt,
        // anything needing approval fails), which keeps "fail, don't wait".
        permissionMode: external && configuredMode === "auto" ? "dontAsk" : configuredMode,
        // Goal is opt-in. Ordinary Work Sessions can still use tools, span many
        // model/tool steps, and resume from async notifications; forcing every
        // loosely-worded delegation into persistent Goal mode caused ambiguous
        // objectives to keep re-driving instead of returning a useful result.
        ...(delegation.goalContinuation
          ? { goalContinuation: delegation.goalContinuation }
          : delegation.goalObjective
            ? {
                goal: delegation.goalObjective,
                ...(delegation.requireNoGoal && { mobileGoalBase: null }),
              }
            : {}),
        ...(delegation.targetSessionId ? { requireExisting: true } : {}),
      };
      let acceptance: { ok: boolean; message?: string; uncertain?: true };
      if (external) {
        const submit = this.options.external?.run;
        if (!submit) {
          throw new Error("The selected external runtime is unavailable for delegated work");
        }
        const result = await submit(
          params,
          target
            ? async (prepared) => {
                await validate(prepared);
              }
            : undefined,
        );
        receipt = result.receipt;
        if (target && result.ok && !receipt) return { sessionId, cwd, uncertain: true };
        if (
          receipt &&
          (receipt.operationId !== workClientMessageId ||
            receipt.sessionId !== sessionId ||
            typeof receipt.turnId !== "string" ||
            !receipt.turnId.trim() ||
            receipt.turnId.length > 256)
        )
          return { sessionId, cwd, uncertain: true };
        // A canonical receipt proves admission even if the terminal outcome
        // failed or its replay is incomplete. Completion belongs to the stream.
        acceptance = receipt ? { ok: true } : result;
      } else {
        let creates: WorkerFrameMeta["creates"];
        const settings = await this.options.admitRun?.({
          sessionId,
          version: 3,
          requested: { model },
          hostMode: configuredMode,
          ...(delegation.targetSessionId
            ? { continues: true as const }
            : { created: { mainRoot: cwd } }),
        });
        if (settings) {
          creates = settings.creates;
          const fields = settings.runFields(target?.binding.modelKey ?? undefined);
          if (target?.configuredModel) delete fields.model;
          Object.assign(params, fields);
          // Same answer as for a Goal the Session resumes itself.
          if (params.planMode && (params.goal || params.goalContinuation))
            throw new Error("计划模式下不能继续目标，请先切换权限模式。");
          if (target) await validate(false);
          await settings.assertCurrent();
        }
        acceptance = await this.options.injectRun(
          this.options.bridge,
          { id: runId, params },
          // The Work Session has no owning window. Mirror its output so the
          // workbench that shows it running also receives its completion.
          {
            origin: "host",
            producer: "pet-work-delegation",
            mirrorMobileChat: true,
            ...(creates && { creates }),
          },
        );
      }
      if (!acceptance.ok) {
        // The worker may own the new Session already. Preserve its reservation
        // and staged files for reconciliation against the same input id.
        if (acceptance.uncertain) return { sessionId, cwd, uncertain: true };
        throw new Error(
          target
            ? "所选工作会话拒绝了本次提交，未切换执行目标。"
            : acceptance.message || "The delegated Work Session run was rejected",
        );
      }
    } catch (error) {
      if (!wasKnownToHost) await this.options.bridge.forgetSession(sessionId);
      throw error;
    }
    // Acceptance owns the run now. A retention-write failure must not turn an
    // accepted launch into a retry that could execute the same task twice.
    await this.options.attachments
      .markSent(cwd, sessionId, prepared.attachments)
      .catch(() => undefined);
    try {
      this.options.bridge.broadcastPetDelegationSession({
        sessionId,
        cwd,
        title: delegationTitle(delegation.task),
        prompt: runText.displayText ?? prepared.task,
        clientMessageId: workClientMessageId,
      });
    } catch {
      // A window closing after acceptance cannot withdraw the receipt.
    }
    return {
      sessionId,
      cwd,
      ...(receipt && { receipt }),
      ...(sessionStartedAt && { sessionStartedAt }),
    };
  }
}
