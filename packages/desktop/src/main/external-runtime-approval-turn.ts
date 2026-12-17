import { AsyncLocalStorage } from "node:async_hooks";
import { runProofAutoApproves, type RunProof } from "@cjhyy/code-shell-host/session-v2";
import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";
import { assertExternalPermissionCeiling } from "./external-runtime-permission-ceiling.js";
import { externalApprovalCeiling } from "./external-runtime-profile.js";

const providerOrigin = new AsyncLocalStorage<symbol>();

/** A deferred provider callback or Host tool must keep the turn it started in. */
export function withExternalProviderTurn<T>(turn: symbol, operation: () => T): T {
  return providerOrigin.run(turn, operation);
}

export interface ExternalApprovalAttempt {
  current(): boolean;
  signal?: AbortSignal;
  decide?(): "automatic" | "manual" | "deny";
  hasLiveGrant?(): boolean;
}

export type CaptureApproval = (
  request: { toolName: string; [key: string]: unknown },
  options?: { signal?: AbortSignal; requireExplicitApproval?: boolean },
) => ExternalApprovalAttempt;

/** Capture once at ingress, before resolving a native card or waiting for a person. */
export function externalApprovalCapture(
  sessionId: string,
  lookup: () => ExternalRuntimeLiveSession | undefined,
  lifecycle: ExternalRuntimeLiveSession["lifecycle"],
  authorized: () => boolean,
  profileName?: string,
): CaptureApproval {
  return (request, options) => {
    const entry = lookup();
    const turn = entry?.providerTurn;
    const generation = entry?.runtimeEpoch;
    const runId = entry?.recorder.outputRunId;
    const origin = providerOrigin.getStore();
    const turnSignal = turn && entry?.toolTurnAbort?.signal;
    const signal =
      turnSignal && options?.signal
        ? AbortSignal.any([turnSignal, options.signal])
        : (turnSignal ?? options?.signal);
    const address = request.sessionId ?? sessionId;
    const settled = request.settled === true;
    const explicit =
      options?.requireExplicitApproval === true ||
      request.clientHosted === true ||
      request.toolName.startsWith("__");
    const question = request.toolName === "__ask_user__";
    const replayed = request.replayed === true || (origin !== undefined && origin !== turn);

    function current() {
      if (
        signal?.aborted ||
        settled ||
        replayed ||
        address !== sessionId ||
        !lifecycle.active ||
        lifecycle.faulted ||
        !authorized() ||
        lookup() !== entry ||
        entry?.lifecycle !== lifecycle ||
        entry.providerTurn !== turn ||
        entry.runtimeEpoch !== generation ||
        entry.recorder.outputRunId !== runId ||
        entry.admission?.signal?.aborted
      )
        return false;
      // An idle provider can still ask a person. It has no automatic grant.
      return (
        !turn ||
        (lifecycle.turnActive &&
          !!turnSignal &&
          turnSignal === entry.toolTurnAbort?.signal &&
          entry.recorder.hasOpenRun &&
          !entry.recorder.isTurnFinished &&
          !entry.recorder.outputFailed)
      );
    }

    // Runtime authority is the grant. The live Profile can only narrow it.
    function proof(): RunProof | undefined {
      const live = lookup();
      if (!live || !turn || !current()) return;
      const { authority, recorder, runtimeEpoch } = live;
      const liveRunId = recorder.outputRunId;
      if (!liveRunId || authority.sessionId !== sessionId) return;
      try {
        const ceiling = externalApprovalCeiling(
          {
            sessionId,
            cwd: authority.mainRoot,
            projectTrusted: authority.projectTrusted,
          },
          profileName,
        );
        assertExternalPermissionCeiling(authority.permissionMode, ceiling);
        return {
          sessionId: authority.sessionId,
          runId: liveRunId,
          generation: runtimeEpoch,
          actual: authority.permissionMode,
          ceilings: [
            authority.planMode || live.continuationConfiguration.toolProfile || live.admission
              ? "plan"
              : "bypassPermissions",
            ceiling ?? "bypassPermissions",
          ],
        };
      } catch {
        return;
      }
    }

    let claimed = false;
    return {
      signal,
      current,
      ...(turn && { hasLiveGrant: () => !!proof() }),
      decide() {
        if (claimed || !current()) return "deny";
        claimed = true;
        if (!turn || !runId || generation === undefined) return "manual";
        const live = proof();
        if (!live) return "deny";
        return runProofAutoApproves(live, {
          sessionId,
          runId,
          generation,
          explicit,
          replayed,
          kind: question ? "question" : "approval",
          settled: settled || signal?.aborted === true,
        })
          ? "automatic"
          : "manual";
      },
    };
  };
}
