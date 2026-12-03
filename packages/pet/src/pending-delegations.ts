/**
 * Run-scoped list of Work Session delegations Mimi accepted this turn and the
 * host has not launched yet. The host launches every remaining entry after the
 * run returns. Mimi may add, replace or cancel entries during the turn; the
 * model decides which entry a follow-up refers to, this list only checks the
 * structured choice.
 */
import type { PetWorkDelegation, PetWorkDelegationDecision } from "./delegation.js";

/** Hard cap shared with the host reader (readPetWorkDelegations). */
export const MAX_PENDING_PET_DELEGATIONS = 8;

export interface PetPendingDelegation {
  /** Stable 1-based index within this turn; never renumbered or reused. */
  index: number;
  delegation: PetWorkDelegation;
}

export type PetPendingDelegationOperation =
  | { kind: "add"; delegation: PetWorkDelegation }
  | { kind: "replace"; index: number; delegation: PetWorkDelegation }
  | { kind: "cancel"; index: number; workspaceId: string };

function sameTarget(a: PetWorkDelegation, b: PetWorkDelegation): boolean {
  return a.workspaceId === b.workspaceId && a.reusableSessionId === b.reusableSessionId;
}

export function createPendingDelegationList(options: {
  maxPending: number;
  /** Publishes the current list as the run's structured result. */
  publish: (entries: readonly PetPendingDelegation[]) => void;
}) {
  const entries: PetPendingDelegation[] = [];
  let nextIndex = 1;

  const snapshot = (): readonly PetPendingDelegation[] =>
    entries.map((entry) => ({ index: entry.index, delegation: entry.delegation }));

  const accepted = (index: number): PetWorkDelegationDecision => {
    const pending = snapshot();
    options.publish(pending);
    return { ok: true, index, pending };
  };

  const describe = (entry: PetPendingDelegation) =>
    `#${entry.index} (workspace ${JSON.stringify(entry.delegation.workspaceId)}` +
    (entry.delegation.reusableSessionId
      ? `, session ${JSON.stringify(entry.delegation.reusableSessionId)})`
      : ")");

  const find = (index: number) => entries.find((entry) => entry.index === index);

  const unknownIndex = (index: number): PetWorkDelegationDecision => ({
    ok: false,
    error:
      `pending delegation #${index} does not exist in this turn. ` +
      (entries.length
        ? `Pending entries: ${entries.map(describe).join(", ")}.`
        : "No delegation is pending in this turn."),
  });

  return {
    list: snapshot,
    apply(operation: PetPendingDelegationOperation): PetWorkDelegationDecision {
      if (operation.kind === "cancel") {
        const position = entries.findIndex((entry) => entry.index === operation.index);
        if (position < 0) return unknownIndex(operation.index);
        if (entries[position]!.delegation.workspaceId !== operation.workspaceId) {
          return {
            ok: false,
            error: `pending delegation ${describe(entries[position]!)} is in another Workspace; check which entry the user means.`,
          };
        }
        entries.splice(position, 1);
        return accepted(operation.index);
      }
      const { delegation } = operation;
      if (operation.kind === "replace") {
        const target = find(operation.index);
        if (!target) return unknownIndex(operation.index);
        if (!sameTarget(target.delegation, delegation)) {
          return {
            ok: false,
            error:
              `pending delegation ${describe(target)} targets a different Workspace or Session. ` +
              "A replacement keeps the same workspace_id and session_id; to move the work elsewhere, cancel it and add a new delegation.",
          };
        }
        target.delegation = delegation;
        return accepted(target.index);
      }
      const duplicate = entries.find(
        (entry) =>
          sameTarget(entry.delegation, delegation) &&
          entry.delegation.objective === delegation.objective,
      );
      if (duplicate) {
        return {
          ok: false,
          error: `the same delegation is already pending as ${describe(duplicate)}; do not add it again.`,
        };
      }
      const sameSession = delegation.reusableSessionId
        ? entries.find(
            (entry) => entry.delegation.reusableSessionId === delegation.reusableSessionId,
          )
        : undefined;
      if (sameSession) {
        return {
          ok: false,
          error:
            `this Session already has pending delegation ${describe(sameSession)}. ` +
            `Use replace_pending_index=${sameSession.index} with one merged objective.`,
        };
      }
      if (entries.length >= options.maxPending) {
        return {
          ok: false,
          error:
            options.maxPending === 1
              ? "this turn can delegate only one Work Session; replace or cancel the pending one instead."
              : `at most ${options.maxPending} delegations can be pending in one turn; replace or cancel one instead.`,
        };
      }
      const entry = { index: nextIndex++, delegation };
      entries.push(entry);
      return accepted(entry.index);
    },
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
