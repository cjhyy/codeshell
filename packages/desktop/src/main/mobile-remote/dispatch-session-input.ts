import { readModelCapabilities, mobileRuntime } from "./session-runtime.js";
import type { modelCapabilities } from "../session-capabilities.js";
import { goalRunFields } from "@cjhyy/code-shell-host/session-v2";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import {
  expandComposerCommand,
  nativeComposerScope,
  verifyGoalInput,
  verifyTurnModel,
} from "./composer.js";
import { randomUUID } from "node:crypto";
import {
  dispatchMobileChatTurn,
  injectMobileRunAndAwaitAcceptance,
  type MobileRunAcceptance,
  type MobileSessionInputFields,
  type MobileUploadService,
  type MobileWorkUploadOwner,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { MobileAttachmentSummary, MobileRemotePermissionMode } from "@cjhyy/code-shell-core";
import type { AgentBridge } from "../agent-bridge.js";
import { parseExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import type { MobileExternalRuntimeCommands } from "./external-runtime-commands.js";
import {
  persistMobileNativeModel,
  prepareMobileNativeModel,
} from "./native-model.js";
import type { MobileNativeSubmissions } from "./native-submissions.js";
import { captureMobileHistoryWrite, submitMobileHistoryWrite } from "./output-history-chat.js";
import { captureMobileRunAdmission } from "./run-admission.js";
import type { AdmitRun, AdmittedRunSettings } from "../run-admission-client.js";

type PermissionMode = MobileRemotePermissionMode;

export interface SelectedSessionInput {
  /** Private launch binding prepared by the Session Host after reservation. */
  bot?: import("@cjhyy/code-shell-host/session-v2").BotRunFields;
  cwd: string;
  projectId: string;
  rootId?: string;
  draft?: { rootId: string; identity: string };
  assertCurrent(options?: { allowUnownedWindow: true }): void;
  release(): void;
}

export interface SessionInputDispatchContext {
  readColdGoal?(
    sessionId: string,
  ): Promise<
    import("../../shared/goal-recovery.js").GoalRecoveryOperations["goals/read"]["result"]
  >;
  remote: object;
  getBridge(): AgentBridge | null;
  uploads: MobileUploadService;
  externalCommands?: MobileExternalRuntimeCommands;
  nativeSubmissions?: MobileNativeSubmissions;
  prepareNativeModel?: typeof prepareMobileNativeModel;
  persistNativeModel?: typeof persistMobileNativeModel;
  mobileSessionCwds: Map<string, string | null>;
  requireModeReceipt?: boolean;
  mobilePermissionModes: Map<string, PermissionMode>;
  resolveSessionWorkspaceRoot(sessionId: string, fallbackCwd: string): Promise<string>;
  broadcastDesktopSessionSettings(params: {
    sessionId: string;
    permissionMode?: PermissionMode;
    modelKey?: string;
  }): void;
  broadcastMobileSession(meta: {
    sessionId: string;
    cwd: string;
    title: string;
    prompt: string;
    clientMessageId?: string;
    permissionMode?: PermissionMode;
  }): void;
  beforePhysicalSubmit?: () => void;
  /** The Host's decision of permission and model for every dispatched or dequeued turn. */
  admitRun?: AdmitRun;
  /** The Host's own reading of a runtime. Absent: only the built-in runtimes are known. */
  modelCapabilities?(
    model: string | null,
    cwd?: string,
  ): Promise<ReturnType<typeof modelCapabilities>>;
}

interface SessionInputDispatch {
  sessionVersion?: 3;
  sessionId: string;
  clientMessageId?: string;
  viewerId?: string;
  deviceId?: string;
  input: MobileSessionInputFields;
  selection: {
    fallbackCwd: () => string;
    projectId?: string;
    rootId?: string;
    permissionMode?: PermissionMode;
    freshNative?: boolean;
  };
  /** Selected Session, pinned before the Host reserves this input. */
  reserved?: { token: string; authority: SelectedSessionInput; uploadOwner: MobileWorkUploadOwner };
  /** A newly created legacy Session may need its first durable selection. */
  nativeAccepted?: () => Promise<void> | undefined;
}

export type SessionInputDispatchResult =
  | {
      status: "accepted";
      cwd: string;
      clientMessageId: string;
      attachments: MobileAttachmentSummary[];
      modelKey?: string;
      nativeConnectionId?: string;
      external?: boolean;
    }
  | { status: "rejected"; message: string; external?: boolean }
  | { status: "unknown"; message: string; clientMessageId: string; external?: boolean }
  | { status: "no_reply" };

/** Prepare the selected producer, stage resources, and hand this one input to it. */
export async function dispatchSessionInput(
  ctx: SessionInputDispatchContext,
  command: SessionInputDispatch,
): Promise<SessionInputDispatchResult> {
  const { sessionId, clientMessageId, viewerId, deviceId, input, selection, reserved } = command;
  const bridge = ctx.getBridge();
  if (!bridge)
    return reserved
      ? { status: "rejected", message: "Session worker is unavailable" }
      : { status: "no_reply" };

  const legacyAdmission = reserved ? undefined : captureMobileRunAdmission(ctx.remote, sessionId);
  const allowRuntimeTransition = { allowUnownedWindow: true } as const;
  let switchedToNative = false;
  const authorizedMode = () => ctx.mobilePermissionModes.get(sessionId) ?? "default";
  // A missing choice is not a request to lower the stored mode to default.
  const requestedPermission =
    input.permissionMode ??
    (ctx.requireModeReceipt
      ? authorizedMode()
      : (ctx.mobilePermissionModes.get(sessionId) ?? selection.permissionMode));
  let permissionMode = requestedPermission ?? "default";
  let settings: AdmittedRunSettings | undefined;
  const assertMode = () => {
    if (!ctx.requireModeReceipt) return;
    // Registered turns use the same admission as Desktop, including a
    // dispatch-time recheck. An inherited full-access default still needs
    // the computer's separate grant until the user confirms a Session choice.
    if (settings?.admission.registration !== undefined) {
      if ((input.permissionMode ?? "default") !== permissionMode)
        throw Error("会话权限已在别处更改，请刷新会话后重新发送。");
      if (permissionMode !== "bypassPermissions" ||
          settings.admission.storedPermission === permissionMode) return;
    }
    if ((!ctx.admitRun || settings) && permissionMode !== authorizedMode())
      throw Error("手机与电脑的会话权限尚未同步，请重新打开会话后再发送。");
  };
  const assertSubmissionCurrent = (options?: { allowUnownedWindow: true }) => {
    ctx.beforePhysicalSubmit?.();
    assertMode();
    reserved?.authority.assertCurrent(
      options ?? (switchedToNative ? allowRuntimeTransition : undefined),
    );
    legacyAdmission?.assertCurrent();
  };
  const reject = (message: string, external?: boolean): SessionInputDispatchResult => ({
    status: "rejected",
    message,
    external,
  });
  try {
    let assertHistoryCurrent: () => void;
    try {
      assertHistoryCurrent = captureMobileHistoryWrite(sessionId);
    } catch {
      return reject("会话正在恢复，请完成历史核对后重新发送。");
    }
    try {
      assertSubmissionCurrent();
    } catch (error) {
      return reject(errorMessage(error, "会话选择不可用。"));
    }
    if (ctx.admitRun) {
      const profile = reserved?.authority.bot;
      const selected = profile?.model ?? input.modelKey ?? input.nativeConnectionId;
      try {
        settings = await ctx.admitRun({
          sessionId,
          version: 3,
          requested: {
            permission: requestedPermission,
            model: selected,
            ...(profile?.effort && { effort: profile.effort }),
          },
          ...(reserved?.authority.draft && { draftToken: reserved.token }),
          created: { mainRoot: reserved?.authority.cwd ?? selection.fallbackCwd() },
        });
      } catch (error) {
        return reject(errorMessage(error, "会话设置不可用，请重新选择会话。"));
      }
      const { admission } = settings;
      // A stored choice wins over the phone's snapshot; the phone must reload the row.
      const fromDirectory = admission.registration !== undefined;
      if (
        (fromDirectory || admission.modelExplicit || admission.modelCleared) &&
        selected &&
        admission.model !== selected
      )
        return reject("会话模型已在别处更改，请刷新会话后重新发送。");
      const decided = admission.permissionMode;
      // The phone's channel carries three modes. Another one is never widened or narrowed here.
      if (decided !== "default" && decided !== "acceptEdits" && decided !== "bypassPermissions")
        return reject("这个会话的批准方式暂不支持从手机发送，请在电脑上继续。");
      permissionMode = decided;
      try {
        // The phone's elevation receipt still has to cover the mode that will run.
        assertSubmissionCurrent();
      } catch (error) {
        return reject(errorMessage(error, "会话选择不可用。"));
      }
    }
    let commandPrompt: (() => string) | undefined;
    let checkTurnModel: (() => ReturnType<typeof verifyTurnModel>) | undefined;
    const choice = input.turnModel && { ...input.turnModel };
    if (input.command || choice) {
      if (
        !reserved ||
        !deviceId ||
        !viewerId ||
        input.modelKey ||
        (choice && input.nativeConnectionId)
      )
        return reject("所选指令或强度需要原生工作会话。");
      try {
        const scope = await nativeComposerScope(ctx, { viewerId, deviceId, sessionId });
        if (scope.cwd !== reserved.authority.cwd) return reject("指令工作区已改变。");
        const intent = input.command;
        if (intent) commandPrompt = () => expandComposerCommand(scope, intent, input.text.trim());
        if (choice) {
          checkTurnModel = () => verifyTurnModel(scope, sessionId, choice);
          checkTurnModel();
        }
      } catch {
        return reject("指令、模型或推理强度已不可用，请重新选择。");
      }
    }
    const stored = settings?.admission.modelExplicit ? settings.admission.model : undefined;
    const requestedRuntime = parseExternalRuntimeModelKey(stored ?? input.modelKey);
    if ((input.modelKey && !requestedRuntime) || (input.modelKey && input.nativeConnectionId))
      return reject("请选择有效的外部运行时模型。");

    const externalCommands = ctx.externalCommands;
    let external =
      !!requestedRuntime ||
      (externalCommands?.isExternal(sessionId, viewerId, selection.freshNative) ?? false);
    if (input.bot && (!reserved?.authority.bot || external))
      return reject("当前会话无法执行数字人任务，请在 Session 中检查运行能力。");
    // Without a selected model the mirror may still point to the executor from before a clear.
    if (
      external &&
      (stored || settings?.admission.modelCleared) &&
      !requestedRuntime &&
      !input.nativeConnectionId
    )
      return reject("会话已选择原生模型，请确认原生连接后再发送。");
    if (external && (choice || input.command)) return reject("会话已切换至外部运行时。");
    const goal = input.goalInput;
    const checkGoal =
      goal && viewerId && deviceId && reserved
        ? () => verifyGoalInput(ctx, { viewerId, deviceId, sessionId }, goal, external)
        : undefined;
    if (goal) {
      if (!checkGoal) return reject("目标需要已授权的工作会话。");
      try {
        await checkGoal();
        assertSubmissionCurrent();
      } catch (error) {
        return reject(errorMessage(error, "请重新查看当前目标。"));
      }
    }
    if (external && input.nativeConnectionId && !requestedRuntime && externalCommands) {
      const connectionId = input.nativeConnectionId;
      try {
        await externalCommands.leaveExternal(viewerId, deviceId, sessionId, (cwd, assertCurrent) =>
          (ctx.persistNativeModel ?? persistMobileNativeModel)(sessionId, connectionId, cwd, () => {
            assertSubmissionCurrent(allowRuntimeTransition);
            assertCurrent();
          }),
        );
        switchedToNative = true;
        external = false;
      } catch (error) {
        return reject(errorMessage(error, "未能切换到原生模型。"));
      }
    }

    let nativeSubmission: Awaited<ReturnType<MobileNativeSubmissions["begin"]>> | undefined;
    let nativeTarget: ReturnType<typeof prepareMobileNativeModel> | undefined;
    if (input.nativeConnectionId || ctx.nativeSubmissions?.has(sessionId, clientMessageId)) {
      try {
        if (external || !ctx.nativeSubmissions)
          throw new Error("请新建原生会话后选择文字模型，不可更改外部运行时会话的类型。");
        nativeSubmission = await ctx.nativeSubmissions.begin(
          viewerId,
          deviceId,
          sessionId,
          { ...input, clientMessageId },
          permissionMode,
        );
        const cached = nativeSubmission.cached;
        if (cached) {
          if (cached.ok)
            return {
              status: "accepted",
              cwd: cached.cwd,
              clientMessageId: cached.clientMessageId,
              attachments: cached.summaries,
              nativeConnectionId: input.nativeConnectionId,
            };
          if (cached.uncertain)
            return {
              status: "unknown",
              clientMessageId: cached.clientMessageId,
              message: cached.message,
            };
          return { status: "no_reply" };
        }
        if (!input.nativeConnectionId) throw new Error("无法确认会话模型选择。");
        nativeTarget = (ctx.prepareNativeModel ?? prepareMobileNativeModel)(
          sessionId,
          input.nativeConnectionId,
          nativeSubmission.authority,
        );
      } catch (error) {
        nativeSubmission?.reject?.();
        return reject(errorMessage(error, "无法确认会话模型选择。"));
      }
    }

    let externalTarget: Awaited<ReturnType<MobileExternalRuntimeCommands["prepare"]>> | undefined;
    if (external) {
      try {
        if (!externalCommands) throw new Error("无法启动桌面的外部运行时。请重新选择会话。");
        externalTarget = await externalCommands.prepare(viewerId, deviceId, sessionId, {
          modelKey: stored ?? input.modelKey,
          checkAdmission: settings?.assertCurrent,
          ...(checkGoal && { checkGoal }),
          permissionMode,
          // The existing runtime controller verifies its owner window while it
          // replaces a runtime. Its owner registration can be momentarily clear.
          assertSubmissionCurrent: () => assertSubmissionCurrent(allowRuntimeTransition),
        });
      } catch (error) {
        if (!reserved && !viewerId) return { status: "no_reply" };
        return reject(errorMessage(error, "无法启动桌面的外部运行时。请重新选择会话。"), true);
      }
    }
    const capabilities = await readModelCapabilities(
      ctx,
      external ? (externalTarget?.modelKey ?? stored ?? input.modelKey) : null,
      externalTarget?.cwd,
    ).catch(() => null);
    if (!capabilities) return reject("无法确认这个运行时支持的操作，请重新选择模型。", external);
    const chosen = nativeTarget ?? externalTarget;
    const pinned = reserved?.authority;
    if (pinned && chosen && chosen.cwd !== pinned.cwd) {
      nativeSubmission?.reject?.();
      return reject("会话工作区已改变，请重新选择会话。", external);
    }
    if (pinned) {
      try {
        assertSubmissionCurrent();
        assertHistoryCurrent();
      } catch (error) {
        nativeSubmission?.reject?.();
        return reject(errorMessage(error, "会话选择不可用。"), external);
      }
    }
    const fallbackCwd = pinned?.cwd ?? chosen?.cwd ?? selection.fallbackCwd();
    const unassigned = pinned?.projectId === unassignedSessionProject;
    assertMode();
    if (settings?.admission.registration === undefined) {
      ctx.mobilePermissionModes.set(sessionId, permissionMode);
      ctx.broadcastDesktopSessionSettings({ sessionId, permissionMode });
    }
    const text = typeof input.text === "string" ? input.text.trim() : "";
    const runId = `mobile-run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const meta = { origin: "mobile", producer: "mobile-chat" } as const;
    const dispatched = await dispatchMobileChatTurn({
      deviceId: deviceId ?? "",
      sessionId,
      fallbackCwd,
      projectId:
        unassigned ? undefined : pinned?.projectId ??
        (nativeTarget ? (nativeTarget.projectId ?? undefined) : selection.projectId),
      rootId:
        unassigned ? undefined : pinned?.rootId ?? (nativeTarget ? (nativeTarget.rootId ?? undefined) : selection.rootId),
      text,
      commandPrompt,
      attachments: input.attachments,
      uploadOwner: reserved?.uploadOwner,
      clientMessageId,
      sessionInputToken: reserved?.token,
      ...(reserved?.authority.draft && { createWithInput: true }),
      modelTraceSource: input.modelTraceSource,
      configuredModel: nativeTarget?.configuredModel,
      workspaceProfile: nativeTarget?.workspaceProfile,
      permissionMode,
      runId,
      bridge,
      meta,
      uploads: ctx.uploads,
      resolveWorkspace:
        pinned || chosen ? async () => fallbackCwd : ctx.resolveSessionWorkspaceRoot,
      submit: async (request) => {
        try {
          if (goal && checkGoal) {
            await checkGoal();
            const expected = goal.action === "create" ? null :
              { goalId: goal.expectedGoalId, revision: goal.expectedRevision };
            Object.assign(request.params, goalRunFields(
              goal.action === "continue" && expected
                ? { kind: "continueGoal", ...expected }
                : { kind: "startGoal", objective: text, expected },
            ));
          }
          // Identity, archive, mount and settings again, at the physical hand-off.
          await settings?.assertCurrent();
          assertSubmissionCurrent();
          if (reserved && !external && ctx.getBridge() !== bridge)
            throw new Error("会话运行环境已改变，请重新选择会话。");
          if (nativeTarget && (ctx.getBridge() !== bridge || bridge.isSessionRunning?.(sessionId)))
            throw new Error("请等待当前任务完成后再使用所选模型发送。");
          if (input.command?.name === "/loop") {
            if (bridge.isSessionRunning?.(sessionId) !== false)
              throw Error("请等当前轮次结束后再执行 /loop。");
            request.params.disableGoal = true;
          }
          if (!external && !checkTurnModel) {
            if (stored && !nativeTarget) request.params.model = stored;
            if (settings?.admission.effort) request.params.effort = settings.admission.effort;
          }
          if (checkTurnModel) request.params.turnModel = checkTurnModel();
          if (input.bot && pinned?.bot) Object.assign(request.params, pinned.bot);
          nativeTarget?.assertCurrent();
        } catch (error) {
          return Promise.resolve({
            ok: false as const,
            message: errorMessage(error, "会话模型选择已改变。"),
          });
        }

        return submitMobileHistoryWrite(
          assertHistoryCurrent,
          bridge,
          { ...meta, mirrorMobileChat: true },
          request,
          reserved
            ? async (request): Promise<MobileRunAcceptance> => {
                const target = externalTarget;
                const acceptance = await mobileRuntime.send({
                  capabilities,
                  send: target ? target.submit : (message: typeof request) =>
                    injectMobileRunAndAwaitAcceptance(bridge, message, { ...meta, mirrorMobileChat: true }),
                }, request, { permission: permissionMode, goal: !!goal, effort: choice?.effort });
                // After the hand-off only the producer's own answer rules out
                // acceptance. Keep staged bytes for a possibly accepted input.
                return acceptance.ok || acceptance.answered
                  ? acceptance
                  : { ...acceptance, uncertain: true };
              }
            : externalTarget?.submit,
        );
      },
    });
    if (!dispatched.ok) {
      nativeSubmission?.settle?.(dispatched);
      return dispatched.uncertain
        ? {
            status: "unknown",
            clientMessageId: dispatched.clientMessageId,
            message: dispatched.message,
            external,
          }
        : reject(dispatched.message, external);
    }

    ctx.mobileSessionCwds.set(sessionId, dispatched.cwd);
    const acceptedModelKey = externalTarget?.modelKey ?? nativeTarget?.nativeConnectionId;
    if (acceptedModelKey)
      ctx.broadcastDesktopSessionSettings({ sessionId, modelKey: acceptedModelKey });
    const title =
      text ||
      dispatched.metas
        .map((item) => item.originalName)
        .filter(Boolean)
        .join("、")
        .slice(0, 160) ||
      "附件";
    ctx.broadcastMobileSession({
      sessionId,
      cwd: dispatched.cwd,
      title,
      prompt: text,
      clientMessageId: dispatched.clientMessageId,
      permissionMode,
    });
    if (!external) await command.nativeAccepted?.();
    if (nativeSubmission && viewerId && deviceId) {
      let acceptedStamp: string | undefined;
      try {
        acceptedStamp = externalCommands?.captureSelectedAuthority(
          viewerId,
          deviceId,
          sessionId,
        ).stamp;
      } catch {
        /* A changed selection cannot reuse this receipt on its new authority. */
      }
      nativeSubmission.settle?.(dispatched, acceptedStamp);
    }
    return {
      status: "accepted",
      cwd: dispatched.cwd,
      clientMessageId: dispatched.clientMessageId,
      attachments: dispatched.summaries,
      modelKey: externalTarget?.modelKey,
      nativeConnectionId: nativeTarget?.nativeConnectionId,
      external,
    };
  } finally {
    legacyAdmission?.release();
  }
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
