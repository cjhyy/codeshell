import { withExternalProviderTurn } from "./external-runtime-approval-turn.js";
import type { ToolContext } from "@cjhyy/code-shell-core/extension";
import type { AgentBridge } from "./agent-bridge.js";
import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";
import type { ExternalRuntimeToolProfile } from "./external-runtime-tool-profile.js";
import type { ExternalRuntimeMimiHost } from "./external-runtime-mimi-tools.js";
import type { ExternalRuntimeSessionOptions } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { legacySingleRootWorkspace, withModelTraceContext } from "@cjhyy/code-shell-core/internal";
import { getProjectStore, type ProjectStore } from "./project-store.js";
import { getSessionCwdIndex, type SessionCwdIndex } from "./session-cwd-index.js";

/** Resolve the same mounted roots used to admit a native Session run. */
export function externalRuntimeWorkspaceForSession(
  sessionId: string,
  dependencies: {
    index: Pick<SessionCwdIndex, "refreshSync">;
    projects: Pick<ProjectStore, "resolveRunProjectSync" | "resolveExactRootSync">;
  } = { index: getSessionCwdIndex(), projects: getProjectStore() },
): NonNullable<ToolContext["workspace"]> {
  const session = dependencies.index.refreshSync(sessionId);
  if (!session) throw new Error("External runtime Session workspace is unavailable");
  const projectId =
    session.projectId ?? dependencies.projects.resolveExactRootSync(session.cwd)?.project.id;
  if (projectId) {
    return dependencies.projects.resolveRunProjectSync(
      projectId,
      sessionId,
      session,
      session.mainRootId,
    ).workspaceContext;
  }
  return legacySingleRootWorkspace(session.workspaceRoot ?? session.cwd);
}

/** Bind external-runtime tools to the same session-owned Host seams as native tools. */
export function externalRuntimeToolContextForSession(
  bridge: Pick<AgentBridge, "panelBridgeForSession" | "injectCredentialForSession">,
  sessionId: string,
  browser: ToolContext["browser"],
  workspace?: ToolContext["workspace"],
): Pick<ToolContext, "panels" | "browser" | "injectCredentialToBrowser" | "workspace"> {
  return {
    workspace,
    panels: bridge.panelBridgeForSession(sessionId),
    browser,
    injectCredentialToBrowser: (credentialId, scope, expectedApprovalIdentity) =>
      bridge.injectCredentialForSession(sessionId, credentialId, scope, expectedApprovalIdentity),
  };
}

/** ToolExecutor calls are pinned to the provider round and its current Host grant. */
export function captureExternalRuntimeToolTurn({
  entry,
  operations,
  toolProfile,
  managerReadNotice,
  sessionId,
  current,
}: {
  entry?: ExternalRuntimeLiveSession;
  operations: ExternalRuntimeLiveSession["operations"];
  toolProfile?: ExternalRuntimeToolProfile;
  managerReadNotice?: ExternalRuntimeMimiHost["readNotice"];
  sessionId: string;
  current(): boolean;
}): ReturnType<NonNullable<ExternalRuntimeSessionOptions["captureRunContext"]>> {
  if (
    entry?.operations !== operations ||
    !entry.lifecycle.active ||
    !entry.lifecycle.turnActive ||
    !current()
  )
    return undefined;
  const run = operations.current?.capture();
  const physicalTurn = entry.providerTurn;
  const modelTrace = entry.modelTrace;
  const traceContext = {
    sessionId,
    runId: entry.recorder.outputRunId,
    workspacePath: entry.cwd,
  };
  const turnSignal = entry.toolTurnAbort?.signal;
  if (!run || !physicalTurn || !turnSignal) return undefined;
  return {
    ...run,
    ...(toolProfile
      ? {
          runScopedServices: {
            ...toolProfile.services(),
            ...(managerReadNotice && { petReadNotices: managerReadNotice }),
          },
        }
      : {}),
    ...(entry.profileControl ? { runYield: entry.profileControl.runYield } : {}),
    signal: AbortSignal.any([run.signal, turnSignal]),
    runToolWithTrace: (toolCallId, operation, toolName) => {
      const bounded = () =>
        withExternalProviderTurn(
          physicalTurn,
          () => entry.profileControl?.call(toolCallId, toolName, operation) ?? operation(),
        );
      return modelTrace
        ? modelTrace.runHostTool(toolCallId, bounded)
        : withModelTraceContext(traceContext, bounded);
    },
    assertCurrent: () => {
      run.assertCurrent();
      if (!entry.lifecycle.turnActive || entry.providerTurn !== physicalTurn || !current())
        throw new Error("External provider turn changed");
    },
  };
}
