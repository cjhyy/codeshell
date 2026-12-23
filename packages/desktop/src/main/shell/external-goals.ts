import type { BrowserWindow } from "electron";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models.js";
import { assertDesktopSessionId } from "../session-validation.js";
import { externalPermissionMode } from "../external-runtime-renderer-start.js";
import type { AdmitRun } from "../run-admission-client.js";
import {
  continuesInterruptedGoal,
  createExternalGoalRpcHandler,
  goalLeftAlone,
  isExternalGoalRequest,
  type ExternalGoalRpcHandler,
} from "../external-runtime-goal-rpc.js";
import type { ExternalRuntimeControl, ExternalRuntimeMirror } from "../external-runtime-control.js";
import { assertOutputHistoryWriteAvailable } from "../session-output-history-lease.js";

export function nativeExternalGoals(deps: {
  window(id: number): BrowserWindow | undefined;
  ownsMimiDocument(id: number, sessionId: string): boolean;
  documentSignal(window: BrowserWindow): AbortSignal;
  watchOwner(id: string, ownerId: number): { signal: AbortSignal; release(): void };
  call: CallShellBusiness;
  /** The Host's decision of this Session's permission and model. */
  admitRun: AdmitRun;
  runtime(): ExternalRuntimeControl | null;
  mirror: Pick<ExternalRuntimeMirror, "hasSession">;
  hasWorker(): boolean;
  onGoalRead(id: string): void;
}): ExternalGoalRpcHandler {
  return (request, ownerId, checkDocument) => {
    if (!isExternalGoalRequest(request)) return;
    return (async () => {
      const sessionId = request.params?.sessionId;
      assertDesktopSessionId(sessionId);
      const continues = continuesInterruptedGoal(request);
      const window = deps.window(ownerId);
      if (!window) {
        if (continues) return goalLeftAlone(request);
        if (!deps.ownsMimiDocument(ownerId, sessionId))
          throw Error("Goal controls require a live workbench");
        const record = await deps.call("goals/read", { sessionId });
        checkDocument?.();
        if (
          record.external ||
          (deps.runtime() && deps.mirror.hasSession(sessionId)) ||
          !deps.ownsMimiDocument(ownerId, sessionId)
        )
          throw Error("External Goal controls require a workbench");
        if (request.method === "agent/goalGet" && !deps.hasWorker())
          return { jsonrpc: "2.0", id: request.id, result: record.goal };
        return undefined;
      }
      const document = deps.documentSignal(window);
      const lease = deps.watchOwner(sessionId, ownerId);
      const signal = AbortSignal.any([document, lease.signal]);
      const service = deps.runtime();
      const live = () => !!service && deps.mirror.hasSession(sessionId);
      const check = () => {
        signal.throwIfAborted();
        checkDocument?.();
        if (window.isDestroyed() || deps.runtime()?.epoch !== service?.epoch)
          throw Error("Goal authority changed");
        assertOutputHistoryWriteAvailable(sessionId);
      };
      try {
        check();
        if (continues && live()) return goalLeftAlone(request);
        const cold = live() ? undefined : await deps.call("goals/read", { sessionId }, signal);
        check();
        if (
          continues &&
          (live() ||
            !cold?.external ||
            cold.goal.paused ||
            ("waitingForUser" in cold.goal && cold.goal.waitingForUser))
        )
          return goalLeftAlone(request);
        if (cold && !cold.external && !live()) {
          // A durable native Goal remains visible when no stdio worker is running.
          if (request.method === "agent/goalGet" && !deps.hasWorker())
            return { jsonrpc: "2.0", id: request.id, result: cold.goal };
          return undefined;
        }
        if (!service) throw Error("External runtime service unavailable");
        if (request.method === "agent/goalGet" && cold && !live()) {
          deps.onGoalRead(sessionId);
          check();
          return { jsonrpc: "2.0", id: request.id, result: cold.goal };
        }
        const handler = createExternalGoalRpcHandler({
          isExternalSession: () => true,
          authorize: check,
          onGoalRead: deps.onGoalRead,
          service: () => ({
            getGoal: async (id, caller) => {
              if (deps.mirror.hasSession(id)) return service.getGoal(id, caller);
              const snapshot = await deps.call("goals/read", { sessionId: id }, signal);
              check();
              if (!snapshot.external) throw Error("External task runtime changed");
              return snapshot.goal;
            },
            updateGoal: service.updateGoal,
            deleteGoal: service.deleteGoal,
            extendGoal: service.extendGoal,
          }),
          async prepareResume(id, caller) {
            if (await service.canResumeGoal(id, caller)) return;
            const initial = await deps.call(
              "goals/resume",
              { sessionId: id, includeContext: true },
              signal,
            );
            check();
            // The Session's stored permission, as for a message sent from the
            // composer. The turn itself compares both and refuses a mismatch.
            const settings = await deps.admitRun({
              sessionId: id,
              version: 3,
              requested: { model: initial.modelKey },
            });
            check();
            const modelKey = settings.admission.modelCleared
              ? ""
              : (settings.admission.model ?? initial.modelKey);
            const model = parseExternalRuntimeModelKey(modelKey);
            if (!model || model.runtimeId) throw Error("External goal model unavailable");
            let projectBound = initial.projectBound;
            await service.ensure({
              kind: model.kind,
              sessionId: id,
              modelKey,
              ...(model.model ? { model: model.model } : {}),
              cwd: initial.cwd,
              mainRoot: initial.mainRoot,
              initialContext: initial.initialContext,
              permissionMode: externalPermissionMode(settings.admission.permissionMode),
              planMode: settings.admission.planMode,
              hasGoal: true,
              ownerWebContentsId: ownerId,
              async authorize() {
                const current = await deps.call(
                  "goals/resume",
                  { sessionId: id, includeContext: false },
                  signal,
                );
                if (
                  current.identity !== initial.identity ||
                  (projectBound && !current.projectBound)
                )
                  throw Error("External goal Session changed before startup");
                projectBound = current.projectBound;
                await settings.assertCurrent();
                check();
              },
            });
          },
        });
        return await handler(request, ownerId, check);
      } finally {
        lease.release();
      }
    })();
  };
}
