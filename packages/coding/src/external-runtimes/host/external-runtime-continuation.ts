import type { ExternalRuntimeStartRequest } from "./external-runtime-lifecycle.js";
import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";
import { activeBindingRuntimeId, bindingUnavailable } from "./external-runtime-binding-identity.js";
import { externalRecoverySessionIdentity } from "./external-runtime-state.js";

type ContinuationConfiguration = ExternalRuntimeLiveSession["continuationConfiguration"];

export interface RecoveredExternalRuntimeContinuation {
  identity: string;
  configuration: ContinuationConfiguration;
}

/** Restore the accepted runtime configuration without borrowing another owner's local grant. */
export function resolveExternalRuntimeContinuation(
  request: ExternalRuntimeStartRequest,
  live: ContinuationConfiguration | undefined,
  recovered: RecoveredExternalRuntimeContinuation | undefined,
  receipt = false,
): ExternalRuntimeStartRequest {
  if (recovered && recovered.identity !== externalRecoverySessionIdentity(request.sessionId))
    throw new Error("Recovered runtime Session identity changed");
  const current = live ?? recovered?.configuration;
  // A receipt belongs to its recorded operation/configuration, even after a later switch.
  const configuration = receipt && current?.runtimeId !== request.runtimeId ? undefined : current;
  if (!receipt) {
    const localRuntimeId = configuration
      ? configuration.runtimeId
      : activeBindingRuntimeId(request.sessionId);
    if (localRuntimeId && !request.runtimeId)
      throw new Error("Continue this locally approved runtime from its Desktop Host");
    if (localRuntimeId && request.runtimeId !== localRuntimeId) throw bindingUnavailable();
  }
  return {
    ...configuration,
    ...request,
    workspaceProfile: request.workspaceProfile,
    profileChoice: request.profileChoice,
    permissionMode: request.permissionMode ?? configuration?.permissionMode ?? "default",
  };
}
