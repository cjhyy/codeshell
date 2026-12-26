import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ExternalRuntimeLiveSession } from "./external-runtime-live-session.js";
import {
  type ExternalRunAutoApproves,
  type ExternalRunProof,
} from "./external-runtime-host-contracts.js";
import {
  assertExternalPermissionCeiling,
  ceilingPermissionMode,
} from "./external-runtime-permission-ceiling.js";
import { externalApprovalCeiling } from "./external-runtime-profile.js";

const providerOrigin = new AsyncLocalStorage<symbol>();

/** A deferred provider callback or Host tool must keep the turn it started in. */
export function withExternalProviderTurn<T>(turn: symbol, operation: () => T): T {
  return providerOrigin.run(turn, operation);
}

export type ExternalPromptOrigin = { runId: string; generation: number; token: string };
export interface ExternalApprovalAttempt {
  origin?: Omit<ExternalPromptOrigin, "token">;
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
  autoApproves: ExternalRunAutoApproves,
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
    function proof(): ExternalRunProof | undefined {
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
        assertExternalPermissionCeiling(ceilingPermissionMode(authority), ceiling);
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
      ...(turn && runId && generation !== undefined && { origin: { runId, generation } }),
      ...(turn && { hasLiveGrant: () => !!proof() }),
      decide() {
        if (claimed || !current()) return "deny";
        claimed = true;
        if (!turn || !runId || generation === undefined) return "manual";
        const live = proof();
        if (!live) return "deny";
        return autoApproves(live, {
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

// Host only. Keep the original closure across the private round trip to Main.
// Closing the authority port ends this wait even if its mirror message is lost.
const waiting = new Map<
  string,
  { sessionId: string; attempt: ExternalApprovalAttempt; requestId?: string }
>();
export async function withExternalPrompt<T>(
  sessionId: string,
  attempt: ExternalApprovalAttempt | undefined,
  ask: (origin?: ExternalPromptOrigin) => Promise<T>,
) {
  if (!attempt?.origin) return ask();
  if (!attempt.current()) throw Error("External approval expired");
  const token = randomUUID();
  waiting.set(token, { sessionId, attempt });
  try {
    return await ask({ ...attempt.origin, token });
  } finally {
    waiting.delete(token);
  }
}

export function bindExternalPrompt(
  sessionId: string,
  requestId: string,
  origin: ExternalPromptOrigin,
) {
  const entry = waiting.get(origin.token);
  if (
    !entry ||
    entry.sessionId !== sessionId ||
    entry.requestId ||
    entry.attempt.origin?.runId !== origin.runId ||
    entry.attempt.origin.generation !== origin.generation
  )
    return;
  entry.requestId = requestId;
  return () => waiting.get(origin.token) === entry && entry.attempt.current();
}

export function externalPromptsReady(sessionId: string) {
  for (const entry of waiting.values())
    if (entry.sessionId === sessionId && !entry.requestId) return false;
  return true;
}
