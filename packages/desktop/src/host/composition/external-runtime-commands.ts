import type {
  ExternalRuntimeLifecycle,
  ExternalRuntimeStartRequest,
} from "../../main/external-runtime-lifecycle.js";
import type {
  ExternalRuntimeStarted,
  HostedRuntimeBackground,
} from "../../main/external-runtime-control.js";
import { ExternalRuntimeWorkspaceLeases } from "../../main/external-runtime-workspace-leases.js";

/** Main holds the callbacks and workspace mutation. The lifecycle owner sees only data. */
export function createExternalRuntimeCommands(
  service: ExternalRuntimeLifecycle,
  background?: HostedRuntimeBackground,
) {
  const leases = new ExternalRuntimeWorkspaceLeases(service.withWorkspaceMutation.bind(service));
  const start = async (
    method: "ensure" | "ensureContinuation",
    request: ExternalRuntimeStartRequest,
  ): Promise<ExternalRuntimeStarted> => {
    const session = await service[method](request);
    return {
      kind: session.kind,
      ...(session.runtimeSessionId ? { runtimeSessionId: session.runtimeSessionId } : {}),
      tools: session.listTools().map((tool) => tool.name),
      runtimeEpoch: service.view(request.sessionId)?.runtimeEpoch,
    };
  };
  return {
    methods: {
      ensure: (request: ExternalRuntimeStartRequest) => start("ensure", request),
      ensureContinuation: (request: ExternalRuntimeStartRequest) =>
        start("ensureContinuation", request),
      send: service.send.bind(service),
      stop: service.stop.bind(service),
      interrupt: service.interrupt.bind(service),
      releaseIdle: service.releaseIdle.bind(service),
      answerRunningGoal: service.answerRunningGoal.bind(service),
      yieldGoal: service.yieldGoal.bind(service),
      isCompatible: service.isCompatible.bind(service),
      canResumeGoal: service.canResumeGoal.bind(service),
      getGoal: service.getGoal.bind(service),
      updateGoal: service.updateGoal.bind(service),
      deleteGoal: service.deleteGoal.bind(service),
      extendGoal: service.extendGoal.bind(service),
      assertOutputRecoveryIdle: service.assertOutputRecoveryIdle.bind(service),
      quiesceForOutputRecovery: service.quiesceForOutputRecovery.bind(service),
      revokeProjectTrust: service.revokeProjectTrust.bind(service),
      beginWorkspaceMutation: leases.begin.bind(leases),
      beforeWorkspacePersist: leases.beforePersist.bind(leases),
      endWorkspaceMutation: leases.end.bind(leases),
      stopOwnedBy: service.stopOwnedBy.bind(service),
      stopAll: service.stopAll.bind(service),
      listHostedBackground: () => background?.list() ?? Promise.resolve([]),
      cancelHostedBackground: (request: Parameters<HostedRuntimeBackground["cancel"]>[0]) =>
        background?.cancel(request) ?? Promise.resolve(false),
    },
    close: () => leases.close(),
  };
}
export type ExternalRuntimeMethods = ReturnType<typeof createExternalRuntimeCommands>["methods"];
export type ExternalRuntimeInvoke = <K extends keyof ExternalRuntimeMethods>(
  method: K,
  ...args: Parameters<ExternalRuntimeMethods[K]>
) => Promise<Awaited<ReturnType<ExternalRuntimeMethods[K]>>>;
