import {
  type CapturedExternalRun,
  type ExternalRuntimeControl,
  type ExternalRuntimeMirror,
  parseExternalGoalInput,
  type ExternalRendererMethod,
  EXTERNAL_RUNTIME_GOAL_QUESTION_OPEN,
  EXTERNAL_RUNTIME_TARGET_CHANGED,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { ExternalRuntimeAttachment } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { SessionInputProgress } from "@cjhyy/code-shell-host/session-v2";
import { requireRendererProjectEntryPath } from "./renderer-project-path.js";
import { assertDesktopSessionId } from "./session-validation.js";

export const MAX_EXTERNAL_RUNTIME_TEXT_CHARS = 512 * 1024;
export const MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS = 512 * 1024;
export const MAX_EXTERNAL_RUNTIME_ATTACHMENTS = 32;
export const MAX_EXTERNAL_RUNTIME_ID_CHARS = 512;

/** Only trusted adapters pass the calling document identity and its revocation check. */
export function createExternalRendererCommands(deps: {
  externalRuntimeControl():
    | {
        [K in "send" | "answerRunningGoal" | "interrupt" | "stop" | "yieldGoal"]: (
          ...args: Parameters<ExternalRuntimeControl[K]>
        ) => ReturnType<ExternalRuntimeControl[K]> | Awaited<ReturnType<ExternalRuntimeControl[K]>>;
      }
    | null;
  /** Only the owning Host can atomically record a live reply and its receipt. */
  answerReserved?(
    id: string, key: string, answer: string, owner: number, inputId: string,
    reservation: { token: string; handedOff(): void },
  ): boolean;
  externalRuntimeMirror: Pick<ExternalRuntimeMirror, "getCwd" | "hasSession" | "captureActiveRun">;
  /** The Host's check that this Session may still take a turn. */
  admitRun?: import("./run-admission-client.js").AdmitRun;
}) {
  return async (
    method: Exclude<ExternalRendererMethod, "external/start">,
    payload: Record<string, unknown>,
    ownerId: number,
    assertCurrent: () => void,
    version: 3 = 3,
    /** Told when the runtime takes an input and when it has recorded it. */
    progress?: SessionInputProgress,
  ): Promise<unknown> => {
    assertCurrent();
    const { sessionId } = payload;
    switch (method) {
      case "external/send": {
        const control = deps.externalRuntimeControl();
        if (!control) throw new Error("external runtime service is unavailable");
        const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
        assertDesktopSessionId(sessionId);
        const text = typeof payload?.text === "string" ? payload.text : "";
        const submissionTarget = payload.submissionTarget;
        if (
          submissionTarget !== undefined &&
          (typeof submissionTarget !== "string" || !/^[0-9a-f-]{36}$/.test(submissionTarget))
        )
          throw new Error("invalid external runtime submission target");
        const goal = parseExternalGoalInput(payload?.goal);
        if (payload?.disableGoal !== undefined && typeof payload.disableGoal !== "boolean") {
          throw new Error("disableGoal must be a boolean");
        }
        const goalReplyKey = progress?.goal?.kind === "answerGoal"
          ? progress.goal.questionKey : payload?.goalReplyKey;
        if (
          goalReplyKey !== undefined &&
          (typeof goalReplyKey !== "string" ||
            !goalReplyKey ||
            goalReplyKey.length > MAX_EXTERNAL_RUNTIME_TEXT_CHARS ||
            goal ||
            payload.disableGoal)
        ) {
          throw new Error("invalid goal reply target");
        }
        if (text.length > MAX_EXTERNAL_RUNTIME_TEXT_CHARS) {
          throw new Error("external runtime message is too large");
        }
        const clientMessageId =
          typeof payload?.clientMessageId === "string" ? payload.clientMessageId : undefined;
        if (
          clientMessageId !== undefined &&
          (!clientMessageId ||
            clientMessageId.length > MAX_EXTERNAL_RUNTIME_ID_CHARS ||
            clientMessageId.includes("\0"))
        ) {
          throw new Error("invalid external runtime clientMessageId");
        }
        if (payload?.attachments !== undefined && !Array.isArray(payload.attachments)) {
          throw new Error("external runtime attachments must be an array");
        }
        const attachmentValues = payload?.attachments ?? [];
        if (attachmentValues.length > MAX_EXTERNAL_RUNTIME_ATTACHMENTS) {
          throw new Error("too many external runtime attachments");
        }
        // The service owns the canonical cwd; use the renderer payload only for
        // turn content, never to retarget an existing runtime.
        const entryCwd = deps.externalRuntimeMirror.getCwd(sessionId);
        if (!entryCwd) throw new Error("external runtime session has no authorized project");
        const attachments: ExternalRuntimeAttachment[] = await Promise.all(
          attachmentValues.map(async (value) => {
            if (!value || typeof value !== "object" || Array.isArray(value)) {
              throw new Error("invalid external runtime attachment");
            }
            const attachment = value as Record<string, unknown>;
            const path =
              typeof attachment.absPath === "string"
                ? attachment.absPath
                : typeof attachment.path === "string"
                  ? attachment.path
                  : "";
            const authorizedPath = await requireRendererProjectEntryPath(path, entryCwd);
            const detail =
              attachment.vision && typeof attachment.vision === "object"
                ? (attachment.vision as { detail?: unknown }).detail
                : undefined;
            if (
              attachment.mime !== undefined &&
              (typeof attachment.mime !== "string" || attachment.mime.length > 256)
            ) {
              throw new Error("invalid external runtime attachment MIME");
            }
            return {
              path: authorizedPath,
              ...(attachment.kind === "image" ||
              attachment.kind === "file" ||
              attachment.kind === "directory"
                ? { kind: attachment.kind }
                : {}),
              ...(typeof attachment.mime === "string" ? { mime: attachment.mime } : {}),
              ...(detail === "low" || detail === "standard" || detail === "high" ? { detail } : {}),
            } satisfies ExternalRuntimeAttachment;
          }),
        );
        if (!text.trim() && attachments.length === 0) {
          throw new Error("external runtime message or attachment is required");
        }
        assertCurrent();
        // Identity, archive and mount are judged by the Host now and again at the send.
        const settings = await deps.admitRun?.({
          sessionId,
          version,
          requested: {},
          identityOnly: true,
        });
        let pending: Promise<void> | undefined;
        while ((pending = progress?.pendingStop?.())) await pending;
        assertCurrent();
        progress?.handedOff();
        try {
          return await control.send(
            sessionId,
            {
              text,
              ...(submissionTarget ? { submissionTarget } : {}),
              ...(goal ? { goal } : {}),
              ...(progress?.goal?.kind === "startGoal" && { mobileGoalBase: progress.goal.expected }),
              ...(payload.disableGoal === true ? { disableGoal: true } : {}),
              ...(goalReplyKey ? { goalReplyKey } : {}),
              ...(clientMessageId ? { clientMessageId } : {}),
              ...(typeof payload.sessionInputToken === "string"
                ? { sessionInputToken: payload.sessionInputToken }
                : {}),
              ...(attachments.length > 0 ? { attachments } : {}),
            },
            ownerId,
            progress?.goal?.kind === "continueGoal" || progress?.goal?.kind === "answerGoal"
              ? { goalId: progress.goal.goalId, revision: progress.goal.revision }
              : undefined,
            {
              beforeInput: async () => {
                await settings?.assertCurrent();
                assertCurrent();
              },
              assertInputOwner: assertCurrent,
              accepted: () => progress?.accepted(),
            },
          );
        } catch (error) {
          // A question may open after queue claim. A definite refusal must
          // reach awaitInputAcceptance as a producer answer, not a lost RPC.
          const code = (error as { code?: unknown } | null)?.code;
          if (code === EXTERNAL_RUNTIME_GOAL_QUESTION_OPEN)
            return { ok: false, code, text: "目标有待回答的问题，这条消息未发送。请回答后重试。" };
          if (code !== EXTERNAL_RUNTIME_TARGET_CHANGED) throw error;
          return {
            ok: false,
            code: EXTERNAL_RUNTIME_TARGET_CHANGED,
            text: "External runtime target changed before its queued turn",
          };
        }
      }
      case "external/answerRunningGoal": {
        const { key, answer, clientMessageId } = payload;
        assertDesktopSessionId(sessionId);
        if (
          typeof key !== "string" ||
          !key ||
          key.length > MAX_EXTERNAL_RUNTIME_TEXT_CHARS ||
          typeof answer !== "string" ||
          !answer.trim() ||
          answer.length > 64 * 1024
        )
          throw new Error("Invalid Goal answer.");
        if (
          clientMessageId !== undefined &&
          (typeof clientMessageId !== "string" ||
            !clientMessageId ||
            clientMessageId.length > MAX_EXTERNAL_RUNTIME_ID_CHARS ||
            clientMessageId.includes("\0"))
        )
          throw new Error("Invalid external runtime clientMessageId");
        const control = deps.externalRuntimeControl();
        if (!control) throw new Error("External runtime control unavailable.");
        if (progress?.goal?.kind === "answerGoal") {
          const token = payload.sessionInputToken;
          if (!deps.answerReserved || !clientMessageId || typeof token !== "string" || !token ||
              key !== progress.goal.questionKey) throw Error("Invalid Goal reservation");
          return deps.answerReserved(sessionId, key, answer, ownerId, clientMessageId,
            { token, handedOff: () => progress.handedOff() });
        }
        return control.answerRunningGoal(sessionId, key, answer, ownerId, clientMessageId);
      }
      case "external/interrupt": {
        assertDesktopSessionId(sessionId);
        // Stop asks with ifOwned: Main, not preload memory, decides which backend
        // runs the session, so a reloaded renderer still interrupts the provider.
        const control = deps.externalRuntimeControl();
        if (
          !control ||
          (payload.ifOwned === true && !deps.externalRuntimeMirror.hasSession(sessionId))
        )
          return { handled: false };
        const { expectedRunId } = payload;
        let expected: CapturedExternalRun | undefined;
        if (expectedRunId !== undefined) {
          if (typeof expectedRunId !== "string" || !expectedRunId)
            throw new Error("Invalid external runtime expectedRunId");
          // Pressed for a run that a newer one has already replaced.
          expected = deps.externalRuntimeMirror.captureActiveRun(sessionId);
          if (!expected || expected.runId !== expectedRunId) return { handled: true, stopped: false };
        }
        await control.interrupt(sessionId, ownerId, expected, {
          keepGoal: payload.keepGoal === true,
        });
        return { handled: true };
      }
      case "external/yieldGoal": {
        assertDesktopSessionId(sessionId);
        return deps.externalRuntimeControl()?.yieldGoal(sessionId, ownerId) ?? false;
      }
      case "external/stop": {
        assertDesktopSessionId(sessionId);
        await deps.externalRuntimeControl()?.stop(sessionId, ownerId);
        return;
      }
    }
  };
}
