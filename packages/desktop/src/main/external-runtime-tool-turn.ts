import { withModelTraceContext } from "@cjhyy/code-shell-core/internal";
import type { ExternalRuntimeSessionOptions } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { ExternalRuntimeMimiHost } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { withExternalProviderTurn } from "./external-runtime-approval-turn.js";
import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";
import type { ExternalRuntimeToolProfile } from "./external-runtime-tool-profile.js";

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
