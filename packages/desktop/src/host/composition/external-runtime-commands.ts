import type {
  ExternalRuntimeLifecycle,
  ExternalRuntimeStartRequest,
} from "../../main/external-runtime-lifecycle.js";
import type {
  ExternalRuntimeStarted,
  HostedRuntimeBackground,
} from "../../main/external-runtime-control.js";
import type { ExternalRuntimeSession } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { ExternalRuntimeWorkspaceLeases } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { takeExternalProfileSwitch } from "../../main/external-runtime-binding-identity.js";

/** Phone inputs reserved by the Host before their run starts. */
interface ReservedInputs {
  pendingMobileStop(token: string): Promise<void> | undefined;
  takeMobileInput(token: string): unknown;
}

/** Main holds the callbacks and workspace mutation. The lifecycle owner sees only data. */
export function createExternalRuntimeCommands(
  service: ExternalRuntimeLifecycle,
  background?: HostedRuntimeBackground,
  inputs?: ReservedInputs,
) {
  const leases = new ExternalRuntimeWorkspaceLeases(service.withWorkspaceMutation.bind(service));
  const started = (sessionId: string, session: ExternalRuntimeSession): ExternalRuntimeStarted => {
    const acpCapabilities = session.acpCapabilities;
    const profileSwitch = takeExternalProfileSwitch(sessionId);
    return {
      kind: session.kind,
      ...(session.runtimeSessionId ? { runtimeSessionId: session.runtimeSessionId } : {}),
      ...(session.continuation ? { continuation: session.continuation } : {}),
      ...(acpCapabilities ? { acpCapabilities } : {}),
      tools: session.listTools().map((tool) => tool.name),
      runtimeEpoch: service.view(sessionId)?.runtimeEpoch,
      submissionTarget: service.submissionTarget(session),
      ...(profileSwitch ? { profileSwitch } : {}),
    };
  };
  return {
    methods: {
      ensure: async (request: ExternalRuntimeStartRequest) =>
        started(request.sessionId, await service.ensure(request)),
      ensureContinuation: async (request: ExternalRuntimeStartRequest) =>
        started(request.sessionId, await service.ensureContinuation(request)),
      prepareSubmission: async (
        ...args: Parameters<ExternalRuntimeLifecycle["prepareSubmission"]>
      ) => {
        const result = await service.prepareSubmission(...args);
        return "receipt" in result
          ? result
          : { started: started(args[0].sessionId, result.session) };
      },
      lookupSubmission: service.lookupSubmission.bind(service),
      // Main's token-bearing sends are reserved phone inputs. Renderer
      // submissions go through sendWithHooks and own a separate queue slot.
      send: async (...args: Parameters<ExternalRuntimeLifecycle["send"]>) => {
        const input = args[1];
        const token = typeof input === "string" ? undefined : input.sessionInputToken;
        if (token && inputs) {
          let pending: Promise<void> | undefined;
          while ((pending = inputs.pendingMobileStop(token))) await pending;
          inputs.takeMobileInput(token);
        }
        return service.send(...args);
      },
      stop: service.stop.bind(service),
      interrupt: service.interrupt.bind(service),
      releaseIdle: service.releaseIdle.bind(service),
      answerRunningGoal: service.answerAdmittedRunningGoal.bind(service),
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
