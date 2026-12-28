import {
  withExternalPrompt,
  type ExternalRuntimeDirectory,
  ExternalRuntimeLifecycle,
  ExternalRuntimeMemory,
  createExternalRuntimeBackgroundWork,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { desktopClaudeWriters } from "./claude-session-writer.js";
import { desktopCodexThreadWriter } from "./codex-thread-writer.js";
import { canonicalKey } from "@cjhyy/code-shell-core/internal";
import type { FeatureFlagOverrides } from "@cjhyy/code-shell-core/extension";
import { externalRuntimeWorkspaceForSession } from "../../main/external-runtime-tool-context.js";
import type { PetReportToMimiEvent } from "@cjhyy/code-shell-pet";
import { runProofAutoApproves } from "@cjhyy/code-shell-host/session-v2";
import { desktopExternalRuntimeMimi } from "../../main/external-runtime-mimi-tools.js";
import { createDesktopRuntimeLaunchResolver } from "../../main/runtime-launch-environment.js";
import { getProjectStore } from "../../main/project-store.js";
import type { HostOutput } from "../../main/desktop-host/host-output.js";
import type { OutputHistoryFence } from "../../shared/output-history-fence.js";
import type { HostedExternalRuntimeCallbacks } from "./external-runtime-control-port.js";
import type { HostedExternalRuntimeScopes } from "./external-runtime-scopes.js";

/** The utility process owns the provider, recorder, Goals and background work.
 * Main supplies session-bound interactive effects over its private authority port. */
export function createHostedExternalRuntime(
  scopes: HostedExternalRuntimeScopes,
  callbacks: HostedExternalRuntimeCallbacks,
  output: Pick<HostOutput, "mutate">,
  failOutput: (error: unknown) => void,
  history: OutputHistoryFence,
  featureFlags: () => FeatureFlagOverrides,
  readMemoryIndex: NonNullable<
    import("@cjhyy/code-shell-capability-coding/external-runtimes/host").ExternalRuntimeServiceDeps["readMemoryIndex"]
  >,
  /** Required: a Session left without it would open the ledger itself, and nothing here holds the key. */
  operationLedger: NonNullable<
    import("@cjhyy/code-shell-capability-coding/external-runtimes/host").ExternalRuntimeServiceDeps["operationLedger"]
  >,
  immediateDelegation?: import("@cjhyy/code-shell-pet/protocol").ImmediateDelegationRequest,
  runtimeDirectory?: ExternalRuntimeDirectory,
  legacyRoomProcesses?: string,
  titles?: import("@cjhyy/code-shell-capability-coding/external-runtimes/host").ExternalRuntimeServiceDeps["titles"],
  creation?: import("@cjhyy/code-shell-capability-coding/external-runtimes/host").ExternalRuntimeServiceDeps["creation"],
  mimiSessionsRead?: import("@cjhyy/code-shell-capability-coding/external-runtimes/host").ExternalMimiSessionsRead,
  admitRun?: import("../../main/run-admission-client.js").AdmitRun,
  writerChanged?: import("@cjhyy/code-shell-capability-coding/external-runtimes/host").ExternalRuntimeServiceDeps["writerChanged"],
) {
  const claude = desktopClaudeWriters(legacyRoomProcesses);
  return new ExternalRuntimeLifecycle(
    {
      admitRun,
      writerChanged,
      operationLedger,
      mimi: desktopExternalRuntimeMimi,
      prepareRuntimeLaunch: createDesktopRuntimeLaunchResolver(),
      runProofAutoApproves,
      featureFlags,
      titles,
      creation,
      admitRuntime: runtimeDirectory?.admit.bind(runtimeDirectory),
      runtimeDirectory,
      startSession: claude.startSession,
      codexThreadWriter: () => desktopCodexThreadWriter(undefined, legacyRoomProcesses),
      isLocalRuntimeOwner: (request) => {
        const proof = scopes.startingScope().localRuntimeOwner;
        return (
          !!proof &&
          proof.runtimeId === request.runtimeId &&
          proof.owner === request.ownerWebContentsId
        );
      },
      immediateDelegation,
      mimiSessionsRead,
      readMemoryIndex,
      mainCallbacks: callbacks,
      memory: new ExternalRuntimeMemory(),
      backgroundWork: createExternalRuntimeBackgroundWork(),
      captureHistoryWrite: (id) => history.capture(id),
      beforeInterrupt: callbacks.beforeInterrupt,
      sessionStateChanged: callbacks.stateChanged,
      userTurnStarted: (id) => scopes.forSession(id).port.userStarted(),
      assertRunAdmissible: async (id) => {
        await scopes.forSession(id).port.admitRun();
        claude.assertAvailable(id);
      },
      registerSession: (id, cwd, owner) => scopes.register(id, cwd, owner),
      releaseSession: (id) => scopes.release(id),
      emit: (sessionId, event, queuedAtTerminal) => {
        void output
          .mutate({ type: "publish", owned: true, sessionId, event, queuedAtTerminal })
          .catch(failOutput);
      },
      readMainAuthority: (root, id) => {
        if (!id) throw Error("Missing external runtime session");
        const scope = scopes.forSession(id);
        if (canonicalKey(scope.mainRoot) !== canonicalKey(root))
          throw Error("External runtime project changed");
        const authority = scope.port.authority();
        const project = getProjectStore().resolveExactRootSync(root);
        if (
          project?.project.id !== authority.projectBinding?.projectId ||
          project?.mainRoot.id !== authority.projectBinding?.mainRootId
        )
          throw Error("External runtime project binding changed");
        return authority;
      },
      toolContextOverrides: (id) => ({
        workspace: externalRuntimeWorkspaceForSession(id),
        openDelegatedApprovalScope: (request) =>
          scopes.forSession(id).port.openDelegatedApprovalScope(request),
        delegatedBrowserAvailable: scopes.forSession(id).capabilities.browser,
      }),
      openProviderTurn: (id, signal) => scopes.forSession(id).port.openTurn(signal),
      createMainToolDispatch: (_catalog, _bindings, captureAuthority) => {
        const { port } = scopes.startingScope();
        return async (request, call) => {
          const check = captureAuthority();
          if (!check()) throw Error("External runtime tool authority expired");
          const result = await port.currentTurn().executeTool(request, call);
          if (!check()) throw Error("External runtime tool authority expired");
          return result;
        };
      },
      requestApproval: (id, request, options) =>
        withExternalPrompt(id, options?.attempt, (origin) =>
          scopes.forSession(id).port.approval().requestApproval(request, options?.signal, origin),
        ),
      mimiTools: () => {
        const { port, capabilities } = scopes.startingScope();
        return {
          ...(capabilities.readNotice && {
            readNotice: (_id, action, args) => port.currentTurn().readNotice(action, args),
          }),
          ...(capabilities.notify && {
            upsertRule: (_id: string, args: Record<string, unknown>) =>
              port.currentTurn().upsertRule(args),
          }),
          ...(capabilities.report && {
            report: (event) => port.currentTurn().report(event as PetReportToMimiEvent),
          }),
        };
      },
    },
    {
      offer: (input) => {
        // Continuation can restore a narrower profile than its Main caller requested.
        if (
          input.restricted ||
          input.planMode ||
          input.permissionMode === "plan" ||
          input.permissionMode === "dontAsk" ||
          (!input.canPrompt && input.permissionMode !== "bypassPermissions")
        )
          return;
        return scopes.forSession(input.sessionId).port.nativeOffer();
      },
      presentCodex: (id, card) => scopes.forSession(id).port.approval().presentCodex(card),
      presentClaude: (id, prompt) => scopes.forSession(id).port.currentTurn().presentClaude(prompt),
    },
  );
}
