import { EXTERNAL_RUNTIME_TARGET_CHANGED } from "./external-runtime-rpc.js";
import {
  parseExternalRuntimeProfileChoice,
  persistedProfileChoice,
  profileChoiceKey,
  requestedProfileChoice,
} from "./external-runtime-profile-choice.js";
import {
  type AdmitExternalRun,
  type InputAttachmentMeta,
} from "./external-runtime-host-contracts.js";
import { SessionManager, type PermissionMode } from "@cjhyy/code-shell-core/extension";
import { type GoalConfig } from "@cjhyy/code-shell-core/extension/host";
import {
  assertClientSessionId,
  isPersistedExternalRuntime,
  parseExternalRuntimeModelKey,
  persistedExternalRuntimeModelKey,
} from "@cjhyy/code-shell-core/browser/session";
import type { ExternalRuntimeControl, ExternalRuntimeMirror } from "./external-runtime-control.js";
import type {
  DesktopExternalRuntimeTurnInput,
  ExternalRuntimeStartRequest,
} from "./external-runtime-lifecycle.js";
import { externalPermissionMode } from "./external-runtime-start-request.js";
import type { ExternalRuntimeToolPreset } from "./external-runtime-tool-presets.js";

type PriorSubmission = NonNullable<Awaited<ReturnType<ExternalRuntimeControl["lookupSubmission"]>>>;

type SubmissionResult = {
  ok: boolean;
  message?: string;
  uncertain?: true;
  code?: string;
  receipt?: PriorSubmission["receipt"];
};

function submissionFailure(error: unknown, uncertain = false): SubmissionResult {
  const { code } = (error as { code?: unknown } | null) ?? {};
  const deliveryRefused =
    code === EXTERNAL_RUNTIME_TARGET_CHANGED || code === "EXTERNAL_RUNTIME_OPERATION_CONFLICT";
  return {
    ok: false,
    ...(uncertain && !deliveryRefused ? { uncertain: true } : {}),
    ...(typeof code === "string" && code.startsWith("EXTERNAL_RUNTIME_") ? { code } : {}),
    message: error instanceof Error ? error.message : String(error),
  };
}

function priorSubmissionResult(prior: PriorSubmission): SubmissionResult {
  const receipt = prior.receipt ? { receipt: prior.receipt } : {};
  if (prior.ok) return { ok: true, ...receipt };
  if (prior.reason === "replay_incomplete")
    return {
      ok: false,
      uncertain: true,
      message: prior.receipt
        ? "原消息已接纳，执行结果尚未确认。"
        : "会话历史无法完整核验，本次未提交。",
      ...receipt,
    };
  return { ok: false, message: prior.text ?? "原外部执行未完成。", ...receipt };
}

/** A scheduled task's turn; see `runAutomation`. */
export interface AutomationSubmission {
  sessionId: string;
  text: string;
  clientMessageId: string;
  modelKey: string;
  signal?: AbortSignal;
  /** Start this new Session; omitted = continue an existing one. */
  newSession?: { cwd: string; profileName?: string };
  /** Called once the runtime durably accepted the turn. */
  onAccepted?: () => void;
}

/** Main-only options; never read from a caller's params. */
interface SubmissionOptions {
  newOccurrence?: string;
  /** Never run wider than the Session's own permission. */
  withinSession?: true;
  /** The verified owner's own message: exactly the Session's own permission. */
  fromOwner?: true;
  /** Start-level restriction the runtime must be (re)started with for this turn. */
  toolProfile?: ExternalRuntimeToolPreset;
  /** Settle with the turn's own result instead of at durable acceptance. */
  waitForCompletion?: boolean;
  /** Interrupts the admitted turn. */
  signal?: AbortSignal;
  onAccepted?: () => void;
  traceSource?: string;
}

/** The part of a window this path needs: its identity and whether it is gone. */
interface OwnerWindow {
  isDestroyed(): boolean;
  webContents: { id: number };
}

/** Main-originated IM/delegation submissions keep their selected provider. */
export function createExternalRuntimeHostSubmission(deps: {
  admitRun?: AdmitExternalRun;
  control(): Pick<
    ExternalRuntimeControl,
    "epoch" | "prepareSubmission" | "lookupSubmission" | "send" | "stop" | "interrupt"
  > | null;
  mirror: Pick<ExternalRuntimeMirror, "hasSession" | "isSessionRunning">;
  ownerWindow(sessionId: string): OwnerWindow | undefined;
  sessions?: SessionManager;
  initialContext(sessionId: string): Promise<string | undefined>;
  /** Resolves the authorized execution directory with the Host's project authority. */
  resolveStartWorkspace: (
    sessionId: string,
    requestedCwd: unknown,
  ) => Promise<{ cwd: string; mainRoot: string; assertStartAuthority: () => void }>;
}) {
  const sessions = deps.sessions ?? new SessionManager();
  const { resolveStartWorkspace } = deps;
  async function run(
    params: Record<string, unknown>,
    options: SubmissionOptions = {},
  ): Promise<SubmissionResult> {
    try {
      const sessionId = params.sessionId;
      assertClientSessionId(sessionId);
      const control = deps.control();
      if (!control) throw new Error("外部运行时尚未就绪，未切换到 API 模型。");
      const state = sessions.readSessionState(sessionId);
      const modelKey =
        typeof params.model === "string" ? params.model : persistedExternalRuntimeModelKey(state);
      const parsed = parseExternalRuntimeModelKey(modelKey);
      if (!parsed?.model || parsed.runtimeId)
        throw new Error("外部会话的模型配置无效，未切换到 API 模型。");
      if (params.requireExisting && !state) throw new Error("原工作会话不存在。");
      const requestedCwd = state?.cwd ?? params.cwd;
      if (typeof requestedCwd !== "string" || !requestedCwd) throw new Error("工作目录不可用。");
      const canReplay =
        state && typeof params.clientMessageId === "string" && !!params.clientMessageId;
      // Three-state choice wins; a legacy name stays a name. Both compare by
      // ProfileChoice key, so none and inherit never collapse into "no name".
      const requestedChoice = parseExternalRuntimeProfileChoice(params.profileChoice);
      const requestedProfile =
        typeof params.workspaceProfile === "string" ? params.workspaceProfile : undefined;
      const profileRequest = requestedChoice
        ? { profileChoice: requestedChoice }
        : requestedProfile !== undefined
          ? { workspaceProfile: requestedProfile }
          : {};
      // A legacy "" clears the name, i.e. requests project inheritance.
      const requestedKey =
        requestedChoice || requestedProfile !== undefined
          ? profileChoiceKey(requestedProfileChoice(profileRequest))
          : undefined;
      const choiceKey = (value: typeof state) => profileChoiceKey(persistedProfileChoice(value));
      const originalKey = choiceKey(state);
      let bindingProfile = false;
      const workspace = await resolveStartWorkspace(sessionId, requestedCwd);
      const ownerWindow = deps.ownerWindow(sessionId);
      const assertCurrent = () => {
        workspace.assertStartAuthority();
        if (deps.control()?.epoch !== control.epoch || ownerWindow?.isDestroyed())
          throw new Error("会话运行环境已改变，请重试。");
        const current = sessions.readSessionState(sessionId);
        if (
          choiceKey(current) !== originalKey &&
          !(bindingProfile && requestedKey !== undefined && choiceKey(current) === requestedKey)
        )
          throw Object.assign(new Error("会话人设已改变，请重试。"), {
            code: EXTERNAL_RUNTIME_TARGET_CHANGED,
          });
        if (state) {
          if (
            !current ||
            current.cwd !== state.cwd ||
            current.startedAt !== state.startedAt ||
            persistedExternalRuntimeModelKey(current) !== persistedExternalRuntimeModelKey(state)
          )
            throw new Error("会话模型或工作目录已改变，请重试。");
        } else if (current && persistedExternalRuntimeModelKey(current) !== modelKey) {
          throw new Error("会话模型或工作目录已改变，请重试。");
        }
        return current;
      };
      assertCurrent();
      // Held to the Session's own setting, full access is that setting. One that
      // cannot be read counts as asking.
      const hostMode = options.fromOwner
        ? "bypassPermissions"
        : params.permissionMode === "dontAsk" ||
            params.permissionMode === "acceptEdits" ||
            params.permissionMode === "bypassPermissions" ||
            params.permissionMode === "plan"
          ? params.permissionMode
          : "default";
      const settings = await deps.admitRun?.({
        sessionId,
        version: 3,
        hostMode,
        ...(options.withinSession && { continues: true as const }),
        requested: { model: modelKey, planMode: params.planMode },
        ...((!state || options.newOccurrence) && { created: { mainRoot: workspace.mainRoot } }),
      });
      const admitted = settings?.admission;
      if (admitted?.modelExplicit && admitted.model !== modelKey)
        throw new Error("外部会话模型已改变，请重新确认执行目标。");
      assertCurrent();
      const authorize = async () => {
        await settings?.assertCurrent();
        assertCurrent();
      };
      const request: ExternalRuntimeStartRequest = {
        ...(options.newOccurrence && {
          creation: {
            origin: "automation",
            occurrence: options.newOccurrence,
            ...(admitted?.initial && { settings: admitted.initial }),
          },
        }),
        kind: parsed.kind,
        sessionId,
        cwd: workspace.cwd,
        mainRoot: workspace.mainRoot,
        modelKey,
        model: parsed.model,
        ...(typeof params.permissionMode === "string"
          ? { permissionMode: params.permissionMode as PermissionMode }
          : {}),
        ...(typeof params.planMode === "boolean" ? { planMode: params.planMode } : {}),
        ...(admitted && {
          // The same request a window makes, so its live runtime is kept.
          permissionMode: externalPermissionMode(admitted.permissionMode),
          planMode: admitted.planMode,
        }),
        ...profileRequest,
        ...(options.toolProfile ? { toolProfile: options.toolProfile } : {}),
        ...(ownerWindow ? { ownerWebContentsId: ownerWindow.webContents.id } : {}),
      };
      const text = typeof params.task === "string" ? params.task : "";
      if (!text.trim()) throw new Error("消息不能为空。");
      const attachments = Array.isArray(params.attachments)
        ? (params.attachments as InputAttachmentMeta[]).map((attachment) => ({
            path: attachment.absPath,
            kind: attachment.kind === "image" ? ("image" as const) : ("file" as const),
            ...(attachment.mime ? { mime: attachment.mime } : {}),
          }))
        : [];
      const input: DesktopExternalRuntimeTurnInput = {
        text,
        ...(typeof params.displayText === "string" ? { displayText: params.displayText } : {}),
        ...(typeof params.clientMessageId === "string"
          ? { clientMessageId: params.clientMessageId }
          : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(params.goal ? { goal: params.goal as string | GoalConfig } : {}),
        ...(params.mobileGoalBase === null ? { mobileGoalBase: null } : {}),
        ...(params.disableGoal === true ? { disableGoal: true } : {}),
        modelTraceSource: options.traceSource ?? "im-work-external",
      };
      const expectedGoal = params.goalContinuation as
        | { goalId: string; revision: number }
        | undefined;
      if (canReplay) {
        const prior = await control.lookupSubmission(
          { ...request, authorize },
          input,
          expectedGoal,
        );
        assertCurrent();
        if (prior) return priorSubmissionResult(prior);
      }
      const initialContext = await deps.initialContext(sessionId);
      assertCurrent();
      bindingProfile = requestedKey !== undefined;
      const prepared = await control.prepareSubmission(
        { ...request, initialContext, authorize },
        input,
        expectedGoal,
        !!state,
      );
      if ("receipt" in prepared) {
        assertCurrent();
        return priorSubmissionResult(prepared.receipt);
      }
      const { started } = prepared;
      const preparedProfile = choiceKey(assertCurrent());
      const assertPrepared = () => {
        if (choiceKey(assertCurrent()) !== preparedProfile)
          throw Object.assign(new Error("会话人设已改变，请重试。"), {
            code: EXTERNAL_RUNTIME_TARGET_CHANGED,
          });
      };
      options.signal?.throwIfAborted();
      return await new Promise((resolve) => {
        let settled = false;
        let submitting = false;
        const interrupt = () => {
          void control.interrupt(sessionId).catch(() => {});
        };
        options.signal?.addEventListener("abort", interrupt, { once: true });
        const finish = (result: SubmissionResult) => {
          if (!settled) {
            settled = true;
            options.signal?.removeEventListener("abort", interrupt);
            resolve(result);
          }
        };
        void control
          .send(
            sessionId,
            {
              ...input,
              ...(started.submissionTarget ? { submissionTarget: started.submissionTarget } : {}),
            },
            undefined,
            expectedGoal,
            {
              beforeInput: async () => {
                await settings?.assertCurrent();
                assertPrepared();
                submitting = true;
              },
              accepted: (receipt) => {
                options.onAccepted?.();
                if (!options.waitForCompletion)
                  finish({ ok: true, ...(receipt ? { receipt } : {}) });
              },
            },
          )
          .then(
            (result) =>
              finish(
                result.receipt || result.reason === "replay_incomplete"
                  ? priorSubmissionResult(result)
                  : { ok: result.ok, ...(result.text ? { message: result.text } : {}) },
              ),
            (error) => finish(submissionFailure(error, submitting)),
          );
      });
    } catch (error) {
      return submissionFailure(error);
    }
  }
  return {
    /** Delegated work. In a Session that already exists it keeps to that Session's permission. */
    run: (params: Record<string, unknown>) =>
      run(params, params.requireExisting === true ? { withinSession: true } : {}),
    /**
     * One unattended read-only scheduled turn: the formal start entry with the
     * read-only preset, plan sandbox and no approval prompts; settles with the
     * turn's own result. Continues an existing Session, or starts the named new
     * one in an authorized project. Dedup by the caller's per-trigger
     * clientMessageId (and, for a new Session, a per-trigger session id).
     */
    runAutomation(input: AutomationSubmission) {
      return run(
        {
          sessionId: input.sessionId,
          task: input.text,
          displayText: input.text,
          clientMessageId: input.clientMessageId,
          model: input.modelKey,
          ...(input.newSession
            ? {
                cwd: input.newSession.cwd,
                ...(input.newSession.profileName
                  ? { profileChoice: { kind: "profile", name: input.newSession.profileName } }
                  : {}),
              }
            : { requireExisting: true }),
          planMode: true,
          permissionMode: "dontAsk",
        },
        {
          toolProfile: { preset: "automation-read-only" },
          ...(input.newSession && { newOccurrence: input.clientMessageId }),
          waitForCompletion: true,
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.onAccepted ? { onAccepted: input.onAccepted } : {}),
          traceSource: "automation-external",
        },
      );
    },
    isExternal: (sessionId: string) => {
      const state = sessions.readSessionState(sessionId);
      return state ? isPersistedExternalRuntime(state) : deps.mirror.hasSession(sessionId);
    },
    isRunning: (sessionId: string) => deps.mirror.isSessionRunning(sessionId),
    async runBound({
      fromOwner,
      ...input
    }: {
      sessionId: string;
      text: string;
      displayText?: string;
      clientMessageId: string;
      attachments?: InputAttachmentMeta[];
      /** The verified owner wrote this; anything else keeps asking for every step. */
      fromOwner?: true;
    }) {
      const result = await run(
        {
          ...input,
          task: input.text,
          displayText: input.displayText ?? input.text,
          requireExisting: true,
        },
        { withinSession: true, ...(fromOwner && { fromOwner }) },
      );
      return {
        started: result.ok,
        ...(result.message ? { reason: result.message } : {}),
        ...(result.uncertain ? { uncertain: result.uncertain } : {}),
        ...(result.code ? { code: result.code } : {}),
        ...(result.receipt ? { receipt: result.receipt } : {}),
      };
    },
    async stop(sessionId: string) {
      const control = deps.control();
      if (!control) throw new Error("外部运行时尚未就绪。");
      await control.stop(sessionId);
    },
  };
}
