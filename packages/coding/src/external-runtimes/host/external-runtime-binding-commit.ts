import { requireAcpRuntimeSessionId, type ExternalRuntimeSession } from "../index.js";
import { dlog } from "./log.js";
import {
  inspectExternalRuntimeBinding,
  readExternalRuntimeBinding,
  removeExternalRuntimeBindingRecord,
  writeExternalRuntimeBinding,
  writeExternalRuntimeConfirmation,
} from "./external-runtime-binding.js";
import {
  bindingMatches,
  bindingProof,
  bindingUnavailable,
  readBindingConfirmation,
  resolveRuntimeBinding,
  sameBindingTarget,
  type BindingSelection,
} from "./external-runtime-binding-identity.js";
import type { ExternalRuntimeSessionRecorder } from "./external-runtime-state.js";

type BindingWriter = typeof writeExternalRuntimeBinding;

export function assertCurrentAcpBinding(
  sessionId: string,
  target: BindingSelection,
  runtimeSessionId: string | undefined,
): void {
  if (resolveRuntimeBinding(sessionId, target, true, true) !== runtimeSessionId) {
    throw bindingUnavailable();
  }
}

/** Record an ACP setup before any sidecar write that could lose its identity. */
export function confirmBinding(
  sessionId: string,
  target: BindingSelection & { seenRunId?: string },
  runtimeSessionId: string,
  writer: BindingWriter,
  assertCurrent: () => void,
  acp?: { isNew: boolean; confirmModel(): void },
): void {
  assertCurrent();
  const confirmation = readBindingConfirmation(sessionId);
  const record = { ...target, ownerSessionId: sessionId, runtimeSessionId };
  const next = bindingProof(record);
  if (acp?.isNew) {
    const pending = (confirmation.pending ?? []).filter((prior) => !sameBindingTarget(prior, next));
    writeExternalRuntimeConfirmation(sessionId, { ...confirmation, pending: [...pending, next] });
  }
  const previous = readExternalRuntimeBinding(sessionId);
  const candidateSaved = () => {
    const saved = inspectExternalRuntimeBinding(sessionId);
    return saved?.ownerSessionId === sessionId && bindingMatches(saved, next);
  };
  try {
    writer(sessionId, record);
    assertCurrent();
    if (!candidateSaved()) {
      throw new Error("The saved external runtime binding did not match the confirmed session");
    }
    acp?.confirmModel();
    const priorTarget = confirmation.active ?? confirmation.legacyAcp ?? previous;
    const pending =
      priorTarget && sameBindingTarget(priorTarget, next)
        ? confirmation.pending?.filter((prior) => !sameBindingTarget(prior, next))
        : undefined;
    writeExternalRuntimeConfirmation(sessionId, {
      version: 1,
      ownerSessionId: sessionId,
      active: next,
      ...(pending?.length ? { pending } : {}),
    });
  } catch (error) {
    try {
      assertCurrent();
      if (candidateSaved()) {
        if (previous) writeExternalRuntimeBinding(sessionId, previous);
        else removeExternalRuntimeBindingRecord(sessionId);
      }
    } catch (cause) {
      dlog("external-runtime", "binding.rollback_failed", { sessionId, error: String(cause) });
    }
    throw error;
  }
}

export function establishAcpBinding(
  sessionId: string,
  target: BindingSelection,
  session: ExternalRuntimeSession,
  resumedId: string | undefined,
  recorder: ExternalRuntimeSessionRecorder,
  writer: BindingWriter | undefined,
  assertCurrent: () => void,
): void {
  const id = requireAcpRuntimeSessionId(session.runtimeSessionId);
  if (resumedId && (session.continuation !== "confirmed" || id !== resumedId)) {
    throw bindingUnavailable();
  }
  try {
    confirmBinding(sessionId, target, id, writer ?? writeExternalRuntimeBinding, assertCurrent, {
      isNew: !resumedId,
      confirmModel: () => recorder.confirmRuntimeModel(),
    });
  } catch (cause) {
    throw Object.assign(new Error("Could not persist the ACP session binding", { cause }), {
      code: "EXTERNAL_RUNTIME_ACP_BINDING_WRITE_FAILED",
    });
  }
}

/** Whether the provider answered under the conversation id this session continues. */
export function conversationConfirmed(session: ExternalRuntimeSession): boolean {
  return !!session.runtimeSessionId && session.continuation !== "pending_provider_confirmation";
}

/** False when nothing was saved; the run itself goes on either way. */
export function persistConfirmedRuntimeBinding(
  sessionId: string,
  target: BindingSelection & { seenRunId?: string },
  session: ExternalRuntimeSession,
  writer: BindingWriter | undefined,
  assertCurrent: () => void,
): boolean {
  if (target.kind === "acp" || !session.runtimeSessionId || !conversationConfirmed(session))
    return false;
  try {
    confirmBinding(
      sessionId,
      target,
      session.runtimeSessionId,
      writer ?? writeExternalRuntimeBinding,
      assertCurrent,
    );
    return true;
  } catch (error) {
    dlog("external-runtime", "binding.write_failed", { sessionId, error: String(error) });
    return false;
  }
}
