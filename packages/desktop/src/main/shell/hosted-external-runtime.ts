import { BUILTIN_TOOLS } from "@cjhyy/code-shell-core";
import { isFeatureEnabled } from "@cjhyy/code-shell-core/extension";
import { CODING_TOOLS } from "@cjhyy/code-shell-capability-coding/capability";
import type { createDesktopHost } from "../desktop-host/main.js";
import { connectExternalRuntimeControl } from "../desktop-host/external-runtime-control-client.js";
import { askUserApprovalRequest } from "../external-runtime-approvals.js";
import { nativeRuntimePolicy } from "../external-runtime-computer-use.js";
import { createExternalMainToolDispatch } from "../external-runtime-interactive-tools.js";
import type { ExternalRuntimeModuleOptions } from "../external-runtime-module.js";
import { notifyRunInterrupted, notifyRunStopRequested } from "../run-stop-signals.js";
import {
  askWithCurrentPanelDeclaration,
  type PanelToolDeclarationLookup,
} from "../external-runtime-panel-approval.js";

export type ExternalRuntimeNativeServices = Pick<
  import("../external-runtime-service-deps.js").ExternalRuntimeServiceDeps,
  | "featureFlags"
  | "ownerAlive"
  | "registerSession"
  | "releaseSession"
  | "readMainAuthority"
  | "sessionStateChanged"
  | "toolContextOverrides"
  | "userTurnInterrupted"
  | "userTurnStarted"
  | "assertRunAdmissible"
  | "mimiTools"
>;

/** Only Main can bind interactive tool handlers and the originally admitted window. */
export function bindHostedExternalRuntime(
  host: Pick<
    ReturnType<typeof createDesktopHost>,
    "openExternalRuntimeControlPort" | "openExternalRuntimePort" | "callBusiness"
  >,
  service: ExternalRuntimeNativeServices,
  browserAvailable: (sessionId: string) => boolean,
  goalRead: (sessionId: string) => void,
  panelDeclaration?: PanelToolDeclarationLookup,
): NonNullable<ExternalRuntimeModuleOptions["hosted"]> {
  return (epoch, mirror, approvals, disconnected) => {
    const lifetime = new AbortController();
    const connection = connectExternalRuntimeControl(
      host.openExternalRuntimeControlPort(lifetime.signal),
      host.callBusiness,
      epoch,
      () => isFeatureEnabled(service.featureFlags(), "external_agent_runtime"),
      mirror,
      () => {
        lifetime.abort();
        disconnected();
      },
      (id, keepGoal) => {
        service.userTurnInterrupted?.(id);
        (keepGoal ? notifyRunInterrupted : notifyRunStopRequested)(id);
      },
      async (request, signal) => {
        const { sessionId, cwd, ownerWebContentsId } = request;
        const mainRoot = request.mainRoot ?? cwd;
        const localRuntimeId =
          request.runtimeId &&
          request.runtimeId !== request.kind &&
          ownerWebContentsId !== undefined &&
          service.ownerAlive?.(ownerWebContentsId) === true
            ? request.runtimeId
            : undefined;
        // Every prompt this start raises names its runtime in the approval log.
        const runtimeApprovals = approvals.forRuntime(request.runtimeId ?? request.kind, cwd);
        const admitted = service.readMainAuthority(mainRoot);
        function assertCurrent() {
          signal.throwIfAborted();
          if (
            ownerWebContentsId !== undefined &&
            service.ownerAlive?.(ownerWebContentsId) === false
          )
            throw Error("External runtime owner window closed");
          mirror.assertOwner(sessionId, ownerWebContentsId);
          const current = service.readMainAuthority(mainRoot);
          if (
            admitted.projectTrusted !== current.projectTrusted ||
            admitted.projectBinding?.projectId !== current.projectBinding?.projectId ||
            admitted.projectBinding?.mainRootId !== current.projectBinding?.mainRootId
          )
            throw Error("External runtime project authority changed");
        }
        assertCurrent();
        const context = () => service.toolContextOverrides?.(sessionId) ?? {};
        const executeTool = createExternalMainToolDispatch(
          request.toolProfile ? [] : [...BUILTIN_TOOLS, ...CODING_TOOLS],
          () => ({
            ...context(),
            cwd,
            sessionId,
            settingsScope: "full",
            askUser: async (question, options) => {
              const result = await runtimeApprovals.request(
                sessionId,
                askUserApprovalRequest(question, { ...options }),
                { signal: options?.signal },
              );
              return result.answer ?? result.reason ?? (result.approved ? "approved" : "denied");
            },
          }),
          () => () => {
            assertCurrent();
            return true;
          },
        );
        return host.openExternalRuntimePort(
          {
            sessionId,
            cwd,
            mainRoot,
            ownerWebContentsId,
            localRuntimeId,
            assertCurrent,
            executeTool,
            browserAvailable: () => browserAvailable(sessionId),
            services: {
              ...service,
              // A Panel tool the owning window no longer declares cannot run;
              // refuse it before the user is asked rather than after.
              requestApproval: askWithCurrentPanelDeclaration(
                (...args: Parameters<typeof runtimeApprovals.request>) =>
                  runtimeApprovals.request(...args),
                panelDeclaration,
                () => {
                  try {
                    assertCurrent();
                    return true;
                  } catch {
                    return false;
                  }
                },
              ),
              cancelApprovals: (id) => approvals.cancelSession(id),
            },
            nativePolicy: {
              ...nativeRuntimePolicy,
              offer: () =>
                nativeRuntimePolicy.offer(
                  {
                    sessionId,
                    restricted: request.toolProfile !== undefined,
                    planMode: request.planMode,
                    permissionMode: request.permissionMode,
                    canPrompt: request.permissionMode !== "dontAsk",
                  },
                  service.featureFlags(),
                ),
            },
          },
          signal,
          true,
        );
      },
      service.sessionStateChanged,
      goalRead,
    );
    return connection;
  };
}
