import { samePetTarget } from "./delegation.js";
import type { PetWorkDelegation, PetWorkDelegationDecision } from "./delegation.js";

/** Hard cap shared with the host reader (readPetWorkDelegations). */
export const MAX_PENDING_PET_DELEGATIONS = 8;

/** Work accepted for launch after a manager turn without immediate launch. */
export function createDeferredDelegationList(options: {
  maxPending: number;
  publish: (entries: readonly PetWorkDelegation[]) => void;
}) {
  const entries: PetWorkDelegation[] = [];
  return (delegation: PetWorkDelegation): PetWorkDelegationDecision => {
    if (
      entries.some(
        (entry) =>
          entry.workspaceId === delegation.workspaceId &&
          entry.reusableSessionId === delegation.reusableSessionId &&
          samePetTarget(entry.executionTarget, delegation.executionTarget) &&
          entry.objective === delegation.objective,
      )
    ) {
      return {
        ok: false,
        error: "the same delegation is already recorded for this turn; do not add it again.",
      };
    }
    if (
      delegation.reusableSessionId &&
      entries.some((entry) => entry.reusableSessionId === delegation.reusableSessionId)
    ) {
      return {
        ok: false,
        error:
          "this Session already has work recorded for this turn. Deferred work cannot be revised in this turn; do not add a replacement.",
      };
    }
    if (entries.length >= options.maxPending) {
      return {
        ok: false,
        error:
          options.maxPending === 1
            ? "this turn can delegate only one Work Session."
            : `this turn can delegate at most ${options.maxPending} Work Sessions.`,
      };
    }
    entries.push(delegation);
    options.publish([...entries]);
    return { ok: true };
  };
}

/**
 * DelegateWork failures per run, keyed by the run-scoped services object and
 * recorded with ToolContext.modelStep. A reply committed later in the same
 * model response was written before the model saw that failure.
 */
const failedSteps = new WeakMap<object, number>();

export function recordDelegationFailure(services: object, step: number | undefined): void {
  if (step !== undefined) failedSteps.set(services, step);
}

export function delegationFailedInStep(services: object, step: number | undefined): boolean {
  return step !== undefined && failedSteps.get(services) === step;
}
