import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { randomUUID } from "node:crypto";
import {
  dispatchMobileChatTurn,
  injectMobileRunAndAwaitAcceptance,
  isMobileImage,
  type MobileRunAcceptance,
  type MobileSessionInputFields,
  type MobileUploadService,
  type MobileWorkUploadOwner,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { MobileAttachmentSummary, MobileRemotePermissionMode } from "@cjhyy/code-shell-core";
import type { AgentBridge } from "../agent-bridge.js";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models.js";
import type { MobileExternalRuntimeCommands } from "./external-runtime-commands.js";
import { persistMobileNativeModel, prepareMobileNativeModel } from "./native-model.js";
import type { MobileNativeSubmissions } from "./native-submissions.js";
import { captureMobileHistoryWrite, submitMobileHistoryWrite } from "./output-history-chat.js";
import { captureMobileRunAdmission } from "./run-admission.js";

export const externalInputImageOnlyMessage = "外部会话只支持 PNG、JPEG、GIF 或 WebP 图片附件。";

type PermissionMode = MobileRemotePermissionMode;

export interface SelectedSessionInput {
  cwd: string;
  projectId: string;
  rootId?: string;
  draft?: { rootId: string; identity: string };
  assertCurrent(options?: { allowUnownedWindow: true }): void;
  release(): void;
}

export interface SessionInputDispatchContext {
  remote: object;
  getBridge(): AgentBridge | null;
  uploads: MobileUploadService;
  externalCommands?: MobileExternalRuntimeCommands;
  nativeSubmissions?: MobileNativeSubmissions;
  prepareNativeModel?: typeof prepareMobileNativeModel;
  persistNativeModel?: typeof persistMobileNativeModel;
  mobileSessionCwds: Map<string, string | null>;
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
}

interface SessionInputDispatch {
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
  const assertSubmissionCurrent = (options?: { allowUnownedWindow: true }) => {
    ctx.beforePhysicalSubmit?.();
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
    const requestedRuntime = input.modelKey ? parseExternalRuntimeModelKey(input.modelKey) : null;
    if ((input.modelKey && !requestedRuntime) || (input.modelKey && input.nativeConnectionId))
      return reject("请选择有效的外部运行时模型。");

    // Keep this request's choice across later configuration reads.
    const permissionMode =
      input.permissionMode ??
      ctx.mobilePermissionModes.get(sessionId) ??
      selection.permissionMode ??
      "default";
    const externalCommands = ctx.externalCommands;
    let external =
      !!requestedRuntime ||
      (externalCommands?.isExternal(sessionId, viewerId, selection.freshNative) ?? false);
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
      if (reserved && input.attachments?.some(({ mime }) => !isMobileImage(mime)))
        return reject(externalInputImageOnlyMessage, true);
      try {
        if (!externalCommands) throw new Error("无法启动桌面的外部运行时。请重新选择会话。");
        externalTarget = await externalCommands.prepare(viewerId, deviceId, sessionId, {
          modelKey: input.modelKey,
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
    ctx.mobilePermissionModes.set(sessionId, permissionMode);
    ctx.broadcastDesktopSessionSettings({ sessionId, permissionMode });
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
      submit: (request) => {
        try {
          assertSubmissionCurrent();
          if (reserved && !external && ctx.getBridge() !== bridge)
            throw new Error("会话运行环境已改变，请重新选择会话。");
          if (nativeTarget && (ctx.getBridge() !== bridge || bridge.isSessionRunning?.(sessionId)))
            throw new Error("请等待当前任务完成后再使用所选模型发送。");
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
                const acceptance = externalTarget
                  ? await externalTarget.submit(request)
                  : await injectMobileRunAndAwaitAcceptance(bridge, request, {
                      ...meta,
                      mirrorMobileChat: true,
                    });
                // After producer handoff only the durable recorder can rule out
                // acceptance. Keep staged bytes for a possibly accepted input.
                return acceptance.ok ? acceptance : { ...acceptance, uncertain: true };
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
